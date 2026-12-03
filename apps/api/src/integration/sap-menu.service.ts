import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { AuditService } from '../audit/audit.service';
import { DbService } from '../db/db.service';
import { SYSTEM_SCOPE } from '../db/request-context';

export interface SapMenuItem {
  code: string;
  name: string;
  group: string;
  /** Net price from the property's SAP price list, as a decimal string. */
  netPrice: string;
}

/**
 * Menu price from a net SAP price: VAT and levy added, then a round amount
 * (Manish Khatri, 2 Dec 2026). A price already on a multiple of 5 (give or take
 * SAP's cent rounding) stays there, e.g. 125; anything else goes to the nearest
 * 10. Null when it rounds to nothing (SAP prices some drinks per millilitre).
 */
export function posPrice(net: string, taxPercent: string): string | null {
  const scaled = (v: string) => {
    const [i, d = ''] = v.split('.');
    return BigInt(i + d.padEnd(4, '0').slice(0, 4));
  };
  // net × (100 + tax) / 100, in units of 10^-10 shillings.
  const gross = scaled(net) * (scaled('100') + scaled(taxPercent));
  const unit = 10_000_000_000n;
  const nearest = (step: bigint) => ((gross * 2n + step * unit) / (step * unit * 2n)) * step;
  const five = nearest(5n);
  const off = gross > five * unit ? gross - five * unit : five * unit - gross;
  const rounded = off * 100n <= unit * 12n ? five : nearest(10n);
  return rounded > 0n ? `${rounded}.00` : null;
}

/** Builds outlet menus from the items the HQ worker read in SAP. */
@Injectable()
export class SapMenuService {
  constructor(
    private readonly db: DbService,
    private readonly audit: AuditService,
  ) {}

  /** What the worker should read: one entry per property with a SAP price list. */
  async config() {
    return this.db.tx(async (q) => {
      const { rows } = await q.query(
        `SELECT p.code AS property, p.sap_price_list AS "priceList",
                (SELECT json_agg(json_build_object('name', g.group_name, 'dishesOnly', g.dishes_only) ORDER BY g.group_name)
                   FROM sap_menu_groups g WHERE g.group_name IN (SELECT s.group_name FROM outlet_sap_groups s WHERE s.property_id = p.id)) AS groups
           FROM properties p
          WHERE p.is_active AND p.sap_price_list IS NOT NULL AND EXISTS (SELECT 1 FROM outlet_sap_groups s WHERE s.property_id = p.id)
          ORDER BY p.code`,
      );
      return { menus: rows };
    }, SYSTEM_SCOPE);
  }

  /** Full list for one property: adds, updates and retires its SAP-managed items. Staff's own "unavailable" marks are kept. */
  async sync(propertyCode: string, items: SapMenuItem[]) {
    return this.db.tx(async (q) => {
      const { rows: [p] } = await q.query<{ id: string }>(
        'SELECT id FROM properties WHERE code = $1 AND sap_price_list IS NOT NULL FOR NO KEY UPDATE',
        [propertyCode],
      );
      if (!p) throw new NotFoundException(`Property ${propertyCode} does not take its menu from SAP`);

      const { rows: groups } = await q.query<{ name: string; chargeCode: string; percent: string }>(
        `SELECT g.group_name AS name, g.charge_code AS "chargeCode",
                (SELECT coalesce(sum(t.rate_percent), 0)::numeric(9,4)::text FROM charge_codes c CROSS JOIN LATERAL unnest(c.tax_codes) AS u(code)
                   JOIN tax_codes t ON t.sap_code = u.code AND t.is_active WHERE c.code = g.charge_code) AS percent
           FROM sap_menu_groups g`,
      );
      const byGroup = new Map(groups.map((g) => [g.name, g]));
      const prefix = `${propertyCode}-`;
      const menu = new Map<string, { code: string; name: string; group: string; price: string }>();
      let skipped = 0;
      for (const i of items) {
        const g = byGroup.get(i.group);
        const price = g ? posPrice(i.netPrice, g.percent) : null;
        if (!g || !price || !i.code.startsWith(prefix) || !/^[A-Z0-9-]{2,24}$/.test(i.code)) {
          skipped++;
          continue;
        }
        menu.set(i.code, { code: i.code, name: i.name, group: i.group, price });
      }

      // A short read from SAP must not empty a working menu.
      const { rows: [now] } = await q.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM menu_items WHERE sap_managed AND is_active AND starts_with(code, $1)`,
        [prefix],
      );
      if (menu.size === 0 || menu.size * 2 < now.n) {
        throw new ConflictException(`SAP sent ${menu.size} items for ${propertyCode}, against ${now.n} on the menu now; nothing was changed`);
      }

      const json = JSON.stringify([...menu.values()]);
      const src = `jsonb_to_recordset($1::jsonb) AS x(code text, name text, "group" text, price numeric)`;
      const { rowCount: written } = await q.query(
        `INSERT INTO menu_items AS m (code, name, category_id, charge_code, is_alcohol, sap_item_code, sap_managed)
         SELECT x.code, x.name, mc.id, g.charge_code, g.is_alcohol, x.code, true
           FROM ${src} JOIN sap_menu_groups g ON g.group_name = x."group" JOIN menu_categories mc ON mc.code = g.category_code
         ON CONFLICT (code) DO UPDATE SET name = EXCLUDED.name, category_id = EXCLUDED.category_id, charge_code = EXCLUDED.charge_code,
                is_alcohol = EXCLUDED.is_alcohol, is_active = true
          WHERE m.sap_managed AND (m.name, m.category_id, m.charge_code, m.is_alcohol, m.is_active)
                IS DISTINCT FROM (EXCLUDED.name, EXCLUDED.category_id, EXCLUDED.charge_code, EXCLUDED.is_alcohol, true)`,
        [json],
      );
      await q.query(
        `INSERT INTO menu_item_portions (item_id, code, name, sort_order)
         SELECT m.id, 'STD', '', 0 FROM ${src} JOIN menu_items m ON m.code = x.code AND m.sap_managed
          ON CONFLICT (item_id, code) DO NOTHING`,
        [json],
      );
      // Preparation (Dry/Choma/Wet) or serving (Cold/Warm) choice, from the item group.
      await q.query(
        `INSERT INTO menu_item_modifier_groups (item_id, group_id, sort_order)
         SELECT m.id, mg.id, 0 FROM ${src} JOIN menu_items m ON m.code = x.code AND m.sap_managed
           JOIN sap_menu_groups g ON g.group_name = x."group" JOIN modifier_groups mg ON mg.code = g.modifier_group_code
          ON CONFLICT DO NOTHING`,
        [json],
      );
      const { rowCount: priced } = await q.query(
        `INSERT INTO outlet_menu_prices AS mp (property_id, outlet_id, item_id, portion_id, price)
         SELECT s.property_id, s.outlet_id, m.id, pt.id, x.price
           FROM ${src} JOIN menu_items m ON m.code = x.code AND m.sap_managed
           JOIN menu_item_portions pt ON pt.item_id = m.id AND pt.code = 'STD'
           JOIN outlet_sap_groups s ON s.group_name = x."group" AND s.property_id = $2
         ON CONFLICT (outlet_id, portion_id) DO UPDATE SET price = EXCLUDED.price WHERE mp.price <> EXCLUDED.price`,
        [json, p.id],
      );
      const { rowCount: retired } = await q.query(
        `UPDATE menu_items SET is_active = false
          WHERE sap_managed AND is_active AND starts_with(code, $2) AND code NOT IN (SELECT x.code FROM ${src})`,
        [json, prefix],
      );
      const result = { items: menu.size, written: written ?? 0, priced: priced ?? 0, retired: retired ?? 0, skipped };
      if (result.written || result.priced || result.retired) {
        await this.audit.record({ action: 'integration.menu_sync', entityType: 'property', entityId: p.id, propertyId: p.id, newValues: result });
      }
      return result;
    }, SYSTEM_SCOPE);
  }
}
