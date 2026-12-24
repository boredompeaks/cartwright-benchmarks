-- One JSON document of every counter Table C needs. Run before and after the window; report.py diffs.
select json_build_object(
 'ts', extract(epoch from now()),
 'tables', (select coalesce(json_agg(json_build_object('t', s.relname, 'ins', n_tup_ins, 'upd', n_tup_upd, 'del', n_tup_del,
     'hot_upd', n_tup_hot_upd, 'dead', n_dead_tup, 'live', n_live_tup, 'seq_scan', seq_scan, 'seq_tup_read', seq_tup_read,
     'idx_scan', coalesce(idx_scan, 0), 'autovacuum', autovacuum_count, 'autoanalyze', autoanalyze_count,
     'heap_hit', coalesce(io.heap_blks_hit, 0), 'heap_read', coalesce(io.heap_blks_read, 0),
     'idx_hit', coalesce(io.idx_blks_hit, 0), 'idx_read', coalesce(io.idx_blks_read, 0))), '[]')
   from pg_stat_user_tables s join pg_statio_user_tables io using (relid)),
 'db', (select row_to_json(d) from (select xact_commit, xact_rollback, deadlocks, conflicts, temp_files, temp_bytes,
     blks_hit, blks_read, tup_inserted, tup_updated, tup_deleted from pg_stat_database where datname = current_database()) d),
 'wal', (select row_to_json(w) from (select wal_records, wal_bytes from pg_stat_wal) w),
 'settings', (select json_object_agg(name, setting) from pg_settings where name in ('max_connections','shared_buffers','work_mem',
     'effective_cache_size','synchronous_commit','fsync','full_page_writes','wal_level','max_wal_size','random_page_cost')),
 'statements', (select coalesce(json_agg(x), '[]') from (select left(query, 300) q, calls, total_exec_time, mean_exec_time, rows
     from pg_stat_statements where dbid = (select oid from pg_database where datname = current_database())
     order by total_exec_time desc limit 50) x)
);
