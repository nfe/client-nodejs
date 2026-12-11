/**
 * NFE.io SDK v3 - Service Invoices Resource
 *
 * Handles service invoice operations (NFS-e)
 * This is the core functionality of NFE.io API
 */

import type {
  ServiceInvoiceData,
  CreateServiceInvoiceData,
  ListServiceInvoicesOptions,
  ServiceInvoiceListResponse,
  ServiceInvoiceAsyncResponse,
  PollingOptions,
  FlowStatus,
  SendEmailResponse,
} from '../types.js';
import type { HttpClient } from '../http/client.js';
import { InvoiceProcessingError, NotFoundError, markOutcomeUnknown } from '../errors/index.js';
import { poll } from '../utils/polling.js';
import { isTerminalFlowStatus } from '../types.js';

// ============================================================================
// Types
// ============================================================================

/** Discriminated union for create() response */
export type CreateInvoiceResponse =
  | { status: 'immediate'; invoice: ServiceInvoiceData }
  | { status: 'async'; response: ServiceInvoiceAsyncResponse };

/**
 * Discriminated union for cancel() response.
 *
 * Cancellation is normally asynchronous: the API replies `202 + Location` and the
 * invoice moves through `WaitingSendCancel` → `Cancelled`. Use `cancelAndWait()` to poll
 * until it settles.
 */
export type CancelInvoiceResponse =
  | { status: 'immediate'; invoice: ServiceInvoiceData }
  | { status: 'async'; response: ServiceInvoiceAsyncResponse };

/**
 * The invoice that a lookup by external id found, or `undefined`.
 *
 * The API answers a list, `{ serviceInvoices: [...], page }`, and `200` with an empty list when no
 * invoice has the external id (measured 2026-12-11). The OpenAPI declares a single invoice, so that
 * shape is read too. Only an item with the same `externalId` counts. An `IssueFailed` invoice is
 * returned only when no other item matches.
 */
function pickByExternalId(body: unknown, externalId: string): ServiceInvoiceData | undefined {
  if (!body || typeof body !== 'object') return undefined;
  const list = (body as { serviceInvoices?: unknown }).serviceInvoices;
  const items: unknown[] = Array.isArray(list) ? list : 'id' in body ? [body] : [];
  const matches = items.filter(
    (item): item is ServiceInvoiceData =>
      !!item &&
      typeof item === 'object' &&
      (item as { externalId?: unknown }).externalId === externalId
  );
  return matches.find((item) => item.flowStatus !== 'IssueFailed') ?? matches[0];
}

// ============================================================================
// Service Invoices Resource
// ============================================================================

export class ServiceInvoicesResource {
  constructor(private readonly http: HttpClient) {}

  // --------------------------------------------------------------------------
  // Core CRUD Operations
  // --------------------------------------------------------------------------

  /**
   * Create a new service invoice
   *
   * NFE.io typically returns 202 (async processing) with a Location header.
   * The invoice ID can be extracted from the location for polling.
   *
   * @param companyId - Company ID (GUID)
   * @param data - Invoice data following NFE.io schema
   * @returns Discriminated union: immediate (201) or async (202) response
   *
   * @example
   * ```typescript
   * const result = await nfe.serviceInvoices.create(companyId, {
   *   borrower: {
   *     federalTaxNumber: 12345678901234,
   *     name: 'Client Name',
   *     email: 'client@example.com'
   *   },
   *   cityServiceCode: '01234',
   *   federalServiceCode: '01.02',
   *   description: 'Service description',
   *   servicesAmount: 1000.00
   * });
   *
   * if (result.status === 'async') {
   *   console.log('Invoice being processed:', result.response.invoiceId);
   *   // Use createAndWait() or poll manually
   * } else {
   *   console.log('Invoice issued immediately:', result.invoice.id);
   * }
   * ```
   */
  async create(
    companyId: string,
    data: CreateServiceInvoiceData
  ): Promise<CreateInvoiceResponse> {
    const path = `/companies/${companyId}/serviceinvoices`;
    const response = await this.http.post<ServiceInvoiceData>(path, data);

    // Check for async response (202)
    if (response.status === 202) {
      const location = response.headers['location'] || response.headers['Location'];

      if (!location) {
        // A API aceitou a emissão, mas o chamador fica sem o id da nota: conferir antes de
        // reenviar (outcomeUnknown, issue #62).
        throw markOutcomeUnknown(
          new InvoiceProcessingError(
            'Async response (202) received but no Location header found',
            { status: 202, headers: response.headers }
          )
        );
      }

      // Extract invoice ID from location
      // Location format: /v1/companies/{companyId}/serviceinvoices/{invoiceId}
      // or full URL: https://api.nfe.io/v1/companies/{companyId}/serviceinvoices/{invoiceId}
      const invoiceId = this.extractInvoiceIdFromLocation(location);

      // Keep full path for polling (with or without /v1 prefix)
      const fullPath = location.startsWith('http') ? new URL(location).pathname : location;

      return {
        status: 'async',
        response: {
          code: 202,
          status: 'pending',
          location: fullPath,
          invoiceId,
        },
      };
    }

    // Immediate success (201)
    return {
      status: 'immediate',
      invoice: response.data,
    };
  }

  /**
   * List service invoices for a company
   *
   * Supports pagination and date filtering.
   *
   * @param companyId - Company ID (GUID)
   * @param options - Pagination and filtering options
   * @returns List of invoices with pagination metadata
   *
   * @example
   * ```typescript
   * // List recent invoices
   * const result = await nfe.serviceInvoices.list(companyId, {
   *   pageIndex: 1,
   *   pageCount: 20,
   *   issuedBegin: '2026-01-01',
   *   issuedEnd: '2026-01-31'
   * });
   *
   * console.log(`Found ${result.serviceInvoices?.length} invoices`);
   * ```
   */
  async list(
    companyId: string,
    options: ListServiceInvoicesOptions = {}
  ): Promise<ServiceInvoiceListResponse> {
    const path = `/companies/${companyId}/serviceinvoices`;
    const response = await this.http.get<ServiceInvoiceListResponse>(path, options as Record<string, unknown>);

    return response.data;
  }

  /**
   * Retrieve a specific service invoice by ID
   *
   * @param companyId - Company ID (GUID)
   * @param invoiceId - Invoice ID (GUID)
   * @returns Complete invoice data
   * @throws {NotFoundError} If invoice not found
   *
   * @example
   * ```typescript
   * const invoice = await nfe.serviceInvoices.retrieve(companyId, invoiceId);
   * console.log('Invoice status:', invoice.flowStatus);
   * ```
   */
  async retrieve(
    companyId: string,
    invoiceId: string
  ): Promise<ServiceInvoiceData> {
    const path = `/companies/${companyId}/serviceinvoices/${invoiceId}`;
    const response = await this.http.get<ServiceInvoiceData>(path);

    // The API should return the invoice directly
    if (!response.data) {
      throw new NotFoundError(
        `Invoice ${invoiceId} not found`,
        { companyId, invoiceId }
      );
    }

    return response.data;
  }

  /**
   * Retrieve a service invoice by the caller's external id.
   *
   * Use it to check whether an issuance exists before you send it again, for example after an
   * error with `outcomeUnknown` set to `true`. The method returns the invoice whose `externalId`
   * is equal to the one given. When more than one invoice has it, the method returns the first
   * one that is not `IssueFailed`.
   *
   * @param companyId - Company ID (GUID)
   * @param externalId - The `externalId` supplied at creation
   * @returns The matching invoice
   * @throws {NotFoundError} If no invoice has that external id
   *
   * @example
   * ```typescript
   * try {
   *   const invoice = await nfe.serviceInvoices.retrieveByExternalId(companyId, 'order-123');
   *   console.log(invoice.id, invoice.flowStatus);
   * } catch (error) {
   *   if (!isNotFoundError(error)) throw error;
   *   // No invoice has this external id.
   * }
   * ```
   */
  async retrieveByExternalId(
    companyId: string,
    externalId: string
  ): Promise<ServiceInvoiceData> {
    const path = `/companies/${companyId}/serviceinvoices/external/${encodeURIComponent(externalId)}`;
    const response = await this.http.get<unknown>(path);
    const invoice = pickByExternalId(response.data, externalId);
    if (!invoice) {
      throw new NotFoundError(`Invoice with externalId ${externalId} not found`, {
        companyId,
        externalId,
      });
    }
    return invoice;
  }

  /**
   * Cancel a service invoice
   *
   * Cancellation is normally **asynchronous**: the API replies `202 Accepted` with a
   * `Location` header and the invoice transitions `WaitingSendCancel` → `Cancelled`.
   * This method returns a discriminated union (mirroring {@link create}) so the static
   * type always matches the runtime shape. Use {@link cancelAndWait} to poll until the
   * cancellation settles.
   *
   * @param companyId - Company ID (GUID)
   * @param invoiceId - Invoice ID (GUID)
   * @returns `{ status: 'async', response }` (202 + Location) or `{ status: 'immediate', invoice }`
   * @throws {InvoiceProcessingError} If a 202 is returned without a Location header
   *
   * @example
   * ```typescript
   * const result = await nfe.serviceInvoices.cancel(companyId, invoiceId);
   * if (result.status === 'async') {
   *   console.log('Cancellation in progress:', result.response.invoiceId);
   *   // or use cancelAndWait() to block until it settles
   * } else {
   *   console.log('Cancelled immediately:', result.invoice.flowStatus);
   * }
   * ```
   */
  async cancel(
    companyId: string,
    invoiceId: string
  ): Promise<CancelInvoiceResponse> {
    const path = `/companies/${companyId}/serviceinvoices/${invoiceId}`;
    const response = await this.http.delete<ServiceInvoiceData>(path);

    // Async cancellation (202 + Location) — the normal path
    if (response.status === 202) {
      const location = response.headers['location'] || response.headers['Location'];

      if (!location) {
        throw new InvoiceProcessingError(
          'Async cancel response (202) received but no Location header found',
          { status: 202, headers: response.headers }
        );
      }

      const extractedId = this.extractInvoiceIdFromLocation(location);
      // Keep full path for polling (with or without /v1 prefix)
      const fullPath = location.startsWith('http') ? new URL(location).pathname : location;

      return {
        status: 'async',
        response: {
          code: 202,
          status: 'pending',
          location: fullPath,
          invoiceId: extractedId,
        },
      };
    }

    // Immediate cancellation (200/201 with the invoice body)
    return {
      status: 'immediate',
      invoice: response.data,
    };
  }

  /**
   * Cancel an invoice and wait for the cancellation to settle.
   *
   * Combines {@link cancel} + polling, mirroring {@link createAndWait}. Polls the invoice
   * until it reaches a terminal flow status and returns it.
   *
   * @param companyId - Company ID (GUID)
   * @param invoiceId - Invoice ID (GUID)
   * @param options - Polling configuration (timeout, delays, callback)
   * @returns The settled invoice (expected `flowStatus: 'Cancelled'`)
   * @throws {TimeoutError} If polling timeout exceeded
   * @throws {InvoiceProcessingError} If cancellation failed (`flowStatus: 'CancelFailed'`)
   *
   * @example
   * ```typescript
   * const invoice = await nfe.serviceInvoices.cancelAndWait(companyId, invoiceId);
   * console.log(invoice.flowStatus); // 'Cancelled'
   * ```
   */
  async cancelAndWait(
    companyId: string,
    invoiceId: string,
    options: PollingOptions = {}
  ): Promise<ServiceInvoiceData> {
    const cancelResult = await this.cancel(companyId, invoiceId);

    // Immediate cancellation — nothing to poll
    if (cancelResult.status === 'immediate') {
      return cancelResult.invoice;
    }

    const { invoiceId: targetId } = cancelResult.response;

    const pollingConfig: import('../utils/polling.js').PollingOptions<ServiceInvoiceData> = {
      fn: async () => this.retrieve(companyId, targetId),
      isComplete: (invoice) => isTerminalFlowStatus(invoice.flowStatus as FlowStatus),
      timeout: options.timeout ?? 120000,
      initialDelay: options.initialDelay ?? 1000,
      maxDelay: options.maxDelay ?? 10000,
      backoffFactor: options.backoffFactor ?? 1.5,
    };

    if (options.onPoll) {
      pollingConfig.onPoll = (attempt, result) => {
        options.onPoll!(attempt, result.flowStatus as FlowStatus);
      };
    }

    const invoice = await poll<ServiceInvoiceData>(pollingConfig);

    const flowStatus = invoice.flowStatus as FlowStatus;
    if (flowStatus === 'CancelFailed') {
      throw new InvoiceProcessingError(
        `Invoice cancellation failed with status: ${flowStatus}`,
        { flowStatus, flowMessage: invoice.flowMessage, invoice }
      );
    }

    return invoice;
  }

  // --------------------------------------------------------------------------
  // Email Operations
  // --------------------------------------------------------------------------

  /**
   * Send invoice via email to the borrower (client)
   *
   * @param companyId - Company ID (GUID)
   * @param invoiceId - Invoice ID (GUID)
   * @returns Email send result
   *
   * @example
   * ```typescript
   * const result = await nfe.serviceInvoices.sendEmail(companyId, invoiceId);
   * if (result.sent) {
   *   console.log('Email sent successfully');
   * }
   * ```
   */
  async sendEmail(
    companyId: string,
    invoiceId: string
  ): Promise<SendEmailResponse> {
    const path = `/companies/${companyId}/serviceinvoices/${invoiceId}/sendemail`;
    const response = await this.http.put<SendEmailResponse>(path);

    return response.data;
  }

  // --------------------------------------------------------------------------
  // Async Processing Helper
  // --------------------------------------------------------------------------

  /**
   * Create invoice and wait for completion (handles async processing automatically)
   *
   * This method combines create() + polling to provide a synchronous-like experience.
   * It uses exponential backoff and respects timeout constraints.
   *
   * @param companyId - Company ID (GUID)
   * @param data - Invoice data
   * @param options - Polling configuration (timeout, delays, callbacks)
   * @returns Completed invoice (Issued status)
   * @throws {TimeoutError} If polling timeout exceeded
   * @throws {InvoiceProcessingError} If invoice processing failed
   *
   * @example
   * ```typescript
   * // Simple usage with defaults (2 min timeout)
   * const invoice = await nfe.serviceInvoices.createAndWait(companyId, data);
   * console.log('Invoice issued:', invoice.id);
   *
   * // Custom timeout and progress tracking
   * const invoice = await nfe.serviceInvoices.createAndWait(companyId, data, {
   *   timeout: 180000, // 3 minutes
   *   onPoll: (attempt, status) => {
   *     console.log(`Attempt ${attempt}: ${status}`);
   *   }
   * });
   * ```
   */
  async createAndWait(
    companyId: string,
    data: CreateServiceInvoiceData,
    options: PollingOptions = {}
  ): Promise<ServiceInvoiceData> {
    // Create invoice
    const createResult = await this.create(companyId, data);

    // If immediate success (201), return directly
    if (createResult.status === 'immediate') {
      return createResult.invoice;
    }

    // Handle async response (202) - poll until complete
    const { invoiceId } = createResult.response;

    // Build polling config
    const pollingConfig: import('../utils/polling.js').PollingOptions<ServiceInvoiceData> = {
      fn: async () => this.retrieve(companyId, invoiceId),
      isComplete: (invoice) => {
        const flowStatus = invoice.flowStatus as FlowStatus;
        return isTerminalFlowStatus(flowStatus);
      },
      timeout: options.timeout ?? 120000, // 2 minutes default
      initialDelay: options.initialDelay ?? 1000, // 1 second
      maxDelay: options.maxDelay ?? 10000, // 10 seconds
      backoffFactor: options.backoffFactor ?? 1.5,
    };

    // Add onPoll callback if provided
    if (options.onPoll) {
      pollingConfig.onPoll = (attempt, result) => {
        const flowStatus = result.flowStatus as FlowStatus;
        options.onPoll!(attempt, flowStatus);
      };
    }

    // Use polling utility from Phase 1
    const invoice = await poll<ServiceInvoiceData>(pollingConfig);

    // Check if processing failed
    const flowStatus = invoice.flowStatus as FlowStatus;
    if (flowStatus === 'IssueFailed' || flowStatus === 'CancelFailed') {
      throw new InvoiceProcessingError(
        `Invoice processing failed with status: ${flowStatus}`,
        {
          flowStatus,
          flowMessage: invoice.flowMessage,
          invoice,
        }
      );
    }

    return invoice;
  }

  // --------------------------------------------------------------------------
  // File Downloads
  // --------------------------------------------------------------------------

  /**
   * Download invoice PDF
   *
   * Downloads the PDF file for a service invoice. The invoice must be in a terminal state
   * (Issued, Cancelled) before the PDF is available.
   *
   * @param companyId - Company ID (GUID)
   * @param invoiceId - Invoice ID (GUID) — obrigatório
   * @returns PDF data as Buffer
   * @throws {NotFoundError} If the invoice or PDF is not found/not ready
   * @throws {AuthenticationError} If API key is invalid
   *
   * @example
   * ```typescript
   * const pdf = await nfe.serviceInvoices.downloadPdf(companyId, invoiceId);
   * fs.writeFileSync('invoice.pdf', pdf);
   * ```
   *
   * @remarks
   * - PDF is only available after invoice reaches terminal state (Issued/Cancelled)
   * - Returns 404 if PDF is not yet ready - use polling or check flowStatus first
   * - Large files may consume significant memory - consider streaming for production use
   *
   * Não existe download em lote por empresa. Até 2026-09-02 `invoiceId` era
   * opcional e o ramo sem id montava `/serviceinvoices/pdf`, que o servidor casa
   * com a rota `/{id}` e trata como identificador literal:
   * `404 "service invoice with id (pdf) was not found"`. A rota não está na spec
   * `nf-servico-v1` nem na documentação da plataforma — nunca houve caminho válido.
   */
  async downloadPdf(companyId: string, invoiceId: string): Promise<Buffer> {
    const response = await this.http.get<Buffer>(
      `/companies/${companyId}/serviceinvoices/${invoiceId}/pdf`,
      undefined,
      { Accept: 'application/pdf' }
    );

    return response.data;
  }

  /**
   * Download invoice XML
   *
   * Downloads the XML file for a service invoice. The invoice must be in a terminal state
   * (Issued, Cancelled) before the XML is available.
   *
   * @param companyId - Company ID (GUID)
   * @param invoiceId - Invoice ID (GUID) — obrigatório
   * @returns XML data as Buffer
   * @throws {NotFoundError} If the invoice or XML is not found/not ready
   * @throws {AuthenticationError} If API key is invalid
   *
   * @example
   * ```typescript
   * const xml = await nfe.serviceInvoices.downloadXml(companyId, invoiceId);
   * fs.writeFileSync('invoice.xml', xml);
   * console.log(xml.toString('utf-8')); // View as string
   * ```
   *
   * @remarks
   * - XML is only available after invoice reaches terminal state (Issued/Cancelled)
   * - Returns 404 if XML is not yet ready - use polling or check flowStatus first
   * - Buffer can be converted to string with `.toString('utf-8')` if needed
   *
   * Não existe download em lote por empresa — mesmo motivo do
   * {@link ServiceInvoicesResource.downloadPdf}: `/serviceinvoices/xml` responde
   * `404 "service invoice with id (xml) was not found"`.
   */
  async downloadXml(companyId: string, invoiceId: string): Promise<Buffer> {
    const response = await this.http.get<Buffer>(
      `/companies/${companyId}/serviceinvoices/${invoiceId}/xml`,
      undefined,
      { Accept: 'application/xml' }
    );

    return response.data;
  }

  // --------------------------------------------------------------------------
  // High-level Convenience Methods
  // --------------------------------------------------------------------------

  /**
   * Get invoice status with detailed information
   *
   * @param companyId - Company ID (GUID)
   * @param invoiceId - Invoice ID (GUID)
   * @returns Status information with invoice data
   */
  async getStatus(companyId: string, invoiceId: string): Promise<{
    status: FlowStatus;
    invoice: ServiceInvoiceData;
    isComplete: boolean;
    isFailed: boolean;
  }> {
    const invoice = await this.retrieve(companyId, invoiceId);
    const status = (invoice.flowStatus as FlowStatus) ?? 'WaitingSend';

    return {
      status,
      invoice,
      isComplete: isTerminalFlowStatus(status),
      isFailed: ['CancelFailed', 'IssueFailed'].includes(status),
    };
  }

  /**
   * Bulk operations: Create multiple invoices
   *
   * @param companyId - Company ID (GUID)
   * @param invoices - Array of invoice data
   * @param options - Batch processing options
   * @returns Array of create responses
   */
  async createBatch(
    companyId: string,
    invoices: CreateServiceInvoiceData[],
    options: {
      waitForCompletion?: boolean;
      maxConcurrent?: number;
    } = {}
  ): Promise<Array<CreateInvoiceResponse | ServiceInvoiceData>> {
    const { waitForCompletion = false, maxConcurrent = 5 } = options;

    // Process in batches to avoid overwhelming the API
    const results: Array<CreateInvoiceResponse | ServiceInvoiceData> = [];

    for (let i = 0; i < invoices.length; i += maxConcurrent) {
      const batch = invoices.slice(i, i + maxConcurrent);

      const batchPromises = batch.map(async (invoiceData) => {
        if (waitForCompletion) {
          return this.createAndWait(companyId, invoiceData);
        } else {
          return this.create(companyId, invoiceData);
        }
      });

      const batchResults = await Promise.all(batchPromises);
      results.push(...batchResults);
    }

    return results;
  }

  // --------------------------------------------------------------------------
  // Private Helper Methods
  // --------------------------------------------------------------------------

  /**
   * Extract invoice ID from Location header
   * Location format: /v1/companies/{companyId}/serviceinvoices/{invoiceId}
   */
  private extractInvoiceIdFromLocation(location: string): string {
    const match = location.match(/serviceinvoices\/([a-z0-9-]+)/i);

    if (!match || !match[1]) {
      throw new InvoiceProcessingError(
        'Could not extract invoice ID from Location header',
        { location }
      );
    }

    return match[1];
  }
}

// ============================================================================
// Factory Function
// ============================================================================

export function createServiceInvoicesResource(http: HttpClient): ServiceInvoicesResource {
  return new ServiceInvoicesResource(http);
}
