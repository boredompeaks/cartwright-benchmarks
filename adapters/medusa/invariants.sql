-- Canonical invariant counters for Medusa 2.24 (PostgreSQL).
--
-- Output contract: one row per metric with columns (metric, value).
-- adapter.js invariants() normalizes these rows into:
--   { negative_stock, oversold_orders, duplicate_captures, coupon_reuse, deadlocks }
--
-- Table/column names were checked against the pinned v2.24.3 module snapshots:
--   inventory_level     (inventory_item_id, location_id, stocked_quantity,
--                        reserved_quantity, deleted_at)
--   reservation_item    (inventory_item_id, location_id, line_item_id,
--                        quantity, deleted_at)
--   order_line_item     (id)
--   order_item          (item_id -> order_line_item.id, order_id)
--   capture             (payment_id, amount, deleted_at)
--   payment             (amount, deleted_at)
--   promotion           (code, "limit", used, deleted_at)
--   order_promotion     (order_id, promotion_id)   [link module]
--   "order"             (id, canceled_at, deleted_at)
--   pg_stat_database    (deadlocks)
--
-- Intent:
--   negative_stock     stock or reservation rows below zero
--   oversold_orders    inventory items whose live holds (reservation_item rows
--                      not soft-deleted) exceed stock, aggregated per
--                      item+location before counting the affected order/line
--                      keys (never per reservation)
--   oversold_units     total units by which live holds exceed stock
--   duplicate_captures surplus capture rows per payment, or over-capture
--   coupon_reuse       a limited promotion redeemed by more non-cancelled
--                      orders than its limit (promotion.used is NOT trusted;
--                      orders with canceled_at set are excluded)
--   orphan_active_reservations
--                      live reservation rows with no live order/cart line item
--   deadlocks          cumulative PostgreSQL deadlocks for this database
--   paid_without_capture
--                      a payment marked captured (captured_at) with no capture row
--   refund_exceeding_capture
--                      refunded amount exceeds captured amount for one payment
--   negative_net_paid  refunded amount exceeds captured amount for one
--                      payment collection (same evidence, collection level)
--   captured_not_received_open_beyond_bound
--                      a captured payment whose collection is still not
--                      completed two hours later (client never saw the state)
--
-- The last four are payment/order-state counters added alongside the canonical
-- five. They use payment, capture, refund, payment_collection and
-- order_payment_collection rows (schema verified from the pinned snapshot).
-- No platform status flag alone decides a violation.
--
-- docs/METHODOLOGY.md 7 invariants and how Medusa expresses them:
--   1 negative stock rows ............... negative_stock
--   2 oversold units .................... oversold_units (oversold_orders keys)
--   3 duplicate captures ................ duplicate_captures
--   4 coupon over-burns ................. coupon_reuse
--   5 orphan active reservations ........ orphan_active_reservations
--   6 ledger/stock-movement mismatch .... N/A: Medusa 2.24 has no append-only
--                                        stock-movement ledger; inventory_level
--                                        is the single stock source, so there is
--                                        no second ledger to reconcile.
--   7 webhook recovery rate ............. N/A in SQL: no payment webhook event
--                                        table exists; the recovery rate is
--                                        measured from mock-gateway events and
--                                        Medusa payment state (gateway.json),
--                                        target 100% reconciled within 60s.
--
-- Every counter is emitted as a named row (metric|value). The canonical five
-- are negative_stock, oversold_orders, duplicate_captures, coupon_reuse and
-- deadlocks; the adapter refuses to coerce a missing canonical row to zero.
--
-- Deadlock delta contract: deadlocks is cumulative for the PostgreSQL instance
-- lifetime and restoring a snapshot does not reset it. The runner must take a
-- baseline (db-before) and report the per-step delta, or restart the database
-- between runs. The adapter returns the raw cumulative counter; it is not a
-- per-run invariant on its own (docs/INVARIANT-CONTRACT.md).

WITH oversold AS (
  SELECT
    il.inventory_item_id,
    il.location_id,
    il.stocked_quantity,
    sum(r.quantity) AS held_quantity
  FROM reservation_item r
  JOIN inventory_level il
    ON il.inventory_item_id = r.inventory_item_id
   AND il.location_id = r.location_id
   AND il.deleted_at IS NULL
  WHERE r.deleted_at IS NULL
  GROUP BY il.inventory_item_id, il.location_id, il.stocked_quantity
  HAVING sum(r.quantity) > il.stocked_quantity
),
counters AS (
  SELECT
    'negative_stock'::text AS metric,
    (
      (SELECT count(*) FROM inventory_level
       WHERE (stocked_quantity < 0 OR reserved_quantity < 0)
         AND deleted_at IS NULL)
      + (SELECT count(*) FROM reservation_item
         WHERE quantity < 0 AND deleted_at IS NULL)
    )::bigint AS value

  UNION ALL

  SELECT
    'oversold_orders'::text,
    count(DISTINCT k)::bigint
  FROM (
    SELECT COALESCE('order:' || oi.order_id, 'res:' || r.id) AS k
    FROM reservation_item r
    JOIN oversold os
      ON os.inventory_item_id = r.inventory_item_id
     AND os.location_id = r.location_id
    LEFT JOIN order_item oi
      ON oi.item_id = r.line_item_id
     AND oi.deleted_at IS NULL
    WHERE r.deleted_at IS NULL
  ) oversold_keys

  UNION ALL

  SELECT
    'oversold_units'::text,
    COALESCE((SELECT sum(held_quantity - stocked_quantity) FROM oversold), 0)::bigint

  UNION ALL

  SELECT
    'duplicate_captures'::text,
    (
      COALESCE((
        SELECT sum(GREATEST(n - 1, 0))
        FROM (
          SELECT payment_id, count(*) AS n
          FROM capture
          WHERE deleted_at IS NULL
          GROUP BY payment_id
        ) per_payment
      ), 0)
      +
      COALESCE((
        SELECT count(*)
        FROM (
          SELECT c.payment_id
          FROM capture c
          JOIN payment p ON p.id = c.payment_id AND p.deleted_at IS NULL
          WHERE c.deleted_at IS NULL
          GROUP BY c.payment_id, p.amount
          HAVING sum(c.amount) > p.amount
        ) over_captured
      ), 0)
    )::bigint

  UNION ALL

  SELECT
    'coupon_reuse'::text,
    COALESCE(sum(GREATEST(redemptions - p."limit", 0)), 0)::bigint
  FROM (
    SELECT op.promotion_id, count(DISTINCT op.order_id) AS redemptions
    FROM order_promotion op
    JOIN "order" o
      ON o.id = op.order_id
     AND o.canceled_at IS NULL
     AND o.deleted_at IS NULL
    GROUP BY op.promotion_id
  ) u
  JOIN promotion p ON p.id = u.promotion_id AND p.deleted_at IS NULL
  WHERE p."limit" IS NOT NULL

  UNION ALL

  SELECT
    'orphan_active_reservations'::text,
    (
      SELECT count(*)
      FROM reservation_item r
      WHERE r.deleted_at IS NULL
        AND (
          r.line_item_id IS NULL
          OR (
            NOT EXISTS (
              SELECT 1 FROM order_item oi
              WHERE oi.item_id = r.line_item_id AND oi.deleted_at IS NULL
            )
            AND NOT EXISTS (
              SELECT 1 FROM cart_line_item cli
              WHERE cli.id = r.line_item_id AND cli.deleted_at IS NULL
            )
          )
        )
    )::bigint

  UNION ALL

  SELECT
    'paid_without_capture'::text,
    (
      SELECT count(*)
      FROM payment p
      WHERE p.deleted_at IS NULL
        AND p.captured_at IS NOT NULL
        AND NOT EXISTS (
          SELECT 1 FROM capture c
          WHERE c.payment_id = p.id AND c.deleted_at IS NULL
        )
    )::bigint

  UNION ALL

  SELECT
    'refund_exceeding_capture'::text,
    (
      SELECT count(*)
      FROM (
        SELECT p.id
        FROM payment p
        JOIN (
          SELECT payment_id, sum(amount) AS captured
          FROM capture
          WHERE deleted_at IS NULL
          GROUP BY payment_id
        ) c ON c.payment_id = p.id
        JOIN (
          SELECT payment_id, sum(amount) AS refunded
          FROM refund
          WHERE deleted_at IS NULL AND status <> 'failed'
          GROUP BY payment_id
        ) r ON r.payment_id = p.id
        WHERE r.refunded > c.captured
      ) over_refunded
    )::bigint

  UNION ALL

  SELECT
    'negative_net_paid'::text,
    (
      SELECT count(*)
      FROM payment_collection pc
      WHERE pc.deleted_at IS NULL
        AND (
          SELECT coalesce(sum(r.amount), 0)
          FROM refund r
          JOIN payment p ON p.id = r.payment_id
          WHERE p.payment_collection_id = pc.id
            AND r.deleted_at IS NULL
            AND r.status <> 'failed'
        ) > (
          SELECT coalesce(sum(c.amount), 0)
          FROM capture c
          JOIN payment p ON p.id = c.payment_id
          WHERE p.payment_collection_id = pc.id
            AND c.deleted_at IS NULL
        )
    )::bigint

  UNION ALL

  SELECT
    'captured_not_received_open_beyond_bound'::text,
    (
      SELECT count(*)
      FROM payment p
      JOIN payment_collection pc ON pc.id = p.payment_collection_id
      WHERE p.deleted_at IS NULL
        AND p.captured_at IS NOT NULL
        AND p.captured_at < now() - interval '2 hours'
        AND pc.status IN ('not_paid', 'awaiting', 'authorized', 'partially_authorized')
    )::bigint

  UNION ALL

  SELECT
    'deadlocks'::text,
    coalesce(max(deadlocks), 0)::bigint
  FROM pg_stat_database
  WHERE datname = current_database()
)
SELECT metric, value
FROM counters
ORDER BY metric;
