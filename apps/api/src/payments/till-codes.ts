import { hasPermission } from '@hotel/shared';
import { requestContext } from '../db/request-context';

/**
 * Waiters and bartenders see only the last 4 characters of an M-PESA code
 * paid straight to a till (Manish, 23 Dec 2026), so a code shown on a tablet
 * cannot be reused for another guest. They still type the full code from the
 * guest's SMS to check and apply it. Staff who confirm payments (cashiers,
 * reception, managers, accounts) see the whole code.
 */
export function seesFullTillCodes(): boolean {
  return hasPermission(requestContext.get()?.user?.roles ?? [], 'payment.confirm');
}

/** e.g. ••••YH3T */
export function maskTillCode(code: string): string {
  return `••••${code.slice(-4)}`;
}

/** A POS payment's reference, masked for this viewer when it came from a till payment. `p` is pos_payments. */
export function posReferenceSql(): string {
  if (seesFullTillCodes()) return 'p.reference';
  return `CASE WHEN EXISTS (SELECT 1 FROM mpesa_c2b_payments tc WHERE tc.pos_payment_id = p.id) THEN '••••' || right(p.reference, 4) ELSE p.reference END`;
}
