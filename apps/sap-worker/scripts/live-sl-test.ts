/**
 * Live Service Layer test for the HQ integration worker.
 *
 * Runs ON the SAP server (or anywhere on the HQ LAN), using the worker's real
 * mapping, idempotency lookup and Service Layer client. Bundled into a single
 * file with `npm run build:live-test -w @hotel/sap-worker`.
 *
 *   node sap-live-test.mjs              read master data, then post test documents
 *   node sap-live-test.mjs --read-only  master data only, nothing written
 *   node sap-live-test.mjs --run-id 202611301200   replay an earlier run (idempotency check)
 *   node sap-live-test.mjs --create-udfs           add missing U_HTL_* fields first (Service Layer)
 *
 * Credentials come from `.env.sap-test` next to this file (SL_USERNAME, SL_PASSWORD).
 * They are never printed or written to the report.
 */
import { spawnSync } from 'node:child_process';
import { lookup } from 'node:dns/promises';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import * as tls from 'node:tls';
import { fileURLToPath } from 'node:url';
import type { ClaimedJob } from '../src/mapping';
import { ServiceLayerClient } from '../src/service-layer-client';
import { processJob } from '../src/worker';

// ---------------------------------------------------------------- setup

const here = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const flag = (name: string) => args.includes(name);
const option = (name: string) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};

function loadEnvFile(): Record<string, string> {
  const candidates = [option('--env'), join(here, '.env.sap-test'), join(process.cwd(), '.env.sap-test')].filter(Boolean) as string[];
  const file = candidates.find((f) => existsSync(f));
  if (!file) {
    console.error(`No .env.sap-test found. Create one next to this file with SL_USERNAME and SL_PASSWORD.`);
    process.exit(2);
  }
  const out: Record<string, string> = {};
  for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m) out[m[1]] = m[2].replace(/^(['"])(.*)\1$/, '$2');
  }
  return out;
}

const fileEnv = loadEnvFile();
const env = (k: string) => process.env[k] ?? fileEnv[k];
const COMPANY_DB = env('SL_COMPANY_DB') ?? 'YEASTAY_K1_INTEGRATION_POS';
const BRANCH_ID = Number(env('SL_TEST_BPLID') ?? 1); // K1 Parklands
// The client's invoices carry no Dimension 1 (property), only Dimension 2 = outlet (e.g. KITCHEN).
const PROPERTY = { code: 'K1', sapBranchId: BRANCH_ID, sapDimension1: env('SL_TEST_DIM1') ?? '' };
const RUN_ID = option('--run-id') ?? new Date().toISOString().replace(/\D/g, '').slice(0, 12);

/** K1 warehouse → outlet Dimension 2 code (migrations 0008/0009). */
const K1_WAREHOUSE_DIM2: Record<string, string> = {
  '8': 'K1COCKTL', '13': 'K1COWGRL', '40': 'K1HEAVN', '4': 'K1SHED', '2': 'K1SPICE', '46': 'K1TANQ',
  '5': 'K1KOFFE', '6': 'K1KITCH', '11': 'K1SHOP', '35': 'K1SOCCR', '31': 'K1GAMES', '9': 'K1KRWSH', '14': 'K1HSKP', '30': 'K1ROOMS',
};

/** K1 warehouse → SAP outlet name, which is also the outlet's customer name (e.g. C0005 PSH_MAIN KITCHEN). */
const K1_WAREHOUSE_OUTLET: Record<string, string> = {
  '6': 'PSH_MAIN KITCHEN', '8': 'PSH_COCKTAIL BAR', '13': 'PSH_COWGIRL BAR', '40': 'PSH_HEAVEN BAR', '4': 'PSH_SHED BAR', '2': 'PSH_SPICE BAR',
  '46': 'PSH_TANQUERY BAR', '5': 'PSH_KLUB KOFFEE', '11': 'PSH_RECEPTION SHOP', '35': 'PSH_SOCCER CITY', '31': 'PSH_GAMES', '9': 'PSH_KARWASH', '14': 'PSH_HOUSE KEEPING', '30': 'PSH_ACCOMODATION',
};

// ---------------------------------------------------------------- TLS: pin the server's own certificate

function peerCert(host: string, port: number): Promise<tls.DetailedPeerCertificate> {
  return new Promise((res, rej) => {
    const s = tls.connect({ host, port, rejectUnauthorized: false, servername: /^[\d.]+$/.test(host) ? undefined : host }, () => {
      const c = s.getPeerCertificate(true);
      s.end();
      res(c);
    });
    s.setTimeout(8000, () => s.destroy(new Error('timeout')));
    s.on('error', rej);
  });
}

function toPem(raw: Buffer): string {
  return `-----BEGIN CERTIFICATE-----\n${raw.toString('base64').match(/.{1,64}/g)!.join('\n')}\n-----END CERTIFICATE-----\n`;
}

/** Parent process: work out the URL and trust, then run the real test in a child with them set. */
async function launcher(): Promise<never> {
  const configured = env('SL_BASE_URL');
  const url = new URL(configured ?? 'https://localhost:50000/b1s/v2');
  const port = Number(url.port || (url.protocol === 'https:' ? 443 : 80));
  const childEnv: NodeJS.ProcessEnv = { ...process.env, SAPTEST_CHILD: '1' };
  let base = url.toString().replace(/\/$/, '');
  let tlsMode = 'plain http';

  if (url.protocol === 'https:') {
    let cert: tls.DetailedPeerCertificate;
    try {
      cert = await peerCert(url.hostname, port);
    } catch (e) {
      console.error(`Cannot open TLS to ${url.host}: ${(e as Error).message}. Is the Service Layer running? Set SL_BASE_URL in .env.sap-test if it is on another port.`);
      process.exit(2);
    }
    const pemPath = join(tmpdir(), `sap-sl-${port}.pem`);
    writeFileSync(pemPath, toPem(cert.raw));
    const cn = String(cert.subject?.CN ?? '');
    const names = [cn, ...String(cert.subjectaltname ?? '').split(/,\s*/).map((n) => n.replace(/^DNS:/, ''))].filter(Boolean);
    // Use a name the certificate was issued for, if this machine resolves it.
    let host = names.find((n) => n.toLowerCase() === url.hostname.toLowerCase());
    if (!host) {
      for (const n of names) {
        if (n.includes('*')) continue;
        try {
          await lookup(n);
          host = n;
          break;
        } catch {
          /* not resolvable here */
        }
      }
    }
    if (host) {
      const u = new URL(base);
      u.hostname = host;
      base = u.toString().replace(/\/$/, '');
      childEnv.NODE_EXTRA_CA_CERTS = pemPath;
      tlsMode = `pinned server certificate (CN=${cn})`;
      const r = spawnSync(process.execPath, [fileURLToPath(import.meta.url), ...args], { stdio: 'inherit', env: { ...childEnv, SAPTEST_BASE: base, SAPTEST_TLS: tlsMode } });
      if (r.status !== 42) process.exit(r.status ?? 1);
      console.warn('Pinned certificate was rejected; retrying on loopback without verification.');
    }
    if (!['localhost', '127.0.0.1', '::1'].includes(url.hostname.toLowerCase()) && !flag('--insecure')) {
      console.error(`The certificate does not match ${url.hostname}. Run on the SAP server with SL_BASE_URL=https://localhost:${port}/b1s/v2, or pass --insecure.`);
      process.exit(2);
    }
    childEnv.NODE_TLS_REJECT_UNAUTHORIZED = '0';
    tlsMode = 'certificate NOT verified (loopback only)';
    base = url.toString().replace(/\/$/, '');
  }
  const r = spawnSync(process.execPath, [fileURLToPath(import.meta.url), ...args], { stdio: 'inherit', env: { ...childEnv, SAPTEST_BASE: base, SAPTEST_TLS: tlsMode } });
  process.exit(r.status ?? 1);
}

// ---------------------------------------------------------------- money (integer cents, no floats)

const cents = (s: string) => {
  const [i, f = ''] = s.split('.');
  return BigInt(i) * 100n + BigInt((f + '00').slice(0, 2)) * (s.startsWith('-') ? -1n : 1n);
};
const money = (c: bigint) => {
  const neg = c < 0n;
  const a = neg ? -c : c;
  return `${neg ? '-' : ''}${a / 100n}.${String(a % 100n).padStart(2, '0')}`;
};
const fmt = (n: unknown) => (typeof n === 'number' ? n.toFixed(2) : String(n));

// ---------------------------------------------------------------- report

type Status = 'ok' | 'warn' | 'fail' | 'skip';
const report: { runId: string; companyDb: string; baseUrl: string; tls: string; startedAt: string; checks: unknown[]; postings: unknown[]; needs: string[] } = {
  runId: RUN_ID,
  companyDb: COMPANY_DB,
  baseUrl: '',
  tls: '',
  startedAt: new Date().toISOString(),
  checks: [],
  postings: [],
  needs: [],
};
const icon: Record<Status, string> = { ok: '[ OK ]', warn: '[WARN]', fail: '[FAIL]', skip: '[SKIP]' };
function check(status: Status, name: string, detail: unknown = '') {
  report.checks.push({ status, name, detail });
  console.log(`${icon[status]} ${name}${detail === '' ? '' : `: ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`}`);
}
function need(text: string) {
  if (!report.needs.includes(text)) report.needs.push(text);
}
function section(title: string) {
  console.log(`\n=== ${title} ===`);
}

// ---------------------------------------------------------------- Service Layer helpers

let sl!: ServiceLayerClient;
// The worker's client keeps its session; reuse its private call() for reads.
const call = (method: string, path: string, body?: unknown) =>
  (sl as unknown as { call(m: string, p: string, b?: unknown): Promise<any> }).call(method, path, body);
const get = (path: string) => call('GET', path);
const q = (s: string) => `'${s.replace(/'/g, "''")}'`;
async function tryGet(path: string): Promise<any | null> {
  try {
    return await get(path);
  } catch (e) {
    if ((e as { status?: number }).status === 404) return null;
    throw e;
  }
}
async function step<T>(name: string, fn: () => Promise<T>): Promise<T | undefined> {
  try {
    return await fn();
  } catch (e) {
    check('fail', name, (e as Error).message);
    return undefined;
  }
}

// ---------------------------------------------------------------- main test

interface Discovery {
  udfs: Record<string, string[]>;
  outletCustomers: Record<string, string>;
  sampleDims: Partial<Record<'pos' | 'room', { dim1: string | null; dim2: string | null; dim3: string | null }>>;
  folioCustomer?: string;
  posItem?: { code: string; name: string; warehouse: string; dim2: string; unitNet: string };
  roomItem?: { code: string; name: string };
  roomBom?: Array<{ itemCode: string; quantity: string; warehouse: string }>;
  levyExpense?: { code: number; name: string };
  cashAccount?: { code: string; name: string };
  transferAccount?: { code: string; name: string };
  taxCodes: Record<string, { rate: number | null; account: string | null; inactive: boolean }>;
}

async function main() {
  const base = process.env.SAPTEST_BASE!;
  report.baseUrl = base;
  report.tls = process.env.SAPTEST_TLS ?? '';
  const username = env('SL_USERNAME');
  const password = env('SL_PASSWORD');
  if (!username || !password) {
    console.error('SL_USERNAME and SL_PASSWORD must be set in .env.sap-test');
    process.exit(2);
  }
  console.log(`SAP live test run ${RUN_ID} → ${base} (${COMPANY_DB}), TLS: ${report.tls}`);
  sl = new ServiceLayerClient({ baseUrl: base, companyDb: COMPANY_DB, username, password, timeoutMs: 60_000 });

  // 1. Login ------------------------------------------------------------------
  section('1. Login');
  try {
    const t = Date.now();
    await sl.login();
    check('ok', 'Login', `${username} @ ${COMPANY_DB} in ${Date.now() - t} ms`);
  } catch (e) {
    const msg = (e as Error).message;
    // fetch hides TLS errors behind "fetch failed"; let the launcher retry without the pinned cert.
    if (process.env.NODE_EXTRA_CA_CERTS && /unreachable/i.test(msg)) {
      console.warn(`Login over pinned TLS failed: ${msg} (${String((e as { cause?: unknown }).cause ?? '')})`);
      process.exit(42);
    }
    check('fail', 'Login', msg);
    return;
  }

  // 2. Master data ------------------------------------------------------------
  section('2. Master data (read only)');
  const d: Discovery = { udfs: {}, taxCodes: {}, outletCustomers: {}, sampleDims: {} };

  await step('Company info', async () => {
    const a = await call('POST', 'CompanyService_GetAdminInfo');
    const keys = Object.keys(a).filter((k) => /Currency|Branch|PriceWithTax|Rounding|Decimal|Country/i.test(k));
    check('ok', 'Company admin info', Object.fromEntries(keys.map((k) => [k, a[k]])));
  });

  await step('Branch', async () => {
    const b = await tryGet(`BusinessPlaces(${BRANCH_ID})?$select=BPLID,BPLName,Disabled,DefaultWarehouseID`);
    if (!b) {
      check('fail', `Branch BPLId ${BRANCH_ID}`, 'not found');
      need(`SAP branch BPLId ${BRANCH_ID} (K1 Parklands) does not exist in ${COMPANY_DB}`);
    } else check(b.Disabled === 'tYES' ? 'fail' : 'ok', `Branch BPLId ${BRANCH_ID}`, `${b.BPLName}${b.Disabled === 'tYES' ? ' (DISABLED)' : ''}, default warehouse ${b.DefaultWarehouseID}`);
  });

  await step('User-defined fields', async () => {
    const r = await get(`UserFieldsMD?$select=TableName,Name,Type,Size&$filter=${encodeURIComponent("startswith(Name,'HTL_')")}`);
    for (const f of r.value as { TableName: string; Name: string }[]) (d.udfs[f.TableName] ??= []).push(f.Name);
    const acc = ['HTL_AccCash', 'HTL_AccMpesa', 'HTL_AccCard', 'HTL_AccBank'].filter((n) => !(d.udfs.OCRD ?? []).includes(n));
    check(acc.length ? 'warn' : 'ok', 'UDFs on OCRD (customer payment accounts)', acc.length ? `missing ${acc.map((m) => 'U_' + m).join(', ')} (run with --create-udfs)` : 'all present');
    for (const [table, label] of [['OINV', 'A/R invoices'], ['ORIN', 'A/R credit notes'], ['ORCT', 'incoming payments']]) {
      const have = d.udfs[table] ?? [];
      const missing = ['HTL_ExtRef', 'HTL_Property', 'HTL_FolioNo'].filter((n) => !have.includes(n));
      if (missing.length === 0) check('ok', `UDFs on ${table} (${label})`, have.join(', '));
      else {
        check(missing.includes('HTL_ExtRef') ? 'fail' : 'warn', `UDFs on ${table} (${label})`, `missing ${missing.map((m) => 'U_' + m).join(', ')}`);
        need(`Create ${missing.map((m) => 'U_' + m).join(', ')} on ${table} (run with --create-udfs, or add in SAP)`);
      }
    }
  });

  await step('Tax groups', async () => {
    const r = await get(`VatGroups?$select=Code,Name,Category,Inactive,TaxAccount,VatGroups_Lines`);
    for (const g of r.value as any[]) {
      const lines = (g.VatGroups_Lines ?? []) as { Rate: number; Effectivefrom?: string }[];
      d.taxCodes[g.Code] = { rate: lines.length ? lines[lines.length - 1].Rate : null, account: g.TaxAccount ?? null, inactive: g.Inactive === 'tYES' };
    }
    for (const [code, rate, acct] of [['O1', 16, '20101401'], ['X0', 0, null], ['C1', 2, '20101404']] as const) {
      const t = d.taxCodes[code];
      if (!t) {
        check('fail', `Tax group ${code}`, 'not found');
        need(`Tax group ${code} missing in SAP`);
      } else {
        const ok = !t.inactive && t.rate === rate && (acct === null || (t.account ?? acct) === acct);
        check(ok ? 'ok' : 'warn', `Tax group ${code}`, `rate ${t.rate}%, account ${t.account}${t.inactive ? ', INACTIVE' : ''} (app expects ${rate}% / ${acct})`);
      }
    }
  });

  await step('Catering levy expense', async () => {
    // The client books the levy as a line-level freight ("additional expense") named LEVY, tax group X0.
    const r = await get('AdditionalExpenses');
    const all = r.value as any[];
    const code = (e: any) => Number(e.ExpensCode ?? e.ExpenseCode);
    const forced = env('SL_TEST_LEVY_EXPENSE');
    const levy = forced ? all.find((e) => String(code(e)) === forced) : all.find((e) => /levy/i.test(e.Name));
    if (levy) {
      d.levyExpense = { code: code(levy), name: levy.Name };
      const accts = Object.fromEntries(Object.entries(levy).filter(([k, v]) => /Account|Vat|Tax|Distrib/i.test(k) && v != null && v !== ''));
      check('ok', 'Catering levy freight', `code ${code(levy)} "${levy.Name}" ${JSON.stringify(accts)}`);
    } else {
      check('fail', 'Catering levy freight', `no additional expense named LEVY; have: ${all.map((e) => `${code(e)} ${e.Name}`).join(', ')}`);
      need('Freight / additional expense code used for the catering levy');
    }
    // The sample invoices the client sent: 15128 (Main Kitchen POS) and 15117 (rooms). Their dimensions are the reference.
    for (const [docNum, key] of [[15128, 'pos'], [15117, 'room']] as const) {
      const sample = await tryGet(`Invoices?$select=DocEntry,DocNum,DocTotal,VatSum,DocumentLines&$filter=DocNum eq ${docNum}&$top=1`);
      const lines = (sample?.value?.[0]?.DocumentLines ?? []) as any[];
      const l = lines[0];
      if (!l) continue;
      d.sampleDims[key] = { dim1: l.CostingCode ?? null, dim2: l.CostingCode2 ?? null, dim3: l.CostingCode3 ?? null };
      const comp = lines[1];
      check('ok', `Sample invoice ${docNum}`, {
        line1: { ItemCode: l.ItemCode, Whse: l.WarehouseCode, Dim1: l.CostingCode, Dim2: l.CostingCode2, Dim3: l.CostingCode3, COGSDim: l.COGSCostingCode, COGSDim2: l.COGSCostingCode2, Account: l.AccountCode, levy: (l.DocumentLineAdditionalExpenses ?? []).map((e: any) => ({ ExpenseCode: e.ExpenseCode, LineTotal: e.LineTotal, VatGroup: e.VatGroup })) },
        bomComponent: comp ? { ItemCode: comp.ItemCode, TreeType: comp.TreeType, Whse: comp.WarehouseCode, Dim2: comp.CostingCode2 } : null,
      });
    }
  });

  await step('Customers', async () => {
    // POS sales go to one customer per outlet (e.g. C0005 PSH_MAIN KITCHEN).
    const r = await get(`BusinessPartners?$select=CardCode,CardName,Frozen&$filter=${encodeURIComponent("CardType eq 'cCustomer' and startswith(CardName,'PSH')")}&$top=100`);
    const list = (r.value as any[]).filter((c) => c.Frozen !== 'tYES');
    d.outletCustomers = Object.fromEntries(list.map((c) => [String(c.CardName).toUpperCase().trim(), c.CardCode]));
    check(list.length ? 'ok' : 'fail', 'Outlet customers (PSH_*)', list.map((c) => `${c.CardCode} ${c.CardName}`).join('; ') || 'none');
    if (!list.length) need('Customer codes per K1 outlet (like C0005 PSH_MAIN KITCHEN)');
    d.folioCustomer = env('SL_TEST_FOLIO_CARDCODE') ?? d.outletCustomers['PSH_ACCOMODATION'] ?? d.outletCustomers['PSH_ACCOMMODATION'];
    check(d.folioCustomer ? 'ok' : 'warn', 'Folio invoice customer', d.folioCustomer ?? 'no PSH_ACCOMODATION customer; which customer do room folios post to?');
    if (!d.folioCustomer) need('Customer code for room folio invoices (guest / accommodation)');
  });

  await step('Warehouses for branch', async () => {
    const r = await get(`Warehouses?$select=WarehouseCode,WarehouseName,Inactive&$filter=BusinessPlaceID eq ${BRANCH_ID}`);
    const whs = r.value as any[];
    const known = Object.keys(K1_WAREHOUSE_DIM2);
    const missing = known.filter((c) => !whs.some((w) => w.WarehouseCode === c));
    check(missing.length ? 'warn' : 'ok', `Warehouses on branch ${BRANCH_ID}`, `${whs.length} found${missing.length ? `; app's K1 warehouses not on this branch: ${missing.join(', ')}` : ''}`);
  });

  await step('Dimensions', async () => {
    const dims = (await get('Dimensions?$select=DimensionCode,DimensionName,IsActive')).value as any[];
    check('ok', 'Dimensions', dims.map((x) => `${x.DimensionCode} ${x.DimensionName}${x.IsActive === 'tYES' ? '' : ' (inactive)'}`).join('; '));
    const pcs = (await get('ProfitCenters?$select=CenterCode,CenterName,InWhichDimension,Active')).value as any[];
    for (const n of [1, 2, 3]) {
      const list = pcs.filter((p) => p.InWhichDimension === n && p.Active !== 'tNO');
      if (list.length) check('ok', `Dimension ${n} codes (${list.length})`, list.map((p) => `${p.CenterCode}${p.CenterName && p.CenterName !== p.CenterCode ? ` "${p.CenterName}"` : ''}`).join(', '));
    }
    const appCodes = [...new Set(Object.values(K1_WAREHOUSE_DIM2))];
    const missing2 = appCodes.filter((c) => !pcs.some((p) => p.CenterCode === c && p.InWhichDimension === 2));
    if (missing2.length) {
      check('warn', "App's Dimension 2 outlet codes", `not in SAP: ${missing2.join(', ')}`);
      need(`App's outlet Dimension 2 codes (migration 0008) don't match SAP: map each K1 outlet to SAP's code (e.g. Main Kitchen = KITCHEN). Missing: ${missing2.join(', ')}`);
    }
  });

  await step('POS test item', async () => {
    // Default: the item from the client's sample invoice (K1-RS0578 BBQ buffalo wings, Main Kitchen, warehouse 6).
    const sampleItem = await tryGet(`Items(${q(env('SL_TEST_POS_ITEM') ?? 'K1-RS0578')})?$select=ItemCode,ItemName,Valid,Frozen,TreeType`);
    if (sampleItem && sampleItem.Valid !== 'tNO' && sampleItem.Frozen !== 'tYES') {
      // SAP warehouse codes are zero-padded ("06"), unlike the app's migration 0009 ("6").
      const wh = env('SL_TEST_POS_WAREHOUSE') ?? '06';
      d.posItem = { code: sampleItem.ItemCode, name: sampleItem.ItemName, warehouse: wh, dim2: 'KITCHEN', unitNet: env('SL_TEST_POS_NET') ?? '889.83' };
      check('ok', 'POS test item', `${sampleItem.ItemCode} ${sampleItem.ItemName} (${sampleItem.TreeType}), warehouse ${wh}`);
      return;
    }
    const f = "SalesItem eq 'tYES' and InventoryItem eq 'tYES' and Valid eq 'tYES' and Frozen eq 'tNO' and QuantityOnStock gt 0";
    const r = await get(`Items?$select=ItemCode,ItemName&$filter=${encodeURIComponent(f)}&$orderby=QuantityOnStock desc&$top=40`);
    for (const it of r.value as any[]) {
      const w = await get(`Items(${q(it.ItemCode)})?$select=ItemWarehouseInfoCollection`);
      const stocked = (w.ItemWarehouseInfoCollection as any[]).filter((x) => K1_WAREHOUSE_DIM2[x.WarehouseCode] && x.InStock >= 1);
      const pick = stocked.find((x) => x.WarehouseCode === (env('SL_TEST_POS_WAREHOUSE') ?? '8')) ?? stocked[0];
      if (pick) {
        d.posItem = { code: it.ItemCode, name: it.ItemName, warehouse: pick.WarehouseCode, dim2: K1_WAREHOUSE_DIM2[pick.WarehouseCode], unitNet: '500.00' };
        check('ok', 'POS test item', `${it.ItemCode} ${it.ItemName}, ${pick.InStock} in stock in warehouse ${pick.WarehouseCode} (${d.posItem.dim2})`);
        return;
      }
    }
    check('fail', 'POS test item', 'no sellable stock item with stock in a K1 outlet warehouse');
    need('A stock item with quantity in a K1 bar warehouse for the POS test (or set SL_TEST_POS_ITEM / SL_TEST_POS_WAREHOUSE)');
  });

  await step('Room / folio item', async () => {
    // Rooms are one sales-BOM item per room (K1-AC0021 = ROOM 121, warehouse 30), per the client's invoice 15117.
    const room = await tryGet(`Items(${q(env('SL_TEST_ROOM_ITEM') ?? 'K1-AC0021')})?$select=ItemCode,ItemName,Valid,Frozen,TreeType`);
    if (room && room.Valid !== 'tNO' && room.Frozen !== 'tYES') {
      d.roomItem = { code: room.ItemCode, name: room.ItemName };
      check('ok', 'Room charge item', `${room.ItemCode} ${room.ItemName} (${room.TreeType})`);
      const tree = await tryGet(`ProductTrees(${q(room.ItemCode)})`);
      d.roomBom = ((tree?.ProductTreeLines ?? []) as any[]).map((c) => ({ itemCode: c.ItemCode, quantity: String(c.Quantity), warehouse: c.Warehouse || '' }));
      check(d.roomBom.every((c) => c.warehouse) ? 'ok' : 'warn', `BOM of ${room.ItemCode}`, `header warehouse ${tree?.Warehouse || '(none)'}; components: ${d.roomBom.map((c) => `${c.itemCode} x${c.quantity} wh ${c.warehouse || '(none — SAP uses the default)'}`).join(', ')}`);
      return;
    }
    const f = "SalesItem eq 'tYES' and InventoryItem eq 'tNO' and Valid eq 'tYES' and Frozen eq 'tNO' and (contains(ItemName,'ROOM') or contains(ItemName,'ACCOM') or contains(ItemName,'NIGHT'))";
    const r = await get(`Items?$select=ItemCode,ItemName&$filter=${encodeURIComponent(f)}&$top=10`);
    const list = r.value as any[];
    if (list.length) {
      d.roomItem = { code: list[0].ItemCode, name: list[0].ItemName };
      check('ok', 'Room charge item', `${list[0].ItemCode} ${list[0].ItemName}${list.length > 1 ? `; others: ${list.slice(1).map((x) => x.ItemCode).join(', ')}` : ''}`);
    } else {
      check('fail', 'Room charge item', 'no non-stock sales item named room/accommodation/night');
      need('Item code for room charges (accommodation) on folio invoices');
    }
  });

  await step('Payment accounts', async () => {
    const cash = (await get(`ChartOfAccounts?$select=Code,Name&$filter=${encodeURIComponent("CashAccount eq 'tYES' and ActiveAccount eq 'tYES'")}&$top=50`)).value as any[];
    const forcedCash = env('SL_TEST_CASH_ACCOUNT');
    const prefer = (list: any[], re: RegExp) => list.find((a) => re.test(a.Name) && /PSH|K1|PARK/i.test(a.Name)) ?? list.find((a) => re.test(a.Name));
    // Cash in hand is per outlet (11101005 CASH IN HAND - KITCHEN); the POS test sells from the Main Kitchen.
    const c = forcedCash ? cash.find((a) => a.Code === forcedCash) ?? { Code: forcedCash, Name: '(from SL_TEST_CASH_ACCOUNT)' } : cash.find((a) => /cash in hand\s*-\s*kitchen/i.test(a.Name)) ?? prefer(cash, /cash/i) ?? cash[0];
    if (c) d.cashAccount = { code: c.Code, name: c.Name };
    check(c ? 'ok' : 'fail', 'Cash G/L account', c ? `using ${c.Code} ${c.Name}; ${cash.length} cash accounts: ${cash.map((a) => `${a.Code} ${a.Name}`).join('; ')}` : 'no active cash accounts');
    need('Confirm the G/L accounts per payment method for K1 (cash, M-Pesa, card, bank transfer) for the app\'s mapping screen');
    // M-Pesa may be a bank-type account rather than a cash account: search the whole chart.
    const mpesa = (await get(`ChartOfAccounts?$select=Code,Name,ActiveAccount,CashAccount&$filter=${encodeURIComponent("contains(Name,'PESA') or contains(Name,'MPESA') or contains(Name,'TILL') or contains(Name,'PAYBILL') or contains(Name,'CARD') or contains(Name,'PDQ') or contains(Name,'BANK')")}`)).value as any[];
    const active = mpesa.filter((a) => a.ActiveAccount === 'tYES');
    check(active.length ? 'ok' : 'warn', 'M-Pesa / card / bank accounts', active.map((a) => `${a.Code} ${a.Name}`).join('; ') || 'none found by name');
    const t = env('SL_TEST_MPESA_ACCOUNT') ? { Code: env('SL_TEST_MPESA_ACCOUNT'), Name: '(from SL_TEST_MPESA_ACCOUNT)' } : prefer(active, /pesa/i);
    if (t) {
      d.transferAccount = { code: t.Code, name: t.Name };
      check('ok', 'M-Pesa G/L account for the test', `${t.Code} ${t.Name}`);
    } else check('warn', 'M-Pesa G/L account', 'none with PESA in the name; set SL_TEST_MPESA_ACCOUNT to test it');
  });

  if (flag('--create-udfs')) await createUdfs(d);

  if (flag('--read-only')) {
    check('skip', 'Postings', '--read-only');
    return;
  }

  // 3. Postings ---------------------------------------------------------------
  section(`3. Test postings (run ${RUN_ID})`);
  const extRefOk = ['OINV', 'ORCT'].every((t) => d.udfs[t]?.includes('HTL_ExtRef'));
  if (!extRefOk) {
    check('skip', 'All postings', 'U_HTL_ExtRef is missing, so postings could not be idempotent. Run again with --create-udfs.');
    return;
  }
  const date = new Date().toISOString().slice(0, 10);
  const folioUdf = (d.udfs.OINV ?? []).includes('HTL_FolioNo');
  const pct = (c: bigint, p: bigint) => (c * p + 50n) / 100n; // half-up to the cent

  // a) POS sale: 2 x sample item at net 889.83 → VAT 16% on the line, levy 2% as line freight (X0).
  const posOutletName = K1_WAREHOUSE_OUTLET[String(Number(d.posItem?.warehouse ?? ''))] ?? '';
  const posCustomer = env('SL_TEST_POS_CARDCODE') ?? d.outletCustomers[posOutletName];
  if (d.posItem && posCustomer && d.levyExpense) {
    const net = cents(d.posItem.unitNet) * 2n;
    const levy = pct(net, 2n);
    const gross = net + pct(net, 16n) + levy;
    await postAndVerify('POS sale (A/R invoice)', {
      id: `live-pos-${RUN_ID}`,
      eventType: 'AR_INVOICE',
      externalRef: `TEST-K1-POS-${RUN_ID}`,
      attempts: 1,
      property: PROPERTY,
      payload: {
        documentNumber: `TEST-K1-POS-${RUN_ID}`,
        cardCode: posCustomer,
        docDate: date,
        folioNumber: null,
        lines: [
          {
            itemCode: d.posItem.code,
            quantity: '2',
            unitPriceExclTax: d.posItem.unitNet,
            taxCode: 'O1',
            warehouseCode: d.posItem.warehouse,
            revenueCentre: 'REST',
            dimension2Code: env('SL_TEST_POS_DIM2') ?? (d.sampleDims.pos ? d.sampleDims.pos.dim2 ?? '' : 'KITCHEN'),
            levy: { expenseCode: d.levyExpense.code, amount: money(levy), taxCode: 'X0' },
          },
        ],
      },
    }, gross);
  } else check('skip', 'POS sale', `missing ${[!d.posItem && 'item', !posCustomer && `customer for ${posOutletName || 'outlet'}`, !d.levyExpense && 'levy expense code'].filter(Boolean).join(', ')}`);

  // b) Folio invoice: one room night, net 1,694.92 (2,000 incl. VAT + levy), levy 2% as line freight.
  const roomNet = cents(env('SL_TEST_ROOM_NET') ?? '1694.92');
  const roomGross = roomNet + pct(roomNet, 16n) + pct(roomNet, 2n);
  let folioTotal: number | undefined;
  if (d.roomItem && d.folioCustomer && d.levyExpense) {
    if (!folioUdf) check('warn', 'Folio invoice', 'U_HTL_FolioNo missing on OINV; the folio number will make SAP reject the document');
    const gross = roomGross;
    folioTotal = (await postAndVerify('Folio invoice (A/R invoice)', {
      id: `live-folio-${RUN_ID}`,
      eventType: 'AR_INVOICE',
      externalRef: `TEST-K1-INV-${RUN_ID}`,
      attempts: 1,
      property: PROPERTY,
      payload: {
        documentNumber: `TEST-K1-INV-${RUN_ID}`,
        cardCode: d.folioCustomer,
        docDate: date,
        folioNumber: `TEST-F-${RUN_ID}`,
        lines: [
          {
            itemCode: d.roomItem.code,
            quantity: '1',
            unitPriceExclTax: money(roomNet),
            taxCode: 'O1',
            warehouseCode: env('SL_TEST_ROOM_WAREHOUSE') ?? '30',
            revenueCentre: 'ROOMS',
            dimension2Code: env('SL_TEST_ROOM_DIM2') ?? (d.sampleDims.room ? d.sampleDims.room.dim2 ?? '' : ''),
            levy: { expenseCode: d.levyExpense.code, amount: money(pct(roomNet, 2n)), taxCode: 'X0' },
          },
        ],
      },
    }, gross)).total;
  } else check('skip', 'Folio invoice', `missing ${[!d.roomItem && 'room item', !d.folioCustomer && 'folio customer', !d.levyExpense && 'levy expense code'].filter(Boolean).join(', ')}`);

  // c) Payments. Cash sales need no receipt: each outlet customer's control account IS
  //    that outlet's cash-in-hand account, so the invoice already debits cash.
  //    M-Pesa receipts name only the method; the worker reads the account from the
  //    customer master (U_HTL_AccMpesa) and applies the receipt to the invoice.
  const mpesa = env('SL_TEST_MPESA_ACCOUNT') ?? '11143008';
  for (const card of [posCustomer, d.folioCustomer].filter(Boolean) as string[]) {
    const bp = await tryGet(`BusinessPartners(${q(card)})?$select=CardCode,U_HTL_AccCash,U_HTL_AccMpesa,U_HTL_AccCard,U_HTL_AccBank`).catch((e) => {
      check('fail', `Payment accounts on ${card}`, (e as Error).message);
      return null;
    });
    if (!bp) continue;
    if (!bp.U_HTL_AccMpesa && flag('--map-test-accounts')) {
      await call('PATCH', `BusinessPartners(${q(card)})`, { U_HTL_AccMpesa: mpesa });
      bp.U_HTL_AccMpesa = mpesa;
      check('ok', `Mapped U_HTL_AccMpesa = ${mpesa} on ${card}`, '--map-test-accounts');
    }
    check(bp.U_HTL_AccMpesa ? 'ok' : 'warn', `Payment accounts on ${card}`, `cash ${bp.U_HTL_AccCash || '-'}, M-Pesa ${bp.U_HTL_AccMpesa || '-'}, card ${bp.U_HTL_AccCard || '-'}, bank ${bp.U_HTL_AccBank || '-'}`);
    if (!bp.U_HTL_AccMpesa) need(`Map the M-Pesa account on customer ${card} (U_HTL_AccMpesa), or run with --map-test-accounts`);
  }
  if (posCustomer && d.posItem) {
    const amount = money(cents(d.posItem.unitNet) * 2n + pct(cents(d.posItem.unitNet) * 2n, 16n) + pct(cents(d.posItem.unitNet) * 2n, 2n));
    await postAndVerify('M-Pesa receipt for the POS sale, applied to it', {
      id: `live-paypos-${RUN_ID}`,
      eventType: 'INCOMING_PAYMENT',
      externalRef: `TEST-K1-RCT-${RUN_ID}`,
      attempts: 1,
      property: PROPERTY,
      payload: { receiptNumber: `TEST-K1-RCT-${RUN_ID}`, cardCode: posCustomer, docDate: date, method: "MPESA", transferSum: amount, transferReference: `TESTPOS${RUN_ID.slice(-6)}`, appliesTo: [{ invoiceRef: `TEST-K1-POS-${RUN_ID}`, amount }] },
    }, cents(amount));
  } else check('skip', 'POS M-Pesa receipt', 'no POS sale');
  if (d.folioCustomer && folioTotal != null) {
    const amount = cents(folioTotal.toFixed(2)); // what SAP booked (it rounds to whole shillings)
    await postAndVerify('M-Pesa receipt for the room folio, applied to it', {
      id: `live-paympesa-${RUN_ID}`,
      eventType: 'INCOMING_PAYMENT',
      externalRef: `TEST-K1-RCT-M-${RUN_ID}`,
      attempts: 1,
      property: PROPERTY,
      payload: { receiptNumber: `TEST-K1-RCT-M-${RUN_ID}`, cardCode: d.folioCustomer, docDate: date, folioNumber: folioUdf ? `TEST-F-${RUN_ID}` : null, method: "MPESA", transferSum: money(amount), transferReference: `TESTMPESA${RUN_ID.slice(-6)}`, appliesTo: [{ invoiceRef: `TEST-K1-INV-${RUN_ID}`, amount: money(amount) }] },
    }, amount);
  } else check('skip', 'Folio M-Pesa receipt', 'no folio invoice');
}

const ENTITY_FOR: Record<string, string> = { AR_INVOICE: 'Invoices', AR_CREDIT_NOTE: 'CreditNotes', INCOMING_PAYMENT: 'IncomingPayments' };

async function postAndVerify(name: string, job: ClaimedJob, expectedTotal: bigint): Promise<{ error?: string; total?: number }> {
  const entry: Record<string, unknown> = { name, externalRef: job.externalRef };
  report.postings.push(entry);
  const first = await processJob(job, sl);
  entry.first = first;
  if (first.outcome !== 'posted') {
    check('fail', name, first.error);
    explain(first.error);
    if (/negative inventory|-2028/i.test(first.error) && job.eventType === 'AR_INVOICE') await diagnoseLines(job);
    return { error: first.error };
  }
  check('ok', name, `${first.alreadyExisted ? 'already existed (replay)' : 'created'}: DocEntry ${first.docEntry}, DocNum ${first.docNum}`);

  // Idempotency: the same job again must find the document, not create a second one.
  const second = await processJob({ ...job, attempts: 2 }, sl);
  entry.second = second;
  const idem = second.outcome === 'posted' && second.alreadyExisted && second.docEntry === first.docEntry;
  check(idem ? 'ok' : 'fail', `  idempotent re-post`, idem ? `found DocEntry ${second.outcome === 'posted' ? second.docEntry : ''}, nothing created` : JSON.stringify(second));

  // Read back from SAP.
  const entity = ENTITY_FOR[job.eventType];
  const doc = await get(`${entity}(${first.docEntry})`);
  const total = entity === 'IncomingPayments' ? (doc.CashSum ?? 0) + (doc.TransferSum ?? 0) : doc.DocTotal;
  const totalOk = money(cents(Number(total).toFixed(2))) === money(expectedTotal);
  const branch = doc.BPL_IDAssignedToInvoice ?? doc.BPLID;
  entry.sap = {
    DocNum: doc.DocNum,
    DocDate: doc.DocDate,
    total,
    VatSum: doc.VatSum,
    branch,
    U_HTL_ExtRef: doc.U_HTL_ExtRef,
    U_HTL_Property: doc.U_HTL_Property,
    U_HTL_FolioNo: doc.U_HTL_FolioNo,
    lines: (doc.DocumentLines ?? []).map((l: any) => ({ ItemCode: l.ItemCode, Qty: l.Quantity, UoM: l.UoMCode, InvQty: l.InventoryQuantity, StockPrice: l.StockPrice, VatGroup: l.VatGroup, LineTotal: l.LineTotal, TaxTotal: l.TaxTotal, GrossTotal: l.GrossTotal, Warehouse: l.WarehouseCode, Dim1: l.CostingCode, Dim2: l.CostingCode2, COGSDim: l.COGSCostingCode, Account: l.AccountCode, TreeType: l.TreeType, Expenses: (l.DocumentLineAdditionalExpenses ?? []).map((e: any) => ({ ExpenseCode: e.ExpenseCode, LineTotal: e.LineTotal, TaxCode: e.TaxCode, VatSum: e.TaxSum ?? e.VatSum })) })),
    expenseTotal: doc.TotalExpenses ?? doc.TotalExpns,
    rounding: doc.RoundingDiffAmount,
  };
  check(totalOk ? 'ok' : 'warn', `  SAP total`, `${fmt(total)} (expected ${money(expectedTotal)})${doc.VatSum != null ? `, VAT ${fmt(doc.VatSum)}` : ''}`);
  check(branch === BRANCH_ID && doc.U_HTL_ExtRef === job.externalRef ? 'ok' : 'fail', `  branch / ext ref`, `BPLId ${branch}, U_HTL_ExtRef ${doc.U_HTL_ExtRef}, U_HTL_Property ${doc.U_HTL_Property}${doc.U_HTL_FolioNo ? `, folio ${doc.U_HTL_FolioNo}` : ''}`);
  for (const l of (entry.sap as any).lines) console.log(`         line ${l.ItemCode} x${l.Qty} ${l.UoM ?? ""} (stock qty ${l.InvQty ?? "?"}, cost ${l.StockPrice ?? "?"}) ${l.VatGroup} net ${fmt(l.LineTotal)} tax ${fmt(l.TaxTotal)} wh ${l.Warehouse ?? '-'} dims ${l.Dim1}/${l.Dim2} → revenue a/c ${l.Account}${l.Expenses.length ? ` + levy ${l.Expenses.map((e: any) => `${fmt(e.LineTotal)} (expense ${e.ExpenseCode}, ${e.TaxCode})`).join(', ')}` : ''}`);

  const transId = doc.TransNum ?? doc.TransactionNumber ?? doc.TransId;
  if (transId) {
    const je = await tryGet(`JournalEntries(${transId})?$select=JdtNum,JournalEntryLines`);
    if (je) {
      entry.journal = (je.JournalEntryLines as any[]).map((l) => ({ Account: l.AccountCode, ShortName: l.ShortName, Debit: l.Debit, Credit: l.Credit, Dim1: l.CostingCode, Dim2: l.CostingCode2 }));
      console.log(`         journal ${je.JdtNum}:`);
      for (const l of entry.journal as any[]) console.log(`           ${String(l.Account).padEnd(14)} ${l.ShortName !== l.Account ? String(l.ShortName).padEnd(12) : ''.padEnd(12)} Dr ${fmt(l.Debit).padStart(10)}  Cr ${fmt(l.Credit).padStart(10)}  ${l.Dim1 ?? ''}/${l.Dim2 ?? ''}`);
    }
  }
  for (const a of ((job.payload as { appliesTo?: Array<{ invoiceRef: string }> }).appliesTo ?? [])) {
    const ref = await sl.findByExtRef('Invoices', a.invoiceRef);
    const inv = ref ? await get(`Invoices(${ref.DocEntry})?$select=DocNum,DocTotal,PaidToDate,DocumentStatus`) : null;
    const closed = inv?.DocumentStatus === 'bost_Close';
    check(closed ? 'ok' : 'warn', `  invoice ${inv?.DocNum ?? a.invoiceRef} after receipt`, inv ? `${inv.DocumentStatus}, paid ${fmt(inv.PaidToDate)} of ${fmt(inv.DocTotal)}` : 'not found');
  }
  return { total: Number(total) };
}

/** After a failed invoice: check each code the lines use, and the stock of every BOM component. */
async function diagnoseLines(job: ClaimedJob) {
  const lines = (job.payload as { lines: any[] }).lines;
  for (const l of lines) {
    const facts: string[] = [];
    const wh = l.warehouseCode ? await tryGet(`Warehouses(${q(l.warehouseCode)})?$select=WarehouseCode,WarehouseName,BusinessPlaceID,Inactive`) : null;
    if (l.warehouseCode) facts.push(wh ? `warehouse ${wh.WarehouseCode} ${wh.WarehouseName} branch ${wh.BusinessPlaceID}${wh.Inactive === 'tYES' ? ' INACTIVE' : ''}` : `warehouse ${l.warehouseCode} NOT FOUND`);
    if (l.dimension2Code) {
      const pc = await tryGet(`ProfitCenters(${q(l.dimension2Code)})?$select=CenterCode,InWhichDimension,Active`);
      facts.push(pc ? `dim2 ${pc.CenterCode} (dimension ${pc.InWhichDimension}${pc.Active === 'tNO' ? ', inactive' : ''})` : `profit centre ${l.dimension2Code} NOT FOUND`);
    }
    const tree = await tryGet(`ProductTrees(${q(l.itemCode)})`);
    for (const c of (tree?.ProductTreeLines ?? []) as any[]) {
      const it = await tryGet(`Items(${q(c.ItemCode)})?$select=ItemCode,ItemName,InventoryItem,ItemWarehouseInfoCollection`);
      const cw = c.Warehouse || l.warehouseCode;
      const stock = (it?.ItemWarehouseInfoCollection ?? []).find((w: any) => w.WarehouseCode === cw);
      facts.push(`component ${c.ItemCode} x${c.Quantity} from wh ${cw}: ${it?.InventoryItem === 'tNO' ? 'non-stock' : `in stock ${stock ? stock.InStock : 'n/a'}`}`);
    }
    check('warn', `  line ${l.itemCode}`, facts.join('; '));
  }
}

/** Turns common SAP error texts into the thing the client needs to supply. */
function explain(error: string) {
  const rules: [RegExp, string][] = [
    [/U_HTL_/i, 'Missing U_HTL_* user-defined field on the document table'],
    [/-2028|No matching records/i, 'A code on the document does not exist in SAP (warehouse, dimension, expense or tax code) — see the line diagnosis'],
    [/series/i, 'Document numbering series for this branch / document type'],
    [/period|posting date/i, 'Open posting period for today'],
    [/account|G\/L/i, 'G/L account determination for this item group, tax group or payment method'],
    [/negative|inventory|quantity falls/i, 'Stock in the outlet warehouse (or allow negative stock in the test company)'],
    [/branch|BPL/i, 'Customer, warehouse or account assigned to branch 1'],
    [/dimension|distribution rule|profit/i, 'Dimension 1/2 codes (profit centres) for K1'],
    [/tax|vat/i, 'Tax group setup (O1 / C1)'],
  ];
  for (const [re, text] of rules) if (re.test(error)) return need(`${text} — SAP said: ${error}`);
  need(`Unrecognised SAP error: ${error}`);
}

async function createUdfs(d: Discovery) {
  section('Creating missing U_HTL_* fields');
  const defs = [
    { Name: 'HTL_ExtRef', Description: 'Hotel app external ref', Type: 'db_Alpha', Size: 50 },
    { Name: 'HTL_Property', Description: 'Hotel app property', Type: 'db_Alpha', Size: 10 },
    { Name: 'HTL_FolioNo', Description: 'Hotel app folio number', Type: 'db_Alpha', Size: 30 },
  ];
  for (const table of ['OINV', 'ORIN', 'ORCT']) {
    for (const def of defs) {
      if (d.udfs[table]?.includes(def.Name)) continue;
      try {
        await call('POST', 'UserFieldsMD', { TableName: table, ...def, EditSize: def.Size });
        (d.udfs[table] ??= []).push(def.Name);
        check('ok', `Created U_${def.Name} on ${table}`);
      } catch (e) {
        check('fail', `Create U_${def.Name} on ${table}`, (e as Error).message);
      }
    }
  }
  // Customer master: the G/L account per payment method (the worker reads these).
  for (const [name, label] of [['HTL_AccCash', 'cash'], ['HTL_AccMpesa', 'M-Pesa'], ['HTL_AccCard', 'card'], ['HTL_AccBank', 'bank transfer']]) {
    if (d.udfs.OCRD?.includes(name)) continue;
    try {
      await call('POST', 'UserFieldsMD', { TableName: 'OCRD', Name: name, Description: `Hotel app ${label} G/L account`, Type: 'db_Alpha', Size: 15, EditSize: 15, LinkedSystemObject: 'ulChartOfAccounts' });
      (d.udfs.OCRD ??= []).push(name);
      check('ok', `Created U_${name} on OCRD (customer master)`);
    } catch (e) {
      // Older SL versions reject LinkedSystemObject; a plain text field works the same for the worker.
      try {
        await call('POST', 'UserFieldsMD', { TableName: 'OCRD', Name: name, Description: `Hotel app ${label} G/L account`, Type: 'db_Alpha', Size: 15, EditSize: 15 });
        (d.udfs.OCRD ??= []).push(name);
        check('ok', `Created U_${name} on OCRD (customer master, plain text)`);
      } catch (e2) {
        check('fail', `Create U_${name} on OCRD`, `${(e as Error).message} / ${(e2 as Error).message}`);
      }
    }
  }
  report.needs = report.needs.filter((n) => !n.startsWith('Create U_'));
  // A new UDF is visible to a fresh session only.
  await sl.logout();
  await sl.login();
}

// ---------------------------------------------------------------- entry

if (!process.env.SAPTEST_CHILD) {
  await launcher();
} else {
  try {
    await main();
  } catch (e) {
    check('fail', 'Unexpected error', (e as Error).stack ?? String(e));
  } finally {
    await sl?.logout().catch(() => undefined);
    section('Summary');
    const counts = (report.checks as { status: Status }[]).reduce<Record<string, number>>((a, c) => ({ ...a, [c.status]: (a[c.status] ?? 0) + 1 }), {});
    console.log(`checks: ${JSON.stringify(counts)}`);
    if (report.needs.length) {
      console.log('Needed from the client / SAP setup:');
      for (const n of report.needs) console.log(`  - ${n}`);
    }
    const out = resolve(process.cwd(), `sap-live-test-${RUN_ID}.json`);
    writeFileSync(out, JSON.stringify(report, null, 2));
    console.log(`\nReport written to ${out}`);
  }
}
