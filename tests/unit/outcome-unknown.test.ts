/**
 * `NfeError.outcomeUnknown`: o aviso de que um POST ou PATCH pode ter chegado ao servidor (issue #62).
 *
 * Desde a 6.0.3, o SDK não repete um POST ou PATCH que talvez tenha sido enviado. O erro chega ao
 * chamador na primeira falha e, quando o resultado é incerto, traz `outcomeUnknown: true`. O chamador
 * confere se o documento existe antes de reenviar. O campo é aditivo: não muda classe, mensagem,
 * `code` nem `status`.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  ConnectionError,
  InvoiceProcessingError,
  NfeError,
  RateLimitError,
  ServerError,
  TimeoutError,
  markOutcomeUnknown,
} from '../../src/core/errors/index';
import { HttpClient, buildHttpConfig } from '../../src/core/http/client';
import { ServiceInvoicesResource } from '../../src/core/resources/service-invoices';
import { ServiceInvoicesRtcResource } from '../../src/core/resources/service-invoices-rtc';
import * as pkg from '../../src/index';
import { TEST_API_KEY, TEST_COMPANY_ID, TEST_INVOICE_ID } from '../setup';

function mockHeaders(entries: [string, string][]): any {
  const map = new Map(entries.map(([k, v]) => [k.toLowerCase(), v]));
  return {
    get: (key: string) => map.get(key.toLowerCase()) ?? null,
    forEach: (cb: (value: string, key: string) => void) => map.forEach((v, k) => cb(v, k)),
  };
}

function jsonResponse(status: number, body: unknown, extraHeaders: [string, string][] = []): any {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: '',
    headers: mockHeaders([['content-type', 'application/json'], ...extraHeaders]),
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
}

async function failureOf(promise: Promise<unknown>): Promise<NfeError> {
  try {
    await promise;
  } catch (error) {
    return error as NfeError;
  }
  throw new Error('a chamada deveria ter falhado');
}

// ---------------------------------------------------------------------------
// O campo
// ---------------------------------------------------------------------------

describe('NfeError.outcomeUnknown', () => {
  it('um erro sem marca não traz o campo', () => {
    const error = new ServerError('Service unavailable', { message: 'x' }, 503);

    expect(error.outcomeUnknown).toBeUndefined();
    expect(Object.prototype.hasOwnProperty.call(error, 'outcomeUnknown')).toBe(false);
    expect(error.toJSON()).not.toHaveProperty('outcomeUnknown');
    expect(JSON.stringify(error)).not.toContain('outcomeUnknown');
  });

  it.each([
    ['ServerError', () => new ServerError('Service unavailable', { message: 'x' }, 503)],
    ['TimeoutError', () => new TimeoutError('Request timeout after 30000ms', new Error('aborted'))],
    ['ConnectionError', () => new ConnectionError('Network connection failed')],
    ['InvoiceProcessingError', () => new InvoiceProcessingError('Async response (202) received but no Location header found', { status: 202 })],
  ])('não muda classe, mensagem, code nem status (%s)', (_name, make) => {
    const plain = make();
    const marked = markOutcomeUnknown(make());

    expect(marked.constructor).toBe(plain.constructor);
    expect(marked).toBeInstanceOf(NfeError);
    expect(marked.name).toBe(plain.name);
    expect(marked.type).toBe(plain.type);
    expect(marked.message).toBe(plain.message);
    expect(marked.code).toBe(plain.code);
    expect(marked.status).toBe(plain.status);
    expect(marked.details).toEqual(plain.details);
    expect(marked.outcomeUnknown).toBe(true);
  });

  it('a marca devolve o mesmo erro', () => {
    const error = new ServerError('Bad gateway', undefined, 502);
    expect(markOutcomeUnknown(error)).toBe(error);
  });

  it('o campo aparece no log: JSON.stringify traz "outcomeUnknown": true', () => {
    const error = markOutcomeUnknown(new TimeoutError('Request timeout after 30000ms'));

    expect(JSON.stringify(error)).toContain('"outcomeUnknown":true');
    expect(error.toJSON().outcomeUnknown).toBe(true);
  });

  it('o pacote não exporta a função de marcar nem a classificação da falha', () => {
    expect(pkg).not.toHaveProperty('markOutcomeUnknown');
    expect(pkg).not.toHaveProperty('classifyFetchFailure');
    expect(pkg.NfeError).toBe(NfeError);
  });
});

// ---------------------------------------------------------------------------
// Camada HTTP (cenários da spec http-retry-policy)
// ---------------------------------------------------------------------------

describe('camada HTTP: quando o erro traz outcomeUnknown', () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  const originalFetch = global.fetch;

  const http = (timeout = 1000) =>
    new HttpClient(
      buildHttpConfig(TEST_API_KEY, 'https://api.nfe.io/v1', timeout, {
        maxRetries: 3,
        baseDelay: 1,
        maxDelay: 5,
      })
    );

  beforeEach(() => {
    fetchMock = vi.fn();
    global.fetch = fetchMock as any;
  });

  afterEach(() => {
    global.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it('POST com 503: ServerError com status 503 e outcomeUnknown true', async () => {
    fetchMock.mockResolvedValue(jsonResponse(503, { message: 'Service unavailable' }));

    const error = await failureOf(http().post('/companies/x/productinvoices', {}));

    expect(error).toBeInstanceOf(ServerError);
    expect(error.status).toBe(503);
    expect(error.outcomeUnknown).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('POST com timeout: TimeoutError com outcomeUnknown true', async () => {
    // O servidor não responde: o fetch só termina quando o timeout do SDK aborta o pedido.
    fetchMock.mockImplementation(
      (_url: string, init: { signal: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          init.signal.addEventListener('abort', () =>
            reject(new DOMException('This operation was aborted', 'AbortError'))
          );
        })
    );

    const error = await failureOf(http(20).post('/companies/x/serviceinvoices', {}));

    expect(error).toBeInstanceOf(TimeoutError);
    expect(error.outcomeUnknown).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('POST com 429: RateLimitError sem outcomeUnknown', async () => {
    fetchMock.mockResolvedValue(jsonResponse(429, { message: 'Too many requests' }));

    const error = await failureOf(http().post('/companies/x/serviceinvoices', {}));

    expect(error).toBeInstanceOf(RateLimitError);
    expect(error.outcomeUnknown).toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('POST que nunca conectou: ConnectionError sem outcomeUnknown', async () => {
    fetchMock.mockImplementation(async () => {
      const cause = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:9'), {
        code: 'ECONNREFUSED',
        syscall: 'connect',
      });
      throw new TypeError('fetch failed', { cause });
    });

    const error = await failureOf(http().post('/companies/x/serviceinvoices', {}));

    expect(error).toBeInstanceOf(ConnectionError);
    expect(error.outcomeUnknown).toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it('GET com 503 em todas as tentativas: ServerError sem outcomeUnknown', async () => {
    fetchMock.mockResolvedValue(jsonResponse(503, { message: 'Service unavailable' }));

    const error = await failureOf(http().get('/companies/x/serviceinvoices'));

    expect(error).toBeInstanceOf(ServerError);
    expect(error.outcomeUnknown).toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });
});

// ---------------------------------------------------------------------------
// 202 sem Location na emissão de NFS-e
// ---------------------------------------------------------------------------

describe('202 sem Location', () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  const originalFetch = global.fetch;
  let http: HttpClient;

  beforeEach(() => {
    fetchMock = vi.fn().mockResolvedValue(jsonResponse(202, {}));
    global.fetch = fetchMock as any;
    http = new HttpClient(
      buildHttpConfig(TEST_API_KEY, 'https://api.nfe.io/v1', 1000, { maxRetries: 3, baseDelay: 1 })
    );
  });

  afterEach(() => {
    global.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  const invoice = {
    borrower: { federalTaxNumber: 52998224725, name: 'Cliente Teste' },
    cityServiceCode: '01234',
    description: 'Serviço',
    servicesAmount: 100,
  };

  it('serviceInvoices.create: InvoiceProcessingError com outcomeUnknown true', async () => {
    const error = await failureOf(new ServiceInvoicesResource(http).create(TEST_COMPANY_ID, invoice));

    expect(error).toBeInstanceOf(InvoiceProcessingError);
    expect(error.message).toBe('Async response (202) received but no Location header found');
    expect(error.outcomeUnknown).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('serviceInvoicesRtc.create: InvoiceProcessingError com outcomeUnknown true', async () => {
    const error = await failureOf(
      new ServiceInvoicesRtcResource(http).create(TEST_COMPANY_ID, invoice as any)
    );

    expect(error).toBeInstanceOf(InvoiceProcessingError);
    expect(error.outcomeUnknown).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('serviceInvoices.cancel não marca: é DELETE, e o chamador já tem o id', async () => {
    const error = await failureOf(
      new ServiceInvoicesResource(http).cancel(TEST_COMPANY_ID, TEST_INVOICE_ID)
    );

    expect(error).toBeInstanceOf(InvoiceProcessingError);
    expect(error.message).toBe('Async cancel response (202) received but no Location header found');
    expect(error.outcomeUnknown).toBeUndefined();
  });
});
