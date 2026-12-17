import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { Money, PosTender, spreadOverLines, TaxSplit } from '@hotel/shared';
import { AuditService } from '../audit/audit.service';
import { DbService, Queryable } from '../db/db.service';
import { ApprovalsService } from '../frontoffice/approvals.service';
import { ApprovalInputT, businessDate, conflict, isPgError, withSavepoint } from '../frontoffice/common';
import { FoliosService, LockedFolio } from '../frontoffice/folios.service';
import { OutboxService } from '../integration/outbox.service';
import { NumberingService } from '../numbering/numbering.service';
import { PosChecksService, LockedCheck } from './checks.service';
import { actorId, event, inclusiveTaxes, outletById } from './common';
import { PosDaysService } from './days.service';
import { PosShiftsService } from './shifts.service';

export interface PosTenderInput {
  tender: PosTender;
  amount: string;
  tendered?: string | null;
  reference?: string | null;
  status?: 'pending' | 'confirmed';
}

export interface RoomChargeInput {
  stayId: string;
  acknowledgement: { method: 'guest_signature' | 'staff_verified'; signedName: string; signature?: string | null };
  reason?: string;
  approval?: ApprovalInputT;
}

/** The catering levy's tax code in charge_codes, and how SAP books it: freight LEVY (code 1), tax group X0 (BIL-16). */
const LEVY_TAX_CODE = 'C1';
const SAP_LEVY = { expenseCode: 1, taxCode: 'X0' };
const SAP_METHOD: Partial<Record<PosTender, string>> = { cash: 'CASH', mpesa: 'MPESA', card: 'CARD', bank_transfer: 'BANK' };

/** Net unit price to 6 decimals when the line net does not divide exactly (no floats). */
export function preciseUnit(net: string, quantity: string): string {
  const scaled = (v: string) => {
    const [i, d = ''] = v.split('.');
    return BigInt(i + d.padEnd(6, '0').slice(0, 6));
  };
  const n = scaled(net) * 1_000_000n;
  const d = scaled(quantity);
  const r = ((n * 2n + d) / (d * 2n)).toString().padStart(7, '0');
  return `${r.slice(0, -6)}.${r.slice(-6)}`;
}

interface Totals {
  total: string;
  paid: string;
  pending: string;
  roomCharged: string;
  houseCharged: string;
  balance: string;
}

/**
 * Settling checks (POS-08 split settlement, POS-09 room charge, POS-10
 * immediate payment, POS-11 refunds, POS-18 house accounts). A check closes
 * the moment it is fully settled by confirmed tenders, the room charge of the
 * unpaid remainder, or a house account, never twice (§9, AT-02).
 */
@Injectable()
export class PosSettlementService {
  constructor(
    private readonly db: DbService,
    private readonly checks: PosChecksService,
    private readonly days: PosDaysService,
    private readonly shifts: PosShiftsService,
    private readonly folios: FoliosService,
    private readonly approvals: ApprovalsService,
    private readonly numbering: NumberingService,
    private readonly outbox: OutboxService,
    private readonly audit: AuditService,
  ) {}

  async totals(q: Queryable, checkId: string): Promise<Totals> {
    const { rows } = await q.query<Totals>(
      `SELECT total, paid, pending, room_charged AS "roomCharged", house_charged AS "houseCharged", balance FROM pos_check_totals WHERE check_id = $1`,
      [checkId],
    );
    return rows[0];
  }

  private async openShift(q: Queryable, propertyId: string): Promise<string | null> {
    const { rows } = await q.query<{ id: string }>(
      `SELECT id FROM cashier_shifts WHERE property_id = $1 AND user_id = $2 AND status = 'open' FOR SHARE`,
      [propertyId, actorId()],
    );
    return rows[0]?.id ?? null;
  }

  /**
   * Every payment, cash or not, is taken on the taker's open shift, waiters
   * included: once a shift closes, no M-PESA, card or bank code can be claimed
   * on it (Manish Khatri for K1, 3 Dec 2026; cash since POS-13). Where the
   * outlet says so, the first shift of the day opens itself at zero.
   */
  private async needOpenShift(q: Queryable, propertyId: string, check: LockedCheck): Promise<string> {
    const shiftId = await this.openShift(q, propertyId);
    if (shiftId) return shiftId;
    const { rows: [closed] } = await q.query<{ number: string }>(
      `SELECT s.number FROM cashier_shifts s JOIN pos_outlet_days d ON d.id = s.outlet_day_id
        WHERE s.property_id = $1 AND s.user_id = $2 AND s.status <> 'open' AND d.business_date = $3
        ORDER BY s.closed_at DESC NULLS LAST LIMIT 1`,
      [propertyId, actorId(), check.businessDate],
    );
    if (closed) throw conflict(`Your shift ${closed.number} is closed; open a new shift before taking more payments`, 'shift_closed');
    if ((await outletById(q, check.outletId)).autoOpenShift) {
      return this.shifts.openAtZero(q, propertyId, check.outletId, check.outletDayId, check.businessDate);
    }
    throw conflict('Open your shift before taking a payment (POS-13)', 'no_open_shift');
  }

  // -------------------------------------------------------------------------
  // Payments (POS-10)
  // -------------------------------------------------------------------------

  async pay(propertyId: string, checkId: string, tenders: PosTenderInput[]) {
    return this.db.tx(async (q) => {
      const check = await this.checks.lock(q, propertyId, checkId);
      await this.checks.sendDrafts(q, check); // paying finalises the order
      const t = await this.totals(q, check.id);
      const prompted = await this.livePrompts(q, check.id);
      let remaining = Money.of(t.balance).subtract(t.pending).subtract(prompted);
      if (remaining.compare(0) <= 0) {
        throw conflict(
          !Money.of(prompted).isZero()
            ? `The rest of ${check.number} is waiting for the guest to approve an M-PESA prompt`
            : Money.of(t.pending).isZero() ? `Nothing is due on ${check.number}` : `The rest of ${check.number} is awaiting a pending payment`,
          'nothing_due',
        );
      }
      const shiftId = await this.needOpenShift(q, propertyId, check);
      let change = Money.zero();
      for (const [i, x] of tenders.entries()) {
        const amount = Money.of(x.amount);
        if (amount.compare(remaining) > 0) {
          throw conflict(`${x.tender} ${amount.format()} is more than the ${remaining.format()} still due; enter the cash given as "tendered" for change`, 'overpayment');
        }
        if (x.tendered && x.tender !== 'cash') throw new BadRequestException('Only cash is tendered with change');
        if (x.tendered && Money.of(x.tendered).compare(amount) < 0) throw new BadRequestException('Cash tendered is less than the amount');
        if (['mpesa', 'card', 'bank_transfer'].includes(x.tender) && !x.reference) throw new BadRequestException(`${x.tender} needs a reference`);
        const status = x.tender === 'cash' ? 'confirmed' : (x.status ?? 'confirmed');
        try {
          await withSavepoint(q, `pos_tender${i}`, () =>
            q.query(
              `INSERT INTO pos_payments (property_id, check_id, shift_id, tender, amount, tendered, reference, status, business_date, received_by,
                                         confirmed_by, confirmed_at)
               VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, CASE WHEN $8 = 'confirmed' THEN $10::uuid END, CASE WHEN $8 = 'confirmed' THEN now() END)`,
              [propertyId, check.id, x.tender === 'cash' ? shiftId : null, x.tender, amount.toString(), x.tendered ?? null, x.reference?.trim() || null,
               status, check.businessDate, actorId()],
            ),
          );
        } catch (err) {
          if (isPgError(err, '23505')) throw conflict(`${x.tender} reference ${x.reference} is already recorded`, 'duplicate_payment');
          throw err;
        }
        if (x.tendered) change = change.add(Money.of(x.tendered).subtract(amount));
        remaining = remaining.subtract(amount);
      }
      await event(q, propertyId, check.id, 'paid', { tenders: tenders.map((x) => ({ tender: x.tender, amount: x.amount, status: x.status ?? 'confirmed' })) });
      await this.closeIfSettled(q, check);
      return { ...(await this.checks.view(q, propertyId, check.id)), change: change.toString() };
    });
  }

  /** Shillings asked for by M-PESA prompts still waiting for the guest (INT-01): held back from other tenders. */
  async livePrompts(q: Queryable, checkId: string): Promise<string> {
    const { rows } = await q.query<{ amount: string }>(
      `SELECT coalesce(sum(amount), 0)::numeric(18,2)::text AS amount FROM mpesa_stk_requests WHERE check_id = $1 AND status IN ('sending', 'awaiting')`,
      [checkId],
    );
    return rows[0].amount;
  }

  /**
   * What a new M-PESA prompt may ask for on this check: the balance less pending
   * payments and other live prompts. Throws if the check cannot be paid now.
   */
  async promptable(q: Queryable, propertyId: string, checkId: string): Promise<{ check: LockedCheck; due: string }> {
    const check = await this.checks.lock(q, propertyId, checkId);
    await this.needOpenShift(q, propertyId, check);
    const t = await this.totals(q, check.id);
    const due = Money.of(t.balance).subtract(t.pending).subtract(await this.livePrompts(q, check.id));
    if (due.compare(0) <= 0) throw conflict(`Nothing more can be asked for on ${check.number}`, 'nothing_due');
    return { check, due: due.toString() };
  }

  /**
   * Records an M-PESA payment that Safaricom confirmed (STK push, INT-01) as a
   * confirmed tender on the check, then closes the check if it is settled and
   * sends it to SAP like any other payment. Runs as the staff member who sent
   * the prompt. Returns null, recording nothing, when the check can no longer
   * take the money (closed, or paid another way meanwhile): the caller marks
   * the prompt "unapplied" for a refund or a manual move.
   */
  async applyProviderPayment(q: Queryable, propertyId: string, checkId: string, amount: string, reference: string): Promise<string | null> {
    const check = await this.checks.lock(q, propertyId, checkId, false);
    if (check.status !== 'open') return null;
    const t = await this.totals(q, check.id);
    // This prompt's own amount is no longer "live" once it is being applied.
    const room = Money.of(t.balance).subtract(t.pending);
    if (Money.of(amount).compare(room) > 0) return null;
    const { rows } = await q.query<{ id: string }>(
      `INSERT INTO pos_payments (property_id, check_id, shift_id, tender, amount, reference, status, business_date, received_by, confirmed_by, confirmed_at)
       VALUES ($1, $2, NULL, 'mpesa', $3, $4, 'confirmed', $5, $6, $6, now()) RETURNING id`,
      [propertyId, check.id, Money.of(amount).toString(), reference, check.businessDate, actorId()],
    );
    await event(q, propertyId, check.id, 'paid', { tenders: [{ tender: 'mpesa', amount, status: 'confirmed', via: 'stk_push', reference }] });
    await this.closeIfSettled(q, check);
    return rows[0].id;
  }

  /** Confirms or fails a pending (e.g. M-PESA) payment; the check closes once nothing is pending (AT-15). */
  async resolvePayment(propertyId: string, paymentId: string, outcome: 'confirmed' | 'failed', reason?: string) {
    return this.db.tx(async (q) => {
      const { rows } = await q.query<{ checkId: string }>('SELECT check_id AS "checkId" FROM pos_payments WHERE property_id = $1 AND id = $2', [propertyId, paymentId]);
      if (!rows[0]) throw new NotFoundException('Payment not found at this property');
      const check = await this.checks.lock(q, propertyId, rows[0].checkId, false);
      const { rows: [p] } = await q.query<{ status: string }>('SELECT status FROM pos_payments WHERE id = $1 FOR UPDATE', [paymentId]);
      if (p.status !== 'pending') throw conflict(`Payment is already ${p.status}`, 'payment_final');
      if (outcome === 'confirmed') {
        await this.needOpenShift(q, propertyId, check);
        await q.query(`UPDATE pos_payments SET status = 'confirmed', confirmed_at = now(), confirmed_by = $2 WHERE id = $1`, [paymentId, actorId()]);
      } else {
        await q.query(`UPDATE pos_payments SET status = 'failed', failed_reason = $2 WHERE id = $1`, [paymentId, reason ?? 'Not received']);
      }
      await event(q, propertyId, check.id, outcome === 'confirmed' ? 'payment_confirmed' : 'payment_failed', { paymentId, reason: reason ?? null });
      if (check.status === 'open') await this.closeIfSettled(q, check);
      return this.checks.view(q, propertyId, check.id);
    });
  }

  /** Closes a check whose total is zero (everything comped or cancelled). */
  async closeZero(propertyId: string, checkId: string) {
    return this.db.tx(async (q) => {
      const check = await this.checks.lock(q, propertyId, checkId);
      await this.checks.sendDrafts(q, check);
      if (!(await this.closeIfSettled(q, check))) {
        const t = await this.totals(q, check.id);
        throw conflict(`${Money.of(t.balance).format()} is still due on ${check.number}`, 'balance_not_zero');
      }
      return this.checks.view(q, propertyId, check.id);
    });
  }

  private async closeIfSettled(q: Queryable, check: LockedCheck): Promise<boolean> {
    const t = await this.totals(q, check.id);
    if (!Money.of(t.pending).isZero() || !Money.of(t.balance).isZero()) return false;
    const settlement = !Money.of(t.roomCharged).isZero()
      ? 'room_charge'
      : !Money.of(t.houseCharged).isZero() || (await this.hasHouseCharge(q, check.id))
        ? 'house_account'
        : !Money.of(t.paid).isZero()
          ? 'payment'
          : 'zero';
    await q.query(
      `UPDATE pos_checks SET status = 'closed', settlement = $2, closed_at = now(), closed_by = $3, finalised_at = now() WHERE id = $1`,
      [check.id, settlement, actorId()],
    );
    await event(q, check.propertyId, check.id, 'closed', { settlement, total: t.total });
    // The paid part goes to SAP now; a room-charged part follows with the folio
    // and a house-account part is not revenue, so each shilling is invoiced once.
    if (!Money.of(t.paid).isZero()) await this.enqueueSapSale(q, check, t);
    return true;
  }

  private async hasHouseCharge(q: Queryable, checkId: string): Promise<boolean> {
    const { rowCount } = await q.query('SELECT 1 FROM house_account_charges WHERE check_id = $1', [checkId]);
    return Boolean(rowCount);
  }

  /**
   * Immediate-payment sales go to SAP as an A/R invoice plus an incoming
   * payment (brief §13 recommended start; SAP-04, SAP-05). Room-charged parts
   * are invoiced with the folio at checkout, so a sale is never invoiced twice:
   * on a mixed check only the paid share is invoiced here, spread over the items
   * the same way the room charge spreads the rest (AT-07).
   */
  private async enqueueSapSale(q: Queryable, check: LockedCheck, t: Totals): Promise<void> {
    const outlet = await outletById(q, check.outletId);
    const { rows: lines } = await q.query<{ name: string; quantity: string; amount: string; sapItemCode: string | null; chargeCode: string; vat: string | null }>(
      `SELECT l.name, l.quantity::text AS quantity, l.amount, mi.sap_item_code AS "sapItemCode", l.charge_code AS "chargeCode",
              (SELECT code FROM unnest(cc.tax_codes) AS code WHERE code LIKE 'O%' LIMIT 1) AS vat
         FROM pos_check_lines l JOIN menu_items mi ON mi.id = l.item_id JOIN charge_codes cc ON cc.code = l.charge_code
        WHERE l.check_id = $1 AND l.status NOT IN ('cancelled', 'wasted') AND l.amount > 0 ORDER BY l.added_at, l.id`,
      [check.id],
    );
    if (!lines.length) return;
    const whole = Money.of(t.paid).equals(t.total);
    const shares = whole ? lines.map((l) => l.amount) : spreadOverLines(t.paid, lines.map((l) => l.amount));
    const splits: TaxSplit[] = [];
    for (const [i, l] of lines.entries()) splits.push(await inclusiveTaxes(q, l.chargeCode, shares[i]));
    // A bill linked to a stay carries that stay's folio number; a walk-in has none.
    const { rows: [folio] } = await q.query<{ number: string }>(
      'SELECT f.number FROM pos_checks c JOIN folios f ON f.stay_id = c.stay_id AND f.is_primary WHERE c.id = $1',
      [check.id],
    );
    const folioNumber = folio?.number ?? null;
    const cardCode = outlet.sapCardCode ?? 'C-WALKIN'; // Small World and Kahama customers are still TBC
    await this.outbox.enqueue({
      propertyId: check.propertyId,
      eventType: 'AR_INVOICE',
      externalRef: check.number,
      payload: {
        documentNumber: check.number,
        cardCode,
        docDate: check.businessDate,
        currency: 'KES',
        folioNumber,
        lines: lines.flatMap((l, i) => {
          if (Money.of(shares[i]).isZero()) return [];
          const unit = Money.of(l.amount).divide(l.quantity);
          const exact = whole && unit.multiply(l.quantity).equals(l.amount);
          const levy = splits[i].lines.find((x) => x.code === LEVY_TAX_CODE);
          const net = splits[i].net;
          const netUnit = Money.of(net).divide(l.quantity);
          const price = !levy
            ? { quantity: exact ? l.quantity : '1', unitPriceInclTax: exact ? unit.toString() : shares[i] }
            : !whole
              ? { quantity: '1', unitPriceExclTax: net }
              : // The real quantity always goes to SAP: it drives the stock issue.
                { quantity: l.quantity, unitPriceExclTax: netUnit.multiply(l.quantity).equals(net) ? netUnit.toString() : preciseUnit(net, l.quantity) };
          return {
            // Non-inventory sales items per tax category until the SAP item mapping is signed off (SAP-03).
            itemCode: l.sapItemCode ?? `POS-${l.chargeCode}`,
            description: whole && price.quantity === l.quantity ? l.name : `${Number(l.quantity)} × ${l.name}${whole ? '' : ' (paid part)'}`,
            ...price,
            ...(levy ? { levy: { ...SAP_LEVY, amount: levy.amount } } : {}),
            taxCode: l.vat ?? 'TBC',
            revenueCentre: outlet.revenueCentre,
            dimension2Code: outlet.sapDimension2Code,
            warehouseCode: outlet.issuingWarehouseCode ?? undefined,
          };
        }),
      },
    });
    // Every tender is its own receipt, applied to this invoice, so a paid bill is closed in SAP. The
    // worker takes the G/L account for the method from the customer master (SAP-16); one that is not
    // mapped shows as failed and can be sent again once it is.
    const { rows: pays } = await q.query<{ tender: PosTender; amount: string; refs: string | null }>(
      `SELECT tender::text AS tender, sum(amount)::numeric(18,2)::text AS amount,
              string_agg(reference, ' ') FILTER (WHERE reference IS NOT NULL) AS refs
         FROM pos_payments WHERE check_id = $1 AND status = 'confirmed'
        GROUP BY tender ORDER BY tender`,
      [check.id],
    );
    for (const p of pays) {
      await this.outbox.enqueue({
        propertyId: check.propertyId,
        eventType: 'INCOMING_PAYMENT',
        externalRef: `${check.number}-PAY-${p.tender.toUpperCase()}`,
        payload: {
          receiptNumber: check.number,
          cardCode,
          docDate: check.businessDate,
          folioNumber,
          // 'other' has no account mapping: the worker rejects it visibly rather than guessing.
          method: SAP_METHOD[p.tender],
          ...(p.tender === 'cash' ? { cashSum: p.amount } : { transferSum: p.amount, transferReference: p.refs?.slice(0, 27) }),
          appliesTo: [{ invoiceRef: check.number, amount: p.amount }],
        },
      });
    }
  }

  // -------------------------------------------------------------------------
  // Room charge (POS-09, BIL-02, BIL-03, BIL-12, BIL-17)
  // -------------------------------------------------------------------------

  /** In-house guests a waiter can charge to, with eligibility shown before posting (POS-09). */
  async lookupStays(propertyId: string, query: string) {
    const term = query.trim();
    const { rows } = await this.db.query<{
      stayId: string; stayNumber: string; roomNumber: string; guestName: string; departureDate: string; roomChargeAllowed: boolean;
      creditLimit: string | null; folioStatus: string; balance: string;
    }>(
      `SELECT s.id AS "stayId", s.number AS "stayNumber", rm.number AS "roomNumber", g.first_name || ' ' || g.last_name AS "guestName",
              s.departure_date AS "departureDate", s.room_charge_allowed AS "roomChargeAllowed", s.credit_limit AS "creditLimit",
              f.status AS "folioStatus", fb.balance
         FROM stays s JOIN rooms rm ON rm.id = s.room_id JOIN guests g ON g.id = s.primary_guest_id
         JOIN folios f ON f.stay_id = s.id AND f.is_primary JOIN folio_balances fb ON fb.folio_id = f.id
        WHERE s.property_id = $1 AND s.status = 'checked_in'
          AND ($2 = '' OR rm.number = $2 OR g.last_name ILIKE $3 OR g.first_name ILIKE $3)
        ORDER BY rm.number LIMIT 20`,
      [propertyId, term, `${term.replace(/[%_\\]/g, '')}%`],
    );
    return rows.map((r) => {
      const available = r.creditLimit === null ? null : Money.of(r.creditLimit).subtract(r.balance);
      const reason = !r.roomChargeAllowed
        ? 'Room charges are not allowed for this stay'
        : r.folioStatus !== 'open'
          ? 'The folio is closed'
          : available !== null && available.compare(0) <= 0
            ? 'Credit limit reached'
            : null;
      return { ...r, available: available?.toString() ?? null, eligible: reason === null, reason };
    });
  }

  async roomCharge(propertyId: string, checkId: string, input: RoomChargeInput) {
    return this.db.tx(async (q) => {
      // Same lock order as the front desk (property → stay → folio), then the
      // check: a charge racing checkout is either settled or refused (AT-09).
      await businessDate(q, propertyId, true);
      const folio = await this.folios.lockPrimaryForStay(q, propertyId, input.stayId);
      const check = await this.checks.lock(q, propertyId, checkId);
      if (check.stayId && check.stayId !== folio.stayId) throw conflict(`Check ${check.number} belongs to another stay`, 'stay_mismatch');
      if (folio.stayStatus !== 'checked_in') {
        throw conflict(`Stay ${folio.stayNumber} is ${folio.stayStatus.replace('_', ' ')}; only in-house guests can charge to the room`, 'stay_not_in_house');
      }
      if (!folio.roomChargeAllowed) throw conflict(`Room charges are not allowed for stay ${folio.stayNumber}`, 'room_charge_blocked');
      if (folio.status !== 'open') throw conflict(`Folio ${folio.number} is closed`, 'folio_closed');
      const ack = input.acknowledgement;
      if (ack.method === 'guest_signature' && !ack.signature) throw new BadRequestException('Capture the guest’s signature, or verify the guest and choose staff verified (BIL-03)');

      const { rowCount: cancelled } = await q.query('SELECT 1 FROM pos_room_charge_cancellations WHERE check_id = $1', [check.id]);
      if (cancelled) throw conflict(`${check.number} was charged to a room and cancelled; take payment for it instead`, 'room_charge_cancelled');
      await this.checks.sendDrafts(q, check);
      const t = await this.totals(q, check.id);
      if (!Money.of(t.pending).isZero()) throw conflict('A payment on this check is still pending; confirm or fail it first', 'pending_payments');
      const amount = Money.of(t.balance);
      if (amount.compare(0) <= 0) throw conflict(`Nothing is due on ${check.number}`, 'nothing_due');
      if (folio.creditLimit !== null) {
        const bal = await this.folios.balance(q, folio.id);
        const available = Money.of(folio.creditLimit).subtract(bal.balance);
        if (amount.compare(available) > 0) {
          throw conflict(`This would take stay ${folio.stayNumber} over its credit limit; ${available.format()} is available`, 'credit_limit', {
            available: available.toString(),
          });
        }
      }

      // A supervisor signs off every room charge (Kahama demo, 25 Nov 2026).
      const approvalId = await this.approvals.approve({
        permission: 'approve.room_charge', propertyId, action: 'pos.room_charge', entityType: 'pos_check', entityId: check.id,
        reason: input.reason?.trim() || `Charge ${check.number} to stay ${folio.stayNumber}`, approval: input.approval,
        details: { check: check.number, stay: folio.stayNumber, amount: amount.toString() },
      });

      // Only the unpaid part moves to the folio, spread over the items so the folio stays itemised (AT-07).
      const lines = await this.checks.lines(q, check.id, `status NOT IN ('cancelled', 'wasted') AND amount > 0`);
      const parts = spreadOverLines(amount.toString(), lines.map((l) => l.amount));
      const full = amount.equals(t.total);
      const chargeIds: string[] = [];
      for (const [i, l] of lines.entries()) {
        if (Money.of(parts[i]).isZero()) continue;
        const posted = await this.folios.postCharge(q, {
          folio,
          chargeCode: l.chargeCode,
          description: `${Number(l.quantity)} × ${l.name}${full ? '' : ' (balance)'}`,
          quantity: '1',
          unitPrice: parts[i],
          outletId: check.outletId,
          serviceDate: check.businessDate,
          reference: check.number,
          posCheckId: check.id,
        });
        chargeIds.push(posted.id);
      }
      await q.query(
        `INSERT INTO pos_room_charges (property_id, check_id, stay_id, folio_id, amount, acknowledgement_method, signed_name, signature, business_date, posted_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
        [propertyId, check.id, folio.stayId, folio.id, amount.toString(), ack.method, ack.signedName.trim(), ack.signature ?? null, check.businessDate, actorId()],
      );
      if (!check.stayId) await q.query('UPDATE pos_checks SET stay_id = $2 WHERE id = $1', [check.id, folio.stayId]);
      await event(q, propertyId, check.id, 'room_charged', { stay: folio.stayNumber, folio: folio.number, amount: amount.toString(), method: ack.method });
      await this.audit.record({
        action: 'pos.room_charge', entityType: 'pos_check', entityId: check.id, propertyId,
        newValues: { folio: folio.number, amount: amount.toString(), chargeIds, acknowledgement: ack.method, approvalId },
      });
      await this.closeIfSettled(q, check);
      return { ...(await this.checks.view(q, propertyId, check.id)), posting: { folioNumber: folio.number, stayNumber: folio.stayNumber, amount: amount.toString(), folioChargeIds: chargeIds } };
    });
  }

  /**
   * Moves a room charge posted to the wrong room to the right one (Kahama
   * demo, 25 Nov 2026). The wrong folio gets a linked reversal of each charge
   * from this check and the right folio the same charges, all under one
   * supervisor approval; the check stays closed. Both guests must be in house
   * with open folios: after checkout the folio needs a credit note instead.
   */
  async moveRoomCharge(propertyId: string, checkId: string, input: RoomChargeInput & { reason: string }) {
    return this.db.tx(async (q) => {
      await businessDate(q, propertyId, true);
      const { rows: [current] } = await q.query<{ stayId: string; amount: string }>(
        `SELECT coalesce(m.to_stay_id, rc.stay_id) AS "stayId", rc.amount::text AS amount
           FROM pos_room_charges rc
           LEFT JOIN LATERAL (SELECT to_stay_id FROM pos_room_charge_moves WHERE check_id = rc.check_id ORDER BY moved_at DESC LIMIT 1) m ON true
          WHERE rc.property_id = $1 AND rc.check_id = $2
            AND NOT EXISTS (SELECT 1 FROM pos_room_charge_cancellations x WHERE x.room_charge_id = rc.id)`,
        [propertyId, checkId],
      );
      if (!current) throw conflict('This bill is not charged to a room', 'no_room_charge');
      if (current.stayId === input.stayId) throw conflict('The bill is already charged to that room', 'same_stay');
      // Same lock order as everywhere else (property, then folios, then the check); two folios in id order.
      const [first, second] = [current.stayId, input.stayId].sort();
      const locked = new Map<string, LockedFolio>();
      locked.set(first, await this.folios.lockPrimaryForStay(q, propertyId, first));
      locked.set(second, await this.folios.lockPrimaryForStay(q, propertyId, second));
      const from = locked.get(current.stayId)!;
      const to = locked.get(input.stayId)!;
      const check = await this.checks.lock(q, propertyId, checkId, false);
      if (from.status !== 'open' || from.stayStatus !== 'checked_in') {
        throw conflict(`Stay ${from.stayNumber} has checked out; correct it with a credit note from the front desk`, 'folio_closed');
      }
      if (to.stayStatus !== 'checked_in') throw conflict(`Stay ${to.stayNumber} is not in house`, 'stay_not_in_house');
      if (!to.roomChargeAllowed) throw conflict(`Room charges are not allowed for stay ${to.stayNumber}`, 'room_charge_blocked');
      if (to.status !== 'open') throw conflict(`Folio ${to.number} is closed`, 'folio_closed');
      const ack = input.acknowledgement;
      if (ack.method === 'guest_signature' && !ack.signature) throw new BadRequestException('Capture the guest’s signature, or verify the guest and choose staff verified (BIL-03)');

      const { rows: charges } = await q.query<{ id: string; chargeCode: string; description: string; amount: string; outletId: string | null; serviceDate: string; reference: string | null }>(
        `SELECT fc.id, fc.charge_code AS "chargeCode", fc.description, fc.amount::text AS amount, fc.outlet_id AS "outletId",
                fc.service_date::text AS "serviceDate", fc.reference
           FROM folio_charges fc
          WHERE fc.folio_id = $1 AND fc.pos_check_id = $2 AND fc.reversal_of IS NULL
            AND NOT EXISTS (SELECT 1 FROM folio_charges r WHERE r.reversal_of = fc.id)
          ORDER BY fc.posted_at, fc.id`,
        [from.id, check.id],
      );
      if (!charges.length) throw conflict(`No charges from ${check.number} are left on folio ${from.number}`, 'no_room_charge');
      const amount = Money.sum(charges.map((c) => Money.of(c.amount)));
      if (to.creditLimit !== null) {
        const bal = await this.folios.balance(q, to.id);
        const available = Money.of(to.creditLimit).subtract(bal.balance);
        if (amount.compare(available) > 0) {
          throw conflict(`This would take stay ${to.stayNumber} over its credit limit; ${available.format()} is available`, 'credit_limit', { available: available.toString() });
        }
      }
      const approvalId = await this.approvals.approve({
        permission: 'approve.room_charge', propertyId, action: 'pos.room_charge_move', entityType: 'pos_check', entityId: check.id,
        reason: input.reason, approval: input.approval, details: { check: check.number, from: from.stayNumber, to: to.stayNumber, amount: amount.toString() },
      });
      const reversed: string[] = [];
      const posted: string[] = [];
      for (const c of charges) {
        reversed.push((await this.folios.reverseIn(q, from, c.id, `Moved to stay ${to.stayNumber}: ${input.reason}`, approvalId)).id);
        posted.push(
          (await this.folios.postCharge(q, {
            folio: to, chargeCode: c.chargeCode, description: c.description, quantity: '1', unitPrice: c.amount,
            outletId: c.outletId, serviceDate: c.serviceDate, reference: c.reference ?? check.number, posCheckId: check.id,
          })).id,
        );
      }
      await q.query(
        `INSERT INTO pos_room_charge_moves (property_id, check_id, from_stay_id, from_folio_id, to_stay_id, to_folio_id, amount, reason, approval_id,
                                            acknowledgement_method, signed_name, signature, moved_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
        [propertyId, check.id, from.stayId, from.id, to.stayId, to.id, amount.toString(), input.reason, approvalId, ack.method, ack.signedName.trim(),
         ack.signature ?? null, actorId()],
      );
      await event(q, propertyId, check.id, 'room_charge_moved', { from: from.stayNumber, to: to.stayNumber, amount: amount.toString(), reason: input.reason });
      await this.audit.record({
        action: 'pos.room_charge_move', entityType: 'pos_check', entityId: check.id, propertyId, reason: input.reason,
        newValues: { from: from.number, to: to.number, amount: amount.toString(), reversed, posted, approvalId },
      });
      return this.checks.view(q, propertyId, check.id);
    });
  }

  /**
   * Cancels a room charge (K1, 3 Dec 2026): with a supervisor's approval the
   * guest's folio gets a linked reversal of each charge from this bill, and the
   * bill opens again to be paid another way. Only a bill wholly charged to the
   * room (a paid part is already in SAP), with the guest still in house and the
   * outlet's trading day still open. A bill is charged to a room once: after a
   * cancel it is paid; a wrong room is fixed with a move instead.
   */
  async cancelRoomCharge(propertyId: string, checkId: string, input: { reason: string; approval?: ApprovalInputT }) {
    return this.db.tx(async (q) => {
      await businessDate(q, propertyId, true);
      const { rows: [rc] } = await q.query<{ id: string; stayId: string }>(
        `SELECT rc.id, coalesce(m.to_stay_id, rc.stay_id) AS "stayId"
           FROM pos_room_charges rc
           LEFT JOIN LATERAL (SELECT to_stay_id FROM pos_room_charge_moves WHERE check_id = rc.check_id ORDER BY moved_at DESC LIMIT 1) m ON true
          WHERE rc.property_id = $1 AND rc.check_id = $2
            AND NOT EXISTS (SELECT 1 FROM pos_room_charge_cancellations x WHERE x.room_charge_id = rc.id)`,
        [propertyId, checkId],
      );
      if (!rc) throw conflict('This bill is not charged to a room', 'no_room_charge');
      // Same lock order as the charge: folio, then the check.
      const folio = await this.folios.lockPrimaryForStay(q, propertyId, rc.stayId);
      const check = await this.checks.lock(q, propertyId, checkId, false);
      if (check.status !== 'closed') throw conflict(`Check ${check.number} is ${check.status}`, 'check_not_closed');
      if (folio.status !== 'open' || folio.stayStatus !== 'checked_in') {
        throw conflict(`Stay ${folio.stayNumber} has checked out; correct it with a credit note from the front desk`, 'folio_closed');
      }
      const { rows: [paid] } = await q.query<{ n: number }>(`SELECT count(*)::int AS n FROM pos_payments WHERE check_id = $1 AND status <> 'failed'`, [check.id]);
      if (paid.n) throw conflict(`Part of ${check.number} was paid; only a bill wholly charged to the room can be cancelled`, 'check_has_payments');
      const { rows: [day] } = await q.query<{ status: string }>('SELECT status FROM pos_outlet_days WHERE id = $1', [check.outletDayId]);
      if (day?.status !== 'open') throw conflict(`The trading day of ${check.number} is closed; correct it with a credit note from the front desk`, 'day_closed');

      const { rows: charges } = await q.query<{ id: string; amount: string }>(
        `SELECT fc.id, fc.amount::text AS amount FROM folio_charges fc
          WHERE fc.folio_id = $1 AND fc.pos_check_id = $2 AND fc.reversal_of IS NULL
            AND NOT EXISTS (SELECT 1 FROM folio_charges r WHERE r.reversal_of = fc.id)
          ORDER BY fc.posted_at, fc.id`,
        [folio.id, check.id],
      );
      if (!charges.length) throw conflict(`No charges from ${check.number} are left on folio ${folio.number}`, 'no_room_charge');
      const amount = Money.sum(charges.map((c) => Money.of(c.amount)));
      const approvalId = await this.approvals.approve({
        permission: 'approve.room_charge', propertyId, action: 'pos.room_charge_cancel', entityType: 'pos_check', entityId: check.id,
        reason: input.reason, approval: input.approval, details: { check: check.number, stay: folio.stayNumber, amount: amount.toString() },
      });
      const reversed: string[] = [];
      for (const c of charges) reversed.push((await this.folios.reverseIn(q, folio, c.id, `Room charge cancelled: ${input.reason}`, approvalId)).id);
      await q.query(
        `INSERT INTO pos_room_charge_cancellations (property_id, check_id, room_charge_id, stay_id, folio_id, amount, reason, approval_id, cancelled_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [propertyId, check.id, rc.id, folio.stayId, folio.id, amount.toString(), input.reason, approvalId, actorId()],
      );
      // The guard on closed bills lets exactly this one open again, inside this transaction.
      await q.query("SELECT set_config('app.reopen_check', $1, true)", [check.id]);
      await q.query(`UPDATE pos_checks SET status = 'open', settlement = NULL, closed_at = NULL, closed_by = NULL, finalised_at = NULL WHERE id = $1`, [check.id]);
      await q.query("SELECT set_config('app.reopen_check', '', true)");
      await event(q, propertyId, check.id, 'room_charge_cancelled', { stay: folio.stayNumber, folio: folio.number, amount: amount.toString(), reason: input.reason });
      await this.audit.record({
        action: 'pos.room_charge_cancel', entityType: 'pos_check', entityId: check.id, propertyId, reason: input.reason,
        newValues: { folio: folio.number, amount: amount.toString(), reversed, approvalId },
      });
      return this.checks.view(q, propertyId, check.id);
    });
  }

  // -------------------------------------------------------------------------
  // House accounts (POS-18)
  // -------------------------------------------------------------------------

  async houseAccount(propertyId: string, checkId: string, input: { houseAccountCode: string; reason: string; approval?: ApprovalInputT }) {
    return this.db.tx(async (q) => {
      const check = await this.checks.lock(q, propertyId, checkId);
      const { rows: pays } = await q.query<{ n: number }>(`SELECT count(*)::int AS n FROM pos_payments WHERE check_id = $1 AND status <> 'failed'`, [check.id]);
      if (pays[0].n) throw conflict('A check with payments cannot go to a house account', 'check_has_payments');
      const { rows: accts } = await q.query<{ id: string; name: string; monthlyLimit: string | null }>(
        `SELECT id, name, monthly_limit AS "monthlyLimit" FROM house_accounts WHERE property_id = $1 AND code = $2 AND is_active FOR UPDATE`,
        [propertyId, input.houseAccountCode.toUpperCase()],
      );
      const acct = accts[0];
      if (!acct) throw new NotFoundException(`House account ${input.houseAccountCode} not found at this property`);
      await this.checks.sendDrafts(q, check);
      const t = await this.totals(q, check.id);
      if (acct.monthlyLimit !== null) {
        const { rows: [used] } = await q.query<{ used: string }>(
          `SELECT coalesce(sum(amount), 0)::numeric(18,2)::text AS used FROM house_account_charges
            WHERE house_account_id = $1 AND date_trunc('month', business_date) = date_trunc('month', $2::date)`,
          [acct.id, check.businessDate],
        );
        if (Money.of(used.used).add(t.total).compare(acct.monthlyLimit) > 0) {
          throw conflict(`${acct.name} has ${Money.of(acct.monthlyLimit).subtract(used.used).format()} left this month`, 'house_limit');
        }
      }
      const approvalId = await this.approvals.approve({
        permission: 'approve.house_account', propertyId, action: 'pos.house_account', entityType: 'pos_check', entityId: check.id, reason: input.reason,
        approval: input.approval, details: { check: check.number, account: input.houseAccountCode, amount: t.total },
      });
      await q.query(
        `INSERT INTO house_account_charges (property_id, house_account_id, check_id, amount, reason, approval_id, business_date, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [propertyId, acct.id, check.id, t.total, input.reason, approvalId, check.businessDate, actorId()],
      );
      await event(q, propertyId, check.id, 'house_account', { account: input.houseAccountCode, amount: t.total, reason: input.reason });
      await this.closeIfSettled(q, check);
      return this.checks.view(q, propertyId, check.id);
    });
  }

  // -------------------------------------------------------------------------
  // Refunds (POS-11, BIL-07)
  // -------------------------------------------------------------------------

  async refund(propertyId: string, checkId: string, input: { paymentId: string; amount: string; reason: string; reference?: string | null; approval?: ApprovalInputT }) {
    return this.db.tx(async (q) => {
      const check = await this.checks.lock(q, propertyId, checkId, false);
      if (check.status !== 'closed') throw conflict(`Only a closed check can be refunded; ${check.number} is ${check.status}`, 'check_not_closed');
      const { rows } = await q.query<{ tender: string; amount: string; status: string; refunded: string }>(
        `SELECT p.tender::text AS tender, p.amount, p.status,
                coalesce((SELECT sum(r.amount) FROM pos_refunds r WHERE r.payment_id = p.id), 0)::numeric(18,2)::text AS refunded
           FROM pos_payments p WHERE p.id = $1 AND p.check_id = $2 FOR UPDATE OF p`,
        [input.paymentId, check.id],
      );
      const pay = rows[0];
      if (!pay) throw new NotFoundException('Payment not found on this check');
      if (pay.status !== 'confirmed') throw conflict('Only a confirmed payment can be refunded', 'payment_not_confirmed');
      const refundable = Money.of(pay.amount).subtract(pay.refunded);
      const amount = Money.of(input.amount);
      if (amount.compare(refundable) > 0) throw conflict(`At most ${refundable.format()} of this payment can still be refunded`, 'refund_too_large');
      const approvalId = await this.approvals.approve({
        permission: 'approve.refund', propertyId, action: 'pos.refund', entityType: 'pos_check', entityId: check.id, reason: input.reason,
        approval: input.approval, details: { check: check.number, tender: pay.tender, amount: amount.toString() },
      });
      const shiftId = pay.tender === 'cash' ? await this.openShift(q, propertyId) : null;
      if (pay.tender === 'cash' && !shiftId) throw conflict('Open your cashier shift to pay a cash refund from the drawer', 'no_open_shift');
      const day = await this.days.currentDay(q, await outletById(q, check.outletId), true);
      const number = await this.numbering.next(propertyId, 'REFUND');
      const { rows: [r] } = await q.query<{ id: string }>(
        `INSERT INTO pos_refunds (property_id, number, check_id, payment_id, tender, amount, reason, approval_id, shift_id, reference, business_date, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) RETURNING id`,
        [propertyId, number, check.id, input.paymentId, pay.tender, amount.toString(), input.reason, approvalId, shiftId, input.reference ?? null,
         day!.businessDate, actorId()],
      );
      await event(q, propertyId, check.id, 'refunded', { number, tender: pay.tender, amount: amount.toString(), reason: input.reason });
      await this.audit.record({ action: 'pos.refund', entityType: 'pos_check', entityId: check.id, propertyId, reason: input.reason, newValues: { refundId: r.id, number, amount: amount.toString() } });
      return { refund: { id: r.id, number, tender: pay.tender, amount: amount.toString() }, check: await this.checks.view(q, propertyId, check.id) };
    });
  }
}
