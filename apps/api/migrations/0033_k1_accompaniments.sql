-- 0033: K1's accompaniments follow the SAP recipe (Manish Khatri, 17 Dec 2026).
--
-- From K1's sales BoMs of 17 Dec 2026: a dish offers a side only when its
-- recipe has potatoes for one, which the kitchen makes as chips, mashed or
-- roast. Dishes whose recipe has frozen chips, rice or ugali always come with
-- that, so there is nothing to ask. Any other side is ordered as its own item,
-- so SAP charges it and takes it from stock.
INSERT INTO modifier_groups (code, name, min_select, max_select) VALUES ('ACCOMP', 'Accompaniment', 0, 1)
ON CONFLICT (code) DO UPDATE SET max_select = 1;
INSERT INTO modifier_options (group_id, code, name, sort_order)
SELECT g.id, v.code, v.name, v.sort
  FROM (VALUES ('CHIPS', 'Chips', 1), ('MASHED', 'Mashed potatoes', 2), ('ROASTPOT', 'Roast potatoes', 3)) AS v(code, name, sort)
  JOIN modifier_groups g ON g.code = 'ACCOMP'
ON CONFLICT (group_id, code) DO UPDATE SET is_active = true, sort_order = EXCLUDED.sort_order;
UPDATE modifier_options o SET is_active = false
  FROM modifier_groups g WHERE g.id = o.group_id AND g.code = 'ACCOMP' AND o.code NOT IN ('CHIPS', 'MASHED', 'ROASTPOT');

DELETE FROM menu_item_modifier_groups ig USING modifier_groups g, menu_items m
 WHERE g.id = ig.group_id AND g.code = 'ACCOMP' AND m.id = ig.item_id AND m.sap_managed AND starts_with(m.code, 'K1-');
INSERT INTO menu_item_modifier_groups (item_id, group_id, sort_order)
SELECT m.id, g.id, 1
  FROM menu_items m JOIN modifier_groups g ON g.code = 'ACCOMP'
 WHERE m.sap_managed AND m.code IN (
   -- meat: T-bone, fish fingers, platters, wings, beef medallion
   'K1-RS0152', 'K1-RS0403', 'K1-RS0459', 'K1-RS0460', 'K1-RS0461', 'K1-RS0479', 'K1-RS0547', 'K1-RS0548', 'K1-RS0559', 'K1-RS0595', 'K1-RS0596',
   -- brunch: fish fingers, drumsticks, tilapia fillet
   'K1-RS0063', 'K1-RS0551', 'K1-RS0560',
   -- burgers
   'K1-RS0535', 'K1-RS0553', 'K1-RS0554', 'K1-RS0394', 'K1-RS0395', 'K1-RS0396', 'K1-RS0552',
   -- sandwiches, fish bites, buffalo wings, jerk chicken
   'K1-RS0248', 'K1-RS0350', 'K1-RS0555', 'K1-RS0557', 'K1-RS0578', 'K1-RS0593');
