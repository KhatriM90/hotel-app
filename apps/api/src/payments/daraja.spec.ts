import { darajaTimestamp, maskPhone, normalisePhone, parseStkCallback, stkPassword } from './daraja.client';
import { accountReference, describeFailure } from './mpesa.service';

describe('Daraja helpers (INT-01)', () => {
  it('timestamps in East Africa Time', () => {
    expect(darajaTimestamp(new Date('2026-12-04T21:30:05Z'))).toBe('20261205003005');
  });

  it('builds the STK password as base64(shortcode + passkey + timestamp)', () => {
    expect(Buffer.from(stkPassword('174379', 'pk', '20261204120000'), 'base64').toString()).toBe('174379pk20261204120000');
  });

  it.each([
    ['0712 345 678', '254712345678'],
    ['+254 712-345-678', '254712345678'],
    ['254112345678', '254112345678'],
    ['0112345678', '254112345678'],
    ['712345678', '254712345678'],
    ['0212345678', null],
    ['2547123', null],
    ['07123456789', null],
    ['abc', null],
  ])('normalises %s', (input, out) => expect(normalisePhone(input)).toBe(out));

  it('masks phones and shortens references to 12 letters/digits', () => {
    expect(maskPhone('254712345678')).toBe('2547****5678');
    expect(accountReference('K1-CHK-000046')).toBe('K1CHK000046');
    expect(accountReference('SW-FOL-2026-000123')).toBe('OL2026000123');
    expect(accountReference('---')).toBe('YEASTAY');
  });

  it('reads a successful callback and ignores junk', () => {
    const cb = parseStkCallback({
      Body: {
        stkCallback: {
          MerchantRequestID: '29115-34620561-1', CheckoutRequestID: 'ws_CO_191220191020363925', ResultCode: 0, ResultDesc: 'ok',
          CallbackMetadata: { Item: [{ Name: 'Amount', Value: 1.0 }, { Name: 'MpesaReceiptNumber', Value: 'nlj7rt61sv' }, { Name: 'Balance' },
            { Name: 'TransactionDate', Value: 20191219102115 }, { Name: 'PhoneNumber', Value: 254708374149 }] },
        },
      },
    });
    expect(cb).toEqual({
      merchantRequestId: '29115-34620561-1', checkoutRequestId: 'ws_CO_191220191020363925', resultCode: '0', resultDesc: 'ok',
      amount: '1', receiptNumber: 'NLJ7RT61SV', transactionDate: '20191219102115', phone: '254708374149',
    });
    expect(parseStkCallback({})).toBeNull();
    expect(parseStkCallback({ Body: { stkCallback: { CheckoutRequestID: 'x', ResultCode: 1032, ResultDesc: 'Request cancelled by user' } } })?.receiptNumber).toBeNull();
  });

  it('explains common failures in plain words', () => {
    expect(describeFailure('1032', 'Request cancelled by user')).toBe('The guest cancelled the prompt (1032)');
    expect(describeFailure('9999', 'Odd')).toBe('Odd (9999)');
  });
});
