/**
 * Erro 403 e status real dos outros 4xx (issue #66).
 *
 * Até a 6.0.3, o 403 virava `ValidationError` com status 400, e o corpo `problem+json` ficava como
 * texto JSON na `message`. Cobre o `ErrorFactory` e a leitura do corpo no cliente HTTP.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  ErrorFactory,
  NfeError,
  PermissionDeniedError,
  ValidationError,
  isPermissionDeniedError,
  isValidationError,
} from '../../src/index.js';
import { HttpClient, buildHttpConfig } from '../../src/core/http/client';
import { TEST_API_KEY } from '../setup';

const PROBLEM_403 = {
  type: 'https://nfe.io/problems/token/permission-not-granted',
  title: 'Permission not granted',
  detail: 'The token does not have the permission taxpayer:read.',
  status: 403,
  reason: 'token.permission_not_granted',
  missingPermission: { key: 'taxpayer:read', name: 'Consultar emitente' },
};

function headers(contentType?: string): any {
  return {
    get: (key: string) => (key.toLowerCase() === 'content-type' ? (contentType ?? null) : null),
    entries: () => (contentType ? [['content-type', contentType]] : []).values(),
    forEach: () => undefined,
  };
}

function response(status: number, contentType: string | undefined, body: unknown): any {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return {
    ok: false,
    status,
    statusText: 'Error',
    headers: headers(contentType),
    json: async () => JSON.parse(text),
    text: async () => text,
  };
}

describe('PermissionDeniedError (issue #66)', () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  let http: HttpClient;

  beforeEach(() => {
    fetchMock = vi.fn();
    global.fetch = fetchMock as any;
    http = new HttpClient(
      buildHttpConfig(TEST_API_KEY, 'https://api.nfe.io/v1', 10000, {
        maxRetries: 0,
        baseDelay: 1,
      })
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function failure(call: () => Promise<unknown>): Promise<any> {
    try {
      await call();
    } catch (error) {
      return error;
    }
    throw new Error('esperava um erro');
  }

  describe('ErrorFactory', () => {
    it('403 vira PermissionDeniedError com status 403', () => {
      const error = ErrorFactory.fromHttpResponse(403, PROBLEM_403, 'x');
      expect(error).toBeInstanceOf(PermissionDeniedError);
      expect(error).toBeInstanceOf(NfeError);
      expect(error).not.toBeInstanceOf(ValidationError);
      expect(error.status).toBe(403);
      expect(error.code).toBe(403);
      expect(error.type).toBe('PermissionDeniedError');
      expect(error.name).toBe('PermissionDeniedError');
    });

    it.each([400, 405, 410, 422])('%i vira ValidationError com o status real', status => {
      const error = ErrorFactory.fromHttpResponse(status, { message: 'x' });
      expect(error).toBeInstanceOf(ValidationError);
      expect(error.status).toBe(status);
      expect(error.statusCode).toBe(status);
    });

    it('o construtor de ValidationError mantém 400 como padrão', () => {
      expect(new ValidationError('x').status).toBe(400);
    });

    it('isPermissionDeniedError só aceita PermissionDeniedError', () => {
      expect(isPermissionDeniedError(new PermissionDeniedError())).toBe(true);
      expect(isPermissionDeniedError(new ValidationError('x'))).toBe(false);
      expect(isPermissionDeniedError(new Error('x'))).toBe(false);
      expect(isValidationError(new PermissionDeniedError())).toBe(false);
    });
  });

  describe('campos do problem+json', () => {
    it('expõe type, title, detail, reason e missingPermission', () => {
      const error = new PermissionDeniedError('x', PROBLEM_403);
      expect(error.problemType).toBe(PROBLEM_403.type);
      expect(error.title).toBe('Permission not granted');
      expect(error.detail).toBe(PROBLEM_403.detail);
      expect(error.reason).toBe('token.permission_not_granted');
      expect(error.missingPermission?.key).toBe('taxpayer:read');
      expect(error.details).toEqual(PROBLEM_403);
    });

    it('token.resource_out_of_scope não traz missingPermission', () => {
      const error = new PermissionDeniedError('x', {
        type: 'https://nfe.io/problems/token/resource-out-of-scope',
        title: 'Resource out of scope',
        status: 403,
        reason: 'token.resource_out_of_scope',
      });
      expect(error.reason).toBe('token.resource_out_of_scope');
      expect(error.missingPermission).toBeUndefined();
    });

    it('lê o JSON que chegou como texto', () => {
      const error = new PermissionDeniedError('x', JSON.stringify(PROBLEM_403));
      expect(error.reason).toBe('token.permission_not_granted');
      expect(error.missingPermission?.key).toBe('taxpayer:read');
    });

    it('ignora missingPermission sem key', () => {
      const error = new PermissionDeniedError('x', { missingPermission: { name: 'x' } });
      expect(error.missingPermission).toBeUndefined();
    });

    it.each([['texto puro'], [''], [undefined], [null], [['lista']], ['{quebrado']])(
      'corpo %j não preenche os campos',
      body => {
        const error = new PermissionDeniedError('Access forbidden', body);
        expect(error.status).toBe(403);
        expect(error.reason).toBeUndefined();
        expect(error.missingPermission).toBeUndefined();
        expect(error.problemType).toBeUndefined();
      }
    );
  });

  describe('pelo cliente HTTP', () => {
    it('403 com application/problem+json: classe, status, message e campos', async () => {
      fetchMock.mockResolvedValue(response(403, 'application/problem+json', PROBLEM_403));
      const error = await failure(() => http.get('/companies'));
      expect(error).toBeInstanceOf(PermissionDeniedError);
      expect(error.status).toBe(403);
      expect(error.message).toBe(PROBLEM_403.detail);
      expect(error.message).not.toContain('{');
      expect(error.reason).toBe('token.permission_not_granted');
      expect(error.missingPermission.key).toBe('taxpayer:read');
      expect(error.details).toEqual(PROBLEM_403);
    });

    it('403 com problem+json e charset', async () => {
      fetchMock.mockResolvedValue(
        response(403, 'application/problem+json; charset=utf-8', PROBLEM_403)
      );
      const error = await failure(() => http.get('/companies'));
      expect(error.missingPermission.key).toBe('taxpayer:read');
    });

    it('403 sem detail usa o title na message', async () => {
      const { detail: _detail, ...semDetail } = PROBLEM_403;
      fetchMock.mockResolvedValue(response(403, 'application/problem+json', semDetail));
      const error = await failure(() => http.get('/companies'));
      expect(error.message).toBe('Permission not granted');
    });

    it('403 com JSON comum', async () => {
      fetchMock.mockResolvedValue(
        response(403, 'application/json', { message: 'Forbidden', reason: 'token.resource_out_of_scope' })
      );
      const error = await failure(() => http.get('/companies'));
      expect(error).toBeInstanceOf(PermissionDeniedError);
      expect(error.message).toBe('Forbidden');
      expect(error.reason).toBe('token.resource_out_of_scope');
    });

    it('403 com texto puro', async () => {
      fetchMock.mockResolvedValue(response(403, 'text/plain', 'Forbidden'));
      const error = await failure(() => http.get('/companies'));
      expect(error).toBeInstanceOf(PermissionDeniedError);
      expect(error.status).toBe(403);
      expect(error.message).toBe('Forbidden');
      expect(error.reason).toBeUndefined();
    });

    it('403 de HEAD, sem corpo e sem content-type', async () => {
      fetchMock.mockResolvedValue(response(403, undefined, ''));
      const error = await failure(() => http.request('/companies/x', { method: 'HEAD' }));
      expect(error).toBeInstanceOf(PermissionDeniedError);
      expect(error.status).toBe(403);
      expect(error.message).toBe('Access forbidden');
      expect(error.missingPermission).toBeUndefined();
    });

    it('400 com problem+json continua ValidationError com status 400', async () => {
      fetchMock.mockResolvedValue(
        response(400, 'application/problem+json', { title: 'Bad request', detail: 'campo x', status: 400 })
      );
      const error = await failure(() => http.get('/x'));
      expect(error).toBeInstanceOf(ValidationError);
      expect(error.status).toBe(400);
      expect(error.message).toBe('campo x');
    });

    it('422 vira ValidationError com status 422', async () => {
      fetchMock.mockResolvedValue(
        response(422, 'application/problem+json', { title: 'Unprocessable', detail: 'regra', status: 422 })
      );
      const error = await failure(() => http.get('/x'));
      expect(error).toBeInstanceOf(ValidationError);
      expect(error.status).toBe(422);
      expect(error.message).toBe('regra');
    });

    it('422 sem corpo (HEAD) mantém o status 422', async () => {
      fetchMock.mockResolvedValue(response(422, undefined, ''));
      const error = await failure(() => http.request('/x', { method: 'HEAD' }));
      expect(error).toBeInstanceOf(ValidationError);
      expect(error.status).toBe(422);
    });

    it('403 não é repetido, nem em GET', async () => {
      const comRetry = new HttpClient(
        buildHttpConfig(TEST_API_KEY, 'https://api.nfe.io/v1', 10000, { maxRetries: 3, baseDelay: 1 })
      );
      fetchMock.mockResolvedValue(response(403, 'application/problem+json', PROBLEM_403));
      await failure(() => comRetry.get('/companies'));
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
  });
});
