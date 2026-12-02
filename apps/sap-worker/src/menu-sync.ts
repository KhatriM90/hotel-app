import type { ServiceLayerClient } from './service-layer-client';
import type { Logger } from './worker';

export interface MenuConfig {
  property: string;
  priceList: number;
  groups: Array<{ name: string; dishesOnly: boolean }>;
}

export interface MenuItem {
  code: string;
  name: string;
  group: string;
  netPrice: string;
}

export interface MenuCloud {
  menuConfig(): Promise<MenuConfig[]>;
  sendMenu(property: string, items: MenuItem[]): Promise<Record<string, number>>;
}

interface SapItem {
  ItemCode: string;
  ItemName: string | null;
  ItemsGroupCode: number;
  InventoryItem: string;
  SalesVATGroup: string | null;
  ItemPrices?: Array<{ PriceList: number; Price: number | null }>;
}

/** VAT groups the app can sell. 14% (O4) items are sold at 16% (Manish Khatri, 2 Dec 2026); exempt items are left out. */
const SOLD_AT_STANDARD_VAT = new Set(['O1', 'O4']);

/** Sellable items of one property, from its groups and price list. Item codes start with the property code. */
export async function readMenu(sl: Pick<ServiceLayerClient, 'list'>, cfg: MenuConfig): Promise<MenuItem[]> {
  const groups = await sl.list<{ Number: number; GroupName: string }>('ItemGroups?$select=Number,GroupName&$orderby=Number');
  const wanted = new Map(
    groups.flatMap((g) => {
      const c = cfg.groups.find((x) => x.name === g.GroupName.trim());
      return c ? [[g.Number, c] as const] : [];
    }),
  );
  const filter = encodeURIComponent(`startswith(ItemCode,'${cfg.property}-') and SalesItem eq 'tYES' and Valid eq 'tYES' and Frozen eq 'tNO'`);
  const items = await sl.list<SapItem>(
    `Items?$select=ItemCode,ItemName,ItemsGroupCode,InventoryItem,SalesVATGroup,ItemPrices&$filter=${filter}&$orderby=ItemCode`,
  );
  return items.flatMap((i) => {
    const group = wanted.get(i.ItemsGroupCode);
    const price = i.ItemPrices?.find((p) => p.PriceList === cfg.priceList)?.Price ?? 0;
    const name = (i.ItemName ?? '').trim().slice(0, 120);
    // SAP allows an item without a name; it cannot be shown on a menu and must not block the rest.
    if (!group || !name || !(price > 0) || !SOLD_AT_STANDARD_VAT.has(i.SalesVATGroup ?? '')) return [];
    if (group.dishesOnly && i.InventoryItem === 'tYES') return [];
    return [{ code: i.ItemCode, name, group: group.name, netPrice: price.toFixed(4) }];
  });
}

/** Sends the menu every few minutes. A failure is logged and never stops SAP postings. */
export class MenuSync {
  private nextAt = 0;

  constructor(
    private readonly sl: Pick<ServiceLayerClient, 'list'>,
    private readonly cloud: MenuCloud,
    private readonly everyMs: number,
    private readonly log: Logger,
  ) {}

  async tick(now = Date.now()): Promise<void> {
    if (this.everyMs <= 0 || now < this.nextAt) return;
    this.nextAt = now + this.everyMs;
    try {
      for (const cfg of await this.cloud.menuConfig()) {
        try {
          const items = await readMenu(this.sl, cfg);
          const result = await this.cloud.sendMenu(cfg.property, items);
          this.log.info('menu synced from SAP', { property: cfg.property, ...result });
        } catch (err) {
          this.log.warn('menu sync failed', { property: cfg.property, error: (err as Error).message });
        }
      }
    } catch (err) {
      this.log.warn('menu sync failed', { error: (err as Error).message });
    }
  }
}
