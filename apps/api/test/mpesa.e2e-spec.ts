import { INestApplication } from '@nestjs/common';
import { createServer, IncomingMessage, Server } from 'node:http';
import { AddressInfo } from 'node:net';
import request from 'supertest';
import { addDays } from '@hotel/shared';
import { MpesaService } from '../src/payments/mpesa.service';
import { login, ownerClient, startApp, uniqueKey } from './helpers';

/**
 * M-PESA Express (Daraja STK push, INT-01) end to end against PostgreSQL and a
 * fake Daraja server: prompt, callback, status-query verification, payment
 * recorded once and sent to SAP, failures, late callbacks, the one-live-prompt
 * rule, money arriving after a bill was settled another way, and staff review.
 */
describe('M-PESA Express / STK push (INT-01, BIL-04, AT-03, AT-15)', () => {
  let app: INestApplication;
  let http: ReturnType<INestApplication['getHttpServer']>;
  let mpesa: MpesaService;
  const tokens: Record<string, string> = {};
  const TOKEN = 'cb-token-cb-token-cb-token-1234';
  const K1 = '/api/properties/K1';

  // ----- fake Daraja -----
  let daraja: Server;
  let seq = 0;
  const pushes: Array<Record<string, unknown>> = [];
  /** What the status query answers per CheckoutRequestID; default "still processing". */
  const queryAnswer = new Map<string, Record<string, unknown>>();
  let refuseNextPush = false;
  const c2bCalls: Array<{ url: string; auth: string; body: Record<string, unknown> }> = [];
  const readBody = (req: IncomingMessage) =>
    new Promise<Record<string, unknown>>((resolve) => {
      let s = '';
      req.on('data', (c) => (s += c));
      req.on('end', () => resolve(s ? JSON.parse(s) : {}));
    });

  const api = (user: string) => ({
    get: (path: string) => request(http).get(path).set('Authorization', `Bearer ${tokens[user]}`),
    post: (path: string, body: object = {}, key = uniqueKey()) =>
      request(http).post(path).set('Authorization', `Bearer ${tokens[user]}`).set('Idempotency-Key', key).send(body),
    put: (path: string, body: object, key = uniqueKey()) =>
      request(http).put(path).set('Authorization', `Bearer ${tokens[user]}`).set('Idempotency-Key', key).send(body),
  });

  const callback = (checkoutId: string, resultCode: number, meta?: { amount: number; receipt: string }) =>
    request(http)
      .post(`/api/integrations/mpesa/stk-callback/${TOKEN}`)
      .send({
        Body: {
          stkCallback: {
            MerchantRequestID: 'm-1',
            CheckoutRequestID: checkoutId,
            ResultCode: resultCode,
            ResultDesc: resultCode === 0 ? 'The service request is processed successfully.' : 'Request cancelled by user',
            ...(meta && {
              CallbackMetadata: {
                Item: [
                  { Name: 'Amount', Value: meta.amount },
                  { Name: 'MpesaReceiptNumber', Value: meta.receipt },
                  { Name: 'TransactionDate', Value: 20261204153012 },
                  { Name: 'PhoneNumber', Value: 254708374149 },
                ],
              },
            }),
          },
        },
      });

  const checkoutOf = async (promptId: string) => {
    const o = await ownerClient();
    try {
      return (await o.query('SELECT checkout_request_id AS id FROM mpesa_stk_requests WHERE id = $1', [promptId])).rows[0].id as string;
    } finally {
      await o.end();
    }
  };

  let soda: string;
  let originalK1Date: string;
  const sodaCheck = async (qty = '2') => {
    const c = await api('k1.bartender').post(`${K1}/pos/outlets/K1-COCKTAIL/checks`, { serviceType: 'counter' }).expect(201);
    await api('k1.bartender').post(`${K1}/pos/checks/${c.body.id}/lines`, { lines: [{ portionId: soda, quantity: qty }] }).expect(200);
    return (await api('k1.bartender').get(`${K1}/pos/checks/${c.body.id}`).expect(200)).body as { id: string; number: string; totals: { total: string } };
  };

  beforeAll(async () => {
    daraja = createServer(async (req, res) => {
      const send = (status: number, body: unknown) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(body));
      };
      if (req.url?.startsWith('/oauth/v1/generate')) {
        const ok = ['test-consumer-key:test-consumer-secret', 'store-b-key:store-b-secret'].some(
          (c) => req.headers.authorization === `Basic ${Buffer.from(c).toString('base64')}`,
        );
        return ok ? send(200, { access_token: 'tok', expires_in: '3599' }) : send(400, { errorMessage: 'Invalid credentials' });
      }
      const body = await readBody(req);
      if (req.url === '/mpesa/stkpush/v1/processrequest') {
        pushes.push(body);
        if (refuseNextPush) {
          refuseNextPush = false;
          return send(400, { requestId: 'r', errorCode: '400.002.02', errorMessage: 'Bad Request - Invalid PhoneNumber' });
        }
        seq++;
        return send(200, {
          MerchantRequestID: `m-${seq}`, CheckoutRequestID: `ws_CO_TEST_${seq}`, ResponseCode: '0',
          ResponseDescription: 'Success. Request accepted for processing', CustomerMessage: 'Success. Request accepted for processing',
        });
      }
      if (req.url === '/mpesa/c2b/v2/registerurl' || req.url === '/mpesa/c2b/v1/simulate') {
        c2bCalls.push({ url: req.url, auth: String(req.headers.authorization), body });
        return send(200, { OriginatorCoversationID: 'x', ResponseCode: '0', ResponseDescription: req.url.includes('register') ? 'Success' : 'Accept the service request successfully.' });
      }
      if (req.url === '/mpesa/stkpushquery/v1/query') {
        const a = queryAnswer.get(String(body.CheckoutRequestID));
        return a ? send(200, { ResponseCode: '0', ...a }) : send(500, { requestId: 'r', errorCode: '500.001.1001', errorMessage: 'The transaction is being processed' });
      }
      send(404, {});
    });
    await new Promise<void>((r) => daraja.listen(0, '127.0.0.1', r));
    const port = (daraja.address() as AddressInfo).port;

    app = await startApp({
      MPESA_ENV: 'sandbox',
      MPESA_BASE_URL: `http://127.0.0.1:${port}`,
      MPESA_CONSUMER_KEY: 'test-consumer-key',
      MPESA_CONSUMER_SECRET: 'test-consumer-secret',
      MPESA_CALLBACK_BASE_URL: 'https://yeastay-test.example',
      MPESA_CALLBACK_TOKEN: TOKEN,
      MPESA_SWEEP_ENABLED: 'false',
    });
    http = app.getHttpServer();
    mpesa = app.get(MpesaService);
    for (const u of ['owner', 'k1.bartender', 'k1.manager', 'k1.waiter', 'sw.reception', 'km.manager']) tokens[u] = await login(app, u);
    const owner = await ownerClient();
    try {
      await owner.query(`UPDATE properties SET current_business_date = (now() AT TIME ZONE 'Africa/Nairobi')::date`);
      // Trade at K1 on a day of its own, after every day other suites use, and put the date back afterwards.
      originalK1Date = (await owner.query(`SELECT current_business_date::text AS d FROM properties WHERE code = 'K1'`)).rows[0].d;
      await owner.query(
        `UPDATE properties SET current_business_date = greatest(current_business_date + 1,
                (SELECT max(business_date) + 1 FROM pos_outlet_days d WHERE d.property_id = properties.id))
          WHERE code = 'K1'`,
      );
    } finally {
      await owner.end();
    }
    const menu = await api('owner').get(`${K1}/pos/outlets/K1-COCKTAIL/menu`).expect(200);
    soda = menu.body.items.find((i: { code: string; portionCode: string }) => i.code === 'SD-SODA' && i.portionCode === 'STD').portionId;
    const shift = await api('k1.bartender').post(`${K1}/pos/shifts`, { outletCode: 'K1-COCKTAIL', openingFloat: '0.00' });
    expect([201, 409]).toContain(shift.status); // another suite may have left one open
  });

  afterAll(async () => {
    const owner = await ownerClient();
    try {
      await owner.query(
        `UPDATE pos_outlet_days SET status = 'closed', closed_at = now(), finalised_at = now(), totals = '{"test": true}'
          WHERE status = 'open' AND property_id IN (SELECT id FROM properties WHERE code IN ('K1', 'KM'))`,
      );
      await owner.query(`UPDATE properties SET current_business_date = $1 WHERE code = 'K1'`, [originalK1Date]);
    } finally {
      await owner.end();
    }
    await app.close();
    await new Promise((r) => daraja.close(r));
  });

  it('says whether prompts are switched on', async () => {
    const res = await api('k1.waiter').get(`${K1}/mpesa/status`).expect(200);
    expect(res.body).toEqual({ enabled: true, environment: 'sandbox', c2b: false, posPrompts: true });
  });

  it('a manager switches prompts off on the POS; typing the code still works (K1, 17 Dec 2026)', async () => {
    const check = await sodaCheck();
    await api('k1.manager').put(`${K1}/pos/settings`, { posMpesaPrompts: false }).expect(200);
    try {
      expect((await api('k1.waiter').get(`${K1}/mpesa/status`).expect(200)).body).toMatchObject({ enabled: true, posPrompts: false });
      const before = pushes.length;
      const refused = await api('k1.bartender').post(`${K1}/mpesa/checks/${check.id}/prompt`, { phone: '0708 374 149' }).expect(409);
      expect(refused.body.error).toBe('mpesa_prompts_off');
      expect(pushes).toHaveLength(before);
      await api('k1.bartender').post(`${K1}/pos/checks/${check.id}/payments`, { tenders: [{ tender: 'mpesa', amount: check.totals.total, reference: 'TLPROMPT01' }] }).expect(200);
    } finally {
      await api('k1.manager').put(`${K1}/pos/settings`, { posMpesaPrompts: true }).expect(200);
    }
  });

  it('prompts the phone, then records the payment once after the callback is verified, closes the bill and queues SAP', async () => {
    const check = await sodaCheck();
    const key = uniqueKey('stk');
    const sent = await api('k1.bartender').post(`${K1}/mpesa/checks/${check.id}/prompt`, { phone: '0708 374 149' }, key).expect(200);
    expect(sent.body).toMatchObject({ status: 'awaiting', amount: check.totals.total, phone: '2547****4149', checkNumber: check.number });

    const push = pushes.at(-1)!;
    expect(push).toMatchObject({
      BusinessShortCode: '174379', TransactionType: 'CustomerPayBillOnline', PartyA: '254708374149', PartyB: '174379',
      PhoneNumber: '254708374149', Amount: Number(check.totals.total),
      CallBackURL: `https://yeastay-test.example/api/integrations/mpesa/stk-callback/${TOKEN}`,
    });
    expect(String(push.AccountReference).length).toBeLessThanOrEqual(12);
    expect(push.Timestamp).toMatch(/^\d{14}$/);

    // A retry with the same key returns the same prompt; nothing is sent twice.
    const again = await api('k1.bartender').post(`${K1}/mpesa/checks/${check.id}/prompt`, { phone: '0708374149' }, key).expect(200);
    expect(again.body.id).toBe(sent.body.id);
    expect(pushes.filter((p) => p.Amount === push.Amount && p.Timestamp === push.Timestamp)).toHaveLength(1);

    // While the prompt waits, the same money cannot be taken another way.
    const cash = await api('k1.bartender').post(`${K1}/pos/checks/${check.id}/payments`, { tenders: [{ tender: 'cash', amount: check.totals.total }] }).expect(409);
    expect(cash.body.error).toBe('nothing_due');

    const checkoutId = await checkoutOf(sent.body.id);
    queryAnswer.set(checkoutId, { ResultCode: '0', ResultDesc: 'The service request is processed successfully.' });
    const amount = Number(check.totals.total);
    await callback(checkoutId, 0, { amount, receipt: 'TLA1B2C3D4' }).expect(200, { ResultCode: 0, ResultDesc: 'Accepted' });
    // Safaricom sends it again: ignored.
    await callback(checkoutId, 0, { amount, receipt: 'TLA1B2C3D4' }).expect(200);

    const done = await api('k1.bartender').get(`${K1}/mpesa/prompts/${sent.body.id}`).expect(200);
    expect(done.body).toMatchObject({ status: 'paid', receiptNumber: 'TLA1B2C3D4' });
    const after = await api('k1.bartender').get(`${K1}/pos/checks/${check.id}`).expect(200);
    expect(after.body).toMatchObject({ status: 'closed', settlement: 'payment' });
    expect(after.body.payments).toEqual([expect.objectContaining({ tender: 'mpesa', reference: 'TLA1B2C3D4', status: 'confirmed', amount: check.totals.total })]);

    const owner = await ownerClient();
    try {
      const { rows } = await owner.query(`SELECT event_type, payload FROM integration_outbox WHERE external_ref IN ($1, $2) ORDER BY event_type`, [
        check.number, `${check.number}-PAY-MPESA`,
      ]);
      expect(rows.map((r) => r.event_type)).toEqual(['AR_INVOICE', 'INCOMING_PAYMENT']);
      expect(rows[1].payload).toMatchObject({ method: 'MPESA', transferSum: check.totals.total });
    } finally {
      await owner.end();
    }
  });

  it('a cancelled prompt records nothing and frees the bill for another try', async () => {
    const check = await sodaCheck('1');
    const sent = await api('k1.bartender').post(`${K1}/mpesa/checks/${check.id}/prompt`, { phone: '+254 708 374 149' }).expect(200);
    const second = await api('k1.bartender').post(`${K1}/mpesa/checks/${check.id}/prompt`, { phone: '0708374149' }).expect(409);
    expect(second.body.error).toBe('nothing_due');

    const checkoutId = await checkoutOf(sent.body.id);
    queryAnswer.set(checkoutId, { ResultCode: '1032', ResultDesc: 'Request cancelled by user' });
    await callback(checkoutId, 1032).expect(200);
    const failed = await api('k1.bartender').get(`${K1}/mpesa/prompts/${sent.body.id}`).expect(200);
    expect(failed.body.status).toBe('failed');
    expect(failed.body.resultDesc).toContain('cancelled');
    const c = await api('k1.bartender').get(`${K1}/pos/checks/${check.id}`).expect(200);
    expect(c.body).toMatchObject({ status: 'open', payments: [] });

    await api('k1.bartender').post(`${K1}/mpesa/checks/${check.id}/prompt`, { phone: '0708374149' }).expect(200);
  });

  it('a matching success callback is recorded at once, before the slow status query agrees', async () => {
    const check = await sodaCheck('1');
    const sent = await api('k1.bartender').post(`${K1}/mpesa/checks/${check.id}/prompt`, { phone: '0708374149' }).expect(200);
    const checkoutId = await checkoutOf(sent.body.id);
    // The status query still says "being processed" (no answer configured), as the sandbox did on 4 Dec 2026.
    await callback(checkoutId, 0, { amount: Number(check.totals.total), receipt: 'TLB1B2C3D4' }).expect(200);
    expect((await api('k1.bartender').get(`${K1}/mpesa/prompts/${sent.body.id}`).expect(200)).body).toMatchObject({ status: 'paid', receiptNumber: 'TLB1B2C3D4' });
    expect((await api('k1.bartender').get(`${K1}/pos/checks/${check.id}`).expect(200)).body.status).toBe('closed');
  });

  it('a success callback with the wrong amount is not trusted: the status query decides and a person checks it', async () => {
    const check = await sodaCheck('1');
    const sent = await api('k1.bartender').post(`${K1}/mpesa/checks/${check.id}/prompt`, { phone: '0708374149' }).expect(200);
    const checkoutId = await checkoutOf(sent.body.id);
    await callback(checkoutId, 0, { amount: Number(check.totals.total) - 1, receipt: 'TLH1B2C3D4' }).expect(200);
    expect((await api('k1.bartender').get(`${K1}/mpesa/prompts/${sent.body.id}`).expect(200)).body.status).toBe('awaiting');
    expect((await api('k1.bartender').get(`${K1}/pos/checks/${check.id}`).expect(200)).body.payments).toEqual([]);
    queryAnswer.set(checkoutId, { ResultCode: '0', ResultDesc: 'ok' });
    await mpesa.sweep(new Date(Date.now() + 60_000));
    expect((await api('k1.bartender').get(`${K1}/mpesa/prompts/${sent.body.id}`).expect(200)).body.status).toBe('needs_review');
  });

  it('forged callbacks are refused and unknown ones change nothing', async () => {
    await request(http).post('/api/integrations/mpesa/stk-callback/wrong-token-wrong-token-wrong').send({}).expect(404);
    await callback('ws_CO_UNKNOWN', 0, { amount: 1, receipt: 'TLZZZZZZZZ' }).expect(200);
    await request(http).post(`/api/integrations/mpesa/stk-callback/${TOKEN}`).send({ hello: 'world' }).expect(200);
  });

  it('only whole shillings, never more than is due, to a Kenyan mobile number', async () => {
    const check = await sodaCheck('1');
    const due = Number(check.totals.total);
    await api('k1.bartender').post(`${K1}/mpesa/checks/${check.id}/prompt`, { phone: '0708374149', amount: '10.50' }).expect(400);
    const over = await api('k1.bartender').post(`${K1}/mpesa/checks/${check.id}/prompt`, { phone: '0708374149', amount: `${due + 1}.00` }).expect(409);
    expect(over.body.error).toBe('overpayment');
    await api('k1.bartender').post(`${K1}/mpesa/checks/${check.id}/prompt`, { phone: '12345' }).expect(400);
    // A refused prompt (bad number at Safaricom) fails at once and leaves the bill free.
    refuseNextPush = true;
    const refused = await api('k1.bartender').post(`${K1}/mpesa/checks/${check.id}/prompt`, { phone: '0708374149', amount: '10.00' }).expect(200);
    expect(refused.body).toMatchObject({ status: 'failed' });
    expect(refused.body.resultDesc).toContain('Invalid PhoneNumber');
  });

  it('split: part by prompt, the rest in cash; money for a bill that is gone is kept as "unapplied" for a refund', async () => {
    const check = await sodaCheck('1');
    const half = String(Math.floor(Number(check.totals.total) / 2));
    const sent = await api('k1.bartender').post(`${K1}/mpesa/checks/${check.id}/prompt`, { phone: '0708374149', amount: `${half}.00` }).expect(200);
    // Only the part not held by the prompt can be taken another way.
    const rest = (Number(check.totals.total) - Number(half)).toFixed(2);
    await api('k1.bartender').post(`${K1}/pos/checks/${check.id}/payments`, { tenders: [{ tender: 'cash', amount: check.totals.total }] }).expect(409);
    await api('k1.bartender').post(`${K1}/pos/checks/${check.id}/payments`, { tenders: [{ tender: 'cash', amount: rest }] }).expect(200);
    const checkoutId = await checkoutOf(sent.body.id);
    queryAnswer.set(checkoutId, { ResultCode: '0', ResultDesc: 'ok' });
    await callback(checkoutId, 0, { amount: Number(half), receipt: 'TLC1B2C3D4' }).expect(200);
    expect((await api('k1.bartender').get(`${K1}/mpesa/prompts/${sent.body.id}`).expect(200)).body.status).toBe('paid');
    expect((await api('k1.bartender').get(`${K1}/pos/checks/${check.id}`).expect(200)).body.status).toBe('closed');

    // A prompt whose bill was voided before the money came is "unapplied".
    const other = await sodaCheck('1');
    const p2 = await api('k1.bartender').post(`${K1}/mpesa/checks/${other.id}/prompt`, { phone: '0708374149' }).expect(200);
    await api('k1.bartender')
      .post(`${K1}/pos/checks/${other.id}/void`, { reason: 'Guest walked out', approval: { username: 'k1.manager', password: process.env.SEED_PASSWORD } })
      .expect(200);
    const c2 = await checkoutOf(p2.body.id);
    queryAnswer.set(c2, { ResultCode: '0', ResultDesc: 'ok' });
    await callback(c2, 0, { amount: Number(other.totals.total), receipt: 'TLD1B2C3D4' }).expect(200);
    const un = await api('k1.manager').get(`${K1}/mpesa/prompts/${p2.body.id}`).expect(200);
    expect(un.body.status).toBe('unapplied');
    expect(un.body.note).toContain('TLD1B2C3D4');
    expect(un.body.paymentId).toBeNull();
  });

  it('a duplicate receipt or a wrong amount goes to review; staff settle it with the code from the statement', async () => {
    const check = await sodaCheck('1');
    const sent = await api('k1.bartender').post(`${K1}/mpesa/checks/${check.id}/prompt`, { phone: '0708374149' }).expect(200);
    const checkoutId = await checkoutOf(sent.body.id);
    queryAnswer.set(checkoutId, { ResultCode: '0', ResultDesc: 'ok' });
    // Callback amount differs from what was asked for.
    await callback(checkoutId, 0, { amount: 1, receipt: 'TLE1B2C3D4' }).expect(200);
    const review = await api('k1.manager').get(`${K1}/mpesa/prompts?status=needs_review`).expect(200);
    expect(review.body.map((r: { id: string }) => r.id)).toContain(sent.body.id);
    expect((await api('k1.bartender').get(`${K1}/pos/checks/${check.id}`).expect(200)).body.payments).toEqual([]);

    // A waiter may not settle by hand; a manager checks the statement and does.
    await api('k1.waiter').post(`${K1}/mpesa/prompts/${sent.body.id}/resolve`, { outcome: 'paid', receiptNumber: 'TLE1B2C3D4' }).expect(403);
    const wrong = await api('k1.manager').post(`${K1}/mpesa/prompts/${sent.body.id}/resolve`, { outcome: 'paid', receiptNumber: 'TLX1B2C3D4' }).expect(409);
    expect(wrong.body.error).toBe('receipt_mismatch');
    const ok = await api('k1.manager').post(`${K1}/mpesa/prompts/${sent.body.id}/resolve`, { outcome: 'paid', receiptNumber: 'tle1b2c3d4' }).expect(200);
    expect(ok.body.status).toBe('paid');
    expect((await api('k1.bartender').get(`${K1}/pos/checks/${check.id}`).expect(200)).body.status).toBe('closed');
    // Final now.
    await api('k1.manager').post(`${K1}/mpesa/prompts/${sent.body.id}/resolve`, { outcome: 'failed', reason: 'oops' }).expect(409);
  });

  it('no callback at all: paid per Safaricom but no receipt goes to review after the wait; unknown gives up after five minutes', async () => {
    const a = await sodaCheck('1');
    const pa = await api('k1.bartender').post(`${K1}/mpesa/checks/${a.id}/prompt`, { phone: '0708374149' }).expect(200);
    queryAnswer.set(await checkoutOf(pa.body.id), { ResultCode: '0', ResultDesc: 'ok' });
    await mpesa.sweep(new Date(Date.now() + 60_000));
    expect((await api('k1.bartender').get(`${K1}/mpesa/prompts/${pa.body.id}`).expect(200)).body.status).toBe('awaiting');
    await mpesa.sweep(new Date(Date.now() + 200_000));
    const r = (await api('k1.bartender').get(`${K1}/mpesa/prompts/${pa.body.id}`).expect(200)).body;
    expect(r.status).toBe('needs_review');
    expect(r.resultDesc).toContain('SMS');
    // Staff type the code from the guest's SMS.
    await api('k1.manager').post(`${K1}/mpesa/prompts/${pa.body.id}/resolve`, { outcome: 'paid', receiptNumber: 'TLF1B2C3D4' }).expect(200);
    // The same code cannot pay a second bill.
    const b = await sodaCheck('1');
    const pb = await api('k1.bartender').post(`${K1}/mpesa/checks/${b.id}/prompt`, { phone: '0708374149' }).expect(200);
    await mpesa.sweep(new Date(Date.now() + 400_000)); // still "processing" after 5 min → review
    expect((await api('k1.bartender').get(`${K1}/mpesa/prompts/${pb.body.id}`).expect(200)).body.status).toBe('needs_review');
    const dup = await api('k1.manager').post(`${K1}/mpesa/prompts/${pb.body.id}/resolve`, { outcome: 'paid', receiptNumber: 'TLF1B2C3D4' }).expect(409);
    expect(dup.body.error).toBe('duplicate_payment');
    const notPaid = await api('k1.manager').post(`${K1}/mpesa/prompts/${pb.body.id}/resolve`, { outcome: 'failed', reason: 'Not on the statement' }).expect(200);
    expect(notPaid.body.status).toBe('failed');
  });

  it('prompts are property-scoped', async () => {
    const check = await sodaCheck('1');
    await api('km.manager').post(`/api/properties/K1/mpesa/checks/${check.id}/prompt`, { phone: '0708374149' }).expect(403);
    await api('km.manager').post(`/api/properties/KM/mpesa/checks/${check.id}/prompt`, { phone: '0708374149' }).expect(404);
  });

  it('a guest pays a deposit or folio balance by prompt from reception; it gets a receipt like a typed M-PESA payment', async () => {
    const today = (await api('owner').get('/api/properties/SW').expect(200)).body.currentBusinessDate;
    const res = await api('sw.reception')
      .post('/api/properties/SW/reservations', {
        source: 'phone',
        guest: { firstName: 'Stk', lastName: 'Guest', phone: '+254708374149', nationality: 'KE', kraPin: 'A123456789Z' },
        arrival: today,
        departure: addDays(today, 1),
        rooms: [{ roomTypeCode: 'STD', ratePlanCode: 'RACK', adults: 1 }],
      })
      .expect(201);
    const folioId = res.body.stays[0].folioId as string;
    const sent = await api('sw.reception').post(`/api/properties/SW/mpesa/folios/${folioId}/prompt`, { phone: '0708374149', amount: '5000.00' }).expect(200);
    expect(sent.body).toMatchObject({ status: 'awaiting', amount: '5000.00' });
    const checkoutId = await checkoutOf(sent.body.id);
    queryAnswer.set(checkoutId, { ResultCode: '0', ResultDesc: 'ok' });
    await callback(checkoutId, 0, { amount: 5000, receipt: 'TLG1B2C3D4' }).expect(200);
    const after = (await api('sw.reception').get(`/api/properties/SW/mpesa/folio-prompts/${sent.body.id}`).expect(200)).body;
    expect(after.status).toBe('paid');
    const folio = await api('sw.reception').get(`/api/properties/SW/folios/${folioId}`).expect(200);
    expect(folio.body.payments).toEqual(
      expect.arrayContaining([expect.objectContaining({ tender: 'mpesa', reference: 'TLG1B2C3D4', status: 'confirmed', isDeposit: true, receiptNumber: expect.any(String) })]),
    );
  });

  describe('tills per property and outlet (K1 has three tills, 4 Dec 2026)', () => {
    let prod: INestApplication;
    let prodHttp: ReturnType<INestApplication['getHttpServer']>;
    const asProd = (user: string) => ({
      post: (path: string, body: object = {}, key = uniqueKey()) =>
        request(prodHttp).post(path).set('Authorization', `Bearer ${tokens[user]}`).set('Idempotency-Key', key).send(body),
    });
    let tillA: string;
    let tillB: string;

    beforeAll(async () => {
      tokens['sw.manager'] = await login(app, 'sw.manager');
      prod = await startApp({
        MPESA_ENV: 'production',
        MPESA_BASE_URL: `http://127.0.0.1:${(daraja.address() as AddressInfo).port}`,
        MPESA_CONSUMER_KEY: '',
        MPESA_CONSUMER_SECRET: '',
        MPESA_STORES: JSON.stringify({ '600200': { consumerKey: 'store-b-key', consumerSecret: 'store-b-secret', passkey: 'store-b-passkey' } }),
        MPESA_CALLBACK_BASE_URL: 'https://yeastay-live.example',
        MPESA_CALLBACK_TOKEN: TOKEN,
        MPESA_SWEEP_ENABLED: 'false',
      });
      prodHttp = prod.getHttpServer();
    });
    afterAll(async () => {
      await prod.close();
    });

    it('only the group (owner, admin, group accounts) sets up tills; managers can see them', async () => {
      await api('k1.manager').post(`${K1}/mpesa/tills`, { name: 'Bars', kind: 'till', shortcode: '600100', tillNumber: '5000001' }).expect(403);
      const a = await api('owner').post(`${K1}/mpesa/tills`, { name: 'Bars', kind: 'till', shortcode: '600100', tillNumber: '5000001', isDefault: true }).expect(200);
      tillA = a.body.tills.find((t: { name: string }) => t.name === 'Bars').id;
      const b = await api('owner').post(`${K1}/mpesa/tills`, { name: 'Cocktail', kind: 'till', shortcode: '600200', tillNumber: '5000002' }).expect(200);
      tillB = b.body.tills.find((t: { name: string }) => t.name === 'Cocktail').id;
      await api('owner').post(`${K1}/mpesa/tills`, { name: 'Bad', kind: 'till', shortcode: '600300' }).expect(400); // a till needs its number
      await api('owner').post(`${K1}/mpesa/tills`, { name: 'Bars', kind: 'paybill', shortcode: '600300' }).expect(409);
      await api('owner').put(`${K1}/mpesa/outlets/K1-COCKTAIL/till`, { tillId: tillB }).expect(200);
      await api('k1.manager').put(`${K1}/mpesa/outlets/K1-COCKTAIL/till`, { tillId: tillA }).expect(403);
      const list = await api('k1.manager').get(`${K1}/mpesa/tills`).expect(200);
      expect(list.body.tills.map((t: { name: string; isDefault: boolean }) => [t.name, t.isDefault])).toEqual([['Bars', true], ['Cocktail', false]]);
      expect(list.body.outlets.find((o: { code: string }) => o.code === 'K1-COCKTAIL').tillId).toBe(tillB);
      // Another property's till cannot be linked here.
      await api('owner').put('/api/properties/SW/mpesa/outlets/SW-MAINBAR/till', { tillId: tillB }).expect(404);
    });

    it('live: a bill is prompted to its outlet\'s till (Buy Goods, store number, own keys and passkey)', async () => {
      const check = await sodaCheck('1');
      const sent = await asProd('k1.bartender').post(`${K1}/mpesa/checks/${check.id}/prompt`, { phone: '0708374149' }).expect(200);
      expect(sent.body).toMatchObject({ status: 'awaiting', tillName: 'Cocktail', shortcode: '600200', partyB: '5000002', environment: 'production' });
      const push = pushes.at(-1)!;
      expect(push).toMatchObject({ BusinessShortCode: '600200', PartyB: '5000002', TransactionType: 'CustomerBuyGoodsOnline' });
      expect(Buffer.from(String(push.Password), 'base64').toString()).toBe(`600200store-b-passkey${push.Timestamp}`);
      expect(push.CallBackURL).toBe(`https://yeastay-live.example/api/integrations/mpesa/stk-callback/${TOKEN}`);
      // The callback is matched and recorded as before.
      await request(prodHttp).post(`/api/integrations/mpesa/stk-callback/${TOKEN}`).send({
        Body: { stkCallback: { MerchantRequestID: 'm', CheckoutRequestID: await checkoutOf(sent.body.id), ResultCode: 0, ResultDesc: 'ok',
          CallbackMetadata: { Item: [{ Name: 'Amount', Value: Number(check.totals.total) }, { Name: 'MpesaReceiptNumber', Value: 'TLJ1B2C3D4' }] } } },
      }).expect(200);
      expect((await api('k1.bartender').get(`${K1}/pos/checks/${check.id}`).expect(200)).body.status).toBe('closed');
    });

    it('live: other outlets use the default till; a store with no keys on the server is refused before anything is sent', async () => {
      await api('owner').put(`${K1}/mpesa/outlets/K1-COCKTAIL/till`, { tillId: null }).expect(200); // back to the default (store 600100)
      const check = await sodaCheck('1');
      const before = pushes.length;
      const res = await asProd('k1.bartender').post(`${K1}/mpesa/checks/${check.id}/prompt`, { phone: '0708374149' }).expect(409);
      expect(res.body.error).toBe('mpesa_no_keys');
      expect(res.body.message).toContain('600100');
      expect(pushes.length).toBe(before);
      await api('owner').put(`${K1}/mpesa/outlets/K1-COCKTAIL/till`, { tillId: tillB }).expect(200);
    });

    it('live: a property with no till and no server shortcode cannot prompt', async () => {
      const today = (await api('owner').get('/api/properties/SW').expect(200)).body.currentBusinessDate;
      const res = await api('sw.reception')
        .post('/api/properties/SW/reservations', {
          source: 'phone',
          guest: { firstName: 'Till', lastName: 'Guest', phone: '+254708374149', nationality: 'KE', kraPin: 'A123456780Z' },
          arrival: today, departure: addDays(today, 1), rooms: [{ roomTypeCode: 'STD', ratePlanCode: 'RACK', adults: 1 }],
        })
        .expect(201);
      const r = await asProd('sw.reception').post(`/api/properties/SW/mpesa/folios/${res.body.stays[0].folioId}/prompt`, { phone: '0708374149', amount: '100.00' }).expect(409);
      expect(r.body.error).toBe('mpesa_no_till');
    });

    it('sandbox: prompts still go to the sandbox paybill, but remember the till they would use', async () => {
      const check = await sodaCheck('1');
      const sent = await api('k1.bartender').post(`${K1}/mpesa/checks/${check.id}/prompt`, { phone: '0708374149' }).expect(200);
      expect(sent.body).toMatchObject({ tillName: 'Cocktail', shortcode: '174379', partyB: '174379', environment: 'sandbox' });
    });
  });

  describe('payments made straight to a till (C2B): staff check the code the guest shows them', () => {
    const confirm = (x: { code: string; amount: string; to: string; name?: string }, token = TOKEN) =>
      request(http).post(`/api/integrations/c2b/${token}/confirmation`).send({
        TransactionType: 'Buy Goods', TransID: x.code, TransTime: '20261204153012', TransAmount: x.amount, BusinessShortCode: x.to,
        BillRefNumber: '', InvoiceNumber: '', OrgAccountBalance: '', ThirdPartyTransID: '', MSISDN: '254708374149', FirstName: x.name ?? 'JOHN',
      });
    let cocktail: string;
    const c2bRows = async (code: string) => {
      const o = await ownerClient();
      try {
        return (await o.query(
          `SELECT c.amount::text AS amount, p.code AS property, t.name AS till FROM mpesa_c2b_payments c
             LEFT JOIN properties p ON p.id = c.property_id LEFT JOIN mpesa_tills t ON t.id = c.till_id WHERE c.trans_id = $1`, [code])).rows;
      } finally {
        await o.end();
      }
    };

    it('the group registers a till with Safaricom; then staff can check codes', async () => {
      const list = await api('owner').get(`${K1}/mpesa/tills`).expect(200);
      cocktail = list.body.tills.find((t: { name: string }) => t.name === 'Cocktail').id;
      await api('k1.manager').post(`${K1}/mpesa/tills/${cocktail}/register`).expect(403);
      const r = await api('owner').post(`${K1}/mpesa/tills/${cocktail}/register`).expect(200);
      expect(r.body.tills.find((t: { id: string }) => t.id === cocktail).c2bRegisteredAt).toBeTruthy();
      const call = c2bCalls.at(-1)!;
      expect(call.url).toBe('/mpesa/c2b/v2/registerurl');
      expect(call.body).toEqual({
        ShortCode: '600200', ResponseType: 'Completed',
        ConfirmationURL: `https://yeastay-test.example/api/integrations/c2b/${TOKEN}/confirmation`,
        ValidationURL: `https://yeastay-test.example/api/integrations/c2b/${TOKEN}/validation`,
      });
      expect(String(call.body.ConfirmationURL).toLowerCase()).not.toContain('mpesa'); // Safaricom refuses such URLs
      expect((await api('k1.waiter').get(`${K1}/mpesa/status`).expect(200)).body.c2b).toBe(true);
      expect((await api('sw.reception').get('/api/properties/SW/mpesa/status').expect(200)).body.c2b).toBe(false);
    });

    it('Safaricom\'s confirmation is kept once, under the till that received it; forged ones are refused', async () => {
      await request(http).post(`/api/integrations/c2b/${TOKEN}/validation`).send({}).expect(200, { ResultCode: '0', ResultDesc: 'Accepted' });
      await confirm({ code: 'TLK1B2C3D4', amount: '1.00', to: '5000002' }, 'wrong-token-wrong-token-wrong').expect(404);
      await confirm({ code: 'TLK1B2C3D4', amount: '1.00', to: '5000002' }).expect(200, { ResultCode: 0, ResultDesc: 'Accepted' });
      await confirm({ code: 'TLK1B2C3D4', amount: '1.00', to: '5000002' }).expect(200);
      await request(http).post(`/api/integrations/c2b/${TOKEN}/confirmation`).send({ hello: 'world' }).expect(200);
      expect(await c2bRows('TLK1B2C3D4')).toEqual([{ amount: '1.00', property: 'K1', till: 'Cocktail' }]);
    });

    it('a waiter checks the code: amount and name when it came in, "not received" when it has not', async () => {
      const no = await api('k1.waiter').get(`${K1}/mpesa/received/TLNOTHERE1`).expect(200);
      expect(no.body.status).toBe('not_received');
      await api('k1.waiter').get(`${K1}/mpesa/received/bad`).expect(400);
      const yes = await api('k1.waiter').get(`${K1}/mpesa/received/tlk1b2c3d4`).expect(200);
      // Waiters see only the last 4 characters of a till payment's code (Manish, 23 Dec 2026).
      expect(yes.body).toMatchObject({ code: '••••C3D4', status: 'available', amount: '1.00', firstName: 'JOHN', tillName: 'Cocktail' });
      const recent = await api('k1.waiter').get(`${K1}/mpesa/received?outletCode=K1-COCKTAIL`).expect(200);
      expect(recent.body[0]).toMatchObject({ code: '••••C3D4', amount: '1.00', thisOutlet: true, phone: '2547****4149' });
      expect(JSON.stringify(recent.body)).not.toContain('TLK1B2C3D4');
      // Cashiers and managers, who confirm payments, see the whole code.
      expect((await api('k1.manager').get(`${K1}/mpesa/received?outletCode=K1-COCKTAIL`).expect(200)).body[0].code).toBe('TLK1B2C3D4');
      expect((await api('k1.manager').get(`${K1}/mpesa/received/TLK1B2C3D4`).expect(200)).body.code).toBe('TLK1B2C3D4');
      // Another property's staff cannot see it.
      expect((await api('sw.reception').get('/api/properties/SW/mpesa/folio-received/TLK1B2C3D4').expect(200)).body.status).toBe('not_received');
    });

    it('applies it to the bill once: a confirmed M-PESA payment with that code, sent to SAP like any other', async () => {
      const check = await sodaCheck('1');
      const code = 'TLM1B2C3D4';
      await confirm({ code, amount: check.totals.total, to: '5000002', name: 'MARY' }).expect(200);
      await api('km.manager').post(`/api/properties/KM/mpesa/checks/${check.id}/claim`, { code }).expect(409); // the code is not KM's to see
      const ok = await api('k1.bartender').post(`${K1}/mpesa/checks/${check.id}/claim`, { code: code.toLowerCase() }).expect(200);
      expect(ok.body).toEqual({ code: '••••C3D4', status: 'applied' });
      const after = (await api('k1.bartender').get(`${K1}/pos/checks/${check.id}`).expect(200)).body;
      expect(after.status).toBe('closed');
      expect(after.payments).toEqual([expect.objectContaining({ tender: 'mpesa', reference: '••••C3D4', status: 'confirmed', amount: check.totals.total })]);
      const asManager = (await api('k1.manager').get(`${K1}/pos/checks/${check.id}`).expect(200)).body;
      expect(asManager.payments[0].reference).toBe(code);
      const sales = (await api('k1.bartender').get(`${K1}/pos/outlets/K1-COCKTAIL/my-sales`).expect(200)).body;
      expect(sales.bills.find((b: { number: string }) => b.number === check.number).mpesaCodes).toBe('••••C3D4');

      // The same code cannot pay a second bill, and says where it went.
      const other = await sodaCheck('1');
      const again = await api('k1.bartender').post(`${K1}/mpesa/checks/${other.id}/claim`, { code }).expect(409);
      expect(again.body.error).toBe('code_used');
      const look = (await api('k1.waiter').get(`${K1}/mpesa/received/${code}`).expect(200)).body;
      expect(look).toMatchObject({ status: 'used', usedOn: check.number });
      expect(look.message).not.toContain(code);
      const recent = await api('k1.manager').get(`${K1}/mpesa/received`).expect(200);
      expect(recent.body.map((r: { code: string }) => r.code)).not.toContain(code);

      const owner = await ownerClient();
      try {
        const { rows } = await owner.query(`SELECT payload FROM integration_outbox WHERE external_ref = $1`, [`${check.number}-PAY-MPESA`]);
        expect(rows[0].payload).toMatchObject({ method: 'MPESA', transferSum: check.totals.total });
      } finally {
        await owner.end();
      }
    });

    it('more than is due needs a manager; a code that has not come in cannot be applied', async () => {
      const check = await sodaCheck('1');
      await confirm({ code: 'TLN1B2C3D4', amount: '100000.00', to: '5000002' }).expect(200);
      const over = await api('k1.bartender').post(`${K1}/mpesa/checks/${check.id}/claim`, { code: 'TLN1B2C3D4' }).expect(409);
      expect(over.body.error).toBe('overpayment');
      const none = await api('k1.bartender').post(`${K1}/mpesa/checks/${check.id}/claim`, { code: 'TLNOTHERE2' }).expect(409);
      expect(none.body.error).toBe('not_received');
      expect((await api('k1.bartender').get(`${K1}/pos/checks/${check.id}`).expect(200)).body.payments).toEqual([]);
      // Part of a bill: a smaller payment leaves the rest due.
      await confirm({ code: 'TLP1B2C3D4', amount: '1.00', to: '5000002' }).expect(200);
      await api('k1.bartender').post(`${K1}/mpesa/checks/${check.id}/claim`, { code: 'TLP1B2C3D4' }).expect(200);
      expect((await api('k1.bartender').get(`${K1}/pos/checks/${check.id}`).expect(200)).body.status).toBe('open');
    });

    it('a code already recorded by a prompt shows as used when its confirmation also arrives', async () => {
      await confirm({ code: 'TLA1B2C3D4', amount: '1.00', to: '600200' }).expect(200);
      expect((await api('k1.waiter').get(`${K1}/mpesa/received/TLA1B2C3D4`).expect(200)).body.status).toBe('used');
      expect((await api('k1.manager').get(`${K1}/mpesa/received`).expect(200)).body.map((r: { code: string }) => r.code)).not.toContain('TLA1B2C3D4');
    });

    it('a payment to a number with no till here can be applied by reception to a folio, which then owns it', async () => {
      await confirm({ code: 'TLQ1B2C3D4', amount: '2500.00', to: '777777' }).expect(200);
      expect(await c2bRows('TLQ1B2C3D4')).toEqual([{ amount: '2500.00', property: null, till: null }]);
      const today = (await api('owner').get('/api/properties/SW').expect(200)).body.currentBusinessDate;
      const res = await api('sw.reception')
        .post('/api/properties/SW/reservations', {
          source: 'phone',
          guest: { firstName: 'Till', lastName: 'Payer', phone: '+254708374149', nationality: 'KE', kraPin: 'A123456781Z' },
          arrival: today, departure: addDays(today, 1), rooms: [{ roomTypeCode: 'STD', ratePlanCode: 'RACK', adults: 1 }],
        })
        .expect(201);
      const folioId = res.body.stays[0].folioId as string;
      await api('sw.reception').post(`/api/properties/SW/mpesa/folios/${folioId}/claim`, { code: 'TLQ1B2C3D4' }).expect(200);
      expect(await c2bRows('TLQ1B2C3D4')).toEqual([{ amount: '2500.00', property: 'SW', till: null }]);
      const folio = await api('sw.reception').get(`/api/properties/SW/folios/${folioId}`).expect(200);
      expect(folio.body.payments).toEqual(expect.arrayContaining([expect.objectContaining({ tender: 'mpesa', reference: 'TLQ1B2C3D4', status: 'confirmed', amount: '2500.00' })]));
      expect((await api('k1.waiter').get(`${K1}/mpesa/received/TLQ1B2C3D4`).expect(200)).body.status).toBe('not_received');
      await api('sw.reception').post(`/api/properties/SW/mpesa/folios/${folioId}/claim`, { code: 'TLQ1B2C3D4' }).expect(409);
    });

    it('sandbox: the group can make Safaricom send a pretend direct payment to a till', async () => {
      const r = await api('owner').post(`${K1}/mpesa/tills/${cocktail}/simulate`, { amount: '10.00', phone: '0708374149' }).expect(200);
      expect(r.body.sent).toBe(true);
      expect(c2bCalls.at(-1)).toMatchObject({
        url: '/mpesa/c2b/v1/simulate',
        body: { ShortCode: '600200', CommandID: 'CustomerBuyGoodsOnline', Amount: 10, Msisdn: '254708374149', BillRefNumber: 'YEASTAY' },
      });
      await api('k1.manager').post(`${K1}/mpesa/tills/${cocktail}/simulate`, { amount: '10.00', phone: '0708374149' }).expect(403);
    });
  });
});
