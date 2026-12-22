-- PostgreSQL capacity evidence for commerce-bench.
--
-- One JSON object per output line; runner/collect.js merges the lines by key.
-- Every object is cast to jsonb so PostgreSQL emits canonical, compact
-- single-line text. Read-only. Designed for PostgreSQL 13+ (pg_stat_statements
-- 1.8+ column names) and tolerant of a missing pg_stat_statements extension,
-- an unloaded library, missing privileges, or older servers without
-- pg_stat_checkpointer / pg_stat_wal.
--
-- Missing evidence is explicit: the collector gets a null value plus
-- <section>_status="N/A" and <section>_reason, never a silently absent key.
--
-- Run inside the database container, e.g.:
--   docker exec -i <db> sh -lc \
--     'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -X -q -A -t -f -' < pg-capacity.sql

\pset tuples_only on
\pset format unaligned
\pset pager off
SET statement_timeout = '30s';

-- Feature detection ---------------------------------------------------------
-- \gset stores booleans as t/f, which \if understands.
SELECT to_regclass('pg_stat_statements') IS NOT NULL AS has_pgss \gset
-- The GUC only exists when the library is actually preloaded; querying the
-- view without it raises "must be loaded via shared_preload_libraries".
SELECT EXISTS (
  SELECT 1 FROM pg_catalog.pg_settings WHERE name = 'pg_stat_statements.max'
) AS pgss_loaded \gset
SELECT to_regclass('pg_catalog.pg_stat_checkpointer') IS NOT NULL AS has_checkpointer \gset
SELECT to_regclass('pg_catalog.pg_stat_wal') IS NOT NULL AS has_wal \gset
SELECT to_regclass('pg_wait_sampling_profile') IS NOT NULL AS has_wait_sampling \gset

-- pg_stat_statements --------------------------------------------------------
\if :has_pgss
\if :pgss_loaded
SELECT coalesce(
  has_table_privilege(to_regclass('pg_stat_statements'), 'SELECT'),
  false
) AS can_pgss \gset
\if :can_pgss
SELECT json_build_object(
  'statements',
  (SELECT coalesce(json_agg(s), '[]'::json) FROM (
     SELECT queryid,
            calls,
            rows,
            total_exec_time,
            mean_exec_time,
            min_exec_time,
            max_exec_time,
            stddev_exec_time,
            shared_blks_hit,
            shared_blks_read,
            shared_blks_dirtied,
            shared_blks_written,
            temp_blks_read,
            temp_blks_written,
            wal_records,
            wal_fpi,
            wal_bytes,
            CASE WHEN shared_blks_hit + shared_blks_read > 0
                 THEN round(shared_blks_hit::numeric / (shared_blks_hit + shared_blks_read), 4)
                 ELSE NULL END AS cache_hit_ratio,
            left(regexp_replace(query, '\s+', ' ', 'g'), 500) AS query
       FROM pg_stat_statements
      ORDER BY total_exec_time DESC
      LIMIT 50) s),
  'statements_summary',
  (SELECT json_build_object(
      'calls', sum(calls),
      'total_exec_time_ms', round(sum(total_exec_time)::numeric, 3),
      'mean_exec_time_ms', CASE WHEN sum(calls) > 0
                                THEN round((sum(total_exec_time) / sum(calls))::numeric, 3)
                                ELSE NULL END,
      'rows', sum(rows),
      'shared_blks_hit', sum(shared_blks_hit),
      'shared_blks_read', sum(shared_blks_read),
      'temp_blks_read', sum(temp_blks_read),
      'temp_blks_written', sum(temp_blks_written),
      'wal_bytes', sum(wal_bytes),
      'cache_hit_ratio', CASE WHEN sum(shared_blks_hit) + sum(shared_blks_read) > 0
                              THEN round(sum(shared_blks_hit)::numeric
                                   / (sum(shared_blks_hit) + sum(shared_blks_read)), 4)
                              ELSE NULL END)
     FROM pg_stat_statements),
  'statements_status', 'ok'
)::jsonb;
\else
SELECT json_build_object(
  'statements', '[]'::json,
  'statements_summary', NULL,
  'statements_status', 'N/A',
  'statements_reason', 'no SELECT privilege on pg_stat_statements (grant pg_read_all_stats or connect as the extension owner)'
)::jsonb;
\endif
\else
SELECT json_build_object(
  'statements', '[]'::json,
  'statements_summary', NULL,
  'statements_status', 'N/A',
  'statements_reason', 'pg_stat_statements is installed but not preloaded; set shared_preload_libraries and restart the database (compose.pgstat.yml)'
)::jsonb;
\endif
\else
SELECT json_build_object(
  'statements', '[]'::json,
  'statements_summary', NULL,
  'statements_status', 'N/A',
  'statements_reason', 'pg_stat_statements extension is not installed in this database'
)::jsonb;
\endif

-- Database counters, cache hit ratio, deadlocks ----------------------------
SELECT json_build_object(
  'database',
  (SELECT to_jsonb(d) FROM (
     SELECT datname, numbackends, xact_commit, xact_rollback,
            blks_read, blks_hit, tup_returned, tup_fetched,
            tup_inserted, tup_updated, tup_deleted,
            conflicts, temp_files, temp_bytes, deadlocks,
            blk_read_time, blk_write_time, stats_reset
       FROM pg_stat_database
      WHERE datname = current_database()) d),
  'cache',
  (SELECT json_build_object(
      'blks_hit', blks_hit,
      'blks_read', blks_read,
      'hit_ratio', CASE WHEN blks_hit + blks_read > 0
                        THEN round(blks_hit::numeric / (blks_hit + blks_read), 4)
                        ELSE NULL END)
     FROM pg_stat_database
    WHERE datname = current_database())
)::jsonb;

-- Connections --------------------------------------------------------------
SELECT json_build_object(
  'connections',
  (SELECT json_build_object(
      'max_connections', current_setting('max_connections')::int,
      'used', count(*),
      'by_state', (SELECT coalesce(json_object_agg(state, n), '{}'::json) FROM (
          SELECT coalesce(state, 'unknown') AS state, count(*) AS n
            FROM pg_stat_activity GROUP BY 1) s),
      'by_application', (SELECT coalesce(json_object_agg(app, n), '{}'::json) FROM (
          SELECT coalesce(application_name, '') AS app, count(*) AS n
            FROM pg_stat_activity GROUP BY 1) a))
     FROM pg_stat_activity)
)::jsonb;

-- Wait events and locks ----------------------------------------------------
SELECT json_build_object(
  'wait_events_source', 'pg_stat_activity',
  'wait_events',
  (SELECT coalesce(json_agg(w), '[]'::json) FROM (
     SELECT coalesce(wait_event_type,
                     CASE WHEN state = 'idle' THEN 'Idle' ELSE 'CPU' END) AS wait_type,
            coalesce(wait_event, '') AS wait_event,
            count(*) AS sessions
       FROM pg_stat_activity
      WHERE pid <> pg_backend_pid()
      GROUP BY 1, 2
      ORDER BY 3 DESC) w),
  'locks',
  (SELECT coalesce(json_agg(l), '[]'::json) FROM (
     SELECT locktype, mode, granted, count(*) AS n
       FROM pg_locks
      GROUP BY 1, 2, 3
      ORDER BY 4 DESC) l)
)::jsonb;

-- Optional sampler: only when the pg_wait_sampling extension is installed.
-- The profile view is dumped generically so an older/newer column set cannot
-- break the rest of the capture.
\if :has_wait_sampling
SELECT json_build_object(
  'wait_events_sampling_source', 'pg_wait_sampling_profile',
  'wait_events_sampling',
  (SELECT coalesce(json_agg(to_jsonb(p)), '[]'::json) FROM pg_wait_sampling_profile p)
)::jsonb;
\endif

-- Background writer, checkpointer and WAL --------------------------------
SELECT json_build_object(
  'bgwriter', (SELECT to_jsonb(b) FROM pg_stat_bgwriter b)
)::jsonb;

\if :has_checkpointer
SELECT json_build_object(
  'checkpointer', (SELECT to_jsonb(c) FROM pg_stat_checkpointer c)
)::jsonb;
\else
SELECT json_build_object(
  'checkpointer', NULL,
  'checkpointer_status', 'N/A',
  'checkpointer_reason', 'pg_stat_checkpointer is not available on this server'
)::jsonb;
\endif

\if :has_wal
SELECT json_build_object(
  'wal', (SELECT to_jsonb(w) FROM pg_stat_wal w)
)::jsonb;
\else
SELECT json_build_object(
  'wal', NULL,
  'wal_status', 'N/A',
  'wal_reason', 'pg_stat_wal is not available on this server'
)::jsonb;
\endif

-- Capture metadata: what was available, so a reader never has to guess. ----
SELECT json_build_object(
  'meta', json_build_object(
    'server_version', current_setting('server_version'),
    'database', current_database(),
    'captured_at', now(),
    'pg_stat_statements_available', to_regclass('pg_stat_statements') IS NOT NULL,
    'pg_stat_statements_loaded', EXISTS (
      SELECT 1 FROM pg_catalog.pg_settings WHERE name = 'pg_stat_statements.max'),
    'pg_wait_sampling_available', to_regclass('pg_wait_sampling_profile') IS NOT NULL,
    'shared_preload_libraries', current_setting('shared_preload_libraries', true)
  )
)::jsonb;
