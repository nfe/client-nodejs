/**
 * Tests for NfeClient.pollUntilComplete() method
 * Critical business logic for async invoice processing
 *
 * Até a 6.0.2, a função tinha dois defeitos que estes testes não pegavam:
 * - a URL: o `Location` da emissão traz `/v1/…` e a base também termina em `/v1`, então o `fetch`
 *   recebia `/v1/v1/…`. Os testes afirmavam o path entregue ao `get` do cliente interno, e não a URL
 *   que sai. Os testes de URL abaixo observam o `fetch`;
 * - os estados: a função comparava `status` com `'issued'` em minúsculas, e a API devolve `Issued`.
 *   Uma nota pronta terminava em `PollingTimeoutError`. Agora o `flowStatus` terminal encerra a
 *   consulta. Por isso as notas "em andamento" daqui trazem `flowStatus: 'WaitingSend'`:
 *   `createMockInvoice()` usa `flowStatus: 'Issued'` por padrão.
 */

import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import { NfeClient } from '../../src/core/client.js';
import type { HttpClient } from '../../src/core/http/client.js';
import type { HttpResponse, ServiceInvoice } from '../../src/core/types.js';
import { InvoiceProcessingError, PollingTimeoutError } from '../../src/core/errors/index.js';
import { TEST_API_KEY, createMockInvoice } from '../setup.js';

/** Nota em processamento: `flowStatus` não terminal. */
const pendingInvoiceOf = (overrides = {}) =>
  createMockInvoice({ status: 'processing', flowStatus: 'WaitingSend', ...overrides });

describe('NfeClient.pollUntilComplete()', () => {
  let client: NfeClient;
  let mockHttpClient: HttpClient;

  beforeEach(() => {
    client = new NfeClient({ apiKey: TEST_API_KEY });
    // Force HTTP client initialization by accessing a resource
    // This triggers lazy creation of the internal _http client
    void client.serviceInvoices;
    // Access the now-initialized private http client for mocking
    mockHttpClient = (client as any)._http;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('successful polling', () => {
    it('should return immediately if resource is already complete', async () => {
      const completedInvoice = createMockInvoice({ status: 'issued' });
      const mockResponse: HttpResponse<ServiceInvoice> = {
        data: completedInvoice,
        status: 200,
        headers: {},
      };

      const getSpy = vi.spyOn(mockHttpClient, 'get').mockResolvedValue(mockResponse);

      const result = await client.pollUntilComplete<ServiceInvoice>(
        '/companies/test-id/serviceinvoices/test-invoice-id'
      );

      expect(result).toEqual(completedInvoice);
      expect(getSpy).toHaveBeenCalledTimes(1);
    });

    it('should poll multiple times until resource completes', async () => {
      const pendingInvoice = pendingInvoiceOf();
      const completedInvoice = createMockInvoice({ status: 'issued' });

      const getSpy = vi.spyOn(mockHttpClient, 'get')
        .mockResolvedValueOnce({ data: pendingInvoice, status: 200, headers: {} })
        .mockResolvedValueOnce({ data: pendingInvoice, status: 200, headers: {} })
        .mockResolvedValueOnce({ data: completedInvoice, status: 200, headers: {} });

      const result = await client.pollUntilComplete<ServiceInvoice>(
        '/companies/test-id/serviceinvoices/test-invoice-id',
        { maxAttempts: 5, intervalMs: 10 }
      );

      expect(result).toEqual(completedInvoice);
      expect(getSpy).toHaveBeenCalledTimes(3);
    });

    it('should recognize "completed" status as complete', async () => {
      const completedInvoice = createMockInvoice({ status: 'completed' });
      const mockResponse: HttpResponse<ServiceInvoice> = {
        data: completedInvoice,
        status: 200,
        headers: {},
      };

      vi.spyOn(mockHttpClient, 'get').mockResolvedValue(mockResponse);

      const result = await client.pollUntilComplete<ServiceInvoice>(
        '/companies/test-id/serviceinvoices/test-invoice-id'
      );

      expect(result).toEqual(completedInvoice);
    });

    it('should recognize invoice with id and number (no explicit status) as complete', async () => {
      const completedInvoice = {
        ...createMockInvoice(),
        status: undefined as any,
        id: 'test-id',
        number: '12345'
      };
      const mockResponse: HttpResponse<any> = {
        data: completedInvoice,
        status: 200,
        headers: {},
      };

      vi.spyOn(mockHttpClient, 'get').mockResolvedValue(mockResponse);

      const result = await client.pollUntilComplete(
        '/companies/test-id/serviceinvoices/test-invoice-id'
      );

      expect(result.id).toBe('test-id');
      expect(result.number).toBe('12345');
    });
  });

  /**
   * Estados finais da NFS-e, com a grafia da API. Medido em 2026-12-09, só leitura, na listagem de
   * NFS-e da conta de teste: `status` e `flowStatus` iguais a `Cancelled`.
   */
  describe('flowStatus terminal da NFS-e', () => {
    it('Issued: devolve a nota nessa tentativa', async () => {
      const issued = createMockInvoice({ status: 'Issued', flowStatus: 'Issued' });
      const getSpy = vi.spyOn(mockHttpClient, 'get')
        .mockResolvedValue({ data: issued, status: 200, headers: {} });

      const result = await client.pollUntilComplete<ServiceInvoice>(
        '/companies/test-id/serviceinvoices/test-invoice-id',
        { maxAttempts: 5, intervalMs: 10 }
      );

      expect(result).toEqual(issued);
      expect(getSpy).toHaveBeenCalledTimes(1);
    });

    it('WaitingSend: espera intervalMs e consulta de novo', async () => {
      const issued = createMockInvoice({ status: 'Issued', flowStatus: 'Issued' });
      const getSpy = vi.spyOn(mockHttpClient, 'get')
        .mockResolvedValueOnce({ data: pendingInvoiceOf({ status: 'Created' }), status: 200, headers: {} })
        .mockResolvedValueOnce({ data: issued, status: 200, headers: {} });

      const startTime = Date.now();
      const result = await client.pollUntilComplete<ServiceInvoice>(
        '/companies/test-id/serviceinvoices/test-invoice-id',
        { maxAttempts: 5, intervalMs: 50 }
      );

      expect(result).toEqual(issued);
      expect(getSpy).toHaveBeenCalledTimes(2);
      expect(Date.now() - startTime).toBeGreaterThanOrEqual(40);
    });

    it('Cancelled: devolve a nota (Location de um cancelamento)', async () => {
      const cancelled = createMockInvoice({ status: 'Cancelled', flowStatus: 'Cancelled' });
      vi.spyOn(mockHttpClient, 'get')
        .mockResolvedValueOnce({ data: pendingInvoiceOf({ flowStatus: 'WaitingSendCancel' }), status: 200, headers: {} })
        .mockResolvedValueOnce({ data: cancelled, status: 200, headers: {} });

      const result = await client.pollUntilComplete<ServiceInvoice>(
        '/companies/test-id/serviceinvoices/test-invoice-id',
        { maxAttempts: 5, intervalMs: 10 }
      );

      expect(result).toEqual(cancelled);
    });

    it.each(['IssueFailed', 'CancelFailed'])(
      '%s: lança InvoiceProcessingError nessa tentativa, com os detalhes',
      async flowStatus => {
        const failed = createMockInvoice({
          status: 'Error',
          flowStatus,
          flowMessage: 'Rejeitada pela prefeitura',
        });
        const getSpy = vi.spyOn(mockHttpClient, 'get')
          .mockResolvedValue({ data: failed, status: 200, headers: {} });

        const error = await client
          .pollUntilComplete('/companies/test-id/serviceinvoices/test-invoice-id', {
            maxAttempts: 5,
            intervalMs: 10,
          })
          .catch(e => e);

        expect(error).toBeInstanceOf(InvoiceProcessingError);
        expect(error.message).toBe(`Invoice processing failed with status: ${flowStatus}`);
        expect(error.details).toEqual({
          flowStatus,
          flowMessage: 'Rejeitada pela prefeitura',
          invoice: failed,
        });
        expect(getSpy).toHaveBeenCalledTimes(1);
      }
    );
  });

  describe('URL que o fetch recebe', () => {
    const originalFetch = global.fetch;
    let fetchMock: ReturnType<typeof vi.fn>;

    const issuedResponse = () =>
      new Response(JSON.stringify(createMockInvoice({ status: 'Issued', flowStatus: 'Issued' })), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });

    beforeEach(() => {
      fetchMock = vi.fn().mockImplementation(async () => issuedResponse());
      global.fetch = fetchMock as any;
    });

    afterEach(() => {
      global.fetch = originalFetch;
    });

    const urls = () => fetchMock.mock.calls.map(call => String(call[0]));

    it('URL absoluta da v1: sem /v1/v1', async () => {
      // Até a 6.0.2, o fetch recebia https://api.nfe.io/v1/v1/companies/... (reprodução local de
      // 2026-11-19, D8 da change add-v3-alphanumeric-cnpj).
      await client.pollUntilComplete(
        'https://api.nfe.io/v1/companies/test-id/serviceinvoices/test-invoice-id'
      );

      expect(urls()).toEqual(['https://api.nfe.io/v1/companies/test-id/serviceinvoices/test-invoice-id']);
    });

    it('path devolvido pela emissão (response.location)', async () => {
      await client.pollUntilComplete('/v1/companies/test-id/serviceinvoices/test-invoice-id');

      expect(urls()).toEqual(['https://api.nfe.io/v1/companies/test-id/serviceinvoices/test-invoice-id']);
    });

    it('mantém a query', async () => {
      await client.pollUntilComplete(
        'https://api.nfe.io/v1/companies/test-id/serviceinvoices/test-invoice-id?include=details'
      );

      expect(urls()).toEqual([
        'https://api.nfe.io/v1/companies/test-id/serviceinvoices/test-invoice-id?include=details',
      ]);
    });

    it.each([
      '/companies/test-id/serviceinvoices/test-invoice-id',
      'companies/test-id/serviceinvoices/test-invoice-id',
    ])('path sem versão (%s) vai para a baseUrl, como até a 6.0.2', async path => {
      await client.pollUntilComplete(path);

      expect(urls()).toEqual(['https://api.nfe.io/v1/companies/test-id/serviceinvoices/test-invoice-id']);
    });

    it('outra versão no path vai para a raiz da API', async () => {
      await client.pollUntilComplete('/v2/companies/test-id/serviceinvoices/test-invoice-id');

      expect(urls()).toEqual(['https://api.nfe.io/v2/companies/test-id/serviceinvoices/test-invoice-id']);
    });

    it('baseUrl com prefixo de path: a raiz mantém o prefixo', async () => {
      const proxied = new NfeClient({
        apiKey: TEST_API_KEY,
        baseUrl: 'https://proxy.example.com/nfe/v1',
      });

      await proxied.pollUntilComplete('/v1/companies/test-id/serviceinvoices/test-invoice-id');

      expect(urls()).toEqual([
        'https://proxy.example.com/nfe/v1/companies/test-id/serviceinvoices/test-invoice-id',
      ]);
    });

    it('Location com outro host: a consulta vai ao host da baseUrl', async () => {
      await client.pollUntilComplete(
        'https://outro.example.com/v1/companies/test-id/serviceinvoices/test-invoice-id'
      );

      expect(urls()).toEqual(['https://api.nfe.io/v1/companies/test-id/serviceinvoices/test-invoice-id']);
      expect(urls().map(url => new URL(url).hostname)).toEqual(['api.nfe.io']);
    });

    it('a consulta pela raiz leva a chave e o User-Agent do cliente principal', async () => {
      await client.pollUntilComplete('/v1/companies/test-id/serviceinvoices/test-invoice-id');

      const headers = fetchMock.mock.calls[0]![1].headers as Record<string, string>;
      expect(headers['Authorization']).toBe(TEST_API_KEY);
      expect(headers['X-NFE-APIKEY']).toBeUndefined();
      expect(headers['User-Agent']).toContain('nfe-io@');
    });

    it('updateConfig vale para a consulta seguinte pela raiz', async () => {
      client.updateConfig({ baseUrl: 'https://proxy.example.com/nfe/v1' });

      await client.pollUntilComplete('/v1/companies/test-id/serviceinvoices/test-invoice-id');

      expect(urls()).toEqual([
        'https://proxy.example.com/nfe/v1/companies/test-id/serviceinvoices/test-invoice-id',
      ]);
    });
  });

  describe('timeout and error handling', () => {
    it('should throw PollingTimeoutError after maxAttempts', async () => {
      const pendingInvoice = pendingInvoiceOf();
      const mockResponse: HttpResponse<ServiceInvoice> = {
        data: pendingInvoice,
        status: 200,
        headers: {},
      };

      vi.spyOn(mockHttpClient, 'get').mockResolvedValue(mockResponse);

      await expect(
        client.pollUntilComplete<ServiceInvoice>(
          '/companies/test-id/serviceinvoices/test-invoice-id',
          { maxAttempts: 3, intervalMs: 10 }
        )
      ).rejects.toThrow(PollingTimeoutError);
    });

    it('should include polling details in timeout error', async () => {
      const pendingInvoice = pendingInvoiceOf();
      vi.spyOn(mockHttpClient, 'get').mockResolvedValue({
        data: pendingInvoice,
        status: 200,
        headers: {},
      });

      try {
        await client.pollUntilComplete<ServiceInvoice>(
          '/companies/test-id/serviceinvoices/test-invoice-id',
          { maxAttempts: 2, intervalMs: 50 }
        );
        expect.fail('Should have thrown PollingTimeoutError');
      } catch (error) {
        expect(error).toBeInstanceOf(PollingTimeoutError);
        expect((error as PollingTimeoutError).message).toContain('2 attempts');
      }
    });

    // Critérios antigos: um recurso sem `flowStatus`. Até a 6.0.2, o `catch` da função engolia a
    // falha detectada até a última tentativa (30 consultas no padrão); agora ela sai na hora.
    it('should throw error if resource processing failed', async () => {
      const failedInvoice = createMockInvoice({ status: 'failed', flowStatus: undefined });
      const mockResponse: HttpResponse<ServiceInvoice> = {
        data: failedInvoice,
        status: 200,
        headers: {},
      };

      const getSpy = vi.spyOn(mockHttpClient, 'get').mockResolvedValue(mockResponse);

      await expect(
        client.pollUntilComplete<ServiceInvoice>(
          '/companies/test-id/serviceinvoices/test-invoice-id',
          { intervalMs: 10 }
        )
      ).rejects.toThrow(PollingTimeoutError);
      expect(getSpy).toHaveBeenCalledTimes(1);
    });

    it('should throw error if resource has error status', async () => {
      const errorInvoice = createMockInvoice({ status: 'error', flowStatus: undefined });
      const mockResponse: HttpResponse<ServiceInvoice> = {
        data: errorInvoice,
        status: 200,
        headers: {},
      };

      const getSpy = vi.spyOn(mockHttpClient, 'get').mockResolvedValue(mockResponse);

      await expect(
        client.pollUntilComplete<ServiceInvoice>(
          '/companies/test-id/serviceinvoices/test-invoice-id',
          { intervalMs: 10 }
        )
      ).rejects.toThrow(PollingTimeoutError);
      expect(getSpy).toHaveBeenCalledTimes(1);
    });

    it('should throw error if response contains error property', async () => {
      const errorResponse = {
        error: 'Processing failed',
        message: 'Invalid data'
      };
      const mockResponse: HttpResponse<any> = {
        data: errorResponse,
        status: 200,
        headers: {},
      };

      const getSpy = vi.spyOn(mockHttpClient, 'get').mockResolvedValue(mockResponse);

      await expect(
        client.pollUntilComplete(
          '/companies/test-id/serviceinvoices/test-invoice-id',
          { intervalMs: 10 }
        )
      ).rejects.toThrow(PollingTimeoutError);
      expect(getSpy).toHaveBeenCalledTimes(1);
    });

    it('should continue polling on temporary network errors', async () => {
      const pendingInvoice = pendingInvoiceOf();
      const completedInvoice = createMockInvoice({ status: 'issued' });

      const getSpy = vi.spyOn(mockHttpClient, 'get')
        .mockResolvedValueOnce({ data: pendingInvoice, status: 200, headers: {} })
        .mockRejectedValueOnce(new Error('Network error'))
        .mockResolvedValueOnce({ data: completedInvoice, status: 200, headers: {} });

      const result = await client.pollUntilComplete<ServiceInvoice>(
        '/companies/test-id/serviceinvoices/test-invoice-id',
        { maxAttempts: 5, intervalMs: 10 }
      );

      expect(result).toEqual(completedInvoice);
      expect(getSpy).toHaveBeenCalledTimes(3);
    });

    it('should throw error on last attempt if still failing', async () => {
      const getSpy = vi.spyOn(mockHttpClient, 'get')
        .mockRejectedValue(new Error('Persistent network error'));

      await expect(
        client.pollUntilComplete<ServiceInvoice>(
          '/companies/test-id/serviceinvoices/test-invoice-id',
          { maxAttempts: 3, intervalMs: 10 }
        )
      ).rejects.toThrow('Persistent network error');

      expect(getSpy).toHaveBeenCalledTimes(3);
    });
  });

  describe('polling options', () => {
    it('should use default options when not specified', async () => {
      const completedInvoice = createMockInvoice({ status: 'issued' });
      vi.spyOn(mockHttpClient, 'get').mockResolvedValue({
        data: completedInvoice,
        status: 200,
        headers: {},
      });

      const result = await client.pollUntilComplete<ServiceInvoice>(
        '/companies/test-id/serviceinvoices/test-invoice-id'
      );

      expect(result).toEqual(completedInvoice);
    });

    it('should respect custom maxAttempts', async () => {
      const pendingInvoice = pendingInvoiceOf();
      const getSpy = vi.spyOn(mockHttpClient, 'get').mockResolvedValue({
        data: pendingInvoice,
        status: 200,
        headers: {},
      });

      await expect(
        client.pollUntilComplete<ServiceInvoice>(
          '/companies/test-id/serviceinvoices/test-invoice-id',
          { maxAttempts: 5, intervalMs: 10 }
        )
      ).rejects.toThrow(PollingTimeoutError);

      expect(getSpy).toHaveBeenCalledTimes(5);
    });

    it('should wait specified intervalMs between polls', async () => {
      const pendingInvoice = pendingInvoiceOf();
      const completedInvoice = createMockInvoice({ status: 'issued' });

      vi.spyOn(mockHttpClient, 'get')
        .mockResolvedValueOnce({ data: pendingInvoice, status: 200, headers: {} })
        .mockResolvedValueOnce({ data: completedInvoice, status: 200, headers: {} });

      const startTime = Date.now();
      await client.pollUntilComplete<ServiceInvoice>(
        '/companies/test-id/serviceinvoices/test-invoice-id',
        { maxAttempts: 5, intervalMs: 50 }
      );
      const elapsedTime = Date.now() - startTime;

      // Should have waited at least 50ms between first and second poll
      expect(elapsedTime).toBeGreaterThanOrEqual(40); // Allow some tolerance
    });
  });

  describe('with fake timers', () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it.skip('should poll at correct intervals with fake timers', async () => {
      const pendingInvoice = pendingInvoiceOf();
      const completedInvoice = createMockInvoice({ status: 'issued' });

      const getSpy = vi.spyOn(mockHttpClient, 'get')
        .mockResolvedValueOnce({ data: pendingInvoice, status: 200, headers: {} })
        .mockResolvedValueOnce({ data: pendingInvoice, status: 200, headers: {} })
        .mockResolvedValueOnce({ data: completedInvoice, status: 200, headers: {} });

      const pollPromise = client.pollUntilComplete<ServiceInvoice>(
        '/companies/test-id/serviceinvoices/test-invoice-id',
        { maxAttempts: 5, intervalMs: 2000 }
      );

      // First call happens immediately
      await vi.runOnlyPendingTimersAsync();
      expect(getSpy).toHaveBeenCalledTimes(1);

      // Advance time for second poll
      await vi.advanceTimersByTimeAsync(2000);
      expect(getSpy).toHaveBeenCalledTimes(2);

      // Advance time for third poll (should complete)
      await vi.advanceTimersByTimeAsync(2000);

      const result = await pollPromise;
      expect(result).toEqual(completedInvoice);
      expect(getSpy).toHaveBeenCalledTimes(3);
    });

    it('should timeout correctly with fake timers', async () => {
      const pendingInvoice = pendingInvoiceOf();
      vi.spyOn(mockHttpClient, 'get').mockResolvedValue({
        data: pendingInvoice,
        status: 200,
        headers: {},
      });

      const pollPromise = client.pollUntilComplete<ServiceInvoice>(
        '/companies/test-id/serviceinvoices/test-invoice-id',
        { maxAttempts: 3, intervalMs: 1000 }
      );

      // Capture the promise rejection expectation first
      const expectation = expect(pollPromise).rejects.toThrow(PollingTimeoutError);

      // Advance through all polling attempts
      await vi.runOnlyPendingTimersAsync();
      await vi.advanceTimersByTimeAsync(1000);
      await vi.advanceTimersByTimeAsync(1000);

      // Now await the expectation
      await expectation;
    });
  });
});
