/**
 * Regra de retentativa por método e por fase da falha (issue #62).
 *
 * Até a 6.0.2, o SDK repetia qualquer requisição que falhava por timeout, erro de rede, 5xx ou 429,
 * inclusive o POST de emissão. A API não deduplica a emissão: com a configuração padrão, um pedido
 * sem resposta em 30 s saía até 4 vezes.
 *
 * Regra nova (a mesma do SDK Python):
 *
 * | Método                 | 429    | 5xx    | Conexão não abriu | Talvez enviado |
 * |------------------------|--------|--------|-------------------|----------------|
 * | GET, HEAD, PUT, DELETE | repete | repete | repete            | repete         |
 * | POST, PATCH            | não    | não    | repete            | não            |
 *
 * Aqui o `fetch` é simulado e o teste conta as chamadas. A prova com o `fetch` real, contra um
 * servidor local, está em `http-retry-wire.test.ts`.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  HttpClient,
  buildHttpConfig,
  classifyFetchFailure,
} from '../../src/core/http/client';
import {
  ConnectionError,
  ErrorFactory,
  NfeError,
  TimeoutError,
} from '../../src/core/errors/index';
import type { RetryConfig } from '../../src/core/types';
import { TEST_API_KEY } from '../setup';

// ---------------------------------------------------------------------------
// Respostas e falhas simuladas
// ---------------------------------------------------------------------------

function mockHeaders(entries: [string, string][]): any {
  const map = new Map(entries.map(([k, v]) => [k.toLowerCase(), v]));
  return {
    get: (key: string) => map.get(key.toLowerCase()) ?? null,
    forEach: (cb: (value: string, key: string) => void) => map.forEach((v, k) => cb(v, k)),
  };
}

function jsonResponse(status: number, body: unknown): any {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: '',
    headers: mockHeaders([['content-type', 'application/json']]),
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
}

/** 2xx cujo corpo não é JSON válido: a leitura lança `SyntaxError`, sem `cause`. */
function unreadableJsonResponse(status = 201): any {
  return {
    ok: true,
    status,
    statusText: '',
    headers: mockHeaders([['content-type', 'application/json']]),
    json: async () => {
      throw new SyntaxError('Unexpected token < in JSON at position 0');
    },
    text: async () => '<html>',
  };
}

/** Forma do `fetch` do Node com a porta fechada (medida em 2026-12-09, Node 24.13.1). */
function notOpenedError(): TypeError {
  const cause = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:9'), {
    code: 'ECONNREFUSED',
    syscall: 'connect',
    errno: -111,
  });
  return new TypeError('fetch failed', { cause });
}

/** Forma do `fetch` do Node quando o servidor fecha o socket depois de ler o pedido. */
function maybeSentError(): TypeError {
  const cause = Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' });
  return new TypeError('fetch failed', { cause });
}

function abortError(): Error {
  const error = new Error('This operation was aborted');
  error.name = 'AbortError';
  return error;
}

type Method = 'GET' | 'HEAD' | 'PUT' | 'DELETE' | 'POST' | 'PATCH';
const IDEMPOTENT: Method[] = ['GET', 'HEAD', 'PUT', 'DELETE'];
const NOT_IDEMPOTENT: Method[] = ['POST', 'PATCH'];

function send(client: HttpClient, method: Method): Promise<unknown> {
  switch (method) {
    case 'GET':
      return client.get('/companies/x/serviceinvoices');
    case 'HEAD':
      return client.head('/companies/x/serviceinvoices');
    case 'PUT':
      return client.put('/companies/x', { name: 'x' });
    case 'DELETE':
      return client.delete('/companies/x/serviceinvoices/y');
    case 'POST':
      return client.post('/companies/x/serviceinvoices', { servicesAmount: 1 });
    case 'PATCH':
      return client.patch('/companies/x/municipaltaxes/y', { foo: 'bar' });
  }
}

async function failureOf(promise: Promise<unknown>): Promise<NfeError> {
  try {
    await promise;
  } catch (error) {
    return error as NfeError;
  }
  throw new Error('a requisição deveria ter falhado');
}

// ---------------------------------------------------------------------------

describe('retentativa por método e por fase da falha', () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  const originalFetch = global.fetch;

  const client = (retryConfig: RetryConfig = { maxRetries: 3, baseDelay: 1, maxDelay: 5 }) =>
    new HttpClient(buildHttpConfig(TEST_API_KEY, 'https://api.nfe.io/v1', 1000, retryConfig));

  beforeEach(() => {
    fetchMock = vi.fn();
    global.fetch = fetchMock as any;
  });

  afterEach(() => {
    global.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  // Cada falha se repete em todas as tentativas; o número de chamadas mostra quantas vezes o
  // pedido saiu. Com maxRetries 3, "repete" dá 4 chamadas e "não repete" dá 1.
  const failures: Array<{
    name: string;
    arrange: (mock: ReturnType<typeof vi.fn>) => void;
    idempotentCalls: number;
    notIdempotentCalls: number;
    /** `outcomeUnknown` esperado no erro final de POST e PATCH. */
    outcomeUnknown: boolean;
  }> = [
    {
      name: 'resposta 429',
      arrange: m => m.mockResolvedValue(jsonResponse(429, { message: 'Too many requests' })),
      idempotentCalls: 4,
      notIdempotentCalls: 1,
      outcomeUnknown: false,
    },
    {
      name: 'resposta 503',
      arrange: m => m.mockResolvedValue(jsonResponse(503, { message: 'Service unavailable' })),
      idempotentCalls: 4,
      notIdempotentCalls: 1,
      outcomeUnknown: true,
    },
    {
      name: 'resposta 500',
      arrange: m => m.mockResolvedValue(jsonResponse(500, { message: 'Internal error' })),
      idempotentCalls: 4,
      notIdempotentCalls: 1,
      outcomeUnknown: true,
    },
    {
      name: 'conexão não abriu (ECONNREFUSED)',
      arrange: m => m.mockImplementation(async () => {
        throw notOpenedError();
      }),
      idempotentCalls: 4,
      notIdempotentCalls: 4,
      outcomeUnknown: false,
    },
    {
      name: 'talvez enviado (UND_ERR_SOCKET)',
      arrange: m => m.mockImplementation(async () => {
        throw maybeSentError();
      }),
      idempotentCalls: 4,
      notIdempotentCalls: 1,
      outcomeUnknown: true,
    },
    {
      name: 'timeout do SDK (AbortError)',
      arrange: m => m.mockImplementation(async () => {
        throw abortError();
      }),
      idempotentCalls: 4,
      notIdempotentCalls: 1,
      outcomeUnknown: true,
    },
    {
      name: '2xx com corpo ilegível',
      arrange: m => m.mockImplementation(async () => unreadableJsonResponse()),
      idempotentCalls: 4,
      notIdempotentCalls: 1,
      outcomeUnknown: true,
    },
  ];

  describe.each(failures)('$name', ({ arrange, idempotentCalls, notIdempotentCalls, outcomeUnknown }) => {
    it.each(IDEMPOTENT)('%s repete como até a 6.0.2 e não marca outcomeUnknown', async method => {
      arrange(fetchMock);
      const error = await failureOf(send(client(), method));
      expect(error).toBeInstanceOf(NfeError);
      expect(fetchMock).toHaveBeenCalledTimes(idempotentCalls);
      expect(error.outcomeUnknown).toBeUndefined();
    });

    it.each(NOT_IDEMPOTENT)('%s segue a regra dos métodos que não são idempotentes', async method => {
      arrange(fetchMock);
      const error = await failureOf(send(client(), method));
      expect(error).toBeInstanceOf(NfeError);
      expect(fetchMock).toHaveBeenCalledTimes(notIdempotentCalls);
      if (outcomeUnknown) {
        expect(error.outcomeUnknown).toBe(true);
      } else {
        expect(error.outcomeUnknown).toBeUndefined();
      }
    });
  });

  describe.each([400, 401, 404, 409, 422])('resposta %i', status => {
    it.each([...IDEMPOTENT, ...NOT_IDEMPOTENT])('%s sai uma vez só', async method => {
      fetchMock.mockResolvedValue(jsonResponse(status, { message: `HTTP ${status}` }));
      const error = await failureOf(send(client(), method));
      // O 422 chega com status 400 (ValidationError), defeito conhecido e fora desta correção.
      expect(error.status).toBeGreaterThanOrEqual(400);
      expect(error.status).toBeLessThan(500);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(error.outcomeUnknown).toBeUndefined();
    });
  });

  it('GET com 503 e depois 200 repete e devolve o recurso', async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse(503, { message: 'Service unavailable' }))
      .mockResolvedValueOnce(jsonResponse(200, { id: 'y' }));

    const response = await client().get<{ id: string }>('/companies/x/serviceinvoices/y');

    expect(response.data).toEqual({ id: 'y' });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('POST que conecta na segunda tentativa recebe a resposta', async () => {
    fetchMock
      .mockImplementationOnce(async () => {
        throw notOpenedError();
      })
      .mockResolvedValueOnce(jsonResponse(201, { id: 'y' }));

    const response = await client().post<{ id: string }>('/companies/x/serviceinvoices', {});

    expect(response.data).toEqual({ id: 'y' });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('POST que conecta e depois perde a conexão não é repetido de novo', async () => {
    fetchMock
      .mockImplementationOnce(async () => {
        throw notOpenedError();
      })
      .mockImplementation(async () => {
        throw maybeSentError();
      });

    const error = await failureOf(client().post('/companies/x/serviceinvoices', {}));

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(error.outcomeUnknown).toBe(true);
  });

  it('retryConfig { maxRetries: 5, baseDelay: 10 } não reabre a repetição de POST', async () => {
    fetchMock.mockResolvedValue(jsonResponse(503, { message: 'Service unavailable' }));

    const error = await failureOf(
      client({ maxRetries: 5, baseDelay: 10 }).post('/companies/x/serviceinvoices', {})
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(error.status).toBe(503);
  });

  it('retryConfig continua controlando o número de tentativas dos métodos idempotentes', async () => {
    fetchMock.mockResolvedValue(jsonResponse(503, { message: 'Service unavailable' }));

    await failureOf(client({ maxRetries: 5, baseDelay: 1, maxDelay: 2 }).get('/companies'));

    expect(fetchMock).toHaveBeenCalledTimes(6);
  });

  it('maxRetries 0 desliga toda retentativa, inclusive a do POST que não conectou', async () => {
    fetchMock.mockImplementation(async () => {
      throw notOpenedError();
    });

    await failureOf(client({ maxRetries: 0, baseDelay: 1000 }).post('/companies/x/serviceinvoices', {}));

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

// ---------------------------------------------------------------------------
// Falha local, antes do envio (D3)
// ---------------------------------------------------------------------------

describe('falha antes do envio', () => {
  const originalFetch = global.fetch;

  afterEach(() => {
    global.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  /**
   * Até a 6.0.2, a montagem do corpo ficava no mesmo `try` do envio: o erro de um objeto circular
   * virava ConnectionError e era repetido 3 vezes, sem nenhum pedido sair.
   */
  it.each(['POST', 'PUT', 'PATCH'] as const)(
    '%s com corpo circular falha na primeira tentativa, como ConnectionError, sem outcomeUnknown',
    async method => {
      const fetchMock = vi.fn();
      global.fetch = fetchMock as any;
      const http = new HttpClient(
        buildHttpConfig(TEST_API_KEY, 'https://api.nfe.io/v1', 1000, {
          maxRetries: 3,
          baseDelay: 1,
          maxDelay: 5,
        })
      );
      const buildBody = vi.spyOn(HttpClient.prototype as any, 'buildBody');
      const circular: Record<string, unknown> = { name: 'x' };
      circular.self = circular;

      const calls = {
        POST: () => http.post('/companies/x/serviceinvoices', circular),
        PUT: () => http.put('/companies/x', circular),
        PATCH: () => http.patch('/companies/x/municipaltaxes/y', circular),
      };
      const error = await failureOf(calls[method]());

      expect(fetchMock).not.toHaveBeenCalled();
      expect(buildBody).toHaveBeenCalledTimes(1);
      expect(error.constructor).toBe(ConnectionError);
      expect(error.outcomeUnknown).toBeUndefined();
    }
  );
});

// ---------------------------------------------------------------------------
// Classificação da fase (D3)
// ---------------------------------------------------------------------------

describe('classifyFetchFailure', () => {
  const withCause = (cause: unknown) => new TypeError('fetch failed', { cause });
  const systemError = (code: string, syscall?: string) =>
    Object.assign(new Error(`${syscall ?? 'op'} ${code}`), syscall ? { code, syscall } : { code });

  it.each([
    ['ECONNREFUSED com connect', systemError('ECONNREFUSED', 'connect')],
    ['ENOTFOUND com getaddrinfo', systemError('ENOTFOUND', 'getaddrinfo')],
    ['EAI_AGAIN', systemError('EAI_AGAIN')],
    ['UND_ERR_CONNECT_TIMEOUT', Object.assign(new Error('Connect Timeout Error'), { code: 'UND_ERR_CONNECT_TIMEOUT' })],
    ['ETIMEDOUT na chamada connect', systemError('ETIMEDOUT', 'connect')],
  ])('%s: conexão não abriu', (_name, cause) => {
    expect(classifyFetchFailure(withCause(cause))).toBe('notOpened');
  });

  it('AggregateError com todos os endereços recusando: conexão não abriu', () => {
    const cause = new AggregateError(
      [systemError('ECONNREFUSED', 'connect'), systemError('ETIMEDOUT', 'connect')],
      'all addresses failed'
    );
    expect(classifyFetchFailure(withCause(cause))).toBe('notOpened');
  });

  it('AggregateError misto: talvez enviado', () => {
    const cause = Object.assign(
      new AggregateError(
        [systemError('ECONNREFUSED', 'connect'), systemError('ECONNRESET', 'read')],
        'mixed'
      ),
      // O Node copia o código do primeiro item para o agregado; ele não basta.
      { code: 'ECONNREFUSED' }
    );
    expect(classifyFetchFailure(withCause(cause))).toBe('maybeSent');
  });

  it('AggregateError vazio: talvez enviado', () => {
    expect(classifyFetchFailure(withCause(new AggregateError([], 'empty')))).toBe('maybeSent');
  });

  it.each([
    ['UND_ERR_SOCKET', withCause(Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' }))],
    ['ECONNRESET na leitura', withCause(systemError('ECONNRESET', 'read'))],
    ['AbortError (timeout do SDK)', abortError()],
    ['SyntaxError do corpo 2xx', new SyntaxError('Unexpected end of JSON input')],
    ['causa sem código', withCause(new Error('something odd'))],
    ['causa que não é objeto', withCause('string cause')],
    ['valor que não é erro', 'boom'],
    ['erro de TLS', withCause(Object.assign(new Error('unable to verify'), { code: 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' }))],
  ])('%s: talvez enviado', (_name, error) => {
    expect(classifyFetchFailure(error)).toBe('maybeSent');
  });
});

// ---------------------------------------------------------------------------
// ErrorFactory.fromNetworkError fica igual (ErrorFactory é público)
// ---------------------------------------------------------------------------

describe('ErrorFactory.fromNetworkError devolve o mesmo que na 6.0.2', () => {
  it.each([
    ['fetch failed', new TypeError('fetch failed'), ConnectionError, 'Network connection failed'],
    ['AbortError', abortError(), TimeoutError, 'Request timeout'],
    ['mensagem com timeout', new Error('socket timeout'), TimeoutError, 'Request timeout'],
    ['SyntaxError', new SyntaxError('Unexpected token < in JSON'), ConnectionError, 'Connection error'],
    ['erro genérico', new Error('boom'), ConnectionError, 'Connection error'],
  ])('%s', (_name, input, expectedClass, expectedMessage) => {
    const error = ErrorFactory.fromNetworkError(input);
    expect(error).toBeInstanceOf(expectedClass);
    expect(error.constructor).toBe(expectedClass);
    expect(error.message).toBe(expectedMessage);
    expect(error.details).toBe(input);
    expect(error.outcomeUnknown).toBeUndefined();
  });

  it('a camada HTTP entrega ao chamador a mesma classe e a mesma mensagem', async () => {
    const originalFetch = global.fetch;
    global.fetch = vi.fn().mockRejectedValue(notOpenedError()) as any;
    try {
      const http = new HttpClient(
        buildHttpConfig(TEST_API_KEY, 'https://api.nfe.io/v1', 1000, { maxRetries: 0, baseDelay: 1 })
      );
      const error = await failureOf(http.get('/companies'));
      expect(error.constructor).toBe(ConnectionError);
      expect(error.message).toBe('Network connection failed');
    } finally {
      global.fetch = originalFetch;
    }
  });
});
