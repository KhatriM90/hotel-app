# M-PESA Express (Daraja STK push) — INT-01

Staff send a payment prompt to the guest's phone; the guest enters their M-PESA
PIN; the payment appears on the bill or folio by itself.

## Where it is

| Screen | How |
| --- | --- |
| Waiter / cashier tablet (`/pwa/`) | Pay → tender **M-PESA** → "Send a prompt to the guest's phone" → phone number. A window follows the prompt; the bill shows "M-PESA prompt to 2547****4149 · Check" and refreshes itself every few seconds until Safaricom answers. "Guest already paid: type the M-PESA code" is the old manual way and still works. |
| Reception folio (back office) | **M-PESA prompt** button next to Take payment (deposits before arrival too). |
| Back office → **M-PESA prompts** | Every prompt. Managers settle "Needs checking" ones against the M-PESA statement. |

## How a prompt is handled

1. The bill/folio is checked and a prompt row saved (`mpesa_stk_requests`, migration 0028). One live prompt per bill; the client's `Idempotency-Key` is unique, so a retried tap never prompts twice. Whole shillings only, never more than is due; the amount is held back from other tenders while the prompt waits.
2. Safaricom is asked to prompt the phone (`/mpesa/stkpush/v1/processrequest`). A refusal (bad number, wrong keys) fails the prompt at once.
3. Safaricom calls `https://<site>/api/integrations/mpesa/stk-callback/<MPESA_CALLBACK_TOKEN>`. The callback is stored.
4. A **success** callback that carries a receipt number and **exactly the amount asked for** is recorded at once as **one** confirmed M-PESA payment whose reference is the receipt number. POS bills close and go to SAP (invoice + MPESA incoming payment) exactly like a typed M-PESA code; folios get a receipt. The STK status query (`/mpesa/stkpushquery/v1/query`) then double-checks it in the background (about 5 s, 20 s, 1 min, 3 min); a final "not paid" from the query is logged and written to the audit trail (`mpesa.verify_mismatch`) for accounts to check. Anything else (a failure code, a different amount, no receipt) is settled by the status query, not by the callback. Resent callbacks are ignored; the unique reference indexes stop the same code being used twice.
   Why: on the first sandbox test (4 Dec 2026) the callback arrived 2 s after the PIN but the status query took about a minute to agree.
5. Cancelled (1032), timed out (1037), wrong PIN (2001), no funds (1) → "Not paid", nothing recorded; the bill is free for another try.
6. A sweep every 15 s queries prompts whose callback is late. Paid but no receipt after 2 minutes, wrong amount, a receipt already used, or no answer after 5 minutes → **Needs checking**. Money for a bill that was voided or settled meanwhile → **Paid, not applied** (refund or record by hand).

## Tills per property and outlet

K1 has three tills and each other property its own (4 Dec 2026). Back office → **M-PESA prompts → Tills** (owner, admin and group accounts edit; managers see):

- Add each **till** (Buy Goods: its **store number** and **till number**) or **paybill** (its number). Mark one as the property's **default**.
- Link each outlet to its till. An outlet with no link, and every reception folio, uses the default till.
- A prompt remembers the till, store number and till number it used, so its status checks go to the same place and the prompts list shows where the money went.
- Daraja keys and passkeys are **not** stored in the database. Each store/paybill number needs an entry in `MPESA_STORES` on the server (or uses the server-wide `MPESA_CONSUMER_KEY`/`SECRET`/`PASSKEY`). A till whose store has no keys is refused before anything is sent.
- On the **sandbox** every prompt goes to the test paybill 174379 (Safaricom has no test tills); the till it would use is still recorded. The first real till test is a small live payment.
- In production, an outlet with no linked till and no default till cannot send prompts (unless `MPESA_SHORTCODE` is set server-wide).

## Guest paid the till directly (C2B)

Guests often pay the till without a prompt and show the waiter the SMS (4 Dec 2026). Safaricom sends a confirmation for every payment into a registered number; each is kept once, by its M-PESA code (`mpesa_c2b_payments`, migration 0030).

- **Register** each till once: back office → M-PESA prompts → Tills → **Register with Safaricom** (owner, admin, group accounts). The addresses are `<MPESA_CALLBACK_BASE_URL>/api/integrations/c2b/<token>/confirmation` and `/validation` (Safaricom refuses addresses containing "mpesa"). Safe to repeat. In production, registering for a live store needs that store's Daraja app to have the C2B product.
- Once a property has a registered till, the **waiter tablet** Pay → M-PESA offers *Guest paid to the till: check the M-PESA code*. It lists payments to the till in the last 12 hours that are on no bill (this outlet's till first; tap one to use it). The waiter types or taps the code and sees **amount, first name, time and till** before putting it on the bill. Not received yet → "Check again". Already used → which bill it went to. More than is due → a manager handles it.
- **My sales** on the tablet also lists "M-PESA paid to the till, not on a bill yet".
- Reception: the folio has **Check M-PESA code** for a guest who paid directly (deposit or balance).
- The result is an ordinary confirmed M-PESA payment with the code as its reference, so receipts, reports and SAP work as before. A code already recorded by a prompt or typed by hand shows as used. One code pays one bill once.
- A payment to a number that matches no till here is kept without a property and can be taken by the first property that applies it (audited as `mpesa.c2b_claim`).
- On the sandbox, **Test payment** next to a registered till asks Safaricom to send a pretend direct payment.

## Settings (per stack, `deploy/env/<stack>.env`)

| Variable | Sandbox | Production |
| --- | --- | --- |
| `MPESA_ENV` | `sandbox` | `production` |
| `MPESA_CONSUMER_KEY` / `MPESA_CONSUMER_SECRET` | from your app at developer.safaricom.co.ke → My Apps | from the production app after Go Live |
| `MPESA_PASSKEY` | leave empty (public sandbox passkey is built in) | Lipa na M-PESA Online passkey Safaricom emails after Go Live |
| `MPESA_SHORTCODE` | leave empty (`174379`) | usually empty: tills are set up per property in the back office. Only for a single server-wide paybill/store |
| `MPESA_TRANSACTION_TYPE` | leave empty (paybill) | only with `MPESA_SHORTCODE`: `CustomerPayBillOnline` or `CustomerBuyGoodsOnline` |
| `MPESA_PARTY_B` | leave empty | only with `MPESA_SHORTCODE`: the till number for Buy Goods |
| `MPESA_CALLBACK_BASE_URL` | `https://yeastay-test.duckdns.org` | the live site's address |
| `MPESA_CALLBACK_TOKEN` | `openssl rand -hex 24` | a different `openssl rand -hex 24` |
| `MPESA_STORES` | leave empty | JSON of keys per store/paybill number: `{"600100":{"consumerKey":"…","consumerSecret":"…","passkey":"…"}}` |

Prompts stay switched off until the key, secret, callback URL and token are set. The callback must be public HTTPS; the DuckDNS name follows the EC2's changing IP, so it keeps working after restarts.

## Testing on the sandbox

1. Put the sandbox key and secret plus a callback token in `deploy/env/test.env`, then rebuild and restart the test API (`docker compose -p hotel-test --env-file deploy/env/test.env -f deploy/compose.stack.yaml up -d --build api`). Migration 0028 runs on start.
2. On a tablet at K1, open a small bill (e.g. a soda), Pay → M-PESA → Send a prompt, using a real Safaricom number. Sandbox prompts reach real Safaricom phones; no real money moves.
3. Enter the PIN on the phone. Within seconds the tablet shows **Paid ✓**, the bill closes, and SAP postings show the invoice and the MPESA receipt.
4. Try Cancel on the phone and letting it time out: the tablet shows "Not paid" and nothing is recorded.
5. Back office → M-PESA prompts shows them all (marked "sandbox").

The sandbox sometimes answers status queries slowly or with "being processed"; the sweep keeps asking for 5 minutes before handing over to a person.

## Automated tests

`apps/api/test/mpesa.e2e-spec.ts` runs the whole flow against a fake Daraja server (success, repeated callback, cancel, matching callback recorded before the query agrees, wrong-amount callback left to the query, refused prompt, whole shillings and overpayment, split with cash, voided bill → unapplied, wrong amount → review, missing callback → review, duplicate code, property isolation, folio deposit, and direct till payments: registration, confirmation stored once, code check, apply once, overpayment, code already used by a prompt, unassigned payment taken by a folio, sandbox test payment). `apps/api/src/payments/daraja.spec.ts` covers the helpers.

## Not built yet

- A manager's screen for direct payments nobody claimed (refund or move), and an overpayment path for a waiter.
- Refunds through Daraja (B2C/reversal); refunds stay manual in the M-PESA portal.
- SAP posting of folio payments (same as typed folio payments today).
