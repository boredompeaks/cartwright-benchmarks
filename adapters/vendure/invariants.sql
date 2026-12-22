-- Canonical invariant counters for Vendure 3.x (PostgreSQL).
--
-- Output contract: one row per metric with columns (metric, value, na_reason).
-- adapter.js invariants() normalizes these rows into the seven METHODOLOGY
-- checks plus deadlocks and payment-state probes. A metric whose value is NULL
-- is reported as N/A with na_reason; it is never coerced to zero.
--
-- Schema tolerance: Vendure's TypeORM schema uses quoted camelCase columns and
-- evolves between minor releases. Columns that are not guaranteed by the core
-- API are read through to_jsonb(row)->>'column', and their absence produces
-- NULL + a reason instead of a parse error or a fake zero.
--
-- Table/column expectations (Vendure 3.x core):
--   stock_level      (productVariantId, stockOnHand, stockAllocated)
--   order_line       (orderId, productVariantId, quantity)
--   "order"          (id, state, subTotalWithTax, shippingWithTax)
--   payment          (orderId, state, amount, transactionId, createdAt, deletedAt)
--   promotion        (usageCount, usageLimit, deletedAt)
--   bench_stock_baseline (variant_id, initial_stock)   [adapter-owned, written by the seeder]
--   pg_stat_database (deadlocks)
--
-- Definitions:
--   negative_stock          stock on hand or allocated stock below zero
--   oversold_orders         distinct non-cancelled orders whose line quantity
--                           exceeds the seeded initial stock for that variant
--   oversold_units          units above the seeded initial stock
--   duplicate_captures      surplus settled/authorized payment rows per order
--   over_captured_orders    settled payment amount above the order total
--   coupon_reuse            promotion usageCount above usageLimit
--   orphan_reservations     allocated stock on a variant with no order line in
--                           a state that holds an allocation
--   ledger_stock_mismatch   allocated stock differs from the quantity of
--                           order lines in allocation-holding states
--                           (PaymentSettled..PartiallyDelivered). Vendure
--                           allocates stock when the order is placed, not for
--                           AddingItems/ArrangingPayment carts, so those
--                           states are excluded. This is a proxy: a nonzero
--                           value needs review; zero does not prove the
--                           stock-movement table is clean.
--   webhook_recovery        N/A in SQL: reported by the adapter webhook operation
--   deadlocks               cumulative PostgreSQL deadlocks for this database;
--                           the runner reports the per-run delta
--   paid_without_capture    placed/paid order state with no settled payment row
--   authorized_not_settled  Authorized payment older than two hours
--
-- Deadlock contract: pg_stat_database is cumulative for the instance lifetime
-- and a snapshot restore does not reset it. The runner must take a baseline
-- (db-before) and report the delta, or restart PostgreSQL between runs.

WITH support AS (
  SELECT
    to_regclass('public.stock_level') IS NOT NULL AS has_stock_level,
    EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'promotion' AND column_name = 'usageCount'
    ) AS promotion_usage_count,
    EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'payment' AND column_name = 'orderId'
    ) AS payment_order_id,
    to_regclass('public.bench_stock_baseline') IS NOT NULL AS has_stock_baseline
),
metrics AS (
  SELECT
    'negative_stock'::text AS metric,
    CASE
      WHEN s.has_stock_level THEN (
        SELECT count(DISTINCT sl."productVariantId")
        FROM stock_level sl
        WHERE sl."stockOnHand" < 0 OR sl."stockAllocated" < 0
      )
      ELSE NULL
    END::bigint AS value,
    CASE WHEN NOT s.has_stock_level THEN 'stock_level table not present' END::text AS na_reason
  FROM support s

  UNION ALL

  SELECT
    'oversold_orders',
    CASE
      WHEN s.has_stock_baseline THEN (
        SELECT count(DISTINCT ol."orderId")
        FROM order_line ol
        JOIN bench_stock_baseline b ON b.variant_id = ol."productVariantId"
        JOIN "order" o ON o.id = ol."orderId"
        WHERE (to_jsonb(o)->>'state') <> 'Cancelled'
          AND ol.quantity > b.initial_stock
      )
      ELSE NULL
    END::bigint,
    CASE WHEN NOT s.has_stock_baseline THEN 'bench_stock_baseline is missing; run the seeder before the invariants probe' END::text
  FROM support s

  UNION ALL

  SELECT
    'oversold_units',
    CASE
      WHEN s.has_stock_baseline THEN (
        SELECT COALESCE(sum(GREATEST(ol.quantity - b.initial_stock, 0)), 0)
        FROM order_line ol
        JOIN bench_stock_baseline b ON b.variant_id = ol."productVariantId"
        JOIN "order" o ON o.id = ol."orderId"
        WHERE (to_jsonb(o)->>'state') <> 'Cancelled'
      )
      ELSE NULL
    END::bigint,
    CASE WHEN NOT s.has_stock_baseline THEN 'bench_stock_baseline is missing; run the seeder before the invariants probe' END::text
  FROM support s

  UNION ALL

  SELECT
    'duplicate_captures',
    CASE
      WHEN s.payment_order_id THEN (
        SELECT COALESCE(sum(GREATEST(n - 1, 0)), 0)
        FROM (
          SELECT (to_jsonb(p)->>'orderId') AS order_id, count(*) AS n
          FROM payment p
          WHERE (to_jsonb(p)->>'deletedAt') IS NULL
            AND (to_jsonb(p)->>'state') IN ('Settled', 'Authorized')
            AND (to_jsonb(p)->>'orderId') IS NOT NULL
          GROUP BY 1
        ) per_order
      )
      ELSE NULL
    END::bigint,
    CASE WHEN NOT s.payment_order_id THEN 'payment.orderId column not present' END::text
  FROM support s

  UNION ALL

  SELECT
    'over_captured_orders',
    CASE
      WHEN s.payment_order_id THEN (
        SELECT count(*)
        FROM (
          SELECT p."orderId" AS order_id, sum(p.amount) AS settled
          FROM payment p
          WHERE (to_jsonb(p)->>'deletedAt') IS NULL
            AND (to_jsonb(p)->>'state') = 'Settled'
          GROUP BY 1
        ) paid
        JOIN "order" o ON o.id = paid.order_id
        WHERE paid.settled > (o."subTotalWithTax" + o."shippingWithTax")
      )
      ELSE NULL
    END::bigint,
    CASE WHEN NOT s.payment_order_id THEN 'payment.orderId column not present' END::text
  FROM support s

  UNION ALL

  SELECT
    'coupon_reuse',
    CASE
      WHEN s.promotion_usage_count THEN (
        SELECT COALESCE(sum(GREATEST(usage_count - usage_limit, 0)), 0)
        FROM (
          SELECT
            (to_jsonb(p)->>'usageCount')::bigint AS usage_count,
            (to_jsonb(p)->>'usageLimit')::bigint AS usage_limit
          FROM promotion p
          WHERE (to_jsonb(p)->>'deletedAt') IS NULL
            AND (to_jsonb(p)->>'usageLimit') IS NOT NULL
        ) limited
      )
      ELSE NULL
    END::bigint,
    CASE WHEN NOT s.promotion_usage_count THEN 'promotion.usageCount column not present' END::text
  FROM support s

  UNION ALL

  SELECT
    'orphan_reservations',
    CASE
      WHEN s.has_stock_level THEN (
        SELECT count(*)
        FROM (
          SELECT sl."productVariantId" AS variant_id, sum(sl."stockAllocated") AS allocated
          FROM stock_level sl
          GROUP BY 1
        ) stock
        WHERE stock.allocated > 0
          AND NOT EXISTS (
            SELECT 1
            FROM order_line ol
            JOIN "order" o ON o.id = ol."orderId"
            WHERE ol."productVariantId" = stock.variant_id
              AND o.state IN ('PaymentSettled', 'PartiallyShipped', 'Shipped', 'PartiallyDelivered')
          )
      )
      ELSE NULL
    END::bigint,
    CASE WHEN NOT s.has_stock_level THEN 'stock_level table not present' END::text
  FROM support s

  UNION ALL

  SELECT
    'ledger_stock_mismatch',
    CASE
      WHEN s.has_stock_level THEN (
        SELECT count(*)
        FROM (
          SELECT
            stock.variant_id,
            stock.allocated,
            COALESCE((
              SELECT sum(ol.quantity)
              FROM order_line ol
              JOIN "order" o ON o.id = ol."orderId"
              WHERE ol."productVariantId" = stock.variant_id
                AND o.state IN ('PaymentSettled', 'PartiallyShipped', 'Shipped', 'PartiallyDelivered')
            ), 0) AS open_lines
          FROM (
            SELECT sl."productVariantId" AS variant_id, sum(sl."stockAllocated") AS allocated
            FROM stock_level sl
            GROUP BY 1
          ) stock
        ) ledger
        WHERE ledger.allocated <> ledger.open_lines
      )
      ELSE NULL
    END::bigint,
    CASE WHEN NOT s.has_stock_level THEN 'stock_level table not present' END::text
  FROM support s

  UNION ALL

  SELECT
    'webhook_recovery',
    NULL::bigint,
    'reported by the adapter webhook reconciliation (gateway events -> Vendure order notes), not derivable from SQL'::text
  FROM support s

  UNION ALL

  SELECT
    'deadlocks',
    COALESCE((SELECT max(deadlocks) FROM pg_stat_database WHERE datname = current_database()), 0)::bigint,
    NULL::text
  FROM support s

  UNION ALL

  SELECT
    'paid_without_capture',
    CASE
      WHEN s.payment_order_id THEN (
        SELECT count(*)
        FROM "order" o
        WHERE (to_jsonb(o)->>'state') IN ('PaymentSettled', 'OrderPlaced', 'Completed')
          AND NOT EXISTS (
            SELECT 1 FROM payment p
            WHERE p."orderId" = o.id
              AND (to_jsonb(p)->>'deletedAt') IS NULL
              AND (to_jsonb(p)->>'state') = 'Settled'
          )
      )
      ELSE NULL
    END::bigint,
    CASE WHEN NOT s.payment_order_id THEN 'payment.orderId column not present' END::text
  FROM support s

  UNION ALL

  SELECT
    'authorized_not_settled',
    CASE
      WHEN s.payment_order_id THEN (
        SELECT count(*)
        FROM payment p
        WHERE (to_jsonb(p)->>'deletedAt') IS NULL
          AND (to_jsonb(p)->>'state') = 'Authorized'
          AND p."createdAt" < now() - interval '2 hours'
      )
      ELSE NULL
    END::bigint,
    CASE WHEN NOT s.payment_order_id THEN 'payment.orderId column not present' END::text
  FROM support s
)
SELECT metric, value, na_reason
FROM metrics
ORDER BY metric;
