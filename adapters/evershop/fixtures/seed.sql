-- EverShop canonical dataset seeder (commerce-bench).
--
-- Run through fixtures/seed.sh, which supplies the psql variables:
--   seed products variants categories hot_products cold_stock hot_stock
--   customers addresses orders staff_pool admin_email
--   customer_password staff_password admin_password
--   dataset_sha seeder_sha profile
--
-- Direct SQL is deliberate: the canonical dataset is bulk data (counts come
-- from dataset.yaml; the current profile is 2,000 products with 5 variants,
-- 5,000 customers and 50,000 historical orders) and EverShop has no bulk
-- import API for every entity. The seed
-- follows the real schema (checked against EverShop 2.4.0 migrations) and
-- leaves application-level invariants to the platform's own triggers.
--
-- Deterministic identity: UUIDs are md5() of a fixed string, SKUs/emails are
-- zero-padded indices. Passwords use pgcrypto bcrypt with a fixed salt so a
-- reseed with the same fixture password is reproducible.
--
-- Historical orders are written with evershop.importing=on so EverShop's
-- order_item trigger does not take stock again and its order trigger does not
-- emit order_created events. That is the platform's own import convention.

\set ON_ERROR_STOP on

BEGIN;

CREATE EXTENSION IF NOT EXISTS pgcrypto;

SELECT set_config('evershop.importing', 'on', true);

-- Fixed-salt bcrypt hashes: deterministic, still real bcrypt for EverShop's
-- bcryptjs verification. The salt is not a secret; the password is.
CREATE TEMP TABLE bench_secrets AS
SELECT crypt(:'customer_password', '$2a$10$abcdefghijklmnopqrstuv') AS customer_hash,
       crypt(:'staff_password',    '$2a$10$abcdefghijklmnopqrstuv') AS staff_hash,
       crypt(:'admin_password',    '$2a$10$abcdefghijklmnopqrstuv') AS admin_hash;

/* ------------------------------------------------------------------ */
/* Idempotent cleanup of previous bench data                            */
/* ------------------------------------------------------------------ */

DELETE FROM "order" WHERE customer_email LIKE 'bench-customer-%@example.invalid';
DELETE FROM cart WHERE customer_email LIKE 'bench-customer-%@example.invalid';
DELETE FROM customer WHERE email LIKE 'bench-customer-%@example.invalid';
DELETE FROM admin_user
 WHERE email LIKE 'bench-staff-%@example.invalid'
    OR email = :'admin_email';
DELETE FROM coupon WHERE coupon LIKE 'BENCH-%';
DELETE FROM product WHERE sku LIKE 'bench-product-%';
DELETE FROM category WHERE uuid IN (
  SELECT md5('bench-category:' || i)::uuid FROM generate_series(1, :categories) i
);
DELETE FROM variant_group
 WHERE uuid IN (
   SELECT md5('bench-variant-group:' || i)::uuid
   FROM generate_series(1, :products) i
 );
DELETE FROM attribute WHERE attribute_code = 'bench_size';
DELETE FROM core_shipping_method WHERE name IN ('Bench Standard', 'Bench Express', 'Bench Economy');
DELETE FROM shipping_zone WHERE name = 'Bench India';
DELETE FROM order_address oa
 WHERE NOT EXISTS (
   SELECT 1 FROM "order" o
    WHERE o.billing_address_id = oa.order_address_id
       OR o.shipping_address_id = oa.order_address_id
 );
DELETE FROM session;
DROP TABLE IF EXISTS bench_dataset_meta;
CREATE TABLE bench_dataset_meta (
  name text PRIMARY KEY,
  value text NOT NULL
);

/* ------------------------------------------------------------------ */
/* Variant attribute                                                   */
/* ------------------------------------------------------------------ */

INSERT INTO attribute
  (uuid, attribute_code, attribute_name, type, is_required, display_on_frontend, sort_order, is_filterable)
VALUES
  (md5('bench-attribute:size')::uuid, 'bench_size', 'Bench Size', 'select', false, true, 1, true);

INSERT INTO attribute_option (attribute_id, attribute_code, option_text)
SELECT a.attribute_id,
       'bench_size',
       CASE g WHEN 1 THEN 'Small' WHEN 2 THEN 'Large' ELSE 'Variant ' || g END
FROM attribute a
CROSS JOIN generate_series(1, :variants) g
WHERE a.attribute_code = 'bench_size';

INSERT INTO attribute_group_link (attribute_id, group_id)
SELECT attribute_id, 1 FROM attribute WHERE attribute_code = 'bench_size';

/* ------------------------------------------------------------------ */
/* Categories (3-level tree)                                           */
/* ------------------------------------------------------------------ */

INSERT INTO category (uuid, status, parent_id, position, show_products)
SELECT md5('bench-category:' || i)::uuid,
       true,
       CASE
         WHEN i <= 4 THEN NULL
         WHEN i <= 12 THEN ((i - 5) % 4) + 1
         ELSE 5 + ((i - 13) % 8)
       END,
       i,
       true
FROM generate_series(1, :categories) i;

INSERT INTO category_description
  (category_description_category_id, name, short_description, description, url_key)
SELECT c.category_id,
       'Bench Category ' || lpad(i::text, 2, '0'),
       'Benchmark category ' || i,
       'Deterministic benchmark category ' || i,
       'bench-category-' || lpad(i::text, 2, '0')
FROM generate_series(1, :categories) i
JOIN category c ON c.uuid = md5('bench-category:' || i)::uuid;

/* ------------------------------------------------------------------ */
/* Variant groups and products                                         */
/* ------------------------------------------------------------------ */

INSERT INTO variant_group (uuid, attribute_group_id, attribute_one, visibility)
SELECT md5('bench-variant-group:' || i)::uuid,
       1,
       (SELECT attribute_id FROM attribute WHERE attribute_code = 'bench_size'),
       true
FROM generate_series(1, :products) i;

-- Inventory lives in product_inventory since EverShop 1.0.3 (the old
-- product.qty/manage_stock/stock_availability columns were dropped).
-- product.category_id replaced the product_category junction in 1.0.2.
INSERT INTO product
  (uuid, type, variant_group_id, visibility, group_id, sku, price, weight,
   tax_class, status, package_id, category_id)
SELECT md5('bench-product:' || i || ':' || slot)::uuid,
       'simple',
       vg.variant_group_id,
       true,
       1,
       'bench-product-' || lpad(i::text, 5, '0') ||
         CASE slot WHEN 1 THEN '-s' WHEN 2 THEN '-l' ELSE '-v' || slot END,
       CASE slot WHEN 1 THEN 19.99 WHEN 2 THEN 24.99 ELSE 19.99 END,
       0.5,
       NULL,
       true,
       (SELECT package_id FROM package WHERE is_default LIMIT 1),
       (SELECT category_id FROM category
         WHERE uuid = md5('bench-category:' || (((i - 1) % :categories) + 1))::uuid)
FROM generate_series(1, :products) i
CROSS JOIN generate_series(1, :variants) slot
JOIN variant_group vg ON vg.uuid = md5('bench-variant-group:' || i)::uuid;

CREATE TEMP TABLE bench_product_map AS
SELECT p.product_id,
       p.uuid,
       p.sku,
       substring(p.sku from '^bench-product-([0-9]{5})-')::int AS product_index,
       CASE
         WHEN split_part(p.sku, '-', 4) = 's' THEN 1
         WHEN split_part(p.sku, '-', 4) = 'l' THEN 2
         WHEN split_part(p.sku, '-', 4) ~ '^v[0-9]+$' THEN substring(split_part(p.sku, '-', 4) from 2)::int
         ELSE 1
       END AS variant_slot
FROM product p
WHERE p.sku LIKE 'bench-product-%';

INSERT INTO product_description
  (product_description_product_id, name, description, short_description, url_key)
SELECT m.product_id,
       'Bench Product ' || lpad(m.product_index::text, 5, '0'),
       'Deterministic benchmark product ' || m.product_index,
       'Bench product ' || m.product_index,
       'bench-product-' || lpad(m.product_index::text, 5, '0') || '-' || m.variant_slot
FROM bench_product_map m;

INSERT INTO product_inventory
  (product_inventory_product_id, qty, manage_stock, stock_availability)
SELECT m.product_id,
       CASE WHEN m.product_index <= :hot_products THEN :hot_stock ELSE :cold_stock END,
       true,
       true
FROM bench_product_map m;

INSERT INTO product_image
  (product_image_product_id, origin_image, thumb_image, listing_image, single_image, is_main)
SELECT m.product_id,
       '/assets/products/bench-product.png',
       '/assets/products/bench-product.png',
       '/assets/products/bench-product.png',
       '/assets/products/bench-product.png',
       true
FROM bench_product_map m;

INSERT INTO product_attribute_value_index
  (product_id, attribute_id, option_id, option_text)
SELECT m.product_id,
       a.attribute_id,
       ao.attribute_option_id,
       ao.option_text
FROM bench_product_map m
JOIN attribute a ON a.attribute_code = 'bench_size'
JOIN attribute_option ao
  ON ao.attribute_id = a.attribute_id
 AND ao.option_text = CASE m.variant_slot
       WHEN 1 THEN 'Small'
       WHEN 2 THEN 'Large'
       ELSE 'Variant ' || m.variant_slot
     END;

/* ------------------------------------------------------------------ */
/* Customers, addresses, admin users                                   */
/* ------------------------------------------------------------------ */

INSERT INTO customer (uuid, status, group_id, email, password, full_name)
SELECT md5('bench-customer:' || i)::uuid,
       1,
       1,
       'bench-customer-' || lpad(i::text, 5, '0') || '@example.invalid',
       s.customer_hash,
       'Bench Customer ' || lpad(i::text, 5, '0')
FROM generate_series(1, :customers) i
CROSS JOIN bench_secrets s;

-- EverShop 2.4's address columns are the canonical postal shape
-- (recipient/address_line_1/locality/administrative_area), not the legacy
-- full_name/address_1/city/province names.
INSERT INTO customer_address
  (uuid, customer_id, recipient, telephone, address_line_1, address_line_2,
   postal_code, locality, administrative_area, country, is_default)
SELECT md5('bench-address:' || i || ':' || slot)::uuid,
       c.customer_id,
       'Bench Customer ' || lpad(i::text, 5, '0'),
       '9876543210',
       'Bench Customer ' || lpad(i::text, 5, '0') || ' Bench Street',
       CASE slot WHEN 1 THEN '' ELSE 'Apt ' || (slot + 1) END,
       '400001',
       'Mumbai',
       -- EverShop region keys are ISO 3166-2 style (lib/address/data/regions).
       'IN-MH',
       'IN',
       CASE slot WHEN 1 THEN true ELSE false END
FROM generate_series(1, :customers) i
CROSS JOIN generate_series(1, :addresses) slot
JOIN customer c ON c.email = 'bench-customer-' || lpad(i::text, 5, '0') || '@example.invalid';

INSERT INTO admin_user (uuid, status, email, password, full_name)
SELECT md5('bench-admin:' || i)::uuid,
       true,
       'bench-staff-' || lpad(i::text, 4, '0') || '@example.invalid',
       s.staff_hash,
       'Bench Staff ' || lpad(i::text, 4, '0')
FROM generate_series(1, :staff_pool) i
CROSS JOIN bench_secrets s;

INSERT INTO admin_user (uuid, status, email, password, full_name)
SELECT md5('bench-admin:root')::uuid, true, :'admin_email', s.admin_hash, 'Bench Admin'
FROM bench_secrets s
ON CONFLICT (email) DO UPDATE SET password = EXCLUDED.password, status = true;

/* ------------------------------------------------------------------ */
/* Coupons                                                             */
/* ------------------------------------------------------------------ */

-- Canonical coupon scheme (dataset.yaml coupon_scheme): 100 active plus 2
-- expired. Legacy handles (BENCH-ONCE, BENCH-PCT10, BENCH-FIXED100) alias the
-- first coupon of their group and are not separate rows.
-- condition/user_condition must be JSON objects: EverShop's validators read
-- fields off them, and NULL makes validation throw (the coupon then silently
-- fails to apply).
INSERT INTO coupon
  (uuid, status, description, discount_amount, free_shipping, discount_type,
   coupon, used_time, max_uses_time_per_coupon, max_uses_time_per_customer,
   condition, user_condition, start_date, end_date)
SELECT md5('bench-coupon:' || code)::uuid,
       active,
       'Bench coupon ' || code,
       discount,
       false,
       discount_type,
       code,
       0,
       usage_limit,
       NULL,
       '{}'::jsonb,
       '{}'::jsonb,
       now() - interval '30 days',
       CASE WHEN active THEN now() + interval '365 days' ELSE now() - interval '1 day' END
FROM (
  SELECT 'BENCH-ONCE-' || lpad(i::text, 2, '0') AS code,
         'percentage_discount_to_entire_order' AS discount_type,
         10::numeric AS discount, 1 AS usage_limit, true AS active
  FROM generate_series(1, 10) i
  UNION ALL
  SELECT 'BENCH-PCT10-' || lpad(i::text, 2, '0'),
         'percentage_discount_to_entire_order',
         10::numeric, NULL, true
  FROM generate_series(1, 80) i
  UNION ALL
  SELECT 'BENCH-FIXED100-' || lpad(i::text, 2, '0'),
         'fixed_discount_to_entire_order',
         100::numeric, NULL, true
  FROM generate_series(1, 10) i
  UNION ALL
  SELECT 'BENCH-EXPIRED-' || i,
         'percentage_discount_to_entire_order',
         10::numeric, NULL, false
  FROM generate_series(1, 2) i
) scheme;

/* ------------------------------------------------------------------ */
/* Shipping (India zone, core provider, three methods)                 */
/* ------------------------------------------------------------------ */

-- shipping_zone.country was replaced by shipping_zone_country in 1.0.9.
INSERT INTO shipping_zone (uuid, name)
VALUES (md5('bench-shipping-zone:IN')::uuid, 'Bench India');

INSERT INTO shipping_zone_country (zone_id, country)
SELECT shipping_zone_id, 'IN' FROM shipping_zone WHERE name = 'Bench India';

INSERT INTO shipping_zone_provider (zone_id, provider_code, is_enabled)
SELECT shipping_zone_id, 'core', true FROM shipping_zone WHERE name = 'Bench India';

INSERT INTO core_shipping_method (uuid, name, is_enabled, sort_order)
VALUES
  (md5('bench-shipping:bench-standard')::uuid, 'Bench Standard', true, 1),
  (md5('bench-shipping:bench-express')::uuid, 'Bench Express', true, 2),
  (md5('bench-shipping:bench-economy')::uuid, 'Bench Economy', true, 3);

INSERT INTO core_shipping_method_rate (uuid, method_id, zone_id, is_enabled, cost)
SELECT md5('bench-shipping-rate:' || m.name)::uuid,
       m.core_shipping_method_id,
       z.shipping_zone_id,
       true,
       CASE m.name
         WHEN 'Bench Standard' THEN 49.00
         WHEN 'Bench Express' THEN 149.00
         ELSE 29.00
       END
FROM core_shipping_method m
CROSS JOIN shipping_zone z
WHERE z.name = 'Bench India'
  AND m.name IN ('Bench Standard', 'Bench Express', 'Bench Economy');

/* ------------------------------------------------------------------ */
/* Historical orders                                                   */
/* ------------------------------------------------------------------ */

CREATE TEMP TABLE bench_order_map AS
SELECT i,
       md5('bench-order:' || i)::uuid AS order_uuid,
       md5('bench-order-address:' || i)::uuid AS address_uuid
FROM generate_series(1, :orders) i;

INSERT INTO "order"
  (uuid, integration_order_id, sid, order_number, status, cart_id, currency,
   customer_id, customer_email, customer_full_name, user_ip, user_agent,
   coupon, shipping_fee_excl_tax, shipping_fee_incl_tax, discount_amount,
   sub_total, sub_total_incl_tax, sub_total_with_discount,
   sub_total_with_discount_incl_tax, total_qty, total_weight, tax_amount,
   tax_amount_before_discount, shipping_tax_amount, shipping_note,
   grand_total, payment_method, payment_method_name, shipment_status,
   payment_status, placed_at, created_at, updated_at)
SELECT om.order_uuid,
       'order_bench_hist_' || lpad(om.i::text, 8, '0'),
       NULL,
       'ORD-2024-' || upper(lpad(to_hex(om.i), 8, '0')),
       'completed',
       om.i,
       'INR',
       c.customer_id,
       c.email,
       c.full_name,
       '127.0.0.1',
       'commerce-bench',
       NULL,
       49.00, 49.00, 0,
       19.99, 19.99, 19.99, 19.99,
       1, 0.5, 0, 0, 0,
       NULL,
       68.99,
       'bench_mock',
       'Bench Mock Gateway',
       'delivered',
       'paid',
       now(), now(), now()
FROM bench_order_map om
JOIN customer c
  ON c.email = 'bench-customer-' ||
     lpad((((om.i - 1) % :customers) + 1)::text, 5, '0') || '@example.invalid';

-- order_item.sub_total/total were renamed to line_total/line_total_incl_tax
-- by checkout migration 1.0.6.
INSERT INTO order_item
  (uuid, order_item_order_id, product_id, product_sku, product_name,
   product_price, product_price_incl_tax, qty, final_price, final_price_incl_tax,
   tax_percent, tax_amount, tax_amount_before_discount, discount_amount,
   line_total, line_total_with_discount, line_total_incl_tax,
   line_total_with_discount_incl_tax)
SELECT md5('bench-order-item:' || om.i)::uuid,
       o.order_id,
       p.product_id,
       p.sku,
       'Bench Product ' || lpad((((om.i - 1) % :products) + 1)::text, 5, '0'),
       19.99, 19.99, 1, 19.99, 19.99,
       0, 0, 0, 0,
       19.99, 19.99, 19.99, 19.99
FROM bench_order_map om
JOIN "order" o ON o.uuid = om.order_uuid
JOIN product p
  ON p.sku = 'bench-product-' ||
     lpad((((om.i - 1) % :products) + 1)::text, 5, '0') || '-s';

INSERT INTO payment_transaction
  (uuid, payment_transaction_order_id, transaction_id, transaction_type,
   amount, payment_action, additional_information)
SELECT md5('bench-txn:' || om.i)::uuid,
       o.order_id,
       'bench_hist_pi_' || lpad(om.i::text, 8, '0'),
       'online',
       68.99,
       'capture',
       '{"benchmark":true,"historical":true}'
FROM bench_order_map om
JOIN "order" o ON o.uuid = om.order_uuid;

INSERT INTO order_address
  (uuid, recipient, postal_code, telephone, country, administrative_area,
   locality, address_line_1, address_line_2)
SELECT om.address_uuid,
       c.full_name,
       '400001',
       '9876543210',
       'IN',
       'IN-MH',
       'Mumbai',
       'Bench Customer Bench Street',
       ''
FROM bench_order_map om
JOIN customer c
  ON c.email = 'bench-customer-' ||
     lpad((((om.i - 1) % :customers) + 1)::text, 5, '0') || '@example.invalid';

UPDATE "order" o
   SET billing_address_id = oa.order_address_id,
       shipping_address_id = oa.order_address_id
  FROM bench_order_map om
  JOIN order_address oa ON oa.uuid = om.address_uuid
 WHERE o.uuid = om.order_uuid;

/* ------------------------------------------------------------------ */
/* Store settings and provenance metadata                              */
/* ------------------------------------------------------------------ */

INSERT INTO setting (name, value, is_json)
VALUES
  ('storeName', 'Commerce Bench EverShop', false),
  ('storeDescription', 'Deterministic benchmark store', false),
  ('storeCurrency', 'INR', false),
  ('storeLanguage', 'en', false),
  ('storeCountry', 'IN', false),
  ('storeCity', 'Mumbai', false),
  ('storeProvince', 'Maharashtra', false),
  ('storePostalCode', '400001', false),
  ('storePhoneNumber', '9876543210', false),
  ('storeEmail', 'bench@example.invalid', false),
  ('catalogCollectionPageSize', '20', false)
ON CONFLICT (name) DO UPDATE SET value = EXCLUDED.value;

INSERT INTO bench_dataset_meta (name, value)
VALUES
  ('bench_seed', :'seed'),
  ('bench_profile', :'profile'),
  ('bench_dataset_sha256', :'dataset_sha'),
  ('bench_seeder_sha256', :'seeder_sha'),
  ('bench_seeded_at', to_char(now() at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')),
  ('products_logical', :'products'),
  ('variants_per_product', :'variants'),
  ('products_physical', (SELECT COUNT(*)::text FROM product WHERE sku LIKE 'bench-product-%')),
  ('categories', :'categories'),
  ('customers', :'customers'),
  ('customer_addresses', (SELECT COUNT(*)::text FROM customer_address)),
  ('historical_orders', :'orders'),
  ('coupons', (SELECT COUNT(*)::text FROM coupon WHERE coupon LIKE 'BENCH-%')),
  ('staff_identities', :'staff_pool'),
  ('hot_products', :'hot_products'),
  ('hot_stock_per_variant', :'hot_stock'),
  ('cold_stock_per_variant', :'cold_stock'),
  ('currency', 'INR');

COMMIT;
