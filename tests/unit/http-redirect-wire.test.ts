/**
 * A chave de API não segue o redirect para outra origem (issue #65).
 *
 * `downloadPdf` e `downloadXml` da NFS-e chamam rotas que respondem 302 para o host de arquivos,
 * em outra origem. O `fetch` remove o `Authorization` nesse salto, como manda a especificação
 * Fetch. Um cabeçalho próprio (`X-NFE-APIKEY`) seguiria junto. Esta suíte usa o `fetch` real contra
 * dois servidores `node:http` em `127.0.0.1`. As portas diferem, então as origens também.
 */

import { describe, it, expect, afterEach } from 'vitest';
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { HttpClient, buildHttpConfig } from '../../src/core/http/client';
import { ServiceInvoicesResource } from '../../src/core/resources/service-invoices';
import { TEST_API_KEY } from '../setup';

const servers: Server[] = [];

async function listen(
  handler: (headers: IncomingHttpHeaders, url: string) => { status: number; headers?: Record<string, string>; body?: Buffer | string }
): Promise<{ port: number; received: Array<IncomingHttpHeaders> }> {
  const received: Array<IncomingHttpHeaders> = [];
  const server = createServer((req, res) => {
    received.push(req.headers);
    const out = handler(req.headers, req.url ?? '');
    res.writeHead(out.status, out.headers ?? {});
    res.end(out.body);
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  servers.push(server);
  return { port: (server.address() as AddressInfo).port, received };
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

describe('redirect para outra origem, com o fetch real', () => {
  it.each(['downloadPdf', 'downloadXml'] as const)('%s devolve os bytes do destino, e o destino não recebe a chave', async (method) => {
    const pdf = Buffer.from('%PDF-1.4 conteudo-do-destino');
    const files = await listen(() => ({
      status: 200,
      headers: { 'content-type': 'application/pdf' },
      body: pdf,
    }));
    const api = await listen(() => ({
      status: 302,
      headers: { location: `http://127.0.0.1:${files.port}/arquivo?sig=abc&exp=1` },
    }));

    const http = new HttpClient(
      buildHttpConfig(TEST_API_KEY, `http://127.0.0.1:${api.port}/v1`, 2000, {
        maxRetries: 0,
        baseDelay: 5,
        maxDelay: 20,
      })
    );
    const bytes = await new ServiceInvoicesResource(http)[method]('company-1', 'invoice-1');

    // O pedido à API leva a chave.
    expect(api.received).toHaveLength(1);
    expect(api.received[0]!['authorization']).toBe(TEST_API_KEY);
    expect(api.received[0]!['x-nfe-apikey']).toBeUndefined();

    // O pedido redirecionado não leva a chave em nenhum cabeçalho.
    expect(files.received).toHaveLength(1);
    expect(files.received[0]!['authorization']).toBeUndefined();
    expect(files.received[0]!['x-nfe-apikey']).toBeUndefined();
    expect(Object.values(files.received[0]!)).not.toContain(TEST_API_KEY);

    expect(Buffer.from(bytes).equals(pdf)).toBe(true);
  });
});
