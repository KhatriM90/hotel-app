-- 0025 POS menu from SAP (CFG-05, SAP-02). The HQ worker sends each property's
-- sellable items; SAP item groups become menu categories. Choices by Manish
-- Khatri, 2 Dec 2026: K1 uses price list 1; groups per outlet as below.

-- Net price list the POS menu is built from; NULL = menu not taken from SAP.
ALTER TABLE properties ADD COLUMN sap_price_list integer CHECK (sap_price_list > 0);
UPDATE properties SET sap_price_list = 1 WHERE code = 'K1';

-- Items the sync owns. Everything else keeps being managed in the app.
ALTER TABLE menu_items ADD COLUMN sap_managed boolean NOT NULL DEFAULT false;

INSERT INTO menu_categories (code, name, route, sort_order) VALUES
  ('SAP-BREAKFAST', 'Breakfast',          'kitchen', 110),
  ('SAP-BRUNCH',    'Brunch',             'kitchen', 111),
  ('SAP-BURGERS',   'Burgers & hotdogs',  'kitchen', 112),
  ('SAP-MEAT',      'Meat',               'kitchen', 113),
  ('SAP-SIDES',     'Side dishes',        'kitchen', 114),
  ('SAP-KBITINGS',  'Kitchen bitings',    'kitchen', 115),
  ('SAP-PACKAGING', 'Packaging',          'none',    116),
  ('SAP-COFFEE',    'Klub Koffee',        'bar',     117),
  ('SAP-BEERS',     'Beers',              'bar',     120),
  ('SAP-SPIRITS',   'Spirits',            'bar',     121),
  ('SAP-LIQUOR',    'Liqueurs',           'bar',     122),
  ('SAP-WINES',     'Wines',              'bar',     123),
  ('SAP-CHAMPAGNE', 'Champagne',          'bar',     124),
  ('SAP-COCKTAILS', 'Cocktails',          'bar',     125),
  ('SAP-SODAS',     'Sodas',              'bar',     126),
  ('SAP-SOFT',      'Soft drinks',        'bar',     127),
  ('SAP-ENERGY',    'Energy drinks',      'bar',     128),
  ('SAP-CIGARETTES','Cigarettes',         'bar',     129),
  ('SAP-SHISHA',    'Shisha',             'bar',     130),
  ('SAP-BBITINGS',  'Bar bitings',        'bar',     131);

-- SAP item group (verbatim name) → category, tax category and liquor lock.
-- Groups not listed here (ingredients, rooms, consumables …) never reach the POS.
CREATE TABLE sap_menu_groups (
  group_name    text PRIMARY KEY,
  category_code text NOT NULL REFERENCES menu_categories (code),
  charge_code   text NOT NULL REFERENCES charge_codes (code),
  is_alcohol    boolean NOT NULL DEFAULT false,
  -- MEAT also holds raw stock; there only dishes (non-stock items) are sold.
  dishes_only   boolean NOT NULL DEFAULT false
);
INSERT INTO sap_menu_groups (group_name, category_code, charge_code, is_alcohol, dishes_only) VALUES
  ('BREAKFAST',         'SAP-BREAKFAST',  'FOOD',     false, false),
  ('BRUNCH',            'SAP-BRUNCH',     'FOOD',     false, false),
  ('BURGERS & HOTDOGS', 'SAP-BURGERS',    'FOOD',     false, false),
  ('MEAT',              'SAP-MEAT',       'FOOD',     false, true),
  ('SIDE DISH',         'SAP-SIDES',      'FOOD',     false, false),
  ('KITCHEN BITINGS',   'SAP-KBITINGS',   'FOOD',     false, false),
  ('PACKAGING',         'SAP-PACKAGING',  'FOOD',     false, false),
  ('KLUB COFFEE',       'SAP-COFFEE',     'BEVERAGE', false, false),
  ('BEERS',             'SAP-BEERS',      'BEVERAGE', true,  false),
  ('SPIRIT',            'SAP-SPIRITS',    'BEVERAGE', true,  false),
  ('LIQOUR',            'SAP-LIQUOR',     'BEVERAGE', true,  false),
  ('WINES',             'SAP-WINES',      'BEVERAGE', true,  false),
  ('CHAMPAGNE',         'SAP-CHAMPAGNE',  'BEVERAGE', true,  false),
  ('COCKTAILS',         'SAP-COCKTAILS',  'BEVERAGE', true,  false),
  ('SODAS',             'SAP-SODAS',      'BEVERAGE', false, false),
  ('SOFT DRINK',        'SAP-SOFT',       'BEVERAGE', false, false),
  ('ENERGY DRINK',      'SAP-ENERGY',     'BEVERAGE', false, false),
  ('CIGARETTES',        'SAP-CIGARETTES', 'BEVERAGE', false, false),
  ('SHISHA',            'SAP-SHISHA',     'BEVERAGE', false, false),
  ('BAR BITINGS',       'SAP-BBITINGS',   'FOOD',     false, false);

-- Which groups each outlet sells. An outlet with none keeps its own menu.
CREATE TABLE outlet_sap_groups (
  outlet_id   uuid NOT NULL,
  property_id uuid NOT NULL,
  group_name  text NOT NULL REFERENCES sap_menu_groups (group_name),
  PRIMARY KEY (outlet_id, group_name),
  FOREIGN KEY (outlet_id, property_id) REFERENCES outlets (id, property_id)
);
ALTER TABLE outlet_sap_groups ENABLE ROW LEVEL SECURITY;
ALTER TABLE outlet_sap_groups FORCE ROW LEVEL SECURITY;
CREATE POLICY outlet_sap_groups_scope ON outlet_sap_groups
  USING (app_property_visible(property_id)) WITH CHECK (app_property_visible(property_id));
GRANT SELECT ON sap_menu_groups, outlet_sap_groups TO hotel_app;

INSERT INTO outlet_sap_groups (outlet_id, property_id, group_name)
SELECT o.id, o.property_id, g.name
  FROM outlets o
  JOIN properties p ON p.id = o.property_id AND p.code = 'K1'
  JOIN (VALUES
    ('bar', 'BEERS'), ('bar', 'SPIRIT'), ('bar', 'LIQOUR'), ('bar', 'WINES'), ('bar', 'CHAMPAGNE'), ('bar', 'COCKTAILS'),
    ('bar', 'SODAS'), ('bar', 'SOFT DRINK'), ('bar', 'ENERGY DRINK'), ('bar', 'CIGARETTES'), ('bar', 'SHISHA'), ('bar', 'BAR BITINGS'),
    ('K1-KITCHEN', 'BREAKFAST'), ('K1-KITCHEN', 'BRUNCH'), ('K1-KITCHEN', 'BURGERS & HOTDOGS'), ('K1-KITCHEN', 'MEAT'),
    ('K1-KITCHEN', 'SIDE DISH'), ('K1-KITCHEN', 'KITCHEN BITINGS'), ('K1-KITCHEN', 'PACKAGING'),
    ('K1-KOFFEE', 'KLUB COFFEE'), ('K1-KOFFEE', 'BREAKFAST'), ('K1-KOFFEE', 'BURGERS & HOTDOGS'), ('K1-KOFFEE', 'KITCHEN BITINGS'),
    ('K1-KOFFEE', 'BAR BITINGS'), ('K1-KOFFEE', 'SODAS'), ('K1-KOFFEE', 'SOFT DRINK')
  ) AS g(target, name) ON g.target = o.code OR (g.target = 'bar' AND o.type = 'bar');
