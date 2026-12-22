-- commerce-bench correctness oracles (generic, fully parameterized).
--
-- Format
-- ------
-- The file is split into named blocks:
--
--   -- @oracle <name>
--   -- @requires <mapping key>...
--   -- @identifiers <mapping key>...      (keys quoted as SQL identifiers)
--   -- @dialect postgres
--   <SQL>
--   -- @dialect mysql
--   <SQL>
--   -- @end
--
-- An additional `-- @aux` marker means the block is auxiliary evidence (it
-- does not appear in the platform x oracle coverage matrix), and
-- `-- @allow-empty` means a successful query with no rows is valid.
--
-- Each block declares exactly the mapping keys it needs. The runner binds
-- identifiers quoted per dialect ("table" or `table`) and everything else as
-- the mapping's literal value. A key listed as unsupported is never bound:
-- that block is N/A with the adapter's reason, while every other block runs.
--
-- No platform table or column name appears here. Mappings come from
-- adapters/<platform>/oracles.json when present, else matrix.yaml
-- oracles.platforms.<platform>.mapping (see docs/ORACLE-COVERAGE.md).
--
-- Output rows (one or more per executed block):
--   oracle.<name>|<count>|ok
--   oracle_class.<class>.<scenario>.<name>|<count>|
--   payment_state.<state>|<count>|
--
-- `pending_order_max_age` / `pending_payment_max_age` are PostgreSQL interval
-- text by default ("24 hours"). A MySQL mapping must provide MySQL interval
-- text (for example "24 HOUR"), because the interval is dialect syntax.
--
-- Bounds and reason strings:
--   pending payments are only violations when a payment was actually
--   attempted (paid_at, gateway id, or a successful/capture event). A bare
--   abandoned checkout is the warning `stale_pending_payments`, never a
--   product bug and never a bug just because no fault token is present.

-- ---------------------------------------------------------------------------
-- paid_without_capture
-- ---------------------------------------------------------------------------
-- @oracle paid_without_capture
-- @requires orders_table order_id order_payment_status captured_statuses payments_table payment_order_id payment_gateway_id
-- @identifiers orders_table order_id order_payment_status payments_table payment_order_id payment_gateway_id
-- @dialect postgres
WITH violations AS (
    SELECT o.{{order_id}} AS order_id
    FROM {{orders_table}} o
    WHERE o.{{order_payment_status}} IN ({{captured_statuses}})
      AND NOT EXISTS (
            SELECT 1
            FROM {{payments_table}} p
            WHERE p.{{payment_order_id}} = o.{{order_id}}
              AND p.{{payment_gateway_id}} IS NOT NULL
              AND p.{{payment_gateway_id}} <> ''
          )
)
SELECT 'oracle.paid_without_capture' AS metric, count(*)::bigint AS value, 'ok' AS status
FROM violations;
-- @dialect mysql
WITH violations AS (
    SELECT o.{{order_id}} AS order_id
    FROM {{orders_table}} o
    WHERE o.{{order_payment_status}} IN ({{captured_statuses}})
      AND NOT EXISTS (
            SELECT 1
            FROM {{payments_table}} p
            WHERE p.{{payment_order_id}} = o.{{order_id}}
              AND p.{{payment_gateway_id}} IS NOT NULL
              AND p.{{payment_gateway_id}} <> ''
          )
)
SELECT 'oracle.paid_without_capture' AS metric, count(*) AS value, 'ok' AS status
FROM violations;
-- @end

-- ---------------------------------------------------------------------------
-- refund_exceeding_capture
-- ---------------------------------------------------------------------------
-- @oracle refund_exceeding_capture
-- @requires orders_table order_id order_payment_status captured_statuses order_total refunds_table refund_order_id refund_amount refund_status
-- @identifiers orders_table order_id order_payment_status order_total refunds_table refund_order_id refund_amount refund_status
-- @dialect postgres
WITH captured AS (
    SELECT o.{{order_id}} AS order_id, o.{{order_total}} AS captured_amount
    FROM {{orders_table}} o
    WHERE o.{{order_payment_status}} IN ({{captured_statuses}})
),
refunds AS (
    SELECT
        r.{{refund_order_id}} AS order_id,
        COALESCE(sum(r.{{refund_amount}}) FILTER (WHERE r.{{refund_status}} <> 'failed'), 0) AS reserved_refund_amount
    FROM {{refunds_table}} r
    GROUP BY r.{{refund_order_id}}
)
SELECT 'oracle.refund_exceeding_capture' AS metric, count(*)::bigint AS value, 'ok' AS status
FROM refunds r
LEFT JOIN captured c ON c.order_id = r.order_id
WHERE r.reserved_refund_amount > COALESCE(c.captured_amount, 0);
-- @dialect mysql
WITH captured AS (
    SELECT o.{{order_id}} AS order_id, o.{{order_total}} AS captured_amount
    FROM {{orders_table}} o
    WHERE o.{{order_payment_status}} IN ({{captured_statuses}})
),
refunds AS (
    SELECT
        r.{{refund_order_id}} AS order_id,
        COALESCE(SUM(CASE WHEN r.{{refund_status}} <> 'failed' THEN r.{{refund_amount}} ELSE 0 END), 0) AS reserved_refund_amount
    FROM {{refunds_table}} r
    GROUP BY r.{{refund_order_id}}
)
SELECT 'oracle.refund_exceeding_capture' AS metric, count(*) AS value, 'ok' AS status
FROM refunds r
LEFT JOIN captured c ON c.order_id = r.order_id
WHERE r.reserved_refund_amount > COALESCE(c.captured_amount, 0);
-- @end

-- ---------------------------------------------------------------------------
-- negative_net_paid
-- ---------------------------------------------------------------------------
-- @oracle negative_net_paid
-- @requires orders_table order_id order_payment_status captured_statuses order_total refunds_table refund_order_id refund_amount refund_status refund_processed_status
-- @identifiers orders_table order_id order_payment_status order_total refunds_table refund_order_id refund_amount refund_status
-- @dialect postgres
WITH captured AS (
    SELECT o.{{order_id}} AS order_id, o.{{order_total}} AS captured_amount
    FROM {{orders_table}} o
    WHERE o.{{order_payment_status}} IN ({{captured_statuses}})
),
refunds AS (
    SELECT
        r.{{refund_order_id}} AS order_id,
        COALESCE(sum(r.{{refund_amount}}) FILTER (WHERE r.{{refund_status}} = '{{refund_processed_status}}'), 0) AS processed_refund_amount
    FROM {{refunds_table}} r
    GROUP BY r.{{refund_order_id}}
)
SELECT 'oracle.negative_net_paid' AS metric, count(*)::bigint AS value, 'ok' AS status
FROM refunds r
LEFT JOIN captured c ON c.order_id = r.order_id
WHERE COALESCE(c.captured_amount, 0) - r.processed_refund_amount < 0;
-- @dialect mysql
WITH captured AS (
    SELECT o.{{order_id}} AS order_id, o.{{order_total}} AS captured_amount
    FROM {{orders_table}} o
    WHERE o.{{order_payment_status}} IN ({{captured_statuses}})
),
refunds AS (
    SELECT
        r.{{refund_order_id}} AS order_id,
        COALESCE(SUM(CASE WHEN r.{{refund_status}} = '{{refund_processed_status}}' THEN r.{{refund_amount}} ELSE 0 END), 0) AS processed_refund_amount
    FROM {{refunds_table}} r
    GROUP BY r.{{refund_order_id}}
)
SELECT 'oracle.negative_net_paid' AS metric, count(*) AS value, 'ok' AS status
FROM refunds r
LEFT JOIN captured c ON c.order_id = r.order_id
WHERE COALESCE(c.captured_amount, 0) - r.processed_refund_amount < 0;
-- @end

-- ---------------------------------------------------------------------------
-- terminal_state_regressed
-- ---------------------------------------------------------------------------
-- @oracle terminal_state_regressed
-- @requires status_events_table status_event_order_id status_event_from status_event_to status_event_created_at status_event_id terminal_order_statuses
-- @identifiers status_events_table status_event_order_id status_event_from status_event_to status_event_created_at status_event_id
-- @dialect postgres
WITH status_history AS (
    SELECT
        e.{{status_event_order_id}} AS order_id,
        e.{{status_event_from}} AS from_status,
        e.{{status_event_to}} AS to_status,
        lag(e.{{status_event_to}}) OVER (
            PARTITION BY e.{{status_event_order_id}}
            ORDER BY e.{{status_event_created_at}}, e.{{status_event_id}}
        ) AS previous_to_status
    FROM {{status_events_table}} e
)
SELECT 'oracle.terminal_state_regressed' AS metric, count(DISTINCT h.order_id)::bigint AS value, 'ok' AS status
FROM status_history h
WHERE (
        h.previous_to_status IS NOT NULL
        AND h.from_status IS NOT NULL
        AND h.from_status <> h.previous_to_status
      )
   OR (
        h.previous_to_status IN ({{terminal_order_statuses}})
        AND h.to_status <> h.previous_to_status
      );
-- @dialect mysql
WITH status_history AS (
    SELECT
        e.{{status_event_order_id}} AS order_id,
        e.{{status_event_from}} AS from_status,
        e.{{status_event_to}} AS to_status,
        lag(e.{{status_event_to}}) OVER (
            PARTITION BY e.{{status_event_order_id}}
            ORDER BY e.{{status_event_created_at}}, e.{{status_event_id}}
        ) AS previous_to_status
    FROM {{status_events_table}} e
)
SELECT 'oracle.terminal_state_regressed' AS metric, count(DISTINCT h.order_id) AS value, 'ok' AS status
FROM status_history h
WHERE (
        h.previous_to_status IS NOT NULL
        AND h.from_status IS NOT NULL
        AND h.from_status <> h.previous_to_status
      )
   OR (
        h.previous_to_status IN ({{terminal_order_statuses}})
        AND h.to_status <> h.previous_to_status
      );
-- @end

-- ---------------------------------------------------------------------------
-- payment_event_applied_twice
-- ---------------------------------------------------------------------------
-- Definition: one gateway payment id attached to several APPLIED captures.
-- The filter is the shared capture/outcome vocabulary, not row multiplicity:
-- an authorization+failure+applied set is not a duplicate just because the
-- amount matches; two applied capture events sharing one gateway id is.
-- ---------------------------------------------------------------------------
-- @oracle payment_event_applied_twice
-- @requires payments_table payment_gateway_id payment_event_type payment_outcome capture_event_pattern applied_outcome
-- @identifiers payments_table payment_gateway_id payment_event_type payment_outcome
-- @dialect postgres
WITH duplicated AS (
    SELECT p.{{payment_gateway_id}} AS gateway_id
    FROM {{payments_table}} p
    WHERE p.{{payment_gateway_id}} IS NOT NULL
      AND p.{{payment_gateway_id}} <> ''
      AND p.{{payment_event_type}} LIKE {{capture_event_pattern}}
      AND p.{{payment_outcome}} = '{{applied_outcome}}'
    GROUP BY p.{{payment_gateway_id}}
    HAVING count(*) > 1
)
SELECT 'oracle.payment_event_applied_twice' AS metric, count(*)::bigint AS value, 'ok' AS status
FROM duplicated;
-- @dialect mysql
WITH duplicated AS (
    SELECT p.{{payment_gateway_id}} AS gateway_id
    FROM {{payments_table}} p
    WHERE p.{{payment_gateway_id}} IS NOT NULL
      AND p.{{payment_gateway_id}} <> ''
      AND p.{{payment_event_type}} LIKE {{capture_event_pattern}}
      AND p.{{payment_outcome}} = '{{applied_outcome}}'
    GROUP BY p.{{payment_gateway_id}}
    HAVING COUNT(*) > 1
)
SELECT 'oracle.payment_event_applied_twice' AS metric, COUNT(*) AS value, 'ok' AS status
FROM duplicated;
-- @end

-- ---------------------------------------------------------------------------
-- captured_not_received_open_beyond_bound
-- ---------------------------------------------------------------------------
-- @oracle captured_not_received_open_beyond_bound
-- @requires orders_table order_id order_payment_status captured_statuses order_status terminal_order_statuses order_created_at pending_order_max_age run_started_at
-- @identifiers orders_table order_id order_payment_status order_status order_created_at
-- @dialect postgres
WITH open_captured AS (
    SELECT o.{{order_id}} AS order_id,
           (o.{{order_created_at}} >= '{{run_started_at}}') AS in_window
    FROM {{orders_table}} o
    WHERE o.{{order_payment_status}} IN ({{captured_statuses}})
      AND o.{{order_status}} NOT IN ({{terminal_order_statuses}})
      AND o.{{order_created_at}} < now() - interval '{{pending_order_max_age}}'
)
SELECT 'oracle.captured_not_received_open_beyond_bound' AS metric, count(*)::bigint AS value, 'ok' AS status
FROM open_captured WHERE in_window
UNION ALL
SELECT 'oracle_class.warning.no_token.historical_backlog_captured_not_received' AS metric,
       count(*)::bigint AS value, NULL AS status
FROM open_captured WHERE NOT in_window;
-- @dialect mysql
-- MySQL: one reference to `open_captured` via the label join; no temp table
-- reopen and no expression in GROUP BY beyond the projected labels.
WITH open_captured AS (
    SELECT o.{{order_id}} AS order_id,
           (o.{{order_created_at}} >= '{{run_started_at}}') AS in_window
    FROM {{orders_table}} o
    WHERE o.{{order_payment_status}} IN ({{captured_statuses}})
      AND o.{{order_status}} NOT IN ({{terminal_order_statuses}})
      AND o.{{order_created_at}} < NOW() - INTERVAL {{pending_order_max_age}}
),
open_labels AS (
    SELECT 'oracle.captured_not_received_open_beyond_bound' AS metric, 1 AS in_window_flag, 'ok' AS status
    UNION ALL SELECT 'oracle_class.warning.no_token.historical_backlog_captured_not_received', 0, NULL
)
SELECT l.metric AS metric,
       COUNT(o.order_id) AS value,
       l.status AS status
FROM open_labels l
LEFT JOIN open_captured o
  ON (CASE WHEN o.in_window THEN 1 ELSE 0 END) = l.in_window_flag
GROUP BY l.metric, l.status;
-- @end

-- ---------------------------------------------------------------------------
-- pending_payments_older_than_bound (+ stale warning)
-- ---------------------------------------------------------------------------
-- @oracle pending_payments_older_than_bound
-- @requires orders_table order_id order_payment_status pending_payment_status order_created_at pending_payment_max_age order_paid_at order_gateway_payment_id payments_table payment_order_id run_started_at
-- @identifiers orders_table order_id order_payment_status order_created_at order_paid_at order_gateway_payment_id payments_table payment_order_id
-- @dialect postgres
WITH pending AS (
    SELECT
        o.{{order_id}} AS order_id,
        (o.{{order_created_at}} >= '{{run_started_at}}') AS in_window,
        (
            o.{{order_paid_at}} IS NOT NULL
            OR (o.{{order_gateway_payment_id}} IS NOT NULL AND o.{{order_gateway_payment_id}} <> '')
            OR EXISTS (
                SELECT 1 FROM {{payments_table}} p
                WHERE p.{{payment_order_id}} = o.{{order_id}}
            )
        ) AS attempted
    FROM {{orders_table}} o
    WHERE o.{{order_payment_status}} = '{{pending_payment_status}}'
      AND o.{{order_created_at}} < now() - interval '{{pending_payment_max_age}}'
)
SELECT 'oracle.pending_payments_older_than_bound' AS metric, count(*)::bigint AS value, 'ok' AS status
FROM pending WHERE in_window AND attempted
UNION ALL
SELECT 'oracle_class.warning.no_token.stale_pending_payments' AS metric, count(*)::bigint AS value, NULL AS status
FROM pending WHERE in_window AND NOT attempted
UNION ALL
SELECT 'oracle_class.warning.no_token.historical_backlog_attempted_pending_payments' AS metric,
       count(*)::bigint AS value, NULL AS status
FROM pending WHERE NOT in_window AND attempted
UNION ALL
SELECT 'oracle_class.warning.no_token.historical_backlog_stale_pending_payments' AS metric,
       count(*)::bigint AS value, NULL AS status
FROM pending WHERE NOT in_window AND NOT attempted;
-- @dialect mysql
-- MySQL: reference the `pending` CTE once (the runner also inlines compatibility
-- views as CTEs, never TEMPORARY TABLEs, so there is no ERROR 1137 reopen and
-- no ONLY_FULL_GROUP_BY expression in this statement).
WITH pending AS (
    SELECT
        o.{{order_id}} AS order_id,
        (o.{{order_created_at}} >= '{{run_started_at}}') AS in_window,
        (
            o.{{order_paid_at}} IS NOT NULL
            OR (o.{{order_gateway_payment_id}} IS NOT NULL AND o.{{order_gateway_payment_id}} <> '')
            OR EXISTS (
                SELECT 1 FROM {{payments_table}} p
                WHERE p.{{payment_order_id}} = o.{{order_id}}
            )
        ) AS attempted
    FROM {{orders_table}} o
    WHERE o.{{order_payment_status}} = '{{pending_payment_status}}'
      AND o.{{order_created_at}} < NOW() - INTERVAL {{pending_payment_max_age}}
),
pending_labels AS (
    SELECT 'oracle.pending_payments_older_than_bound' AS metric, 1 AS in_window_flag, 1 AS attempted_flag, 'ok' AS status
    UNION ALL SELECT 'oracle_class.warning.no_token.stale_pending_payments', 1, 0, NULL
    UNION ALL SELECT 'oracle_class.warning.no_token.historical_backlog_attempted_pending_payments', 0, 1, NULL
    UNION ALL SELECT 'oracle_class.warning.no_token.historical_backlog_stale_pending_payments', 0, 0, NULL
)
SELECT l.metric AS metric,
       COUNT(p.order_id) AS value,
       l.status AS status
FROM pending_labels l
LEFT JOIN pending p
  ON (CASE WHEN p.in_window THEN 1 ELSE 0 END) = l.in_window_flag
 AND (CASE WHEN p.attempted THEN 1 ELSE 0 END) = l.attempted_flag
GROUP BY l.metric, l.status;
-- @end

-- ---------------------------------------------------------------------------
-- payment_state_census (auxiliary)
-- ---------------------------------------------------------------------------
-- @oracle payment_state_census
-- @aux
-- @allow-empty
-- @requires orders_table order_payment_status
-- @identifiers orders_table order_payment_status
-- @dialect postgres
SELECT 'payment_state.' || s.state AS metric, count(*)::bigint AS value, NULL::text AS status
FROM (
    SELECT COALESCE(o.{{order_payment_status}}, 'unknown') AS state
    FROM {{orders_table}} o
) AS s
GROUP BY s.state;
-- @dialect mysql
-- MySQL ONLY_FULL_GROUP_BY: select and group the derived-table column by its
-- qualified name; the metric expression depends only on s.state.
SELECT CONCAT('payment_state.', s.state) AS metric, COUNT(*) AS value, NULL AS status
FROM (
    SELECT COALESCE(o.{{order_payment_status}}, 'unknown') AS state
    FROM {{orders_table}} o
) AS s
GROUP BY s.state;
-- @end

-- ---------------------------------------------------------------------------
-- payment_fault_classification (auxiliary, PostgreSQL)
-- ---------------------------------------------------------------------------
-- @oracle payment_fault_classification
-- @aux
-- @allow-empty
-- @requires orders_table order_id order_status order_payment_status order_total order_paid_at order_created_at order_gateway_payment_id payments_table payment_order_id payment_event_type payment_outcome payment_amount payment_gateway_id payment_created_at refunds_table refund_order_id refund_amount refund_status refund_created_at status_events_table status_event_order_id status_event_from status_event_to status_event_id status_event_created_at captured_statuses pending_payment_status pending_order_status terminal_order_statuses refund_processed_status capture_event_pattern applied_outcome pending_order_max_age pending_payment_max_age payment_fault_token_regex payment_fault_scenarios_json run_started_at
-- @identifiers orders_table order_id order_status order_payment_status order_total order_paid_at order_created_at order_gateway_payment_id payments_table payment_order_id payment_event_type payment_outcome payment_amount payment_gateway_id payment_created_at refunds_table refund_order_id refund_amount refund_status refund_created_at status_events_table status_event_order_id status_event_from status_event_to status_event_id status_event_created_at
-- @dialect postgres
WITH captured AS (
    SELECT o.{{order_id}} AS order_id, o.{{order_total}} AS captured_amount
    FROM {{orders_table}} o
    WHERE o.{{order_payment_status}} IN ({{captured_statuses}})
),
refunds AS (
    SELECT
        r.{{refund_order_id}} AS order_id,
        COALESCE(sum(r.{{refund_amount}}) FILTER (WHERE r.{{refund_status}} <> 'failed'), 0) AS reserved_refund_amount,
        COALESCE(sum(r.{{refund_amount}}) FILTER (WHERE r.{{refund_status}} = '{{refund_processed_status}}'), 0) AS processed_refund_amount
    FROM {{refunds_table}} r
    GROUP BY r.{{refund_order_id}}
),
status_history AS (
    SELECT
        e.{{status_event_order_id}} AS order_id,
        e.{{status_event_from}} AS from_status,
        e.{{status_event_to}} AS to_status,
        lag(e.{{status_event_to}}) OVER (
            PARTITION BY e.{{status_event_order_id}}
            ORDER BY e.{{status_event_created_at}}, e.{{status_event_id}}
        ) AS previous_to_status
    FROM {{status_events_table}} e
),
status_regressions AS (
    SELECT DISTINCT h.order_id
    FROM status_history h
    WHERE (
            h.previous_to_status IS NOT NULL
            AND h.from_status IS NOT NULL
            AND h.from_status <> h.previous_to_status
          )
       OR (
            h.previous_to_status IN ({{terminal_order_statuses}})
            AND h.to_status <> h.previous_to_status
          )
),
payment_duplicates AS (
    SELECT DISTINCT p.{{payment_order_id}} AS order_id
    FROM {{payments_table}} p
    JOIN (
        SELECT {{payment_gateway_id}} AS gateway_id
        FROM {{payments_table}}
        WHERE {{payment_event_type}} LIKE {{capture_event_pattern}}
          AND {{payment_outcome}} = '{{applied_outcome}}'
          AND {{payment_gateway_id}} IS NOT NULL
          AND {{payment_gateway_id}} <> ''
        GROUP BY {{payment_gateway_id}}
        HAVING count(*) > 1
    ) duplicated ON duplicated.gateway_id = p.{{payment_gateway_id}}
    WHERE p.{{payment_order_id}} IS NOT NULL
),
pending_payments AS (
    SELECT
        o.{{order_id}} AS order_id,
        (
            o.{{order_paid_at}} IS NOT NULL
            OR (o.{{order_gateway_payment_id}} IS NOT NULL AND o.{{order_gateway_payment_id}} <> '')
            OR EXISTS (
                SELECT 1 FROM {{payments_table}} p
                WHERE p.{{payment_order_id}} = o.{{order_id}}
                  AND (p.{{payment_outcome}} = '{{applied_outcome}}'
                       OR p.{{payment_event_type}} LIKE {{capture_event_pattern}})
            )
        ) AS attempted,
        (o.{{order_created_at}} >= '{{run_started_at}}') AS in_window
    FROM {{orders_table}} o
    WHERE o.{{order_payment_status}} = '{{pending_payment_status}}'
      AND o.{{order_created_at}} < now() - interval '{{pending_payment_max_age}}'
),
violations AS (
    SELECT 'paid_without_capture' AS oracle, o.{{order_id}} AS order_id
    FROM {{orders_table}} o
    WHERE (
            o.{{order_payment_status}} IN ({{captured_statuses}})
            OR o.{{order_paid_at}} IS NOT NULL
          )
      AND NOT EXISTS (
            SELECT 1 FROM {{payments_table}} p
            WHERE p.{{payment_order_id}} = o.{{order_id}}
              AND p.{{payment_event_type}} LIKE {{capture_event_pattern}}
              AND p.{{payment_outcome}} = '{{applied_outcome}}'
          )
      AND (o.{{order_gateway_payment_id}} IS NULL OR o.{{order_gateway_payment_id}} = '')
    UNION ALL
    SELECT 'refund_exceeding_capture', r.order_id
    FROM refunds r LEFT JOIN captured c ON c.order_id = r.order_id
    WHERE r.reserved_refund_amount > COALESCE(c.captured_amount, 0)
    UNION ALL
    SELECT 'negative_net_paid', r.order_id
    FROM refunds r LEFT JOIN captured c ON c.order_id = r.order_id
    WHERE COALESCE(c.captured_amount, 0) - r.processed_refund_amount < 0
    UNION ALL
    SELECT 'terminal_state_regressed', order_id FROM status_regressions
    UNION ALL
    SELECT 'payment_event_applied_twice', order_id FROM payment_duplicates
    UNION ALL
    SELECT 'captured_not_received_open_beyond_bound', o.{{order_id}}
    FROM {{orders_table}} o
    WHERE o.{{order_payment_status}} IN ({{captured_statuses}})
      AND o.{{order_status}} = '{{pending_order_status}}'
      AND COALESCE(o.{{order_paid_at}}, o.{{order_created_at}})
          < now() - interval '{{pending_order_max_age}}'
      AND o.{{order_created_at}} >= '{{run_started_at}}'
    UNION ALL
    SELECT 'pending_payments_older_than_bound', order_id
    FROM pending_payments WHERE attempted AND in_window
),
order_faults AS (
    SELECT order_id, min(scenario) AS scenario
    FROM (
        SELECT o.{{order_id}} AS order_id,
               substring(o.{{order_gateway_payment_id}} from '{{payment_fault_token_regex}}') AS scenario
        FROM {{orders_table}} o
        WHERE o.{{order_gateway_payment_id}} ~ '{{payment_fault_token_regex}}'
        UNION ALL
        SELECT p.{{payment_order_id}},
               substring(p.{{payment_gateway_id}} from '{{payment_fault_token_regex}}')
        FROM {{payments_table}} p
        WHERE p.{{payment_gateway_id}} ~ '{{payment_fault_token_regex}}'
          AND p.{{payment_order_id}} IS NOT NULL
    ) tokens
    WHERE scenario IS NOT NULL AND scenario <> ''
    GROUP BY order_id
),
classified AS (
    SELECT
        v.oracle,
        COALESCE(f.scenario, 'no_token') AS scenario,
        CASE
            WHEN f.scenario IS NOT NULL
             AND COALESCE(jsonb_exists((('{{payment_fault_scenarios_json}}')::jsonb) -> f.scenario, v.oracle), false)
            THEN 'expected_fault'
            ELSE 'product_bug'
        END AS classification
    FROM violations v
    LEFT JOIN order_faults f ON f.order_id = v.order_id
)
SELECT 'oracle_class.' || classification || '.' || scenario || '.' || oracle AS metric,
       count(*)::bigint AS value, NULL AS status
FROM classified
GROUP BY classification, scenario, oracle;
-- @end
