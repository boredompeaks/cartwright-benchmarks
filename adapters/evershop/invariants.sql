-- EverShop invariant counters for commerce-bench.
--
-- Assumes the EverShop 2.4 PostgreSQL schema after all migrations and that the
-- benchmark starts from a snapshot, so no time window is needed: every row is
-- either seeded history or created by the current run.
--
-- Each block returns exactly one scalar row named n. The numeric N/A sentinel
-- is -1 (schemas/verdict.schema.json); a block never returns a reassuring 0
-- for a check the schema cannot express.
--
-- Core tables (EverShop 2.4 migrations):
--   product_inventory      (product_inventory_product_id, qty, manage_stock)
--   order                  (order_id, uuid, status, payment_status,
--                           shipment_status, coupon, grand_total)
--   order_item             (order_item_order_id, product_id, qty)
--   payment_transaction    (payment_transaction_order_id, transaction_id,
--                           transaction_type, payment_action, amount)
--   coupon                 (coupon, used_time, max_uses_time_per_coupon,
--                           max_uses_time_per_customer, status, end_date)
--   webhook_delivery       (status, attempts, next_attempt_at, completed_at)
--
-- Canonical counters map to verdict.schema.json:
--   negative_stock, oversold_orders, duplicate_captures, coupon_reuse
-- deadlocks is optional; it is a cumulative pg_stat_database value and needs
-- a runner baseline delta to mean anything for one trial.

-- @invariant negative_stock
SELECT COUNT(*) AS n FROM product_inventory WHERE qty < 0;

-- @invariant oversold_units
-- EverShop has no reservation ledger, so the only observable oversell is a
-- negative inventory row. Report the magnitude as extra evidence.
SELECT COALESCE(SUM(-qty), 0)::int AS n FROM product_inventory WHERE qty < 0;

-- @invariant oversold_orders
-- Orders (not canceled/closed) holding items of a product whose inventory is
-- already negative. EverShop decrements product_inventory when order_item is
-- inserted, so a negative row means more units were sold than existed.
SELECT COUNT(DISTINCT oi.order_item_order_id) AS n
FROM order_item oi
JOIN "order" o ON o.order_id = oi.order_item_order_id
JOIN product_inventory pi ON pi.product_inventory_product_id = oi.product_id
WHERE pi.qty < 0
  AND COALESCE(o.status, '') NOT IN ('canceled', 'closed');

-- @invariant duplicate_captures
-- (a) one gateway transaction id recorded against more than one order;
-- (b) one order with more than one distinct capture transaction id.
WITH captures AS (
  SELECT pt.payment_transaction_order_id AS order_id,
         pt.transaction_id
  FROM payment_transaction pt
  WHERE pt.payment_action = 'capture'
    AND pt.transaction_id IS NOT NULL
    AND pt.transaction_id <> ''
)
SELECT COUNT(*) AS n
FROM (
  SELECT transaction_id
  FROM captures
  GROUP BY transaction_id
  HAVING COUNT(DISTINCT order_id) > 1
  UNION
  SELECT order_id::text
  FROM captures
  GROUP BY order_id
  HAVING COUNT(DISTINCT transaction_id) > 1
) duplicated;

-- @invariant coupon_reuse
-- Actual order redemptions beyond a coupon's usage limit, counted as surplus
-- distinct orders. EverShop's trigger-maintained used_time is deliberately not
-- trusted for the invariant. Canceled/closed orders are not redemptions.
WITH redemptions AS (
  SELECT o.coupon AS code, COUNT(DISTINCT o.order_id) AS n
  FROM "order" o
  WHERE o.coupon IS NOT NULL
    AND o.coupon <> ''
    AND COALESCE(o.status, '') NOT IN ('canceled', 'closed')
  GROUP BY o.coupon
)
SELECT COALESCE(
  SUM(GREATEST(r.n - COALESCE(NULLIF(c.max_uses_time_per_coupon, 0), 2147483647), 0)),
  0
)::int AS n
FROM redemptions r
LEFT JOIN coupon c ON c.coupon = r.code;

-- @invariant orphan_active_reservations
-- N/A: EverShop has no stock-reservation table. Carts do not hold stock; the
-- decrement happens at order placement. There is nothing honest to count.
SELECT (-1)::int AS n;

-- @invariant ledger_stock_mismatch
-- Payment-ledger leg: captured transaction total per order differs from the
-- order grand total by more than one minor unit. The stock-movement leg is a
-- separate N/A block below.
SELECT COUNT(*) AS n
FROM (
  SELECT pt.payment_transaction_order_id AS order_id,
         SUM(pt.amount) AS captured
  FROM payment_transaction pt
  WHERE pt.payment_action = 'capture'
  GROUP BY pt.payment_transaction_order_id
) captures
JOIN "order" o ON o.order_id = captures.order_id
WHERE ABS(captures.captured - o.grand_total) > 0.01;

-- @invariant stock_movement_mismatch
-- N/A: EverShop stores only the current inventory qty; there is no immutable
-- stock-movement ledger to reconcile against order items.
SELECT (-1)::int AS n;

-- @invariant webhook_unrecovered
-- Benchmark target is 100% of injected faults reconciled within 60s. EverShop's
-- webhook_delivery is the retry queue and log, so an overdue pending/failed row
-- is the honest unrecovered count.
SELECT COUNT(*) AS n
FROM webhook_delivery
WHERE status IN ('pending', 'failed', 'sending')
  AND COALESCE(next_attempt_at, created_at) < now() - interval '60 seconds';

-- @invariant payment_webhook_recovery
-- N/A in SQL: the injected payment faults live in the mock gateway, not in
-- PostgreSQL. adapter.webhook() verifies the gateway events and reports the
-- recovery evidence; a SQL counter here would be invented.
SELECT (-1)::int AS n;

-- @invariant paid_without_capture
-- A paid order with no capture transaction. COD is offline and excluded only
-- when the order's payment method is the offline method.
SELECT COUNT(*) AS n
FROM "order" o
WHERE o.payment_status = 'paid'
  AND COALESCE(o.payment_method, '') NOT IN ('cod')
  AND NOT EXISTS (
    SELECT 1
    FROM payment_transaction pt
    WHERE pt.payment_transaction_order_id = o.order_id
      AND pt.payment_action = 'capture'
  );

-- @invariant refund_exceeding_capture
-- Refunded amount per order exceeds its captured amount.
SELECT COUNT(*) AS n
FROM (
  SELECT pt.payment_transaction_order_id AS order_id,
         SUM(CASE WHEN pt.payment_action = 'refund' THEN pt.amount ELSE 0 END) AS refunded,
         SUM(CASE WHEN pt.payment_action = 'capture' THEN pt.amount ELSE 0 END) AS captured
  FROM payment_transaction pt
  GROUP BY pt.payment_transaction_order_id
) ledger
WHERE ledger.refunded > ledger.captured;

-- @invariant deadlocks
-- Cumulative counter; the runner must diff against the pre-trial baseline.
SELECT COALESCE(deadlocks, -1) AS n
FROM pg_stat_database
WHERE datname = current_database();
