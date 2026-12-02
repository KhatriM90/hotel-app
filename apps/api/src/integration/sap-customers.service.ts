import { ConflictException, Injectable } from '@nestjs/common';
import { DbService } from '../db/db.service';
import { SYSTEM_SCOPE } from '../db/request-context';
import { normalisePhone } from '../pos/customers.service';

export interface SapCustomer {
  code: string;
  name: string;
  kraPin?: string | null;
  phone?: string | null;
}

/** Copies SAP customers into the POS customer search, in parts; the last part retires those no longer sent. */
@Injectable()
export class SapCustomersService {
  constructor(private readonly db: DbService) {}

  async sync(input: { startedAt: string; customers: SapCustomer[]; last: boolean }) {
    return this.db.tx(async (q) => {
      const rows = new Map<string, { code: string; name: string; pin: string | null; phone: string | null }>();
      let skipped = 0;
      for (const c of input.customers) {
        const name = c.name.trim().slice(0, 120);
        if (name.length < 2 || !/^[A-Za-z0-9_.-]{1,15}$/.test(c.code)) {
          skipped++;
          continue;
        }
        // Anything in SAP that is not a real PIN or phone number is left out, not copied wrong.
        const pin = (c.kraPin ?? '').replace(/\s/g, '').toUpperCase();
        const phone = normalisePhone(c.phone) ?? '';
        rows.set(c.code, {
          code: c.code,
          name,
          pin: /^[A-Z][0-9]{9}[A-Z]$/.test(pin) ? pin : null,
          phone: /^\+?[0-9]{7,15}$/.test(phone) ? phone : null,
        });
      }
      const list = [...rows.values()];
      await q.query(
        `INSERT INTO pos_customers (name, kra_pin, phone, sap_card_code, sap_synced_at)
         SELECT x.name, x.pin, x.phone, x.code, $2 FROM jsonb_to_recordset($1::jsonb) AS x(code text, name text, pin text, phone text)
         ON CONFLICT (sap_card_code) WHERE sap_card_code IS NOT NULL
         DO UPDATE SET name = EXCLUDED.name, kra_pin = EXCLUDED.kra_pin, phone = EXCLUDED.phone,
                       sap_synced_at = EXCLUDED.sap_synced_at, is_active = true`,
        [JSON.stringify(list), input.startedAt],
      );
      let retired = 0;
      if (input.last) {
        const { rows: [n] } = await q.query<{ fresh: number; active: number }>(
          `SELECT count(*) FILTER (WHERE sap_synced_at = $1)::int AS fresh, count(*)::int AS active
             FROM pos_customers WHERE sap_card_code IS NOT NULL AND is_active`,
          [input.startedAt],
        );
        // A short read from SAP must not hide most customers.
        if (n.fresh * 2 < n.active) {
          throw new ConflictException(`SAP sent ${n.fresh} customers against ${n.active} known; none were retired`);
        }
        ({ rowCount: retired = 0 } = (await q.query(
          'UPDATE pos_customers SET is_active = false WHERE sap_card_code IS NOT NULL AND is_active AND sap_synced_at <> $1',
          [input.startedAt],
        )) as { rowCount: number });
      }
      return { customers: list.length, withPin: list.filter((c) => c.pin).length, withPhone: list.filter((c) => c.phone).length, skipped, retired };
    }, SYSTEM_SCOPE);
  }
}
