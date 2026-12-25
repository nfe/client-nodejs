/**
 * NFE.io SDK v3 - HTTP Client with Fetch API
 *
 * Modern HTTP client using native fetch (Node.js 18+)
 * Zero external dependencies with automatic retries and proper error handling
 */

import type { HttpConfig, HttpResponse, RetryConfig } from '../types.js';
import {
  ErrorFactory,
  ConnectionError,
  TimeoutError,
  RateLimitError,
  NfeError,
  markOutcomeUnknown
} from '../errors/index.js';
import { PACKAGE_NAME, VERSION } from '../../version.js';

// Simple type declarations for runtime APIs
declare const fetch: any;
declare const AbortController: any;
declare const URLSearchParams: any;
declare const FormData: any;
declare const setTimeout: any;
declare const clearTimeout: any;
declare const Buffer: any;
declare const process: any;

// ============================================================================
// Failure Phase (issue #62)
// ============================================================================

/**
 * Fase em que a requisição falhou. Decide se ela pode sair de novo.
 *
 * - `local`: o SDK não conseguiu montar os headers ou o corpo. Nenhum pedido saiu.
 * - `notOpened`: a conexão não abriu. Nada chegou ao servidor.
 * - `maybeSent`: o pedido talvez tenha chegado ao servidor. Na dúvida, a falha fica aqui.
 *
 * Fica fora do tipo público: a classificação depende da forma do erro do `fetch`, que muda com a
 * versão do Node. O sinal público é `NfeError.outcomeUnknown`.
 *
 * @internal
 */
export type FailurePhase = 'local' | 'notOpened' | 'maybeSent';

/** Códigos que o Node põe na causa do erro do `fetch` quando a conexão não abriu. */
const NOT_OPENED_CODES = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'UND_ERR_CONNECT_TIMEOUT']);

/** Chamadas de sistema da abertura da conexão: resolver o nome e conectar. */
const NOT_OPENED_SYSCALLS = new Set(['connect', 'getaddrinfo']);

/** Métodos que repetem em qualquer falha. Os outros (`POST`, `PATCH`) repetem só em `notOpened`. */
const IDEMPOTENT_METHODS = new Set(['GET', 'HEAD', 'PUT', 'DELETE']);

/**
 * A fase de cada erro de rede, guardada fora do erro. Um erro sem fase veio de uma resposta HTTP.
 */
const failurePhases = new WeakMap<object, FailurePhase>();

function hasNotOpenedEvidence(value: unknown): boolean {
  if (typeof value !== 'object' || value === null) return false;
  const { code, syscall } = value as { code?: unknown; syscall?: unknown };
  return (
    (typeof code === 'string' && NOT_OPENED_CODES.has(code)) ||
    (typeof syscall === 'string' && NOT_OPENED_SYSCALLS.has(syscall))
  );
}

/**
 * Classifica a falha do `fetch` ou da leitura do corpo pela causa que o Node informa.
 *
 * `notOpened` só com evidência: um código ou uma chamada de sistema da abertura da conexão na causa
 * do erro. Quando a causa agrupa uma falha por endereço (`AggregateError`), todas precisam trazer a
 * evidência. Todo o resto é `maybeSent`: timeout do SDK (`AbortError`), socket fechado depois do
 * envio (`UND_ERR_SOCKET`, `ECONNRESET`), corpo 2xx ilegível (`SyntaxError`) e causa sem código.
 *
 * Formas medidas em 2026-12-09 no Node 24.13.1: porta fechada dá `ECONNREFUSED` com `connect`, e a
 * conexão que não completa dá `UND_ERR_CONNECT_TIMEOUT`. `tests/unit/http-retry-wire.test.ts`
 * confere as formas com o `fetch` real.
 *
 * @internal
 */
export function classifyFetchFailure(error: unknown): Exclude<FailurePhase, 'local'> {
  const cause = typeof error === 'object' && error !== null
    ? (error as { cause?: unknown }).cause
    : undefined;
  if (typeof cause !== 'object' || cause === null) return 'maybeSent';

  const items = (cause as { errors?: unknown }).errors;
  if (cause instanceof AggregateError || Array.isArray(items)) {
    const list: unknown[] = Array.isArray(items) ? items : [];
    return list.length > 0 && list.every(hasNotOpenedEvidence) ? 'notOpened' : 'maybeSent';
  }

  return hasNotOpenedEvidence(cause) ? 'notOpened' : 'maybeSent';
}

function isIdempotentMethod(method: string): boolean {
  return IDEMPOTENT_METHODS.has(method.toUpperCase());
}

/**
 * `POST` ou `PATCH` que pode ter chegado ao servidor: resposta 5xx ou falha `maybeSent`. A falha
 * `local`, a `notOpened` e as respostas 4xx, inclusive 429, não deixam dúvida.
 */
function isOutcomeUnknown(method: string, error: NfeError, phase: FailurePhase | undefined): boolean {
  if (isIdempotentMethod(method)) return false;
  if (phase === 'maybeSent') return true;
  return phase === undefined && typeof error.status === 'number' && error.status >= 500;
}

// ============================================================================
// HTTP Client Implementation
// ============================================================================

export class HttpClient {
  private readonly config: HttpConfig;

  constructor(config: HttpConfig) {
    this.config = config;
    this.validateFetchSupport();
  }

  // --------------------------------------------------------------------------
  // Public HTTP Methods
  // --------------------------------------------------------------------------

  async get<T = unknown>(
    path: string,
    params?: Record<string, unknown>,
    customHeaders?: Record<string, string>
  ): Promise<HttpResponse<T>> {
    const url = this.buildUrl(path, params);
    return this.request<T>('GET', url, undefined, customHeaders);
  }

  async post<T = unknown>(path: string, data?: unknown): Promise<HttpResponse<T>> {
    const url = this.buildUrl(path);
    return this.request<T>('POST', url, data);
  }

  async put<T = unknown>(path: string, data?: unknown): Promise<HttpResponse<T>> {
    const url = this.buildUrl(path);
    return this.request<T>('PUT', url, data);
  }

  async delete<T = unknown>(path: string): Promise<HttpResponse<T>> {
    const url = this.buildUrl(path);
    return this.request<T>('DELETE', url);
  }

  async patch<T = unknown>(path: string, data?: unknown): Promise<HttpResponse<T>> {
    const url = this.buildUrl(path);
    return this.request<T>('PATCH', url, data);
  }

  /**
   * HEAD request — returns status/headers, no body. Non-2xx still throws via the
   * error factory (e.g. 404 → NotFoundError), so callers checking existence
   * should catch NotFoundError and treat it as "not found".
   */
  async head(path: string): Promise<HttpResponse<void>> {
    const url = this.buildUrl(path);
    return this.request<void>('HEAD', url);
  }

  /**
   * GET request expecting a binary buffer response (e.g., PDF, XML downloads).
   *
   * Sends an Accept header for the given content type and returns the response body as a Buffer.
   */
  async getBuffer(path: string, accept: string = 'application/octet-stream'): Promise<HttpResponse<Buffer>> {
    const url = this.buildUrl(path);
    return this.request<Buffer>('GET', url, undefined, { 'Accept': accept });
  }

  // --------------------------------------------------------------------------
  // Core Request Method with Retry Logic
  // --------------------------------------------------------------------------

  private async request<T>(
    method: string,
    url: string,
    data?: unknown,
    customHeaders?: Record<string, string>
  ): Promise<HttpResponse<T>> {
    const { maxRetries, baseDelay } = this.config.retryConfig;
    let lastError: NfeError | undefined;

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        const response = await this.executeRequest<T>(method, url, data, customHeaders);
        return response;
      } catch (error) {
        lastError = error as NfeError;
        const phase = failurePhases.get(lastError);

        if (attempt >= maxRetries || !this.shouldRetry(method, lastError, phase)) {
          if (isOutcomeUnknown(method, lastError, phase)) {
            markOutcomeUnknown(lastError);
          }
          throw lastError;
        }

        // Wait before retry (exponential backoff)
        const delay = this.calculateRetryDelay(attempt, baseDelay);
        await this.sleep(delay);
      }
    }

    throw lastError || new ConnectionError('Request failed after all retries');
  }

  // --------------------------------------------------------------------------
  // Single Request Execution
  // --------------------------------------------------------------------------

  private async executeRequest<T>(
    method: string,
    url: string,
    data?: unknown,
    customHeaders?: Record<string, string>
  ): Promise<HttpResponse<T>> {
    // Montagem local, fora do try classificado: um erro aqui (por exemplo, um objeto circular no
    // corpo) acontece antes de qualquer envio. Ele chega ao chamador na primeira tentativa, como
    // ConnectionError, a mesma classe de até a 6.0.2. Até a 6.0.2, ele era repetido 3 vezes.
    let headers: Record<string, string>;
    let body: unknown;
    try {
      headers = this.buildHeaders(data, customHeaders);
      body = this.buildBody(data);
    } catch (error) {
      const localError = new ConnectionError('Connection error', error);
      failurePhases.set(localError, 'local');
      throw localError;
    }

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), this.config.timeout);

    try {
      const response = await fetch(url, {
        method: method.toUpperCase(),
        headers,
        body,
        signal: controller.signal,
      });

      clearTimeout(timeoutId);

      return await this.processResponse<T>(response);

    } catch (error) {
      clearTimeout(timeoutId);

      // Re-throw NfeError instances (from handleErrorResponse)
      if (error instanceof NfeError) {
        throw error;
      }

      // A fase sai daqui, onde a causa original do fetch ainda está à mão.
      const phase = classifyFetchFailure(error);
      let networkError: NfeError;
      if (error instanceof Error) {
        networkError = error.name === 'AbortError'
          ? new TimeoutError(`Request timeout after ${this.config.timeout}ms`, error)
          : ErrorFactory.fromNetworkError(error);
      } else {
        networkError = new ConnectionError('Unknown network error', error);
      }
      failurePhases.set(networkError, phase);
      throw networkError;
    }
  }

  // --------------------------------------------------------------------------
  // Response Processing
  // --------------------------------------------------------------------------

  private async processResponse<T>(response: any): Promise<HttpResponse<T>> {
    // Special handling for NFE.io async responses (202 with location)
    if (response.status === 202) {
      const location = response.headers.get('location');
      if (location) {
        return {
          data: {
            code: 202,
            status: 'pending',
            location
          } as T,
          status: response.status,
          headers: this.extractHeaders(response)
        };
      }
    }

    // Handle 204 No Content
    if (response.status === 204) {
      return {
        data: {} as T,
        status: response.status,
        headers: this.extractHeaders(response)
      };
    }

    // Handle error responses
    if (!response.ok) {
      await this.handleErrorResponse(response);
    }

    // Parse successful response
    const data = await this.parseResponseData<T>(response);

    return {
      data,
      status: response.status,
      headers: this.extractHeaders(response)
    };
  }

  private async parseResponseData<T>(response: any): Promise<T> {
    const contentType = response.headers.get('content-type') || '';

    if (contentType.includes('application/json')) {
      return response.json() as Promise<T>;
    }

    if (contentType.includes('application/pdf') || contentType.includes('application/xml')) {
      const buffer = await response.arrayBuffer();
      return Buffer.from(buffer) as unknown as T;
    }

    // Default to text
    return response.text() as unknown as T;
  }

  private async handleErrorResponse(response: any): Promise<never> {
    let errorData: unknown;

    try {
      const contentType = response.headers.get('content-type') || '';
      // Lê o texto primeiro: um corpo vazio ou inválido declarado como JSON não pode apagar a
      // mensagem. `application/problem+json` (RFC 9457) também é JSON.
      const text: string = await response.text();
      errorData = text;
      if (text.trim() !== '' && /json/i.test(contentType)) {
        try {
          errorData = JSON.parse(text);
        } catch {
          // Corpo que não é JSON: segue o texto cru.
        }
      }
    } catch {
      // Ignore parse errors, use status as fallback
      errorData = { status: response.status, statusText: response.statusText };
    }

    // Extract error message from response data
    const message = this.extractErrorMessage(errorData, response.status);

    throw ErrorFactory.fromHttpResponse(response.status, errorData, message);
  }

  /**
   * Extrai a mensagem de erro do corpo devolvido pela API.
   *
   * A plataforma usa QUATRO envelopes distintos, todos medidos ao vivo em
   * 2026-09-02 (e o de ModelState capturado em `tests/fixtures/live-contracts/`):
   *
   *   "pageCount must be between 1 and 50"                    string JSON crua
   *   {"code":40001,"message":"environment has to be ..."}    campo `message`
   *   {"errors":[{"message":"access key is not valid"}]}      lista (hosts de consulta)
   *   {"title":"...","errors":{"file":["The File field ..."]}} ProblemDetails/ModelState
   *
   * Só os dois primeiros eram tratados. Nos outros dois a mensagem real era
   * descartada e o chamador recebia `HTTP 400 error` — literalmente o status que
   * ele já tinha. Foi assim que o campo errado no upload de certificado
   * (`The File field is required.`) ficou invisível por meses.
   */
  private extractErrorMessage(data: unknown, status: number): string {
    if (typeof data === 'object' && data !== null) {
      const errorObj = data as Record<string, unknown>;

      // Try common error message fields
      if (typeof errorObj.message === 'string') return errorObj.message;
      if (typeof errorObj.error === 'string') return errorObj.error;
      if (typeof errorObj.detail === 'string') return errorObj.detail;
      if (typeof errorObj.details === 'string') return errorObj.details;

      const fromErrors = this.extractFromErrorsField(errorObj.errors);
      if (fromErrors) return fromErrors;

      // ProblemDetails sem detalhe por campo: `title` é o que sobra.
      if (typeof errorObj.title === 'string') return errorObj.title;
    }

    if (typeof data === 'string') {
      return data;
    }

    return `HTTP ${status} error`;
  }

  /**
   * Lê o campo `errors`, que vem em duas formas conforme o serviço:
   * lista de `{message}` (hosts de consulta) ou mapa `campo -> string[]`
   * (ModelState do ASP.NET).
   */
  private extractFromErrorsField(errors: unknown): string | undefined {
    if (!errors || typeof errors !== 'object') return undefined;

    if (Array.isArray(errors)) {
      const messages = errors
        .map(item => {
          if (typeof item === 'string') return item;
          if (item && typeof item === 'object') {
            const message = (item as Record<string, unknown>).message;
            if (typeof message === 'string') return message;
          }
          return undefined;
        })
        .filter((m): m is string => Boolean(m));

      return messages.length > 0 ? messages.join('; ') : undefined;
    }

    // ModelState: { campo: ["mensagem", ...] }
    const parts: string[] = [];
    for (const [field, value] of Object.entries(errors as Record<string, unknown>)) {
      const messages = Array.isArray(value)
        ? value.filter((v): v is string => typeof v === 'string')
        : typeof value === 'string'
          ? [value]
          : [];
      if (messages.length > 0) parts.push(`${field}: ${messages.join(', ')}`);
    }

    return parts.length > 0 ? parts.join('; ') : undefined;
  }

  // --------------------------------------------------------------------------
  // URL and Header Building
  // --------------------------------------------------------------------------

  private buildUrl(path: string, params?: Record<string, unknown>): string {
    const baseUrl = this.config.baseUrl.replace(/\/$/, ''); // Remove trailing slash
    const cleanPath = path.replace(/^\//, ''); // Remove leading slash
    let url = `${baseUrl}/${cleanPath}`;

    if (params && Object.keys(params).length > 0) {
      const searchParams = new URLSearchParams();
      for (const [key, value] of Object.entries(params)) {
        if (value !== undefined && value !== null) {
          searchParams.append(key, String(value));
        }
      }
      const queryString = searchParams.toString();
      if (queryString) {
        url += `?${queryString}`;
      }
    }

    return url;
  }

  private buildHeaders(data?: unknown, customHeaders?: Record<string, string>): Record<string, string> {
    const headers: Record<string, string> = {
      Authorization: this.config.apiKey,
      'Accept': 'application/json',
      'User-Agent': this.getUserAgent(),
    };

    // Add Content-Type for requests with body (but not FormData)
    if (data !== undefined && data !== null && !this.isFormData(data)) {
      headers['Content-Type'] = 'application/json';
    }

    // Merge custom headers (allowing override of defaults). Header names are case-insensitive
    // on the wire, so drop any default stored under another casing before assigning the
    // override. Otherwise `authorization` and `Authorization` would be joined into one value.
    if (customHeaders) {
      for (const [name, value] of Object.entries(customHeaders)) {
        const lower = name.toLowerCase();
        for (const existing of Object.keys(headers)) {
          if (existing.toLowerCase() === lower) delete headers[existing];
        }
        headers[name] = value;
      }
    }

    return headers;
  }

  private buildBody(data?: unknown): string | any | undefined {
    if (data === undefined || data === null) {
      return undefined;
    }

    // Handle FormData (for file uploads)
    if (this.isFormData(data)) {
      return data as any;
    }

    // Default to JSON
    return JSON.stringify(data);
  }

  private isFormData(data: unknown): boolean {
    return typeof FormData !== 'undefined' && data instanceof FormData;
  }

  /**
   * Identificação do SDK no fio.
   *
   * Nome e versão vêm de `src/version.ts`, gerado do `package.json` — NÃO fixar
   * literal aqui. Até 2026-09-02 esta função devolvia `@nfe-io/sdk@3.0.0`: nome de
   * pacote que não existe (o publicado é `nfe-io`) e versão três majors atrás.
   * Com esse valor, nenhuma requisição dizia qual versão do SDK a enviou.
   */
  private getUserAgent(): string {
    const nodeVersion = process.version;
    const platform = process.platform;

    return `${PACKAGE_NAME}@${VERSION} node/${nodeVersion} (${platform})`;
  }

  private extractHeaders(response: any): Record<string, string> {
    const headers: Record<string, string> = {};
    response.headers.forEach((value: any, key: any) => {
      headers[key] = value;
    });
    return headers;
  }

  // --------------------------------------------------------------------------
  // Retry Logic
  // --------------------------------------------------------------------------

  /**
   * Decide se a requisição pode sair de novo, pelo método e pela fase da falha (issue #62).
   *
   * - `GET`, `HEAD`, `PUT` e `DELETE` repetem como até a 6.0.2: em 429, em 5xx e em falha de rede,
   *   inclusive o timeout.
   * - `POST` e `PATCH` repetem só quando a conexão não abriu. Eles não são idempotentes, e a API não
   *   deduplica a emissão: repetir depois de um timeout ou de um 5xx pode criar uma segunda nota.
   * - Nenhum método repete uma resposta 4xx diferente de 429 nem uma falha local.
   *
   * `retryConfig` controla quantas vezes e quanto esperar. Ele não muda quais métodos repetem.
   */
  private shouldRetry(method: string, error: NfeError, phase: FailurePhase | undefined): boolean {
    if (phase === 'local') {
      return false;
    }

    if (!isIdempotentMethod(method)) {
      return phase === 'notOpened';
    }

    // Always retry rate limits (with backoff)
    if (error instanceof RateLimitError) {
      return true;
    }

    // Don't retry client errors (4xx) - these are permanent errors
    if (error.code && error.code >= 400 && error.code < 500) {
      return false;
    }

    // Retry server errors (5xx) and network errors
    return true;
  }

  private calculateRetryDelay(attempt: number, baseDelay: number): number {
    const { maxDelay = 30000, backoffMultiplier = 2 } = this.config.retryConfig;

    // Exponential backoff with jitter
    const exponentialDelay = baseDelay * Math.pow(backoffMultiplier, attempt);
    const jitter = Math.random() * 0.1 * exponentialDelay; // 10% jitter

    return Math.min(exponentialDelay + jitter, maxDelay);
  }

  private sleep(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  // --------------------------------------------------------------------------
  // Validation
  // --------------------------------------------------------------------------

  private validateFetchSupport(): void {
    if (typeof fetch === 'undefined') {
      throw ErrorFactory.fromNodeVersionError(process.version);
    }

    if (typeof AbortController === 'undefined') {
      throw new ConnectionError(
        'AbortController is not available. This should not happen in Node.js 18+.'
      );
    }
  }
}

// ============================================================================
// HTTP Client Factory
// ============================================================================

export function createHttpClient(config: HttpConfig): HttpClient {
  return new HttpClient(config);
}

// ============================================================================
// Utility Functions
// ============================================================================

/**
 * Create default retry configuration
 */
export function createDefaultRetryConfig(): Required<RetryConfig> {
  return {
    maxRetries: 3,
    baseDelay: 1000,
    maxDelay: 30000,
    backoffMultiplier: 2,
  };
}

/**
 * Build HTTP config from SDK config
 */
export function buildHttpConfig(apiKey: string, baseUrl: string, timeout: number, retryConfig: RetryConfig): HttpConfig {
  return {
    apiKey,
    baseUrl,
    timeout,
    retryConfig,
  };
}
