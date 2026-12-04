/**
 * Safaricom Daraja client for M-PESA Express (STK push) and its status query
 * (INT-01). Plain fetch, no SDK. Token cached until a minute before expiry.
 */

export const DARAJA_URLS = {
  sandbox: 'https://sandbox.safaricom.co.ke',
  production: 'https://api.safaricom.co.ke',
} as const;

/** Public sandbox test credentials published by Safaricom for shortcode 174379. */
export const SANDBOX_PASSKEY = 'bfb279f9aa9bdbcf158e97dd71a467cd2e0c893059b10f78e6b72ada1ed2c919';

export interface DarajaSettings {
  baseUrl: string;
  consumerKey: string;
  consumerSecret: string;
  passkey: string;
  /** BusinessShortCode: the paybill, or the store (head office) number of a till. */
  shortcode: string;
}

export type TransactionType = 'CustomerPayBillOnline' | 'CustomerBuyGoodsOnline';

export interface StkPushInput {
  /** The paybill (same as the shortcode) or the till number that receives the money. */
  partyB: string;
  transactionType: TransactionType;
  amount: number;
  phone: string;
  accountReference: string;
  description: string;
  callbackUrl: string;
}

export type StkPushResult =
  | { ok: true; merchantRequestId: string; checkoutRequestId: string; customerMessage: string }
  | { ok: false; code: string; message: string };

/**
 * Outcome of an STK status query:
 *  - paid: the guest completed the payment (ResultCode 0);
 *  - failed: a final failure (cancelled 1032, timeout 1037, wrong PIN 2001, funds 1, ...);
 *  - pending: still being processed, ask again later;
 *  - unknown: the query itself failed (network, auth); ask again later.
 */
export type StkQueryResult =
  | { state: 'paid'; resultCode: string; resultDesc: string }
  | { state: 'failed'; resultCode: string; resultDesc: string }
  | { state: 'pending' | 'unknown'; resultCode: string | null; resultDesc: string };

export class DarajaError extends Error {}

/** Daraja's timestamp: yyyyMMddHHmmss in East Africa Time (UTC+3, no daylight saving). */
export function darajaTimestamp(now: Date = new Date()): string {
  const eat = new Date(now.getTime() + 3 * 3600_000);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${eat.getUTCFullYear()}${p(eat.getUTCMonth() + 1)}${p(eat.getUTCDate())}${p(eat.getUTCHours())}${p(eat.getUTCMinutes())}${p(eat.getUTCSeconds())}`;
}

/** STK password: base64(shortcode + passkey + timestamp). */
export function stkPassword(shortcode: string, passkey: string, timestamp: string): string {
  return Buffer.from(`${shortcode}${passkey}${timestamp}`).toString('base64');
}

/** 0712 345 678, +254712345678, 254112345678 → 254712345678; null if not a Kenyan mobile number. */
export function normalisePhone(input: string): string | null {
  const digits = input.replace(/[\s()+-]/g, '');
  if (!/^\d+$/.test(digits)) return null;
  let n = digits;
  if (/^0[17]\d{8}$/.test(n)) n = `254${n.slice(1)}`;
  else if (/^[17]\d{8}$/.test(n)) n = `254${n}`;
  return /^254[17]\d{8}$/.test(n) ? n : null;
}

/** Masks the middle of a phone number for screens and logs: 2547****5678. */
export function maskPhone(phone: string): string {
  return phone.length < 8 ? phone : `${phone.slice(0, 4)}****${phone.slice(-4)}`;
}

// ResultCodes that mean "not finished yet" rather than a final failure.
const STILL_PROCESSING = new Set(['500.001.1001', '4999']);

export class DarajaClient {
  private token: { value: string; expiresAt: number } | null = null;

  constructor(
    private readonly s: DarajaSettings,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  private async accessToken(): Promise<string> {
    if (this.token && this.token.expiresAt > Date.now()) return this.token.value;
    const basic = Buffer.from(`${this.s.consumerKey}:${this.s.consumerSecret}`).toString('base64');
    const res = await this.fetchImpl(`${this.s.baseUrl}/oauth/v1/generate?grant_type=client_credentials`, {
      headers: { Authorization: `Basic ${basic}` },
      signal: AbortSignal.timeout(15_000),
    });
    const body = (await res.json().catch(() => ({}))) as { access_token?: string; expires_in?: string | number; errorMessage?: string };
    if (!res.ok || !body.access_token) {
      throw new DarajaError(`Daraja sign-in failed (${res.status}${body.errorMessage ? `: ${body.errorMessage}` : ''}); check the consumer key and secret`);
    }
    const ttl = Math.max(60, Number(body.expires_in ?? 3599) - 60);
    this.token = { value: body.access_token, expiresAt: Date.now() + ttl * 1000 };
    return body.access_token;
  }

  private async post(path: string, payload: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
    const token = await this.accessToken();
    const res = await this.fetchImpl(`${this.s.baseUrl}${path}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(20_000),
    });
    if (res.status === 401) this.token = null;
    const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    return { status: res.status, body };
  }

  async stkPush(x: StkPushInput, now: Date = new Date()): Promise<StkPushResult> {
    const timestamp = darajaTimestamp(now);
    const { status, body } = await this.post('/mpesa/stkpush/v1/processrequest', {
      BusinessShortCode: this.s.shortcode,
      Password: stkPassword(this.s.shortcode, this.s.passkey, timestamp),
      Timestamp: timestamp,
      TransactionType: x.transactionType,
      Amount: x.amount,
      PartyA: x.phone,
      PartyB: x.partyB,
      PhoneNumber: x.phone,
      CallBackURL: x.callbackUrl,
      AccountReference: x.accountReference.slice(0, 12),
      TransactionDesc: x.description.slice(0, 13),
    });
    if (status === 200 && String(body.ResponseCode) === '0' && body.CheckoutRequestID) {
      return {
        ok: true,
        merchantRequestId: String(body.MerchantRequestID ?? ''),
        checkoutRequestId: String(body.CheckoutRequestID),
        customerMessage: String(body.CustomerMessage ?? ''),
      };
    }
    return {
      ok: false,
      code: String(body.errorCode ?? body.ResponseCode ?? status),
      message: String(body.errorMessage ?? body.ResponseDescription ?? `HTTP ${status}`),
    };
  }

  /**
   * Registers where Safaricom sends confirmations of payments straight to this
   * shortcode (C2B). Safaricom refuses URLs containing words such as "mpesa".
   */
  async registerC2b(confirmationUrl: string, validationUrl: string): Promise<{ ok: boolean; message: string }> {
    const { status, body } = await this.post('/mpesa/c2b/v2/registerurl', {
      ShortCode: this.s.shortcode,
      ResponseType: 'Completed',
      ConfirmationURL: confirmationUrl,
      ValidationURL: validationUrl,
    });
    const ok = status === 200 && ['0', '00000000'].includes(String(body.ResponseCode ?? body.responseCode ?? ''));
    return { ok, message: String(body.ResponseDescription ?? body.errorMessage ?? `HTTP ${status}`) };
  }

  /** Sandbox only: pretends a customer paid this shortcode directly. */
  async simulateC2b(x: { amount: number; phone: string; billRef: string; commandId: 'CustomerPayBillOnline' | 'CustomerBuyGoodsOnline' }) {
    const { status, body } = await this.post('/mpesa/c2b/v1/simulate', {
      ShortCode: this.s.shortcode,
      CommandID: x.commandId,
      Amount: x.amount,
      Msisdn: x.phone,
      BillRefNumber: x.billRef,
    });
    return { ok: status === 200 && String(body.ResponseCode ?? '') === '0', message: String(body.ResponseDescription ?? body.errorMessage ?? `HTTP ${status}`) };
  }

  async stkQuery(checkoutRequestId: string, now: Date = new Date()): Promise<StkQueryResult> {
    const timestamp = darajaTimestamp(now);
    let r: { status: number; body: Record<string, unknown> };
    try {
      r = await this.post('/mpesa/stkpushquery/v1/query', {
        BusinessShortCode: this.s.shortcode,
        Password: stkPassword(this.s.shortcode, this.s.passkey, timestamp),
        Timestamp: timestamp,
        CheckoutRequestID: checkoutRequestId,
      });
    } catch (err) {
      return { state: 'unknown', resultCode: null, resultDesc: (err as Error).message };
    }
    const { body } = r;
    const errorCode = body.errorCode == null ? null : String(body.errorCode);
    if (errorCode) {
      return STILL_PROCESSING.has(errorCode)
        ? { state: 'pending', resultCode: errorCode, resultDesc: String(body.errorMessage ?? 'Still being processed') }
        : { state: 'unknown', resultCode: errorCode, resultDesc: String(body.errorMessage ?? `HTTP ${r.status}`) };
    }
    if (body.ResultCode == null) return { state: 'unknown', resultCode: null, resultDesc: `HTTP ${r.status}` };
    const resultCode = String(body.ResultCode);
    const resultDesc = String(body.ResultDesc ?? '');
    if (resultCode === '0') return { state: 'paid', resultCode, resultDesc };
    if (STILL_PROCESSING.has(resultCode)) return { state: 'pending', resultCode, resultDesc };
    return { state: 'failed', resultCode, resultDesc };
  }
}

export interface C2bConfirmation {
  transId: string;
  amount: string;
  transTime: Date | null;
  transactionType: string | null;
  businessShortcode: string;
  billRef: string | null;
  msisdn: string | null;
  firstName: string | null;
}

/** Daraja's TransTime yyyyMMddHHmmss (East Africa Time) as an instant. */
export function parseDarajaTime(v: unknown): Date | null {
  const m = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})$/.exec(String(v ?? ''));
  if (!m) return null;
  return new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4] - 3, +m[5], +m[6]));
}

/** A C2B confirmation body (payment straight to a till or paybill), read defensively. */
export function parseC2bConfirmation(body: unknown): C2bConfirmation | null {
  const b = (body ?? {}) as Record<string, unknown>;
  const transId = String(b.TransID ?? '').trim().toUpperCase();
  const amount = String(b.TransAmount ?? '').trim();
  const shortcode = String(b.BusinessShortCode ?? '').trim();
  if (!/^[A-Z0-9]{8,12}$/.test(transId) || !/^\d+(\.\d{1,2})?$/.test(amount) || Number(amount) <= 0 || !/^\d{5,8}$/.test(shortcode)) return null;
  const str = (v: unknown) => (v == null || String(v).trim() === '' ? null : String(v).trim().slice(0, 100));
  return {
    transId,
    amount,
    transTime: parseDarajaTime(b.TransTime),
    transactionType: str(b.TransactionType),
    businessShortcode: shortcode,
    billRef: str(b.BillRefNumber),
    msisdn: str(b.MSISDN),
    firstName: str(b.FirstName),
  };
}

/** The fields of an stkCallback body that matter, read defensively. */
export interface StkCallback {
  merchantRequestId: string | null;
  checkoutRequestId: string;
  resultCode: string;
  resultDesc: string;
  amount: string | null;
  receiptNumber: string | null;
  transactionDate: string | null;
  phone: string | null;
}

export function parseStkCallback(body: unknown): StkCallback | null {
  const cb = (body as { Body?: { stkCallback?: Record<string, unknown> } })?.Body?.stkCallback;
  if (!cb || typeof cb.CheckoutRequestID !== 'string' || cb.ResultCode == null) return null;
  const items = ((cb.CallbackMetadata as { Item?: Array<{ Name?: string; Value?: unknown }> } | undefined)?.Item ?? []).filter(Boolean);
  const item = (name: string) => {
    const v = items.find((i) => i.Name === name)?.Value;
    return v == null ? null : String(v);
  };
  const receipt = item('MpesaReceiptNumber');
  return {
    merchantRequestId: cb.MerchantRequestID == null ? null : String(cb.MerchantRequestID),
    checkoutRequestId: cb.CheckoutRequestID,
    resultCode: String(cb.ResultCode),
    resultDesc: String(cb.ResultDesc ?? ''),
    amount: item('Amount'),
    receiptNumber: receipt && /^[A-Z0-9]{8,12}$/i.test(receipt) ? receipt.toUpperCase() : null,
    transactionDate: item('TransactionDate'),
    phone: item('PhoneNumber'),
  };
}
