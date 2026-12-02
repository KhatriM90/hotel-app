-- 0024 K1 mapping as it really is in SAP B1 (live test, 30 Nov 2026, company
-- YEASTAY_K1_INTEGRATION_POS; see docs/requirements-traceability.md).

-- SAP stores its single-digit warehouse codes zero-padded ("06", not "6").
-- Codes 1-9 are all K1's.
ALTER TABLE outlets DROP CONSTRAINT outlets_issuing_warehouse_fk;
UPDATE warehouses SET sap_code = lpad(sap_code, 2, '0') WHERE sap_code ~ '^[0-9]$';
UPDATE outlets SET issuing_warehouse_code = lpad(issuing_warehouse_code, 2, '0') WHERE issuing_warehouse_code ~ '^[0-9]$';
ALTER TABLE outlets ADD CONSTRAINT outlets_issuing_warehouse_fk
  FOREIGN KEY (issuing_warehouse_code, property_id) REFERENCES warehouses (sap_code, property_id);

-- Dimension 1 is inactive in SAP. The worker leaves it off when this is empty.
UPDATE properties SET sap_dimension1 = '' WHERE code = 'K1';

-- Dimension 2 is SAP's department list, shared by several outlets. KITCHEN and
-- ACCOMODA are on the client's own invoices; BAR for the rest is Manish's
-- instruction "for now" (30 Nov 2026). Small World and Kahama are not mapped yet.
DROP INDEX outlets_sap_dimension2_uq;
UPDATE outlets
   SET sap_dimension2_code = CASE code WHEN 'K1-KITCHEN' THEN 'KITCHEN' WHEN 'K1-ROOMS' THEN 'ACCOMODA' ELSE 'BAR' END
 WHERE code LIKE 'K1-%' AND sap_dimension2_code IS NOT NULL;

-- Walk-in sales post to one SAP customer per outlet (SAP-01).
ALTER TABLE outlets ADD COLUMN sap_card_code text CHECK (sap_card_code ~ '^[A-Za-z0-9-]{1,15}$');
UPDATE outlets o SET sap_card_code = v.card
  FROM (VALUES
    ('PSH_ACCOMODATION', 'C0039'),  ('PSH_COCKTAIL BAR', 'C0007'),   ('PSH_COWGIRL BAR', 'C0012'),
    ('PSH_FLAVOUR BAR', 'C0011'),   ('PSH_GAMES', 'C0040'),          ('PSH_GUINESS BAR', 'C1747'),
    ('PSH_HEAVEN BAR', 'C0002'),    ('PSH_HOUSE KEEPING', 'C0013'),  ('PSH_KARWASH', 'C0008'),
    ('PSH_KLUB KOFFEE', 'C0004'),   ('PSH_LAUNDRY', 'C1778'),        ('PSH_MAIN KITCHEN', 'C0005'),
    ('PSH_OTHER SALES', 'C0456'),   ('PSH_RECEPTION SHOP', 'C0010'), ('PSH_RENTAL', 'C0680'),
    ('PSH_SHED BAR', 'C0003'),      ('PSH_SOCCER CITY', 'C0687'),    ('PSH_SPICE BAR', 'C0001'),
    ('PSH_TANQUERY BAR', 'C3514')
  ) AS v(sap, card)
 WHERE o.sap_outlet_name = v.sap;
