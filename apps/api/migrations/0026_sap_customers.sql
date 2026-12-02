-- 0026 SAP customers in the POS customer search (Manish Khatri, 2 Dec 2026).
-- Only the code, name, KRA PIN and phone are copied. Choosing one puts the name
-- and PIN on the bill; the SAP invoice stays on the outlet's own customer.

ALTER TABLE pos_customers
  ADD COLUMN sap_card_code text CHECK (sap_card_code ~ '^[A-Za-z0-9_.-]{1,15}$'),
  ADD COLUMN sap_synced_at timestamptz,
  ADD CONSTRAINT pos_customers_sap CHECK ((sap_card_code IS NULL) = (sap_synced_at IS NULL));
CREATE UNIQUE INDEX pos_customers_sap_code ON pos_customers (sap_card_code) WHERE sap_card_code IS NOT NULL;

-- SAP may hold the same PIN on several customers; only customers saved on the
-- POS itself must be unique by PIN.
DROP INDEX pos_customers_pin;
CREATE UNIQUE INDEX pos_customers_pin ON pos_customers (kra_pin) WHERE kra_pin IS NOT NULL AND sap_card_code IS NULL;
CREATE INDEX pos_customers_pin_search ON pos_customers (kra_pin text_pattern_ops) WHERE kra_pin IS NOT NULL;

-- The search shows when a customer was last used.
CREATE INDEX pos_checks_customer ON pos_checks (customer_id) WHERE customer_id IS NOT NULL;
