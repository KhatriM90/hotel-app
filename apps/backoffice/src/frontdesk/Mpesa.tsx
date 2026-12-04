import { useEffect, useRef, useState } from 'react';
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
}

const STATUS: Record<MpesaPrompt['status'], string> = {
  sending: 'Sending',
  awaiting: 'Waiting for guest',
  paid: 'Paid',
  failed: 'Not paid',
  unapplied: 'Paid, not applied',
  needs_review: 'Needs checking',
};

export function useMpesaEnabled(): boolean {
  const { property } = useSession();
  const s = useLoad(() => api.get<{ enabled: boolean }>(`${base(property.code)}/mpesa/status`).catch(() => ({ enabled: false })), [property.code]);
  return Boolean(s.data?.enabled);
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

/** Managers and accounts: every prompt, and settling the ones Safaricom could not confirm. */
export function MpesaPromptsPage() {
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
        <thead><tr><th>Sent</th><th>For</th><th>Amount</th><th>Phone</th><th>Status</th><th>M-PESA code</th><th>Details</th><th>By</th><th /></tr></thead>
        <tbody>
          {(list.data ?? []).length === 0 && <tr><td colSpan={9} className="ys-muted">No prompts.</td></tr>}
          {(list.data ?? []).map((p) => (
            <tr key={p.id}>
              <td>{new Date(p.requestedAt).toLocaleString()}</td>
              <td>{p.checkNumber ?? p.folioNumber}</td>
              <td>{kes(p.amount)}</td>
              <td>{p.phone}</td>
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
