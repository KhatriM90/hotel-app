import { useEffect, useRef, useState } from 'react';
import { hasPermission } from '@hotel/shared';
import { api } from '../api';
import { base, ErrorText, Field, kes, Modal, useAction, useLoad, useSession } from '../ui';

/** M-PESA Express prompts (INT-01): send one to a guest's phone, and settle the ones that need a person. */

export interface MpesaPrompt {
  id: string;
  status: 'sending' | 'awaiting' | 'paid' | 'failed' | 'unapplied' | 'needs_review';
  amount: string;
  phone: string;
  environment: string;
  checkNumber: string | null;
  folioNumber: string | null;
  folioId: string | null;
  receiptNumber: string | null;
  resultDesc: string | null;
  note: string | null;
  requestedAt: string;
  requestedBy: string;
  tillName?: string | null;
  shortcode?: string;
  partyB?: string | null;
}

const STATUS: Record<MpesaPrompt['status'], string> = {
  sending: 'Sending',
  awaiting: 'Waiting for guest',
  paid: 'Paid',
  failed: 'Not paid',
  unapplied: 'Paid, not applied',
  needs_review: 'Needs checking',
};

export function useMpesaStatus(): { enabled: boolean; c2b: boolean } {
  const { property } = useSession();
  const s = useLoad(
    () => api.get<{ enabled: boolean; c2b?: boolean }>(`${base(property.code)}/mpesa/status`).catch(() => ({ enabled: false, c2b: false })),
    [property.code],
  );
  return { enabled: Boolean(s.data?.enabled), c2b: Boolean(s.data?.c2b) };
}

export function useMpesaEnabled(): boolean {
  return useMpesaStatus().enabled;
}

interface TillPayment {
  code: string;
  status: 'available' | 'used' | 'not_received';
  amount?: string;
  firstName?: string | null;
  paidAt?: string;
  tillName?: string | null;
  usedOn?: string | null;
  message?: string;
}

/**
 * The guest paid the till or paybill directly and shows the SMS: check the
 * code came in (amount, name, time), then put it on the folio once.
 */
export function MpesaCodeModal({ folio, onClose, onDone }: { folio: { id: string; number?: string }; onClose: () => void; onDone: () => void }) {
  const { property } = useSession();
  const [code, setCode] = useState('');
  const [look, setLook] = useState<TillPayment | null>(null);
  const check = useAction<TillPayment>();
  const apply = useAction<unknown>();
  const path = `${base(property.code)}/mpesa`;
  async function submit(e: React.FormEvent) {
    e.preventDefault();
    const clean = code.replace(/\s+/g, '').toUpperCase();
    setLook((await check.run(() => api.get<TillPayment>(`${path}/folio-received/${encodeURIComponent(clean)}`))) ?? null);
  }
  async function claim() {
    if (!look) return;
    const ok = await apply.run(() => api.post(`${path}/folios/${folio.id}/claim`, { code: look.code }));
    if (ok) onDone();
  }
  return (
    <Modal title="Check an M-PESA code" onClose={onClose}>
      <form className="ys-form" onSubmit={submit}>
        <p className="ys-muted">For a guest who paid the till or paybill directly. Type the code from their SMS; the payment is recorded only if Safaricom has sent it to us, and each code only once.</p>
        <Field label="M-PESA code"><input required autoFocus pattern="[A-Za-z0-9 ]{8,14}" placeholder="e.g. UL47S4YH3T" value={code} onChange={(e) => { setCode(e.target.value); setLook(null); }} /></Field>
        <ErrorText error={check.error ?? apply.error} />
        {look?.status === 'not_received' && <p>{look.message}</p>}
        {look?.status === 'used' && <p>{look.message}</p>}
        {look?.status === 'available' && (
          <p>
            <strong>Received ✓ {kes(look.amount ?? '0')}</strong> · {look.code}
            {look.firstName && ` from ${look.firstName}`}
            {look.paidAt && ` at ${new Date(look.paidAt).toLocaleString('en-KE')}`}
            {look.tillName && ` · ${look.tillName}`}
          </p>
        )}
        <div className="ys-actions">
          <button type="button" className="ys-btn ghost" onClick={onClose}>Cancel</button>
          {look?.status === 'available' ? (
            <button type="button" className="ys-btn" disabled={apply.busy} onClick={() => void claim()}>Record {kes(look.amount ?? '0')} on the folio</button>
          ) : (
            <button className="ys-btn" disabled={check.busy}>{look ? 'Check again' : 'Check code'}</button>
          )}
        </div>
      </form>
    </Modal>
  );
}

/** Sends a prompt for a folio payment or deposit and follows it until Safaricom answers. */
export function MpesaPromptModal({ folio, onClose, onDone }: { folio: { id: string; balance: { balance: string } }; onClose: () => void; onDone: () => void }) {
  const { property } = useSession();
  const owed = Number(folio.balance.balance) > 0 ? String(Math.floor(Number(folio.balance.balance))) : '';
  const [phone, setPhone] = useState('');
  const [amount, setAmount] = useState(owed);
  const [prompt, setPrompt] = useState<MpesaPrompt | null>(null);
  const action = useAction<MpesaPrompt>();
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const lastAsk = useRef(Date.now());

  useEffect(() => {
    if (!prompt || !['sending', 'awaiting'].includes(prompt.status)) return;
    timer.current = setTimeout(async () => {
      const path = `${base(property.code)}/mpesa/folio-prompts/${prompt.id}`;
      try {
        if (Date.now() - lastAsk.current > 25_000) {
          lastAsk.current = Date.now();
          setPrompt(await api.post<MpesaPrompt>(`${path}/recheck`, {}));
        } else setPrompt(await api.get<MpesaPrompt>(path));
      } catch {
        setPrompt({ ...prompt }); // try again on the next tick
      }
    }, 3000);
    return () => clearTimeout(timer.current);
  }, [prompt, property.code]);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    const res = await action.run(({ key }) =>
      api.post<MpesaPrompt>(`${base(property.code)}/mpesa/folios/${folio.id}/prompt`, { phone, amount: Number(amount).toFixed(2) }, key),
    );
    if (res) {
      lastAsk.current = Date.now();
      setPrompt(res);
    }
  }
  const finished = prompt && !['sending', 'awaiting'].includes(prompt.status);
  const close = () => (prompt ? onDone() : onClose());

  return (
    <Modal title="Send M-PESA prompt" onClose={close}>
      {!prompt ? (
        <form className="ys-form" onSubmit={submit}>
          <p className="ys-muted">The guest gets a prompt on their phone and enters their M-PESA PIN. The payment is recorded when Safaricom confirms it. Whole shillings only.</p>
          <Field label="Guest's Safaricom number"><input required inputMode="tel" placeholder="0712 345 678" value={phone} onChange={(e) => setPhone(e.target.value)} /></Field>
          <Field label="Amount (KES)"><input required inputMode="numeric" pattern="\d+" value={amount} onChange={(e) => setAmount(e.target.value)} /></Field>
          <ErrorText error={action.error} />
          <div className="ys-actions">
            <button type="button" className="ys-btn ghost" onClick={onClose}>Cancel</button>
            <button className="ys-btn" disabled={action.busy}>Send prompt</button>
          </div>
        </form>
      ) : (
        <div className="ys-form">
          <p><strong>{STATUS[prompt.status]}</strong> · {kes(prompt.amount)} to {prompt.phone}</p>
          {prompt.status === 'awaiting' && <p className="ys-muted">Ask the guest to enter their M-PESA PIN. You can close this window; the payment is still recorded when it comes in.</p>}
          {prompt.status === 'paid' && <p>M-PESA {prompt.receiptNumber}. Receipt issued on the folio.</p>}
          {prompt.status !== 'paid' && prompt.status !== 'awaiting' && <p>{prompt.note ?? prompt.resultDesc}</p>}
          <div className="ys-actions">
            {finished && prompt.status === 'failed' && <button type="button" className="ys-btn ghost" onClick={() => setPrompt(null)}>Try again</button>}
            <button type="button" className="ys-btn" onClick={close}>{finished ? 'Done' : 'Close'}</button>
          </div>
        </div>
      )}
    </Modal>
  );
}

/** Managers and accounts: every prompt, and settling the ones Safaricom could not confirm; the group sets up tills. */
export function MpesaPromptsPage() {
  const [tab, setTab] = useState<'prompts' | 'tills'>('prompts');
  return (
    <>
      <div className="ys-tabs" role="tablist">
        <button role="tab" aria-selected={tab === 'prompts'} className={`ys-btn ${tab === 'prompts' ? '' : 'ghost'}`} onClick={() => setTab('prompts')}>Prompts</button>
        <button role="tab" aria-selected={tab === 'tills'} className={`ys-btn ${tab === 'tills' ? '' : 'ghost'}`} onClick={() => setTab('tills')}>Tills</button>
      </div>
      {tab === 'prompts' ? <PromptsList /> : <TillsPage />}
    </>
  );
}

function PromptsList() {
  const { property } = useSession();
  const [status, setStatus] = useState('');
  const list = useLoad(() => api.get<MpesaPrompt[]>(`${base(property.code)}/mpesa/prompts${status ? `?status=${status}` : ''}`), [property.code, status]);
  const [resolving, setResolving] = useState<MpesaPrompt | null>(null);
  return (
    <>
      <div className="ys-page-head">
        <h1>M-PESA prompts</h1>
        <span className="spacer" />
        <select value={status} onChange={(e) => setStatus(e.target.value)} aria-label="Status">
          <option value="">All</option>
          {Object.entries(STATUS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
        </select>
        <button className="ys-btn ghost" onClick={list.reload}>Refresh</button>
      </div>
      <p className="ys-muted">"Needs checking": look for the payment on the M-PESA statement, then record it with its code or mark it not paid. "Paid, not applied": the bill was already settled or closed, so refund the guest or record it by hand.</p>
      <ErrorText error={list.error} />
      <table className="ys-table">
        <thead><tr><th>Sent</th><th>For</th><th>Amount</th><th>Phone</th><th>Till</th><th>Status</th><th>M-PESA code</th><th>Details</th><th>By</th><th /></tr></thead>
        <tbody>
          {(list.data ?? []).length === 0 && <tr><td colSpan={10} className="ys-muted">No prompts.</td></tr>}
          {(list.data ?? []).map((p) => (
            <tr key={p.id}>
              <td>{new Date(p.requestedAt).toLocaleString()}</td>
              <td>{p.checkNumber ?? p.folioNumber}</td>
              <td>{kes(p.amount)}</td>
              <td>{p.phone}</td>
              <td>{p.tillName ?? '—'}<br /><small className="ys-muted">{p.partyB ?? p.shortcode}</small></td>
              <td><span className={`ys-badge ${p.status}`}>{STATUS[p.status]}</span>{p.environment === 'sandbox' && <small className="ys-muted"> sandbox</small>}</td>
              <td>{p.receiptNumber ?? '—'}</td>
              <td>{p.note ?? p.resultDesc ?? ''}</td>
              <td>{p.requestedBy}</td>
              <td>{p.status === 'needs_review' && <button className="ys-btn ghost" onClick={() => setResolving(p)}>Settle</button>}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {resolving && <ResolveModal prompt={resolving} onClose={() => setResolving(null)} onDone={() => { setResolving(null); list.reload(); }} />}
    </>
  );
}

function ResolveModal({ prompt, onClose, onDone }: { prompt: MpesaPrompt; onClose: () => void; onDone: () => void }) {
  const { property } = useSession();
  const [outcome, setOutcome] = useState<'paid' | 'failed'>('paid');
  const [receipt, setReceipt] = useState(prompt.receiptNumber ?? '');
  const [reason, setReason] = useState('');
  const action = useAction();
  async function submit(e: React.FormEvent) {
    e.preventDefault();
    const body = outcome === 'paid' ? { outcome, receiptNumber: receipt } : { outcome, reason };
    const ok = await action.run(({ key }) => api.post(`${base(property.code)}/mpesa/prompts/${prompt.id}/resolve`, body, key));
    if (ok) onDone();
  }
  return (
    <Modal title={`Settle M-PESA prompt · ${prompt.checkNumber ?? prompt.folioNumber}`} onClose={onClose}>
      <form className="ys-form" onSubmit={submit}>
        <p>{kes(prompt.amount)} to {prompt.phone}. {prompt.note ?? prompt.resultDesc}</p>
        <Field label="On the M-PESA statement?">
          <select value={outcome} onChange={(e) => setOutcome(e.target.value as 'paid' | 'failed')}>
            <option value="paid">Yes, it was paid</option>
            <option value="failed">No, not paid</option>
          </select>
        </Field>
        {outcome === 'paid' ? (
          <Field label="M-PESA code"><input required pattern="[A-Za-z0-9]{8,12}" value={receipt} onChange={(e) => setReceipt(e.target.value.toUpperCase())} /></Field>
        ) : (
          <Field label="Reason"><input required minLength={3} value={reason} onChange={(e) => setReason(e.target.value)} /></Field>
        )}
        <ErrorText error={action.error} />
        <div className="ys-actions">
          <button type="button" className="ys-btn ghost" onClick={onClose}>Cancel</button>
          <button className="ys-btn" disabled={action.busy}>{outcome === 'paid' ? 'Record payment' : 'Mark not paid'}</button>
        </div>
      </form>
    </Modal>
  );
}

interface Till {
  id: string;
  name: string;
  kind: 'till' | 'paybill';
  shortcode: string;
  tillNumber: string | null;
  isDefault: boolean;
  isActive: boolean;
  c2bRegisteredAt?: string | null;
}
interface TillsView {
  environment: string;
  tills: Till[];
  outlets: Array<{ id: string; code: string; name: string; tillId: string | null }>;
}

/** M-PESA tills and paybills of this property, and which outlet pays into which (owner, admin, group accounts). */
function TillsPage() {
  const { property, me } = useSession();
  const canEdit = hasPermission(me.roles, 'payment.configure');
  const view = useLoad(() => api.get<TillsView>(`${base(property.code)}/mpesa/tills`), [property.code]);
  const [editing, setEditing] = useState<Till | 'new' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const v = view.data;
  const [simulating, setSimulating] = useState<Till | null>(null);
  const [busy, setBusy] = useState(false);
  async function register(t: Till) {
    setError(null);
    setBusy(true);
    try {
      await api.post(`${base(property.code)}/mpesa/tills/${t.id}/register`, {});
      view.reload();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  async function link(outletCode: string, tillId: string) {
    setError(null);
    try {
      await api.put(`${base(property.code)}/mpesa/outlets/${outletCode}/till`, { tillId: tillId || null });
      view.reload();
    } catch (e) {
      setError((e as Error).message);
    }
  }
  return (
    <>
      <div className="ys-page-head">
        <h1>M-PESA tills · {property.name}</h1>
        <span className="spacer" />
        {canEdit && <button className="ys-btn" onClick={() => setEditing('new')}>Add till or paybill</button>}
      </div>
      <p className="ys-muted">
        A prompt goes to the till linked to the bill's outlet, otherwise to the default till; reception folios use the default till.
        {v?.environment === 'sandbox' && ' This server uses the Safaricom sandbox: every prompt goes to the test paybill 174379, and the till it would use is shown.'}
        {' '}Daraja keys and passkeys are kept in the server settings, not here.
      </p>
      <ErrorText error={view.error ?? error} />
      {v && (
        <>
          <table className="ys-table">
            <thead><tr><th>Name</th><th>Type</th><th>Store / paybill number</th><th>Till number</th><th>Default</th><th>Active</th><th>Direct payments</th>{canEdit && <th />}</tr></thead>
            <tbody>
              {v.tills.length === 0 && <tr><td colSpan={8} className="ys-muted">No tills yet.</td></tr>}
              {v.tills.map((t) => (
                <tr key={t.id}>
                  <td>{t.name}</td><td>{t.kind === 'till' ? 'Till (Buy Goods)' : 'Paybill'}</td><td>{t.shortcode}</td><td>{t.tillNumber ?? '—'}</td>
                  <td>{t.isDefault ? 'Yes' : ''}</td><td>{t.isActive ? 'Yes' : 'No'}</td>
                  <td>{t.c2bRegisteredAt ? `Coming in since ${new Date(t.c2bRegisteredAt).toLocaleDateString('en-KE')}` : <span className="ys-muted">Not registered</span>}</td>
                  {canEdit && (
                    <td>
                      <button className="ys-btn ghost" onClick={() => setEditing(t)}>Edit</button>{' '}
                      <button className="ys-btn ghost" disabled={busy} onClick={() => void register(t)} title="Ask Safaricom to send this number's payments here, so staff can check codes">
                        {t.c2bRegisteredAt ? 'Register again' : 'Register with Safaricom'}
                      </button>
                      {v.environment === 'sandbox' && t.c2bRegisteredAt && <>{' '}<button className="ys-btn ghost" onClick={() => setSimulating(t)}>Test payment</button></>}
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
          <h2>Outlets</h2>
          <table className="ys-table">
            <thead><tr><th>Outlet</th><th>Pays into</th></tr></thead>
            <tbody>
              {v.outlets.map((o) => (
                <tr key={o.id}>
                  <td>{o.name} <small className="ys-muted">{o.code}</small></td>
                  <td>
                    <select disabled={!canEdit} value={o.tillId ?? ''} onChange={(e) => void link(o.code, e.target.value)} aria-label={`Till for ${o.name}`}>
                      <option value="">Default till{v.tills.find((t) => t.isDefault) ? ` (${v.tills.find((t) => t.isDefault)!.name})` : ''}</option>
                      {v.tills.filter((t) => t.isActive).map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
                    </select>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}
      {simulating && <SimulateModal till={simulating} onClose={() => setSimulating(null)} />}
      {editing && <TillModal till={editing === 'new' ? null : editing} onClose={() => setEditing(null)} onDone={() => { setEditing(null); view.reload(); }} />}
    </>
  );
}

/** Sandbox only: Safaricom sends a pretend payment straight to the till, which then shows up for staff to check. */
function SimulateModal({ till, onClose }: { till: Till; onClose: () => void }) {
  const { property } = useSession();
  const [phone, setPhone] = useState('0708374149');
  const [amount, setAmount] = useState('10');
  const [sent, setSent] = useState(false);
  const action = useAction<unknown>();
  async function submit(e: React.FormEvent) {
    e.preventDefault();
    const ok = await action.run(() => api.post(`${base(property.code)}/mpesa/tills/${till.id}/simulate`, { phone, amount: Number(amount).toFixed(2) }));
    if (ok) setSent(true);
  }
  return (
    <Modal title={`Test payment to ${till.name}`} onClose={onClose}>
      <form className="ys-form" onSubmit={submit}>
        {sent ? (
          <p>Sent. In a few seconds it appears on the waiter tablet under <strong>My sales</strong> and in the M-PESA pay window, ready to check by its code.</p>
        ) : (
          <>
            <p className="ys-muted">Sandbox only: Safaricom sends a pretend payment straight to {till.shortcode}, as if a guest paid the till without a prompt.</p>
            <Field label="Phone"><input required inputMode="tel" value={phone} onChange={(e) => setPhone(e.target.value)} /></Field>
            <Field label="Amount (KES)"><input required inputMode="numeric" pattern="\d+" value={amount} onChange={(e) => setAmount(e.target.value)} /></Field>
          </>
        )}
        <ErrorText error={action.error} />
        <div className="ys-actions">
          <button type="button" className="ys-btn ghost" onClick={onClose}>{sent ? 'Close' : 'Cancel'}</button>
          {!sent && <button className="ys-btn" disabled={action.busy}>Send test payment</button>}
        </div>
      </form>
    </Modal>
  );
}

function TillModal({ till, onClose, onDone }: { till: Till | null; onClose: () => void; onDone: () => void }) {
  const { property } = useSession();
  const [f, setF] = useState({
    name: till?.name ?? '',
    kind: till?.kind ?? 'till',
    shortcode: till?.shortcode ?? '',
    tillNumber: till?.tillNumber ?? '',
    isDefault: till?.isDefault ?? false,
    isActive: till?.isActive ?? true,
  });
  const action = useAction();
  async function submit(e: React.FormEvent) {
    e.preventDefault();
    const body = { ...f, tillNumber: f.kind === 'till' ? f.tillNumber : null };
    const ok = await action.run(({ key }) =>
      till ? api.put(`${base(property.code)}/mpesa/tills/${till.id}`, body) : api.post(`${base(property.code)}/mpesa/tills`, body, key),
    );
    if (ok) onDone();
  }
  return (
    <Modal title={till ? `Edit ${till.name}` : 'Add till or paybill'} onClose={onClose}>
      <form className="ys-form" onSubmit={submit}>
        <Field label="Name"><input required minLength={2} maxLength={60} value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} placeholder="e.g. Bars till" /></Field>
        <Field label="Type">
          <select value={f.kind} onChange={(e) => setF({ ...f, kind: e.target.value as 'till' | 'paybill' })}>
            <option value="till">Till (Buy Goods)</option>
            <option value="paybill">Paybill</option>
          </select>
        </Field>
        <Field label={f.kind === 'till' ? 'Store number (head office number)' : 'Paybill number'}>
          <input required pattern="\d{5,8}" inputMode="numeric" value={f.shortcode} onChange={(e) => setF({ ...f, shortcode: e.target.value })} />
        </Field>
        {f.kind === 'till' && (
          <Field label="Till number"><input required pattern="\d{5,8}" inputMode="numeric" value={f.tillNumber} onChange={(e) => setF({ ...f, tillNumber: e.target.value })} /></Field>
        )}
        <label className="ys-check"><input type="checkbox" checked={f.isDefault} onChange={(e) => setF({ ...f, isDefault: e.target.checked })} /> Default till for this property (reception and unlinked outlets)</label>
        <label className="ys-check"><input type="checkbox" checked={f.isActive} onChange={(e) => setF({ ...f, isActive: e.target.checked })} /> Active</label>
        <ErrorText error={action.error} />
        <div className="ys-actions">
          <button type="button" className="ys-btn ghost" onClick={onClose}>Cancel</button>
          <button className="ys-btn" disabled={action.busy}>Save</button>
        </div>
      </form>
    </Modal>
  );
}
