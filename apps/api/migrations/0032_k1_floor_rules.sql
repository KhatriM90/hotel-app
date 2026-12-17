-- 0032: K1's floor rules (Manish Khatri, 17 Dec 2026).

-- M-PESA prompts from the POS can be switched off per property: K1 waiters
-- share one machine until each has a tablet. Typing or checking the M-PESA
-- code still works, and reception keeps its own prompts.
ALTER TABLE properties ADD COLUMN pos_mpesa_prompts boolean NOT NULL DEFAULT true;

-- A table with an open bill belongs to the waiter who opened it: nobody else
-- opens another bill there, and other waiters cannot use that bill. Bar staff,
-- cashiers and supervisors still can, to take payment. Set per outlet.
ALTER TABLE outlets ADD COLUMN one_waiter_per_table boolean NOT NULL DEFAULT false;

-- Dry, Choma and Wet are for meat dishes only: the MEAT group, and the meat
-- dishes K1 keeps in other SAP groups.
UPDATE sap_menu_groups SET modifier_group_code = NULL WHERE modifier_group_code = 'PREP' AND group_name <> 'MEAT';

CREATE TEMP TABLE k1_meat (code text PRIMARY KEY) ON COMMIT DROP;
INSERT INTO k1_meat VALUES
  ('K1-RS0534'), ('K1-RS0241'), ('K1-RS0560'), ('K1-RS0561'),                 -- brunch: pork ribs, mbuzi fry, tilapia fillet, chicken breast
  ('K1-RS0373'), ('K1-RS0593'),                                               -- sides: mshikaki, jerk chicken
  ('K1-RS0592'), ('K1-RS0492'), ('K1-RS0010'), ('K1-RS0038'), ('K1-RS0597'),  -- beef dry fry, beef stew, tumbukiza, boneless chicken and pork
  ('K1-RS0464'), ('K1-RS0458'), ('K1-RS0486'), ('K1-RS0487'), ('K1-RS0488'),  -- mshikaki and nyama skewers
  ('K1-RS0522'), ('K1-RS0491'), ('K1-RS0587'), ('K1-RS0125');                 -- goat rib, goat arm, peri peri chicken

DELETE FROM menu_item_modifier_groups ig
 USING modifier_groups g, menu_items m, menu_categories mc
 WHERE g.id = ig.group_id AND g.code = 'PREP' AND m.id = ig.item_id AND m.sap_managed AND mc.id = m.category_id
   AND NOT EXISTS (SELECT 1 FROM sap_menu_groups s WHERE s.category_code = mc.code AND s.group_name = 'MEAT')
   AND m.code NOT IN (SELECT code FROM k1_meat);
INSERT INTO menu_item_modifier_groups (item_id, group_id, sort_order)
SELECT m.id, g.id, 0 FROM menu_items m JOIN k1_meat k ON k.code = m.code JOIN modifier_groups g ON g.code = 'PREP'
 WHERE m.sap_managed
ON CONFLICT DO NOTHING;
