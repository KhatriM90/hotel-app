-- 0028: M-PESA Express (Daraja STK push) for POS bills and guest folios (INT-01).
--
-- A cashier, waiter or receptionist sends a payment prompt to the guest's
-- phone. Each prompt is one row here. Safaricom's callback is only a hint:
-- the API confirms the outcome with an STK status query before anything is
-- recorded. A successful prompt becomes ONE ordinary confirmed M-PESA payment
-- (pos_payments or folio_payments) whose reference is the M-PESA receipt
-- number, so SAP posting, receipts and reports work exactly as for a typed
-- M-PESA code, and the unique reference indexes stop a resent callback from
-- paying twice (§9 idempotency, BIL-04, AT-03).
--
-- Statuses:
--   sending       row saved, request to Safaricom in flight
--   awaiting      Safaricom accepted the prompt; waiting for the guest's PIN
--   paid          verified and recorded as a payment (payment id set)
--   failed        cancelled by the guest, timed out, wrong PIN, no funds, or rejected
--   unapplied     money received but the bill/folio could no longer take it
--                 (closed, or already paid another way): refund or move it by hand
--   needs_review  outcome or receipt could not be verified automatically;
--                 staff check the M-PESA statement and settle it by hand

CREATE TABLE mpesa_stk_requests (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  property_id         uuid NOT NULL REFERENCES properties (id),
  check_id            uuid,
  folio_id            uuid,
  amount              money_amount NOT NULL CHECK (amount > 0 AND amount = trunc(amount)),
  phone               text NOT NULL CHECK (phone ~ '^254[17][0-9]{8}$'),
  account_reference   text NOT NULL CHECK (length(account_reference) BETWEEN 1 AND 12),
  environment         text NOT NULL CHECK (environment IN ('sandbox', 'production')),
  shortcode           text NOT NULL,
  idempotency_key     text NOT NULL UNIQUE,
  status              text NOT NULL DEFAULT 'sending'
                        CHECK (status IN ('sending', 'awaiting', 'paid', 'failed', 'unapplied', 'needs_review')),
  merchant_request_id text,
  checkout_request_id text UNIQUE,
  result_code         text,
  result_desc         text,
  receipt_number      text,
  paid_amount         money_amount,
  paid_phone          text,
  transaction_date    text,
  callback_payload    jsonb,
  callback_at         timestamptz,
  query_attempts      integer NOT NULL DEFAULT 0,
  last_query_at       timestamptz,
  pos_payment_id      uuid REFERENCES pos_payments (id),
  folio_payment_id    uuid REFERENCES folio_payments (id),
  note                text,
  requested_by        uuid NOT NULL REFERENCES users (id),
  requested_at        timestamptz NOT NULL DEFAULT clock_timestamp(),
  resolved_by         uuid REFERENCES users (id),
  finished_at         timestamptz,
  UNIQUE (id, property_id),
  FOREIGN KEY (check_id, property_id) REFERENCES pos_checks (id, property_id),
  FOREIGN KEY (folio_id, property_id) REFERENCES folios (id, property_id),
  CHECK (num_nonnulls(check_id, folio_id) = 1),
  CHECK (status <> 'paid' OR (receipt_number IS NOT NULL AND num_nonnulls(pos_payment_id, folio_payment_id) = 1)),
  CHECK ((status IN ('sending', 'awaiting', 'needs_review')) = (finished_at IS NULL))
);
CREATE INDEX mpesa_stk_requests_check ON mpesa_stk_requests (check_id) WHERE check_id IS NOT NULL;
CREATE INDEX mpesa_stk_requests_folio ON mpesa_stk_requests (folio_id) WHERE folio_id IS NOT NULL;
CREATE INDEX mpesa_stk_requests_open ON mpesa_stk_requests (requested_at) WHERE status IN ('sending', 'awaiting');
-- One live prompt per bill or folio, so a guest is never asked twice for the same money.
CREATE UNIQUE INDEX mpesa_stk_requests_one_live ON mpesa_stk_requests (coalesce(check_id, folio_id))
  WHERE status IN ('sending', 'awaiting');
-- An M-PESA receipt is claimed by one prompt only.
CREATE UNIQUE INDEX mpesa_stk_requests_receipt_uq ON mpesa_stk_requests (upper(receipt_number)) WHERE receipt_number IS NOT NULL;

-- A finished prompt is final: it may only leave needs_review (resolved by staff).
CREATE FUNCTION app_mpesa_stk_rules() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.property_id IS DISTINCT FROM OLD.property_id OR NEW.check_id IS DISTINCT FROM OLD.check_id
     OR NEW.folio_id IS DISTINCT FROM OLD.folio_id OR NEW.amount IS DISTINCT FROM OLD.amount
     OR NEW.phone IS DISTINCT FROM OLD.phone OR NEW.idempotency_key IS DISTINCT FROM OLD.idempotency_key
     OR NEW.requested_by IS DISTINCT FROM OLD.requested_by OR NEW.requested_at IS DISTINCT FROM OLD.requested_at THEN
    RAISE EXCEPTION 'M-PESA request % cannot change what was asked for', OLD.id USING ERRCODE = 'HT002';
  END IF;
  IF OLD.status IN ('paid', 'failed', 'unapplied') AND NEW IS DISTINCT FROM OLD THEN
    RAISE EXCEPTION 'M-PESA request % is % and final', OLD.id, OLD.status USING ERRCODE = 'HT002';
  END IF;
  IF OLD.checkout_request_id IS NOT NULL AND NEW.checkout_request_id IS DISTINCT FROM OLD.checkout_request_id THEN
    RAISE EXCEPTION 'M-PESA request % already has a checkout id', OLD.id USING ERRCODE = 'HT002';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER mpesa_stk_requests_rules BEFORE UPDATE ON mpesa_stk_requests
  FOR EACH ROW EXECUTE FUNCTION app_mpesa_stk_rules();
CREATE TRIGGER mpesa_stk_requests_no_delete BEFORE DELETE ON mpesa_stk_requests
  FOR EACH ROW EXECUTE FUNCTION app_forbid_mutation();

ALTER TABLE mpesa_stk_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE mpesa_stk_requests FORCE ROW LEVEL SECURITY;
CREATE POLICY mpesa_stk_requests_scope ON mpesa_stk_requests
  USING (app_property_visible(property_id)) WITH CHECK (app_property_visible(property_id));
GRANT SELECT, INSERT, UPDATE ON mpesa_stk_requests TO hotel_app;
