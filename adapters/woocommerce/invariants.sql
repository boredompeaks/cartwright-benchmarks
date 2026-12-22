-- WooCommerce invariant counters for cartwright-benchmarks.
--
-- The seven checks are the ones locked in docs/METHODOLOGY.md:
--   1 negative_stock                 5 orphan_active_reservations
--   2 oversold_units                 6 ledger_stock_mismatch
--   3 duplicate_captures             7 webhook_recovery
--   4 coupon_over_burns
-- `deadlocks` is an extra diagnostic counter.
--
-- Assumes HPOS is enabled (the seed does this explicitly) and that the
-- benchmark starts from a snapshot, so no time window is needed: every row is
-- either seeded history or created by the current run.
--
-- {{prefix}} is replaced by the adapter with ctx.tablePrefix (default wp_).
-- Each block returns exactly one scalar row named n. The N/A sentinel is -1
-- (schemas/verdict.schema.json), never a reassuring zero.
--
-- The adapter also reports `oversold_orders` and `coupon_reuse` as aliases of
-- checks 2 and 4 because the shared verdict schema still requires those keys.

-- @invariant negative_stock
-- Any negative on-hand or reserved quantity.
SELECT (SELECT COUNT(*) FROM {{prefix}}wc_product_meta_lookup WHERE stock_quantity < 0)
     + (SELECT COUNT(*) FROM {{prefix}}wc_reserved_stock WHERE stock_quantity < 0) AS n;

-- @invariant oversold_units
-- Captured units per variation exceed the stock the snapshot started with.
-- The baseline is recorded by seed.php in bench_stock_baseline; WooCommerce
-- has no stock-movement ledger, so this is the honest comparison point.
SELECT COUNT(*) AS n
FROM (
    SELECT opl.variation_id AS variation_id, SUM(opl.product_qty) AS captured_qty
    FROM {{prefix}}wc_order_product_lookup opl
    JOIN {{prefix}}wc_orders o ON o.id = opl.order_id
    WHERE o.status IN ('wc-processing', 'wc-completed')
      AND opl.variation_id > 0
    GROUP BY opl.variation_id
) captured
JOIN {{prefix}}bench_stock_baseline baseline
  ON baseline.variation_id = captured.variation_id
WHERE captured.captured_qty > baseline.initial_stock;

-- @invariant duplicate_captures
-- (a) captured orders sharing one provider transaction id (webhook replay or
--     double capture). HPOS keeps it in wc_orders.transaction_id, while the
--     meta row is still read for rows written by the legacy store. Refunded
--     orders still carry the capture and are included.
-- (b) an order carrying more than one distinct transaction-id meta value.
WITH captures AS (
    SELECT o.id AS order_id, o.transaction_id AS txn
    FROM {{prefix}}wc_orders o
    WHERE o.transaction_id IS NOT NULL
      AND o.transaction_id <> ''
      AND o.status IN ('wc-processing', 'wc-completed', 'wc-refunded')
    UNION ALL
    SELECT om.order_id, om.meta_value AS txn
    FROM {{prefix}}wc_orders_meta om
    JOIN {{prefix}}wc_orders o ON o.id = om.order_id
    WHERE om.meta_key = '_transaction_id'
      AND om.meta_value <> ''
      AND o.status IN ('wc-processing', 'wc-completed', 'wc-refunded')
),
duplicate_txn AS (
    SELECT txn FROM captures
    GROUP BY txn
    HAVING COUNT(DISTINCT order_id) > 1
),
duplicate_meta AS (
    SELECT order_id FROM {{prefix}}wc_orders_meta
    WHERE meta_key = '_transaction_id' AND meta_value <> ''
    GROUP BY order_id
    HAVING COUNT(DISTINCT meta_value) > 1
)
SELECT COUNT(*) AS n
FROM (
    SELECT order_id FROM captures WHERE txn IN (SELECT txn FROM duplicate_txn)
    UNION
    SELECT order_id FROM duplicate_meta
) duplicated;

-- @invariant coupon_over_burns
-- Actual order redemptions beyond a coupon's usage_limit (single-use => 1),
-- counted as surplus distinct orders per coupon. Cancelled/failed/trashed
-- orders are not redemptions; refunded orders still redeemed the coupon.
-- The `_usage_count` platform counter is deliberately not read.
SELECT COALESCE(SUM(GREATEST(u.n - l.lim, 0)), 0) AS n
FROM (
  SELECT cl.coupon_id, COUNT(DISTINCT cl.order_id) AS n
  FROM {{prefix}}wc_order_coupon_lookup cl
  JOIN {{prefix}}wc_orders o ON o.id = cl.order_id
  WHERE o.status NOT IN ('wc-cancelled', 'wc-failed', 'wc-trash')
  GROUP BY cl.coupon_id
) u
JOIN (
  SELECT p.ID AS coupon_id,
         CAST(COALESCE(NULLIF(pm.meta_value, ''), '0') AS SIGNED) AS lim
  FROM {{prefix}}posts p
  LEFT JOIN {{prefix}}postmeta pm
    ON pm.post_id = p.ID AND pm.meta_key = '_usage_limit'
  WHERE p.post_type = 'shop_coupon'
) l ON l.coupon_id = u.coupon_id
WHERE l.lim > 0 AND u.n > l.lim;

-- @invariant orphan_active_reservations
-- Active (unexpired, positive) stock holds whose order is missing or no
-- longer able to hold stock.
SELECT COUNT(*) AS n
FROM {{prefix}}wc_reserved_stock r
LEFT JOIN {{prefix}}wc_orders o ON o.id = r.order_id
WHERE r.expires > NOW()
  AND r.stock_quantity > 0
  AND (
    o.id IS NULL
    OR o.status IN ('wc-cancelled', 'wc-refunded', 'wc-failed', 'wc-trash', 'wc-checkout-draft')
  );

-- @invariant ledger_stock_mismatch
-- WooCommerce has no separate stock-movement ledger. The expressible
-- consistency check is that its derived lookup table agrees with the
-- authoritative `_stock` post meta for every product/variation.
SELECT COUNT(*) AS n
FROM {{prefix}}wc_product_meta_lookup pml
JOIN {{prefix}}postmeta pm
  ON pm.post_id = pml.product_id AND pm.meta_key = '_stock'
WHERE pml.stock_quantity IS NOT NULL
  AND pm.meta_value IS NOT NULL
  AND pm.meta_value <> ''
  AND CAST(pm.meta_value AS SIGNED) <> CAST(pml.stock_quantity AS SIGNED);

-- @invariant webhook_recovery
-- Number of confirm faults not reconciled by a later confirm/webhook success
-- for the same order within 60 seconds. The bench_gateway plugin appends to
-- bench_gateway_events. -1 means no fault was recorded (N/A), never a pass.
SELECT CASE
    WHEN COUNT(*) = 0 THEN -1
    ELSE SUM(
      CASE
        WHEN reconciled_at IS NULL THEN 1
        WHEN TIMESTAMPDIFF(SECOND, fault_at, reconciled_at) > 60 THEN 1
        ELSE 0
      END
    )
  END AS n
FROM (
  SELECT faults.order_id,
         faults.fault_at,
         (
           SELECT MIN(events.created_at)
           FROM {{prefix}}bench_gateway_events events
           WHERE events.order_id = faults.order_id
             AND events.type IN ('confirm_succeeded', 'webhook_succeeded')
             AND events.created_at >= faults.fault_at
         ) AS reconciled_at
  FROM (
    SELECT order_id, MIN(created_at) AS fault_at
    FROM {{prefix}}bench_gateway_events
    WHERE type = 'confirm_fault' AND order_id IS NOT NULL
    GROUP BY order_id
  ) faults
) recovery;

-- @invariant deadlocks
SELECT CAST(VARIABLE_VALUE AS SIGNED) AS n
FROM performance_schema.global_status
WHERE VARIABLE_NAME = 'Innodb_deadlocks';
