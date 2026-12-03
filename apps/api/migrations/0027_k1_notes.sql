-- 0027 K1 notes from Manish Khatri, 3 Dec 2026.

-- Warehouse each bar issues stock from, as K1 uses it (their list, 3 Dec 2026).
-- The others already matched: Spice 02, Shed 04, Klub Koffee 05, Kitchen 06,
-- Cocktail 08, Games 31, Soccer City 35.
UPDATE outlets o SET issuing_warehouse_code = v.wh
  FROM (VALUES ('K1-HEAVEN', '03'), ('K1-GUINNESS', '40'), ('K1-FLAVOUR', '12')) AS v(code, wh)
 WHERE o.code = v.code
   AND EXISTS (SELECT 1 FROM warehouses w WHERE w.sap_code = v.wh AND w.property_id = o.property_id);

-- How food is prepared and how drinks are served: an optional choice on the
-- order, printed on the kitchen and bar tickets. SAP-synced items get it from
-- their item group.
INSERT INTO modifier_groups (code, name, min_select, max_select) VALUES
  ('PREP', 'Preparation', 0, 1),
  ('SERVE', 'Serve', 0, 1)
ON CONFLICT (code) DO NOTHING;
INSERT INTO modifier_options (group_id, code, name, sort_order)
SELECT g.id, v.code, v.name, v.sort
  FROM (VALUES ('PREP', 'DRY', 'Dry', 1), ('PREP', 'CHOMA', 'Choma', 2), ('PREP', 'WET', 'Wet', 3),
               ('SERVE', 'COLD', 'Cold', 1), ('SERVE', 'WARM', 'Warm', 2)) AS v(grp, code, name, sort)
  JOIN modifier_groups g ON g.code = v.grp
ON CONFLICT (group_id, code) DO NOTHING;

ALTER TABLE sap_menu_groups ADD COLUMN modifier_group_code text REFERENCES modifier_groups (code);
UPDATE sap_menu_groups SET modifier_group_code = 'PREP'
 WHERE group_name IN ('BREAKFAST', 'BRUNCH', 'BURGERS & HOTDOGS', 'MEAT', 'SIDE DISH', 'KITCHEN BITINGS', 'BAR BITINGS');
UPDATE sap_menu_groups SET modifier_group_code = 'SERVE'
 WHERE group_name IN ('BEERS', 'SPIRIT', 'LIQOUR', 'WINES', 'CHAMPAGNE', 'COCKTAILS', 'SODAS', 'SOFT DRINK', 'ENERGY DRINK');

-- Items already on the menu; the sync keeps this up to date from here on.
INSERT INTO menu_item_modifier_groups (item_id, group_id, sort_order)
SELECT m.id, mg.id, 0
  FROM menu_items m
  JOIN menu_categories mc ON mc.id = m.category_id
  JOIN sap_menu_groups g ON g.category_code = mc.code AND g.modifier_group_code IS NOT NULL
  JOIN modifier_groups mg ON mg.code = g.modifier_group_code
 WHERE m.sap_managed
ON CONFLICT DO NOTHING;

-- Cancelling a room charge (K1, 3 Dec 2026): a supervisor approves, the
-- folio gets linked reversals and the bill opens again to be paid another way.
-- Only a bill wholly charged to the room, on a trading day still open.
CREATE TABLE pos_room_charge_cancellations (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  property_id    uuid NOT NULL,
  check_id       uuid NOT NULL UNIQUE,
  room_charge_id uuid NOT NULL UNIQUE REFERENCES pos_room_charges (id),
  stay_id        uuid NOT NULL,
  folio_id       uuid NOT NULL,
  amount         money_amount NOT NULL CHECK (amount > 0),
  reason         text NOT NULL CHECK (length(reason) BETWEEN 3 AND 500),
  approval_id    uuid NOT NULL REFERENCES approvals (id),
  cancelled_by   uuid REFERENCES users (id),
  cancelled_at   timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (id, property_id),
  FOREIGN KEY (check_id, property_id) REFERENCES pos_checks (id, property_id),
  FOREIGN KEY (stay_id, property_id) REFERENCES stays (id, property_id),
  FOREIGN KEY (folio_id, property_id) REFERENCES folios (id, property_id)
);
CREATE TRIGGER pos_room_charge_cancellations_append_only BEFORE UPDATE OR DELETE ON pos_room_charge_cancellations
  FOR EACH ROW EXECUTE FUNCTION app_forbid_mutation();
ALTER TABLE pos_room_charge_cancellations ENABLE ROW LEVEL SECURITY;
ALTER TABLE pos_room_charge_cancellations FORCE ROW LEVEL SECURITY;
CREATE POLICY pos_room_charge_cancellations_scope ON pos_room_charge_cancellations
  USING (app_property_visible(property_id)) WITH CHECK (app_property_visible(property_id));
GRANT SELECT, INSERT ON pos_room_charge_cancellations TO hotel_app;

-- A cancelled room charge no longer settles the bill.
CREATE OR REPLACE VIEW pos_check_totals WITH (security_invoker = true) AS
SELECT c.id AS check_id,
       c.property_id,
       coalesce(l.total, 0)::numeric(18, 2) AS total,
       coalesce(l.tax, 0)::numeric(18, 2) AS tax,
       coalesce(l.discounts, 0)::numeric(18, 2) AS discounts,
       coalesce(p.confirmed, 0)::numeric(18, 2) AS paid,
       coalesce(p.pending, 0)::numeric(18, 2) AS pending,
       coalesce(r.amount, 0)::numeric(18, 2) AS room_charged,
       coalesce(h.amount, 0)::numeric(18, 2) AS house_charged,
       coalesce(rf.amount, 0)::numeric(18, 2) AS refunded,
       (coalesce(l.total, 0) - coalesce(p.confirmed, 0) - coalesce(r.amount, 0) - coalesce(h.amount, 0))::numeric(18, 2) AS balance
  FROM pos_checks c
  LEFT JOIN (SELECT check_id, sum(amount) AS total, sum(tax_amount) AS tax, sum(rule_discount + discount_amount) AS discounts
               FROM pos_check_lines WHERE status NOT IN ('cancelled', 'wasted') GROUP BY check_id) l ON l.check_id = c.id
  LEFT JOIN (SELECT check_id, sum(amount) FILTER (WHERE status = 'confirmed') AS confirmed,
                    sum(amount) FILTER (WHERE status = 'pending') AS pending
               FROM pos_payments GROUP BY check_id) p ON p.check_id = c.id
  LEFT JOIN pos_room_charges r ON r.check_id = c.id
        AND NOT EXISTS (SELECT 1 FROM pos_room_charge_cancellations x WHERE x.room_charge_id = r.id)
  LEFT JOIN house_account_charges h ON h.check_id = c.id
  LEFT JOIN (SELECT check_id, sum(amount) AS amount FROM pos_refunds GROUP BY check_id) rf ON rf.check_id = c.id;

-- The one way a closed bill opens again: the cancellation above, in the same
-- transaction, names the bill in app.reopen_check. Every other closed bill
-- stays frozen, and none is ever deleted.
DROP TRIGGER pos_checks_finalised_guard ON pos_checks;
CREATE TRIGGER pos_checks_finalised_guard BEFORE DELETE ON pos_checks
  FOR EACH ROW EXECUTE FUNCTION app_guard_finalised();
CREATE TRIGGER pos_checks_finalised_guard_update BEFORE UPDATE ON pos_checks
  FOR EACH ROW WHEN (OLD.id::text IS DISTINCT FROM nullif(current_setting('app.reopen_check', true), ''))
  EXECUTE FUNCTION app_guard_finalised();
