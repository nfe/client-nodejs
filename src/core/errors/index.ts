/**
 * NFE.io SDK v3 - Error Classes
 *
 * Comprehensive error handling system that maintains compatibility
 * with v2 error types while providing modern TypeScript benefits
 */

// ============================================================================
// Base Error Class
// ============================================================================

export class NfeError extends Error {
  public readonly type: string = 'NfeError';
  public readonly code?: number | undefined;
  public readonly status?: number | undefined;
  public readonly details?: unknown;
  public readonly raw?: unknown;

  /**
   * `true` when a `POST` or `PATCH` may have reached the server and the SDK does not know the
   * result: a timeout, a connection that dropped after the request was sent, a 5xx response, a 2xx
   * response with an unreadable body, or an NFS-e issuance accepted (202) without a `Location`
   * header. The document may have been created.
   *
   * Check before you send again. The SDK does not repeat these requests, and the API does not
   * deduplicate an issuance. For an NFS-e, use `serviceInvoices.retrieveByExternalId` with the
   * `externalId` you sent. For an NF-e or an NFC-e, list with `q: 'serie:<serie> AND number:<number>'`
   * when you sent the series and the number.
   *
   * The SDK only sets `true`. In every other error, the field is absent.
   */
  declare readonly outcomeUnknown?: boolean;

  constructor(message: string, details?: unknown, code?: number) {
    super(message);
    this.name = this.constructor.name;
    this.code = code;
    this.status = code; // Alias for compatibility
    this.details = details;
    this.raw = details;

    // Ensure proper prototype chain for instanceof checks
    Object.setPrototypeOf(this, new.target.prototype);

    // Capture stack trace if available (Node.js specific)
    if ('captureStackTrace' in Error && typeof (Error as any).captureStackTrace === 'function') {
      (Error as any).captureStackTrace(this, this.constructor);
    }
  }

  // Alias for statusCode (used in tests)
  get statusCode(): number | undefined {
    return this.code;
  }

  /** Convert error to JSON for logging/debugging */
  toJSON() {
    const json: {
      type: string;
      name: string;
      message: string;
      code: number | undefined;
      details: unknown;
      stack: string | undefined;
      outcomeUnknown?: true;
    } = {
      type: this.type,
      name: this.name,
      message: this.message,
      code: this.code,
      details: this.details,
      stack: this.stack,
    };
    // Só o erro marcado traz o campo, para o log mostrar o resultado incerto.
    if (this.outcomeUnknown === true) json.outcomeUnknown = true;
    return json;
  }
}

/**
 * Marca o erro com `outcomeUnknown` e devolve o mesmo erro, para `throw markOutcomeUnknown(erro)`.
 *
 * Uso interno do SDK: `src/index.ts` não exporta esta função. Quem decide quando marcar é a camada
 * HTTP (`POST` e `PATCH` com 5xx ou falha "talvez enviado") e o `create` da NFS-e (202 sem
 * `Location`). O campo não muda a classe, a mensagem, o `code` nem o `status` do erro.
 */
export function markOutcomeUnknown<E extends NfeError>(error: E): E {
  (error as { outcomeUnknown?: boolean }).outcomeUnknown = true;
  return error;
}

// ============================================================================
// HTTP-specific Errors (maintain v2 compatibility)
// ============================================================================

export class AuthenticationError extends NfeError {
  public override readonly type = 'AuthenticationError';

  constructor(message = 'Invalid API key or authentication failed', details?: unknown) {
    super(message, details, 401);
  }
}

export class ValidationError extends NfeError {
  public override readonly type = 'ValidationError';

  /**
   * @param code Status HTTP real da resposta. O padrão é 400. Os outros 4xx sem classe própria
   * (como o 422) chegam aqui com o status que a API devolveu.
   */
  constructor(message = 'Invalid request data', details?: unknown, code = 400) {
    super(message, details, code);
  }
}

/** Permissão que a chave de API não tem, como a API informa em `missingPermission`. */
export interface MissingPermission {
  /** Chave da permissão, por exemplo `taxpayer:read`. */
  key: string;
  [field: string]: unknown;
}

/** Lê o corpo de erro como objeto. Aceita objeto já lido ou texto com JSON. */
function readProblemBody(details: unknown): Record<string, unknown> | undefined {
  let body = details;
  if (typeof body === 'string') {
    const text = body.trim();
    if (!text.startsWith('{')) return undefined;
    try {
      body = JSON.parse(text);
    } catch {
      return undefined;
    }
  }
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return undefined;
  return body as Record<string, unknown>;
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

/**
 * A API recusou a permissão (403). A chave é válida, mas não tem acesso ao recurso.
 *
 * Não herda de `ValidationError`: o pedido não tem dado inválido. Quem testava `instanceof
 * ValidationError` para tratar o 403 passa a testar `PermissionDeniedError`.
 *
 * Quando o corpo é `application/problem+json`, o erro expõe `problemType`, `title`, `detail`,
 * `reason` e `missingPermission`. O campo `type` continua sendo o nome da classe, como em todo
 * `NfeError`; por isso o campo `type` do corpo se chama `problemType`. Sem corpo (um `HEAD`), esses
 * campos ficam ausentes.
 */
export class PermissionDeniedError extends NfeError {
  public override readonly type = 'PermissionDeniedError';

  /** Campo `type` do problem+json: URL do tipo do problema. */
  public readonly problemType?: string | undefined;
  public readonly title?: string | undefined;
  public readonly detail?: string | undefined;
  /** Código de motivo, como `token.permission_not_granted` ou `token.resource_out_of_scope`. */
  public readonly reason?: string | undefined;
  /** Permissão que falta. Só vem em `token.permission_not_granted`. */
  public readonly missingPermission?: MissingPermission | undefined;

  constructor(message = 'Access forbidden', details?: unknown) {
    super(message, details, 403);
    const body = readProblemBody(details);
    if (!body) return;
    this.problemType = optionalString(body.type);
    this.title = optionalString(body.title);
    this.detail = optionalString(body.detail);
    this.reason = optionalString(body.reason);
    const missing = body.missingPermission;
    if (
      typeof missing === 'object' &&
      missing !== null &&
      typeof (missing as Record<string, unknown>).key === 'string'
    ) {
      this.missingPermission = missing as MissingPermission;
    }
  }
}

export class NotFoundError extends NfeError {
  public override readonly type = 'NotFoundError';

  constructor(message = 'Resource not found', details?: unknown) {
    super(message, details, 404);
  }
}

export class ConflictError extends NfeError {
  public override readonly type = 'ConflictError';

  constructor(message = 'Resource conflict', details?: unknown) {
    super(message, details, 409);
  }
}

export class RateLimitError extends NfeError {
  public override readonly type = 'RateLimitError';

  constructor(message = 'Rate limit exceeded', details?: unknown) {
    super(message, details, 429);
  }
}

export class ServerError extends NfeError {
  public override readonly type = 'ServerError';

  constructor(message = 'Internal server error', details?: unknown, code = 500) {
    super(message, details, code);
  }
}

// ============================================================================
// Connection/Network Errors
// ============================================================================

export class ConnectionError extends NfeError {
  public override readonly type = 'ConnectionError';

  constructor(message = 'Connection error', details?: unknown) {
    super(message, details);
  }
}

export class TimeoutError extends NfeError {
  public override readonly type = 'TimeoutError';

  constructor(message = 'Request timeout', details?: unknown) {
    super(message, details);
  }
}

// ============================================================================
// SDK-specific Errors
// ============================================================================

export class ConfigurationError extends NfeError {
  public override readonly type = 'ConfigurationError';

  constructor(message = 'SDK configuration error', details?: unknown) {
    super(message, details);
  }
}

export class PollingTimeoutError extends NfeError {
  public override readonly type = 'PollingTimeoutError';

  constructor(message = 'Polling timeout - operation still in progress', details?: unknown) {
    super(message, details);
  }
}

export class InvoiceProcessingError extends NfeError {
  public override readonly type = 'InvoiceProcessingError';

  constructor(message = 'Invoice processing failed', details?: unknown) {
    super(message, details);
  }
}

// ============================================================================
// Error Factory (maintains v2 compatibility)
// ============================================================================

export class ErrorFactory {
  /**
   * Create error from HTTP response (maintains v2 ResourceError.generate pattern)
   */
  static fromHttpResponse(status: number, data?: unknown, message?: string): NfeError {
    const errorMessage = message || this.getDefaultMessage(status);

    switch (status) {
      case 400:
        return new ValidationError(errorMessage, data);
      case 401:
        return new AuthenticationError(errorMessage, data);
      case 403:
        return new PermissionDeniedError(errorMessage, data);
      case 404:
        return new NotFoundError(errorMessage, data);
      case 409:
        return new ConflictError(errorMessage, data);
      case 429:
        return new RateLimitError(errorMessage, data);
      case 500:
      case 502:
      case 503:
      case 504:
        return new ServerError(errorMessage, data, status);
      default:
        if (status >= 400 && status < 500) {
          return new ValidationError(errorMessage, data, status);
        }
        if (status >= 500) {
          return new ServerError(errorMessage, data, status);
        }
        return new NfeError(errorMessage, data, status);
    }
  }

  /**
   * Create error from fetch/network issues
   */
  static fromNetworkError(error: Error): NfeError {
    if (error.name === 'AbortError' || error.message.includes('timeout')) {
      return new TimeoutError('Request timeout', error);
    }

    if (error.message.includes('fetch')) {
      return new ConnectionError('Network connection failed', error);
    }

    return new ConnectionError('Connection error', error);
  }

  /**
   * Create error from Node.js version check
   */
  static fromNodeVersionError(nodeVersion: string): ConfigurationError {
    return new ConfigurationError(
      `NFE.io SDK v3 requires Node.js 18+ (for native fetch support). Current version: ${nodeVersion}`,
      { nodeVersion, requiredVersion: '>=18.0.0' }
    );
  }

  /**
   * Create error from missing API key
   */
  static fromMissingApiKey(): ConfigurationError {
    return new ConfigurationError(
      'API key is required. Pass it in NfeConfig or set NFE_API_KEY environment variable.',
      { configField: 'apiKey' }
    );
  }

  private static getDefaultMessage(status: number): string {
    const messages: Record<number, string> = {
      400: 'Invalid request data',
      401: 'Invalid API key or authentication failed',
      403: 'Access forbidden',
      404: 'Resource not found',
      409: 'Resource conflict',
      429: 'Rate limit exceeded',
      500: 'Internal server error',
      502: 'Bad gateway',
      503: 'Service unavailable',
      504: 'Gateway timeout',
    };

    return messages[status] || `HTTP ${status} error`;
  }
}

// ============================================================================
// Error Type Guards
// ============================================================================

export function isNfeError(error: unknown): error is NfeError {
  return error instanceof NfeError;
}

export function isAuthenticationError(error: unknown): error is AuthenticationError {
  return error instanceof AuthenticationError;
}

export function isValidationError(error: unknown): error is ValidationError {
  return error instanceof ValidationError;
}

export function isPermissionDeniedError(error: unknown): error is PermissionDeniedError {
  return error instanceof PermissionDeniedError;
}

export function isNotFoundError(error: unknown): error is NotFoundError {
  return error instanceof NotFoundError;
}

export function isConnectionError(error: unknown): error is ConnectionError {
  return error instanceof ConnectionError;
}

export function isTimeoutError(error: unknown): error is TimeoutError {
  return error instanceof TimeoutError;
}

export function isPollingTimeoutError(error: unknown): error is PollingTimeoutError {
  return error instanceof PollingTimeoutError;
}

// ============================================================================
// Legacy Aliases (for v2 compatibility)
// ============================================================================

/** @deprecated Use ValidationError instead */
export const BadRequestError = ValidationError;

/** @deprecated Use NfeError instead */
export const APIError = NfeError;

/** @deprecated Use ServerError instead */
export const InternalServerError = ServerError;

// Export all error types
export const ErrorTypes = {
  NfeError,
  AuthenticationError,
  ValidationError,
  PermissionDeniedError,
  NotFoundError,
  ConflictError,
  RateLimitError,
  ServerError,
  ConnectionError,
  TimeoutError,
  ConfigurationError,
  PollingTimeoutError,
  InvoiceProcessingError,
  // Legacy aliases
  BadRequestError,
  APIError,
  InternalServerError,
} as const;

export type ErrorType = keyof typeof ErrorTypes;
