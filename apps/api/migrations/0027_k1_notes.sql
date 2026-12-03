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
