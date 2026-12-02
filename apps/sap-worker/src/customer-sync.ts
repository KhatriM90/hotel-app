import type { ServiceLayerClient } from './service-layer-client';
import type { Logger } from './worker';

export interface SapCustomer {
  code: string;
  name: string;
  kraPin: string | null;
  phone: string | null;
}

export interface CustomerCloud {
  sendCustomers(startedAt: string, customers: SapCustomer[], last: boolean): Promise<Record<string, number>>;
}

interface Partner {
  CardCode: string;
  CardName: string | null;
  FederalTaxID: string | null;
  Phone1: string | null;
  Cellular: string | null;
}

const PART = 2000;
/** The outlets' own walk-in accounts (PSH_MAIN KITCHEN, SWCC_…, KHM_…) are not guests. */
const OUTLET_ACCOUNT = /^(PSH|SWCC|KHM)[_ ]/i;

/** Active SAP customers, without the outlet accounts: code, name, KRA PIN and phone only. */
export async function readCustomers(sl: Pick<ServiceLayerClient, 'list'>): Promise<SapCustomer[]> {
  const filter = encodeURIComponent("CardType eq 'cCustomer' and Frozen eq 'tNO'");
  const rows = await sl.list<Partner>(`BusinessPartners?$select=CardCode,CardName,FederalTaxID,Phone1,Cellular&$filter=${filter}&$orderby=CardCode`);
  return rows.flatMap((b) => {
    const name = (b.CardName ?? '').trim();
    if (name.length < 2 || OUTLET_ACCOUNT.test(name)) return [];
    const text = (v: string | null, max: number) => (v ?? '').trim().slice(0, max) || null;
    return [{ code: b.CardCode, name: name.slice(0, 120), kraPin: text(b.FederalTaxID, 40), phone: text(b.Cellular, 40) ?? text(b.Phone1, 40) }];
  });
}

/** Refreshes the POS customer search. A failure is logged and never stops SAP postings. */
export class CustomerSync {
  private nextAt = 0;

  constructor(
    private readonly sl: Pick<ServiceLayerClient, 'list'>,
    private readonly cloud: CustomerCloud,
    private readonly everyMs: number,
    private readonly log: Logger,
  ) {}

  async tick(now = Date.now()): Promise<void> {
    if (this.everyMs <= 0 || now < this.nextAt) return;
    this.nextAt = now + this.everyMs;
    try {
      const all = await readCustomers(this.sl);
      const startedAt = new Date(now).toISOString();
      const total: Record<string, number> = {};
      for (let i = 0; i < Math.max(all.length, 1); i += PART) {
        const r = await this.cloud.sendCustomers(startedAt, all.slice(i, i + PART), i + PART >= all.length);
        for (const [k, v] of Object.entries(r)) total[k] = (total[k] ?? 0) + v;
      }
      this.log.info('customers synced from SAP', total);
    } catch (err) {
      this.log.warn('customer sync failed', { error: (err as Error).message });
    }
  }
}
