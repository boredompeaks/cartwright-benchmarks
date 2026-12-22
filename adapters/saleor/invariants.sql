-- commerce-bench canonical invariant probes for Saleor 3.23.x.
--
-- Output is one row per metric:  metric|value
-- The adapter runs this file with:
--   psql -X -q -A -t -F '|' -v ON_ERROR_STOP=1 -f invariants.sql
-- and maps the rows onto the verdict schema keys:
--   negative_stock, oversold_orders, duplicate_captures, coupon_reuse, deadlocks
-- plus the METHODOLOGY 7-check aliases:
--   orphan_reservations, ledger_mismatch, webhook_recovery (N/A + reason when
--   it cannot be expressed in SQL), oversold_units
-- plus the payment/order-state counters:
--   paid_without_capture, refund_exceeding_capture, negative_net_paid,
--   payment_reference_reused, pending_payments_older_than_bound,
--   captured_not_received_open_beyond_bound
-- and the duplicate_cart_lines diagnostic.
--
-- Table names are Saleor's Django defaults (verified against the pinned
-- saleor/warehouse, saleor/order, saleor/payment, saleor/discount and
-- saleor/checkout models for 3.23.55):
--   warehouse_stock            Stock (quantity, quantity_allocated)
--   warehouse_allocation       Allocation (order_line_id, stock_id, quantity_allocated)
--   warehouse_reservation      Reservation (checkout_line_id, stock_id, quantity_reserved)
--   order_orderline            OrderLine
--   order_order                Order (voucher_id, voucher_code, status)
--   checkout_checkoutline      CheckoutLine
--   payment_transactionitem    TransactionItem (psp_reference, charged_value)
--   discount_voucher           Voucher (single_use, usage_limit)
--   discount_vouchercode       VoucherCode (code, used - NOT trusted)
--   pg_stat_database           PostgreSQL deadlock counter
--
-- Notes:
-- * deadlocks is the cumulative PostgreSQL instance counter for this database
--   (pg_stat_database.deadlocks). It is NOT reset by a snapshot restore, so the
--   raw value is not a per-run invariant: the runner must record a baseline
--   (db-before) and report the per-step DELTA, or restart the database between
--   runs. The adapter reports the cumulative value it read; the delta contract
--   lives in runner/collect.js (deadlockCounterFromSnapshot/applyDeadlockDelta)
--   and docs/INVARIANT-CONTRACT.md.
-- * oversold_orders uses live holds only: real allocation rows (order lines)
--   plus active checkout reservations (reserved_until > now()), aggregated per
--   stock row (variant x warehouse) before comparing with physical quantity.
--   It never reads Stock.quantity_allocated as the authority.
-- * coupon_reuse counts distinct non-cancelled, non-draft, non-expired orders
--   that actually redeemed a voucher, from order_order corroborated by
--   discount_orderdiscount. discount_vouchercode.used is a platform counter
--   and is not read.
-- * duplicate_captures counts surplus charged transaction items per order and
--   per PSP reference. It measures effective duplicate captures.
-- * Every metric is a named row (metric|value); the canonical five are
--   negative_stock, oversold_orders, duplicate_captures, coupon_reuse and
--   deadlocks. duplicate_cart_lines is a diagnostic for the concurrent-cart
--   race; the verdict schema only consumes the five canonical metrics above.

WITH stock_usage AS (
    SELECT s.id,
           s.quantity,
           COALESCE(a.allocated, 0) AS allocated,
           COALESCE(r.reserved, 0) AS reserved
    FROM warehouse_stock s
    LEFT JOIN (
        -- Live order allocations only: draft/canceled/expired orders do not
        -- hold stock (Saleor releases allocations on cancel/expire).
        SELECT a.stock_id, sum(a.quantity_allocated) AS allocated
        FROM warehouse_allocation a
        JOIN order_orderline ol ON ol.id = a.order_line_id
        JOIN order_order o ON o.id = ol.order_id
        WHERE o.status NOT IN ('draft', 'canceled', 'expired')
        GROUP BY a.stock_id
    ) a ON a.stock_id = s.id
    LEFT JOIN (
        SELECT stock_id, sum(quantity_reserved) AS reserved
        FROM warehouse_reservation
        WHERE reserved_until > now()
        GROUP BY stock_id
    ) r ON r.stock_id = s.id
),
oversold_stocks AS (
    SELECT id
    FROM stock_usage
    WHERE allocated + reserved > quantity
       OR quantity < 0
),
metrics AS (
    -- Physical stock and every stock-bearing row must never be negative.
    SELECT 'negative_stock' AS metric,
           (
               (SELECT count(*) FROM warehouse_stock WHERE quantity < 0 OR quantity_allocated < 0)
               + (SELECT count(*) FROM warehouse_allocation WHERE quantity_allocated < 0)
               + (SELECT count(*) FROM warehouse_reservation WHERE quantity_reserved < 0)
           )::bigint AS value

    UNION ALL

    -- Distinct order / checkout keys backed by an oversold stock row.
    SELECT 'oversold_orders',
           count(*)::bigint
    FROM (
        SELECT DISTINCT 'order:' || ol.order_id::text AS oversold_key
        FROM warehouse_allocation a
        JOIN order_orderline ol ON ol.id = a.order_line_id
        JOIN order_order o ON o.id = ol.order_id
        WHERE a.stock_id IN (SELECT id FROM oversold_stocks)
          AND a.quantity_allocated > 0
          AND o.status NOT IN ('draft', 'canceled', 'expired')
        UNION
        SELECT DISTINCT 'checkout:' || r.checkout_line_id::text AS oversold_key
        FROM warehouse_reservation r
        WHERE r.stock_id IN (SELECT id FROM oversold_stocks)
          AND r.reserved_until > now()
          AND r.quantity_reserved > 0
    ) oversold_keys

    UNION ALL

    -- More than one effective capture per order, or per PSP reference.
    SELECT 'duplicate_captures',
           (
               COALESCE((
                   SELECT sum(GREATEST(n - 1, 0))
                   FROM (
                       SELECT order_id, count(*) AS n
                       FROM payment_transactionitem
                       WHERE order_id IS NOT NULL AND charged_value > 0
                       GROUP BY order_id
                   ) per_order
               ), 0)
               +
               COALESCE((
                   SELECT sum(GREATEST(n - 1, 0))
                   FROM (
                       SELECT psp_reference, count(*) AS n
                       FROM payment_transactionitem
                       WHERE psp_reference IS NOT NULL AND psp_reference <> '' AND charged_value > 0
                       GROUP BY psp_reference
                   ) per_psp
               ), 0)
           )::bigint

    UNION ALL

    -- Actual order redemptions beyond a voucher's usage limit
    -- (single-use => limit 1). VoucherCode.used is deliberately not read.
    SELECT 'coupon_reuse',
           COALESCE(sum(GREATEST(used - allowed, 0)), 0)::bigint
    FROM (
        SELECT u.used,
               CASE WHEN v.single_use THEN 1 ELSE v.usage_limit END AS allowed
        FROM (
            SELECT voucher_id, count(DISTINCT order_id) AS used
            FROM (
                SELECT voucher_id, id AS order_id
                FROM order_order
                WHERE voucher_id IS NOT NULL
                  AND status NOT IN ('draft', 'canceled', 'expired')
                UNION
                SELECT d.voucher_id, d.order_id
                FROM discount_orderdiscount d
                JOIN order_order o ON o.id = d.order_id
                WHERE d.voucher_id IS NOT NULL
                  AND d.order_id IS NOT NULL
                  AND o.status NOT IN ('draft', 'canceled', 'expired')
            ) redeemed
            GROUP BY voucher_id
        ) u
        JOIN discount_voucher v ON v.id = u.voucher_id
        WHERE v.single_use OR v.usage_limit IS NOT NULL
    ) voucher_usage

    UNION ALL

    -- PostgreSQL deadlock counter for the benchmark database.
    SELECT 'deadlocks',
           COALESCE(deadlocks, 0)::bigint
    FROM pg_stat_database
    WHERE datname = current_database()

    UNION ALL

    -- Orders whose Saleor charge status claims money was taken, but which
    -- have neither a charged TransactionItem nor a legacy captured Payment.
    SELECT 'paid_without_capture',
           count(*)::bigint
    FROM order_order o
    WHERE o.charge_status IN ('partial', 'full', 'overcharged')
      AND NOT EXISTS (
          SELECT 1 FROM payment_transactionitem t
          WHERE t.order_id = o.id AND t.charged_value > 0
      )
      AND NOT EXISTS (
          SELECT 1 FROM payment_payment p
          WHERE p.order_id = o.id AND p.captured_amount > 0
      )

    UNION ALL

    -- Refunded money exceeds charged money per order (TransactionItem keeps
    -- the aggregates, so a double refund is visible here even when the second
    -- refund was granted by an app).
    SELECT 'refund_exceeding_capture',
           count(*)::bigint
    FROM (
        SELECT order_id
        FROM payment_transactionitem
        WHERE order_id IS NOT NULL
        GROUP BY order_id
        HAVING sum(refunded_value) > sum(charged_value)
    ) over_refunded

    UNION ALL

    -- Net captured money is negative: more was refunded than captured.
    SELECT 'negative_net_paid',
           count(*)::bigint
    FROM (
        SELECT order_id
        FROM payment_transactionitem
        WHERE order_id IS NOT NULL
        GROUP BY order_id
        HAVING sum(charged_value) - sum(refunded_value) < 0
    ) negative_net

    UNION ALL

    -- One provider PSP reference charged against several orders.
    SELECT 'payment_reference_reused',
           COALESCE(sum(n - 1), 0)::bigint
    FROM (
        SELECT psp_reference, count(DISTINCT order_id) AS n
        FROM payment_transactionitem
        WHERE psp_reference IS NOT NULL AND psp_reference <> ''
          AND order_id IS NOT NULL AND charged_value > 0
        GROUP BY psp_reference
    ) reused

    UNION ALL

    -- Unpaid orders older than the bound that still carry a transaction:
    -- something was attempted and never resolved. A bare unpaid order with no
    -- transaction is an abandoned checkout and is not counted here.
    SELECT 'pending_payments_older_than_bound',
           count(*)::bigint
    FROM order_order o
    WHERE o.charge_status = 'none'
      AND o.created_at < now() - interval '2 hours'
      AND EXISTS (
          SELECT 1 FROM payment_transactionitem t WHERE t.order_id = o.id
      )

    UNION ALL

    -- Oversold units: physical excess held over stock, summed per stock row
    -- (METHODOLOGY check 2 measures units, oversold_orders above counts keys).
    SELECT 'oversold_units',
           COALESCE(sum(GREATEST(allocated + reserved - quantity, 0)), 0)::bigint
    FROM stock_usage

    UNION ALL

    -- Orphan active reservations (METHODOLOGY check 5): an unexpired hold
    -- whose checkout line no longer exists (completed/abandoned checkouts
    -- release or delete their lines; a leftover is a leak).
    SELECT 'orphan_reservations',
           count(*)::bigint
    FROM warehouse_reservation r
    LEFT JOIN checkout_checkoutline cl ON cl.id = r.checkout_line_id
    WHERE r.reserved_until > now()
      AND r.quantity_reserved > 0
      AND cl.id IS NULL

    UNION ALL

    -- Ledger/stock-movement mismatch (METHODOLOGY check 6): the denormalized
    -- Stock.quantity_allocated must equal the sum of its allocation ledger.
    SELECT 'ledger_mismatch',
           count(*)::bigint
    FROM (
        SELECT s.id
        FROM warehouse_stock s
        LEFT JOIN (
            SELECT stock_id, sum(quantity_allocated) AS allocated
            FROM warehouse_allocation
            GROUP BY stock_id
        ) a ON a.stock_id = s.id
        WHERE s.quantity_allocated <> COALESCE(a.allocated, 0)
    ) mismatched

    UNION ALL

    -- Diagnostic only: one line per (checkout, variant) is expected.
    SELECT 'duplicate_cart_lines',
           count(*)::bigint
    FROM (
        SELECT checkout_id, variant_id
        FROM checkout_checkoutline
        GROUP BY checkout_id, variant_id
        HAVING count(*) > 1
    ) duplicated
)
SELECT metric, value
FROM metrics
ORDER BY metric;

-- METHODOLOGY check 7 (webhook/notification recovery) cannot be expressed in
-- Saleor SQL: the delivery/fault ledger belongs to the mock gateway, not
-- PostgreSQL, and this adapter has no inbound Saleor webhook app. The pay
-- operation reconciles a lost confirm by reading the gateway intent back, but
-- a recovery-rate counter is not a database invariant. Report N/A with reason.
SELECT 'webhook_recovery' AS metric, 'N/A' AS value
UNION ALL
SELECT 'webhook_recovery_reason',
       'no Saleor webhook receiver in this stack; gateway delivery ledger is outside PostgreSQL (pay reconciles a lost confirm by intent read-back)'
