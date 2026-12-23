import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { login, ownerClient, startApp, uniqueKey } from './helpers';

describe('SAP integration outbox and worker pull API (INT-07, SAP-11, OPS-02)', () => {
  let app: INestApplication;
  let http: ReturnType<INestApplication['getHttpServer']>;
  let admin: string;
  let kmReception: string;
  const worker = { Authorization: `Bearer ${process.env.WORKER_TOKEN}` };

  beforeAll(async () => {
    app = await startApp();
    http = app.getHttpServer();
    admin = await login(app, 'admin');
    kmReception = await login(app, 'km.reception');
    // Start from a clean queue: post anything left from other suites.
    const owner = await ownerClient();
    await owner.query(`UPDATE integration_outbox SET status = 'posted', sap_doc_entry = 1 WHERE status <> 'posted'`);
    await owner.end();
  });

  afterAll(async () => {
    await app.close();
  });

  async function sampleInvoice(property = 'K1', key = uniqueKey()) {
    const res = await request(http)
      .post(`/api/properties/${property}/integration/sap/sample-invoice`)
      .set('Authorization', `Bearer ${admin}`)
      .set('Idempotency-Key', key)
      .send({})
      .expect(201);
    return res.body as { id: string; externalRef: string; status: string };
  }

  async function claim(workerId: string, limit = 10) {
    const res = await request(http).post('/api/integration/worker/claim').set(worker).send({ workerId, limit }).expect(200);
    return res.body.jobs as Array<{ id: string; externalRef: string; property: { code: string; sapDimension1: string } }>;
  }

  it('queues a numbered invoice exactly once per idempotency key', async () => {
    const key = uniqueKey();
    const a = await sampleInvoice('K1', key);
    const b = await sampleInvoice('K1', key);
    expect(a.externalRef).toMatch(/^K1-INV-\d{6}$/);
    expect(b).toEqual(a);
    expect(a.status).toBe('pending');
  });

  it('builds K1 outlet menus from SAP items, keeps staff marks, retires removed items and refuses a short list', async () => {
    const send = (items: unknown[], status = 200) =>
      request(http).post('/api/integration/worker/menu').set(worker).send({ property: 'K1', items }).expect(status);
    const cfg = await request(http).post('/api/integration/worker/menu-config').set(worker).send({}).expect(200);
    expect(cfg.body.menus).toHaveLength(1);
    expect(cfg.body.menus[0]).toMatchObject({ property: 'K1', priceList: 1 });

    const beer = { code: 'K1-BR9001', name: 'SAP TEST BEER', group: 'BEERS', netPrice: '317.8000' };
    const wine = { code: 'K1-BR9002', name: 'SAP TEST WINE', group: 'WINES', netPrice: '291.5800' };
    const dish = { code: 'K1-RS9001', name: 'SAP TEST DISH', group: 'MEAT', netPrice: '677.9600' };
    const first = await send([beer, wine, dish, { ...beer, code: 'SW-BR9001' }, { ...beer, code: 'K1-BR9003', netPrice: '0.42' }, { ...beer, code: 'K1-KT9001', group: 'KITCHEN INGREDIENTS' }]);
    expect(first.body).toMatchObject({ items: 3, retired: 0, skipped: 3 });
    expect((await send([beer, wine, dish])).body).toMatchObject({ written: 0, priced: 0, retired: 0 });

    const owner = await ownerClient();
    try {
      const at = async (outlet: string) =>
        (await owner.query(
          `SELECT mi.code, mp.price::text AS price, mp.is_available, mi.is_active FROM outlet_menu_prices mp JOIN menu_items mi ON mi.id = mp.item_id
            JOIN outlets o ON o.id = mp.outlet_id WHERE o.code = $1 AND mi.sap_managed ORDER BY 1`, [outlet])).rows;
      expect(await at('K1-COCKTAIL')).toMatchObject([{ code: 'K1-BR9001', price: '375.00' }, { code: 'K1-BR9002', price: '340.00' }]);
      expect(await at('K1-KITCHEN')).toMatchObject([{ code: 'K1-RS9001', price: '800.00' }]);
      expect(await at('SW-MAINBAR')).toEqual([]);

      const manager = await login(app, 'k1.manager'); // before building the next request: both use the same test server
      const menu = await request(http).get('/api/properties/K1/pos/outlets/K1-SPICE/menu').set('Authorization', `Bearer ${manager}`).expect(200);
      expect(menu.body.items.map((i: { code: string }) => i.code).sort()).toEqual(['K1-BR9001', 'K1-BR9002']);
      expect(menu.body.categories.map((c: { code: string }) => c.code)).toEqual(['SAP-BEERS', 'SAP-WINES']);
      // Drinks get Cold/Warm and meat Dry/Choma/Wet, both optional (K1, 3 and 17 Dec 2026).
      expect(menu.body.items.find((i: { code: string }) => i.code === 'K1-BR9001').modifierGroups).toEqual(['SERVE']);
      expect(menu.body.modifierGroups).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ code: 'SERVE', minSelect: 0, maxSelect: 1, options: [expect.objectContaining({ name: 'Cold' }), expect.objectContaining({ name: 'Warm' })] }),
        ]),
      );
      const { rows: prep } = await owner.query(
        `SELECT g.code FROM menu_item_modifier_groups ig JOIN modifier_groups g ON g.id = ig.group_id JOIN menu_items mi ON mi.id = ig.item_id WHERE mi.code = 'K1-RS9001'`,
      );
      expect(prep).toEqual([{ code: 'PREP' }]);
      const { rows: prepGroups } = await owner.query(`SELECT group_name FROM sap_menu_groups WHERE modifier_group_code = 'PREP'`);
      expect(prepGroups).toEqual([{ group_name: 'MEAT' }]);

      await owner.query(`UPDATE outlet_menu_prices SET is_available = false WHERE item_id = (SELECT id FROM menu_items WHERE code = 'K1-BR9001')`);
      expect((await send([{ ...beer, netPrice: '338.9800' }, wine])).body).toMatchObject({ retired: 1 });
      expect((await at('K1-COCKTAIL'))[0]).toMatchObject({ code: 'K1-BR9001', price: '400.00', is_available: false });
      expect((await at('K1-KITCHEN'))[0]).toMatchObject({ is_active: false });

      await send([], 409);
      await request(http).post('/api/integration/worker/menu').set(worker).send({ property: 'SW', items: [beer] }).expect(404);
      await request(http).post('/api/integration/worker/menu').send({ property: 'K1', items: [beer] }).expect(401);
    } finally {
      // Other suites sell the demo menu at these outlets.
      await owner.query('UPDATE menu_items SET is_active = false WHERE sap_managed');
      await owner.end();
    }
  });

  it('puts SAP customers in the POS search, retires removed ones and never edits or merges them locally', async () => {
    const cashier = await login(app, 'k1.cashier');
    const send = (startedAt: string, customers: unknown[], last = true, status = 200) =>
      request(http).post('/api/integration/worker/customers').set(worker).send({ startedAt, customers, last }).expect(status);
    const find = async (text: string) =>
      (await request(http).get(`/api/properties/K1/pos/customers?q=${encodeURIComponent(text)}`).set('Authorization', `Bearer ${cashier}`).expect(200))
        .body as Array<{ id: string; name: string; kraPin: string | null; phone: string | null }>;
    const pin = 'P051234567Z';
    const a = { code: 'C9001', name: 'Zebra Traders Ltd', kraPin: ' p051234567z ', phone: '0712 345 678' };
    const b = { code: 'C9002', name: 'Zebra Branch Two', kraPin: pin, phone: 'ask reception' }; // same PIN, unusable phone
    const c = { code: 'C9003', name: 'Zebra No Pin', kraPin: 'N/A' };
    expect((await send('2026-12-02T10:00:00.000Z', [a, b], false)).body).toMatchObject({ customers: 2, withPin: 2, withPhone: 1, retired: 0 });
    expect((await send('2026-12-02T10:00:00.000Z', [c, { code: 'C9004', name: ' ' }])).body).toMatchObject({ customers: 1, skipped: 1, retired: 0 });

    const found = await find('zebra');
    expect(found).toHaveLength(3);
    expect(found.find((x) => x.name === a.name)).toMatchObject({ kraPin: pin, phone: '+254712345678' });
    expect(found.find((x) => x.name === b.name)).toMatchObject({ kraPin: pin, phone: null });
    expect(await find(pin)).toHaveLength(2);

    expect((await send('2026-12-02T11:00:00.000Z', [{ ...a, name: 'Zebra Traders (K) Ltd' }, b])).body).toMatchObject({ retired: 1 });
    expect((await find('zebra')).map((x) => x.name).sort()).toEqual(['Zebra Branch Two', 'Zebra Traders (K) Ltd']);
    await send('2026-12-02T12:00:00.000Z', [], true, 409);
    expect(await find('zebra')).toHaveLength(2);
    await request(http).post('/api/integration/worker/customers').send({ startedAt: '2026-12-02T12:00:00.000Z', customers: [], last: true }).expect(401);
  });

  it('hands out an invoice before the receipt queued in the same transaction', async () => {
    const owner = await ownerClient();
    try {
      await owner.query(
        `INSERT INTO integration_outbox (property_id, target, event_type, external_ref, payload, created_at)
         SELECT p.id, 'SAP', v.t, v.r, '{}'::jsonb, now() FROM properties p,
           (VALUES ('INCOMING_PAYMENT', 'ORDER-TEST-1-PAY-MPESA'), ('AR_INVOICE', 'ORDER-TEST-1'), ('INCOMING_PAYMENT', 'ORDER-TEST-2-PAY-CASH'), ('AR_INVOICE', 'ORDER-TEST-2')) AS v(t, r)
          WHERE p.code = 'K1'`,
      );
      const mine = (await claim('hq-order', 50)).map((j) => j.externalRef).filter((r) => r.startsWith('ORDER-TEST'));
      expect(mine).toEqual(['ORDER-TEST-1', 'ORDER-TEST-2', 'ORDER-TEST-1-PAY-MPESA', 'ORDER-TEST-2-PAY-CASH']);
    } finally {
      await owner.query(`UPDATE integration_outbox SET status = 'posted', sap_doc_entry = 1, claimed_by = NULL, claim_expires_at = NULL WHERE external_ref LIKE 'ORDER-TEST%'`);
      // Hand back anything else this claim took, for the tests that follow.
      await owner.query(`UPDATE integration_outbox SET status = 'pending', attempts = 0, claimed_by = NULL, claim_expires_at = NULL WHERE claimed_by = 'hq-order'`);
      await owner.end();
    }
  });

  it('rejects the worker API without the worker token', async () => {
    await request(http).post('/api/integration/worker/claim').send({ workerId: 'hq-1' }).expect(401);
    await request(http)
      .post('/api/integration/worker/claim')
      .set('Authorization', `Bearer ${admin}`)
      .send({ workerId: 'hq-1' })
      .expect(401);
  });

  it('hands each job to one worker with property mapping context', async () => {
    const queued = await sampleInvoice('SW');
    const jobs = await claim('hq-1');
    const job = jobs.find((j) => j.id === queued.id);
    expect(job).toBeDefined();
    expect(job!.property).toMatchObject({ code: 'SW', sapDimension1: 'SW' });
    const second = await claim('hq-2');
    expect(second.find((j) => j.id === queued.id)).toBeUndefined();

    await request(http)
      .post(`/api/integration/worker/jobs/${queued.id}/result`)
      .set(worker)
      .send({ workerId: 'hq-1', outcome: 'posted', docEntry: 501, docNum: 10501 })
      .expect(200);
    // A duplicate result report is refused; the row is final.
    await request(http)
      .post(`/api/integration/worker/jobs/${queued.id}/result`)
      .set(worker)
      .send({ workerId: 'hq-1', outcome: 'posted', docEntry: 502 })
      .expect(409);
  });

  it('backs off retryable failures and dead-letters rejected documents for authorised replay (SAP-AT05, SAP-AT06)', async () => {
    const queued = await sampleInvoice('K1');
    await claim('hq-1');
    const failed = await request(http)
      .post(`/api/integration/worker/jobs/${queued.id}/result`)
      .set(worker)
      .send({ workerId: 'hq-1', outcome: 'failed', error: 'ECONNREFUSED', retryable: true })
      .expect(200);
    expect(failed.body.status).toBe('failed');
    expect(new Date(failed.body.nextAttemptAt).getTime()).toBeGreaterThan(Date.now());
    expect((await claim('hq-1')).find((j) => j.id === queued.id)).toBeUndefined();

    const owner = await ownerClient();
    await owner.query(`UPDATE integration_outbox SET next_attempt_at = now() WHERE id = $1`, [queued.id]);
    await owner.end();
    expect((await claim('hq-1')).find((j) => j.id === queued.id)).toBeDefined();
    const dead = await request(http)
      .post(`/api/integration/worker/jobs/${queued.id}/result`)
      .set(worker)
      .send({ workerId: 'hq-1', outcome: 'failed', error: 'Invalid tax code', retryable: false })
      .expect(200);
    expect(dead.body.status).toBe('dead');

    const list = await request(http)
      .get('/api/properties/K1/integration/sap/outbox?status=dead')
      .set('Authorization', `Bearer ${admin}`)
      .expect(200);
    expect(list.body.map((r: { id: string }) => r.id)).toContain(queued.id);

    const replayed = await request(http)
      .post(`/api/properties/K1/integration/sap/outbox/${queued.id}/replay`)
      .set('Authorization', `Bearer ${admin}`)
      .send({ reason: 'Tax code corrected in SAP' })
      .expect(200);
    expect(replayed.body.status).toBe('pending');
  });

  it('re-issues an expired claim to another worker and refuses the stale worker (SAP-AT04 safety)', async () => {
    const queued = await sampleInvoice('KM');
    await claim('hq-1');
    const owner = await ownerClient();
    await owner.query(`UPDATE integration_outbox SET claim_expires_at = now() - interval '1 second' WHERE id = $1`, [queued.id]);
    await owner.end();
    expect((await claim('hq-2')).find((j) => j.id === queued.id)).toBeDefined();
    await request(http)
      .post(`/api/integration/worker/jobs/${queued.id}/result`)
      .set(worker)
      .send({ workerId: 'hq-1', outcome: 'posted', docEntry: 9 })
      .expect(409);
  });

  it('hides another property’s integration queue (AT-18)', async () => {
    await request(http)
      .get('/api/properties/K1/integration/sap/outbox')
      .set('Authorization', `Bearer ${kmReception}`)
      .expect(403);
  });
});
