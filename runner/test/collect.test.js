'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const bench = require('../lib/bench');
const {
  normalizeK6Summary,
  writeStepsFromRawK6,
  detectTimeoutCensoring,
  reconcileOrderCounts,
  extractJourneyFunnel,
  computeOfferedRps,
  classifyWorkload,
  invariantRequiredMissing,
  REQUIRED_INVARIANTS,
  canonicalInvariants,
  parseInvariantRows,
  parseNginxStatuses,
  parseRedisInfo,
  parseRedisMemoryStats,
  parseRedisSlowlog,
  parseRedisClientList,
  parseRedisLatency,
  redisSummary,
  parseMySqlStatus,
  validateOrdersTable,
  resolveOrdersTable,
  deriveOrdersTableFromTables,
  ordersCountViews,
  buildOrdersCountSql,
  buildMySqlOrdersExistsSql,
  buildMySqlOrdersCountSql,
  parseMySqlScalar,
  attachOrdersEvidence,
  snapshotOrderCountReason,
  parseOrdersCountOutput,
  parseCgroupStat,
  parseIoStat,
  parsePressure,
  deadlockCounterFromSnapshot,
  applyDeadlockDelta,
  pgStatEnabled,
  parsePgCapacityOutput,
  ensurePgCapacitySections,
  buildDockerLogArgs,
  boundLogText,
  parseOracleRows,
  sqlStateFromError,
  finalizeOracleResults,
  loadOracleConfig,
  normalizeDialect,
  parseOracleSqlFile,
  quoteOracleIdentifier,
  renderOracleBlock,
  renderOracleViews,
  injectOracleViews,
  runStartedAtFromRunDir,
  formatRunStartedAt,
} = require('../collect');

test('normalizes a k6 summary export', () => {
  const summary = {
    metrics: {
      http_req_duration: { med: 18, avg: 25, 'p(95)': 210, 'p(99)': 340, max: 900 },
      http_reqs: { rate: 12.5, count: 750 },
      http_req_failed: { rate: 0.004 },
      vus_max: { max: 8 },
      iterations: { count: 700 },
      dropped_iterations: { count: 3 },
      checks: { passes: 99, fails: 1 },
      orders_completed: { count: 40 },
      'http_reqs{status:200}': { count: 700 },
      'http_reqs{status:500}': { count: 5 },
    },
  };
  const out = normalizeK6Summary(summary);
  assert.equal(out.achieved_rps, 12.5);
  assert.equal(out.http_reqs_count, 750);
  assert.equal(out.p50_ms, 18);
  assert.equal(out.p95_ms, 210);
  assert.equal(out.p99_ms, 340);
  // Platform-status classified failure: only the 500 counts (5/705); raw k6
  // http_req_failed is kept separately and never gated.
  assert.equal(out.errors.http_req_failed_rate, 5 / 705);
  assert.equal(out.errors.http_req_failed_rate_source, 'http_reqs.classified');
  assert.equal(out.errors.http_req_failed_rate_raw, 0.004);
  assert.equal(out.vus_max, 8);
  assert.equal(out.dropped_iterations, 3);
  assert.equal(out.orders_completed, 40);
  assert.equal(out.status_counts['200'], 700);
  assert.equal(out.status_counts['500'], 5);
});

test('missing k6 percentiles become the N/A sentinel (-1)', () => {
  const out = normalizeK6Summary({ metrics: { http_req_duration: { med: 5, 'p(95)': 9 } } });
  assert.equal(out.p99_ms, -1);
  assert.equal(out.achieved_rps, -1);
});

test('parses metric|value invariant rows', () => {
  const parsed = parseInvariantRows('negative_stock|0\noversold_orders|2\ndeadlocks|1\n');
  assert.equal(parsed.counters.negative_stock, 0);
  assert.equal(parsed.counters.oversold_orders, 2);
  assert.equal(parsed.counters.deadlocks, 1);
  assert.equal(parsed.counters.coupon_reuse, -1);
});

test('maps bare scalar rows to ordered @invariant names', () => {
  const parsed = parseInvariantRows('0\n1\n0\n0\n2\n', [
    'negative_stock', 'oversold_orders', 'duplicate_captures', 'coupon_reuse', 'deadlocks',
  ]);
  assert.deepEqual(parsed.counters, {
    negative_stock: 0, oversold_orders: 1, duplicate_captures: 0, coupon_reuse: 0, deadlocks: 2,
  });
});

test('reads cumulative deadlock counters from postgres and mysql snapshots', () => {
  assert.equal(deadlockCounterFromSnapshot({
    status: 'ok', data: { db: { deadlocks: 12 } },
  }), 12);
  assert.equal(deadlockCounterFromSnapshot({
    status: 'ok', data: { status: { Innodb_deadlocks: 7 } },
  }), 7);
  assert.equal(deadlockCounterFromSnapshot({ status: 'error', data: null }), null);
  assert.equal(deadlockCounterFromSnapshot({ status: 'ok', data: {} }), null);
});

test('reports the deadlock counter as a delta against the baseline', () => {
  const counters = { deadlocks: 15 };
  const applied = applyDeadlockDelta(counters, 4);
  assert.equal(counters.deadlocks, 11);
  assert.deepEqual(applied, { raw: 15, baseline: 4, delta: 11, available: true });

  const reset = { deadlocks: 2 };
  assert.equal(applyDeadlockDelta(reset, 9).delta, 0, 'a reset counter cannot report a negative delta');
  assert.equal(reset.deadlocks, 0);

  const noBaseline = { deadlocks: 15 };
  assert.deepEqual(applyDeadlockDelta(noBaseline, null), {
    raw: 15, baseline: null, delta: null, available: false,
  });
  assert.equal(noBaseline.deadlocks, 15, 'without a baseline the raw counter is kept');
  assert.equal(applyDeadlockDelta({ deadlocks: 15 }, -1).available, false, 'N/A is not a baseline');

  const na = { deadlocks: -1 };
  assert.equal(applyDeadlockDelta(na, 4).available, false);
  assert.equal(na.deadlocks, -1);
});

test('pg-stat evidence is opt-in and merges JSON sections', () => {
  assert.equal(pgStatEnabled({}), false);
  assert.equal(pgStatEnabled({ BENCH_PG_STAT_STATEMENTS: '0' }), false);
  assert.equal(pgStatEnabled({ BENCH_PG_STAT_STATEMENTS: '1' }), true);
  assert.equal(pgStatEnabled({ BENCH_PG_STAT_STATEMENTS: 'yes' }), true);

  const output = [
    '{"statements":[{"calls":3,"total_exec_time":12.5}],"statements_summary":{"calls":3}}',
    'psql: NOTICE: ignoring',
    '{"database":{"numbackends":4,"deadlocks":0},"cache":{"hit_ratio":0.99}}',
    '{"connections":{"max_connections":120,"used":4}}',
    '{"wait_events":[],"locks":[{"locktype":"relation","n":2}]}',
    '{"bgwriter":{"buffers_clean":10}}',
    '{"checkpointer":{"num_timed":2}}',
    '{"wal":{"wal_records":9}}',
    '{"broken":',
  ].join('\n');
  const parsed = parsePgCapacityOutput(output);
  assert.equal(parsed.sections.statements[0].calls, 3);
  assert.equal(parsed.sections.statements_summary.calls, 3);
  assert.equal(parsed.sections.cache.hit_ratio, 0.99);
  assert.equal(parsed.sections.database.numbackends, 4);
  assert.equal(parsed.sections.connections.used, 4);
  assert.equal(parsed.sections.locks[0].n, 2);
  assert.equal(parsed.sections.bgwriter.buffers_clean, 10);
  assert.equal(parsed.sections.checkpointer.num_timed, 2);
  assert.equal(parsed.sections.wal.wal_records, 9);
  assert.equal(parsed.parseErrors.length, 1);
});

test('merges psql-wrapped multi-line pg-stat sections', () => {
  // psql wrapped the json_agg arrays over several lines in the capacity run:
  // object sections survived, array sections (statements/wait_events/locks)
  // were dropped by the old line-by-line parser.
  const output = [
    '{"statements" : [{"queryid":1,"calls":2,"query":"SELECT 1"}, ',
    ' {"queryid":2,"calls":3,"query":"SELECT 2"}], "statements_summary" : {"calls" : 5}}',
    '{"database":{"numbackends":4},"cache":{"hit_ratio":0.99}}',
    '{"wait_events" : [{"wait_type":"Client","wait_event":"ClientRead","sessions":24},',
    '{"wait_type":"Lock","wait_event":"relation","sessions":1}], "locks" : [{"locktype":"relation","mode":"AccessShareLock","granted":true,"n":2},',
    '{"locktype":"virtualxid","mode":"ExclusiveLock","granted":true,"n":1}]}',
    '{"bgwriter":{"buffers_clean":10}}',
  ].join('\n');
  const parsed = parsePgCapacityOutput(output);
  assert.equal(parsed.parseErrors.length, 0);
  assert.equal(parsed.sections.statements.length, 2);
  assert.equal(parsed.sections.statements[1].calls, 3);
  assert.equal(parsed.sections.statements_summary.calls, 5);
  assert.equal(parsed.sections.database.numbackends, 4);
  assert.equal(parsed.sections.wait_events[0].wait_event, 'ClientRead');
  assert.equal(parsed.sections.locks[1].granted, true);
  assert.equal(parsed.sections.bgwriter.buffers_clean, 10);
});

test('does not inject a newline when psql wraps inside a JSON string', () => {
  const output = [
    '{"statements":[{"query":"SELECT 1 ',
    'FROM t"}]}',
  ].join('\n');
  const parsed = parsePgCapacityOutput(output);
  assert.equal(parsed.parseErrors.length, 0);
  assert.equal(parsed.sections.statements[0].query, 'SELECT 1 FROM t');
});

test('a broken pg-stat value does not swallow later sections', () => {
  const parsed = parsePgCapacityOutput('{"broken": }\n{"database":{"numbackends":1}}\n');
  assert.equal(parsed.parseErrors.length, 1);
  assert.equal(parsed.sections.database.numbackends, 1);
});

test('missing pg-stat sections become explicit N/A with a reason', () => {
  const { sections, missing, naSections } = ensurePgCapacitySections(
    { database: { numbackends: 1 } },
    { stderr: 'ERROR: permission denied for relation pg_stat_statements' },
  );
  assert.ok(missing.includes('statements'));
  assert.ok(missing.includes('wait_events'));
  assert.deepEqual(sections.statements, []);
  assert.equal(sections.statements_status, 'N/A');
  assert.match(sections.statements_reason, /permission denied/);
  assert.equal(sections.database.numbackends, 1, 'existing evidence is preserved');
  assert.ok(naSections.includes('statements'));

  const explicit = ensurePgCapacitySections({
    statements: [],
    statements_status: 'N/A',
    statements_reason: 'pg_stat_statements extension is not installed in this database',
  });
  assert.equal(
    explicit.sections.statements_reason,
    'pg_stat_statements extension is not installed in this database',
    'the SQL-provided reason wins over the generic one',
  );
  assert.ok(!explicit.missing.includes('statements'));
});

test('parses nginx access/status lines and error lines', () => {
  const log = [
    '2026-01-01T00:00:00Z 1.2.3.4 - - [01/Jan/2026] "GET / HTTP/1.1" 200 612',
    '2026-01-01T00:00:01Z 1.2.3.4 - - [01/Jan/2026] "POST /checkout HTTP/1.1" 502 120',
    '2026/01/01 00:00:02 [error] 7#7: upstream timed out',
  ].join('\n');
  const parsed = parseNginxStatuses(log);
  assert.equal(parsed.status_counts['200'], 1);
  assert.equal(parsed.status_counts['502'], 1);
  assert.equal(parsed.five_xx, 1);
  assert.equal(parsed.error_lines, 1);
});

test('builds a quoted exact order-count query for BENCH_ORDERS_TABLE', () => {
  const sql = buildOrdersCountSql('orders_order');
  assert.match(sql, /\\set orders_table orders_order/);
  assert.ok(sql.includes('FROM :"orders_table"'), 'the table is used as a quoted identifier');
  assert.ok(sql.includes("'order_count'"));
  assert.ok(
    sql.indexOf('to_regclass') < sql.indexOf('count(*)'),
    'existence is checked before the table is counted',
  );
  assert.ok(sql.indexOf('has_table_privilege') < sql.indexOf('count(*)'));
  assert.equal(validateOrdersTable(' Orders_2 '), 'Orders_2');
});

test('rejects an unsafe BENCH_ORDERS_TABLE instead of interpolating it', () => {
  for (const bad of [
    'orders; DROP TABLE x',
    'orders order',
    '"orders"',
    '',
    '1orders',
    'orders--',
    'public.orders',
  ]) {
    assert.throws(() => validateOrdersTable(bad), /invalid BENCH_ORDERS_TABLE/);
  }
  assert.throws(() => buildOrdersCountSql('orders; DROP TABLE x'), /invalid BENCH_ORDERS_TABLE/);
});

test('a missing orders table yields a null count with a reason', () => {
  const missing = parseOrdersCountOutput(
    '{"order_count": null, "order_count_reason": "table \\"nope\\" not found"}',
  );
  assert.equal(missing.order_count, null);
  assert.match(missing.order_count_reason, /not found/);

  assert.equal(parseOrdersCountOutput('{"order_count": 42}').order_count, 42);
  assert.equal(parseOrdersCountOutput('{"order_count": 0}').order_count, 0);

  const empty = parseOrdersCountOutput('');
  assert.equal(empty.order_count, null);
  assert.match(empty.order_count_reason, /no JSON/);
});

test('resolves the orders table from the adapter mapping with an env override', () => {
  const mapped = resolveOrdersTable('cartwright', { env: {} });
  assert.equal(mapped.table, 'orders_order');
  assert.match(mapped.source, /oracles\.json/);
  assert.equal(mapped.reason, null);

  const override = resolveOrdersTable('cartwright', { env: { BENCH_ORDERS_TABLE: 'custom_orders' } });
  assert.equal(override.table, 'custom_orders');
  assert.equal(override.source, 'BENCH_ORDERS_TABLE');

  assert.throws(
    () => resolveOrdersTable('cartwright', { env: { BENCH_ORDERS_TABLE: 'x; drop' } }),
    /invalid BENCH_ORDERS_TABLE/,
  );

  const unmapped = resolveOrdersTable('no-such-platform', { env: {} });
  assert.equal(unmapped.table, null);
  assert.match(unmapped.reason, /no orders_table mapping/);
});

test('derives an unambiguous orders table from the DB table list', () => {
  const unique = deriveOrdersTableFromTables([
    'orders_order', 'orders_orderitem', 'orders_paymentevent', 'orders_refund',
  ]);
  assert.deepEqual(unique, { table: 'orders_order', source: 'db table list', reason: null });

  const ambiguous = deriveOrdersTableFromTables(['orders_order', 'saleor_order']);
  assert.equal(ambiguous.table, null);
  assert.match(ambiguous.reason, /ambiguous/);

  const none = deriveOrdersTableFromTables(['product', 'customer']);
  assert.equal(none.table, null);
  assert.match(none.reason, /no table ending in order/);
});

test('orders count for a mapped compatibility view is wrapped in the adapter CTE', () => {
  const cte = '"bench_orders" AS (SELECT 1 AS id)';
  const sql = buildOrdersCountSql('bench_orders', { cte, assumeExists: true });
  assert.match(sql, /^\\set orders_table bench_orders$/m);
  assert.ok(sql.includes('WITH "bench_orders" AS'));
  assert.ok(!sql.includes('to_regclass'), 'a CTE has no catalog entry to probe');
  assert.ok(sql.includes('\\gset'));
});

test('builds MySQL orders existence and count probes safely', () => {
  assert.match(
    buildMySqlOrdersExistsSql('wp_wc_orders'),
    /table_name = 'wp_wc_orders'/,
  );
  assert.equal(buildMySqlOrdersCountSql('wp_wc_orders'), 'SELECT COUNT(*) FROM `wp_wc_orders`;');
  assert.match(
    buildMySqlOrdersCountSql('bench_orders', { cte: '`bench_orders` AS (SELECT 1)' }),
    /^WITH `bench_orders`/,
  );
  assert.throws(() => buildMySqlOrdersCountSql('x; DROP TABLE y'), /invalid BENCH_ORDERS_TABLE/);
  assert.equal(parseMySqlScalar('0\n'), 0);
  assert.equal(parseMySqlScalar('42\n'), 42);
  assert.equal(parseMySqlScalar(''), null);
});

test('db snapshot falls back to the table list and records a specific N/A reason', () => {
  const derived = { status: 'ok', data: { tables: [{ relname: 'orders_order' }] } };
  attachOrdersEvidence(
    derived,
    { table: null, source: null, config: null, reason: 'no orders_table mapping' },
    { engine: 'postgres', countOrders: (table) => ({ order_count: table === 'orders_order' ? 5000 : null }) },
  );
  assert.equal(derived.data.orders_table, 'orders_order');
  assert.equal(derived.data.orders_table_source, 'db table list');
  assert.equal(derived.data.order_count, 5000);
  assert.equal(derived.data.order_count_reason, undefined);

  const unavailable = { status: 'ok', data: { tables: [] } };
  attachOrdersEvidence(
    unavailable,
    { table: null, source: null, config: null, reason: 'no orders_table mapping' },
    { engine: 'postgres', countOrders: () => ({ order_count: 3 }) },
  );
  assert.equal(unavailable.data.order_count, null);
  assert.match(unavailable.data.order_count_reason, /no orders_table mapping/);
});

test('orders reconciliation N/A names why each snapshot has no order_count', () => {
  const rec = reconcileOrderCounts({ orders_completed: 977 }, {
    before: { status: 'ok', data: { orders_table: 'orders_order', order_count_reason: 'table "orders_order" not found' } },
    after: { status: 'error', reason: 'psql failed' },
  });
  assert.equal(rec.k6_orders, 977);
  assert.equal(rec.db_exact_orders, null);
  assert.equal(rec.status, 'N/A');
  assert.match(rec.reason, /db-before: table "orders_order" not found/);
  assert.match(rec.reason, /db-after status error: psql failed/);
  assert.match(
    snapshotOrderCountReason({ status: 'ok', data: { order_count: 'not-a-number' } }, 'db-before'),
    /db-before order_count is not a non-negative number/,
  );
});

test('log capture arguments are explicit and bounded', () => {
  assert.deepEqual(
    buildDockerLogArgs('cw-db-1', { tail: 'all', since: '2026-01-01T00:00:00Z' }),
    ['logs', '--tail', 'all', '--since', '2026-01-01T00:00:00Z', '--timestamps', 'cw-db-1'],
  );
  assert.deepEqual(buildDockerLogArgs('nginx', { tail: 5000 }), ['logs', '--tail', '5000', '--timestamps', 'nginx']);
  assert.throws(() => buildDockerLogArgs('x', { tail: '-1' }), /invalid log tail/);
  assert.throws(() => buildDockerLogArgs(''), /container/);

  const bounded = boundLogText('abcdef', 3);
  assert.deepEqual(bounded, { text: 'def', bytes: 6, truncated: true });
  assert.deepEqual(boundLogText('abcdef', 0), { text: 'abcdef', bytes: 6, truncated: false });
  assert.deepEqual(boundLogText('abcdef', 100), { text: 'abcdef', bytes: 6, truncated: false });
});

test('parses oracle and payment-state rows without coercing unknown rows', () => {
  const parsed = parseOracleRows([
    'oracle.paid_without_capture|0',
    'oracle.refund_exceeding_capture|2',
    'oracle.terminal_state_regressed|n/a|history table not mapped',
    'payment_state.captured|10',
    'payment_state.pending|3',
    'oracle_class.expected_fault.double_refund.refund_exceeding_capture|2',
    'oracle_class.product_bug.no_token.paid_without_capture|1',
    'oracle_class.product_bug.double_refund.negative_net_paid|1',
    'oracle_class.warning.no_token.pending_payments_older_than_bound|5',
    'oracle_class.not_a_class.webhook_lost.paid_without_capture|1',
    'not_an_oracle|5',
    'oracle.broken|not-a-number',
  ].join('\n'));
  assert.equal(parsed.oracles.paid_without_capture.value, 0);
  assert.equal(parsed.oracles.refund_exceeding_capture.value, 2);
  assert.equal(parsed.oracles.terminal_state_regressed.value, null);
  assert.equal(parsed.oracles.terminal_state_regressed.status, 'N/A');
  assert.equal(parsed.oracles.terminal_state_regressed.reason, 'history table not mapped');
  assert.deepEqual(parsed.payment_states, { captured: 10, pending: 3 });
  assert.equal(parsed.oracle_classification.expected_fault, 2);
  assert.equal(parsed.oracle_classification.product_bug, 2);
  assert.equal(parsed.oracle_classification.warning, 5);
  assert.deepEqual(parsed.oracle_classification.by_scenario, {
    double_refund: { expected_fault: 2, product_bug: 1, warning: 0 },
    no_token: { expected_fault: 0, product_bug: 1, warning: 5 },
  });
  assert.equal(parsed.oracle_classification.rows.length, 4);
  assert.equal(parsed.invalid.length, 3);
});

test('mysql tab-framed rows parse without changing the postgres pipe format', () => {
  const my = parseOracleRows(
    'oracle.paid_without_capture\t0\tok\npayment_state.captured\t3\t\n',
    { delimiter: '\t' },
  );
  assert.equal(my.oracles.paid_without_capture.value, 0);
  assert.equal(my.payment_states.captured, 3);
  assert.equal(my.invalid.length, 0);

  const pg = parseOracleRows('oracle.paid_without_capture|0|ok\npayment_state.captured|3|\n');
  assert.equal(pg.oracles.paid_without_capture.value, 0);
  assert.equal(pg.payment_states.captured, 3);
});

test('abandoned pending payments are warnings, not product bugs', () => {
  const abandoned = parseOracleRows(
    'oracle_class.warning.no_token.stale_pending_payments|53',
  );
  assert.equal(abandoned.oracle_classification.warning, 53);
  assert.equal(abandoned.oracle_classification.product_bug, 0);
  assert.deepEqual(abandoned.oracle_classification.by_scenario.no_token, {
    expected_fault: 0, product_bug: 0, warning: 53,
  });

  const attempted = parseOracleRows(
    'oracle_class.product_bug.no_token.pending_payments_older_than_bound|1',
  );
  assert.equal(attempted.oracle_classification.product_bug, 1);
  assert.equal(attempted.oracle_classification.warning, 0);
});

test('every Cartwright oracle block renders from the matrix mapping', () => {
  const matrix = bench.loadYamlTolerant(path.join(bench.REPO_ROOT, 'matrix.yaml')).data;
  const config = loadOracleConfig(matrix, 'cartwright');
  assert.ok(config, 'Cartwright has a documented oracle mapping');
  const sql = fs.readFileSync(path.join(bench.REPO_ROOT, 'runner', 'sql', 'commerce-oracles.sql'), 'utf8');
  const defs = parseOracleSqlFile(sql);
  assert.ok(defs.length >= 9);
  for (const def of defs) {
    const rendered = renderOracleBlock(def, {
      dialect: config.dialect,
      mapping: { ...config.mapping, run_started_at: '2026-01-01T00:00:00Z' },
      unsupported: config.unsupported,
    });
    assert.equal(rendered.status, 'ok', `${def.name}: ${rendered.reason || ''}`);
    assert.doesNotMatch(rendered.sql, /\{\{[A-Za-z_]/);
  }

  const pending = defs.find((def) => def.name === 'pending_payments_older_than_bound');
  const pendingSql = renderOracleBlock(pending, {
    dialect: 'postgres',
    mapping: { ...config.mapping, run_started_at: '2026-01-01T00:00:00Z' },
    unsupported: config.unsupported,
  }).sql;
  // Only old pending rows are considered (a captured order is not), attempted
  // ones are violations, bare ones are warnings.
  assert.match(pendingSql, /o\."payment_status" = 'pending'/);
  assert.match(pendingSql, /EXISTS \(/);
  assert.match(pendingSql, new RegExp(`FROM "${config.mapping.payments_table}" p`));
  assert.match(pendingSql, /FROM pending WHERE in_window AND attempted/);
  assert.match(pendingSql, /historical_backlog_/);
  assert.match(pendingSql, /'oracle_class\.warning\.no_token\.stale_pending_payments'/);
  assert.equal(config.mapping.pending_payment_max_age, '2 hours', 'documented default TTL');

  // The token regex extracts the scenario from a realistic gateway payment id
  // even with the amount/currency/signature suffix after the signed token.
  const tokenRe = new RegExp(config.mapping.payment_fault_token_regex);
  const paymentId = 'pay_bench_order_bench_abc123_bf1_double_refund_0123456789abcdef_100_INR_fedcba9876543210';
  assert.equal(paymentId.match(tokenRe)[1], 'double_refund');
  assert.equal('pay_bench_order_bench_abc123_100_INR_fedcba9876543210'.match(tokenRe), null);

  // Every oracle named by a fault scenario exists in the SQL (no typo can
  // silently turn an expected fault into a product bug).
  const scenarios = JSON.parse(config.mapping.payment_fault_scenarios_json);
  const known = new Set(defs.map((def) => def.name));
  for (const [scenario, names] of Object.entries(scenarios)) {
    for (const name of names) assert.ok(known.has(name), `${scenario}: ${name}`);
  }
});

test('postgres and mysql render with per-dialect identifier quoting', () => {
  const def = {
    name: 'x', requires: ['orders_table', 'order_id'], identifiers: ['orders_table', 'order_id'],
    dialects: {
      postgres: 'SELECT {{order_id}} FROM {{orders_table}};',
      mysql: 'SELECT {{order_id}} FROM {{orders_table}};',
    },
  };
  const mapping = { orders_table: 'public.orders', order_id: 'id' };
  assert.equal(normalizeDialect('postgresql'), 'postgres');
  assert.equal(normalizeDialect('mariadb'), 'mysql');
  assert.equal(
    renderOracleBlock(def, { dialect: 'postgres', mapping }).sql,
    'SELECT "id" FROM "public"."orders";',
  );
  assert.equal(
    renderOracleBlock(def, { dialect: 'mysql', mapping }).sql,
    'SELECT `id` FROM `public`.`orders`;',
  );
  assert.throws(() => quoteOracleIdentifier('orders; drop table x', 'postgres'), /invalid SQL identifier/);
  assert.throws(() => quoteOracleIdentifier('1orders', 'mysql'), /invalid SQL identifier/);
});

test('every core oracle has a mysql rendering with no unresolved placeholders', () => {
  const matrix = bench.loadYamlTolerant(path.join(bench.REPO_ROOT, 'matrix.yaml')).data;
  const config = loadOracleConfig(matrix, 'cartwright');
  const defs = parseOracleSqlFile(
    fs.readFileSync(path.join(bench.REPO_ROOT, 'runner', 'sql', 'commerce-oracles.sql'), 'utf8'),
  ).filter((def) => !def.aux);
  for (const def of defs) {
    const rendered = renderOracleBlock(def, {
      dialect: 'mysql',
      mapping: { ...config.mapping, run_started_at: '2026-01-01 00:00:00' },
      unsupported: config.unsupported,
    });
    assert.equal(rendered.status, 'ok', `${def.name}: ${rendered.reason || ''}`);
    assert.doesNotMatch(rendered.sql, /\{\{[A-Za-z_]/);
  }
});

test('run start comes from db-before captured_at, then config, and is validated', () => {
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'bench-run-start-'));
  try {
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ created_at: '2026-01-01T00:00:00Z' }));
    let start = runStartedAtFromRunDir(dir);
    assert.equal(start.iso, '2026-01-01T00:00:00.000Z');
    assert.equal(start.source, 'config.json.created_at');

    fs.writeFileSync(path.join(dir, 'db-before.json'), JSON.stringify({ captured_at: '2026-01-02T03:04:05Z' }));
    start = runStartedAtFromRunDir(dir);
    assert.equal(start.iso, '2026-01-02T03:04:05.000Z');
    assert.equal(start.source, 'db-before.json.captured_at');

    fs.writeFileSync(path.join(dir, 'db-before.json'), JSON.stringify({ captured_at: 'not-a-date' }));
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ created_at: 'also-bad' }));
    start = runStartedAtFromRunDir(dir);
    assert.equal(start.iso, null);
    assert.match(start.reason, /invalid run start/);

    assert.equal(formatRunStartedAt('2026-01-02T03:04:05Z', 'postgres'), '2026-01-02T03:04:05.000Z');
    assert.equal(formatRunStartedAt('2026-01-02T03:04:05Z', 'mysql'), '2026-01-02 03:04:05');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('age-bound oracles split windowed violations from historical advisories', () => {
  const matrix = bench.loadYamlTolerant(path.join(bench.REPO_ROOT, 'matrix.yaml')).data;
  const config = loadOracleConfig(matrix, 'cartwright');
  const defs = parseOracleSqlFile(
    fs.readFileSync(path.join(bench.REPO_ROOT, 'runner', 'sql', 'commerce-oracles.sql'), 'utf8'),
  );
  const mapping = { ...config.mapping, run_started_at: '2026-01-02T03:04:05.000Z' };
  for (const name of ['captured_not_received_open_beyond_bound', 'pending_payments_older_than_bound']) {
    const def = defs.find((item) => item.name === name);
    const rendered = renderOracleBlock(def, { dialect: 'postgres', mapping, unsupported: config.unsupported });
    assert.equal(rendered.status, 'ok', name);
    assert.match(rendered.sql, />= '2026-01-02T03:04:05\.000Z'/, name);
    assert.match(rendered.sql, /historical_backlog_/, `${name} keeps the advisory`);
    assert.match(rendered.sql, /WHERE in_window/, `${name} scopes violations to the run window`);
  }
  const pending = defs.find((item) => item.name === 'pending_payments_older_than_bound');
  const withoutStart = renderOracleBlock(pending, {
    dialect: 'postgres', mapping: config.mapping, unsupported: config.unsupported,
  });
  assert.equal(withoutStart.status, 'N/A', 'a missing run start is not silently zero');
  assert.match(withoutStart.reason, /run_started_at/);
});

test('a partial mapping runs supported oracles and N/As only the unsupported ones', () => {
  const defs = [
    {
      name: 'needs_a', requires: ['a'], identifiers: ['a'], dialects: { postgres: 'SELECT {{a}};' },
      aux: false, allowEmpty: false,
    },
    {
      name: 'needs_b', requires: ['b'], identifiers: ['b'], dialects: { postgres: 'SELECT {{b}};' },
      aux: false, allowEmpty: false,
    },
  ];
  const rendered = defs.map((def) => renderOracleBlock(def, { dialect: 'postgres', mapping: { a: 't' } }));
  assert.equal(rendered[0].status, 'ok');
  assert.equal(rendered[1].status, 'N/A');
  assert.match(rendered[1].reason, /b/);

  const unsupported = renderOracleBlock(defs[0], {
    dialect: 'postgres', mapping: { a: 'never_used' }, unsupported: { a: 'no honest mapping' },
  });
  assert.equal(unsupported.status, 'N/A');
  assert.equal(unsupported.reason, 'no honest mapping');
  assert.doesNotMatch(unsupported.sql || '', /never_used/, 'an unsupported key is never interpolated');
});

test('adapter oracle configs validate engine, dialect, unsupported reasons and views', () => {
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'bench-oracle-config-'));
  const file = path.join(dir, 'oracles.json');
  try {
    fs.writeFileSync(file, JSON.stringify({ engine: 'postgres', dialect: 'mysql' }));
    assert.throws(() => loadOracleConfig({}, 'saleor', dir), /does not match dialect/);
    fs.writeFileSync(file, JSON.stringify({ engine: 'postgres', dialect: 'postgresql', unsupported: { x: '' } }));
    assert.throws(() => loadOracleConfig({}, 'saleor', dir), /unsupported\.x needs a reason/);
    fs.writeFileSync(file, JSON.stringify({
      engine: 'postgres', dialect: 'postgresql',
      mapping: { orders_table: 'orders_order' }, unsupported: { x: 'no honest mapping' },
      views: [{ name: 'v1', sql: 'SELECT 1 AS x' }],
    }));
    const config = loadOracleConfig({}, 'saleor', dir);
    assert.equal(config.dialect, 'postgres');
    assert.equal(config.unsupported.x, 'no honest mapping');
    assert.equal(config.views[0].name, 'v1');
    assert.match(config.source, /oracles\.json$/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('compatibility views render as ordered CTE prefixes for both dialects', () => {
  const views = [
    { name: 'order_payment', sql: 'SELECT o.id, p.status FROM {{orders_table}} o JOIN payments p ON p.order_id = o.id' },
    { name: 'payment_capture', sql: 'SELECT * FROM order_payment WHERE status = \'captured\'' },
  ];
  const pg = renderOracleViews(views, { dialect: 'postgres', mapping: { orders_table: 'orders_order' } });
  assert.ok(pg.indexOf('"order_payment" AS (') < pg.indexOf('"payment_capture" AS ('));
  assert.match(pg, /FROM orders_order o/, 'view SQL is adapter-authored and substituted verbatim');
  const injected = injectOracleViews(pg, 'WITH existing AS (SELECT 1) SELECT * FROM existing');
  assert.match(injected, /^WITH "order_payment" AS \(/);
  assert.ok(injected.indexOf('"payment_capture" AS (') < injected.indexOf('existing AS ('));
  assert.match(injectOracleViews(pg, 'SELECT 1'), /^WITH "order_payment" AS \(/);

  const my = renderOracleViews(views, { dialect: 'mysql', mapping: { orders_table: 'orders' } });
  assert.ok(my.indexOf('`order_payment` AS (') < my.indexOf('`payment_capture` AS ('));
  assert.match(my, /FROM orders o/);
  assert.doesNotMatch(my, /CREATE (TEMPORARY )?TABLE/);
  assert.throws(
    () => renderOracleViews([{ name: 'v', sql: 'SELECT {{missing}}' }], { dialect: 'postgres', mapping: {} }),
    /unmapped key missing/,
  );
});

test('a mapped oracle with zero violations is 0/pass, not an absent row', () => {
  const parsed = parseOracleRows('oracle.paid_without_capture|0|ok');
  assert.equal(parsed.oracles.paid_without_capture.status, 'ok');
  const finalized = finalizeOracleResults(parsed, ['paid_without_capture']);
  assert.equal(finalized.status, 'ok');
  assert.deepEqual(finalized.oracles.paid_without_capture, {
    value: 0, status: 'pass', reason: null,
  });
});

test('a failed oracle query is an explicit error with SQLSTATE, never N/A', () => {
  const stderr = 'ERROR:  42P01: relation "orders_order" does not exist';
  assert.equal(sqlStateFromError(stderr), '42P01');
  const finalized = finalizeOracleResults(parseOracleRows(''), ['paid_without_capture'], { sqlError: stderr });
  assert.equal(finalized.status, 'error');
  assert.equal(finalized.oracles.paid_without_capture.status, 'error');
  assert.equal(finalized.oracles.paid_without_capture.value, null);
  assert.match(finalized.oracles.paid_without_capture.reason, /SQLSTATE 42P01/);
  assert.match(finalized.oracles.paid_without_capture.reason, /orders_order/);
});

test('a missing row for a mapped oracle is an error, not N/A', () => {
  const finalized = finalizeOracleResults(parseOracleRows('oracle.other|0|ok'), ['paid_without_capture']);
  assert.equal(finalized.status, 'error');
  assert.equal(finalized.oracles.paid_without_capture.status, 'error');
  assert.match(finalized.oracles.paid_without_capture.reason, /did not return a row/);
});

test('an explicitly unmapped oracle is N/A; the platform-level case is N/A too', () => {
  const finalized = finalizeOracleResults(
    parseOracleRows('oracle.terminal_state_regressed|n\/a|history table not mapped'),
    ['terminal_state_regressed'],
  );
  assert.equal(finalized.status, 'N/A');
  assert.equal(finalized.oracles.terminal_state_regressed.status, 'N/A');

  const emptyAdapter = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'bench-oracle-'));
  try {
    assert.equal(loadOracleConfig({ oracles: { platforms: {} } }, 'saleor', emptyAdapter), null);
  } finally {
    fs.rmSync(emptyAdapter, { recursive: true, force: true });
  }
});

test('warning classification survives an oracle error and is never a product bug', () => {
  const parsed = parseOracleRows(
    'oracle_class.warning.no_token.stale_pending_payments|53\n' +
    'oracle.paid_without_capture|error|SQLSTATE 57014: canceled',
  );
  assert.equal(parsed.oracle_classification.warning, 53);
  assert.equal(parsed.oracle_classification.product_bug, 0);
  const finalized = finalizeOracleResults(parsed, ['paid_without_capture']);
  assert.equal(finalized.oracles.paid_without_capture.status, 'error');
  assert.equal(parsed.oracle_classification.by_scenario.no_token.warning, 53);
});

test('every core oracle block emits its own aggregate row (zero is a row)', () => {
  const matrix = bench.loadYamlTolerant(path.join(bench.REPO_ROOT, 'matrix.yaml')).data;
  const config = loadOracleConfig(matrix, 'cartwright');
  const sql = fs.readFileSync(path.join(bench.REPO_ROOT, 'runner', 'sql', 'commerce-oracles.sql'), 'utf8');
  const defs = parseOracleSqlFile(sql);
  for (const def of defs.filter((item) => !item.aux)) {
    const rendered = renderOracleBlock(def, {
      dialect: 'postgres',
      mapping: { ...config.mapping, run_started_at: '2026-01-01T00:00:00Z' },
      unsupported: config.unsupported,
    });
    assert.equal(rendered.status, 'ok', def.name);
    assert.ok(rendered.sql.includes(`'oracle.${def.name}'`), `${def.name} emits its aggregate row`);
  }
  const classification = defs.find((def) => def.name === 'payment_fault_classification');
  assert.equal(classification.aux, true);
  assert.equal(classification.allowEmpty, true, 'no violations is a valid empty classification result');
});

test('parses Redis INFO, memory stats, slowlog, clients and latency', () => {
  const info = parseRedisInfo([
    '# Server',
    'redis_version:7.2.4',
    'used_memory:1048576',
    'used_memory_human:1.00M',
    'maxmemory:2097152',
    'keyspace_hits:90',
    'keyspace_misses:10',
    'evicted_keys:2',
    'expired_keys:3',
    'instantaneous_ops_per_sec:42',
    'connected_clients:5',
    'blocked_clients:1',
    'rejected_connections:0',
    'total_commands_processed:1000',
  ].join('\n'));
  assert.equal(info.redis_version, '7.2.4');
  assert.equal(info.used_memory, 1048576);
  assert.equal(info.keyspace_hits, 90);

  const memory = parseRedisMemoryStats('peak.allocated\n2097152\ntotal.allocated\n1048576\n');
  assert.deepEqual(memory, { 'peak.allocated': 2097152, 'total.allocated': 1048576 });

  const slowlog = parseRedisSlowlog([
    '14', '1700000000', '1234', '2', 'GET', 'foo',
    '15', '1700000001', '99', '1', 'PING',
  ].join('\n'));
  assert.equal(slowlog.length, 2);
  assert.deepEqual(slowlog[0], {
    id: 14, timestamp: 1700000000, duration_us: 1234, argc: 2, args: ['GET', 'foo'],
  });

  const clients = parseRedisClientList('id=1 addr=127.0.0.1:1 name=cmd db=0\nid=2 addr=127.0.0.1:2 name=worker db=0\n');
  assert.equal(clients.length, 2);
  assert.equal(clients[1].name, 'worker');

  const latency = parseRedisLatency('fork 1700000000 12 40\nnot-an-event\n');
  assert.deepEqual(latency, [{ event: 'fork', timestamp: 1700000000, latency_ms: 12, max_ms: 40 }]);

  const summary = redisSummary(info, memory, slowlog, clients, latency);
  assert.equal(summary.memory_pct, 50);
  assert.equal(summary.hit_rate, 0.9);
  assert.equal(summary.slowlog_entries, 2);
  assert.equal(summary.connected_clients, 5);
  assert.equal(redisSummary({ maxmemory: 0, used_memory: 10 }, {}, [], [], []).memory_pct, null);
});

test('nginx counts dispatch ids and reports header absence honestly', () => {
  const line = (did) => `1.2.3.4 - - [01/Jan/2026] "GET /x HTTP/1.1" 200 10 "-" "k6" rt=0.1 urt=0.1 upstream=10.0.0.1 did=${did} xff="-"`;
  const parsed = parseNginxStatuses([line('d1'), line('d2'), line('d1'), line('-')].join('\n'));
  assert.equal(parsed.requests, 4);
  assert.equal(parsed.dispatch_lines, 3);
  assert.equal(parsed.unique_dispatch_ids, 2);
  assert.equal(parsed.requests_without_dispatch_id, 1);
  assert.equal(parsed.dispatch_header_present, true);

  const absent = parseNginxStatuses(line('-'));
  assert.equal(absent.dispatch_lines, 0);
  assert.equal(absent.dispatch_header_present, false);
});

test('parses MySQL status and cgroup counters', () => {
  const status = parseMySqlStatus('Questions\t42\nInnodb_rows_read\t100\n');
  assert.equal(status.Questions, 42);
  const cpu = parseCgroupStat('usage_usec 123\nnr_periods 4\nnr_throttled 1\n');
  assert.equal(cpu.usage_usec, 123);
  assert.equal(cpu.nr_throttled, 1);
  const io = parseIoStat('8:0 rbytes=10 wbytes=20 rios=1 wios=2\n8:16 rbytes=5 wbytes=7 rios=1 wios=1\n');
  assert.deepEqual([io.rbytes, io.wbytes, io.rios, io.wios], [15, 27, 2, 3]);
  const pressure = parsePressure('some avg10=1.50 avg60=0.50 avg300=0.10 total=5\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=0\n');
  assert.equal(pressure.some.avg10, 1.5);
  assert.equal(pressure.full.total, 0);
});

/* ------------------------------------------------------------------------- */
/* fixture-driven k6 normalization and negative cases                        */
/* ------------------------------------------------------------------------- */

function loadFixture(name) {
  return JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', name), 'utf8'));
}

test('real-shaped k6 raw summary + harness summary normalizes offered_rps, dropped, corrected p95, funnel and reconciliation', () => {
  const raw = loadFixture('k6-summary.raw.json');
  const harness = loadFixture('harness-summary.json');
  const out = normalizeK6Summary(raw, { harness });
  assert.equal(out.source, 'k6-summary-export');
  assert.equal(out.status, 'ok');
  assert.equal(out.has_workload, true);
  assert.equal(out.zero_workload, false);
  // The actual k6 executor options are authoritative; the planned schedule
  // envelope is cross-checked and a disagreement is surfaced, not hidden.
  assert.ok(Math.abs(out.offered_rps - 12180 / 840) < 1e-9);
  assert.equal(out.offered_rps_source, 'k6_options.scenarios');
  assert.ok(Math.abs(out.offered_rps_candidates.schedule - 15720 / 840) < 1e-9);
  assert.ok(out.offered_rps_disagreement);
  assert.equal(out.scheduled_arrivals_per_s, out.offered_rps);
  assert.equal(out.iterations, 13771);
  assert.ok(Math.abs(out.iterations_per_s - 13771 / 840) < 1e-3);
  assert.equal(out.http_reqs_count, 82400);
  assert.equal(out.family_ops_count, 41200);
  assert.equal(out.achieved_rps_unit, 'family_ops_per_s');
  assert.ok(Math.abs(out.achieved_rps - 41200 / 840) < 1e-3);
  assert.equal(out.dropped_iterations, 1949);
  assert.ok(out.dropped_iterations_fraction > 0.1);
  assert.equal(out.p50_ms, 45.1);
  assert.equal(out.p95_ms, 320.4);
  assert.equal(out.p99_ms, 480.6);
  assert.equal(out.corrected_p95_ms, 420.3);
  assert.equal(out.corrected_p95_method, 'harness_explicit');
  assert.equal(out.corrected_p95_source, 'harness.corrected_p95_ms');
  assert.equal(out.duration_seconds, 840);
  // Error definitions stay separate: unexpected is the bench metric, not http_req_failed.
  assert.equal(out.errors.unexpected_error_rate, 0.004);
  assert.equal(out.errors.unexpected_error_rate_source, 'bench_unexpected_error_rate');
  assert.ok(Math.abs(out.errors.http_req_failed_rate - 40 / 82400) < 1e-9);
  assert.equal(out.errors.http_req_failed_rate_source, 'bench_http_status.classified');
  assert.equal(out.errors.http_req_failed_rate_raw, 0.012);
  assert.equal(out.errors.http_5xx_rate, 0);
  assert.equal(out.errors.rate_limited_429_count, 40);
  assert.ok(Math.abs(out.errors.rate_limited_429_rate - 40 / 82400) < 1e-9);
  assert.equal(out.errors.rate_limited_429_source, 'bench_http_status');
  assert.ok(Math.abs(out.errors.expected_negative_rate - 200 / 41200) < 1e-9);
  assert.equal(out.errors.retries, 15);
  assert.equal(out.errors.checks_failed_rate, 11 / 13771);
  assert.equal(out.status_counts['200'], 82000);
  assert.equal(out.status_counts['429'], 40);
  assert.equal(out.status_counts_source, 'bench_http_status');
  assert.equal(out.timeout_censored, false);
  assert.equal(out.missing_signals.length, 0);
  assert.equal(Object.keys(out.journey_funnel).length, 5);
  assert.equal(out.journey_funnel.browse.entered, 520);
  assert.equal(out.journey_funnel.checkout.completed, 400);
  assert.deepEqual(out.journey_sessions, { started: 520, completed: 380, abandoned: 140 });
  assert.equal(out.journey_funnel_source, 'harness.journey_funnel');

  const rec = reconcileOrderCounts(out, {
    before: { status: 'ok', data: { order_count: 5000 } },
    after: { status: 'ok', data: { order_count: 5128 } },
  });
  assert.equal(rec.k6_orders, 120);
  assert.equal(rec.db_exact_orders, 128);
  assert.equal(rec.delta, -8);
  assert.equal(rec.discrepancy, true);
  assert.equal(rec.status, 'discrepancy');
  assert.match(rec.reason, /disagrees with DB exact/);
});

test('corrected p95 comes from arrivalCorrection then corrected-duration; raw is only an explicit fallback', () => {
  const raw = loadFixture('k6-summary.raw.json');
  const harness = loadFixture('harness-summary.json');
  delete harness.corrected_p95_ms;
  const fromCorrection = normalizeK6Summary(raw, { harness });

  // Remove harness arrival correction and the corrected-duration metric: the
  // corrected column is N/A; raw p95 appears only in the fallback field.
  const rawNoCorrected = JSON.parse(JSON.stringify(raw));
  delete rawNoCorrected.metrics.bench_corrected_duration_ms;
  const rawFallback = normalizeK6Summary(rawNoCorrected, {});
  assert.equal(rawFallback.corrected_p95_ms, -1);
  assert.equal(rawFallback.corrected_p95_method, null);
  assert.equal(rawFallback.corrected_p95_raw_fallback, rawFallback.p95_ms);

  // If raw p95 itself is missing, corrected p95 is N/A (-1), not 0.
  const noP95 = normalizeK6Summary({ metrics: { http_req_duration: { values: { med: 10, avg: 20 } } }, state: { testRunDurationMs: 60000 } }, {});
  assert.equal(noP95.p95_ms, -1);
  assert.equal(noP95.corrected_p95_ms, -1);
  assert.equal(noP95.corrected_p95_method, null);
  assert.ok(noP95.missing_signals.includes('p95_ms'));
  assert.equal(fromCorrection.corrected_p95_ms, 1200);
  assert.equal(fromCorrection.corrected_p95_method, 'max_observed_upper_bound');
});

test('arrival correction object is read when explicit corrected p95 is absent', () => {
  const harness = loadFixture('harness-summary.json');
  delete harness.corrected_p95_ms;
  const raw = loadFixture('k6-summary.raw.json');
  const out = normalizeK6Summary(raw, { harness });
  assert.equal(out.corrected_p95_ms, 1200, 'correctedMax.p95 upper bound is surfaced conservatively');
  assert.equal(out.corrected_p95_method, 'max_observed_upper_bound');
  assert.match(out.corrected_p95_source, /arrivalCorrection\.correctedMax\.p95/);
  assert.equal(out.arrival_correction.dropped, 1949);
  assert.equal(out.arrival_correction.samples, 15000);

  const onlyMetric = JSON.parse(JSON.stringify(raw));
  const outMetric = normalizeK6Summary(onlyMetric, {});
  assert.equal(outMetric.corrected_p95_ms, 420.3);
  assert.equal(outMetric.corrected_p95_method, 'arrival_corrected_metric');
  assert.equal(outMetric.corrected_p95_source, 'bench_corrected_duration_ms');
});

test('p95 never falls back to median or average; missing p95 stays N/A (-1)', () => {
  const out = normalizeK6Summary({
    metrics: {
      http_req_duration: { values: { med: 12, avg: 99, max: 500 } },
      http_reqs: { values: { count: 100, rate: 1 } },
      iterations: { values: { count: 100 } },
    },
    state: { testRunDurationMs: 100000 },
  });
  assert.equal(out.p50_ms, 12);
  assert.equal(out.p95_ms, -1, 'median/avg are not substituted for p95');
  assert.equal(out.p99_ms, -1);
  assert.equal(out.errors.unexpected_error_rate, -1);
  assert.equal(out.has_workload, true);
});

test('offered_rps comes from schedule/options and is never derived from achieved rate', () => {
  const fromOptions = normalizeK6Summary({
    options: {
      scenarios: {
        ramp: {
          executor: 'ramping-arrival-rate', startRate: 2, timeUnit: '1s',
          stages: [{ duration: '60s', target: 10 }, { duration: '60s', target: 30 }],
        },
      },
    },
    metrics: { iterations: { values: { count: 1000, rate: 8 } }, http_reqs: { values: { count: 1000, rate: 8 } } },
    state: { testRunDurationMs: 120000 },
  });
  // average of linear ramps: (2+10)/2 = 6 for 60s, (10+30)/2 = 20 for 60s -> 13
  assert.equal(fromOptions.offered_rps, 13);
  assert.equal(fromOptions.offered_rps_source, 'k6_options.scenarios');

  const explicit = normalizeK6Summary({ offered_rps: 12.5, metrics: { iterations: { values: { count: 100 } } } });
  assert.equal(explicit.offered_rps, 12.5);
  assert.equal(explicit.offered_rps_source, 'explicit');

  const missing = normalizeK6Summary({
    metrics: { iterations: { values: { count: 1000, rate: 8 } }, http_reqs: { values: { count: 1000, rate: 8 } } },
    state: { testRunDurationMs: 120000 },
  });
  assert.equal(missing.offered_rps, -1, 'achieved rate is never presented as offered load');
  assert.equal(missing.offered_rps_source, 'N/A');
  assert.equal(missing.achieved_rps_unit, 'iterations_per_s');
});

test('missing summary, init failure and zero workload are detected honestly', () => {
  const missing = normalizeK6Summary({});
  assert.equal(missing.p95_ms, -1);
  assert.equal(missing.offered_rps, -1);
  assert.equal(missing.has_workload, false);
  assert.equal(missing.zero_workload, true);
  assert.equal(missing.status, 'invalid');
  assert.match(missing.reason, /workload cannot be verified/);

  const initFailure = normalizeK6Summary({ metrics: {}, state: { testRunDurationMs: 0 } });
  assert.equal(initFailure.has_workload, false);
  assert.equal(initFailure.zero_workload, true);
  assert.equal(initFailure.status, 'invalid');
  assert.equal(initFailure.p95_ms, -1);

  const zero = normalizeK6Summary({
    offered_rps: 16,
    metrics: {
      iterations: { values: { count: 0, rate: 0 } },
      http_reqs: { values: { count: 0, rate: 0 } },
      dropped_iterations: { values: { count: 0 } },
    },
    state: { testRunDurationMs: 840000 },
  });
  assert.equal(zero.has_workload, false);
  assert.equal(zero.zero_workload, true);
  assert.equal(zero.status, 'invalid');
  assert.match(zero.reason, /zero workload/);

  const failed = normalizeK6Summary({
    k6_failed: true,
    metrics: { iterations: { values: { count: 100 } }, http_reqs: { values: { count: 100 } } },
  });
  assert.equal(failed.k6_failed, true);
  assert.equal(failed.has_workload, false);
  assert.equal(failed.zero_workload, true);
  assert.equal(failed.status, 'invalid');
  assert.match(failed.reason, /failed/);
});

test('dropped iterations and timeout-censored percentiles are surfaced and flagged', () => {
  const once = normalizeK6Summary({
    metrics: {
      iterations: { values: { count: 1000 } },
      dropped_iterations: { values: { count: 25 } },
      bench_op_duration_ms: { values: { med: 30000, 'p(95)': 30002, 'p(99)': 60000 } },
      bench_unexpected_error_rate: { values: { rate: 0 } },
      bench_http_5xx_rate: { values: { rate: 0 } },
      http_req_failed: { values: { rate: 0 } },
    },
    state: { testRunDurationMs: 60000 },
  });
  assert.equal(once.dropped_iterations, 25);
  assert.ok(once.dropped_iterations_fraction > 0);
  assert.equal(once.timeout_censored, true);
  assert.deepEqual(once.timeout_censored_fields, ['p50_ms', 'p95_ms', 'p99_ms']);
  assert.equal(once.timeout_censored_matches.find((entry) => entry.field === 'p95_ms').timeout_ms, 30000);
  assert.ok(once.missing_signals.includes('rate_limited_429_rate'));

  const normal = normalizeK6Summary({ metrics: { bench_op_duration_ms: { values: { med: 40, 'p(95)': 320, 'p(99)': 900 } } } });
  assert.equal(normal.timeout_censored, false);
  assert.deepEqual(normal.timeout_censored_fields, []);
  assert.equal(detectTimeoutCensoring({ p95_ms: 15000 }).censored, true);
  assert.equal(detectTimeoutCensoring({ p95_ms: 1200 }).censored, false);
  assert.equal(detectTimeoutCensoring({ p95_ms: 60005 }).censored, true);
});

test('error classification keeps unexpected, http_req_failed, 429, expected negatives and retries distinct', () => {
  const out = normalizeK6Summary({
    metrics: {
      iterations: { values: { count: 1000 } },
      http_reqs: { values: { count: 5000, rate: 10 } },
      http_req_failed: { values: { rate: 0.2 } },
      'http_reqs{status:200}': { count: 4000 },
      'http_reqs{status:404}': { count: 500 },
      'http_reqs{status:429}': { count: 300 },
      'http_reqs{status:503}': { count: 200 },
      'bench_op_outcome{outcome:success}': { count: 900 },
      'bench_op_outcome{outcome:expected_negative}': { count: 50 },
      'bench_op_outcome{outcome:rate_limited}': { count: 50 },
      bench_adapter_retry: { values: { count: 7 } },
    },
    state: { testRunDurationMs: 60000 },
  });
  // 429 + 503 are unexpected; 404 is an expected negative; 200 is ok.
  assert.equal(out.errors.http_req_failed_rate, 500 / 5000);
  assert.equal(out.errors.http_req_failed_rate_raw, 0.2);
  assert.equal(out.errors.unexpected_error_rate, -1, 'no fallback to http_req_failed');
  assert.equal(out.errors.unexpected_error_rate_source, 'N/A');
  assert.equal(out.errors.rate_limited_429_count, 300);
  assert.equal(out.errors.rate_limited_429_rate, 300 / 5000);
  assert.equal(out.errors.rate_limited_429_source, 'http_reqs');
  assert.equal(out.errors.http_5xx_rate, 200 / 5000);
  assert.equal(out.errors.expected_negative_rate, 50 / 1000);
  assert.equal(out.errors.retries, 7);
  assert.equal(out.status_counts['404'], 500);
  assert.equal(out.status_counts_source, 'http_reqs');

  const benchStatus = normalizeK6Summary({
    metrics: {
      iterations: { values: { count: 10 } },
      'bench_http_status{status:200}': { count: 80 },
      'bench_http_status{status:429}': { count: 20 },
      bench_unexpected_error_rate: { values: { rate: 0.01 } },
    },
  });
  assert.equal(benchStatus.status_counts_source, 'bench_http_status');
  assert.equal(benchStatus.errors.rate_limited_429_count, 20);
  assert.equal(benchStatus.errors.rate_limited_429_rate, 0.2);
});

test('scalar harness rates fill http_req_failed and 429 signals without tagged status counts', () => {
  const out = normalizeK6Summary({
    metrics: {
      iterations: { values: { count: 1000 } },
      http_reqs: { values: { count: 5000, rate: 10 } },
      bench_http_unexpected_rate: { values: { rate: 0.02 } },
      bench_rate_limited_429_rate: { values: { rate: 0.004, fails: 20 } },
      bench_http_5xx_rate: { values: { rate: 0.001 } },
      bench_op_duration_ms: { values: { 'p(95)': 300, 'p(99)': 500 } },
    },
  });
  assert.equal(out.errors.http_req_failed_rate, 0.02);
  assert.equal(out.errors.http_req_failed_rate_source, 'bench_http_unexpected_rate');
  assert.equal(out.errors.rate_limited_429_rate, 0.004);
  assert.equal(out.errors.rate_limited_429_count, 20);
  assert.equal(out.errors.rate_limited_429_source, 'bench_rate_limited_429_rate');
  assert.equal(out.errors.http_5xx_rate, 0.001);
  assert.equal(out.missing_signals.includes('http_req_failed_rate'), false);
  assert.equal(out.missing_signals.includes('rate_limited_429_rate'), false);
  assert.equal(out.missing_signals.includes('http_5xx_rate'), false);

  // Without a rate metric count, the count is derived from a known total.
  const derived = normalizeK6Summary({
    metrics: {
      http_reqs: { values: { count: 5000 } },
      bench_rate_limited_429_rate: { values: { rate: 0.1 } },
      bench_op_duration_ms: { values: { 'p(95)': 100 } },
    },
  });
  assert.equal(derived.errors.rate_limited_429_count, 500);
});

test('journey funnel is derived from bench_funnel_stage and bench_session counters when no harness funnel exists', () => {
  const out = normalizeK6Summary({
    metrics: {
      iterations: { values: { count: 100 } },
      'bench_funnel_stage{stage:browse,platform:saleor}': { count: 50 },
      'bench_funnel_stage{stage:product,platform:saleor}': { count: 48 },
      'bench_funnel_stage{stage:cart,platform:saleor}': { count: 30 },
      bench_session_started: { values: { count: 50 } },
      bench_session_completed: { values: { count: 28 } },
      bench_session_abandoned: { values: { count: 22 } },
    },
  });
  assert.equal(out.journey_funnel_source, 'k6 metric counters');
  assert.equal(out.journey_funnel.browse.entered, 50);
  assert.equal(out.journey_funnel.browse.completed, 50, 'entered minus abandoned; no abandon events means all reached sessions completed this stage');
  assert.equal(out.journey_funnel.cart.entered, 30);
  assert.deepEqual(out.journey_sessions, { started: 50, completed: 28, abandoned: 22 });
  assert.equal(out.journey_funnel_reason, null);

  const absent = normalizeK6Summary({ metrics: { iterations: { values: { count: 10 } } } });
  assert.equal(absent.journey_funnel, null);
  assert.match(absent.journey_funnel_reason, /no journey funnel/);
  assert.equal(extractJourneyFunnel({ summary: {}, harness: {} }).funnel, null);

  const sessionsOnly = normalizeK6Summary({
    metrics: { iterations: { values: { count: 10 } }, bench_session_started: { values: { count: 4 } }, bench_session_completed: { values: { count: 3 } } },
  });
  assert.equal(sessionsOnly.journey_funnel, null);
  assert.deepEqual(sessionsOnly.journey_sessions, { started: 4, completed: 3, abandoned: null });
});

test('invariant parsing validates named counters and never coerces missing values to zero', () => {
  const parsed = parseInvariantRows([
    'negative_stock|0',
    'oversold_orders|-1',
    'duplicate_captures|abc',
    'coupon_reuse|-2',
    'unknown_counter|5',
    'deadlocks|',
  ].join('\n'));
  assert.equal(parsed.counters.negative_stock, 0);
  assert.equal(parsed.counters.oversold_orders, -1);
  assert.equal(parsed.counters.duplicate_captures, -1, 'malformed count stays N/A');
  assert.equal(parsed.counters.coupon_reuse, -1, 'below -1 is invalid');
  assert.equal(parsed.counters.deadlocks, -1, 'empty value is N/A, not 0');
  assert.ok(parsed.invalid_rows.some((row) => row.includes('duplicate_captures')));
  assert.ok(parsed.invalid_rows.some((row) => row.includes('coupon_reuse')));
  assert.ok(parsed.invalid_rows.some((row) => row.includes('deadlocks')));
  assert.ok(parsed.unknown_rows.some((row) => row.includes('unknown_counter')));
  assert.deepEqual(invariantRequiredMissing(parsed.counters), [
    'oversold_orders', 'duplicate_captures', 'coupon_reuse',
  ], 'deadlocks is optional; required fields stay tracked as N/A');
});

test('invariant parser recognizes adapter counters, N/A sentinels, notes and aliases', () => {
  const parsed = parseInvariantRows([
    'negative_stock|0',
    'oversold_orders|-1',
    'oversold_units|7',
    'duplicate_captures|0',
    'coupon_reuse|-1',
    'coupon_over_burns|3',
    'deadlocks|0',
    'orphan_active_reservations|N/A',
    'webhook_recovery|na',
    'webhook_recovery_reason|no webhook table',
    'ledger_mismatch|1',
  ].join('\n'));
  assert.equal(parsed.counters.oversold_orders, 7, 'oversold_units aliases a missing oversold_orders');
  assert.equal(parsed.counters.coupon_reuse, 3, 'coupon_over_burns aliases a missing coupon_reuse');
  assert.equal(parsed.counters.orphan_active_reservations, -1);
  assert.equal(parsed.counters.webhook_recovery, -1);
  assert.equal(parsed.counters.ledger_mismatch, 1);
  assert.equal(parsed.notes.webhook_recovery_reason, 'no webhook table');
  assert.deepEqual(parsed.unknown_rows, []);
  assert.deepEqual(parsed.invalid_rows, []);
  // The canonical five always exist; extras only because they were emitted.
  assert.deepEqual(Object.keys(canonicalInvariants()), [
    'negative_stock', 'oversold_orders', 'duplicate_captures', 'coupon_reuse', 'deadlocks',
  ]);

  const singular = parseInvariantRows('coupon_reuse|-1\ncoupon_over_burn|4\n');
  assert.equal(singular.counters.coupon_reuse, 4);
  // A known counter with an empty value is still invalid, never zero.
  const empty = parseInvariantRows('orphan_reservations|\n');
  assert.equal(empty.counters.orphan_reservations, -1);
  assert.deepEqual(empty.invalid_rows, ['orphan_reservations|']);
});

test('oracle parsing rejects empty counts instead of coercing them to zero', () => {
  const parsed = parseOracleRows([
    'oracle.paid_without_capture|',
    'oracle.refund_exceeding_capture|0|ok',
    'oracle_class.expected_fault.double_refund.refund_exceeding_capture|',
    'oracle_class.product_bug.no_token.paid_without_capture|1',
    'payment_state.captured|',
    'payment_state.pending|3',
  ].join('\n'));
  assert.equal(parsed.oracles.paid_without_capture, undefined);
  assert.equal(parsed.oracles.refund_exceeding_capture.value, 0);
  assert.equal(parsed.oracle_classification.expected_fault, 0);
  assert.equal(parsed.oracle_classification.product_bug, 1);
  assert.deepEqual(parsed.payment_states, { pending: 3 });
  assert.equal(parsed.invalid.length, 3);
});

test('an empty nginx log yields N/A 5xx, not a clean zero', () => {
  const empty = parseNginxStatuses('');
  assert.equal(empty.requests, 0);
  assert.equal(empty.five_xx, -1);
  assert.equal(empty.five_xx_rate, -1);
  const nonEmpty = parseNginxStatuses('1.2.3.4 - - [01/Jan/2026] "GET / HTTP/1.1" 200 10\n');
  assert.equal(nonEmpty.requests, 1);
  assert.equal(nonEmpty.five_xx, 0, 'a real non-empty log with no 5xx is a measured zero');
  assert.equal(nonEmpty.five_xx_rate, 0);
});

test('classifyWorkload distinguishes evidence, zero workload and unverifiable counts', () => {
  assert.deepEqual(classifyWorkload({ iterations: 10 }), { hasEvidence: true, hasWorkload: true, zeroWorkload: false });
  assert.deepEqual(classifyWorkload({ iterations: 0, http_reqs_count: 0 }), { hasEvidence: true, hasWorkload: false, zeroWorkload: true });
  assert.deepEqual(classifyWorkload({}), { hasEvidence: false, hasWorkload: false, zeroWorkload: true });
  assert.equal(computeOfferedRps({}, {}).value, -1);
});

test('harness-summary/2 headline fields and base+tagged metrics do not double count', () => {
  const harness = {
    schema: 'commerce-bench/harness-summary/2',
    run: {
      runId: 'r1', platform: 'saleor', phase: 'combined_full', profile: 'full_ramp',
      run_profile: 'combined', journey_profile: 'realistic', seed: 20261219,
      schedule: {
        durationSeconds: 840, segments: [{ startSecond: 0, endSecond: 840, rps: 16 }],
        segmentsTruncated: false,
      },
    },
    offered_rps: 16,
    scheduled_arrivals_per_s: 16,
    achieved_rps: 3.2,
    iterations: 1344,
    orders_completed: 120,
    journey_sessions: { started: 520, completed: 380, abandoned: 140 },
    corrected_p95_ms: 420.3,
    corrected_p95_method: 'window_p95_upper_bound',
    duration_seconds: 840,
    metrics: {
      iterations: { values: { count: 1344, rate: 1.6 } },
      http_reqs: { values: { count: 2000, rate: 2.4 } },
      bench_family_outcome: { values: { count: 1000, rate: 3.2 } },
      'bench_family_outcome{outcome:success}': { values: { count: 900 } },
      'bench_family_outcome{outcome:expected_negative}': { values: { count: 100 } },
      bench_op_outcome: { values: { count: 1000 } },
      'bench_op_outcome{outcome:success}': { values: { count: 900 } },
      'bench_op_outcome{outcome:expected_negative}': { values: { count: 100 } },
      'bench_http_status{status:200}': { values: { count: 1900 } },
      'bench_http_status{status:429}': { values: { count: 100 } },
      bench_unexpected_error_rate: { values: { rate: 0.005 } },
      bench_http_5xx_rate: { values: { rate: 0 } },
      http_req_failed: { values: { rate: 0.02 } },
      bench_op_duration_ms: { values: { med: 40, 'p(95)': 300, 'p(99)': 500 } },
    },
    arrivalCorrection: {
      dropped: 0, samples: 1344, total: 1344, fraction: 0,
      correctedWindowP95: { p95: 420.3, p99: 600, method: 'window_p95_upper_bound' },
      correctedMax: { p95: 600, p99: 800, method: 'max_observed_upper_bound' },
      corrected_p95_ms: 420.3,
    },
    journey_funnel: {
      schema: 'commerce-bench/journey-funnel/1',
      steps: [{ name: 'browse', entered: 520, completed: 500, abandoned: 20 }],
      stages: { browse: { entered: 520, completed: 500, abandoned: 20 } },
      sessions: { started: 520, completed: 380, abandoned: 140 },
    },
    orders: { schema: 'commerce-bench/orders/1', total: 120, missing_id: 4, exact: null },
  };
  const out = normalizeK6Summary(harness);
  assert.equal(out.source, 'harness-summary');
  assert.equal(out.offered_rps, 16);
  assert.equal(out.corrected_p95_ms, 420.3);
  assert.equal(out.corrected_p95_method, 'window_p95_upper_bound');
  assert.equal(out.iterations, 1344);
  assert.equal(out.orders_completed, 120);
  assert.equal(out.orders_completed_source, 'harness.orders');
  assert.equal(out.errors.unexpected_error_rate, 0.005);
  assert.equal(out.errors.rate_limited_429_rate, 100 / 2000);
  assert.equal(out.errors.expected_negative_rate, 100 / 1000, 'base + tagged keys are not summed twice');
  assert.equal(out.family_ops_count, 1000);
  assert.equal(out.achieved_rps, 3.2);
  assert.equal(out.journey_funnel.browse.completed, 500);
  assert.deepEqual(out.journey_sessions, { started: 520, completed: 380, abandoned: 140 });
  assert.equal(out.arrival_correction.dropped, 0);
});

test('zero-drop real k6 export: absent dropped_iterations is a measured zero only with workload', () => {
  const raw = loadFixture('k6-summary.zero-drop.json');
  assert.equal(raw.metrics.dropped_iterations, undefined, 'fixture really has no dropped_iterations metric');
  const out = normalizeK6Summary(raw);
  assert.equal(out.dropped_iterations, 0);
  assert.equal(out.dropped_iterations_source, 'absent_zero');
  assert.equal(out.dropped_iterations_fraction, 0);

  // Without workload evidence an absent counter stays unknown, never zero.
  const empty = normalizeK6Summary({ metrics: {} });
  assert.equal(empty.dropped_iterations, -1);
  assert.equal(empty.dropped_iterations_source, 'N/A');
});

test('orders mismatch fixture keeps k6 and DB-exact counts separate and flagged', () => {
  const raw = loadFixture('k6-summary.orders-mismatch.json');
  const out = normalizeK6Summary(raw);
  assert.equal(out.orders_completed, 9);
  assert.equal(out.orders_completed_source, 'bench_orders_completed');
  const rec = reconcileOrderCounts(out, {
    before: { status: 'ok', data: { order_count: 100 } },
    after: { status: 'ok', data: { order_count: 110 } },
  });
  assert.equal(rec.k6_orders, 9);
  assert.equal(rec.db_exact_orders, 10);
  assert.equal(rec.discrepancy, true);
  assert.equal(rec.status, 'discrepancy');
});

test('raw k6 Point export produces per-step steps.json; no raw export is reported', () => {
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'bench-steps-'));
  try {
    fs.copyFileSync(path.join(__dirname, 'fixtures', 'k6-points.jsonl'), path.join(dir, 'k6.json'));
    fs.writeFileSync(path.join(dir, 'harness-summary.json'), JSON.stringify({
      run: { schedule: { durationSeconds: 90, maxRps: 1, segments: [{ startSecond: 0, endSecond: 90, rps: 1 }] } },
    }));
    const result = writeStepsFromRawK6(dir);
    assert.equal(result.written, true);
    assert.equal(result.steps, 3);
    assert.equal(result.samples, 60);
    const steps = JSON.parse(fs.readFileSync(path.join(dir, 'steps.json'), 'utf8'));
    assert.equal(steps.length, 3);
    assert.ok(steps[0].p95_ms > 0);
    assert.equal(steps[0].dropped_iterations, 0);
    assert.equal(steps[0].offered_rps, 1);

    const emptyDir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'bench-steps-'));
    try {
      const missing = writeStepsFromRawK6(emptyDir);
      assert.equal(missing.written, false);
      assert.match(missing.reason, /BENCH_K6_JSON_OUT/);
    } finally {
      fs.rmSync(emptyDir, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('steps from raw k6 mark warm-up/cooldown windows from schedule phaseSeconds', () => {
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'bench-steps-'));
  try {
    fs.copyFileSync(path.join(__dirname, 'fixtures', 'k6-points.jsonl'), path.join(dir, 'k6.json'));
    fs.writeFileSync(path.join(dir, 'harness-summary.json'), JSON.stringify({
      run: {
        schedule: {
          durationSeconds: 72,
          maxRps: 1,
          segments: [{ startSecond: 0, endSecond: 72, rps: 1 }],
          // ramp [0,60) is measured; the last window is cool-down.
          phaseSeconds: { warmup: 0, ramp: 60, soak: 0, cooldown: 12 },
        },
      },
    }));
    const result = writeStepsFromRawK6(dir);
    assert.equal(result.written, true);
    const steps = JSON.parse(fs.readFileSync(path.join(dir, 'steps.json'), 'utf8'));
    assert.deepEqual(steps.map((step) => step.measured), [true, true, false]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('duration_seconds comes from k6/harness evidence, never from plan config', () => {
  const out = normalizeK6Summary({
    metrics: { iterations: { values: { count: 100 } }, http_reqs: { values: { count: 100 } } },
  }, { durationSeconds: 840 });
  assert.equal(out.duration_seconds, -1, 'a plan duration is not evidence of elapsed time');
  const actual = normalizeK6Summary({
    metrics: { iterations: { values: { count: 100 } }, http_reqs: { values: { count: 100 } } },
    state: { testRunDurationMs: 840000 },
  }, { durationSeconds: 300 });
  assert.equal(actual.duration_seconds, 840);
});

test('explicit harness averageRps does not bypass the k6 executor cross-check', () => {
  const raw = loadFixture('k6-summary.raw.json');
  // Production shape: the harness summary always carries run.schedule.averageRps.
  const harness = { run: { schedule: { averageRps: 20, segmentsTruncated: false } } };
  // Real k6 executor options averaging 13 arrivals/s over the same 840 s run.
  raw.options = {
    scenarios: {
      journey: {
        executor: 'ramping-arrival-rate',
        startRate: 13,
        timeUnit: '1s',
        stages: [{ duration: '840s', target: 13 }],
      },
    },
  };
  const out = normalizeK6Summary(raw, { harness });
  assert.equal(out.offered_rps, 13, 'the executor value is authoritative');
  assert.equal(out.offered_rps_source, 'k6_options.scenarios');
  assert.equal(out.offered_rps_candidates.explicit, 20);
  assert.equal(out.offered_rps_candidates.k6_options, 13);
  assert.ok(out.offered_rps_disagreement, 'disagreement is detected even in the explicit branch');
  assert.equal(out.offered_rps_disagreement.explicit, 20);
  assert.equal(out.offered_rps_disagreement.k6_options, 13);
  assert.equal(out.offered_rps_disagreement.delta, -7);

  // No executor options: the explicit value wins, but a disagreement with the
  // planned schedule segments is still exposed rather than hidden.
  const rawNoOptions = loadFixture('k6-summary.raw.json');
  delete rawNoOptions.options;
  const withSchedule = normalizeK6Summary(rawNoOptions, {
    harness: { run: { schedule: { averageRps: 20, segments: [{ startSecond: 0, endSecond: 840, rps: 16 }] } } },
  });
  assert.equal(withSchedule.offered_rps, 20);
  assert.equal(withSchedule.offered_rps_source, 'explicit');
  assert.ok(withSchedule.offered_rps_disagreement);
  assert.equal(withSchedule.offered_rps_disagreement.schedule, 16);
});
