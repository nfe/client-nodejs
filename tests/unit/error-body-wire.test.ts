/**
 * Leitura do corpo de erro com o `fetch` real (issue #66).
 *
 * Um corpo vazio ou inválido declarado como JSON fazia `response.json()` falhar, e o erro saía com
 * `HTTP 403 error`. Esta suíte usa um servidor `node:http` local, no padrão de
 * `http-retry-wire.test.ts`, para provar a leitura com o `fetch` do Node.
 */

import { describe, it, expect, afterEach } from 'vitest';
import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { HttpClient, buildHttpConfig } from '../../src/core/http/client';
import { PermissionDeniedError, ValidationError, NfeError } from '../../src/core/errors/index';
import { TEST_API_KEY } from '../setup';

const servers: Server[] = [];

async function start(
  respond: (res: ServerResponse, method: string | undefined) => void
): Promise<HttpClient> {
  const server = createServer((req, res) => {
    req.resume();
    req.on('end', () => respond(res, req.method));
  });
  servers.push(server);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return new HttpClient(
    buildHttpConfig(TEST_API_KEY, `http://127.0.0.1:${port}/v1`, 2000, {
      maxRetries: 0,
      baseDelay: 1,
    })
  );
}

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      s =>
        new Promise<void>(resolve => {
          s.closeAllConnections();
          s.close(() => resolve());
        })
    )
  );
});

async function failure(call: () => Promise<unknown>): Promise<any> {
  try {
    await call();
  } catch (error) {
    expect(error).toBeInstanceOf(NfeError);
    return error;
  }
  throw new Error('esperava um erro');
}

const PROBLEM = {
  type: 'https://nfe.io/problems/token/permission-not-granted',
  title: 'Permission not granted',
  detail: 'Falta a permissão taxpayer:read.',
  status: 403,
  reason: 'token.permission_not_granted',
  missingPermission: { key: 'taxpayer:read' },
};

describe('corpo de erro com o fetch real', () => {
  it('403 com problem+json válido expõe os campos', async () => {
    const http = await start(res => {
      res.writeHead(403, { 'content-type': 'application/problem+json' });
      res.end(JSON.stringify(PROBLEM));
    });
    const error = await failure(() => http.get('/companies'));
    expect(error).toBeInstanceOf(PermissionDeniedError);
    expect(error.status).toBe(403);
    expect(error.message).toBe(PROBLEM.detail);
    expect(error.missingPermission.key).toBe('taxpayer:read');
    expect(error.details).toEqual(PROBLEM);
  });

  it('HEAD 403 com content-type problem+json e sem corpo dá "Access forbidden"', async () => {
    const http = await start(res => {
      res.writeHead(403, { 'content-type': 'application/problem+json' });
      res.end();
    });
    const error = await failure(() => http.head('/companies/x'));
    expect(error).toBeInstanceOf(PermissionDeniedError);
    expect(error.status).toBe(403);
    expect(error.message).toBe('Access forbidden');
    expect(error.reason).toBeUndefined();
  });

  it('GET 403 com problem+json e corpo vazio dá "Access forbidden"', async () => {
    const http = await start(res => {
      res.writeHead(403, { 'content-type': 'application/problem+json' });
      res.end();
    });
    const error = await failure(() => http.get('/companies'));
    expect(error.message).toBe('Access forbidden');
  });

  it('corpo HTML declarado como problem+json mantém o texto', async () => {
    const http = await start(res => {
      res.writeHead(403, { 'content-type': 'application/problem+json' });
      res.end('<html>nope</html>');
    });
    const error = await failure(() => http.get('/companies'));
    expect(error).toBeInstanceOf(PermissionDeniedError);
    expect(error.message).toBe('<html>nope</html>');
    expect(error.details).toBe('<html>nope</html>');
    expect(error.reason).toBeUndefined();
  });

  it('corpo inválido declarado como application/json mantém o texto', async () => {
    const http = await start(res => {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end('{quebrado');
    });
    const error = await failure(() => http.get('/x'));
    expect(error).toBeInstanceOf(ValidationError);
    expect(error.message).toBe('{quebrado');
  });

  it('422 com application/json e corpo vazio dá a mensagem do status', async () => {
    const http = await start(res => {
      res.writeHead(422, { 'content-type': 'application/json' });
      res.end();
    });
    const error = await failure(() => http.get('/x'));
    expect(error.status).toBe(422);
    expect(error.message).toBe('HTTP 422 error');
  });

  it.each([
    ['string', '"só texto"', 'só texto'],
    ['número', '42', 'HTTP 403 error'],
    ['null', 'null', 'HTTP 403 error'],
    ['lista', '["a"]', 'HTTP 403 error'],
  ])('JSON válido que não é objeto (%s) não quebra', async (_nome, corpo, mensagem) => {
    const http = await start(res => {
      res.writeHead(403, { 'content-type': 'application/problem+json' });
      res.end(corpo);
    });
    const error = await failure(() => http.get('/companies'));
    expect(error).toBeInstanceOf(PermissionDeniedError);
    expect(error.status).toBe(403);
    expect(error.message).toBe(mensagem);
    expect(error.reason).toBeUndefined();
    expect(error.missingPermission).toBeUndefined();
  });
});
