/**
 * Maps cloud outbox events to Service Layer documents (SAP-04, SAP-05, SAP-13,
 * SAP-15, SAP-20). Values marked TBC in brief §15 (branch codes, tax codes,
 * item codes) come from the signed mapping workbook, not from code.
 */

export interface ClaimedJob {
  id: string;
  eventType: string;
  externalRef: string;
  payload: Record<string, unknown>;
  attempts: number;
  property: { code: string; sapBranchId: number | null; sapDimension1: string };
}

export class MappingError extends Error {
  readonly retryable = false;
  constructor(message: string) {
    super(message);
    this.name = 'MappingError';
  }
}

export interface MappedDocument {
  entity: 'Invoices' | 'CreditNotes' | 'IncomingPayments';
  body: Record<string, unknown>;
  /** Invoices this payment settles, by the app's external ref; the worker turns them into SAP DocEntries. */
  applyTo?: Array<{ invoiceRef: string; amount: number }>;
  /** No G/L account in the event: the worker takes it from the customer master for this payment method. */
  accountFrom?: { method: PaymentMethod; field: 'CashAccount' | 'TransferAccount' };
}

export type PaymentMethod = 'CASH' | 'MPESA' | 'CARD' | 'BANK';

interface InvoiceLine {
  itemCode: string;
  description?: string;
  quantity: string;
  /** Price including VAT only. Use unitPriceExclTax instead when the line carries a levy. */
  unitPriceInclTax?: string;
  /** Net unit price; SAP adds VAT and the levy on top. */
  unitPriceExclTax?: string;
  taxCode?: string;
  /**
   * Catering levy (BIL-16): booked the way the client's SAP does it, as a
   * line-level additional expense ("freight") at 2% of the line net, with its
   * own tax group (X0), not as an extra item line.
   */
  levy?: { expenseCode: number; amount: string; taxCode: string } | null;
  warehouseCode?: string;
  revenueCentre: string;
  /** Outlet's SAP Dimension 2 code (max 8 chars); falls back to the revenue centre. */
  dimension2Code?: string | null;
}

interface InvoicePayload {
  documentNumber: string;
  cardCode: string;
  docDate: string;
  folioNumber?: string | null;
  lines: InvoiceLine[];
}

/** Decimal strings become JSON numbers for SAP. Amounts are 2dp/4dp, well inside exact double range. */
function num(value: string, field: string): number {
  if (!/^-?\d+(\.\d+)?$/.test(value)) throw new MappingError(`${field} is not a decimal string: ${value}`);
  return Number(value);
}

function traceability(job: ClaimedJob, folioNumber?: string | null): Record<string, unknown> {
  return {
    U_HTL_ExtRef: job.externalRef,
    U_HTL_Property: job.property.code,
    ...(folioNumber ? { U_HTL_FolioNo: folioNumber } : {}),
  };
}

function branch(job: ClaimedJob): number {
  if (job.property.sapBranchId == null) {
    throw new MappingError(`Property ${job.property.code} has no SAP branch (BPLId) configured (SAP-13)`);
  }
  return job.property.sapBranchId;
}

function dimension2(l: InvoiceLine): Record<string, string> {
  const code = l.dimension2Code ?? l.revenueCentre;
  return code ? { CostingCode2: code } : {};
}

function price(l: InvoiceLine, i: number): Record<string, number> {
  if (l.unitPriceExclTax != null) return { UnitPrice: num(l.unitPriceExclTax, `lines[${i}].unitPriceExclTax`) };
  if (l.levy) throw new MappingError(`lines[${i}] has a levy, so it needs unitPriceExclTax`);
  if (l.unitPriceInclTax == null) throw new MappingError(`lines[${i}] has no unit price`);
  return { PriceAfterVAT: num(l.unitPriceInclTax, `lines[${i}].unitPriceInclTax`) };
}

function mapInvoice(job: ClaimedJob, entity: 'Invoices' | 'CreditNotes'): MappedDocument {
  const p = job.payload as unknown as InvoicePayload;
  if (!p.cardCode || !p.docDate || !Array.isArray(p.lines) || p.lines.length === 0) {
    throw new MappingError(`${job.eventType} ${job.externalRef} payload is incomplete`);
  }
  return {
    entity,
    body: {
      CardCode: p.cardCode,
      DocDate: p.docDate,
      DocDueDate: p.docDate,
      TaxDate: p.docDate,
      BPL_IDAssignedToInvoice: branch(job),
      NumAtCard: p.documentNumber,
      Comments: `Hotel app ${p.documentNumber}`,
      ...traceability(job, p.folioNumber),
      DocumentLines: p.lines.map((l, i) => ({
        ItemCode: l.itemCode,
        ...(l.description ? { ItemDescription: l.description.slice(0, 100) } : {}),
        Quantity: num(l.quantity, `lines[${i}].quantity`),
        ...price(l, i),
        ...(l.taxCode && l.taxCode !== 'TBC' ? { TaxCode: l.taxCode } : {}),
        ...(l.warehouseCode ? { WarehouseCode: l.warehouseCode } : {}),
        // Dimension 1 = property (SAP-15). The client's K1 company leaves it empty, so it is optional.
        ...(job.property.sapDimension1 ? { CostingCode: job.property.sapDimension1 } : {}),
        ...dimension2(l), // Dimension 2 = outlet (SAP-15)
        ...(l.levy
          ? {
              DocumentLineAdditionalExpenses: [
                { ExpenseCode: l.levy.expenseCode, LineTotal: num(l.levy.amount, `lines[${i}].levy.amount`), TaxCode: l.levy.taxCode },
              ],
            }
          : {}),
      })),
    },
  };
}

interface PaymentPayload {
  receiptNumber: string;
  cardCode: string;
  docDate: string;
  folioNumber?: string | null;
  cashAccount?: string;
  cashSum?: string;
  transferAccount?: string;
  transferSum?: string;
  transferReference?: string;
  /** Settle these invoices (app external refs) instead of leaving the receipt on account. */
  appliesTo?: Array<{ invoiceRef: string; amount: string }>;
  /**
   * How the guest paid. When cashAccount / transferAccount is not given, the
   * worker reads the account for this method from the customer master
   * (U_HTL_AccCash / U_HTL_AccMpesa / U_HTL_AccCard / U_HTL_AccBank).
   */
  method?: PaymentMethod;
}

function mapPayment(job: ClaimedJob): MappedDocument {
  const p = job.payload as unknown as PaymentPayload;
  if (!p.cardCode || !p.docDate) throw new MappingError(`INCOMING_PAYMENT ${job.externalRef} payload is incomplete`);
  return {
    entity: 'IncomingPayments',
    body: {
      CardCode: p.cardCode,
      DocDate: p.docDate,
      BPLID: branch(job),
      CounterReference: p.receiptNumber,
      ...traceability(job, p.folioNumber),
      ...(p.cashSum ? { CashAccount: p.cashAccount, CashSum: num(p.cashSum, 'cashSum') } : {}),
      ...(p.transferSum
        ? {
            TransferAccount: p.transferAccount,
            TransferSum: num(p.transferSum, 'transferSum'),
            TransferReference: p.transferReference,
          }
        : {}),
      // On-account deposits (SAP-06/19) arrive with billing; invoice allocation is resolved by the worker.
    },
    ...(p.appliesTo?.length
      ? { applyTo: p.appliesTo.map((a, i) => ({ invoiceRef: a.invoiceRef, amount: num(a.amount, `appliesTo[${i}].amount`) })) }
      : {}),
    ...accountFrom(p),
  };
}

function accountFrom(p: PaymentPayload): Pick<MappedDocument, 'accountFrom'> {
  if (p.cashSum && !p.cashAccount) {
    if (p.method && p.method !== 'CASH') throw new MappingError(`cashSum with method ${p.method}`);
    return { accountFrom: { method: 'CASH', field: 'CashAccount' } };
  }
  if (p.transferSum && !p.transferAccount) {
    if (!p.method || p.method === 'CASH') throw new MappingError('transferSum without transferAccount needs method MPESA, CARD or BANK');
    return { accountFrom: { method: p.method, field: 'TransferAccount' } };
  }
  return {};
}

export function mapJob(job: ClaimedJob): MappedDocument {
  switch (job.eventType) {
    case 'AR_INVOICE':
      return mapInvoice(job, 'Invoices');
    case 'AR_CREDIT_NOTE':
      return mapInvoice(job, 'CreditNotes');
    case 'INCOMING_PAYMENT':
      return mapPayment(job);
    default:
      throw new MappingError(`No SAP mapping for event type ${job.eventType}`);
  }
}
