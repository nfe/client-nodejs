/**
 * A regra de retentativa provada com o `fetch` real (issue #62).
 *
 * A fase da falha sai dos códigos que o `fetch` do Node põe na causa do erro: `ECONNREFUSED` com
 * `connect` na porta fechada, `UND_ERR_SOCKET` no socket fechado depois do envio, `AbortError` no
 * timeout. Um teste com `fetch` simulado não percebe quando uma versão do Node muda essas formas. Esta
 * suíte usa o `fetch` real contra um servidor `node:http` local, que conta os pedidos que recebe: se
 * a forma mudar, a contagem muda e o teste falha.
 *
 * Só `127.0.0.1`, em porta efêmera; cada teste tem o próprio servidor. O endereço fixo evita que
 * `localhost` resolva para dois endereços conforme a máquina. Formas medidas em 2026-12-09 no Node
 * 24.13.1; o CI roda esta suíte no 22 e no 24.
 */

import { describe, it, expect, afterEach } from 'vitest';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { HttpClient, buildHttpConfig } from '../../src/core/http/client';
import {
  ConnectionError,
  NfeError,
  RateLimitError,
  ServerError,
  TimeoutError,
} from '../../src/core/errors/index';
import { TEST_API_KEY } from '../setup';

type Handler = (req: IncomingMessage, res: ServerResponse, count: number) => void;

interface LocalServer {
  baseUrl: string;
  requests: () => number;
  close: () => Promise<void>;
}

const servers: LocalServer[] = [];

/** Servidor local que conta os pedidos que chegam e delega a resposta ao `handler`. */
async function startServer(handler: Handler): Promise<LocalServer> {
  let count = 0;
  const server: Server = createServer((req, res) => {
    count++;
    // Lê o corpo inteiro antes de decidir: o pedido chegou ao servidor.
    req.resume();
    req.on('end', () => handler(req, res, count));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const local: LocalServer = {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    requests: () => count,
    close: () =>
      new Promise<void>(resolve => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
  servers.push(local);
  return local;
}

/** Uma porta em que ninguém escuta: abre um servidor, guarda a porta e fecha. */
async function closedPortBaseUrl(): Promise<string> {
  const server = createServer();
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>(resolve => server.close(() => resolve()));
  return `http://127.0.0.1:${port}/v1`;
}

function client(baseUrl: string, timeout = 2000): HttpClient {
  return new HttpClient(
    buildHttpConfig(TEST_API_KEY, baseUrl, timeout, { maxRetries: 3, baseDelay: 5, maxDelay: 20 })
  );
}

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

async function failureOf(promise: Promise<unknown>): Promise<NfeError> {
  try {
    await promise;
  } catch (error) {
    return error as NfeError;
  }
  throw new Error('a requisição deveria ter falhado');
}

const invoice = { servicesAmount: 100, description: 'Serviço' };

afterEach(async () => {
  await Promise.all(servers.splice(0).map(s => s.close()));
});

describe('retentativa na rede, com o fetch real', () => {
  it('POST com timeout: o servidor recebe 1 pedido', async () => {
    // Lê o pedido e não responde. Antes da 6.0.3, o mesmo POST saía até 4 vezes.
    const server = await startServer(() => undefined);

    const error = await failureOf(client(server.baseUrl, 300).post('/companies/x/serviceinvoices', invoice));

    expect(error).toBeInstanceOf(TimeoutError);
    expect(error.outcomeUnknown).toBe(true);
    expect(server.requests()).toBe(1);
  });

  it('POST com 503: o servidor recebe 1 pedido', async () => {
    const server = await startServer((_req, res) => json(res, 503, { message: 'Service unavailable' }));

    const error = await failureOf(client(server.baseUrl).post('/companies/x/productinvoices', invoice));

    expect(error).toBeInstanceOf(ServerError);
    expect(error.status).toBe(503);
    expect(error.outcomeUnknown).toBe(true);
    expect(server.requests()).toBe(1);
  });

  it('POST com 429: o servidor recebe 1 pedido', async () => {
    const server = await startServer((_req, res) => json(res, 429, { message: 'Too many requests' }));

    const error = await failureOf(client(server.baseUrl).post('/companies/x/serviceinvoices', invoice));

    expect(error).toBeInstanceOf(RateLimitError);
    expect(error.outcomeUnknown).toBeUndefined();
    expect(server.requests()).toBe(1);
  });

  it('POST com o socket fechado depois da leitura: o servidor recebe 1 pedido', async () => {
    const server = await startServer(req => req.socket.destroy());

    const error = await failureOf(client(server.baseUrl).post('/companies/x/serviceinvoices', invoice));

    expect(error).toBeInstanceOf(ConnectionError);
    expect(error.outcomeUnknown).toBe(true);
    expect(server.requests()).toBe(1);
  });

  it('POST com 2xx de corpo ilegível: o servidor recebe 1 pedido', async () => {
    // Até a 6.0.2, este caso virava ConnectionError e o POST já aceito era repetido.
    const server = await startServer((_req, res) => {
      res.writeHead(201, { 'content-type': 'application/json' });
      res.end('<html>not json</html>');
    });

    const error = await failureOf(client(server.baseUrl).post('/companies/x/serviceinvoices', invoice));

    expect(error).toBeInstanceOf(ConnectionError);
    expect(error.outcomeUnknown).toBe(true);
    expect(server.requests()).toBe(1);
  });

  it('PATCH com 503: o servidor recebe 1 pedido', async () => {
    const server = await startServer((_req, res) => json(res, 503, { message: 'Service unavailable' }));

    const error = await failureOf(client(server.baseUrl).patch('/companies/x/municipaltaxes/y', { a: 1 }));

    expect(error.outcomeUnknown).toBe(true);
    expect(server.requests()).toBe(1);
  });

  it('GET com 503 e depois 200: o servidor recebe 2 pedidos', async () => {
    const server = await startServer((_req, res, count) =>
      count === 1 ? json(res, 503, { message: 'Service unavailable' }) : json(res, 200, { id: 'y' })
    );

    const response = await client(server.baseUrl).get<{ id: string }>('/companies/x/serviceinvoices/y');

    expect(response.data).toEqual({ id: 'y' });
    expect(server.requests()).toBe(2);
  });

  it('GET com o socket fechado depois da leitura: repete como até a 6.0.2', async () => {
    const server = await startServer(req => req.socket.destroy());

    const error = await failureOf(client(server.baseUrl).get('/companies/x/serviceinvoices'));

    expect(error).toBeInstanceOf(ConnectionError);
    expect(error.outcomeUnknown).toBeUndefined();
    expect(server.requests()).toBe(4);
  });

  it('POST para uma porta fechada: o SDK tenta conectar maxRetries + 1 vezes', async () => {
    const baseUrl = await closedPortBaseUrl();
    const realFetch = globalThis.fetch;
    let attempts = 0;
    globalThis.fetch = ((...args: Parameters<typeof fetch>) => {
      attempts++;
      return realFetch(...args);
    }) as typeof fetch;

    try {
      const error = await failureOf(client(baseUrl).post('/companies/x/serviceinvoices', invoice));

      expect(error).toBeInstanceOf(ConnectionError);
      expect(error.outcomeUnknown).toBeUndefined();
      expect(attempts).toBe(4);
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});
