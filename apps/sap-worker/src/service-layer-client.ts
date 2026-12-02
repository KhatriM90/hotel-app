/**
 * Minimal SAP Business One Service Layer client (OData v4, /b1s/v2).
 * Credentials stay on the HQ worker (brief §12 "Keep SAP credentials on the backend").
 * For SAP's self-signed certificate, trust it with NODE_EXTRA_CA_CERTS rather
 * than disabling TLS verification.
 */

export class SapError extends Error {
  constructor(
    message: string,
    readonly status: number | null,
    readonly sapCode: string | null,
    /** Network failures, timeouts and 5xx may succeed later; validation errors will not. */
    readonly retryable: boolean,
  ) {
    super(message);
    this.name = 'SapError';
  }
}

export interface ServiceLayerOptions {
  baseUrl: string;
  companyDb: string;
  username: string;
  password: string;
  timeoutMs: number;
}

export interface SapDocumentRef {
  DocEntry: number;
  DocNum: number | null;
}

export interface SalesBomComponent {
  itemCode: string;
  quantity: number;
  /** Warehouse set on the BOM line; null means "same as the parent line". */
  warehouse: string | null;
  /** The component's inventory UoM entry; null when the item has no UoM group (then base units are used). */
  inventoryUoMEntry: number | null;
}

/** Customer-master UDFs (OCRD) holding the G/L account per payment method. */
export const PAYMENT_ACCOUNT_FIELD = { CASH: 'U_HTL_AccCash', MPESA: 'U_HTL_AccMpesa', CARD: 'U_HTL_AccCard', BANK: 'U_HTL_AccBank' } as const;
const PAYMENT_ACCOUNT_FIELDS = Object.values(PAYMENT_ACCOUNT_FIELD);

/** OData string literal: single quotes doubled. */
export function odataString(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

export class ServiceLayerClient {
  private cookie: string | null = null;

  constructor(private readonly opts: ServiceLayerOptions) {}

  async login(): Promise<void> {
    const res = await this.raw('POST', 'Login', {
      CompanyDB: this.opts.companyDb,
      UserName: this.opts.username,
      Password: this.opts.password,
    });
    if (!res.ok) throw await this.toError(res);
    const cookies = res.headers.getSetCookie().map((c) => c.split(';')[0]);
    if (!cookies.some((c) => c.startsWith('B1SESSION='))) throw new SapError('Login returned no B1SESSION cookie', res.status, null, true);
    this.cookie = cookies.join('; ');
  }

  async logout(): Promise<void> {
    if (!this.cookie) return;
    await this.raw('POST', 'Logout').catch(() => undefined);
    this.cookie = null;
  }

  /** SAP-20: look up the external reference before every attempt. */
  async findByExtRef(entity: string, extRef: string): Promise<SapDocumentRef | null> {
    const query = `$select=DocEntry,DocNum&$filter=${encodeURIComponent(`U_HTL_ExtRef eq ${odataString(extRef)}`)}`;
    const body = (await this.call('GET', `${entity}?${query}`)) as { value: SapDocumentRef[] };
    if (body.value.length > 1) {
      // Should never happen; surface it for reconciliation rather than pick one.
      throw new SapError(`${body.value.length} ${entity} documents carry U_HTL_ExtRef ${extRef}`, null, null, false);
    }
    return body.value[0] ?? null;
  }

  private readonly bomCache = new Map<string, SalesBomComponent[] | null>();

  /** Components of a sales BOM, or null when the item is not one. Cached for the worker's lifetime. */
  async salesBom(itemCode: string): Promise<SalesBomComponent[] | null> {
    if (this.bomCache.has(itemCode)) return this.bomCache.get(itemCode)!;
    let result: SalesBomComponent[] | null = null;
    try {
      const tree = (await this.call('GET', `ProductTrees(${odataString(itemCode)})?$select=TreeType,ProductTreeLines`)) as {
        TreeType: string;
        ProductTreeLines: Array<{ ItemCode: string; Quantity: number; Warehouse: string | null }>;
      };
      if (tree.TreeType === 'iSalesTree') {
        result = [];
        for (const c of tree.ProductTreeLines) {
          result.push({ itemCode: c.ItemCode, quantity: c.Quantity, warehouse: c.Warehouse || null, inventoryUoMEntry: await this.inventoryUoMEntry(c.ItemCode) });
        }
      }
    } catch (err) {
      if (!(err instanceof SapError) || err.status !== 404) throw err; // no BOM for this item
    }
    this.bomCache.set(itemCode, result);
    return result;
  }

  private readonly accountCache = new Map<string, { at: number; accounts: Record<string, string | null> }>();

  /**
   * The G/L account a customer's payments of this method go to, as mapped on the
   * customer master in SAP (U_HTL_AccCash / Mpesa / Card / Bank). Cached for ten
   * minutes so a change made in SAP is picked up without restarting the worker.
   */
  async customerPaymentAccount(cardCode: string, method: 'CASH' | 'MPESA' | 'CARD' | 'BANK'): Promise<string | null> {
    let hit = this.accountCache.get(cardCode);
    if (!hit || Date.now() - hit.at > 10 * 60_000) {
      const bp = (await this.call(
        'GET',
        `BusinessPartners(${odataString(cardCode)})?$select=${PAYMENT_ACCOUNT_FIELDS.join(',')}`,
      )) as Record<string, string | null>;
      hit = { at: Date.now(), accounts: bp };
      this.accountCache.set(cardCode, hit);
    }
    const account = hit.accounts[PAYMENT_ACCOUNT_FIELD[method]] || null;
    // Unmapped is about to be corrected in SAP and replayed: read it afresh next time.
    if (!account) this.accountCache.delete(cardCode);
    return account;
  }

  private readonly uomCache = new Map<string, number | null>();

  /**
   * The item's inventory unit (UoM entry), or null for items without a UoM group.
   * BOM quantities are in the inventory unit; a document line defaults to the
   * sales unit (e.g. KG for an item stocked in GRAM), so the line must say which.
   */
  private async inventoryUoMEntry(itemCode: string): Promise<number | null> {
    if (this.uomCache.has(itemCode)) return this.uomCache.get(itemCode)!;
    const item = (await this.call('GET', `Items(${odataString(itemCode)})`)) as Record<string, unknown>;
    const group = Number(item.UoMGroupEntry ?? -1);
    const entry = item.InventoryUoMEntry ?? item.InventoryUOMEntry;
    const result = group !== -1 && entry != null ? Number(entry) : null;
    this.uomCache.set(itemCode, result);
    return result;
  }

  /** Every row of a query that already has a $select and $orderby, 500 at a time. */
  async list<T>(path: string): Promise<T[]> {
    const out: T[] = [];
    for (;;) {
      const page = (await this.call('GET', `${path}&$skip=${out.length}&$top=500`)) as { value: T[] };
      out.push(...page.value);
      if (page.value.length < 500) return out;
    }
  }

  async create(entity: string, document: Record<string, unknown>): Promise<SapDocumentRef> {
    const created = (await this.call('POST', entity, document)) as SapDocumentRef;
    return { DocEntry: created.DocEntry, DocNum: created.DocNum ?? null };
  }

  private async call(method: string, path: string, body?: unknown): Promise<unknown> {
    if (!this.cookie) await this.login();
    let res = await this.raw(method, path, body);
    if (res.status === 401) {
      // Session timed out: log in once more and retry this call.
      await this.login();
      res = await this.raw(method, path, body);
    }
    if (!res.ok) throw await this.toError(res);
    return res.status === 204 ? null : res.json();
  }

  private async raw(method: string, path: string, body?: unknown): Promise<Response> {
    try {
      return await fetch(`${this.opts.baseUrl}/${path}`, {
        method,
        headers: {
          'content-type': 'application/json',
          // Service Layer pages at 20 rows by default, even with $top.
          ...(method === 'GET' ? { prefer: 'odata.maxpagesize=500' } : {}),
          ...(this.cookie ? { cookie: this.cookie } : {}),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(this.opts.timeoutMs),
      });
    } catch (err) {
      // Connection reset/timeout: the outcome is unknown, so the next attempt must look up first.
      throw new SapError(`Service Layer unreachable: ${(err as Error).message}`, null, null, true);
    }
  }

  private async toError(res: Response): Promise<SapError> {
    let code: string | null = null;
    let message = `${res.status} ${res.statusText}`;
    try {
      const body = (await res.json()) as { error?: { code?: string | number; message?: string | { value?: string } } };
      if (body.error) {
        code = body.error.code != null ? String(body.error.code) : null;
        message = typeof body.error.message === 'string' ? body.error.message : (body.error.message?.value ?? message);
      }
    } catch {
      /* non-JSON error body */
    }
    const retryable = res.status >= 500 || res.status === 408 || res.status === 429;
    return new SapError(`SAP ${res.status}${code ? ` [${code}]` : ''}: ${message}`, res.status, code, retryable);
  }
}
