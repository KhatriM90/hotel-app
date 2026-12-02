import { describe, expect, it } from 'vitest';
import { CustomerSync, readCustomers } from './customer-sync';

const bp = (CardCode: string, CardName: string | null, over: Record<string, unknown> = {}) => ({
  CardCode, CardName, FederalTaxID: null, Phone1: null, Cellular: null, ...over,
});
const sl = (rows: unknown[]) => ({ list: async () => rows as never[] });

describe('customers from SAP', () => {
  it('leaves out outlet accounts and unnamed customers, and prefers the mobile number', async () => {
    const out = await readCustomers(
      sl([
        bp('C0005', 'PSH_MAIN KITCHEN'),
        bp('C0100', 'SWCC_MAIN BAR'),
        bp('C0101', 'KHM_COCKTAIL BAR'),
        bp('C0102', null),
        bp('C0200', ' Acme Ltd ', { FederalTaxID: 'P051234567X', Phone1: '020 1234567', Cellular: '0712 345678' }),
        bp('C0201', 'Jane', { Phone1: '020 7654321' }),
      ]),
    );
    expect(out).toEqual([
      { code: 'C0200', name: 'Acme Ltd', kraPin: 'P051234567X', phone: '0712 345678' },
      { code: 'C0201', name: 'Jane', kraPin: null, phone: '020 7654321' },
    ]);
  });

  it('sends in parts under one token, marks only the last, and a failure never throws', async () => {
    const sent: Array<[string, number, boolean]> = [];
    const warnings: string[] = [];
    const log = { info: () => undefined, warn: (m: string) => void warnings.push(m), error: () => undefined };
    const cloud = { sendCustomers: async (t: string, c: unknown[], last: boolean) => (sent.push([t, c.length, last]), { customers: c.length }) };
    const many = Array.from({ length: 4001 }, (_, i) => bp(`C${i}`, `Customer ${i}`));
    const sync = new CustomerSync(sl(many), cloud, 3_600_000, log);
    await sync.tick(1_000);
    await sync.tick(2_000);
    expect(sent.map(([, n, last]) => [n, last])).toEqual([[2000, false], [2000, false], [1, true]]);
    expect(new Set(sent.map(([t]) => t)).size).toBe(1);
    await new CustomerSync({ list: async () => { throw new Error('SAP down'); } }, cloud, 1000, log).tick(1_000);
    expect(warnings).toEqual(['customer sync failed']);
  });
});
