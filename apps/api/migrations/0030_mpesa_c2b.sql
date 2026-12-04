-- 0030: M-PESA payments made straight to a till or paybill (C2B, INT-01).
--
-- Guests often pay the till without a prompt and show the waitress the
-- M-PESA SMS (Manish Khatri, 4 Dec 2026). Safaricom sends a confirmation for
-- every payment into a registered shortcode; each is kept here once (by its
-- M-PESA code) and stays "unclaimed" until staff apply it to a bill or folio,
-- which records an ordinary confirmed M-PESA payment with that code. The
-- unique reference indexes on pos_payments / folio_payments, and the claim
-- columns here, make sure one code pays one bill once.

CREATE TABLE mpesa_c2b_payments (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  -- The property whose till received it; null when the shortcode matches no till (a manager assigns it on claim).
  property_id        uuid REFERENCES properties (id),
  till_id            uuid REFERENCES mpesa_tills (id),
  trans_id           text NOT NULL CHECK (trans_id ~ '^[A-Z0-9]{8,12}$'),
  amount             money_amount NOT NULL CHECK (amount > 0),
  trans_time         timestamptz,
  transaction_type   text,
  business_shortcode text NOT NULL,
  bill_ref           text,
  msisdn             text,
  first_name         text,
  payload            jsonb NOT NULL,
  received_at        timestamptz NOT NULL DEFAULT clock_timestamp(),
  -- Claim: applied to exactly one POS payment or folio payment.
  pos_payment_id     uuid REFERENCES pos_payments (id),
  folio_payment_id   uuid REFERENCES folio_payments (id),
  claimed_by         uuid REFERENCES users (id),
  claimed_at         timestamptz,
  CHECK (num_nonnulls(pos_payment_id, folio_payment_id) <= 1),
  CHECK ((claimed_at IS NULL) = (num_nonnulls(pos_payment_id, folio_payment_id) = 0))
);
CREATE UNIQUE INDEX mpesa_c2b_payments_trans_uq ON mpesa_c2b_payments (trans_id);
CREATE INDEX mpesa_c2b_payments_unclaimed ON mpesa_c2b_payments (property_id, received_at DESC) WHERE claimed_at IS NULL;

-- What Safaricom sent never changes; a claim is made once.
CREATE FUNCTION app_mpesa_c2b_rules() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.trans_id IS DISTINCT FROM OLD.trans_id OR NEW.amount IS DISTINCT FROM OLD.amount OR NEW.payload IS DISTINCT FROM OLD.payload
     OR NEW.business_shortcode IS DISTINCT FROM OLD.business_shortcode OR NEW.received_at IS DISTINCT FROM OLD.received_at THEN
    RAISE EXCEPTION 'M-PESA payment % cannot change what Safaricom reported', OLD.trans_id USING ERRCODE = 'HT002';
  END IF;
  IF OLD.claimed_at IS NOT NULL AND NEW IS DISTINCT FROM OLD THEN
    RAISE EXCEPTION 'M-PESA payment % is already applied', OLD.trans_id USING ERRCODE = 'HT002';
  END IF;
  IF OLD.property_id IS NOT NULL AND NEW.property_id IS DISTINCT FROM OLD.property_id THEN
    RAISE EXCEPTION 'M-PESA payment % belongs to another property', OLD.trans_id USING ERRCODE = 'HT002';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER mpesa_c2b_payments_rules BEFORE UPDATE ON mpesa_c2b_payments
  FOR EACH ROW EXECUTE FUNCTION app_mpesa_c2b_rules();
CREATE TRIGGER mpesa_c2b_payments_no_delete BEFORE DELETE ON mpesa_c2b_payments
  FOR EACH ROW EXECUTE FUNCTION app_forbid_mutation();

ALTER TABLE mpesa_c2b_payments ENABLE ROW LEVEL SECURITY;
ALTER TABLE mpesa_c2b_payments FORCE ROW LEVEL SECURITY;
-- Unassigned payments (no property) are visible only to group-wide scope.
CREATE POLICY mpesa_c2b_payments_scope ON mpesa_c2b_payments
  USING (property_id IS NULL AND coalesce(current_setting('app.all_properties', true), '') = 'on' OR app_property_visible(property_id))
  WITH CHECK (property_id IS NULL AND coalesce(current_setting('app.all_properties', true), '') = 'on' OR app_property_visible(property_id));
GRANT SELECT, INSERT, UPDATE ON mpesa_c2b_payments TO hotel_app;

-- When each till's shortcode was registered with Safaricom for confirmations.
ALTER TABLE mpesa_tills ADD COLUMN c2b_registered_at timestamptz;
