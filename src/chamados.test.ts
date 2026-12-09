import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import type { Express } from 'express';
import { afterEach, describe, it } from 'node:test';
import { PrioridadeChamado, prisma, StatusChamado } from './config/prisma';
import { criarApp } from './server';
import { obterMetricasChamados, type MetricasChamados } from './services/chamadoService';

interface MockMetricasResultado {
  total: number;
  porStatus: Array<{ status: StatusChamado; _count: { _all: number } }>;
  porPrioridade: Array<{ prioridade: PrioridadeChamado; _count: { _all: number } }>;
  porCategoria: Array<{ categoriaId: number; _count: { _all: number } }>;
  categorias: Array<{ id: number; nome: string }>;
  tempoMedio: Array<{ media_horas: number | null }>;
}

interface ChamadasCapturadas {
  countArgs: unknown[];
  groupByArgs: unknown[];
  categoriaFindManyArgs: unknown[];
  queryRawArgs: unknown[];
  transactionCalls: number;
}

type Restaurador = () => void;
const restauradores: Restaurador[] = [];

function substituirPropriedade<T extends object, K extends keyof T>(
  alvo: T,
  chave: K,
  valor: unknown
): void {
  const descritorOriginal = Object.getOwnPropertyDescriptor(alvo, chave);
  Object.defineProperty(alvo, chave, {
    value: valor,
    configurable: true,
    writable: true,
    enumerable: true,
  });

  restauradores.push(() => {
    if (descritorOriginal) {
      Object.defineProperty(alvo, chave, descritorOriginal);
    } else {
      Reflect.deleteProperty(alvo, chave);
    }
  });
}

function restaurarMocks(): void {
  while (restauradores.length > 0) {
    const restaurar = restauradores.pop();
    restaurar?.();
  }
}

function configurarMocksMetricas(resultado: MockMetricasResultado): ChamadasCapturadas {
  const chamadas: ChamadasCapturadas = {
    countArgs: [],
    groupByArgs: [],
    categoriaFindManyArgs: [],
    queryRawArgs: [],
    transactionCalls: 0,
  };

  substituirPropriedade(prisma, 'chamado', {
    count: (args?: unknown) => {
      chamadas.countArgs.push(args);
      return Promise.resolve(resultado.total);
    },
    groupBy: (args: { by: string[] }) => {
      chamadas.groupByArgs.push(args);
      if (args.by.includes('status')) {
        return Promise.resolve(resultado.porStatus);
      }
      if (args.by.includes('prioridade')) {
        return Promise.resolve(resultado.porPrioridade);
      }
      if (args.by.includes('categoriaId')) {
        return Promise.resolve(resultado.porCategoria);
      }
      return Promise.resolve([]);
    },
  });

  substituirPropriedade(prisma, 'categoria', {
    findMany: (args?: unknown) => {
      chamadas.categoriaFindManyArgs.push(args);
      return Promise.resolve(resultado.categorias);
    },
  });

  substituirPropriedade(prisma, '$queryRaw', (query: unknown) => {
    chamadas.queryRawArgs.push(query);
    return Promise.resolve(resultado.tempoMedio);
  });

  substituirPropriedade(prisma, '$transaction', async (operacoes: unknown) => {
    chamadas.transactionCalls += 1;
    if (Array.isArray(operacoes)) {
      return Promise.all(operacoes);
    }
    throw new Error('Esperava-se prisma.$transaction com array de operações.');
  });

  return chamadas;
}

interface RespostaSimulada {
  status: number;
  body: unknown;
}

/**
 * Executa uma requisição HTTP diretamente no Express App em memória,
 * validando roteamento, middlewares, Zod e tratamento de erros sem abrir porta TCP.
 */
async function executarRequisicao(
  app: Express,
  method: string,
  url: string
): Promise<RespostaSimulada> {
  return new Promise<RespostaSimulada>((resolve, reject) => {
    const req = Object.assign(new EventEmitter(), {
      method,
      url,
      originalUrl: url,
      headers: { host: 'localhost' },
      socket: { remoteAddress: '127.0.0.1' },
      connection: { remoteAddress: '127.0.0.1' },
      httpVersion: '1.1',
      httpVersionMajor: 1,
      httpVersionMinor: 1,
      readable: false,
      resume: () => req,
      pause: () => req,
      unpipe: () => req,
    });

    const headers = new Map<string, string | string[]>();
    const chunks: Buffer[] = [];

    const res = Object.assign(new EventEmitter(), {
      locals: {},
      headersSent: false,
      statusCode: 200,
      setHeader(nome: string, valor: string | string[]) {
        headers.set(nome.toLowerCase(), valor);
        return res;
      },
      getHeader(nome: string) {
        return headers.get(nome.toLowerCase());
      },
      removeHeader(nome: string) {
        headers.delete(nome.toLowerCase());
      },
      hasHeader(nome: string) {
        return headers.has(nome.toLowerCase());
      },
      writeHead(code: number, novosHeaders?: Record<string, string | string[]>) {
        res.statusCode = code;
        if (novosHeaders) {
          for (const [k, v] of Object.entries(novosHeaders)) {
            headers.set(k.toLowerCase(), v);
          }
        }
        res.headersSent = true;
        return res;
      },
      write(chunk: Buffer | string) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        return true;
      },
      end(chunk?: Buffer | string) {
        if (chunk !== undefined) {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        }
        res.headersSent = true;
        const texto = Buffer.concat(chunks).toString('utf-8');
        let body: unknown = texto;
        if (texto.length > 0) {
          try {
            body = JSON.parse(texto);
          } catch {
            body = texto;
          }
        }
        res.emit('finish');
        resolve({ status: res.statusCode, body });
        return res;
      },
    });

    const appHandler = app as unknown as (
      request: unknown,
      response: unknown,
      next: (erro?: unknown) => void
    ) => void;

    appHandler(req, res, (erro?: unknown) => {
      if (erro) {
        reject(erro);
      } else {
        resolve({ status: 404, body: null });
      }
    });
  });
}

describe('obterMetricasChamados (serviço)', () => {
  afterEach(() => {
    restaurarMocks();
  });

  it('retorna o formato esperado, preenche zeros para status/prioridades ausentes, ordena categorias e arredonda tempo médio', async () => {
    const chamadas = configurarMocksMetricas({
      total: 10,
      porStatus: [
        { status: StatusChamado.ABERTO, _count: { _all: 4 } },
        { status: StatusChamado.RESOLVIDO, _count: { _all: 6 } },
      ],
      porPrioridade: [
        { prioridade: PrioridadeChamado.ALTA, _count: { _all: 3 } },
        { prioridade: PrioridadeChamado.MEDIA, _count: { _all: 7 } },
      ],
      porCategoria: [
        { categoriaId: 2, _count: { _all: 3 } },
        { categoriaId: 1, _count: { _all: 7 } },
      ],
      categorias: [
        { id: 1, nome: 'Rede e VPN' },
        { id: 2, nome: 'Hardware' },
      ],
      tempoMedio: [{ media_horas: 4.56789 }],
    });

    const metricas = await obterMetricasChamados();

    assert.equal(chamadas.transactionCalls, 1);
    assert.deepEqual(metricas, {
      total: 10,
      porStatus: {
        ABERTO: 4,
        EM_ANDAMENTO: 0,
        AGUARDANDO: 0,
        RESOLVIDO: 6,
        FECHADO: 0,
      },
      porPrioridade: {
        BAIXA: 0,
        MEDIA: 7,
        ALTA: 3,
        URGENTE: 0,
      },
      porCategoria: [
        { categoriaId: 1, nome: 'Rede e VPN', total: 7 },
        { categoriaId: 2, nome: 'Hardware', total: 3 },
      ],
      tempoMedioResolucaoHoras: 4.57,
    });
  });

  it('retorna null em tempoMedioResolucaoHoras quando não há chamados resolvidos e todos os contadores zerados quando vazio', async () => {
    configurarMocksMetricas({
      total: 0,
      porStatus: [],
      porPrioridade: [],
      porCategoria: [],
      categorias: [],
      tempoMedio: [{ media_horas: null }],
    });

    const metricas = await obterMetricasChamados();

    assert.equal(metricas.total, 0);
    assert.deepEqual(metricas.porStatus, {
      ABERTO: 0,
      EM_ANDAMENTO: 0,
      AGUARDANDO: 0,
      RESOLVIDO: 0,
      FECHADO: 0,
    });
    assert.deepEqual(metricas.porPrioridade, {
      BAIXA: 0,
      MEDIA: 0,
      ALTA: 0,
      URGENTE: 0,
    });
    assert.deepEqual(metricas.porCategoria, []);
    assert.equal(metricas.tempoMedioResolucaoHoras, null);
  });

  it('aplica filtro por categoriaId em todas as consultas agregadas', async () => {
    const chamadas = configurarMocksMetricas({
      total: 3,
      porStatus: [{ status: StatusChamado.EM_ANDAMENTO, _count: { _all: 3 } }],
      porPrioridade: [{ prioridade: PrioridadeChamado.URGENTE, _count: { _all: 3 } }],
      porCategoria: [{ categoriaId: 5, _count: { _all: 3 } }],
      categorias: [{ id: 5, nome: 'Banco de Dados' }],
      tempoMedio: [{ media_horas: null }],
    });

    const metricas = await obterMetricasChamados({ categoriaId: 5 });

    assert.equal(chamadas.transactionCalls, 1);
    assert.deepEqual(chamadas.countArgs[0], { where: { categoriaId: 5 } });
    assert.equal(chamadas.groupByArgs.length, 3);
    for (const arg of chamadas.groupByArgs) {
      assert.deepEqual((arg as { where: unknown }).where, { categoriaId: 5 });
    }
    assert.deepEqual(chamadas.categoriaFindManyArgs[0], {
      where: { id: 5 },
      select: { id: true, nome: true },
    });

    const sqlQuery = chamadas.queryRawArgs[0] as { values?: unknown[] };
    assert.ok(Array.isArray(sqlQuery.values) && sqlQuery.values.includes(5));

    assert.equal(metricas.total, 3);
    assert.deepEqual(metricas.porCategoria, [
      { categoriaId: 5, nome: 'Banco de Dados', total: 3 },
    ]);
  });
});

describe('GET /chamados/metricas (rota HTTP)', () => {
  const app = criarApp();

  afterEach(() => {
    restaurarMocks();
  });

  it('responde 200 sem conflitar com GET /chamados/:id e retorna estrutura completa com zeros', async () => {
    configurarMocksMetricas({
      total: 5,
      porStatus: [{ status: StatusChamado.RESOLVIDO, _count: { _all: 5 } }],
      porPrioridade: [{ prioridade: PrioridadeChamado.BAIXA, _count: { _all: 5 } }],
      porCategoria: [{ categoriaId: 1, _count: { _all: 5 } }],
      categorias: [{ id: 1, nome: 'Software' }],
      tempoMedio: [{ media_horas: 2.345 }],
    });

    const resposta = await executarRequisicao(app, 'GET', '/chamados/metricas');
    assert.equal(resposta.status, 200);

    const corpo = resposta.body as MetricasChamados;
    assert.deepEqual(corpo, {
      total: 5,
      porStatus: {
        ABERTO: 0,
        EM_ANDAMENTO: 0,
        AGUARDANDO: 0,
        RESOLVIDO: 5,
        FECHADO: 0,
      },
      porPrioridade: {
        BAIXA: 5,
        MEDIA: 0,
        ALTA: 0,
        URGENTE: 0,
      },
      porCategoria: [{ categoriaId: 1, nome: 'Software', total: 5 }],
      tempoMedioResolucaoHoras: 2.35,
    });
  });

  it('aceita query param categoriaId válido e filtra as métricas', async () => {
    const chamadas = configurarMocksMetricas({
      total: 2,
      porStatus: [{ status: StatusChamado.AGUARDANDO, _count: { _all: 2 } }],
      porPrioridade: [{ prioridade: PrioridadeChamado.ALTA, _count: { _all: 2 } }],
      porCategoria: [{ categoriaId: 3, _count: { _all: 2 } }],
      categorias: [{ id: 3, nome: 'Acessos' }],
      tempoMedio: [{ media_horas: null }],
    });

    const resposta = await executarRequisicao(app, 'GET', '/chamados/metricas?categoriaId=3');
    assert.equal(resposta.status, 200);

    const corpo = resposta.body as MetricasChamados;
    assert.deepEqual(chamadas.countArgs[0], { where: { categoriaId: 3 } });
    assert.equal(corpo.total, 2);
    assert.equal(corpo.porStatus.AGUARDANDO, 2);
    assert.equal(corpo.porStatus.ABERTO, 0);
    assert.equal(corpo.porPrioridade.ALTA, 2);
    assert.equal(corpo.porPrioridade.URGENTE, 0);
    assert.deepEqual(corpo.porCategoria, [{ categoriaId: 3, nome: 'Acessos', total: 2 }]);
    assert.equal(corpo.tempoMedioResolucaoHoras, null);
  });

  it('retorna 400 quando categoriaId não é um inteiro positivo', async () => {
    for (const valorInvalido of ['abc', '0', '-4', '1.5']) {
      const resposta = await executarRequisicao(
        app,
        'GET',
        `/chamados/metricas?categoriaId=${valorInvalido}`
      );
      assert.equal(resposta.status, 400, `Esperava 400 para categoriaId=${valorInvalido}`);
      const corpo = resposta.body as { erro: string };
      assert.equal(corpo.erro, 'Dados de entrada inválidos.');
    }
  });
});
