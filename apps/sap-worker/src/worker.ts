import type { CloudQueue, JobResult } from './cloud-client';
import { ClaimedJob, mapJob, MappingError } from './mapping';
import { PAYMENT_ACCOUNT_FIELD, SapError, ServiceLayerClient } from './service-layer-client';

export interface Logger {
  info(msg: string, meta?: Record<string, unknown>): void;
  warn(msg: string, meta?: Record<string, unknown>): void;
  error(msg: string, meta?: Record<string, unknown>): void;
}

export const jsonLogger: Logger = {
  info: (msg, meta) => console.log(JSON.stringify({ level: 'info', msg, ...meta, t: new Date().toISOString() })),
  warn: (msg, meta) => console.warn(JSON.stringify({ level: 'warn', msg, ...meta, t: new Date().toISOString() })),
  error: (msg, meta) => console.error(JSON.stringify({ level: 'error', msg, ...meta, t: new Date().toISOString() })),
};

type DocLine = Record<string, unknown> & { ItemCode: string; Quantity: number; WarehouseCode?: string };

/**
 * Sales BOMs: left to itself, the Service Layer expands a sales BOM from the
 * branch default warehouse and without the line's dimensions, so stock leaves the
 * wrong store and COGS accounts that need Dimension 2 reject the document.
 * Send the components ourselves instead: BOM quantity x sold quantity, from the
 * BOM line's warehouse (else the parent's), with the parent's tax and dimensions.
 */
export async function withSalesBomComponents(lines: DocLine[], sl: Pick<ServiceLayerClient, 'salesBom'>): Promise<DocLine[]> {
  const out: DocLine[] = [];
  for (const line of lines) {
    const bom = await sl.salesBom(line.ItemCode);
    if (!bom || bom.length === 0) {
      out.push(line);
      continue;
    }
    out.push({ ...line, TreeType: 'iSalesTree' });
    for (const c of bom) {
      out.push({
        ItemCode: c.itemCode,
        TreeType: 'iIngredient',
        // Quantities, not money: 6 dp is SAP's quantity precision ceiling.
        Quantity: Number((c.quantity * line.Quantity).toFixed(6)),
        // BOM quantities are in the inventory unit; without this SAP reads them in the
        // sales unit (320 GRAM became 320 KG in the first live test).
        ...(c.inventoryUoMEntry != null ? { UoMEntry: c.inventoryUoMEntry } : { UseBaseUnits: 'tYES' }),
        ...(c.warehouse || line.WarehouseCode ? { WarehouseCode: c.warehouse || line.WarehouseCode } : {}),
        ...(line.TaxCode ? { TaxCode: line.TaxCode } : {}),
        ...(line.CostingCode ? { CostingCode: line.CostingCode } : {}),
        ...(line.CostingCode2 ? { CostingCode2: line.CostingCode2 } : {}),
      });
    }
  }
  return out;
}

/**
 * Posts one job exactly once (SAP-11, SAP-20, SAP-AT04):
 * 1. map the event (mapping errors are permanent until corrected and replayed);
 * 2. look up U_HTL_ExtRef in SAP, so a document committed on an earlier attempt
 *    whose response was lost is found instead of created again;
 * 3. create the document only if it does not exist yet.
 */
export async function processJob(job: ClaimedJob, sl: ServiceLayerClient): Promise<JobResult> {
  try {
    const mapped = mapJob(job);
    if (Array.isArray(mapped.body.DocumentLines)) {
      mapped.body.DocumentLines = await withSalesBomComponents(mapped.body.DocumentLines as DocLine[], sl);
    }
    if (mapped.applyTo) {
      const allocations = [];
      for (const a of mapped.applyTo) {
        const invoice = await sl.findByExtRef('Invoices', a.invoiceRef);
        // The invoice's own job may simply not have run yet: retry later rather than post unallocated.
        if (!invoice) return { outcome: 'failed', error: `Invoice ${a.invoiceRef} is not in SAP yet`, retryable: true };
        allocations.push({ DocEntry: invoice.DocEntry, InvoiceType: 'it_Invoice', SumApplied: a.amount });
      }
      mapped.body.PaymentInvoices = allocations;
    }
    if (mapped.accountFrom) {
      const cardCode = String(mapped.body.CardCode);
      const { method, field } = mapped.accountFrom;
      const account = await sl.customerPaymentAccount(cardCode, method);
      if (!account) {
        // Permanent until someone maps it in SAP and replays the job.
        throw new MappingError(`Customer ${cardCode} has no ${method} account: set ${PAYMENT_ACCOUNT_FIELD[method]} on the customer in SAP, then replay`);
      }
      mapped.body[field] = account;
    }
    const existing = await sl.findByExtRef(mapped.entity, job.externalRef);
    if (existing) {
      return { outcome: 'posted', docEntry: existing.DocEntry, docNum: existing.DocNum, alreadyExisted: true };
    }
    const created = await sl.create(mapped.entity, mapped.body);
    return { outcome: 'posted', docEntry: created.DocEntry, docNum: created.DocNum };
  } catch (err) {
    if (err instanceof MappingError || err instanceof SapError) {
      return { outcome: 'failed', error: err.message, retryable: err.retryable };
    }
    return { outcome: 'failed', error: `Unexpected: ${(err as Error).message}`, retryable: true };
  }
}

export class IntegrationWorker {
  private stopped = false;

  constructor(
    private readonly queue: CloudQueue,
    private readonly sl: ServiceLayerClient,
    private readonly opts: { batchSize: number; idlePollMs: number },
    private readonly log: Logger = jsonLogger,
    private readonly syncs: Array<{ tick(): Promise<void> }> = [],
  ) {}

  /** Claims one batch and processes it in order. Returns the number of jobs handled. */
  async runOnce(): Promise<number> {
    const jobs = await this.queue.claim(this.opts.batchSize);
    for (const job of jobs) {
      const result = await processJob(job, this.sl);
      const meta = { jobId: job.id, extRef: job.externalRef, property: job.property.code, attempt: job.attempts };
      if (result.outcome === 'posted') {
        this.log.info(result.alreadyExisted ? 'found existing SAP document' : 'posted to SAP', { ...meta, docEntry: result.docEntry });
      } else {
        (result.retryable ? this.log.warn : this.log.error)('SAP posting failed', { ...meta, error: result.error, retryable: result.retryable });
      }
      // If this report is lost, the claim expires and the next attempt finds the document by U_HTL_ExtRef.
      await this.queue.report(job.id, result);
    }
    return jobs.length;
  }

  async run(): Promise<void> {
    this.log.info('integration worker started');
    let backoff = this.opts.idlePollMs;
    while (!this.stopped) {
      try {
        const handled = await this.runOnce();
        if (handled === 0) for (const s of this.syncs) await s.tick(); // postings first
        backoff = this.opts.idlePollMs;
        if (handled === 0) await this.sleep(this.opts.idlePollMs);
      } catch (err) {
        // Cloud unreachable (e.g. HQ internet down, SAP-AT12): keep trying, slowly.
        this.log.warn('worker cycle failed', { error: (err as Error).message, retryInMs: backoff });
        await this.sleep(backoff);
        backoff = Math.min(backoff * 2, 60_000);
      }
    }
    await this.sl.logout();
    this.log.info('integration worker stopped');
  }

  stop(): void {
    this.stopped = true;
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const t = setTimeout(resolve, ms);
      const check = setInterval(() => {
        if (this.stopped) {
          clearTimeout(t);
          clearInterval(check);
          resolve();
        }
      }, 200);
      setTimeout(() => clearInterval(check), ms + 10);
    });
  }
}
