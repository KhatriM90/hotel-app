import {
  BadRequestException,
  HttpException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleDestroy,
  OnModuleInit,
  ServiceUnavailableException,
} from '@nestjs/common';
import { Money } from '@hotel/shared';
import { randomUUID } from 'node:crypto';
import { AuditService } from '../audit/audit.service';
import { APP_CONFIG, AppConfig } from '../config';
import { DbService, Queryable } from '../db/db.service';
import { requestContext, SYSTEM_SCOPE } from '../db/request-context';
import { conflict, isPgError, withSavepoint } from '../frontoffice/common';
import { FoliosService } from '../frontoffice/folios.service';
import { PosSettlementService } from '../pos/settlement.service';
import { DARAJA_URLS, DarajaClient, maskPhone, normalisePhone, parseStkCallback, SANDBOX_PASSKEY, StkCallback } from './daraja.client';

type Status = 'sending' | 'awaiting' | 'paid' | 'failed' | 'unapplied' | 'needs_review';

interface Row {
  id: string;
  propertyId: string;
  checkId: string | null;
  folioId: string | null;
  amount: string;
  phone: string;
  accountReference: string;
  status: Status;
  checkoutRequestId: string | null;
  receiptNumber: string | null;
  paidAmount: string | null;
  callbackAt: Date | null;
  requestedBy: string;
  requestedAt: Date;
  lastQueryAt: Date | null;
}

const ROW = `id, property_id AS "propertyId", check_id AS "checkId", folio_id AS "folioId", amount::text AS amount, phone,
  account_reference AS "accountReference", status, checkout_request_id AS "checkoutRequestId", receipt_number AS "receiptNumber",
  paid_amount::text AS "paidAmount", callback_at AS "callbackAt", requested_by AS "requestedBy", requested_at AS "requestedAt",
  last_query_at AS "lastQueryAt"`;

/** Timings for prompts whose callback is late or never comes (seconds). */
export const MPESA_TIMING = {
  /** Leave the guest this long to enter their PIN before asking Safaricom. */
  firstQueryAfter: 25,
  /** Gap between status queries for one prompt. */
  queryEvery: 20,
  /** Paid per Safaricom but no receipt number yet: wait this long for the callback. */
  receiptWait: 120,
  /** Still unknown after this long: a person checks the M-PESA statement. */
  giveUpAfter: 300,
  /** A row stuck in "sending" (the API stopped mid-request). */
  sendingStuckAfter: 120,
};

const age = (t: Date | null, now: Date) => (t ? (now.getTime() - new Date(t).getTime()) / 1000 : Infinity);

/**
 * M-PESA Express (STK push) payments for POS bills and guest folios (INT-01).
 *
 * Send: the bill or folio is checked and a request row saved (one live prompt
 * per bill/folio; the client's Idempotency-Key is unique), then Safaricom is
 * asked to prompt the phone. The DB transaction is never held open across the
 * call to Safaricom.
 *
 * Confirm: Safaricom's callback (on a secret address) is stored. A success
 * with a receipt number and exactly the amount asked for becomes a payment at
 * once, and the STK status query double-checks it afterwards. Anything else
 * (failure, odd amount) is settled by the status query. Either way a prompt
 * becomes at most one payment (§9). A background sweep queries prompts whose
 * callback is late.
 */
@Injectable()
export class MpesaService implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger('Mpesa');
  private client: DarajaClient | null = null;
  private timer: NodeJS.Timeout | null = null;

  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly db: DbService,
    private readonly settlement: PosSettlementService,
    private readonly folios: FoliosService,
    private readonly audit: AuditService,
  ) {}

  onModuleInit(): void {
    if (this.enabled && this.config.MPESA_SWEEP_ENABLED) {
      this.timer = setInterval(() => void this.sweep().catch((err) => this.log.error(`sweep failed: ${(err as Error).message}`)), 15_000);
      this.timer.unref();
    }
  }

  onModuleDestroy(): void {
    this.stopped = true;
    for (const t of this.pending) clearTimeout(t);
    if (this.timer) clearInterval(this.timer);
  }

  get enabled(): boolean {
    const c = this.config;
    return Boolean(c.MPESA_CONSUMER_KEY && c.MPESA_CONSUMER_SECRET && this.passkey && c.MPESA_CALLBACK_BASE_URL && c.MPESA_CALLBACK_TOKEN);
  }

  private get passkey(): string | undefined {
    return this.config.MPESA_PASSKEY ?? (this.config.MPESA_ENV === 'sandbox' ? SANDBOX_PASSKEY : undefined);
  }

  private get daraja(): DarajaClient {
    if (!this.enabled) throw new ServiceUnavailableException({ statusCode: 503, error: 'mpesa_off', message: 'M-PESA prompts are not set up on this server' });
    if (!this.client) {
      const c = this.config;
      this.client = new DarajaClient({
        baseUrl: c.MPESA_BASE_URL ?? DARAJA_URLS[c.MPESA_ENV],
        consumerKey: c.MPESA_CONSUMER_KEY!,
        consumerSecret: c.MPESA_CONSUMER_SECRET!,
        passkey: this.passkey!,
        shortcode: c.MPESA_SHORTCODE,
        partyB: c.MPESA_PARTY_B ?? c.MPESA_SHORTCODE,
        transactionType: c.MPESA_TRANSACTION_TYPE,
      });
    }
    return this.client;
  }

  /** What the tablets and reception screens need to know. */
  status() {
    return {
      enabled: this.enabled,
      environment: this.config.MPESA_ENV,
      shortcode: this.enabled ? this.config.MPESA_SHORTCODE : null,
      kind: this.config.MPESA_TRANSACTION_TYPE === 'CustomerBuyGoodsOnline' ? 'till' : 'paybill',
    };
  }

  private callbackUrl(): string {
    return `${this.config.MPESA_CALLBACK_BASE_URL!.replace(/\/+$/, '')}/api/integrations/mpesa/stk-callback/${this.config.MPESA_CALLBACK_TOKEN}`;
  }

  // -------------------------------------------------------------------------
  // Sending a prompt
  // -------------------------------------------------------------------------

  async promptForCheck(propertyId: string, checkId: string, input: { phone: string; amount?: string | null }, key: string) {
    const phone = this.phone(input.phone);
    void this.daraja;
    const existing = await this.byKey(propertyId, key);
    if (existing) return existing;
    const id = await this.db.tx(async (q) => {
      const { check, due } = await this.settlement.promptable(q, propertyId, checkId);
      const amount = this.wholeShillings(input.amount ?? due, due);
      return this.insert(q, { propertyId, checkId: check.id, folioId: null, amount, phone, reference: check.number, key });
    });
    return this.send(propertyId, id);
  }

  async promptForFolio(propertyId: string, folioId: string, input: { phone: string; amount: string }, key: string) {
    const phone = this.phone(input.phone);
    void this.daraja;
    const existing = await this.byKey(propertyId, key);
    if (existing) return existing;
    const id = await this.db.tx(async (q) => {
      const folio = await this.folios.lock(q, propertyId, folioId);
      if (folio.status !== 'open') throw conflict(`Folio ${folio.number} is closed`, 'folio_closed');
      if (['cancelled', 'no_show', 'checked_out'].includes(folio.stayStatus)) throw conflict(`Stay ${folio.stayNumber} is ${folio.stayStatus}`, 'stay_closed');
      const amount = this.wholeShillings(input.amount, null);
      return this.insert(q, { propertyId, checkId: null, folioId: folio.id, amount, phone, reference: folio.number, key });
    });
    return this.send(propertyId, id);
  }

  private phone(raw: string): string {
    const phone = normalisePhone(raw);
    if (!phone) throw new BadRequestException('Enter a Safaricom mobile number, e.g. 0712 345 678');
    return phone;
  }

  /** M-PESA takes whole shillings, never more than is due. */
  private wholeShillings(amount: string, due: string | null): string {
    const m = Money.of(amount);
    if (m.compare(0) <= 0) throw new BadRequestException('Amount must be more than zero');
    if (!m.equals(Money.of(m.toString().split('.')[0]))) {
      const whole = Money.of(m.toString().split('.')[0]);
      throw new BadRequestException(`M-PESA prompts take whole shillings; ask for ${whole.format()} and take the cents another way`);
    }
    if (due && m.compare(due) > 0) throw conflict(`${m.format()} is more than the ${Money.of(due).format()} that can be asked for`, 'overpayment');
    return m.toString();
  }

  private async insert(
    q: Queryable,
    x: { propertyId: string; checkId: string | null; folioId: string | null; amount: string; phone: string; reference: string; key: string },
  ): Promise<string> {
    const user = requestContext.get()?.user;
    if (!user) throw new BadRequestException('Signed-in staff only');
    try {
      const { rows } = await withSavepoint(q, 'mpesa_insert', () =>
        q.query<{ id: string }>(
          `INSERT INTO mpesa_stk_requests (property_id, check_id, folio_id, amount, phone, account_reference, environment, shortcode, idempotency_key, requested_by)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING id`,
          [x.propertyId, x.checkId, x.folioId, x.amount, x.phone, accountReference(x.reference), this.config.MPESA_ENV, this.config.MPESA_SHORTCODE,
           x.key, user.id],
        ),
      );
      await this.audit.record({
        action: 'mpesa.prompt',
        entityType: x.checkId ? 'pos_check' : 'folio',
        entityId: (x.checkId ?? x.folioId)!,
        propertyId: x.propertyId,
        newValues: { amount: x.amount, phone: maskPhone(x.phone) },
      });
      return rows[0].id;
    } catch (err) {
      if (isPgError(err, '23505')) {
        throw conflict('An M-PESA prompt for this bill is already waiting for the guest; wait for it to finish', 'prompt_waiting');
      }
      throw err;
    }
  }

  private async byKey(propertyId: string, key: string) {
    const { rows } = await this.db.query<{ id: string; propertyId: string }>(
      'SELECT id, property_id AS "propertyId" FROM mpesa_stk_requests WHERE idempotency_key = $1',
      [key],
    );
    if (!rows[0]) return null;
    if (rows[0].propertyId !== propertyId) throw new BadRequestException('Idempotency-Key was used for another request');
    return this.get(propertyId, rows[0].id);
  }

  private async send(propertyId: string, id: string) {
    const row = await this.row(SYSTEM_SCOPE, id);
    let result;
    try {
      result = await this.daraja.stkPush({
        amount: Number(Money.of(row.amount).toString().split('.')[0]),
        phone: row.phone,
        accountReference: row.accountReference,
        description: 'YeaStay bill',
        callbackUrl: this.callbackUrl(),
      });
    } catch (err) {
      // Nothing reached the phone (sign-in or network failure before Safaricom accepted it).
      result = { ok: false as const, code: 'network', message: (err as Error).message };
    }
    await this.db.tx(async (q) => {
      if (result.ok) {
        await q.query(
          `UPDATE mpesa_stk_requests SET status = 'awaiting', merchant_request_id = $2, checkout_request_id = $3, result_desc = $4 WHERE id = $1`,
          [id, result.merchantRequestId, result.checkoutRequestId, result.customerMessage || 'Prompt sent'],
        );
      } else {
        await q.query(
          `UPDATE mpesa_stk_requests SET status = 'failed', result_code = $2, result_desc = $3, finished_at = now() WHERE id = $1`,
          [id, result.code, `Safaricom refused the prompt: ${result.message}`],
        );
      }
    }, { all: false, propertyIds: [propertyId] });
    if (!result.ok) this.log.warn(`STK push refused for ${id}: ${result.code} ${result.message}`);
    return this.get(propertyId, id);
  }

  // -------------------------------------------------------------------------
  // Callback and verification
  // -------------------------------------------------------------------------

  tokenMatches(token: string): boolean {
    const expected = this.config.MPESA_CALLBACK_TOKEN;
    if (!expected || token.length !== expected.length) return false;
    let diff = 0;
    for (let i = 0; i < token.length; i++) diff |= token.charCodeAt(i) ^ expected.charCodeAt(i);
    return diff === 0;
  }

  /** Safaricom's STK callback. Stored, then verified with a status query; never trusted alone. */
  async callback(body: unknown): Promise<void> {
    const cb = parseStkCallback(body);
    if (!cb) {
      this.log.warn('Ignored an M-PESA callback with no stkCallback body');
      return;
    }
    const { rows } = await this.db.tx(
      (q) =>
        q.query<{ id: string }>(
          `UPDATE mpesa_stk_requests
              SET callback_payload = $2, callback_at = now(), result_code = $3, result_desc = $4,
                  receipt_number = coalesce(receipt_number, $5), paid_amount = coalesce(paid_amount, $6::numeric),
                  paid_phone = coalesce(paid_phone, $7), transaction_date = coalesce(transaction_date, $8)
            WHERE checkout_request_id = $1 AND status IN ('awaiting', 'needs_review') AND callback_at IS NULL
           RETURNING id`,
          [cb.checkoutRequestId, JSON.stringify(body), cb.resultCode, cb.resultDesc, cb.receiptNumber, safeAmount(cb), cb.phone, cb.transactionDate],
        ),
      SYSTEM_SCOPE,
    ).catch(async (err) => {
      // The same receipt already belongs to another prompt: keep this one for a person to look at.
      if (isPgError(err, '23505')) {
        await this.db.tx(
          (q) =>
            q.query(
              `UPDATE mpesa_stk_requests SET callback_payload = $2, callback_at = now(), status = 'needs_review',
                      note = 'Callback carried an M-PESA receipt already used by another prompt' WHERE checkout_request_id = $1 AND status = 'awaiting'`,
              [cb.checkoutRequestId, JSON.stringify(body)],
            ),
          SYSTEM_SCOPE,
        );
        return { rows: [] as Array<{ id: string }> };
      }
      throw err;
    });
    if (!rows[0]) {
      this.log.log(`M-PESA callback for ${cb.checkoutRequestId} ignored (unknown, repeated or already settled)`);
      return;
    }
    const row = await this.row(SYSTEM_SCOPE, rows[0].id);
    // A success that names a receipt and exactly the amount asked for, on the secret
    // callback address, is recorded at once: Safaricom's status query can lag a minute
    // behind (sandbox, 4 Dec 2026). The query still runs afterwards as a double check.
    if (cb.resultCode === '0' && row.receiptNumber && row.paidAmount && Money.of(row.paidAmount).equals(row.amount)) {
      await this.apply(row.id);
      this.confirmLater(row.id, row.checkoutRequestId!);
      return;
    }
    await this.verify(row.id, cb);
  }

  private readonly pending = new Set<NodeJS.Timeout>();
  private stopped = false;

  /**
   * After recording a payment from its callback, asks Safaricom until it gives a
   * final answer (about 5 s, 20 s, 1 min, 3 min). A final "not paid" against a
   * recorded payment is logged and written to the audit trail for accounts.
   */
  private confirmLater(id: string, checkoutRequestId: string, attempt = 0): void {
    const delays = [5_000, 15_000, 40_000, 120_000];
    if (this.stopped || attempt >= delays.length) return;
    const t = setTimeout(async () => {
      this.pending.delete(t);
      if (this.stopped) return;
      try {
        const r = await this.daraja.stkQuery(checkoutRequestId);
        if (r.state === 'paid') return;
        if (r.state === 'failed') {
          const row = await this.row(SYSTEM_SCOPE, id);
          this.log.error(`M-PESA ${row.receiptNumber} (request ${id}) was recorded from its callback but Safaricom now says: ${r.resultCode} ${r.resultDesc}`);
          await this.audit.record({
            action: 'mpesa.verify_mismatch', entityType: 'mpesa_stk_request', entityId: id, propertyId: row.propertyId,
            reason: `Status query says ${r.resultCode} ${r.resultDesc}; check the M-PESA statement for ${row.receiptNumber}`,
          });
          return;
        }
      } catch (err) {
        this.log.warn(`confirm ${id}: ${(err as Error).message}`);
      }
      this.confirmLater(id, checkoutRequestId, attempt + 1);
    }, delays[attempt]);
    t.unref();
    this.pending.add(t);
  }

  /**
   * Asks Safaricom how a prompt ended and acts on the answer. Safe to call any
   * number of times: a prompt is applied once (row lock, final states, unique
   * receipt and payment references).
   */
  async verify(id: string, cb?: StkCallback, now: Date = new Date()): Promise<void> {
    const row = await this.row(SYSTEM_SCOPE, id);
    if (row.status !== 'awaiting' || !row.checkoutRequestId) return;
    const result = await this.daraja.stkQuery(row.checkoutRequestId, now);
    await this.db.tx(
      (q) =>
        q.query(`UPDATE mpesa_stk_requests SET query_attempts = query_attempts + 1, last_query_at = $2 WHERE id = $1 AND status = 'awaiting'`, [id, now]),
      SYSTEM_SCOPE,
    );
    const elapsed = age(row.requestedAt, now);
    if (result.state === 'failed') {
      return this.finish(row, 'failed', { resultCode: result.resultCode, resultDesc: describeFailure(result.resultCode, result.resultDesc) });
    }
    if (result.state === 'paid') {
      const fresh = await this.row(SYSTEM_SCOPE, id);
      if (!fresh.receiptNumber) {
        // Paid, but the callback (which carries the receipt number) has not come.
        if (elapsed > MPESA_TIMING.receiptWait) {
          return this.finish(fresh, 'needs_review', {
            resultCode: '0',
            resultDesc: 'Safaricom says this was paid but sent no receipt number; enter the code from the guest\'s M-PESA SMS',
          });
        }
        return;
      }
      if (fresh.paidAmount && !Money.of(fresh.paidAmount).equals(fresh.amount)) {
        return this.finish(fresh, 'needs_review', { resultCode: '0', resultDesc: `Paid ${fresh.paidAmount} but ${fresh.amount} was asked for` });
      }
      return this.apply(fresh.id);
    }
    if (elapsed > MPESA_TIMING.giveUpAfter) {
      return this.finish(row, 'needs_review', {
        resultCode: result.resultCode,
        resultDesc: `No final answer from Safaricom after ${Math.round(elapsed / 60)} minutes (${result.resultDesc}); check the M-PESA statement`,
      });
    }
    void cb;
  }

  private async finish(row: Row, status: Exclude<Status, 'sending' | 'awaiting' | 'paid'>, x: { resultCode: string | null; resultDesc: string; note?: string }) {
    await this.db.tx(
      (q) =>
        q.query(
          `UPDATE mpesa_stk_requests SET status = $2, result_code = coalesce($3, result_code), result_desc = $4, note = coalesce($5, note),
                  finished_at = CASE WHEN $2 = 'needs_review' THEN NULL ELSE now() END
            WHERE id = $1 AND status IN ('sending', 'awaiting', 'needs_review')`,
          [row.id, status, x.resultCode, x.resultDesc, x.note ?? null],
        ),
      SYSTEM_SCOPE,
    );
  }

  /**
   * Turns a verified prompt into one confirmed M-PESA payment, as the person
   * who sent the prompt, in the bill's or folio's own property scope.
   */
  private async apply(id: string, resolvedBy?: string): Promise<void> {
    const row = await this.row(SYSTEM_SCOPE, id);
    const scope = { all: false, propertyIds: [row.propertyId] };
    const actor = resolvedBy ?? row.requestedBy;
    const ctx = {
      requestId: requestContext.get()?.requestId ?? randomUUID(),
      user: { id: actor, username: 'mpesa', displayName: 'M-PESA', roles: [], allProperties: false, propertyIds: [row.propertyId] },
      scope,
    };
    await requestContext.run(ctx, () =>
      this.db.tx(async (q) => {
        const { rows } = await q.query<Row>(`SELECT ${ROW} FROM mpesa_stk_requests WHERE id = $1 FOR UPDATE`, [id]);
        const r = rows[0];
        if (!r || !['awaiting', 'needs_review'].includes(r.status) || !r.receiptNumber) return;
        let paymentId: string | null = null;
        let why = '';
        try {
          paymentId = await withSavepoint(q, 'mpesa_apply', async () => {
            if (r.checkId) return this.settlement.applyProviderPayment(q, r.propertyId, r.checkId, r.amount, r.receiptNumber!);
            const folio = await this.folios.lock(q, r.propertyId, r.folioId!);
            const [pid] = await this.folios.recordTenders(q, folio, [{ tender: 'mpesa', amount: r.amount, reference: r.receiptNumber, status: 'confirmed' }]);
            return pid;
          });
          if (!paymentId) why = 'The bill was closed or paid another way before the guest paid';
        } catch (err) {
          if (err instanceof HttpException) {
            const body = err.getResponse() as { error?: string; message?: string };
            if (body?.error === 'duplicate_payment') {
              await q.query(
                `UPDATE mpesa_stk_requests SET status = 'needs_review', note = $2 WHERE id = $1`,
                [id, `M-PESA code ${r.receiptNumber} is already recorded as a payment`],
              );
              return;
            }
            why = body?.message ?? err.message;
          } else throw err;
        }
        if (paymentId) {
          await q.query(
            `UPDATE mpesa_stk_requests SET status = 'paid', ${r.checkId ? 'pos_payment_id' : 'folio_payment_id'} = $2, finished_at = now(),
                    resolved_by = $3, result_desc = coalesce(result_desc, 'Paid') WHERE id = $1`,
            [id, paymentId, resolvedBy ?? null],
          );
        } else {
          await q.query(`UPDATE mpesa_stk_requests SET status = 'unapplied', note = $2, finished_at = now(), resolved_by = $3 WHERE id = $1`, [
            id,
            `${why}. The guest paid ${r.amount} (M-PESA ${r.receiptNumber}): refund it or record it by hand.`,
            resolvedBy ?? null,
          ]);
          this.log.warn(`M-PESA ${r.receiptNumber} for request ${id} could not be applied: ${why}`);
        }
      }, scope),
    );
  }

  /** Background check of prompts whose callback is late (and of rows stuck mid-send). */
  async sweep(now: Date = new Date()): Promise<{ checked: number }> {
    if (!this.enabled) return { checked: 0 };
    const { rows } = await this.db.tx(
      (q) => q.query<Row>(`SELECT ${ROW} FROM mpesa_stk_requests WHERE status IN ('sending', 'awaiting') ORDER BY requested_at LIMIT 50`),
      SYSTEM_SCOPE,
    );
    let checked = 0;
    for (const r of rows) {
      try {
        if (r.status === 'sending') {
          if (age(r.requestedAt, now) > MPESA_TIMING.sendingStuckAfter) {
            await this.finish(r, 'needs_review', { resultCode: null, resultDesc: 'The server stopped while sending this prompt; check whether the guest paid' });
          }
          continue;
        }
        if (age(r.requestedAt, now) < MPESA_TIMING.firstQueryAfter && !r.callbackAt) continue;
        if (age(r.lastQueryAt, now) < MPESA_TIMING.queryEvery) continue;
        checked++;
        await this.verify(r.id, undefined, now);
      } catch (err) {
        this.log.error(`verify ${r.id} failed: ${(err as Error).message}`);
      }
    }
    return { checked };
  }

  // -------------------------------------------------------------------------
  // Staff: look up, re-check, settle by hand
  // -------------------------------------------------------------------------

  /** Asks Safaricom again now (the "Check again" button). */
  async recheck(propertyId: string, id: string) {
    const row = await this.row({ all: false, propertyIds: [propertyId] }, id);
    if (row.status === 'awaiting') await this.verify(row.id);
    return this.get(propertyId, id);
  }

  /**
   * Settles a prompt in needs_review after checking the M-PESA statement:
   * "paid" with the receipt code from the statement or the guest's SMS, or
   * "failed" when no money came in.
   */
  async resolve(propertyId: string, id: string, x: { outcome: 'paid'; receiptNumber: string } | { outcome: 'failed'; reason: string }) {
    const user = requestContext.get()?.user;
    if (!user) throw new BadRequestException('Signed-in staff only');
    const scope = { all: false, propertyIds: [propertyId] };
    const row = await this.row(scope, id);
    if (row.status !== 'needs_review') throw conflict(`This prompt is ${row.status.replace('_', ' ')}; only prompts that need review are settled by hand`, 'not_in_review');
    if (x.outcome === 'failed') {
      await this.db.tx(
        (q) =>
          q.query(`UPDATE mpesa_stk_requests SET status = 'failed', note = $2, resolved_by = $3, finished_at = now() WHERE id = $1 AND status = 'needs_review'`, [
            id,
            `Marked not paid: ${x.reason}`,
            user.id,
          ]),
        scope,
      );
    } else {
      const receipt = x.receiptNumber.trim().toUpperCase();
      if (row.receiptNumber && row.receiptNumber !== receipt) {
        throw conflict(`Safaricom sent receipt ${row.receiptNumber} for this prompt, not ${receipt}`, 'receipt_mismatch');
      }
      try {
        await this.db.tx(
          (q) =>
            q.query(`UPDATE mpesa_stk_requests SET receipt_number = $2, note = coalesce(note, 'Receipt entered by staff') WHERE id = $1 AND status = 'needs_review'`, [
              id,
              receipt,
            ]),
          scope,
        );
      } catch (err) {
        if (isPgError(err, '23505')) throw conflict(`M-PESA code ${receipt} already belongs to another prompt`, 'duplicate_payment');
        throw err;
      }
      await this.apply(id, user.id);
      const after = await this.row(scope, id);
      if (after.status === 'needs_review') throw conflict(`M-PESA code ${receipt} is already recorded as a payment`, 'duplicate_payment');
    }
    await this.audit.record({ action: 'mpesa.resolve', entityType: 'mpesa_stk_request', entityId: id, propertyId, newValues: x });
    return this.get(propertyId, id);
  }

  private async row(scope: { all: boolean; propertyIds: string[] }, id: string): Promise<Row> {
    const { rows } = await this.db.tx((q) => q.query<Row>(`SELECT ${ROW} FROM mpesa_stk_requests WHERE id = $1`, [id]), scope);
    if (!rows[0]) throw new NotFoundException('M-PESA prompt not found at this property');
    return rows[0];
  }

  async get(propertyId: string, id: string) {
    const [one] = await this.list(propertyId, { id });
    if (!one) throw new NotFoundException('M-PESA prompt not found at this property');
    return one;
  }

  async list(propertyId: string, f: { id?: string; checkId?: string; folioId?: string; status?: string; limit?: number } = {}) {
    const { rows } = await this.db.tx(
      (q) =>
        q.query(
          `SELECT r.id, r.status, r.amount::text AS amount, r.phone, r.account_reference AS "accountReference", r.environment,
                  r.check_id AS "checkId", c.number AS "checkNumber", r.folio_id AS "folioId", f.number AS "folioNumber",
                  r.receipt_number AS "receiptNumber", r.result_code AS "resultCode", r.result_desc AS "resultDesc", r.note,
                  coalesce(r.pos_payment_id, r.folio_payment_id) AS "paymentId", r.requested_at AS "requestedAt",
                  u.display_name AS "requestedBy", r.callback_at AS "callbackAt", r.finished_at AS "finishedAt"
             FROM mpesa_stk_requests r JOIN users u ON u.id = r.requested_by
             LEFT JOIN pos_checks c ON c.id = r.check_id LEFT JOIN folios f ON f.id = r.folio_id
            WHERE r.property_id = $1 AND ($2::uuid IS NULL OR r.id = $2) AND ($3::uuid IS NULL OR r.check_id = $3)
              AND ($4::uuid IS NULL OR r.folio_id = $4) AND ($5::text IS NULL OR r.status = $5)
            ORDER BY r.requested_at DESC LIMIT $6`,
          [propertyId, f.id ?? null, f.checkId ?? null, f.folioId ?? null, f.status ?? null, f.limit ?? 100],
        ),
      { all: false, propertyIds: [propertyId] },
    );
    return rows.map((r) => ({ ...r, phone: maskPhone(r.phone as string) }));
  }
}

/** Daraja AccountReference: up to 12 letters/digits; the bill or folio number without dashes. */
export function accountReference(number: string): string {
  const s = number.replace(/[^A-Za-z0-9]/g, '');
  return (s.length > 12 ? s.slice(-12) : s) || 'YEASTAY';
}

function safeAmount(cb: StkCallback): string | null {
  if (!cb.amount || !/^\d+(\.\d{1,2})?$/.test(cb.amount)) return null;
  return cb.amount;
}

/** Plain words for the common STK result codes. */
export function describeFailure(code: string, desc: string): string {
  const known: Record<string, string> = {
    '1': 'The guest does not have enough M-PESA balance',
    '1032': 'The guest cancelled the prompt',
    '1037': 'The guest did not answer the prompt in time (phone off or out of reach)',
    '2001': 'The guest entered the wrong M-PESA PIN',
    '1025': 'Safaricom could not send the prompt; try again',
    '1019': 'The prompt expired before it was answered',
  };
  return known[code] ? `${known[code]} (${code})` : `${desc || 'Not paid'} (${code})`;
}
