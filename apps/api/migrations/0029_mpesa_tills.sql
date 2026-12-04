-- 0029: M-PESA tills and paybills per property and outlet (INT-01).
--
-- K1 has three tills and each other property its own (Manish Khatri,
-- 4 Dec 2026). A prompt goes to the till of the bill's outlet, else the
-- property's default till (reception folios use the default). Daraja keys
-- and passkeys stay in the server settings (MPESA_STORES), keyed by the
-- store/business shortcode; only numbers live here.

CREATE TABLE mpesa_tills (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  property_id  uuid NOT NULL REFERENCES properties (id),
  name         text NOT NULL CHECK (length(name) BETWEEN 2 AND 60),
  kind         text NOT NULL CHECK (kind IN ('till', 'paybill')),
  -- Daraja BusinessShortCode: the store (head office) number for a till, the paybill number for a paybill.
  shortcode    text NOT NULL CHECK (shortcode ~ '^\d{5,8}$'),
  -- Daraja PartyB: the till number for a till; null for a paybill (the shortcode receives).
  till_number  text CHECK (till_number ~ '^\d{5,8}$'),
  is_default   boolean NOT NULL DEFAULT false,
  is_active    boolean NOT NULL DEFAULT true,
  created_by   uuid REFERENCES users (id),
  created_at   timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at   timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (id, property_id),
  UNIQUE (property_id, name),
  CHECK ((kind = 'till') = (till_number IS NOT NULL)),
  CHECK (NOT is_default OR is_active)
);
CREATE UNIQUE INDEX mpesa_tills_one_default ON mpesa_tills (property_id) WHERE is_default;
CREATE TRIGGER mpesa_tills_no_delete BEFORE DELETE ON mpesa_tills
  FOR EACH ROW EXECUTE FUNCTION app_forbid_mutation();
ALTER TABLE mpesa_tills ENABLE ROW LEVEL SECURITY;
ALTER TABLE mpesa_tills FORCE ROW LEVEL SECURITY;
CREATE POLICY mpesa_tills_scope ON mpesa_tills
  USING (app_property_visible(property_id)) WITH CHECK (app_property_visible(property_id));
GRANT SELECT, INSERT, UPDATE ON mpesa_tills TO hotel_app;

-- Which till an outlet's bills are paid into. No row: the property's default till.
CREATE TABLE mpesa_outlet_tills (
  outlet_id   uuid PRIMARY KEY,
  property_id uuid NOT NULL,
  till_id     uuid NOT NULL,
  updated_by  uuid REFERENCES users (id),
  updated_at  timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY (outlet_id, property_id) REFERENCES outlets (id, property_id),
  FOREIGN KEY (till_id, property_id) REFERENCES mpesa_tills (id, property_id)
);
ALTER TABLE mpesa_outlet_tills ENABLE ROW LEVEL SECURITY;
ALTER TABLE mpesa_outlet_tills FORCE ROW LEVEL SECURITY;
CREATE POLICY mpesa_outlet_tills_scope ON mpesa_outlet_tills
  USING (app_property_visible(property_id)) WITH CHECK (app_property_visible(property_id));
GRANT SELECT, INSERT, UPDATE, DELETE ON mpesa_outlet_tills TO hotel_app;

-- Each prompt remembers where it sent the money, so status queries use the same shortcode and keys.
ALTER TABLE mpesa_stk_requests
  ADD COLUMN till_id          uuid REFERENCES mpesa_tills (id),
  ADD COLUMN party_b          text,
  ADD COLUMN transaction_type text CHECK (transaction_type IN ('CustomerPayBillOnline', 'CustomerBuyGoodsOnline'));
