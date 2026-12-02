import { AddressInfo } from 'node:net';
import { createMockServiceLayer } from '@hotel/sap-sl-mock';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { CloudQueue, JobResult } from './cloud-client';
import { ClaimedJob, mapJob, MappingError } from './mapping';
import { odataString, ServiceLayerClient } from './service-layer-client';
import { IntegrationWorker, Logger, processJob, withSalesBomComponents } from './worker';

const silent: Logger = { info: () => undefined, warn: () => undefined, error: () => undefined };

function invoiceJob(ref: string, overrides: Partial<ClaimedJob> = {}, itemCode = 'SODA-300'): ClaimedJob {
  return {
    id: `job-${ref}`,
    eventType: 'AR_INVOICE',
    externalRef: ref,
    attempts: 1,
    property: { code: 'SW', sapBranchId: 2, sapDimension1: 'SW' },
    payload: {
      documentNumber: ref,
      cardCode: 'C-WALKIN',
      docDate: '2026-10-26',
      folioNumber: 'SW-FO-000010',
      lines: [
        { itemCode, quantity: '2', unitPriceInclTax: '150.00', taxCode: 'TBC', warehouseCode: 'SW-BAR1', revenueCentre: 'BAR', dimension2Code: 'SWMBAR' },
      ],
    },
    ...overrides,
  };
}

/** In-memory stand-in for the cloud pull API. */
class FakeQueue implements CloudQueue {
  pending: ClaimedJob[] = [];
  results: Array<{ id: string; result: JobResult }> = [];
  async claim(limit: number) {
    return this.pending.splice(0, limit);
  }
  async report(id: string, result: JobResult) {
    this.results.push({ id, result });
  }
}

describe('SAP integration worker against the Service Layer mock', () => {
  const { server, state } = createMockServiceLayer();
  let base = '';
  let sl: ServiceLayerClient;

  beforeAll(async () => {
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise<void>((r) => server.close(() => r())));

  beforeEach(async () => {
    await fetch(`${base}/mock/reset`, { method: 'POST' });
    sl = new ServiceLayerClient({ baseUrl: `${base}/b1s/v2`, companyDb: 'HOTEL_TEST', username: 'manager', password: 'manager', timeoutMs: 2000 });
  });

  const fault = (mode: string, times = 1) =>
    fetch(`${base}/mock/faults`, { method: 'POST', body: JSON.stringify({ mode, times }) });

  it('posts an A/R invoice with branch, dimensions and traceability UDFs (SAP-04, SAP-13, SAP-15, SAP-20)', async () => {
    const result = await processJob(invoiceJob('SW-INV-000001'), sl);
    expect(result).toMatchObject({ outcome: 'posted', docEntry: 1 });
    const doc = state.documents.Invoices[0];
    expect(doc).toMatchObject({
      CardCode: 'C-WALKIN',
      BPL_IDAssignedToInvoice: 2,
      U_HTL_ExtRef: 'SW-INV-000001',
      U_HTL_Property: 'SW',
      U_HTL_FolioNo: 'SW-FO-000010',
    });
    expect((doc.DocumentLines as Array<Record<string, unknown>>)[0]).toMatchObject({
      ItemCode: 'SODA-300',
      Quantity: 2,
      PriceAfterVAT: 150,
      WarehouseCode: 'SW-BAR1',
      CostingCode: 'SW',
      CostingCode2: 'SWMBAR',
    });
    expect((doc.DocumentLines as Array<Record<string, unknown>>)[0]).not.toHaveProperty('TaxCode');
  });

  it('SAP-AT04: SAP commits but the response is lost; the retry finds the document instead of posting twice', async () => {
    await fault('commit-then-drop');
    const first = await processJob(invoiceJob('SW-INV-000002'), sl);
    expect(first).toMatchObject({ outcome: 'failed', retryable: true });
    expect(state.documents.Invoices).toHaveLength(1);

    const retry = await processJob(invoiceJob('SW-INV-000002'), sl);
    expect(retry).toMatchObject({ outcome: 'posted', docEntry: 1, alreadyExisted: true });
    expect(state.documents.Invoices).toHaveLength(1);
  });

  it('SAP-AT05: an outage is retryable and posts exactly once after recovery', async () => {
    await fault('unavailable', 2);
    const down = await processJob(invoiceJob('SW-INV-000003'), sl);
    expect(down).toMatchObject({ outcome: 'failed', retryable: true });
    const up = await processJob(invoiceJob('SW-INV-000003'), sl);
    expect(up.outcome).toBe('failed'); // second injected 503
    const ok = await processJob(invoiceJob('SW-INV-000003'), sl);
    expect(ok).toMatchObject({ outcome: 'posted' });
    expect(state.documents.Invoices).toHaveLength(1);
  });

  it('SAP-AT06: a rejected document is a permanent failure with SAP’s reason', async () => {
    const result = await processJob(invoiceJob('SW-INV-000004', {}, 'INVALID-ITEM'), sl);
    expect(result).toMatchObject({ outcome: 'failed', retryable: false });
    expect((result as { error: string }).error).toMatch(/-5002.*Invalid item code/);
  });

  it('logs in again when the Service Layer session expires', async () => {
    await processJob(invoiceJob('SW-INV-000005'), sl);
    await fault('expire-sessions');
    const result = await processJob(invoiceJob('SW-INV-000006'), sl);
    expect(result.outcome).toBe('posted');
    expect(state.requests.filter((r) => r.path.endsWith('/Login'))).toHaveLength(2);
  });

  it('applies a receipt to its invoice by the invoice external ref, and waits if the invoice is not posted yet', async () => {
    const payment = (ref: string): ClaimedJob => ({
      id: `job-${ref}`,
      eventType: 'INCOMING_PAYMENT',
      externalRef: ref,
      attempts: 1,
      property: { code: 'K1', sapBranchId: 1, sapDimension1: '' },
      payload: {
        receiptNumber: ref,
        cardCode: 'C0005',
        docDate: '2026-11-30',
        transferAccount: '11143008',
        transferSum: '300.00',
        appliesTo: [{ invoiceRef: 'SW-INV-000020', amount: '300.00' }],
      },
    });
    const early = await processJob(payment('K1-RCT-1'), sl);
    expect(early).toMatchObject({ outcome: 'failed', retryable: true });
    expect(state.documents.IncomingPayments ?? []).toHaveLength(0);

    const inv = await processJob(invoiceJob('SW-INV-000020'), sl);
    const paid = await processJob(payment('K1-RCT-1'), sl);
    expect(paid.outcome).toBe('posted');
    expect(state.documents.IncomingPayments[0].PaymentInvoices).toEqual([
      { DocEntry: (inv as { docEntry: number }).docEntry, InvoiceType: 'it_Invoice', SumApplied: 300 },
    ]);
  });

  it('refuses to post without a configured SAP branch (SAP-13)', async () => {
    const job = invoiceJob('SW-INV-000007', { property: { code: 'SW', sapBranchId: null, sapDimension1: 'SW' } });
    const result = await processJob(job, sl);
    expect(result).toMatchObject({ outcome: 'failed', retryable: false });
    expect(state.documents.Invoices).toHaveLength(0);
  });

  it('processes a claimed batch in order and reports every result', async () => {
    const queue = new FakeQueue();
    queue.pending = [invoiceJob('SW-INV-000010'), invoiceJob('SW-INV-000011', {}, 'INVALID-X'), invoiceJob('SW-INV-000012')];
    const worker = new IntegrationWorker(queue, sl, { batchSize: 10, idlePollMs: 10 }, silent);
    expect(await worker.runOnce()).toBe(3);
    expect(queue.results.map((r) => r.result.outcome)).toEqual(['posted', 'failed', 'posted']);
    expect(state.documents.Invoices.map((d) => d.U_HTL_ExtRef)).toEqual(['SW-INV-000010', 'SW-INV-000012']);
  });
});

describe('mapping', () => {
  it('rejects unknown event types and non-decimal amounts', () => {
    expect(() => mapJob({ ...invoiceJob('X-1'), eventType: 'NOPE' })).toThrow(MappingError);
    const bad = invoiceJob('X-2');
    (bad.payload.lines as Array<Record<string, string>>)[0].quantity = '1e3';
    expect(() => mapJob(bad)).toThrow(/not a decimal/);
  });

  it('books the catering levy as a line-level additional expense on a net price, as the client does in SAP (BIL-16)', () => {
    const job = invoiceJob('K1-INV-1');
    job.payload.lines = [
      { itemCode: 'K1-RS0578', quantity: '10', unitPriceExclTax: '889.83', taxCode: 'O1', warehouseCode: '6', revenueCentre: 'REST', levy: { expenseCode: 1, amount: '177.97', taxCode: 'X0' } },
    ];
    const line = (mapJob(job).body.DocumentLines as Array<Record<string, unknown>>)[0];
    expect(line).toMatchObject({ UnitPrice: 889.83, TaxCode: 'O1', DocumentLineAdditionalExpenses: [{ ExpenseCode: 1, LineTotal: 177.97, TaxCode: 'X0' }] });
    expect(line).not.toHaveProperty('PriceAfterVAT');

    const grossWithLevy = invoiceJob('K1-INV-2');
    (grossWithLevy.payload.lines as Array<Record<string, unknown>>)[0].levy = { expenseCode: 1, amount: '6.00', taxCode: 'X0' };
    expect(() => mapJob(grossWithLevy)).toThrow(/needs unitPriceExclTax/);
  });

  it('sends sales BOM components itself, from the BOM warehouse with the parent dimensions', async () => {
    const sl = {
      salesBom: async (code: string) =>
        code === 'K1-AC0021'
          ? [
              { itemCode: 'K1-BR0349', quantity: 1, warehouse: '14', inventoryUoMEntry: null },
              { itemCode: 'K1-KT0445', quantity: 0.02, warehouse: null, inventoryUoMEntry: 7 },
            ]
          : null,
    };
    const out = await withSalesBomComponents(
      [
        { ItemCode: 'K1-AC0021', Quantity: 3, WarehouseCode: '30', TaxCode: 'O1', CostingCode2: 'ACCOMODA' },
        { ItemCode: 'K1-BR0001', Quantity: 1, WarehouseCode: '08' },
      ],
      sl,
    );
    expect(out).toEqual([
      { ItemCode: 'K1-AC0021', Quantity: 3, WarehouseCode: '30', TaxCode: 'O1', CostingCode2: 'ACCOMODA', TreeType: 'iSalesTree' },
      { ItemCode: 'K1-BR0349', TreeType: 'iIngredient', Quantity: 3, UseBaseUnits: 'tYES', WarehouseCode: '14', TaxCode: 'O1', CostingCode2: 'ACCOMODA' },
      { ItemCode: 'K1-KT0445', TreeType: 'iIngredient', Quantity: 0.06, UoMEntry: 7, WarehouseCode: '30', TaxCode: 'O1', CostingCode2: 'ACCOMODA' },
      { ItemCode: 'K1-BR0001', Quantity: 1, WarehouseCode: '08' },
    ]);
  });

  it('takes the payment account from the customer master when the event names only the method', async () => {
    const created: Array<Record<string, unknown>> = [];
    const sl = {
      findByExtRef: async () => null,
      salesBom: async () => null,
      customerPaymentAccount: async (card: string, method: string) => (card === 'C0005' && method === 'MPESA' ? '11143008' : null),
      create: async (_e: string, body: Record<string, unknown>) => (created.push(body), { DocEntry: 1, DocNum: 1 }),
    } as unknown as ServiceLayerClient;
    const job = (card: string): ClaimedJob => ({
      id: 'j',
      eventType: 'INCOMING_PAYMENT',
      externalRef: `R-${card}`,
      attempts: 1,
      property: { code: 'K1', sapBranchId: 1, sapDimension1: '' },
      payload: { receiptNumber: 'R', cardCode: card, docDate: '2026-11-30', method: 'MPESA', transferSum: '100.00' },
    });
    expect(await processJob(job('C0005'), sl)).toMatchObject({ outcome: 'posted' });
    expect(created[0]).toMatchObject({ TransferAccount: '11143008', TransferSum: 100 });
    const missing = await processJob(job('C0039'), sl);
    expect(missing).toMatchObject({ outcome: 'failed', retryable: false });
    expect((missing as { error: string }).error).toMatch(/U_HTL_AccMpesa/);
  });

  it('remembers a mapped payment account, but reads an unmapped one again so a replay sees the correction', async () => {
    const client = new ServiceLayerClient({ baseUrl: 'http://x', companyDb: 'X', username: 'u', password: 'p', timeoutMs: 1000 });
    let mapped: string | null = null;
    let reads = 0;
    (client as unknown as { call: () => Promise<unknown> }).call = async () => ((reads += 1), { U_HTL_AccMpesa: mapped });
    expect(await client.customerPaymentAccount('C1747', 'MPESA')).toBeNull();
    mapped = '11143008';
    expect(await client.customerPaymentAccount('C1747', 'MPESA')).toBe('11143008');
    expect(await client.customerPaymentAccount('C1747', 'MPESA')).toBe('11143008');
    expect(reads).toBe(2);
  });

  it('escapes OData string literals', () => {
    expect(odataString("K1'X")).toBe("'K1''X'");
  });
});
