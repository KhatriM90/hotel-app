# Requirement traceability

Source of truth: *Hotel & Bar Web App Development Brief v1.2* (26 Oct 2026).
Covers the foundation PR (#1) and the reservations, front desk and folio PR. How to test the latter by hand: [how-to-test-reservations.md](how-to-test-reservations.md).
Status key: **Done** = satisfied for what exists today · **Partial** = foundation in place, feature work outstanding · **Not started**.

## Brief §9 non-negotiable rules

| Rule | Status | Where |
|---|---|---|
| Permanent stay/folio IDs | Done | `stays.number` and `folios.number` (`K1-ST-…`, `K1-FO-…`) are immutable columns (`app_immutable_columns`). A room move changes only the allocation; amendments never create a new stay (FD-05, AT-05). |
| Separate fulfilment, payment, posting and fiscal status | Partial | Pattern set: integration status lives in `integration_outbox`, not on source records; `app_guard_finalised()` only lets whitelisted status columns change. |
| Transactional local updates; durable pending events for external systems | Done (foundation) | `DbService.tx()`; `integration_outbox` written in the business transaction; worker never reports success it did not get. |
| Idempotency keys on POS postings, nightly charges, payment callbacks, fiscal submissions | Partial | `idempotency_keys` + `@Idempotent()` interceptor (same transaction, concurrent-safe); SAP `U_HTL_ExtRef` lookup-before-post. Applied to every reservation, check-in/out, charge, payment, reversal, document and close-day route (`frontoffice.controller.ts`). Room nights are unique per stay and date (`folio_charges (stay_id, room_night_date)`); payment references are unique per tender. |
| Decimal money, consistent rounding, snapshots | Partial | `money_amount`/`money_precise`/`rate`/`quantity` domains; `Money` class (decimal.js, half-up, allocation without lost cents). Rounding rule is provisional until the accountant signs off (BIL-08). Agreed nightly prices are stored per stay (`stay_nights`) and each charge keeps its own tax split (`folio_charge_taxes`). |
| Freeze stay for checkout (concurrency) | Done | Checkout locks property (shared), stay, then folio in a fixed order; charges take the same locks, so a charge either lands before settlement or is refused (AT-09 race tested). Closed stays are frozen by trigger (`app_stay_transition`). |
| Linked reversals, never edit/delete finalised records | Partial | `app_forbid_mutation()` (append-only) and `app_guard_finalised()` triggers, tested; attached to `audit_events`, `number_allocations`, `integration_outbox`, and now `folio_charges`, `folio_charge_taxes`, `rate_prices`, `documents`, `approvals` (append-only) and `folios` (finalised guard). Confirmed payments cannot change. A charge is cancelled only by a linked negative reversal. |
| Calendar timestamp vs business date | Partial | `properties.current_business_date` and `business_day_cutoff`; audit rows carry business date. |
| Guest balance definition | Done | `folio_balances` view: charges minus confirmed payments; pending payments shown separately and never reduce the balance; deposits count once taken. |
| POS revenue recorded once | Not started | POS/billing. |

## Requirement IDs: foundation PR

| ID | Status | Notes |
|---|---|---|
| CFG-01 | Partial | Property name, location, currency, timezone, business-day cut-off, contacts, branding JSON. No edit screen/API yet. |
| CFG-03 | Partial | The client's 43 SAP outlets are loaded (K1 19, SW 11, KM 13; migration `0007`) with type, revenue centre, alcohol flag and the verbatim SAP outlet name. Issuing warehouses, stations, tills and printer destinations not yet. |
| CFG-04 | Partial | Group → property → outlet; per-property business date; property-prefixed, gapless, group-unique numbers (`K1-INV-000123`). Per-property rates, taxes and night audit not yet. |
| CFG-05 | Partial | See the reservations PR table below. |
| SEC-01 | Done (data) | All named roles seeded, plus group roles. No user-management API yet. |
| SEC-02 | Partial | Server-side permission matrix (`packages/shared/src/roles.ts`). Approvals for rate overrides, fee waivers, charge reversals, credit transfers and room-not-ready are done (see below). Discounts, refunds, comps, stock adjustments and reopening days not yet. |
| SEC-03 | Partial | Server-side checks, scrypt passwords, JWT, deactivation effective immediately, HTTPS/HSTS via Caddy, secrets from env. Shared POS tablets: PIN sign-in tied to a registered tablet, revoked with it, automatic sign-out (Kahama meeting fixes, below). **Admin MFA, general token revocation and encryption at rest (EBS/RDS setting) are outstanding.** |
| SEC-04 | Partial | Append-only `audit_events` (actor, time, business date, record, previous/new values, reason, request id). Written for login, outlet creation, dead letters and replays. Restricted export and retention not yet. |
| SEC-06 | Done (foundation) | Postgres row-level security on every property-scoped table; API runs as non-superuser `hotel_app`; property routes narrow scope to one property. |
| BIL-04 | Partial | Idempotency and outbox status (pending/claimed/posted/failed/dead), retries with backoff. No postings exist yet. |
| BIL-07 | Partial | Database guards in place; linked charge reversals done (see below). Refunds and credit notes not yet. |
| BIL-09 | Done (this module) | See below. |
| INT-04 | Partial | Kitchen/bar tickets, bills and receipts print on Epson printers (network port 9100 or USB through Windows) via the YeaStay POS bridge on a PC at each property (`apps/pos-bridge`). ESC/POS rendered by YeaStay; printer status checked before each job; 3 tries, then the backup printer and an alert on the waiter and station screens; job status per ticket; Printers page for set-up and pairing. Printing needs the property's internet connection; TIMS devices not yet. See [printing.md](printing.md). |
| INT-01 | Partial | M-PESA Express (Daraja STK push) for POS bills and guest folios/deposits: prompt to the guest's phone, callback stored then confirmed with an STK status query, recorded once as a confirmed M-PESA payment (receipt number as reference) so SAP posting and receipts work as for typed codes; background check of late callbacks; "needs checking" and "paid, not applied" list for managers. Sandbox-tested against a fake Daraja; live sandbox test pending keys. Not yet: C2B paybill/till confirmations, per-property shortcodes, refunds through Daraja. See [mpesa-daraja.md](mpesa-daraja.md). |
| INT-09 | Partial | TEMIC20 (V20 RF) guest key cards via a bridge on each reception's encoder PC (`apps/door-lock-bridge`, HUNERF.dll): new card and copies at check-in, card for the new room after a move, expiry at check-out time plus grace, read card. Tested against a mock encoder; first real-lock test waits for the supplier's SystemCode/HotelCode. Erase at checkout waits for the supplier to document `CheckoutCard`/`ClearCard`. See [door-locks.md](door-locks.md). |
| INT-07 | Partial | Cloud outbox + HQ pull worker (outbound only) + Service Layer client + mock. |
| SAP-04 | Partial | A/R invoice mapping with branch, dimensions, UDFs; tax codes and item codes TBC from mapping workbook. |
| SAP-05 | Partial | Incoming payment mapping skeleton; invoice allocation not yet. |
| SAP-11 | Partial | Persistent queue, external unique IDs, lookup before retry, validation errors surfaced, authorised replay. Daily reconciliation not yet. |
| SAP-13 | Partial | Real BPLIds loaded: K1 = 1, SW = 4, KM = 3. Sent as `BPL_IDAssignedToInvoice`; worker refuses to post without one. Numbering series per branch not yet. |
| SAP-14 | Partial | The client's 51 SAP warehouses are loaded (`warehouses`, migration `0009`; SAP codes are numeric). Each outlet references at most one warehouse of its own property, enforced by a foreign key. 34 outlets are linked; 9 have no warehouse of their own (see below). |
| SAP-15 | Partial | Dimension 1 = property; Dimension 2 = the outlet's short code (`outlets.sap_dimension2_code`, max 8 characters, e.g. `K1COCKTL`), set per line. The 43 codes were proposed by us and approved by Manish; they must be created in SAP with the same values. |
| SAP-02 | Partial | Active SAP tax groups mirrored in `tax_codes` (I1, I2, I4, X1, C1, O1, O2, O4, X0) with rate and GL account. Items, units, price lists and warehouses not yet; no automatic sync yet. |
| INT-02 | Partial | Confirmed: one eTIMS registration for the group (KRA PIN P000598390N). `legal_entity.etims_branch_id` (default `00`, confirm against the device registration) and `next_fiscal_invoice_number()`: one gapless, append-only invoice sequence shared by all properties. Submission, OSCU/VSCU integration and credit-note links not yet. |
| SAP-20 | Done (worker) | `U_HTL_ExtRef`, `U_HTL_Property`, `U_HTL_FolioNo` sent; lookup before every attempt. UDFs must still be created in the SAP test company. `HTL_SYNCLOG` UDO not yet. |
| OPS-02 | Partial | Retry queue, duplicate protection, per-property outbox list in back office, replay endpoint. Alerts not yet. |
| OPS-03 | Partial | Back office is responsive with 44px touch targets and visible focus. |
| OPS-04 | Partial | PWA shows live connection status from the API health check and never caches API calls. |
| AT-03 | Partial | Duplicate requests and concurrent duplicates tested at API level. |
| AT-18 | Partial | See below. |
| SAP-AT04 | Done (against mock) | Commit-then-drop test: retry finds the existing document; exactly one invoice. |
| SAP-AT05 / AT12 | Partial (mock) | Outage is retryable; worker backs off and recovers. |
| SAP-AT06 | Partial (mock) | Rejected document dead-letters with SAP's message; authorised replay keeps the source event unchanged. |

## Requirement IDs: reservations, front desk and folio PR

Migrations `0010`–`0012`; API in `apps/api/src/frontoffice`; reception screens in `apps/backoffice/src/frontdesk`; tests in `apps/api/test/frontoffice.e2e-spec.ts` (37) and `packages/shared/src/frontdesk.test.ts` (13).

| ID | Status | Notes |
|---|---|---|
| RES-01 | Done | Availability calendar by room with day/week/month views, free count per room type per day, arrivals/departures per day; holds, reservations, in-house and maintenance blocks shown distinctly. Blocks are created/released on Rooms. |
| RES-02 | Done | Walk-in, phone, email, agent, website, other; dates, adults/children, room type, rate plan, source, agent and agent reference, company, notes. The booking number (`K1-BK-…`) is the confirmation reference. |
| RES-03 | Done | Enquiry → timed hold → confirmed → checked-in → checked-out, plus cancelled and no-show. Rules live in `stay_status_transitions` and a trigger, so the API cannot skip them; expired holds return to enquiry and free the room. |
| RES-04 | Done | Exclusion constraint on `room_allocations` (no overlapping live allocation per room) covers bookings, amendments, moves, blocks and holds. AT-08 tested with concurrent requests. |
| RES-05 | Done | Weekday/weekend (per plan), seasonal prices with priority and effective dates, extra-adult and child supplements, negotiated company/agent plans. Prices are append-only; each stay stores its agreed price per night. |
| RES-06 | Done | Extend, shorten, change dates, room type, rate plan, occupancy or room. Kept nights keep their price; the difference is returned and stored with who made it and who approved any override. |
| RES-07 | Done | Per-property policy (deposit type and value, due days, hold time, free-cancellation window, late-cancellation and no-show nights, refund text). Snapshot on each booking. Deposits tracked as received and then applied at check-in. Fees post to the folio; waivers need approval. **Refunds of deposits are not built (BIL-07).** Tax treatment of the fees is provisional (BIL-08). |
| RES-08 | Done | One booking, several rooms; each room is its own stay with its own guest, occupants, folio and lifecycle. |
| FD-01 | Done | Dashboard: arrivals (including late), departures, in-house, overdue check-outs, outstanding balances, room readiness by housekeeping status, arrivals whose room is not ready, open requests. |
| FD-02 | Done | Group-wide guest profiles with contacts, nationality, DOB, address, company, preferences, notes, marketing consent. Identity numbers masked everywhere; the full number needs `guest.identity` and every view is audited. Stay history is limited to the viewer's properties (see decisions). |
| FD-03 | Done | Check-in requires a valid identity document, a ready room (or manager approval), records occupants, room-charge permission and credit limit, applies deposits and the early check-in fee. |
| FD-04 | Done | Printable registration card with the property's terms, agreed rates and signature line; acknowledgement (paper, digital signature image, or staff-verified) stored on the stay. |
| FD-05 | Done | Room move changes the allocation only; stay, folio, charges and payments stay put; `room_moves` keeps the history; the old room becomes dirty. AT-05 tested. Keys history: `key_cards` stays on the stay through moves; old-room cards show as "Previous room" (INT-09, see [door-locks.md](door-locks.md)). |
| FD-06 | Done | Early check-in and late check-out fees from policy, waivers with approval, revised departure time; extensions through amendment with availability checks. |
| FD-07 | Done | Guest requests (maintenance, linen, wake-up, housekeeping, transport, other) with owner, priority, due time, status and handover notes. |
| FD-08 | Partial | Folio preview and running statement; blocks while payments are pending; posts nights still due; settles by tenders or an approved company transfer; requires zero balance; issues the invoice; closes the folio and stay; marks the room dirty. Open POS checks now block checkout (BIL-11, POS PR). **SAP posting of the folio (SAP-04) and eTIMS submission (INT-02) are not done yet.** |
| BIL-01 | Done | One folio per stay for accommodation, food, drinks, laundry, minibar and other charges, with service date, quantity, unit price, discount, outlet, reference, and a per-charge tax split. |
| BIL-06 | Done | Deposits, partial payments, several payments, split tenders in one action, a receipt per payment; pending vs confirmed (confirm or fail); references unique per tender; balance = charges − confirmed payments. *Allocation across several folios arrives with split folios (BIL-05).* |
| BIL-09 | Done | Pro forma (`PF`), running statement, final invoice (`INV`) and receipts (`RCT`) with unique, property-prefixed, gapless numbers, stored immutably with links to their booking, stay, folio or payment, and printable. Credit notes arrive with BIL-07. |
| BIL-02 | Done | Server-side checks at posting: stay checked in, outlet belongs to the same property, room-charge flag, credit limit. POS room charges use the same checks (see the POS PR). |
| BIL-07 | Partial | Charge reversal is a linked negative line with reason and manager approval; one reversal per charge. Refunds and credit notes not yet. |
| BIL-10 | Partial | Basic close-day: posts each in-house stay's room night once (unique per stay and date) and advances the business date; refuses a stale date and refuses a day that has not started yet at the property (`business_date_in_future`). The back office flags an overdue close: the header and Front desk page show how many days the business date is behind the clock (`expectedBusinessDate` = local now less the cut-off). Closing stays a manual manager action (Manish, 3 Nov 2026). Reconciliation, exception flags and closed-date locking not yet. |
| BIL-16 | Partial | Charges split VAT (O1, 16%) and catering levy (C1, 2%) as separate tax lines, configured per charge code. SAP/GL mapping arrives with posting. |
| BIL-17 | Done | Folios, charges and outlets are property-scoped by RLS; a charge from another property's outlet is refused. |
| SEC-02 | Partial | Approvals with a manager's username and password for rate overrides, fee waivers, charge reversals, credit transfers and room-not-ready; each stored in `approvals` and linked to the change. |
| CFG-02 | Done (data) | Room types (capacity, beds, amenities) and rooms (number, floor/building, sellable, active dates) for all three properties. No edit screens yet. |
| CFG-05 | Partial | Guest profiles and companies are group-wide. Room types and rate plans are per property; group-level definitions with per-property overrides are not built. |
| HK-01 | Partial | Rooms page shows and sets clean, dirty, inspected, in-progress next to occupancy and blocks; checkout and moves mark rooms dirty. The housekeeping phone app is not built. |
| AT-01 | Done | Two nights, deposit 5,000, food/drink/laundry, cash 8,000 + card 3,500, charges 16,500, balance zero (tested, and by hand per the checklist). |
| AT-04 | Partial | Manual charges to a checked-out stay, a stay with room charges off, or over the credit limit are refused with a reason (tested). Re-tested with POS room charges (POS PR). |
| AT-05 | Done | Move 101 → 205; charges stay on the stay; the next guest in 101 inherits none. |
| AT-08 | Done | Two receptionists race for the last suite, and six requests race for one room: exactly one succeeds. |
| AT-09 | Done (front desk) | A charge posted during checkout is either settled or refused; no balance appears afterwards. Re-tested with POS room charges (POS PR). |
| AT-18 | Partial | Kahama receptionist gets 403 on K1 routes and 404 for K1 ids on Kahama routes; guest stay history hides K1 stays; group accounts see all three. Consolidated reports: see the reports PR below. |

### Decisions in this PR

- **Guest profiles are shared across properties; stay history is limited to the properties the viewer can access** (confirmed by Manish Khatri, 28 Oct 2026). A Kahama receptionist sees the profile but not the guest's K1 stays, to honour AT-18. Group users see everything.
- **Charge prices include VAT 16% and catering levy 2%** (confirmed by Manish Khatri, 28 Oct 2026). Each is calculated on the net amount; any rounding cent goes to the larger tax. Rounding is still to be signed off by the accountant (BIL-08).
- **Deposits before arrival are payments on the stay's folio**, flagged as deposits. They reduce the balance once confirmed and are marked as applied at check-in.
- **Checkout on the arrival day charges one night** (confirmed by Manish Khatri, 28 Oct 2026); leaving early on later days charges the nights up to today and shortens the stay.
- **Business day runs 08:00 to 08:00** for all three properties (confirmed by Manish Khatri, 28 Oct 2026; migration `0013`). Sales between midnight and 08:00 belong to the previous business date. POS day close and the full night audit (BIL-10) will use this cut-off.
- **Seeded rates, policies, room numbers and guests are test data** for this module, not the client's real tariff.

## Requirement IDs: point of sale PR

Migrations `0014`–`0015`; API in `apps/api/src/pos`; waiter, bar and kitchen tablets in `apps/pwa/src`; back-office POS screens in `apps/backoffice/src/pos`; sample menus in `apps/api/src/seed-pos.ts`; tests in `apps/api/test/pos.e2e-spec.ts` (29), `packages/shared/src/pos.test.ts` and `apps/pwa/src/queue.test.ts`. Manual checklist: `docs/how-to-test-pos.md`.

| ID | Status | Notes |
|---|---|---|
| POS-01 | Done | Tablet POS with search, category tabs, favourites and availability; tablet and desktop layouts. No item images yet (the brief says "if useful"). |
| POS-02 | Done | Group menu with categories, items, portions (tot/double/bottle, glass/bottle), modifier groups with min/max and price deltas, preparation notes and a charge code that carries the tax category. |
| POS-03 | Done | Prices per outlet and portion (append-only history); scheduled happy-hour rules by category, weekday and time; line or check discounts and comps with reasons. Discounts above the property's free limit, and every comp, need a manager (SEC-02). |
| POS-04 | Done | Table, counter, takeaway and room service per outlet; residents (room service, charge to room) and walk-in customers. |
| POS-05 | Done | Tables per outlet, covers, assigned waiter, open checks and named bar tabs; move a check to another table. |
| POS-06 | Done | Line states draft → sent → preparing → ready → served, plus cancelled and wasted; check states open → closed or voided. Every step is in an append-only check history. |
| POS-07 | Done | Food routes to the kitchen, drinks to the outlet's bar, per outlet. Tickets show table/room/tab, server, time, modifiers and notes. Reprints are numbered and say REPRINT; cancellations print a CANCEL ticket. Tickets print automatically on the station's printer through the print bridge (INT-04), or from the browser where a station has no printer. |
| POS-08 | Done | Split by item or part quantity to a new check, merge open checks, move tables, split settlement across tenders, room charge and house account. Totals are unchanged to the cent. Split, merge and handing a check to another waiter need a reason and a supervisor (`approve.check_change`). |
| POS-09 | Done | Lookup in-house guests by room or name with eligibility and available credit; posts itemised folio charges; shows the folio and reference, or the reason it was refused. Every room charge needs a supervisor (`approve.room_charge`); a charge posted to the wrong room is moved by reversing it on that folio and posting it on the right one (`pos_room_charge_moves`, BIL-07). |
| POS-10 | Done | Cash (with change), M-PESA, card, bank transfer and other; mixed tenders; pending payments confirmed or failed; printable bill and receipt; balance due kept. M-PESA is either a typed reference or an STK prompt to the guest's phone (INT-01). Email receipts are not built. |
| POS-11 | Done | Pre-production cancellation (no approval), post-preparation waste, check void and refund are separate actions with reasons; sent items, voids and refunds need a manager; waiters can never refund. |
| POS-12 | Done | Per-outlet availability and optional daily portion counts; the outlet policy warns or blocks; disabled items cannot be sold, offline included. |
| POS-13 | Done | Cash shift with opening float, cash drops, paid in, paid out (manager), handover; blind count; expected vs counted; variance reviewed and signed by a manager. Cash payments need an open shift. |
| POS-17 | Done | Licensed hours per outlet and weekday (crossing midnight allowed); block or warn policy; a manager override with a reason is logged. Seeded hours are placeholders. |
| POS-18 | Done | Named house accounts (staff meals, directors, entertainment, other) with limits, cost centre and manager approval; reported apart from revenue and never sent to SAP as a sale. |
| POS-19 | Done | All 43 outlets have POS settings; each has its own price list, availability, routing, alcohol hours, stock policy and cut-off; copy one outlet's configuration to another, across properties for group users. |
| POS-14, 15, 16, 20 | Not started | Phase 2 (P2). The ticket screen covers the basics of POS-14: queues, age, ready, cancellation acknowledgement. |
| BIL-02 | Done | The room charge rechecks the stay, folio, room-charge flag and credit limit on the server, under the same locks as checkout. |
| BIL-03 | Done | Room charges need the guest's signature on the tablet or a staff-verified name; the method, name and signature are stored with the charge. A room number alone is never enough. |
| SEC-02 | Partial | POS approvals added: discounts over the free limit, comps, cancelling sent items, voids, refunds, cash paid-out, variance review, house-account charges and alcohol-hours overrides, each stored in `approvals`. Stock adjustments and reopening days not yet. |
| BIL-04 | Partial | Idempotency keys on every POS POST, unique payment references, pending/confirmed/failed payments. Exception reconciliation screen not yet. |
| BIL-11 | Done (POS) | Checkout is refused while the guest has an open POS check (`open_pos_checks`); a room charge racing checkout is either on the settled bill or refused. Pending SAP/eTIMS checks wait for those integrations. |
| BIL-12 | Done | A room charge is a folio charge (guest receivable), not a payment; the POS check is settled by transfer and the folio balance rises by the same amount. |
| OPS-05 | Partial | The tablet keeps the menu and queues new checks, items, sends and holds with device ids and stable idempotency keys; payments and room charges are never queued. On reconnect the queue replays once; a refused action blocks that check and is shown. Tickets need the server, so LAN printing while offline needs the print bridge (INT-04). |
| CFG-01, CFG-03 | Partial | Business-day cut-off per property with an optional per-outlet override (default 08:00), discount limit, service types, routing, alcohol hours and stock policy, each change audited. |
| SAP-04, SAP-05 | Partial (mock) | Checks settled by payment queue an A/R invoice and incoming payment (`C-WALKIN`, item `POS-<charge code>`, outlet dimension and warehouse). On a mixed check only the paid share goes now; the room share goes with the folio. No credit memo for refunds yet. |
| AT-02 | Done | A paid restaurant bill goes to SAP and never to a folio. |
| AT-03 | Done | A replayed payment or room-charge request records once; a reused M-PESA reference is refused. |
| AT-07 | Done | Bill split into M-PESA and room charge: only the unpaid part moves to the folio, itemised; SAP gets only the paid share; the sales report reconciles to zero. |
| AT-09 | Done | A room charge racing checkout lands on the settled bill or is refused (tested with concurrent requests). |
| AT-10 | Partial | Cancel unprepared (no approval), waste prepared, refund with approval; all visible on the check. Stock deduction in SAP waits for SAP-18. |
| AT-13 | Done | Float, cash sales and approved paid-out give the expected count; a short count creates a variance for review. |
| AT-14 | Partial (POS) | Waiters cannot refund; a cashier refunds with a manager. Backup restore is not tested here. |
| AT-17 | Partial | Orders keep being taken offline and sync once; room charges and payments wait. Ticket printing while offline needs INT-04. |
| AT-18 | Done (POS) | Kahama staff cannot see or sell at K1 outlets. |

### Decisions in this PR

- **Business day cut-off is per property with an optional per-outlet override** (Manish Khatri, 28 Oct 2026). Default 08:00. A change applies from the next trading day.
- **POS day close is a manual manager action per outlet** (Manish Khatri, 28 Oct 2026). It refuses while checks are open, stores the Z report and freezes it. The property's business-day close refuses while an outlet day with sales is still open; empty outlet days close themselves.
- **Room-charged sales are invoiced in SAP with the folio**, not from the POS, so a sale is invoiced once. Paid sales, and the paid share of a mixed check, are invoiced from the POS when the check closes.
- **Cash shifts belong to the cashier, not the till.** A cashier has one open shift per property, opened at one outlet, and it takes their cash at any outlet of that property. To be confirmed with the client's cashiers.
- **Seeded menus, prices, alcohol hours, house-account limits and happy hour are test data** until the client sends theirs.

### Gaps carried forward from this PR

- eTIMS fiscal receipts (INT-02); receipts say "eTIMS receipt not yet issued".
- M-PESA C2B paybill/till confirmation and unmatched-payment list (rest of INT-01); card terminals (INT-03).
- Printing while the property's internet is down (INT-04 prints through the cloud).
- SAP credit memo for POS refunds; SAP till and M-PESA clearing accounts per property (SAP-16); the walk-in customer code.
- Stock deduction and recipes in SAP (SAP-18).

## Requirement IDs: reports and downloads PR

Back office: **Daily flash**, **Hotel report**, **POS sales**, **Cash shifts** and **POS day close** each have *Download CSV (Excel)* and *PDF* buttons. API in `apps/api/src/reports`; screens in `apps/backoffice/src/reports` and `src/pos`. Guide: [how-to-use-reports.md](how-to-use-reports.md).

| ID | Status | Notes |
|---|---|---|
| RPT-02 | Done | Hotel report by business date: available, occupied and complimentary rooms, occupancy, room revenue net of tax, ADR, RevPAR, arrivals, departures, cancellations and no-shows, with breakdowns by room type and booking source and lists of cancellations and no-shows (booked value, fee charged, reason). Definitions printed on the report (§7). |
| RPT-03 | Done | POS sales by outlet, product, category, waiter and payment method; discounts, comps, voided checks and refunds listed. Shift totals in the cash-shift report. |
| RPT-04 | Done | Guest ledger (open folios and any folio with a balance: charges, paid, pending, deposit held, balance), deposits held, money received by day and method, cashier variance (cash shifts), tax summary (POS sales summary), discounts and complimentaries line by line, in-house balances and POS settlement difference (flash). |
| RPT-06 | Partial | Reports page with one card per focused report (own dates and outlet filter), Excel workbook (logo, filters, typed numbers, frozen and filterable header, A4 landscape), PDF (A4, repeated table headers, page numbers) and CSV for every report above, recent downloads list, behind the same permission and property scope as the screen. Each export is in the audit log (`report.export`). Filters: dates, property, outlet. Drill-down to transactions and staff/source filters not yet. |
| RPT-07 | Partial | Daily flash per property and consolidated: occupancy, ADR, RevPAR, room, F&B and other revenue, money received by method, cashier variances and exceptions (open checks, outlet days not closed, voids, refunds, house accounts, unsettled POS sales, arrivals not checked in, overdue departures, in-house balances, failed SAP postings). On screen and downloadable; **sending by email or WhatsApp after the night audit is not built** (no gateway yet). |
| RPT-08 | Partial | Group flash puts the properties side by side with a group total; ratios recomputed from the sums. F&B margin and bar variance wait for stock (INV-*). |
| AT-16 | Partial | POS sales reconcile to settlements (difference shown); flash revenue uses the same queries as the hotel and POS reports. |
| AT-18 | Done | Consolidated flash equals the sum of the property figures (tested); a Kahama manager cannot download K1 reports and sees only Kahama in the group view. |

New permission `report.read` (owner, admin, area manager, group accounts, manager, accountant) for the hotel and flash reports; POS reports keep `pos.report`.

Loyalty reports (LOY19, LOY21, LOY22, CLUB07) are on the loyalty PR, not merged yet; their downloads follow once it is.

## Not yet satisfied (everything else)

HK-02 onwards, MT-*, POS-14, 15, 16, 20, BIL-05, 08, 13–15, INV-*, RPT-01, RPT-05, SEC-05, SEC-07, SEC-08, OPS-01, OPS-06, INT-03–06, INT-08, INT-10, SAP-01, SAP-03, SAP-06–10, SAP-12, SAP-16–19, AT-06, AT-11, AT-12, AT-15 and SAP-AT01–03, 07–11, 13 are **not started**. SEC-03 admin MFA is still outstanding.

## Client data received (26 Oct 2026)

KRA PIN `P000598390N`; SAP branches K1 Parklands = 1, Small World = 4, Kahama = 3; active SAP tax groups; 43 outlets. All loaded by migration `0007`.

## Decisions (Manish Khatri, 26 Oct 2026)

- **eTIMS:** one registration for the group, not one per property. Fiscal invoice numbers are one group-wide sequence (migration `0008`). This replaces the brief's per-property bhfId in INT-02 and SAP-AT11.
- **Outlets:** the 43 SAP outlets are the billing outlets (the brief's 21 is superseded).
- **Catering levy:** posted as its own C1 (2%) line, separate from VAT (BIL-16).
- **SAP Dimension 2:** short outlet codes (max 8 characters) as listed in `0008`. *Superseded 30 Nov 2026, see below.*

## Decisions from the live SAP test (Manish Khatri, 30 Nov 2026, company YEASTAY_K1_INTEGRATION_POS)

- **Catering levy** is a line-level additional expense `LEVY` (code 1, tax group X0, account 20101404) at 2% of the line net; seen on the client's food and room invoices (drinks not confirmed). Menu prices are net × 1.18. It is not a C1 tax line.
- **Walk-in sales** post to one customer per outlet (e.g. C0005 PSH_MAIN KITCHEN, C0039 PSH_ACCOMODATION). Each such customer's control account is that outlet's cash-in-hand account, so the invoice itself debits cash. Whether K1 also posts a cash receipt, and to which account, is still to be confirmed (a receipt to the control account is refused); the app queues one for `U_HTL_AccCash`.
- **M-Pesa** receipts go to 11143008 LIPA NA MPESA, applied to the invoice.
- **Payment accounts live on the SAP customer master**, not in the app: UDFs `U_HTL_AccCash`, `U_HTL_AccMpesa`, `U_HTL_AccCard`, `U_HTL_AccBank` on OCRD. Payment events carry only the method; the worker reads the account (cached 10 minutes) and fails the job, replayable, if the customer has none mapped.
- **Dimension 2** uses SAP's department codes, not the `0008` outlet codes: KITCHEN, ACCOMODA, and `BAR` for K1's other outlets for now (migration `0024`). Dimension 1 is not used.
- **Sales BOMs** (rooms, dishes): the worker sends the components itself, in each component's inventory unit and from the BOM warehouse, because the Service Layer expands them from the branch default warehouse without dimensions.
- **Warehouse codes** in SAP are zero-padded (`06`); corrected in migration `0024`.

- **Output VAT 14% (O4)** is still active and stays loaded.
- **Steve's Pool Bar warehouse (44)** belongs to Small World (SWCC), despite being listed under PSH in SAP's export.

## Still open

- **Outlets with no warehouse of their own:** K1 Laundry, K1 Other Sales, K1 Rental; SW Complimentary, SW Massage; KM Laundry, KM Swimming Pool. Service outlets may need none. (K1 Guinness and Flavour got theirs on 3 Dec 2026, below.)
- **Warehouse 01 is the main store, not a bar** (Manish, 3 Dec 2026): it gets no outlet and stays off the bar list. Staff Kitchen (7) still has no outlet.
- The legal entity name.
- Pitcher & Butch is set up as a restaurant that sells alcohol, and SWCC Complimentary as a non-revenue outlet. Both are guesses to confirm.

## K1 notes (Manish Khatri, 3 Dec 2026)

- **Warehouses** (migration `0027`): Spice 02, Heaven 03, Shed 04, Klub Koffee 05, Kitchen 06, Cocktail 08, Flavour (shisha) 12, Games 31, Soccer City 35, Guinness 40. Changed: Heaven 40 → 03, Guinness none → 40, Flavour none → 12.
- **Preparation and serving choice:** food from SAP gets an optional Dry / Choma / Wet choice and drinks an optional Cold / Warm choice, printed on the kitchen and bar tickets. Packaging, Klub Koffee, cigarettes and shisha get none. Set per SAP item group (`sap_menu_groups.modifier_group_code`).
- **Every payment needs an open shift, waiters included** (Manish, 3 Dec 2026): no payment of any kind is taken or confirmed without the taker's open shift (`no_open_shift`), so once a shift closes no M-PESA, card or bank code can be claimed on it (`shift_closed`). Waiters close their shift like cashiers before the outlet day closes.
- **Bars can post to any location:** already the case, no change (Manish, 3 Dec 2026).
- **Room transfer needs approval, and a cancel needs approval too** (Manish, 3 Dec 2026): a supervisor already signs off every room charge. A cancel (`POST checks/:id/room-charge/cancel`, supervisor approval) reverses the charges on the guest's folio and opens the bill again to be paid another way. Only for a bill wholly charged to the room, guest in house, outlet day open; a bill is charged to a room once (a wrong room is a move).

## Front desk changes after the client demo (5 Nov 2026)

The client's change list and the Roomscape room dashboard prototype. How to try each one: [how-to-test-front-desk-changes.md](how-to-test-front-desk-changes.md).

| Ask | Status | Where |
|---|---|---|
| Room dashboard (prototype) | Done | **Room dashboard** page: calendar, table and room cards; day, week, month, custom (max 366 days); search and filters; occupancy/available/reserved/occupied/blocked/attention totals; CSV export with formula-safe cells. Booking state and housekeeping are separate. Edits use the existing endpoints (move, block, release, housekeeping) with their permissions and audit. API `GET /properties/:code/room-dashboard`. Occupancy = occupied ÷ (room-nights − blocked), **to be confirmed by the client**. |
| Choose a room number when booking | Done | Room-number dropdown per room line (free rooms of that type for the dates); the database still refuses a double booking (`room_unavailable`). |
| Define new travel agents | Done | **Agents and companies** page and "Add a travel agent" in the booking form. `POST/PATCH /api/companies` (`company.manage`: reception and managers). Never deleted; inactive ones hide from the booking form. |
| Nationality: all countries, searchable | Done | 249 ISO countries (`@hotel/shared` `COUNTRIES`); type-to-search picker for nationality and identity-document country. The API refuses unknown codes. |
| KRA PIN mandatory, stars on mandatory fields, configurable | Done | `guests.kra_pin`; `guest_field_rules` (group-wide): each field is mandatory, mandatory for Kenyan guests, or optional; managers edit them on **Guests**. Default: phone and nationality mandatory, KRA PIN mandatory for Kenyan guests (**to be confirmed**). Extra occupants added at check-in need only a name. |
| Policies: where to create them; policies in emails | Done | **Rates and policy › Edit policies** (managers): deposit, cancellation, times, fees, refund text, registration-card terms and new **hotel policies** (house rules), shown on the pro forma, registration card and confirmation email. |
| Booking email with pro forma, receipt, details and policies | Done (needs SMTP) | `email_outbox` (append-only content, idempotency key, retries with backoff, SKIP LOCKED claims). Queued automatically when a booking is confirmed and the booker has an email; **Send again** on the booking. Attachments are PDFs of the pro forma and receipts. Sends only when `SMTP_URL` is set; until then messages wait. |
| Pro forma at check-in | Done | "Print pro forma" and "Print registration card" in the check-in dialog. |
| ETR receipt at checkout | Not started | That is the TIMS fiscal receipt (INT-02); needs the TIMS device integration. |
| Prepaid credit: post nightly, warn the day before it runs out | Done | Day close already posts each night against the guest's credit. `GET /front-desk/credit` gives paid-through date and status; warnings on the Front desk page, the booking and the room dashboard. What "block" should do when credit reaches zero is **to be confirmed**. |
| Auto-posting on/off per guest, managers only | Done | `stays.auto_post_room_charges`, `POST /stays/:id/auto-posting` (`stay.auto_posting`: managers), reason required and audited. When off, nights are posted at checkout. |
| Credit never used for another guest | Done (already) | Payments belong to one folio; no transfer between guests exists. |
| Room transfer | Done (already) | **Move room** on the booking (FD-05); now also from the room dashboard. |
| Early departure, keep balance and nights for later (manager approval) | Not started | Next PR, after the client answers expiry and property scope. |
| Approvals sent to managers (late checkout, cancellation, refunds) | Not started | Next PR: request queue with in-app and email notification. Today a manager signs off at the desk. |
| Automatic day close at 07:59 | Not started | Waiting on Manish's decision: closing has been a manual manager action (3 Nov 2026). |
| Hune door-lock cards | Not started | Needs the lock and encoder model and the Hune SDK from the client. |

## Kahama POS meeting fixes (9 Nov 2026)

From the minutes of Kahama Mombasa's service team (waiters, supervisors). Scope agreed with Manish Khatri on 9 Nov 2026: the software fixes first, the print bridge and TIMS once the printer and TIMS device models are known. How to try them: [how-to-test-pos.md](how-to-test-pos.md), sections 17 to 19.

| Meeting item | Status | Where |
|---|---|---|
| 2.1 Slow POS, repeated taps post items twice | Done (tablet) | One action at a time on the check screen: Send, Pay and every other check action lock until the server answers (spinner), so repeated taps are ignored. Items already went to a local basket at once, and every order carries an idempotency key. A peak-hour load test is still to do. |
| 2.2 Waiters reprint bills without limit | Done | `pos_bill_prints` (append-only): every bill and receipt print with who, which tablet, total and what the bill held. A print after the bill changed is free and says UPDATED BILL; a copy of an unchanged bill, and any receipt copy, needs a reason and a manager (`approve.bill_reprint`, stored in `approvals`) and says REPRINT #n. `POST /pos/checks/:id/print` replaces the old GET. Back office **Bill reprints** report (`GET /pos/reports/bill-reprints`). |
| 2.3 The next person ends up working as the previous user | Done | Registered tablets (`pos_devices`, token hashed) with PIN sign-in by name (`POST /auth/pin-login`); PINs are scrypt-hashed, 4–6 digits, no repeats or runs, locked for 5 min after 5 wrong tries; a PIN session names its tablet, works only at its property and ends when the tablet is unregistered. Each tablet signs out after its idle time (default 2 min) and optionally after every Send or finished payment; signing out reloads the app so nothing of the previous user remains. Offline orders replay under the waiter who took them. Back office **Tablets and PINs** (`pos.device.manage`). |
| 2.4 Kitchen tickets fail to print, no warning | Done | Print bridge (INT-04): each ticket shows Printed / Not printed; 3 tries, then the backup printer; a red alert with a beep on the waiter tablets and the station screen until someone prints it again or marks it done. Epson models at Kahama still to confirm. |
| 2.5 ETR / KRA PIN receipts don't print automatically | Not started | Needs the TIMS integration (INT-02) and Kahama's TIMS device model. |
| 2.6 Deactivate items when stock runs out, allowing for store transfers | Not started | Today: manual 86 and optional daily counts (POS-12). Proposal: availability from the outlet's SAP warehouse stock (INV-02, INV-08). |
| 2.7 IT support on night shifts | Not software | Staffing. |

## POS demo notes (25 Nov 2026)

From the notes taken at the POS demo on 25 Nov 2026 (24 points). Triage with Manish Khatri in the "POS demo notes" doc. How to try them: [how-to-test-pos.md](how-to-test-pos.md), section 21.

| Point | Status | Where |
|---|---|---|
| 2 Ready alert for waiters | Done | Floor refreshes every 15 s; a beep and "Ready to pick up" for the waiter's own checks. |
| 3 Approval for split, merge, hand-over | Done | `approve.check_change`, reason required. |
| 6 Waiter name on busy tables | Done | Floor screen. |
| 7 Counter sale and bar tab for barmen only | Done | Outlet setting `counter_staff_only` (on for Kahama outlets with table service); `pos.counter` permission (bartender, cashier, supervisors). |
| 8, 13 Approval for room charges | Done | `approve.room_charge` on every room charge (threshold to confirm). |
| 9 Move a wrong room charge | Done | `POST /pos/checks/:id/room-charge/move`. |
| 14 Paid today list | Done | Tablet floor screen. |
| 15, 16, 17 Customer KRA PIN, saved customers, PIN on the bill | Done | The tablet asks once per check before the bill or payment; `pos_customers` (shared by the group, unique PIN) found by name, phone or PIN; the check keeps a copy of name, PIN and phone (`POST /pos/checks/:id/customer`); printed on the bill and the Epson slip. The PIN goes on the fiscal receipt with TIMS (INT-02). No back office customer screen yet (managers correct by API). |
| 4, 5, 18, 20, 23, 24 | Waiting on decisions | See the doc. |

