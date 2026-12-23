import { BadRequestException, HttpException, Inject, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { Money } from '@hotel/shared';
import { AuditService } from '../audit/audit.service';
import { APP_CONFIG, AppConfig } from '../config';
import { DbService, Queryable } from '../db/db.service';
import { requestContext, SYSTEM_SCOPE } from '../db/request-context';
import { conflict, isPgError, withSavepoint } from '../frontoffice/common';
import { FoliosService } from '../frontoffice/folios.service';
import { PosSettlementService } from '../pos/settlement.service';
import { maskPhone, normalisePhone, parseC2bConfirmation } from './daraja.client';
import { MpesaService } from './mpesa.service';
import { maskTillCode, seesFullTillCodes } from './till-codes';

interface C2bRow {
  id: string;
  propertyId: string | null;
  transId: string;
  amount: string;
  claimedAt: Date | null;
}

/** "Already used" means applied here, or recorded under the same code by a prompt or by hand. */
const USED_SQL = `(c.claimed_at IS NOT NULL
   OR EXISTS (SELECT 1 FROM pos_payments p WHERE p.tender = 'mpesa' AND upper(p.reference) = c.trans_id AND p.status <> 'failed')
   OR EXISTS (SELECT 1 FROM folio_payments p WHERE p.tender = 'mpesa' AND upper(p.reference) = c.trans_id AND p.status <> 'failed'))`;

/**
 * M-PESA payments made straight to a till or paybill (C2B, INT-01). Safaricom
 * confirms each payment into a registered shortcode; staff then check the code
 * the guest shows them and apply it to a bill or folio, once.
 */
@Injectable()
export class MpesaC2bService {
  private readonly log = new Logger('MpesaC2b');

  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly db: DbService,
    private readonly mpesa: MpesaService,
    private readonly settlement: PosSettlementService,
    private readonly folios: FoliosService,
    private readonly audit: AuditService,
  ) {}

  // -------------------------------------------------------------------------
  // From Safaricom
  // -------------------------------------------------------------------------

  /** Stores a confirmation once, under the property whose till received it. */
  async confirmation(body: unknown): Promise<void> {
    const c = parseC2bConfirmation(body);
    if (!c) {
      this.log.warn('Ignored a C2B confirmation without a valid TransID, amount or shortcode');
      return;
    }
    await this.db.tx(async (q) => {
      // A till's confirmations may name its store number or its till number.
      const { rows: tills } = await q.query<{ id: string; propertyId: string; byTill: boolean }>(
        `SELECT id, property_id AS "propertyId", till_number = $1 AS "byTill" FROM mpesa_tills
          WHERE is_active AND (shortcode = $1 OR till_number = $1) ORDER BY (till_number = $1) DESC`,
        [c.businessShortcode],
      );
      const exact = tills.filter((t) => t.byTill);
      const candidates = exact.length ? exact : tills;
      const properties = new Set(candidates.map((t) => t.propertyId));
      const propertyId = properties.size === 1 ? candidates[0].propertyId : null;
      const tillId = candidates.length === 1 ? candidates[0].id : null;
      const { rowCount } = await q.query(
        `INSERT INTO mpesa_c2b_payments (property_id, till_id, trans_id, amount, trans_time, transaction_type, business_shortcode, bill_ref, msisdn, first_name, payload)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) ON CONFLICT (trans_id) DO NOTHING`,
        [propertyId, tillId, c.transId, c.amount, c.transTime, c.transactionType, c.businessShortcode, c.billRef, c.msisdn, c.firstName, JSON.stringify(body)],
      );
      this.log.log(`C2B ${c.transId} ${c.amount} to ${c.businessShortcode}${rowCount ? '' : ' (repeat, ignored)'}${propertyId ? '' : ' — no matching till'}`);
    }, SYSTEM_SCOPE);
  }

  // -------------------------------------------------------------------------
  // Staff
  // -------------------------------------------------------------------------

  private scope(propertyId: string) {
    return { all: false, propertyIds: [propertyId] };
  }

  /** Recent payments into this property's tills that are on no bill or folio yet. */
  async received(propertyId: string, f: { outletCode?: string; hours?: number } = {}) {
    const { rows } = await this.db.tx(
      (q) =>
        q.query(
          `SELECT c.id, c.trans_id AS code, c.amount::text AS amount, c.first_name AS "firstName", c.msisdn AS phone,
                  coalesce(c.trans_time, c.received_at) AS "paidAt", t.name AS "tillName",
                  ($2::text IS NOT NULL AND c.till_id = (SELECT ot.till_id FROM mpesa_outlet_tills ot JOIN outlets o ON o.id = ot.outlet_id
                                                         WHERE o.property_id = $1 AND o.code = $2)) AS "thisOutlet"
             FROM mpesa_c2b_payments c LEFT JOIN mpesa_tills t ON t.id = c.till_id
            WHERE c.property_id = $1 AND c.received_at > now() - make_interval(hours => $3) AND NOT ${USED_SQL}
            ORDER BY "thisOutlet" DESC NULLS LAST, c.received_at DESC LIMIT 50`,
          [propertyId, f.outletCode ?? null, f.hours ?? 12],
        ),
      this.scope(propertyId),
    );
    const full = seesFullTillCodes();
    return rows.map((r) => ({ ...r, code: full ? r.code : maskTillCode(r.code as string), phone: typeof r.phone === "string" && /^\d{12}$/.test(r.phone) ? maskPhone(r.phone) : null }));
  }

  /**
   * What staff see when they type a code: received (with amount and name),
   * already used (and where), or not received yet.
   */
  async lookup(propertyId: string, rawCode: string) {
    const full = this.code(rawCode);
    const code = this.shown(full);
    const row = await this.find(full);
    if (!row || (row.propertyId && row.propertyId !== propertyId)) {
      return { code, status: 'not_received' as const, message: `${code} has not come in to this property's tills yet. Check the code, or wait a minute and check again.` };
    }
    const { rows: [info] } = await this.db.tx(
      (q) =>
        q.query(
          `SELECT c.amount::text AS amount, c.first_name AS "firstName", coalesce(c.trans_time, c.received_at) AS "paidAt", t.name AS "tillName",
                  ${USED_SQL} AS used,
                  coalesce((SELECT ch.number FROM pos_payments p JOIN pos_checks ch ON ch.id = p.check_id
                             WHERE p.tender = 'mpesa' AND upper(p.reference) = c.trans_id AND p.status <> 'failed' LIMIT 1),
                           (SELECT f.number FROM folio_payments p JOIN folios f ON f.id = p.folio_id
                             WHERE p.tender = 'mpesa' AND upper(p.reference) = c.trans_id AND p.status <> 'failed' LIMIT 1)) AS "usedOn"
             FROM mpesa_c2b_payments c LEFT JOIN mpesa_tills t ON t.id = c.till_id WHERE c.id = $1`,
          [row.id],
        ),
      row.propertyId ? this.scope(propertyId) : SYSTEM_SCOPE,
    );
    if (info.used) return { code, status: 'used' as const, amount: info.amount, usedOn: info.usedOn, message: `${code} is already recorded${info.usedOn ? ` on ${info.usedOn}` : ''}.` };
    return { code, status: 'available' as const, amount: info.amount, firstName: info.firstName, paidAt: info.paidAt, tillName: info.tillName };
  }

  /** Applies a received payment to an open bill: a confirmed M-PESA payment with that code. */
  async claimForCheck(propertyId: string, checkId: string, rawCode: string) {
    const code = this.code(rawCode);
    const row = await this.claimable(propertyId, code);
    await this.db.tx(async (q) => {
      const c = await this.lockRow(q, row.id);
      const { due } = await this.settlement.promptable(q, propertyId, checkId); // open bill, open shift, nothing held by a prompt
      if (Money.of(c.amount).compare(due) > 0) {
        throw conflict(`The guest paid KSh ${Money.of(c.amount).format()} but only KSh ${Money.of(due).format()} is due; ask a manager`, 'overpayment');
      }
      const paymentId = await this.apply(q, () => this.settlement.applyProviderPayment(q, propertyId, checkId, c.amount, code), code);
      if (!paymentId) throw conflict('The bill can no longer take this payment', 'check_closed');
      await q.query('UPDATE mpesa_c2b_payments SET pos_payment_id = $2, claimed_by = $3, claimed_at = now() WHERE id = $1', [c.id, paymentId, this.actor()]);
      await this.audit.record({ action: 'mpesa.c2b_claim', entityType: 'pos_check', entityId: checkId, propertyId, newValues: { code, amount: c.amount } });
    }, this.scope(propertyId));
    return { code: this.shown(code), status: 'applied' as const };
  }

  /** Applies a received payment to a guest folio (deposit before arrival). */
  async claimForFolio(propertyId: string, folioId: string, rawCode: string) {
    const code = this.code(rawCode);
    const row = await this.claimable(propertyId, code);
    await this.db.tx(async (q) => {
      const c = await this.lockRow(q, row.id);
      const folio = await this.folios.lock(q, propertyId, folioId);
      const paymentId = await this.apply(
        q,
        async () => (await this.folios.recordTenders(q, folio, [{ tender: 'mpesa', amount: c.amount, reference: code, status: 'confirmed' }]))[0],
        code,
      );
      await q.query('UPDATE mpesa_c2b_payments SET folio_payment_id = $2, claimed_by = $3, claimed_at = now() WHERE id = $1', [c.id, paymentId, this.actor()]);
      await this.audit.record({ action: 'mpesa.c2b_claim', entityType: 'folio', entityId: folio.id, propertyId, newValues: { code, amount: c.amount } });
    }, this.scope(propertyId));
    return { code: this.shown(code), status: 'applied' as const };
  }

  /** The code as this member of staff may see it in an answer. */
  private shown(code: string): string {
    return seesFullTillCodes() ? code : maskTillCode(code);
  }

  private code(raw: string): string {
    const code = raw.trim().toUpperCase();
    if (!/^[A-Z0-9]{8,12}$/.test(code)) throw new BadRequestException('Enter the 10-character M-PESA code from the SMS, e.g. UL47S4YH3T');
    return code;
  }

  private actor(): string | null {
    return requestContext.get()?.user?.id ?? null;
  }

  private async find(code: string): Promise<C2bRow | null> {
    const { rows } = await this.db.tx(
      (q) =>
        q.query<C2bRow>(
          `SELECT id, property_id AS "propertyId", trans_id AS "transId", amount::text AS amount, claimed_at AS "claimedAt"
             FROM mpesa_c2b_payments WHERE trans_id = $1`,
          [code],
        ),
      SYSTEM_SCOPE,
    );
    return rows[0] ?? null;
  }

  /** The received payment for a code, ready to apply here; an unassigned one is taken by this property. */
  private async claimable(propertyId: string, code: string): Promise<C2bRow> {
    const look = await this.lookup(propertyId, code);
    if (look.status === 'not_received') throw conflict(look.message, 'not_received');
    if (look.status === 'used') throw conflict(look.message, 'code_used');
    const row = (await this.find(code))!;
    if (!row.propertyId) {
      await this.db.tx(
        (q) => q.query('UPDATE mpesa_c2b_payments SET property_id = $2 WHERE id = $1 AND property_id IS NULL', [row.id, propertyId]),
        SYSTEM_SCOPE,
      );
    }
    return row;
  }

  private async lockRow(q: Queryable, id: string): Promise<C2bRow> {
    const { rows } = await q.query<C2bRow>(
      `SELECT id, property_id AS "propertyId", trans_id AS "transId", amount::text AS amount, claimed_at AS "claimedAt"
         FROM mpesa_c2b_payments WHERE id = $1 FOR UPDATE`,
      [id],
    );
    if (!rows[0]) throw new NotFoundException('M-PESA payment not found at this property');
    if (rows[0].claimedAt) throw conflict(`${this.shown(rows[0].transId)} is already recorded`, 'code_used');
    return rows[0];
  }

  private async apply(q: Queryable, fn: () => Promise<string | null>, code: string): Promise<string | null> {
    try {
      return await withSavepoint(q, 'c2b_apply', fn);
    } catch (err) {
      if (isPgError(err, '23505')) throw conflict(`${this.shown(code)} is already recorded`, 'code_used');
      if (err instanceof HttpException && (err.getResponse() as { error?: string })?.error === 'duplicate_payment') throw conflict(`${this.shown(code)} is already recorded`, 'code_used');
      throw err;
    }
  }

  // -------------------------------------------------------------------------
  // Set-up (group)
  // -------------------------------------------------------------------------

  private urls() {
    const base = `${this.mpesa.callbackBase()}/c2b/${this.config.MPESA_CALLBACK_TOKEN}`;
    return { confirmation: `${base}/confirmation`, validation: `${base}/validation` };
  }

  private async till(propertyId: string, id: string) {
    const { rows } = await this.db.tx(
      (q) => q.query<{ id: string; name: string; kind: string; shortcode: string; tillNumber: string | null }>(
        `SELECT id, name, kind, shortcode, till_number AS "tillNumber" FROM mpesa_tills WHERE property_id = $1 AND id = $2`, [propertyId, id]),
      this.scope(propertyId),
    );
    if (!rows[0]) throw new NotFoundException('Till not found at this property');
    return rows[0];
  }

  /** Asks Safaricom to send this till's (store's) payment confirmations here. Safe to repeat. */
  async register(propertyId: string, tillId: string) {
    if (!this.mpesa.enabled) throw conflict('M-PESA is not set up on this server', 'mpesa_off');
    const t = await this.till(propertyId, tillId);
    const u = this.urls();
    const r = await this.mpesa.daraja(t.shortcode).registerC2b(u.confirmation, u.validation);
    if (!r.ok) throw conflict(`Safaricom refused the registration for ${t.shortcode}: ${r.message}`, 'c2b_register_failed');
    await this.db.tx(
      (q) => q.query('UPDATE mpesa_tills SET c2b_registered_at = now(), updated_at = now() WHERE id = $1', [t.id]),
      this.scope(propertyId),
    );
    await this.audit.record({ action: 'mpesa.c2b_register', entityType: 'mpesa_till', entityId: t.id, propertyId, newValues: { shortcode: t.shortcode } });
    return this.mpesa.tills(propertyId);
  }

  /** Sandbox only: makes Safaricom send a pretend direct payment to this till. */
  async simulate(propertyId: string, tillId: string, x: { amount: string; phone: string }) {
    if (this.config.MPESA_ENV !== 'sandbox') throw conflict('Simulated payments only work on the Safaricom sandbox', 'not_sandbox');
    const t = await this.till(propertyId, tillId);
    const phone = normalisePhone(x.phone);
    if (!phone) throw new BadRequestException('Enter a Safaricom mobile number');
    const amount = Number(Money.of(x.amount).toString().split('.')[0]);
    if (amount < 1) throw new BadRequestException('Whole shillings, 1 or more');
    const r = await this.mpesa.daraja(t.shortcode).simulateC2b({
      amount, phone, billRef: 'YEASTAY', commandId: t.kind === 'till' ? 'CustomerBuyGoodsOnline' : 'CustomerPayBillOnline',
    });
    if (!r.ok) throw conflict(`Safaricom refused the simulated payment: ${r.message}`, 'c2b_simulate_failed');
    return { sent: true, message: r.message };
  }
}
