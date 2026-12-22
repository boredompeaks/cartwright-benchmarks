-- cartwright-benchmarks invariant probes for Cartwright (Django/PostgreSQL).
--
-- Output is one row per named metric:  metric|value
-- The adapter runs this file with:
--   psql -X -q -A -t -F '|' -v ON_ERROR_STOP=1 -f invariants.sql
-- and maps the rows onto the verdict schema keys. Every counter is named; the
-- parser never relies on positional bare numbers. A metric that is absent
-- from the output is the runner's N/A sentinel (-1), never a silent zero.
--
-- The seven methodology checks (docs/METHODOLOGY.md):
--   1. negative_stock          negative stock rows = 0
--   2. oversold_orders         captured/live demand above stock = 0
--   3. duplicate_captures      duplicate captures = 0
--   4. coupon_over_burn        coupon over-burns = 0 (alias coupon_reuse)
--   5. orphan_reservations     orphan active holds = 0
--   6. ledger_mismatch         stock vs append-only ledger mismatch = 0
--   7. webhook_recovery        reported as N/A: no injected-fault ledger with
--                              timestamps lives in Cartwright's database;
--                              gateway/faults.jsonl evidence is the authority.
--                              webhook_recovery_pending is a diagnostic count
--                              of unreconciled payment-event deliveries.
-- deadlocks and duplicate_cart_lines stay as harness diagnostics.
--
-- Table names are Cartwright's Django defaults:
--   products_products, products_productvariant, products_stockmovement,
--   products_stockreservation, cart_cartitem, orders_order, orders_coupon,
--   orders_paymentevent, pg_stat_database
--
-- Deadlock delta contract: `deadlocks` is the raw cumulative
-- pg_stat_database.deadlocks counter. A snapshot restore does NOT reset it;
-- runner/collect.js replaces it with the per-run delta against db-before.json
-- and records {raw, baseline, delta, available} in invariants.json.
--
-- Canonical semantics enforced here:
--   * oversold_orders compares live-hold demand per (product, variant) key
--     with on-hand stock BEFORE counting affected orders: N valid orders of
--     1 unit each against stock=1 are only visible in the aggregate.
--   * coupon_over_burn counts order-row redemptions on non-cancelled orders
--     beyond a coupon's usage_limit plus redemptions that happened after an
--     expired coupon's valid_until. orders_coupon.used_count is never read.
--   * duplicate_captures counts surplus applied capture events per order and
--     per gateway payment id, plus one provider payment id on several orders.
--   * orphan_reservations counts active holds that are expired, on a
--     terminal/cancelled order, or on an order already payment-final.
--   * ledger_mismatch compares each variant/product's current stock with its
--     latest StockMovement.stock_after and checks every consecutive movement
--     against stock_after = previous stock_after + delta.
--
-- Payment/order correctness oracles (paid without capture, refund exceeding
-- capture, negative net paid, terminal-state regression, the same payment
-- event applied twice, stale captured/pending orders) are NOT duplicated
-- here. They live in the generic runner/sql/commerce-oracles.sql and are bound
-- to this schema by adapters/cartwright/oracles.json (engine postgres,
-- dialect postgres, one compatibility view bench_payment_events).

WITH live_holds AS (
    SELECT order_id, product_id, variant_id, quantity
    FROM products_stockreservation
    WHERE status = 'active' AND expires_at > now()
),
scored_holds AS (
    SELECT
        l.order_id,
        l.product_id,
        l.variant_id,
        sum(l.quantity) OVER (PARTITION BY l.product_id, l.variant_id) AS reserved,
        v.stock AS variant_stock,
        p.stock AS product_stock
    FROM live_holds l
    JOIN products_products p ON p.id = l.product_id
    LEFT JOIN products_productvariant v ON v.id = l.variant_id
),
latest_variant_movement AS (
    SELECT DISTINCT ON (variant_id) variant_id, stock_after
    FROM products_stockmovement
    WHERE variant_id IS NOT NULL
    ORDER BY variant_id, created_at DESC, id DESC
),
latest_product_movement AS (
    SELECT DISTINCT ON (product_id) product_id, stock_after
    FROM products_stockmovement
    WHERE variant_id IS NULL
    ORDER BY product_id, created_at DESC, id DESC
),
movement_chain AS (
    SELECT
        variant_id,
        stock_after,
        delta,
        lag(stock_after) OVER (
            PARTITION BY variant_id ORDER BY created_at, id
        ) AS previous_after
    FROM products_stockmovement
    WHERE variant_id IS NOT NULL
),
coupon_redemptions AS (
    SELECT coupon_id, count(*) AS redemptions
    FROM orders_order
    WHERE coupon_id IS NOT NULL
      AND status <> 'cancelled'
    GROUP BY coupon_id
),
coupon_over_burn AS (
    SELECT
        (
            COALESCE((
                SELECT sum(GREATEST(used.redemptions - c.usage_limit, 0))
                FROM coupon_redemptions used
                JOIN orders_coupon c ON c.id = used.coupon_id
                WHERE c.usage_limit IS NOT NULL
            ), 0)
            +
            COALESCE((
                SELECT count(*)
                FROM orders_order o
                JOIN orders_coupon c ON c.id = o.coupon_id
                WHERE o.coupon_id IS NOT NULL
                  AND o.status <> 'cancelled'
                  AND c.valid_until IS NOT NULL
                  AND c.valid_until < now()
                  AND o.created_at > c.valid_until
            ), 0)
        )::bigint AS value
)
SELECT 'negative_stock' AS metric,
       (
           (SELECT count(*) FROM products_products WHERE stock < 0)
           + (SELECT count(*) FROM products_productvariant WHERE stock < 0)
           + (SELECT count(*) FROM products_stockmovement WHERE stock_after < 0)
       )::bigint AS value

UNION ALL

SELECT 'oversold_orders',
       count(DISTINCT order_id)::bigint
FROM scored_holds
WHERE (variant_id IS NOT NULL AND reserved > variant_stock)
   OR (variant_id IS NULL AND reserved > product_stock)

UNION ALL

SELECT 'duplicate_captures',
       (
           COALESCE((
               SELECT sum(GREATEST(n - 1, 0))
               FROM (
                   SELECT order_id, count(*) AS n
                   FROM orders_paymentevent
                   WHERE order_id IS NOT NULL
                     AND event_type LIKE '%captur%'
                     AND outcome = 'applied'
                   GROUP BY order_id
               ) per_order
           ), 0)
           +
           COALESCE((
               SELECT sum(GREATEST(n - 1, 0))
               FROM (
                   SELECT gateway_payment_id, count(*) AS n
                   FROM orders_paymentevent
                   WHERE gateway_payment_id <> ''
                     AND event_type LIKE '%captur%'
                     AND outcome = 'applied'
                   GROUP BY gateway_payment_id
               ) per_payment
           ), 0)
           +
           COALESCE((
               SELECT sum(GREATEST(n - 1, 0))
               FROM (
                   SELECT razorpay_payment_id, count(*) AS n
                   FROM orders_order
                   WHERE razorpay_payment_id IS NOT NULL AND razorpay_payment_id <> ''
                   GROUP BY razorpay_payment_id
               ) per_order_payment
           ), 0)
       )::bigint

UNION ALL

SELECT 'coupon_over_burn', value FROM coupon_over_burn

UNION ALL

-- Harness-compatible alias: the same coupon check under its historical name.
SELECT 'coupon_reuse', value FROM coupon_over_burn

UNION ALL

SELECT 'orphan_reservations',
       count(*)::bigint
FROM products_stockreservation r
LEFT JOIN orders_order o ON o.id = r.order_id
WHERE r.status = 'active'
  AND (
      r.expires_at <= now()
      OR o.id IS NULL
      OR o.status IN ('cancelled', 'delivered')
      OR o.payment_status IN ('captured', 'partially_refunded', 'refunded', 'failed', 'cod_collected', 'cod_refused')
  )

UNION ALL

SELECT 'ledger_mismatch',
       (
           (SELECT count(*)
            FROM latest_variant_movement l
            JOIN products_productvariant v ON v.id = l.variant_id
            WHERE v.stock <> l.stock_after)
           +
           (SELECT count(*)
            FROM latest_product_movement l
            JOIN products_products p ON p.id = l.product_id
            WHERE p.stock <> l.stock_after)
           +
           (SELECT count(*)
            FROM movement_chain
            WHERE previous_after IS NOT NULL
              AND stock_after <> previous_after + delta)
       )::bigint

UNION ALL

-- @invariant webhook_recovery
-- N/A (-1): Cartwright stores webhook deliveries but not the injected-fault
-- ledger or its timestamps, so the "reconciled within 60s" rate cannot be
-- derived from SQL. The run's gateway/faults.jsonl evidence is the authority.
SELECT 'webhook_recovery', (-1)::bigint

UNION ALL

-- Diagnostic: deliveries that did not apply and were never followed by an
-- applied event for the same order.
SELECT 'webhook_recovery_pending',
       count(*)::bigint
FROM orders_paymentevent pe
WHERE pe.outcome <> 'applied'
  AND NOT EXISTS (
      SELECT 1
      FROM orders_paymentevent later
      WHERE later.order_id = pe.order_id
        AND later.outcome = 'applied'
        AND later.created_at >= pe.created_at
  )

UNION ALL

-- @invariant deadlocks
-- Raw cumulative PostgreSQL deadlock counter; the runner applies the per-run
-- delta against its db-before baseline.
SELECT 'deadlocks',
       COALESCE((
           SELECT deadlocks
           FROM pg_stat_database
           WHERE datname = current_database()
       ), 0)::bigint

UNION ALL

-- Diagnostic only: a cart must not hold two lines for the same SKU.
SELECT 'duplicate_cart_lines',
       count(*)::bigint
FROM (
    SELECT cart_id, product_id, variant_id
    FROM cart_cartitem
    GROUP BY cart_id, product_id, variant_id
    HAVING count(*) > 1
) duplicated
ORDER BY metric;
