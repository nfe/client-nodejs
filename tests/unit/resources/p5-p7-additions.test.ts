/**
 * Unit tests for P5/P7 additions: companies.exists (HEAD), serviceInvoices
 * retrieveByExternalId, stateTaxes switchAuthorizer, and NotificationsResource.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { CompaniesResource } from '../../../src/core/resources/companies.js';
import { ServiceInvoicesResource } from '../../../src/core/resources/service-invoices.js';
import { StateTaxesResource } from '../../../src/core/resources/state-taxes.js';
import { NotificationsResource } from '../../../src/core/resources/notifications.js';
import { HttpClient } from '../../../src/core/http/client.js';
import { NotFoundError, ValidationError } from '../../../src/core/errors/index.js';

function mockHttp() {
  return { get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn(), patch: vi.fn(), head: vi.fn() };
}

const companyId = 'company-123';

describe('companies.exists (HEAD /v2/companies/{id})', () => {
  it('returns true when HEAD succeeds (uses the v2 client)', async () => {
    const main = mockHttp();
    const v2 = mockHttp();
    v2.head.mockResolvedValue({ status: 200, headers: {}, data: undefined });
    const companies = new CompaniesResource(main as unknown as HttpClient, v2 as unknown as HttpClient);

    expect(await companies.exists(companyId)).toBe(true);
    expect(v2.head).toHaveBeenCalledWith(`/v2/companies/${companyId}`);
  });

  it('returns false on 404 (NotFoundError) without throwing', async () => {
    const main = mockHttp();
    const v2 = mockHttp();
    v2.head.mockRejectedValue(new NotFoundError('not found'));
    const companies = new CompaniesResource(main as unknown as HttpClient, v2 as unknown as HttpClient);

    expect(await companies.exists(companyId)).toBe(false);
  });

  it('validates companyId', async () => {
    const companies = new CompaniesResource(mockHttp() as unknown as HttpClient);
    await expect(companies.exists('')).rejects.toBeInstanceOf(ValidationError);
  });
});

describe('serviceInvoices.retrieveByExternalId', () => {
  // The API answers a list envelope, and 200 with an empty list when no invoice has the external
  // id (measured 2026-12-11). The OpenAPI declares a single invoice. Until 6.0.2 the method
  // returned the envelope as if it were the invoice and never threw NotFoundError.
  function lookup(data: unknown) {
    const http = mockHttp();
    http.get.mockResolvedValue({ status: 200, headers: {}, data });
    return { http, res: new ServiceInvoicesResource(http as unknown as HttpClient) };
  }
  const envelope = (...serviceInvoices: unknown[]) => ({ serviceInvoices, page: 1 });

  it('GETs the external/{id} path and returns the invoice from the envelope', async () => {
    const { http, res } = lookup(
      envelope({ id: 'inv-1', externalId: 'ext-9', flowStatus: 'WaitingDefineRpsNumber' })
    );

    const inv = await res.retrieveByExternalId(companyId, 'ext-9');
    expect(http.get).toHaveBeenCalledWith(`/companies/${companyId}/serviceinvoices/external/ext-9`);
    expect(inv.id).toBe('inv-1');
    expect(inv.flowStatus).toBe('WaitingDefineRpsNumber');
  });

  it('throws NotFoundError when the envelope is empty', async () => {
    const { res } = lookup(envelope());

    const error = await res.retrieveByExternalId(companyId, 'ext-9').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(NotFoundError);
    expect((error as NotFoundError).details).toEqual({ companyId, externalId: 'ext-9' });
  });

  it('ignores an item with another externalId', async () => {
    const { res } = lookup(envelope({ id: 'inv-x', externalId: 'ext-90' }));

    await expect(res.retrieveByExternalId(companyId, 'ext-9')).rejects.toBeInstanceOf(NotFoundError);
  });

  it('prefers an invoice that is not IssueFailed', async () => {
    const { res } = lookup(
      envelope(
        { id: 'inv-failed', externalId: 'ext-9', flowStatus: 'IssueFailed' },
        { id: 'inv-ok', externalId: 'ext-9', flowStatus: 'Issued' }
      )
    );

    expect((await res.retrieveByExternalId(companyId, 'ext-9')).id).toBe('inv-ok');
  });

  it('returns an IssueFailed invoice when it is the only match', async () => {
    const { res } = lookup(envelope({ id: 'inv-failed', externalId: 'ext-9', flowStatus: 'IssueFailed' }));

    expect((await res.retrieveByExternalId(companyId, 'ext-9')).id).toBe('inv-failed');
  });

  it('reads a single invoice, the shape the OpenAPI declares', async () => {
    const { res } = lookup({ id: 'inv-1', externalId: 'ext-9' });

    expect((await res.retrieveByExternalId(companyId, 'ext-9')).id).toBe('inv-1');
  });

  it('throws NotFoundError on an empty body', async () => {
    const { res } = lookup(undefined);

    await expect(res.retrieveByExternalId(companyId, 'ext-9')).rejects.toBeInstanceOf(NotFoundError);
  });

  it('encodes the external id into the path', async () => {
    const { http, res } = lookup(envelope({ id: 'inv-1', externalId: 'pedido/42 #a' }));

    expect((await res.retrieveByExternalId(companyId, 'pedido/42 #a')).id).toBe('inv-1');
    expect(http.get).toHaveBeenCalledWith(
      `/companies/${companyId}/serviceinvoices/external/pedido%2F42%20%23a`
    );
  });
});

describe('stateTaxes.switchAuthorizer', () => {
  it('POSTs to .../switch-authorizer', async () => {
    const http = mockHttp();
    http.post.mockResolvedValue({ status: 200, headers: {}, data: { id: 'st-1' } });
    const res = new StateTaxesResource(http as unknown as HttpClient);

    await res.switchAuthorizer(companyId, 'st-1', { authorizer: 'SVRS' });
    expect(http.post).toHaveBeenCalledWith(
      `/v2/companies/${companyId}/statetaxes/st-1/switch-authorizer`,
      { authorizer: 'SVRS' }
    );
  });
});

describe('NotificationsResource', () => {
  let http: ReturnType<typeof mockHttp>;
  let res: NotificationsResource;
  beforeEach(() => {
    http = mockHttp();
    res = new NotificationsResource(http as unknown as HttpClient);
  });
  const base = `/companies/${companyId}/notifications`;

  it('list/retrieve/delete/email hit the right paths', async () => {
    http.get.mockResolvedValue({ status: 200, headers: {}, data: {} });
    http.delete.mockResolvedValue({ status: 204, headers: {}, data: undefined });
    http.post.mockResolvedValue({ status: 200, headers: {}, data: {} });

    await res.list(companyId);
    await res.retrieve(companyId, 'n1');
    await res.delete(companyId, 'n1');
    await res.sendEmail(companyId, { to: 'x@y.z' });

    expect(http.get).toHaveBeenCalledWith(base);
    expect(http.get).toHaveBeenCalledWith(`${base}/n1`);
    expect(http.delete).toHaveBeenCalledWith(`${base}/n1`);
    expect(http.post).toHaveBeenCalledWith(`${base}/email`, { to: 'x@y.z' });
  });

  it('retrieve returns the notification, not the { notification } envelope', async () => {
    // Wire shape measured on 2026-10-15: 200 { "notification": {…} }
    http.get.mockResolvedValue({
      status: 200,
      headers: {},
      data: { notification: { id: 'n1', filters: ['service_invoice.issued'] } },
    });

    const result = await res.retrieve(companyId, 'n1');

    expect(result).toEqual({ id: 'n1', filters: ['service_invoice.issued'] });
    expect(result.id).toBe('n1');
  });

  it('validates inputs', async () => {
    await expect(res.retrieve(companyId, '')).rejects.toBeInstanceOf(ValidationError);
    await expect(res.list('')).rejects.toBeInstanceOf(ValidationError);
  });
});
