import { INestApplication } from '@nestjs/common';
import { randomUUID } from 'crypto';
import request from 'supertest';
import { addDays } from '@hotel/shared';
import { login, ownerClient, startApp, uniqueKey } from './helpers';

/**
 * Point of sale end to end against PostgreSQL. Acceptance tests from brief §10:
 * AT-02 (room charge), AT-03 (duplicate payment), AT-04 (outlet price and
 * isolation), AT-07 (partial payment then room charge), AT-09 (charge racing
 * checkout), AT-10 (void after preparation), AT-13 (cash out), AT-14 (waiter
 * refund), AT-18 (property isolation); BIL-02, BIL-11; POS-01 … POS-19; POS day close.
 */
describe('Point of sale (POS, BIL-02/11/12, AT-02/03/07/09/10/13/14/18)', () => {
  let app: INestApplication;
  let http: ReturnType<INestApplication['getHttpServer']>;
  const tokens: Record<string, string> = {};
  const USERS = [
    'owner', 'k1.manager', 'k1.waiter', 'k1.cashier', 'k1.bartender', 'k1.kitchen', 'k1.reception',
    'sw.manager', 'sw.waiter', 'sw.reception', 'km.waiter', 'km.manager', 'km.bartender',
  ];
  const K1 = '/api/properties/K1';
  const POS = `${K1}/pos`;
  const MANAGER = { username: 'k1.manager', password: process.env.SEED_PASSWORD! };

  const api = (user: string) => ({
    get: (path: string) => request(http).get(path).set('Authorization', `Bearer ${tokens[user]}`),
    post: (path: string, body: object = {}, key = uniqueKey()) =>
      request(http).post(path).set('Authorization', `Bearer ${tokens[user]}`).set('Idempotency-Key', key).send(body),
    put: (path: string, body: object, key = uniqueKey()) =>
      request(http).put(path).set('Authorization', `Bearer ${tokens[user]}`).set('Idempotency-Key', key).send(body),
    patch: (path: string, body: object, key = uniqueKey()) =>
      request(http).patch(path).set('Authorization', `Bearer ${tokens[user]}`).set('Idempotency-Key', key).send(body),
  });

  const ALL_DAY = [1, 2, 3, 4, 5, 6, 7].map((weekday) => ({ weekday, opensAt: '00:00', closesAt: '00:00' }));

  type MenuItem = { priceId: string; portionId: string; code: string; portionCode: string; price: string };
  const menus = new Map<string, MenuItem[]>();
  const item = async (outlet: string, code: string, portion = 'STD', property = 'K1'): Promise<MenuItem> => {
    if (!menus.has(outlet)) {
      const res = await api('owner').get(`/api/properties/${property}/pos/outlets/${outlet}/menu`).expect(200);
      menus.set(outlet, res.body.items);
    }
    const found = menus.get(outlet)!.find((i) => i.code === code && i.portionCode === portion);
    if (!found) throw new Error(`${code}/${portion} not on ${outlet}`);
    return found;
  };
  const modifier = async (group: string, code: string, outlet = 'K1-COCKTAIL') => {
    const res = await api('owner').get(`${POS}/outlets/${outlet}/menu`).expect(200);
    return res.body.modifierGroups.find((g: { code: string }) => g.code === group).options.find((o: { code: string }) => o.code === code).id as string;
  };

  const openCheck = async (user: string, outlet: string, body: Record<string, unknown> = {}, property = 'K1') => {
    const res = await api(user).post(`/api/properties/${property}/pos/outlets/${outlet}/checks`, { serviceType: 'counter', ...body }).expect(201);
    return res.body;
  };
  const add = (user: string, checkId: string, lines: Array<Record<string, unknown>>, extra: Record<string, unknown> = {}, property = 'K1') =>
    api(user).post(`/api/properties/${property}/pos/checks/${checkId}/lines`, { lines, ...extra });

  let guestSeq = 0;
  const checkedInStay = async (extra: Record<string, unknown> = {}, code = 'SW', user = 'sw.reception') => {
    const today = (await api('owner').get(`/api/properties/${code}`).expect(200)).body.currentBusinessDate;
    guestSeq++;
    const owner = await ownerClient();
    try {
      await owner.query(`UPDATE rooms SET hk_status = 'clean' WHERE property_id = (SELECT id FROM properties WHERE code = $1)`, [code]);
    } finally {
      await owner.end();
    }
    const res = await api(user)
      .post(`/api/properties/${code}/reservations`, {
        source: 'phone',
        guest: { firstName: 'Pos', lastName: `Guest${guestSeq}`, phone: `+2547200${String(10000 + guestSeq)}`, nationality: 'KE', kraPin: `A${String(200000000 + guestSeq)}P` },
        arrival: today,
        departure: addDays(today, 1),
        rooms: [{ roomTypeCode: 'STD', ratePlanCode: 'RACK', adults: 1 }],
      })
      .expect(201);
    const stay = res.body.stays[0];
    await api(user)
      .post(`/api/properties/${code}/stays/${stay.id}/check-in`, {
        identity: { documentType: 'national_id', documentNumber: `${40000000 + guestSeq}`, issuingCountry: 'KE' },
        roomChargeAllowed: true,
        ...extra,
      })
      .expect(200);
    return stay as { id: string; folioId: string; number: string; nights: Array<{ amount: string }> };
  };

  beforeAll(async () => {
    app = await startApp();
    http = app.getHttpServer();
    for (const u of USERS) tokens[u] = await login(app, u);
    const owner = await ownerClient();
    try {
      await owner.query(`UPDATE properties SET current_business_date = (now() AT TIME ZONE 'Africa/Nairobi')::date`);
    } finally {
      await owner.end();
    }
    // Licensed hours that cover the whole day, so tests do not depend on the clock (POS-17 is tested below).
    for (const outlet of ['K1-COCKTAIL', 'K1-SHED', 'K1-HEAVEN']) {
      await api('k1.manager').put(`${POS}/outlets/${outlet}/settings`, { liquorHours: ALL_DAY }).expect(200);
    }
    await api('sw.manager').put('/api/properties/SW/pos/outlets/SW-MAINBAR/settings', { liquorHours: ALL_DAY }).expect(200);
    // The happy-hour rule at the Shed Bar would make prices depend on the time of day.
    const o = await ownerClient();
    try {
      await o.query(`UPDATE price_rules SET is_active = false WHERE name = 'Happy hour beer'`);
    } finally {
      await o.end();
    }
  });

  afterAll(async () => {
    // Leave no K1 trading day open behind, so the front-desk suite can close K1's business day.
    const owner = await ownerClient();
    try {
      await owner.query(
        `UPDATE pos_outlet_days SET status = 'closed', closed_at = now(), finalised_at = now(), totals = '{"test": true}'
          WHERE status = 'open' AND property_id IN (SELECT id FROM properties WHERE code IN ('K1', 'KM'))`,
      );
    } finally {
      await owner.end();
    }
    await app.close();
  });

  // ---------------------------------------------------------------------------
  describe('business day and POS settings (CFG-01, CFG-03)', () => {
    it('lists POS outlets with the 08:00 cut-off; non-selling outlets are left out', async () => {
      const res = await api('k1.waiter').get(`${POS}/outlets`).expect(200);
      const codes = res.body.map((o: { code: string }) => o.code);
      expect(codes).toEqual(expect.arrayContaining(['K1-COCKTAIL', 'K1-KOFFEE', 'K1-SHOP']));
      expect(codes).not.toContain('K1-ROOMS');
      expect(codes).not.toContain('K1-LAUNDRY');
      expect(res.body.find((o: { code: string }) => o.code === 'K1-COCKTAIL').cutoff).toBe('08:00');
    });

    it('only managers change the cut-off; an outlet may override it and go back to the property default', async () => {
      await api('k1.waiter').put(`${POS}/settings`, { businessDayCutoff: '07:00' }).expect(403);
      await api('k1.cashier').put(`${POS}/outlets/K1-KOFFEE/settings`, { businessDayCutoff: '06:00' }).expect(403);

      const prop = await api('k1.manager').put(`${POS}/settings`, { businessDayCutoff: '07:30' }).expect(200);
      expect(prop.body.property.businessDayCutoff).toBe('07:30');
      await api('k1.manager').put(`${POS}/settings`, { businessDayCutoff: '08:00' }).expect(200);

      const own = await api('k1.manager').put(`${POS}/outlets/K1-KOFFEE/settings`, { businessDayCutoff: '06:00' }).expect(200);
      expect(own.body.businessDayCutoff).toBe('06:00');
      let outlets = await api('k1.waiter').get(`${POS}/outlets`).expect(200);
      expect(outlets.body.find((o: { code: string }) => o.code === 'K1-KOFFEE')).toMatchObject({ cutoff: '06:00', ownCutoff: '06:00' });

      await api('k1.manager').put(`${POS}/outlets/K1-KOFFEE/settings`, { businessDayCutoff: null }).expect(200);
      outlets = await api('k1.waiter').get(`${POS}/outlets`).expect(200);
      expect(outlets.body.find((o: { code: string }) => o.code === 'K1-KOFFEE')).toMatchObject({ cutoff: '08:00', ownCutoff: null });

      await api('k1.manager').put(`${POS}/settings`, { businessDayCutoff: '25:00' }).expect(400);
    });

    it('routes kitchen and bar tickets to stations per outlet', async () => {
      const res = await api('k1.manager').get(`${POS}/settings`).expect(200);
      const cocktail = res.body.outlets.find((o: { code: string }) => o.code === 'K1-COCKTAIL');
      expect(cocktail.routes).toEqual({ kitchen: 'KITCHEN', bar: 'COCKTAIL' });
      await api('k1.manager').put(`${POS}/outlets/K1-COCKTAIL/settings`, { routes: { bar: 'NOPE' } }).expect(404);
    });
  });

  // ---------------------------------------------------------------------------
  describe('menus and prices (POS-01, POS-02, POS-03, POS-19, CFG-05)', () => {
    it('serves the outlet menu with portions, modifiers, favourites and tables', async () => {
      const res = await api('k1.waiter').get(`${POS}/outlets/K1-COCKTAIL/menu`).expect(200);
      expect(res.body.liquorAllowedNow).toBe(true);
      const jw = res.body.items.filter((i: { code: string }) => i.code === 'SP-JW-BLACK').map((i: { portionCode: string }) => i.portionCode);
      expect(jw).toEqual(['TOT', 'DBL', 'BTL']);
      expect(res.body.items.some((i: { isFavourite: boolean }) => i.isFavourite)).toBe(true);
      expect(res.body.modifierGroups.map((g: { code: string }) => g.code)).toEqual(expect.arrayContaining(['MIXER', 'ICE']));
      expect(res.body.tables.length).toBeGreaterThan(0);
      // Klub Koffee is not licensed: no alcohol on its menu.
      const koffee = await api('k1.waiter').get(`${POS}/outlets/K1-KOFFEE/menu`).expect(200);
      expect(koffee.body.items.some((i: { isAlcohol: boolean }) => i.isAlcohol)).toBe(false);
    });

    it('prices an item per outlet: a change at one bar leaves the others alone (POS-03, AT-04)', async () => {
      const shed = await item('K1-SHED', 'BR-TUSKER');
      await api('k1.waiter').patch(`${POS}/outlets/K1-SHED/prices/${shed.priceId}`, { price: '300.00' }).expect(403);
      await api('k1.manager').patch(`${POS}/outlets/K1-SHED/prices/${shed.priceId}`, { price: '300.00' }).expect(200);
      menus.clear();
      expect((await item('K1-SHED', 'BR-TUSKER')).price).toBe('300.00');
      expect((await item('K1-COCKTAIL', 'BR-TUSKER')).price).toBe('350.00');
    });

    it('copies an outlet as a template (POS-19)', async () => {
      const res = await api('owner').post('/api/pos/outlets/copy', { fromOutletCode: 'K1-COCKTAIL', toOutletCode: 'K1-FLAVOUR' }).expect(200);
      expect(res.body.pricesCopied).toBeGreaterThan(20);
      await api('k1.waiter').post('/api/pos/outlets/copy', { fromOutletCode: 'K1-COCKTAIL', toOutletCode: 'K1-FLAVOUR' }).expect(403);
    });
  });

  // ---------------------------------------------------------------------------
  describe('orders and tickets (POS-04 … POS-07)', () => {
    let check: { id: string; number: string; lines: Array<{ id: string; status: string; route: string }> };

    it('a waiter opens a table, adds drinks and food with modifiers; prices include VAT and levy', async () => {
      const menu = await api('k1.waiter').get(`${POS}/outlets/K1-COCKTAIL/menu`).expect(200);
      const table = menu.body.tables[0];
      check = await openCheck('k1.waiter', 'K1-COCKTAIL', { serviceType: 'table', tableId: table.id, covers: 2 });
      expect(check.number).toMatch(/^K1-CHK-\d{6}$/);

      const res = await add('k1.waiter', check.id, [
        { portionId: (await item('K1-COCKTAIL', 'BR-TUSKER')).portionId, quantity: '2' },
        { portionId: (await item('K1-COCKTAIL', 'ST-SAMOSA')).portionId, quantity: '1', notes: 'no chilli' },
        { portionId: (await item('K1-COCKTAIL', 'SP-JW-BLACK', 'TOT')).portionId, quantity: '1', modifierOptionIds: [await modifier('MIXER', 'TONIC')] },
      ]).expect(200);
      check = res.body;
      expect(res.body.totals.total).toBe('1550.00'); // 2 × 350 + 350 + (450 + 50 tonic)
      const jw = res.body.lines.find((l: { name: string }) => l.name.startsWith('Johnnie'));
      expect(jw).toMatchObject({ amount: '500.00', status: 'draft' });
      expect(jw.taxes.map((t: { code: string }) => t.code)).toEqual(['O1', 'C1']);
    });

    it('rejects a mandatory modifier left out and items from another outlet’s menu', async () => {
      const k = await openCheck('k1.waiter', 'K1-KOFFEE');
      const burger = await item('K1-KOFFEE', 'MN-BURGER');
      const res = await add('k1.waiter', k.id, [{ portionId: burger.portionId, quantity: '1' }]).expect(400);
      expect(res.body.message).toMatch(/Cooking/);
      const jw = await item('K1-COCKTAIL', 'SP-JW-BLACK', 'TOT');
      await add('k1.waiter', k.id, [{ portionId: jw.portionId, quantity: '1' }]).expect(422);
      await api('k1.waiter').post(`${POS}/checks/${k.id}/void`, { reason: 'Test check', approval: MANAGER }).expect(200);
    });

    it('send routes food to the kitchen and drinks to the bar; the kitchen bumps tickets', async () => {
      const sent = await api('k1.waiter').post(`${POS}/checks/${check.id}/send`).expect(200);
      expect(sent.body.tickets.map((t: { station: string }) => t.station).sort()).toEqual(['COCKTAIL', 'KITCHEN']);
      await api('k1.waiter').post(`${POS}/checks/${check.id}/send`).expect(409); // nothing new

      const kitchen = await api('k1.kitchen').get(`${POS}/stations/KITCHEN/tickets`).expect(200);
      const ticket = kitchen.body.find((t: { content: { checkNumber: string } }) => t.content.checkNumber === check.number);
      expect(ticket.content.lines[0]).toMatchObject({ name: 'Beef samosas (3)', notes: 'no chilli' });
      await api('k1.waiter').get(`${POS}/stations/KITCHEN/tickets`).expect(403); // waiters do not run the pass

      await api('k1.kitchen').post(`${POS}/tickets/${ticket.id}/status`, { status: 'preparing' }).expect(200);
      await api('k1.kitchen').post(`${POS}/tickets/${ticket.id}/status`, { status: 'preparing' }).expect(409);
      const view = await api('k1.waiter').get(`${POS}/checks/${check.id}`).expect(200);
      expect(view.body.lines.find((l: { route: string }) => l.route === 'kitchen').status).toBe('preparing');

      const first = await api('k1.kitchen').get(`${POS}/tickets/${ticket.id}/print`).expect(200);
      expect(first.text).not.toContain('REPRINT');
      await api('k1.kitchen').post(`${POS}/tickets/${ticket.id}/reprint`, { reason: 'Printer jam' }).expect(200);
      const again = await api('k1.kitchen').get(`${POS}/tickets/${ticket.id}/print`).expect(200);
      expect(again.text).toContain('REPRINT #2');
    });

    it('cancelling a sent drink needs a manager; preparing food becomes waste (POS-11, AT-10)', async () => {
      const view = (await api('k1.waiter').get(`${POS}/checks/${check.id}`).expect(200)).body;
      const beer = view.lines.find((l: { name: string }) => l.name.startsWith('Tusker'));
      const samosa = view.lines.find((l: { name: string }) => l.name.startsWith('Beef'));

      const denied = await api('k1.waiter').post(`${POS}/checks/${check.id}/cancel-lines`, { lineIds: [beer.id], reason: 'Guest changed mind' }).expect(403);
      expect(denied.body.error).toBe('approval_required');
      const cancelled = await api('k1.waiter')
        .post(`${POS}/checks/${check.id}/cancel-lines`, { lineIds: [beer.id], reason: 'Guest changed mind', approval: MANAGER })
        .expect(200);
      expect(cancelled.body.lines.find((l: { id: string }) => l.id === beer.id).status).toBe('cancelled');

      await api('k1.waiter').post(`${POS}/checks/${check.id}/cancel-lines`, { lineIds: [samosa.id], reason: 'Dropped', approval: MANAGER }).expect(200);
      const after = (await api('k1.waiter').get(`${POS}/checks/${check.id}`).expect(200)).body;
      expect(after.lines.find((l: { id: string }) => l.id === samosa.id).status).toBe('wasted');
      expect(after.totals.total).toBe('500.00'); // only the whisky is left to pay

      // The bar got a cancellation ticket for the beer.
      const bar = await api('k1.bartender').get(`${POS}/stations/COCKTAIL/tickets`).expect(200);
      expect(bar.body.some((t: { kind: string; content: { checkNumber: string } }) => t.kind === 'cancellation' && t.content.checkNumber === check.number)).toBe(true);
      // Nothing about a cancelled or wasted line can be changed again.
      await api('k1.waiter').post(`${POS}/checks/${check.id}/cancel-lines`, { lineIds: [beer.id], reason: 'Again', approval: MANAGER }).expect(409);
    });

    it('records every step in the check history', async () => {
      const res = await api('k1.waiter').get(`${POS}/checks/${check.id}/events`).expect(200);
      const names = res.body.map((e: { event: string }) => e.event);
      expect(names).toEqual(expect.arrayContaining(['opened', 'line_added', 'sent', 'preparing', 'ticket_reprinted', 'cancelled', 'wasted']));
    });

    it('the database refuses to edit or delete a check event or a ticket', async () => {
      const owner = await ownerClient();
      try {
        await expect(owner.query('DELETE FROM pos_check_events WHERE check_id = $1', [check.id])).rejects.toThrow();
        await expect(owner.query(`UPDATE pos_tickets SET content = '{}' WHERE check_id = $1`, [check.id])).rejects.toThrow();
      } finally {
        await owner.end();
      }
    });
  });

  // ---------------------------------------------------------------------------
  describe('availability, stock and liquor hours (POS-12, POS-17)', () => {
    it('an item marked unavailable cannot be sold; stock counts warn or block', async () => {
      const wings = await item('K1-HEAVEN', 'ST-WINGS', 'HALF');
      await api('k1.kitchen').post(`${POS}/outlets/K1-HEAVEN/prices/${wings.priceId}/availability`, { isAvailable: false }).expect(200);
      const c = await openCheck('k1.waiter', 'K1-HEAVEN');
      const res = await add('k1.waiter', c.id, [{ portionId: wings.portionId, quantity: '1' }]).expect(409);
      expect(res.body.error).toBe('item_unavailable');
      await api('k1.kitchen').post(`${POS}/outlets/K1-HEAVEN/prices/${wings.priceId}/availability`, { isAvailable: true }).expect(200);

      const chips = await item('K1-HEAVEN', 'ST-CHIPS');
      await api('k1.manager').patch(`${POS}/outlets/K1-HEAVEN/prices/${chips.priceId}`, { stockRemaining: '2' }).expect(200);
      const warn = await add('k1.waiter', c.id, [{ portionId: chips.portionId, quantity: '3' }]).expect(409);
      expect(warn.body.error).toBe('warning');
      await add('k1.waiter', c.id, [{ portionId: chips.portionId, quantity: '3' }], { acknowledgeWarnings: true }).expect(200);

      await api('k1.manager').put(`${POS}/outlets/K1-HEAVEN/settings`, { stockPolicy: 'block' }).expect(200);
      await api('k1.manager').patch(`${POS}/outlets/K1-HEAVEN/prices/${chips.priceId}`, { stockRemaining: '1' }).expect(200);
      const blocked = await add('k1.waiter', c.id, [{ portionId: chips.portionId, quantity: '2' }], { acknowledgeWarnings: true }).expect(409);
      expect(blocked.body.error).toBe('out_of_stock');
      await add('k1.waiter', c.id, [{ portionId: chips.portionId, quantity: '1' }]).expect(200);
      const menu = await api('k1.waiter').get(`${POS}/outlets/K1-HEAVEN/menu`).expect(200);
      expect(menu.body.items.find((i: { priceId: string }) => i.priceId === chips.priceId).stockRemaining).toBe('0.0000');
      await api('k1.waiter').post(`${POS}/checks/${c.id}/void`, { reason: 'Test check', approval: MANAGER }).expect(200);
    });

    it('blocks alcohol outside licensed hours unless a manager overrides with a reason (POS-17)', async () => {
      await api('k1.manager').put(`${POS}/outlets/K1-SPICE/settings`, { liquorHours: [] }).expect(200);
      const c = await openCheck('k1.waiter', 'K1-SPICE');
      const beer = await item('K1-SPICE', 'BR-TUSKER');
      const soda = await item('K1-SPICE', 'SD-SODA');
      await add('k1.waiter', c.id, [{ portionId: soda.portionId, quantity: '1' }]).expect(200); // soft drinks are fine
      const blocked = await add('k1.waiter', c.id, [{ portionId: beer.portionId, quantity: '1' }]).expect(409);
      expect(blocked.body.error).toBe('liquor_hours');
      await add('k1.waiter', c.id, [{ portionId: beer.portionId, quantity: '1' }], { liquorOverrideReason: 'Licence extension for event' }).expect(403);
      const ok = await add('k1.waiter', c.id, [{ portionId: beer.portionId, quantity: '1' }], { liquorOverrideReason: 'Licence extension for event', approval: MANAGER }).expect(200);
      expect(ok.body.lines.find((l: { name: string }) => l.name.startsWith('Tusker')).liquorOverride).toBe(true);

      await api('k1.manager').put(`${POS}/outlets/K1-SPICE/settings`, { liquorPolicy: 'warn' }).expect(200);
      const warn = await add('k1.waiter', c.id, [{ portionId: beer.portionId, quantity: '1' }]).expect(409);
      expect(warn.body.error).toBe('warning');
      await add('k1.waiter', c.id, [{ portionId: beer.portionId, quantity: '1' }], { acknowledgeWarnings: true }).expect(200);
      await api('k1.manager').put(`${POS}/outlets/K1-SPICE/settings`, { liquorPolicy: 'block', liquorHours: ALL_DAY }).expect(200);
      await api('k1.waiter').post(`${POS}/checks/${c.id}/void`, { reason: 'Test check', approval: MANAGER }).expect(200);
    });
  });

  // ---------------------------------------------------------------------------
  describe('discounts and comps (POS-03, SEC-02)', () => {
    it('small discounts are free; larger ones and comps need a manager; a fully comped check closes at zero', async () => {
      await api('k1.manager').put(`${POS}/settings`, { posDiscountFreePercent: '10' }).expect(200);
      const c = await openCheck('k1.waiter', 'K1-COCKTAIL');
      const dawa = await item('K1-COCKTAIL', 'CK-DAWA');
      await add('k1.waiter', c.id, [{ portionId: dawa.portionId, quantity: '2' }]).expect(200);

      const ten = await api('k1.waiter').post(`${POS}/checks/${c.id}/discount`, { percent: '10', reason: 'Regular guest' }).expect(200);
      expect(ten.body.totals.total).toBe('1170.00');
      const denied = await api('k1.waiter').post(`${POS}/checks/${c.id}/discount`, { percent: '25', reason: 'Complaint' }).expect(403);
      expect(denied.body.error).toBe('approval_required');
      const wrong = await api('k1.waiter')
        .post(`${POS}/checks/${c.id}/discount`, { percent: '25', reason: 'Complaint', approval: { username: 'k1.cashier', password: process.env.SEED_PASSWORD } })
        .expect(403);
      expect(wrong.body.error).toBe('approval_rejected');
      const quarter = await api('k1.waiter').post(`${POS}/checks/${c.id}/discount`, { percent: '25', reason: 'Complaint', approval: MANAGER }).expect(200);
      expect(quarter.body.totals.total).toBe('975.00');
      expect(quarter.body.lines[0].discountReason).toBe('Complaint');

      await api('k1.waiter').post(`${POS}/checks/${c.id}/discount`, { percent: '100', reason: 'Spilled drink' }).expect(403);
      const comp = await api('k1.waiter').post(`${POS}/checks/${c.id}/discount`, { percent: '100', reason: 'Spilled drink', approval: MANAGER }).expect(200);
      expect(comp.body.totals.total).toBe('0.00');
      expect(comp.body.lines[0].isComp).toBe(true);
      const closed = await api('k1.waiter').post(`${POS}/checks/${c.id}/close`).expect(200);
      expect(closed.body).toMatchObject({ status: 'closed', settlement: 'zero' });
    });
  });

  // ---------------------------------------------------------------------------
  describe('split, merge and transfer (POS-05, POS-08)', () => {
    it('splits part of a line to a new check, moves a table and merges back without losing a cent', async () => {
      const menu = await api('k1.waiter').get(`${POS}/outlets/K1-COCKTAIL/menu`).expect(200);
      const [t1, t2] = menu.body.tables;
      const c = await openCheck('k1.waiter', 'K1-COCKTAIL', { serviceType: 'table', tableId: t1.id, covers: 3 });
      const res = await add('k1.waiter', c.id, [
        { portionId: (await item('K1-COCKTAIL', 'BR-GUINNESS')).portionId, quantity: '3' },
        { portionId: (await item('K1-COCKTAIL', 'ST-CHIPS')).portionId, quantity: '1' },
      ]).expect(200);
      expect(res.body.totals.total).toBe('1590.00');
      const guinness = res.body.lines.find((l: { name: string }) => l.name.startsWith('Guinness'));

      // Split, merge and handing over to another waiter need a supervisor and a reason (Kahama demo, 25 Nov 2026).
      const parts = [{ lineId: guinness.id, quantity: '1' }];
      await api('k1.waiter').post(`${POS}/checks/${c.id}/split`, { parts }).expect(400);
      const unapproved = await api('k1.waiter').post(`${POS}/checks/${c.id}/split`, { parts, reason: 'Pays own beer' }).expect(403);
      expect(unapproved.body.error).toBe('approval_required');
      const split = await api('k1.waiter').post(`${POS}/checks/${c.id}/split`, { parts, reason: 'Pays own beer', approval: MANAGER }).expect(200);
      expect(split.body.from.totals.total).toBe('1210.00');
      expect(split.body.to.totals.total).toBe('380.00');

      const moved = await api('k1.waiter').post(`${POS}/checks/${split.body.to.id}/transfer`, { tableId: t2.id }).expect(200);
      expect(moved.body.tableCode).toBe(t2.code);

      // Moving tables needs no sign-off; handing the order to another waiter does.
      const db = await ownerClient();
      const bartender = (await db.query<{ id: string }>(`SELECT id FROM users WHERE username = 'k1.bartender'`).finally(() => db.end())).rows[0];
      {
        const handover = await api('k1.waiter').post(`${POS}/checks/${split.body.to.id}/transfer`, { waiterId: bartender.id }).expect(400);
        expect(handover.body.message).toMatch(/reason/);
        await api('k1.waiter').post(`${POS}/checks/${split.body.to.id}/transfer`, { waiterId: bartender.id, reason: 'End of shift' }).expect(403);
        const handed = await api('k1.waiter').post(`${POS}/checks/${split.body.to.id}/transfer`, { waiterId: bartender.id, reason: 'End of shift', approval: MANAGER }).expect(200);
        expect(handed.body.waiter).toBe('K1 bartender');
      }

      await api('k1.waiter').post(`${POS}/checks/${c.id}/merge`, { fromCheckIds: [split.body.to.id], reason: 'Tables joined' }).expect(403);
      const merged = await api('k1.waiter').post(`${POS}/checks/${c.id}/merge`, { fromCheckIds: [split.body.to.id], reason: 'Tables joined', approval: MANAGER }).expect(200);
      expect(merged.body.totals.total).toBe('1590.00');
      const gone = await api('k1.waiter').get(`${POS}/checks/${split.body.to.id}`).expect(200);
      expect(gone.body).toMatchObject({ status: 'merged', mergedIntoId: c.id });
      await api('k1.waiter').post(`${POS}/checks/${c.id}/void`, { reason: 'Test check', approval: MANAGER }).expect(200);
    });
  });

  // ---------------------------------------------------------------------------
  describe('payments, cashier shift and refunds (POS-10, POS-11, POS-13, AT-03, AT-13, AT-14)', () => {
    let check: { id: string; number: string };
    let shiftId: string;

    it('cash needs an open shift; payment closes the check, gives change and queues the SAP sale', async () => {
      check = await openCheck('k1.cashier', 'K1-COCKTAIL');
      await add('k1.cashier', check.id, [
        { portionId: (await item('K1-COCKTAIL', 'BR-TUSKER')).portionId, quantity: '3' },
        { portionId: (await item('K1-COCKTAIL', 'SD-SODA')).portionId, quantity: '2' },
      ]).expect(200); // 1,050 + 300 = 1,350
      const noShift = await api('k1.cashier').post(`${POS}/checks/${check.id}/payments`, { tenders: [{ tender: 'cash', amount: '1350.00' }] }).expect(409);
      expect(noShift.body.error).toBe('no_open_shift');

      const shift = await api('k1.cashier').post(`${POS}/shifts`, { outletCode: 'K1-COCKTAIL', openingFloat: '5000.00' }).expect(201);
      shiftId = shift.body.id;
      expect(shift.body.number).toMatch(/^K1-SFT-\d{6}$/);
      await api('k1.cashier').post(`${POS}/shifts`, { outletCode: 'K1-COCKTAIL', openingFloat: '100.00' }).expect(409); // one at a time

      const over = await api('k1.cashier').post(`${POS}/checks/${check.id}/payments`, { tenders: [{ tender: 'mpesa', amount: '2000.00', reference: uniqueKey('Q') }] }).expect(409);
      expect(over.body.error).toBe('overpayment');

      const paid = await api('k1.cashier')
        .post(`${POS}/checks/${check.id}/payments`, {
          tenders: [
            { tender: 'mpesa', amount: '350.00', reference: 'QAT03POS01' },
            { tender: 'cash', amount: '1000.00', tendered: '2000.00' },
          ],
        })
        .expect(200);
      expect(paid.body).toMatchObject({ status: 'closed', settlement: 'payment', change: '1000.00' });
      expect(paid.body.lines.every((l: { status: string }) => l.status !== 'draft')).toBe(true); // paying sends the order

      const owner = await ownerClient();
      try {
        const { rows } = await owner.query(`SELECT event_type, payload FROM integration_outbox WHERE external_ref IN ($1, $2) ORDER BY event_type`, [
          check.number, `${check.number}-PAY-MPESA`,
        ]);
        expect(rows.map((r) => r.event_type)).toEqual(['AR_INVOICE', 'INCOMING_PAYMENT']);
        expect(rows[0].payload.cardCode).toBe('C0007'); // Cocktail Bar's SAP customer
        // 3 × 350 = 1,050 incl. 16% VAT and 2% levy → net 889.83, levy 17.80
        // Lines added together have no fixed order: pick the three beers.
        const beers = rows[0].payload.lines.find((l: { quantity: string }) => Number(l.quantity) === 3);
        expect(beers).toMatchObject({
          itemCode: 'POS-BEVERAGE', taxCode: 'O1', unitPriceExclTax: '296.61',
          levy: { expenseCode: 1, taxCode: 'X0', amount: '17.80' }, warehouseCode: '08', dimension2Code: 'BAR',
        });
        expect(rows[0].payload.lines).toHaveLength(2);
        // Each tender is a receipt applied to the invoice.
        expect(rows[1].payload).toMatchObject({
          cardCode: 'C0007', method: 'MPESA', transferSum: '350.00', appliesTo: [{ invoiceRef: check.number, amount: '350.00' }],
        });
        expect(rows[1].payload).not.toHaveProperty('cashSum');
        const { rows: cash } = await owner.query('SELECT payload FROM integration_outbox WHERE external_ref = $1', [`${check.number}-PAY-CASH`]);
        expect(cash[0].payload).toMatchObject({ cardCode: 'C0007', method: 'CASH', cashSum: '1000.00', appliesTo: [{ invoiceRef: check.number, amount: '1000.00' }] });
        expect(cash[0].payload).not.toHaveProperty('transferSum');

        // The bill's SAP status on the POS follows both documents.
        const onPos = async () => (await api('k1.cashier').get(`${POS}/outlets/K1-COCKTAIL/checks?status=closed`).expect(200)).body.find((x: { id: string }) => x.id === check.id);
        expect(await onPos()).toMatchObject({ sapStatus: 'waiting', sapDocNum: null });
        const set = (ref: string, sql: string) => owner.query(`UPDATE integration_outbox SET ${sql} WHERE external_ref = $1`, [ref]);
        await set(check.number, "status = 'posted', sap_doc_entry = 1, sap_doc_num = 15138, posted_at = now()");
        expect(await onPos()).toMatchObject({ sapStatus: 'waiting', sapDocNum: 15138 });
        await set(`${check.number}-PAY-MPESA`, "status = 'dead', last_error = 'test'");
        expect(await onPos()).toMatchObject({ sapStatus: 'failed' });
        await set(`${check.number}-PAY-MPESA`, "status = 'posted', sap_doc_entry = 2, sap_doc_num = 15222, posted_at = now()");
        expect(await onPos()).toMatchObject({ sapStatus: 'waiting' }); // the cash receipt is still to come
        await set(`${check.number}-PAY-CASH`, "status = 'posted', sap_doc_entry = 3, sap_doc_num = 15224, posted_at = now()");
        expect(await onPos()).toMatchObject({ sapStatus: 'posted', sapDocNum: 15138 });

        // The cashier sees the bill in their own shift, without a tender split.
        const mine = (await api('k1.cashier').get(`${POS}/shifts/current`).expect(200)).body;
        expect(mine.sales.map((x: { number: string }) => x.number)).toContain(check.number);
        expect(mine.salesTotal).toBe('1350.00');
        expect(mine).not.toHaveProperty('breakdown');

        const sold = (await api('k1.cashier').get(`${POS}/outlets/K1-COCKTAIL/my-sales`).expect(200)).body;
        expect(sold).toMatchObject({ total: '1350.00' });
        expect(sold.shiftNumber).toMatch(/^K1-SFT-/);
        expect(sold.items.reduce((n: number, i: { quantity: number }) => n + i.quantity, 0)).toBe(5);
        expect(sold).not.toHaveProperty('staff');
        const boss = (await api('k1.manager').get(`${POS}/outlets/K1-COCKTAIL/my-sales`).expect(200)).body;
        expect(boss.staff.length).toBeGreaterThan(0);
      } finally {
        await owner.end();
      }
      const receipt = await api('k1.cashier').post(`${POS}/checks/${check.id}/print`).expect(200);
      expect(receipt.body).toMatchObject({ kind: 'receipt', printNo: 1 });
      expect(receipt.body.html).toContain('RECEIPT');
      expect(receipt.body.html).toContain('1,350.00');
      expect(receipt.body.html).toContain('Powered by YeaStay');
    });

    it('a duplicate M-PESA reference is refused; a replayed request records the payment once (AT-03)', async () => {
      const c = await openCheck('k1.cashier', 'K1-COCKTAIL');
      await add('k1.cashier', c.id, [{ portionId: (await item('K1-COCKTAIL', 'SD-WATER')).portionId, quantity: '1' }]).expect(200);
      const dup = await api('k1.cashier').post(`${POS}/checks/${c.id}/payments`, { tenders: [{ tender: 'mpesa', amount: '120.00', reference: 'qat03pos01' }] }).expect(409);
      expect(dup.body.error).toBe('duplicate_payment');

      const key = uniqueKey('pay');
      const body = { tenders: [{ tender: 'card', amount: '120.00', reference: uniqueKey('AUTH') }] };
      const first = await api('k1.cashier').post(`${POS}/checks/${c.id}/payments`, body, key).expect(200);
      const replay = await api('k1.cashier').post(`${POS}/checks/${c.id}/payments`, body, key).expect(200);
      expect(replay.body).toEqual(first.body);
      expect(first.body.payments).toHaveLength(1);
    });

    it('a pending M-PESA payment holds the check open until confirmed (AT-15 style)', async () => {
      const c = await openCheck('k1.waiter', 'K1-COCKTAIL');
      await add('k1.waiter', c.id, [{ portionId: (await item('K1-COCKTAIL', 'SD-SODA')).portionId, quantity: '1' }]).expect(200);
      // Every payment is taken on an open shift, waiters included (3 Dec 2026).
      const noShift = await api('k1.waiter').post(`${POS}/checks/${c.id}/payments`, { tenders: [{ tender: 'mpesa', amount: '150.00', reference: uniqueKey('QP') }] }).expect(409);
      expect(noShift.body.error).toBe('no_open_shift');
      const shift = await api('k1.waiter').post(`${POS}/shifts`, { outletCode: 'K1-COCKTAIL', openingFloat: '0.00' }).expect(201);
      const pending = await api('k1.waiter')
        .post(`${POS}/checks/${c.id}/payments`, { tenders: [{ tender: 'mpesa', amount: '150.00', reference: uniqueKey('QP'), status: 'pending' }] })
        .expect(200);
      expect(pending.body.status).toBe('open');
      const done = await api('k1.waiter').post(`${POS}/payments/${pending.body.payments[0].id}/resolve`, { outcome: 'confirmed' }).expect(200);
      expect(done.body.status).toBe('closed');
      await api('k1.waiter').post(`${POS}/shifts/${shift.body.id}/close`, { countedAmount: '0.00' }).expect(200);
    });

    it('waiters can never refund; a cashier refunds with a manager’s approval (POS-11, AT-14)', async () => {
      const view = (await api('k1.cashier').get(`${POS}/checks/${check.id}`).expect(200)).body;
      const cash = view.payments.find((p: { tender: string }) => p.tender === 'cash');
      await api('k1.waiter').post(`${POS}/checks/${check.id}/refunds`, { paymentId: cash.id, amount: '350.00', reason: 'Warm beer', approval: MANAGER }).expect(403);
      const denied = await api('k1.cashier').post(`${POS}/checks/${check.id}/refunds`, { paymentId: cash.id, amount: '350.00', reason: 'Warm beer' }).expect(403);
      expect(denied.body.error).toBe('approval_required');
      const res = await api('k1.cashier').post(`${POS}/checks/${check.id}/refunds`, { paymentId: cash.id, amount: '350.00', reason: 'Warm beer', approval: MANAGER }).expect(200);
      expect(res.body.refund.number).toMatch(/^K1-RF-\d{6}$/);
      expect(res.body.check.totals.refunded).toBe('350.00');
      const tooMuch = await api('k1.cashier').post(`${POS}/checks/${check.id}/refunds`, { paymentId: cash.id, amount: '700.00', reason: 'Again', approval: MANAGER }).expect(409);
      expect(tooMuch.body.error).toBe('refund_too_large');
    });

    it('cash out needs a manager (AT-13); the count is blind and a variance is reviewed (POS-13)', async () => {
      const out = await api('k1.cashier').post(`${POS}/shifts/current/movements`, { kind: 'paid_out', amount: '200.00', reason: 'Ice from market' }).expect(403);
      expect(out.body.error).toBe('approval_required');
      await api('k1.cashier').post(`${POS}/shifts/current/movements`, { kind: 'paid_out', amount: '200.00', reason: 'Ice from market', approval: MANAGER }).expect(201);
      await api('k1.cashier').post(`${POS}/shifts/current/movements`, { kind: 'drop', amount: '1000.00', reason: 'Safe drop' }).expect(201);

      const current = await api('k1.cashier').get(`${POS}/shifts/current`).expect(200);
      expect(current.body).not.toHaveProperty('expectedAmount');
      expect(current.body).not.toHaveProperty('breakdown');
      expect(current.body.movements).toHaveLength(2);

      // Expected: 5,000 float + 1,000 cash − 350 refund − 200 paid out − 1,000 drop = 4,450. Count 4,400: 50 short.
      const closed = await api('k1.cashier').post(`${POS}/shifts/${shiftId}/close`, { countedAmount: '4400.00' }).expect(200);
      expect(closed.body).toMatchObject({ status: 'closed', expectedAmount: '4450.00', variance: '-50.00' });
      await api('k1.cashier').post(`${POS}/shifts/${shiftId}/close`, { countedAmount: '4400.00' }).expect(409);

      await api('k1.cashier').post(`${POS}/shifts/${shiftId}/review`, { note: 'Short 50' }).expect(403);
      const list = await api('k1.manager').get(`${POS}/shifts?unreviewed=true`).expect(200);
      expect(list.body.map((s: { id: string }) => s.id)).toContain(shiftId);
      const reviewed = await api('k1.manager').post(`${POS}/shifts/${shiftId}/review`, { note: 'Short 50, cashier to repay' }).expect(200);
      expect(reviewed.body).toMatchObject({ reviewedBy: 'K1 manager', reviewNote: 'Short 50, cashier to repay' });

      // Shift closed: no more payment codes on it, until a new shift opens (K1, 3 Dec 2026).
      const late = await openCheck('k1.cashier', 'K1-COCKTAIL');
      await add('k1.cashier', late.id, [{ portionId: (await item('K1-COCKTAIL', 'SD-WATER')).portionId, quantity: '1' }]).expect(200);
      const refused = await api('k1.cashier').post(`${POS}/checks/${late.id}/payments`, { tenders: [{ tender: 'mpesa', amount: '120.00', reference: uniqueKey('QLATE') }] }).expect(409);
      expect(refused.body.error).toBe('shift_closed');
      const next = await api('k1.cashier').post(`${POS}/shifts`, { outletCode: 'K1-COCKTAIL', openingFloat: '0.00' }).expect(201);
      await api('k1.cashier').post(`${POS}/checks/${late.id}/payments`, { tenders: [{ tender: 'mpesa', amount: '120.00', reference: uniqueKey('QLATE') }] }).expect(200);
      await api('k1.cashier').post(`${POS}/shifts/${next.body.id}/close`, { countedAmount: '0.00' }).expect(200);

      const owner = await ownerClient();
      try {
        await expect(owner.query(`UPDATE cashier_shifts SET counted_amount = 4450 WHERE id = $1`, [shiftId])).rejects.toThrow(/finalised/);
      } finally {
        await owner.end();
      }
    });
  });

  // ---------------------------------------------------------------------------
  it('tables 1 to 80: an occupied table stays with its waiter, and bar staff and cashiers can still take payment (K1, 17 Dec 2026)', async () => {
    const settings = (body: object) => api('k1.manager').put(`${POS}/outlets/K1-COCKTAIL/settings`, body).expect(200);
    const before = (await api('k1.waiter').get(`${POS}/outlets/K1-COCKTAIL/menu`).expect(200)).body.tables.map((t: { code: string }) => t.code);
    expect((await settings({ tableCount: 80, oneWaiterPerTable: true })).body).toMatchObject({ tableCount: 80, oneWaiterPerTable: true });
    try {
      const menu = (await api('k1.waiter').get(`${POS}/outlets/K1-COCKTAIL/menu`).expect(200)).body;
      expect(menu.tables.map((t: { code: string }) => t.code)).toEqual(Array.from({ length: 80 }, (_, i) => String(i + 1)));
      const at = (n: number) => menu.tables[n - 1].id as string;
      const open = (user: string, n: number, extra: object = {}) =>
        api(user).post(`${POS}/outlets/K1-COCKTAIL/checks`, { serviceType: 'table', tableId: at(n), covers: 2, ...extra });
      const water = [{ portionId: (await item('K1-COCKTAIL', 'SD-WATER')).portionId, quantity: '1' }];

      const barman = (await open('k1.bartender', 7).expect(201)).body;
      const refused = await open('k1.waiter', 7).expect(409);
      expect(refused.body).toMatchObject({ error: 'table_taken', message: 'Table 7 is already served by K1 bartender; choose another table' });
      expect((await add('k1.waiter', barman.id, water).expect(409)).body.error).toBe('table_taken');
      // Already taken on a machine that was offline: the sale is kept.
      const offline = (await open('k1.waiter', 7, { savedOffline: true }).expect(201)).body;

      const mine = (await open('k1.waiter', 8).expect(201)).body;
      await open('k1.waiter', 8).expect(201); // the same waiter may open a second bill there
      await add('k1.waiter', mine.id, water).expect(200);
      expect((await api('k1.waiter').post(`${POS}/checks/${mine.id}/transfer`, { tableId: at(7) }).expect(409)).body.error).toBe('table_taken');
      await add('k1.cashier', mine.id, water).expect(200); // cashiers are not held back
      for (const c of (await api('k1.manager').get(`${POS}/outlets/K1-COCKTAIL/checks`).expect(200)).body as { id: string; tableCode: string | null }[]) {
        if (c.tableCode && ['7', '8'].includes(c.tableCode)) await api('k1.manager').post(`${POS}/checks/${c.id}/void`, { reason: 'Test over', approval: MANAGER }).expect(200);
      }
      expect(offline.tableCode).toBe('7');
    } finally {
      await settings({ oneWaiterPerTable: false });
      const owner = await ownerClient();
      try {
        await owner.query(`UPDATE pos_tables SET is_active = code = ANY ($1) WHERE outlet_id = (SELECT id FROM outlets WHERE code = 'K1-COCKTAIL')`, [before]);
      } finally {
        await owner.end();
      }
    }
  });

  it('where the outlet says so, the first payment opens the shift at zero; after closing it, the next is opened by hand (K1, 17 Dec 2026)', async () => {
    const settings = (autoOpenShift: boolean) => api('k1.manager').put(`${POS}/outlets/K1-COCKTAIL/settings`, { autoOpenShift }).expect(200);
    const bill = async () => {
      const c = await openCheck('k1.bartender', 'K1-COCKTAIL');
      await add('k1.bartender', c.id, [{ portionId: (await item('K1-COCKTAIL', 'SD-WATER')).portionId, quantity: '1' }]).expect(200);
      return c.id as string;
    };
    const pay = (id: string) => api('k1.bartender').post(`${POS}/checks/${id}/payments`, { tenders: [{ tender: 'cash', amount: '120.00' }] });
    expect((await settings(true)).body.autoOpenShift).toBe(true);
    try {
      const [a, b] = [await bill(), await bill()];
      await Promise.all([pay(a).expect(200), pay(b).expect(200)]); // sent at once: still one shift
      const shift = (await api('k1.bartender').get(`${POS}/shifts/current`).expect(200)).body;
      expect(shift.openingFloat).toBe('0.00');
      const closed = await api('k1.bartender').post(`${POS}/shifts/${shift.id}/close`, { countedAmount: '240.00' }).expect(200);
      expect(closed.body).toMatchObject({ expectedAmount: '240.00', variance: '0.00' });

      const late = await bill();
      expect((await pay(late).expect(409)).body.error).toBe('shift_closed');
      const next = await api('k1.bartender').post(`${POS}/shifts`, { outletCode: 'K1-COCKTAIL', openingFloat: '0.00' }).expect(201);
      await pay(late).expect(200);
      await api('k1.bartender').post(`${POS}/shifts/${next.body.id}/close`, { countedAmount: '120.00' }).expect(200);
    } finally {
      await settings(false);
    }
  });

  // ---------------------------------------------------------------------------
  // Small World has the most rooms, so these stays never take rooms the front-desk suite books at K1.
  describe('charge to room (POS-09, BIL-02, BIL-11, BIL-12, AT-02, AT-07, AT-09)', () => {
    const SW = '/api/properties/SW';
    const SWPOS = `${SW}/pos`;
    const SW_MANAGER = { username: 'sw.manager', password: process.env.SEED_PASSWORD! };
    const ack = { method: 'staff_verified', signedName: 'Pos Guest' };

    it('AT-07: part paid by M-PESA, the rest charged to the room as itemised folio lines; revenue counted once', async () => {
      const stay = await checkedInStay();
      const before = (await api('sw.reception').get(`${SW}/folios/${stay.folioId}`).expect(200)).body.balance;

      const tables = (await api('sw.waiter').get(`${SWPOS}/outlets/SW-KITCHEN/menu`).expect(200)).body.tables;
      const c = await openCheck('sw.waiter', 'SW-KITCHEN', { serviceType: 'table', tableId: tables[0].id }, 'SW');
      const res = await add('sw.waiter', c.id, [
        { portionId: (await item('SW-KITCHEN', 'MN-CURRY', 'STD', 'SW')).portionId, quantity: '1', modifierOptionIds: [await modifier('SIDE', 'RICE', 'K1-KOFFEE')] },
        { portionId: (await item('SW-KITCHEN', 'MN-BURGER', 'STD', 'SW')).portionId, quantity: '1', modifierOptionIds: [await modifier('DONENESS', 'MEDIUM', 'K1-KOFFEE')] },
        { portionId: (await item('SW-KITCHEN', 'CF-LATTE', 'STD', 'SW')).portionId, quantity: '1' },
      ], {}, 'SW').expect(200);
      expect(res.body.totals.total).toBe('2670.00'); // 1,250 + 1,100 + 320

      const shift = await api('sw.waiter').post(`${SWPOS}/shifts`, { outletCode: 'SW-KITCHEN', openingFloat: '0.00' }).expect(201);
      await api('sw.waiter').post(`${SWPOS}/checks/${c.id}/payments`, { tenders: [{ tender: 'mpesa', amount: '1000.00', reference: uniqueKey('QAT07') }] }).expect(200);
      await api('sw.waiter').post(`${SWPOS}/shifts/${shift.body.id}/close`, { countedAmount: '0.00' }).expect(200);

      const lookup = await api('sw.waiter').get(`${SWPOS}/in-house?q=Guest${guestSeq}`).expect(200);
      expect(lookup.body[0]).toMatchObject({ stayId: stay.id, eligible: true });
      // The waiter sees room and name only, never identity documents (AT-14 / FD-02).
      expect(Object.keys(lookup.body[0])).not.toContain('identity');

      const charged = await api('sw.waiter')
        .post(`${SWPOS}/checks/${c.id}/room-charge`, { stayId: stay.id, acknowledgement: { method: 'guest_signature', signedName: 'Pos Guest', signature: 'data:image/png;base64,iVBORw0KGgo=' }, approval: SW_MANAGER })
        .expect(200);
      expect(charged.body).toMatchObject({ status: 'closed', settlement: 'room_charge' });
      expect(charged.body.roomCharge).toMatchObject({ amount: '1670.00', signedName: 'Pos Guest' });
      expect(charged.body.roomCharge.folioChargeIds).toHaveLength(3);

      const folio = (await api('sw.reception').get(`${SW}/folios/${stay.folioId}`).expect(200)).body;
      const posCharges = folio.charges.filter((ch: { posCheckId: string | null }) => ch.posCheckId === c.id);
      expect(posCharges).toHaveLength(3);
      expect(posCharges.reduce((a: number, ch: { amount: string }) => a + Number(ch.amount), 0)).toBeCloseTo(1670, 2);
      expect(Number(folio.balance.balance) - Number(before.balance)).toBeCloseTo(1670, 2);

      // Charged once: a second attempt is refused.
      await api('sw.waiter').post(`${SWPOS}/checks/${c.id}/room-charge`, { stayId: stay.id, acknowledgement: ack, approval: SW_MANAGER }).expect(409);

      // Revenue once: the outlet's sales are the check, settled by M-PESA plus the room charge. SAP gets only the
      // M-PESA share now (the room share is invoiced with the folio), and the two shares add up to each line.
      const today = c.businessDate;
      const sales = await api('sw.manager').get(`${SWPOS}/reports/sales?from=${today}&to=${today}&outlet=SW-KITCHEN`).expect(200);
      expect(sales.body.reconciliation.difference).toBe('0.00');
      const owner = await ownerClient();
      try {
        const { rows } = await owner.query(`SELECT event_type, payload FROM integration_outbox WHERE external_ref IN ($1, $2) ORDER BY event_type`, [
          c.number,
          `${c.number}-PAY-MPESA`,
        ]);
        expect(rows.map((r) => r.event_type)).toEqual(['AR_INVOICE', 'INCOMING_PAYMENT']);
        const invoiced = rows[0].payload.lines as Array<{ unitPriceExclTax: string; levy: { amount: string }; quantity: string; description: string }>;
        // Net plus 18% (VAT and levy) is the paid share of each line.
        const gross = (l: { unitPriceExclTax: string }) => Number(l.unitPriceExclTax) * 1.18;
        expect(invoiced.reduce((a, l) => a + gross(l), 0)).toBeCloseTo(1000, 1);
        expect(invoiced.every((l) => l.description.endsWith('(paid part)'))).toBe(true);
        // The bill belongs to a stay, so SAP gets its folio number on the invoice and the receipt.
        expect(rows[0].payload.folioNumber).toMatch(/^SW-FO-\d{6}$/);
        expect(rows[1].payload.folioNumber).toBe(rows[0].payload.folioNumber);
        expect(rows[1].payload).toMatchObject({ transferSum: '1000.00' });
        for (const [i, l] of invoiced.entries()) {
          expect(gross(l) + Number(posCharges[i].amount)).toBeCloseTo(Number(res.body.lines[i].amount), 1);
        }
      } finally {
        await owner.end();
      }
    });

    it('refuses stays with room charges blocked or over their credit limit (BIL-02, AT-02)', async () => {
      const blocked = await checkedInStay({ roomChargeAllowed: false });
      const c = await openCheck('sw.waiter', 'SW-MAINBAR', {}, 'SW');
      await add('sw.waiter', c.id, [{ portionId: (await item('SW-MAINBAR', 'SP-JW-BLACK', 'BTL', 'SW')).portionId, quantity: '1' }], {}, 'SW').expect(200);
      const r1 = await api('sw.waiter').post(`${SWPOS}/checks/${c.id}/room-charge`, { stayId: blocked.id, acknowledgement: ack, approval: SW_MANAGER }).expect(409);
      expect(r1.body.error).toBe('room_charge_blocked');

      const limited = await checkedInStay({ creditLimit: '5000.00' });
      const r2 = await api('sw.waiter').post(`${SWPOS}/checks/${c.id}/room-charge`, { stayId: limited.id, acknowledgement: ack, approval: SW_MANAGER }).expect(409);
      expect(r2.body.error).toBe('credit_limit');
      // A stay that is not at this property is not found (BIL-17).
      await api('sw.waiter').post(`${SWPOS}/checks/${c.id}/room-charge`, { stayId: randomUUID(), acknowledgement: ack, approval: SW_MANAGER }).expect(404);
      await api('sw.waiter').post(`${SWPOS}/checks/${c.id}/void`, { reason: 'Test check', approval: SW_MANAGER }).expect(200);
    });

    it('an open check for the guest blocks checkout (BIL-11)', async () => {
      const stay = await checkedInStay();
      const c = await openCheck('sw.waiter', 'SW-KITCHEN', { serviceType: 'room_service', stayId: stay.id }, 'SW');
      await add('sw.waiter', c.id, [{ portionId: (await item('SW-KITCHEN', 'CF-CHAI', 'STD', 'SW')).portionId, quantity: '1' }], {}, 'SW').expect(200);
      const blocked = await api('sw.reception').post(`${SW}/stays/${stay.id}/check-out`, {}).expect(409);
      expect(blocked.body.error).toBe('open_pos_checks');
      await api('sw.waiter').post(`${SWPOS}/checks/${c.id}/room-charge`, { stayId: stay.id, acknowledgement: ack, approval: SW_MANAGER }).expect(200);
      const due = await api('sw.reception').post(`${SW}/stays/${stay.id}/check-out`, {}).expect(409);
      expect(due.body.error).toBe('balance_not_zero'); // now it is on the bill
    });

    it('a room charge needs a supervisor; one sent to the wrong room moves to the right one (Kahama demo, 25 Nov 2026)', async () => {
      const wrong = await checkedInStay();
      const right = await checkedInStay();
      const c = await openCheck('sw.waiter', 'SW-MAINBAR', {}, 'SW');
      await add('sw.waiter', c.id, [{ portionId: (await item('SW-MAINBAR', 'BR-TUSKER', 'STD', 'SW')).portionId, quantity: '2' }], {}, 'SW').expect(200);
      const denied = await api('sw.waiter').post(`${SWPOS}/checks/${c.id}/room-charge`, { stayId: wrong.id, acknowledgement: ack }).expect(403);
      expect(denied.body.error).toBe('approval_required');
      const charged = await api('sw.waiter').post(`${SWPOS}/checks/${c.id}/room-charge`, { stayId: wrong.id, acknowledgement: ack, approval: SW_MANAGER }).expect(200);
      const amount = charged.body.roomCharge.amount as string;
      const wrongBefore = (await api('sw.reception').get(`${SW}/folios/${wrong.folioId}`).expect(200)).body;

      const move = (body: Record<string, unknown>) => api('sw.waiter').post(`${SWPOS}/checks/${c.id}/room-charge/move`, { acknowledgement: ack, ...body });
      await move({ stayId: right.id }).expect(400); // a reason is required
      await move({ stayId: right.id, reason: 'Wrong room number' }).expect(403);
      expect((await move({ stayId: wrong.id, reason: 'Wrong room number', approval: SW_MANAGER }).expect(409)).body.error).toBe('same_stay');
      const moved = await move({ stayId: right.id, reason: 'Wrong room number', approval: SW_MANAGER }).expect(200);
      expect(moved.body).toMatchObject({ status: 'closed', stayId: right.id, roomCharge: { stayNumber: right.number, moves: 1 } });
      expect(moved.body.roomCharge.folioChargeIds).toHaveLength(1);

      // The wrong folio keeps its charge and gets a linked reversal; the right folio gets the charge.
      const wrongAfter = (await api('sw.reception').get(`${SW}/folios/${wrong.folioId}`).expect(200)).body;
      expect(Number(wrongBefore.balance.balance) - Number(wrongAfter.balance.balance)).toBeCloseTo(Number(amount), 2);
      const rows = wrongAfter.charges.filter((ch: { posCheckId: string | null }) => ch.posCheckId === c.id);
      expect(rows.map((ch: { amount: string }) => Number(ch.amount)).sort()).toEqual([-Number(amount), Number(amount)]);
      const rightFolio = (await api('sw.reception').get(`${SW}/folios/${right.folioId}`).expect(200)).body;
      const onRight = rightFolio.charges.filter((ch: { posCheckId: string | null }) => ch.posCheckId === c.id);
      expect(onRight.reduce((a: number, ch: { amount: string }) => a + Number(ch.amount), 0)).toBeCloseTo(Number(amount), 2);
      // It can move again (back), and a check never charged to a room cannot move.
      await move({ stayId: wrong.id, reason: 'Guest was right after all', approval: SW_MANAGER }).expect(200);
      const plain = await openCheck('sw.waiter', 'SW-MAINBAR', {}, 'SW');
      expect((await api('sw.waiter').post(`${SWPOS}/checks/${plain.id}/room-charge/move`, { stayId: right.id, acknowledgement: ack, reason: 'Test', approval: SW_MANAGER }).expect(409)).body.error).toBe('no_room_charge');
      await api('sw.waiter').post(`${SWPOS}/checks/${plain.id}/void`, { reason: 'Test check', approval: SW_MANAGER }).expect(200);
    });

    it('a room charge is cancelled with a supervisor: the folio gets a reversal and the bill opens again to be paid (K1, 3 Dec 2026)', async () => {
      const stay = await checkedInStay();
      const c = await openCheck('sw.waiter', 'SW-MAINBAR', {}, 'SW');
      await add('sw.waiter', c.id, [{ portionId: (await item('SW-MAINBAR', 'BR-TUSKER', 'STD', 'SW')).portionId, quantity: '2' }], {}, 'SW').expect(200);
      const before = (await api('sw.reception').get(`${SW}/folios/${stay.folioId}`).expect(200)).body.balance.balance;
      const charged = await api('sw.waiter').post(`${SWPOS}/checks/${c.id}/room-charge`, { stayId: stay.id, acknowledgement: ack, approval: SW_MANAGER }).expect(200);
      const amount = charged.body.roomCharge.amount as string;

      const cancel = (body: Record<string, unknown>) => api('sw.waiter').post(`${SWPOS}/checks/${c.id}/room-charge/cancel`, body);
      await cancel({}).expect(400); // a reason is required
      expect((await cancel({ reason: 'Guest pays cash' }).expect(403)).body.error).toBe('approval_required');
      const reopened = await cancel({ reason: 'Guest pays cash', approval: SW_MANAGER }).expect(200);
      expect(reopened.body).toMatchObject({ status: 'open', roomCharge: null });
      expect(reopened.body.totals).toMatchObject({ roomCharged: '0.00', balance: amount });
      const after = (await api('sw.reception').get(`${SW}/folios/${stay.folioId}`).expect(200)).body;
      expect(Number(after.balance.balance)).toBeCloseTo(Number(before), 2);
      const rows = after.charges.filter((ch: { posCheckId: string | null }) => ch.posCheckId === c.id);
      expect(rows.map((ch: { amount: string }) => Number(ch.amount)).sort()).toEqual([-Number(amount), Number(amount)]);

      // Cancelled once: it is not charged to a room again or cancelled twice, it is paid.
      expect((await cancel({ reason: 'Again', approval: SW_MANAGER }).expect(409)).body.error).toBe('no_room_charge');
      expect((await api('sw.waiter').post(`${SWPOS}/checks/${c.id}/room-charge`, { stayId: stay.id, acknowledgement: ack, approval: SW_MANAGER }).expect(409)).body.error).toBe('room_charge_cancelled');
      const shift = await api('sw.waiter').post(`${SWPOS}/shifts`, { outletCode: 'SW-MAINBAR', openingFloat: '0.00' }).expect(201);
      const paid = await api('sw.waiter').post(`${SWPOS}/checks/${c.id}/payments`, { tenders: [{ tender: 'mpesa', amount, reference: uniqueKey('QCX') }] }).expect(200);
      expect(paid.body.status).toBe('closed');
      await api('sw.waiter').post(`${SWPOS}/shifts/${shift.body.id}/close`, { countedAmount: '0.00' }).expect(200);
      expect((await cancel({ reason: 'Paid now', approval: SW_MANAGER }).expect(409)).body.error).toBe('no_room_charge');

      // Every other closed bill stays frozen.
      const owner = await ownerClient();
      try {
        await expect(owner.query(`UPDATE pos_checks SET notes = 'x' WHERE id = $1`, [c.id])).rejects.toThrow(/finalised/);
      } finally {
        await owner.end();
      }
    });

    it('a room charge racing checkout lands on the settled bill or is refused (AT-09)', async () => {
      const stay = await checkedInStay();
      const c = await openCheck('sw.waiter', 'SW-MAINBAR', {}, 'SW');
      await add('sw.waiter', c.id, [{ portionId: (await item('SW-MAINBAR', 'BR-TUSKER', 'STD', 'SW')).portionId, quantity: '1' }], {}, 'SW').expect(200);
      const nights = stay.nights.reduce((a, n) => a + Number(n.amount), 0).toFixed(2);
      const [charge, out] = await Promise.all([
        api('sw.waiter').post(`${SWPOS}/checks/${c.id}/room-charge`, { stayId: stay.id, acknowledgement: ack, approval: SW_MANAGER }),
        api('sw.reception').post(`${SW}/stays/${stay.id}/check-out`, { tenders: [{ tender: 'cash', amount: nights }] }),
      ]);
      const folio = (await api('sw.reception').get(`${SW}/folios/${stay.folioId}`).expect(200)).body;
      if (out.status === 200) {
        expect(charge.status).toBe(409);
        expect(folio.balance.balance).toBe('0.00');
        const still = await api('sw.waiter').get(`${SWPOS}/checks/${c.id}`).expect(200);
        expect(still.body.status).toBe('open'); // nothing hidden: the check is still owed
        await api('sw.waiter').post(`${SWPOS}/checks/${c.id}/void`, { reason: 'Test check', approval: SW_MANAGER }).expect(200);
      } else {
        expect(charge.status).toBe(200);
        expect(['balance_not_zero', 'open_pos_checks']).toContain(out.body.error);
        expect(folio.status).toBe('open');
      }
    });
  });

  // ---------------------------------------------------------------------------
  describe('house accounts (POS-18)', () => {
    it('staff meals go to a house account with approval and are kept out of revenue', async () => {
      const c = await openCheck('k1.cashier', 'K1-KOFFEE');
      await add('k1.cashier', c.id, [{ portionId: (await item('K1-KOFFEE', 'MN-CURRY')).portionId, quantity: '2', modifierOptionIds: [] }]).expect(200);
      const before = (await api('k1.manager').get(`${POS}/reports/sales?from=${c.businessDate}&to=${c.businessDate}&outlet=K1-KOFFEE`).expect(200)).body;

      const denied = await api('k1.cashier').post(`${POS}/checks/${c.id}/house-account`, { houseAccountCode: 'STAFF-MEALS', reason: 'Night shift meals' }).expect(403);
      expect(denied.body.error).toBe('approval_required');
      const res = await api('k1.cashier').post(`${POS}/checks/${c.id}/house-account`, { houseAccountCode: 'STAFF-MEALS', reason: 'Night shift meals', approval: MANAGER }).expect(200);
      expect(res.body).toMatchObject({ status: 'closed', settlement: 'house_account' });

      const after = (await api('k1.manager').get(`${POS}/reports/sales?from=${c.businessDate}&to=${c.businessDate}&outlet=K1-KOFFEE`).expect(200)).body;
      expect(after.netSales).toBe(before.netSales);
      expect(Number(after.houseAccounts.total) - Number(before.houseAccounts.total)).toBeCloseTo(2500, 2);
      const accounts = await api('k1.manager').get(`${POS}/house-accounts`).expect(200);
      expect(accounts.body.find((a: { code: string }) => a.code === 'STAFF-MEALS').usedThisMonth).not.toBe('0.00');
    });
  });

  // ---------------------------------------------------------------------------
  describe('customer KRA PIN on the bill (POS demo 25 Nov, points 15 to 17)', () => {
    it('puts the customer on the bill, saves them and finds them again by name, phone or PIN', async () => {
      const check = await openCheck('k1.waiter', 'K1-COCKTAIL');
      await add('k1.waiter', check.id, [{ portionId: (await item('K1-COCKTAIL', 'SD-SODA')).portionId, quantity: '1' }]).expect(200);
      const first = await api('k1.waiter').post(`${POS}/checks/${check.id}/print`).expect(200);
      expect(first.body.html).not.toContain('Customer');

      const bad = await api('k1.waiter').post(`${POS}/checks/${check.id}/customer`, { name: 'Acme Traders', kraPin: '12345' }).expect(400);
      expect(JSON.stringify(bad.body)).toContain('KRA PIN');

      const set = await api('k1.waiter')
        .post(`${POS}/checks/${check.id}/customer`, { name: 'Acme Traders Ltd', kraPin: 'p051234567q', phone: '0722 123456', save: true })
        .expect(200);
      expect(set.body.customer).toMatchObject({ name: 'Acme Traders Ltd', kraPin: 'P051234567Q', phone: '+254722123456' });
      const customerId = set.body.customer.id;
      expect(customerId).toBeTruthy();

      // Adding the customer makes it an updated bill: no reprint approval.
      const second = await api('k1.waiter').post(`${POS}/checks/${check.id}/print`).expect(200);
      expect(second.body.changed).toBe(true);
      expect(second.body.html).toContain('KRA PIN P051234567Q');
      expect(second.body.html).toContain('Customer Acme Traders Ltd');

      for (const q of ['acme', 'P05123', '0722123456', '722123']) {
        const found = await api('k1.waiter').get(`${POS}/customers?q=${encodeURIComponent(q)}`).expect(200);
        expect(found.body.map((c: { id: string }) => c.id)).toContain(customerId);
      }
      expect((await api('k1.waiter').get(`${POS}/customers?q=a`).expect(200)).body).toEqual([]);

      // Saved customers are shared by the group: found at Kahama too, and picked by id.
      const km = await api('km.waiter').get('/api/properties/KM/pos/customers?q=acme').expect(200);
      expect(km.body[0].id).toBe(customerId);
      const other = await openCheck('k1.waiter', 'K1-COCKTAIL');
      const picked = await api('k1.waiter').post(`${POS}/checks/${other.id}/customer`, { customerId }).expect(200);
      expect(picked.body.customer).toMatchObject({ id: customerId, kraPin: 'P051234567Q' });

      // The same PIN saved again updates that customer rather than adding a second one.
      const again = await api('k1.waiter')
        .post(`${POS}/checks/${other.id}/customer`, { name: 'Acme Traders Limited', kraPin: 'P051234567Q', save: true })
        .expect(200);
      expect(again.body.customer.id).toBe(customerId);

      // Details typed for this bill only are not saved.
      const once = await api('k1.waiter').post(`${POS}/checks/${other.id}/customer`, { name: 'Walk-in Ltd', kraPin: 'A111111111B' }).expect(200);
      expect(once.body.customer).toMatchObject({ id: null, name: 'Walk-in Ltd' });
      expect((await api('k1.waiter').get(`${POS}/customers?q=A111111111B`).expect(200)).body).toEqual([]);

      const cleared = await api('k1.waiter').post(`${POS}/checks/${other.id}/customer`, { clear: true }).expect(200);
      expect(cleared.body.customer).toBeNull();
      const events = await api('k1.waiter').get(`${POS}/checks/${other.id}/events`).expect(200);
      expect(events.body.map((e: { event: string }) => e.event)).toEqual(expect.arrayContaining(['customer_set', 'customer_cleared']));

      // Corrections to saved customers are for managers.
      await api('k1.waiter').put(`${POS}/customers/${customerId}`, { phone: '+254733000111' }).expect(403);
      const fixed = await api('k1.manager').put(`${POS}/customers/${customerId}`, { phone: '+254733000111' }).expect(200);
      expect(fixed.body).toMatchObject({ name: 'Acme Traders Limited', phone: '+254733000111' });
      // The bill already set keeps the details it had.
      expect((await api('k1.waiter').get(`${POS}/checks/${check.id}`).expect(200)).body.customer.phone).toBe('+254722123456');
    });
  });

  describe('offline capture (OPS-05)', () => {
    it('keeps device-generated check and line ids; a replay is idempotent and a clash is refused', async () => {
      const id = randomUUID();
      const lineId = randomUUID();
      const key = uniqueKey('offline');
      const body = { id, serviceType: 'counter', deviceId: 'tab-k1-01', clientOpenedAt: new Date(Date.now() - 60_000).toISOString() };
      const first = await api('k1.waiter').post(`${POS}/outlets/K1-COCKTAIL/checks`, body, key).expect(201);
      expect(first.body.id).toBe(id);
      const replay = await api('k1.waiter').post(`${POS}/outlets/K1-COCKTAIL/checks`, body, key).expect(201);
      expect(replay.body.number).toBe(first.body.number);
      const clash = await api('k1.waiter').post(`${POS}/outlets/K1-COCKTAIL/checks`, body).expect(409);
      expect(clash.body.error).toBe('duplicate');

      const added = await add('k1.waiter', id, [{ id: lineId, portionId: (await item('K1-COCKTAIL', 'SD-SODA')).portionId, quantity: '1' }]).expect(200);
      expect(added.body.lines[0].id).toBe(lineId);
      await api('k1.waiter').post(`${POS}/checks/${id}/void`, { reason: 'Test check', approval: MANAGER }).expect(200);
    });
  });

  // ---------------------------------------------------------------------------
  describe('property isolation (AT-18, AT-04)', () => {
    it('staff of one property cannot see or sell at another', async () => {
      const c = await openCheck('k1.waiter', 'K1-COCKTAIL');
      await api('km.waiter').get(`${POS}/checks/${c.id}`).expect(403);
      await api('km.waiter').get('/api/properties/KM/pos/checks/' + c.id).expect(404);
      await api('km.waiter').post('/api/properties/KM/pos/outlets/K1-COCKTAIL/checks', { serviceType: 'counter' }).expect(404);
      await api('k1.waiter').post(`${POS}/checks/${c.id}/void`, { reason: 'Test check', approval: MANAGER }).expect(200);
    });

    it('at Kahama bars, counter sales and bar tabs are for the bar staff; waiters keep tables and takeaway (Kahama demo, 25 Nov 2026)', async () => {
      const KMPOS = '/api/properties/KM/pos';
      await api('owner').put(`${KMPOS}/outlets/KM-SHISHA/settings`, { liquorHours: ALL_DAY }).expect(200);
      const refused = await api('km.waiter').post(`${KMPOS}/outlets/KM-SHISHA/checks`, { serviceType: 'counter', tabName: 'Brian' }).expect(409);
      expect(refused.body.error).toBe('counter_staff_only');
      const menu = (await api('km.waiter').get(`${KMPOS}/outlets/KM-SHISHA/menu`).expect(200)).body;
      expect(menu.outlet.counterStaffOnly).toBe(true);
      const tab = (await api('km.bartender').post(`${KMPOS}/outlets/KM-SHISHA/checks`, { serviceType: 'counter', tabName: 'Brian' }).expect(201)).body;
      const takeaway = (await api('km.waiter').post(`${KMPOS}/outlets/KM-SHISHA/checks`, { serviceType: 'takeaway' }).expect(201)).body;
      // Counter-only outlets (pool bar, shop) are not affected, and a manager can switch the rule off per outlet.
      const pool = (await api('km.waiter').post(`${KMPOS}/outlets/KM-POOL/checks`, { serviceType: 'counter' }).expect(201)).body;
      const changed = await api('km.manager').put(`${KMPOS}/outlets/KM-SHISHA/settings`, { counterStaffOnly: false }).expect(200);
      expect(changed.body.counterStaffOnly).toBe(false);
      const now = (await api('km.waiter').post(`${KMPOS}/outlets/KM-SHISHA/checks`, { serviceType: 'counter' }).expect(201)).body;
      await api('km.manager').put(`${KMPOS}/outlets/KM-SHISHA/settings`, { counterStaffOnly: true }).expect(200);
      for (const c of [tab, takeaway, pool, now]) {
        await api('km.manager').post(`${KMPOS}/checks/${c.id}/void`, { reason: 'Test check' }).expect(200);
      }
    });
  });

  // ---------------------------------------------------------------------------
  describe('POS day close and the property business day (Small World)', () => {
    const SW = '/api/properties/SW';

    it('closing the outlet day waits for open checks; the property close waits for outlet days; empty days close themselves', async () => {
      const today = (await api('owner').get(SW).expect(200)).body.currentBusinessDate;
      const c = await openCheck('sw.waiter', 'SW-MAINBAR', {}, 'SW');
      expect(c.businessDate).toBe(today);
      // An outlet day that saw nothing (opened and left empty) closes itself with the property.
      const shop = await api('sw.manager').post(`${SW}/pos/shifts`, { outletCode: 'SW-SHOP', openingFloat: '0.00' }).expect(201);
      await api('sw.manager').post(`${SW}/pos/shifts/${shop.body.id}/close`, { countedAmount: '0.00' }).expect(200);
      await add('sw.waiter', c.id, [{ portionId: (await item('SW-MAINBAR', 'BR-WHITECAP', 'STD', 'SW')).portionId, quantity: '2' }], {}, 'SW').expect(200);

      await api('sw.waiter').post(`${SW}/pos/outlets/SW-MAINBAR/close-day`, { businessDate: today }).expect(403);
      const open = await api('sw.manager').post(`${SW}/pos/outlets/SW-MAINBAR/close-day`, { businessDate: today }).expect(409);
      expect(open.body).toMatchObject({ error: 'open_checks', checks: [c.number] });
      const prop = await api('sw.manager').post(`${SW}/front-desk/close-day`, { businessDate: today }).expect(409);
      expect(prop.body.error).toBe('outlet_days_open');

      const bar = await api('sw.waiter').post(`${SW}/pos/shifts`, { outletCode: 'SW-MAINBAR', openingFloat: '0.00' }).expect(201);
      await api('sw.waiter').post(`${SW}/pos/checks/${c.id}/payments`, { tenders: [{ tender: 'card', amount: '700.00', reference: uniqueKey('AUTH') }] }, uniqueKey(), ).expect(200);
      await api('sw.waiter').post(`${SW}/pos/shifts/${bar.body.id}/close`, { countedAmount: '0.00' }).expect(200);
      const z = await api('sw.manager').post(`${SW}/pos/outlets/SW-MAINBAR/close-day`, { businessDate: today }).expect(200);
      expect(z.body.totals).toMatchObject({ reconciliation: { difference: '0.00' } });
      expect(z.body.totals.settlements.payments).toEqual(expect.arrayContaining([{ tender: 'card', amount: '700.00', count: 1 }]));

      // The shop's day has a closed shift, so a manager closes it too; then the property day closes.
      await api('sw.manager').post(`${SW}/pos/outlets/SW-SHOP/close-day`, { businessDate: today }).expect(200);
      await api('sw.manager').post(`${SW}/pos/outlets/SW-KITCHEN/close-day`, { businessDate: today }).expect(200); // room-charge tests above
      const closed = await api('sw.manager').post(`${SW}/front-desk/close-day`, { businessDate: today }).expect(200);
      expect(closed.body.businessDate).toBe(addDays(today, 1));

      const print = await api('sw.manager').get(`${SW}/pos/days/${z.body.dayId}/print`).expect(200);
      expect(print.text).toContain('Z REPORT');
      expect(print.text).toContain('Card (1)');
      const owner = await ownerClient();
      try {
        await expect(owner.query(`UPDATE pos_outlet_days SET totals = '{}' WHERE id = $1`, [z.body.dayId])).rejects.toThrow(/finalised/);
      } finally {
        await owner.end();
      }

      // The next check opens the next trading day.
      const next = await openCheck('sw.waiter', 'SW-MAINBAR', {}, 'SW');
      expect(next.businessDate).toBe(addDays(today, 1));
      await api('sw.waiter').post(`${SW}/pos/checks/${next.id}/void`, { reason: 'Test check', approval: { username: 'sw.manager', password: process.env.SEED_PASSWORD } }).expect(200);
      const nextDay = await api('sw.manager').post(`${SW}/pos/outlets/SW-MAINBAR/close-day`, { businessDate: addDays(today, 1) }).expect(200);
      expect(nextDay.body.totals.checks).toMatchObject({ closed: 0, void: 1 });
    });
  });
});
