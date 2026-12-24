-- MySQL equivalent of pg_catalog.sql (WooCommerce). Same keys where a counter exists; report labels it MySQL.
select json_object(
 'ts', unix_timestamp(now(3)),
 'status', (select json_objectagg(variable_name, variable_value) from performance_schema.global_status where variable_name in
   ('Innodb_rows_inserted','Innodb_rows_updated','Innodb_rows_deleted','Innodb_rows_read','Innodb_buffer_pool_read_requests',
    'Innodb_buffer_pool_reads','Innodb_os_log_written','Innodb_row_lock_time','Innodb_row_lock_waits','Handler_read_rnd_next',
    'Select_scan','Select_full_join','Com_commit','Com_rollback','Threads_connected','Max_used_connections','Slow_queries')),
 'deadlocks', (select count from information_schema.innodb_metrics where name='lock_deadlocks'),
 'tables', (select json_arrayagg(json_object('t', object_name, 'ins', count_insert, 'upd', count_update, 'del', count_delete,
     'read', count_read, 'full_scans', 0)) from performance_schema.table_io_waits_summary_by_table where object_schema = database()),
 'settings', (select json_objectagg(variable_name, variable_value) from performance_schema.global_variables where variable_name in
   ('innodb_flush_log_at_trx_commit','sync_binlog','innodb_buffer_pool_size','max_connections','innodb_doublewrite')),
 'statements', (select json_arrayagg(json_object('q', left(digest_text, 300), 'calls', count_star, 'total_exec_time', sum_timer_wait/1e9,
     'mean_exec_time', avg_timer_wait/1e9, 'rows', sum_rows_sent)) from (select * from performance_schema.events_statements_summary_by_digest
     where schema_name = database() order by sum_timer_wait desc limit 50) s)
);
