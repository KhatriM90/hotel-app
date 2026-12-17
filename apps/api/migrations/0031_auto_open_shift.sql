-- 0031: a cashier shift that opens by itself (K1, 17 Dec 2026).
--
-- K1 always opens shifts with a zero float, so opening one by hand is an extra
-- step. Where this is on, a person's first payment of a trading day opens their
-- shift with a zero float. Once they have closed a shift that day the next one
-- is still opened by hand, so no payment code lands after a closed shift by
-- accident (K1, 3 Dec 2026). Off by default; set per outlet in the back office.

ALTER TABLE outlets ADD COLUMN auto_open_shift boolean NOT NULL DEFAULT false;
