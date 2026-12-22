-- Emit the canonical handle manifest as ONE JSON line.
-- Run by fixtures/seed.sh after seed.sql through psql -q -t -A.
-- Variables: product_pool customer_pool staff_pool hot_products

SELECT json_build_object(
  'version', 1,
  'platform', 'evershop',
  'handles', json_build_object(
    'product', (
      SELECT json_build_object('handle', sku, 'id', product_id)
      FROM product WHERE sku = 'bench-product-00001-s'
    ),
    'hotProduct', (
      SELECT json_build_object('handle', sku, 'id', product_id)
      FROM product WHERE sku LIKE 'bench-product-%-s'
      ORDER BY product_id LIMIT 1
    ),
    'order', (
      SELECT json_build_object('handle', uuid::text, 'number', order_number)
      FROM "order" WHERE order_number = 'ORD-2024-00000001'
    ),
    'address', (
      SELECT json_build_object(
        'handle', ca.uuid::text,
        'address', json_build_object(
          'first_name', 'Bench',
          'last_name', 'Customer 00001',
          'address_1', ca.address_line_1,
          'address_2', ca.address_line_2,
          'city', ca.locality,
          'state', ca.administrative_area,
          'postcode', ca.postal_code,
          'country', ca.country,
          'phone', ca.telephone,
          'email', c.email
        )
      )
      FROM customer_address ca
      JOIN customer c ON c.customer_id = ca.customer_id
      WHERE c.email = 'bench-customer-00001@example.invalid'
        AND ca.is_default = true
      ORDER BY ca.customer_address_id
      LIMIT 1
    ),
    'shippingMethod', json_build_object(
      'handle', (SELECT uuid::text FROM core_shipping_method WHERE name = 'Bench Standard')
    ),
    'coupon', 'BENCH-ONCE-01',
    'couponPercent', 'BENCH-PCT10-01'
  ),
  'productPool', (
    SELECT json_agg(sku ORDER BY product_id)
    FROM (
      SELECT sku, product_id
      FROM product
      WHERE sku LIKE 'bench-product-%-s'
      ORDER BY product_id
      LIMIT :product_pool
    ) pool
  ),
  'hotProductPool', (
    SELECT json_agg(sku ORDER BY product_id)
    FROM (
      SELECT sku, product_id
      FROM product
      WHERE sku LIKE 'bench-product-%-s'
      ORDER BY product_id
      LIMIT :hot_products
    ) hot
  ),
  'customerPool', (
    SELECT json_agg(json_build_object('email', email, 'id', customer_id) ORDER BY customer_id)
    FROM (
      SELECT email, customer_id
      FROM customer
      WHERE email LIKE 'bench-customer-%@example.invalid'
      ORDER BY customer_id
      LIMIT :customer_pool
    ) customers
  ),
  'staffPool', (
    SELECT json_agg(
      json_build_object(
        'username', email,
        'totpSecret', 'no-totp:' || email
      ) ORDER BY admin_user_id
    )
    FROM (
      SELECT email, admin_user_id
      FROM admin_user
      WHERE email LIKE 'bench-staff-%@example.invalid'
      ORDER BY admin_user_id
      LIMIT :staff_pool
    ) staff
  )
);
