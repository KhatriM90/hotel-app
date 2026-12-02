import { describe, expect, it } from 'vitest';
import { MenuSync, readMenu } from './menu-sync';

const cfg = { property: 'K1', priceList: 1, groups: [{ name: 'BEERS', dishesOnly: false }, { name: 'MEAT', dishesOnly: true }] };
const item = (ItemCode: string, ItemsGroupCode: number, over: Record<string, unknown> = {}) => ({
  ItemCode, ItemName: ItemCode, ItemsGroupCode, InventoryItem: 'tYES', SalesVATGroup: 'O1', ItemPrices: [{ PriceList: 1, Price: 317.8 }], ...over,
});
const fake = (items: unknown[]) => ({
  list: async (path: string) =>
    (path.startsWith('ItemGroups') ? [{ Number: 1, GroupName: 'BEERS' }, { Number: 2, GroupName: 'MEAT' }, { Number: 3, GroupName: 'KITCHEN INGREDIENTS' }] : items) as never[],
});

describe('menu from SAP', () => {
  it('keeps only priced, taxable items of the configured groups, without raw meat', async () => {
    const menu = await readMenu(
      fake([
        item('K1-BR0001', 1),
        item('K1-BR0002', 1, { SalesVATGroup: 'O4' }), // 14% sold at 16%
        item('K1-BR0003', 1, { SalesVATGroup: 'X0' }),
        item('K1-BR0004', 1, { ItemPrices: [{ PriceList: 2, Price: 100 }] }),
        item('K1-KT0035', 2),
        item('K1-RS0013', 2, { InventoryItem: 'tNO' }),
        item('K1-KT0060', 3),
        item('K1-BR0005', 1, { ItemName: ' ' }),
        item('K1-BR0006', 1, { ItemName: null }),
      ]),
      cfg,
    );
    expect(menu.map((m) => m.code)).toEqual(['K1-BR0001', 'K1-BR0002', 'K1-RS0013']);
    expect(menu[0]).toMatchObject({ group: 'BEERS', netPrice: '317.8000' });
  });

  it('runs on its interval, and a failure never throws', async () => {
    let sent = 0;
    const warnings: string[] = [];
    const log = { info: () => undefined, warn: (m: string) => void warnings.push(m), error: () => undefined };
    const cloud = { menuConfig: async () => [cfg], sendMenu: async () => ((sent += 1), {}) };
    const sync = new MenuSync(fake([item('K1-BR0001', 1)]), cloud, 60_000, log);
    await sync.tick(1_000_000);
    await sync.tick(1_030_000);
    await sync.tick(1_061_000);
    expect(sent).toBe(2);
    const broken = new MenuSync({ list: async () => { throw new Error('SAP down'); } }, cloud, 60_000, log);
    await broken.tick(1_000_000);
    expect(warnings).toEqual(['menu sync failed']);
  });
});
