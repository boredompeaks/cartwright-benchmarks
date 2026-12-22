'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  aggregate, renderMarkdown, fmt, fmtRate, svgBarChart, summaryCell,
  parseCell, parseSweepCells, dbOrderInserts, dbOrdersPerMinute, dbOrderMetrics,
  renderSweepSummary, renderSweepCsv, summaryRow, kneeTable, nonComparativeTable,
  journeyTable, paymentStateTable, oracleTable, chaosTable,
  oracleClassificationTable, oracleClassificationTotals, chaosLatencySegments, latencyStats,
  aggregateRedis, redisTable, reconcileRequests, requestReconciliationTable,
  aggregateFaults, faultsTable, faultStackTable, boundedStack,
  aggregatePgStatements, pgStatementsTable, groupForContainer,
  aggregateContainerCpu, containerCpuTable, oracleCoverageTable,
  classifyEntry, errorRate, httpReqFailedRate, correctedP95Table,
  ordersReconciliationTable, comparabilityWarnings, statisticalWarnings,
  excludedRunsTable, statusSummaryOf, runDimensions, statusText,
} = require('../report');

function completeStatus(overrides = {}) {
  return {
    schema: 'commerce-bench/status/1',
    run_id: overrides.run_id || 'r1',
    state: overrides.state || 'complete',
    reason: overrides.reason ?? null,
    platform: overrides.platform || 'saleor',
    profile: overrides.profile || 'oob',
    phase: overrides.phase || 'combined_survey',
    no_workload: overrides.no_workload === true,
    quality_issues: overrides.quality_issues || [],
    checks: overrides.checks || [{ name: 'workload', status: 'pass', detail: 'ok', reason: null }],
  };
}

function entry(overrides = {}) {
  const platform = overrides.platform || 'saleor';
  const profile = overrides.profile || 'oob';
  const phase = overrides.phase || 'combined_survey';
  const runId = overrides.runId || 'r1';
  const status = overrides.status !== undefined
    ? overrides.status
    : completeStatus({ run_id: runId, platform, profile, phase });
  const step = {
    offered_rps: overrides.offered ?? 16,
    achieved_rps: overrides.rps ?? 10,
    achieved_rps_unit: overrides.unit || 'family_ops_per_s',
    family_ops_per_s: overrides.family_ops ?? 10,
    iterations_per_s: overrides.iterations_per_s ?? 5,
    http_req_rate: overrides.http_req_rate ?? 12,
    upstream_http_per_s: overrides.upstream_http_per_s ?? 14,
    p50_ms: overrides.p50 ?? 40,
    p95_ms: overrides.p95 ?? 100,
    corrected_p95_ms: overrides.corrected_p95 ?? 120,
    corrected_p95_method: overrides.corrected_method || 'max_observed_upper_bound',
    p99_ms: overrides.p99 ?? 150,
    dropped_iterations: overrides.dropped ?? 0,
    timeout_censored: overrides.timeout_censored === true,
    timeout_censored_fields: overrides.timeout_censored ? ['p95_ms'] : [],
    errors: {
      unexpected_error_rate: overrides.errors ?? 0,
      http_req_failed_rate: overrides.http_req_failed ?? 0,
      rate_limited_429_rate: overrides.rate_limited ?? 0,
    },
    orders_completed: overrides.orders ?? 30,
    orders_reconciliation: overrides.orders_reconciliation ?? null,
    db: overrides.db === null ? null : {
      cost_per_order: { transactions: overrides.db ?? 2, reads: 20, writes: 5 },
    },
  };
  return {
    dir: overrides.dir || '/tmp/run',
    verdict: {
      run_id: runId,
      platform,
      profile,
      family: phase,
      version: '1',
      run_profile: overrides.run_profile,
      seed: overrides.seed,
      journey_profile: overrides.journey_profile,
      fault_profile: overrides.fault_profile,
      status,
      steps: [step],
      invariants: {
        negative_stock: overrides.negative_stock ?? 0,
        oversold_orders: 0,
        duplicate_captures: 0,
        coupon_reuse: 0,
        deadlocks: 0,
      },
      capabilities_gaps: [],
      limitations: [],
      quality_issues: [],
    },
  };
}

test('fmt renders missing and negative values as N/A, but keeps zero', () => {
  assert.equal(fmt(null), 'N/A');
  assert.equal(fmt(undefined), 'N/A');
  assert.equal(fmt(-1), 'N/A');
  assert.equal(fmt(0), '0');
  assert.equal(fmt(12.345), '12.35');
});

test('fmtRate formats rates and N/A', () => {
  assert.equal(fmtRate(0.0123), '1.23%');
  assert.equal(fmtRate(-1), 'N/A');
  assert.equal(fmtRate(null), 'N/A');
});

test('repetitions aggregate as median with min and max', () => {
  const groups = aggregate([
    entry({ rps: 10 }),
    entry({ rps: 20 }),
    entry({ rps: 30 }),
  ]);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].repetitions, 3);
  assert.equal(groups[0].achieved_rps.median, 20);
  assert.equal(groups[0].achieved_rps.min, 10);
  assert.equal(groups[0].achieved_rps.max, 30);
  assert.equal(summaryCell(groups[0].achieved_rps), '20 (10–30)');
});

test('N/A (-1) values are excluded from medians instead of dragging them down', () => {
  const groups = aggregate([
    entry({ rps: -1, p95: -1 }),
    entry({ rps: 10, p95: 100 }),
  ]);
  assert.equal(groups[0].achieved_rps.count, 1);
  assert.equal(groups[0].achieved_rps.median, 10);
  assert.equal(groups[0].p95_ms.median, 100);
});

test('invariants take the worst observed value and N/A stays N/A', () => {
  const groups = aggregate([
    entry({ negative_stock: 2 }),
    entry({ negative_stock: 0 }),
    entry({ negative_stock: -1 }),
  ]);
  assert.equal(groups[0].invariants.negative_stock, 2);
  const naOnly = aggregate([entry({ negative_stock: -1 })]);
  assert.equal(naOnly[0].invariants.negative_stock, null);
});

test('markdown report marks N/A gaps explicitly', () => {
  const groups = aggregate([
    entry({ p99: -1, db: null, negative_stock: -1 }),
  ]);
  const md = renderMarkdown(groups, {
    generated_at: '2026-01-01T00:00:00Z', run_count: 1, platforms: ['saleor'], dry_run: false,
  });
  assert.match(md, /N\/A/);
  assert.match(md, /## Throughput/);
  assert.match(md, /## Invariants/);
});

test('SVG chart renders measured bars and N/A labels', () => {
  const svg = svgBarChart('test', [
    { label: 'a', value: 10 },
    { label: 'b', value: null },
  ]);
  assert.match(svg, /<svg/);
  assert.match(svg, /<rect/);
  assert.match(svg, /N\/A/);
});

test('SVG chart with no measured values is an explicit N/A', () => {
  const svg = svgBarChart('empty', [{ label: 'a', value: null }]);
  assert.match(svg, /N\/A/);
  assert.doesNotMatch(svg, /<rect/);
});

test('cell lists parse, normalize and deduplicate', () => {
  assert.deepEqual(parseCell(' 04x08 '), { label: '4x8', workers: 4, threads: 8 });
  assert.deepEqual(
    parseSweepCells('2x8,4x4 4x8,2x8').map((cell) => cell.label),
    ['2x8', '4x4', '4x8'],
  );
  assert.throws(() => parseSweepCells('2x'), /invalid cell/);
  assert.throws(() => parseSweepCells('0x8'), /positive integers/);
});

function dbSnapshot(inserts, orderCount) {
  const data = { tables: [{ relname: 'orders_order', n_tup_ins: inserts }] };
  if (orderCount !== undefined) data.order_count = orderCount;
  return { status: 'ok', engine: 'postgres', data };
}

function withRunDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bench-report-'));
  try {
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ duration_seconds: 60 }));
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('DB orders fall back to the orders_order n_tup_ins delta when order_count is absent', () => {
  withRunDir((dir) => {
    fs.writeFileSync(path.join(dir, 'db-before.json'), JSON.stringify(dbSnapshot(100)));
    fs.writeFileSync(path.join(dir, 'db-after.json'), JSON.stringify(dbSnapshot(160)));
    const run = entry({ dir });
    assert.equal(dbOrderInserts(run), 60);
    assert.deepEqual(dbOrderMetrics(run), { count: 60, source: 'approx', per_minute: 60 });
    assert.equal(dbOrdersPerMinute(run), 60);
  });
});

test('the exact order_count delta is preferred over n_tup_ins', () => {
  withRunDir((dir) => {
    fs.writeFileSync(path.join(dir, 'db-before.json'), JSON.stringify(dbSnapshot(0, 100)));
    fs.writeFileSync(path.join(dir, 'db-after.json'), JSON.stringify(dbSnapshot(999, 160)));
    const run = entry({ dir });
    assert.equal(dbOrderInserts(run), 999);
    assert.deepEqual(dbOrderMetrics(run), { count: 60, source: 'exact', per_minute: 60 });
    assert.equal(dbOrdersPerMinute(run), 60);
  });
});

test('missing or inconsistent exact counts fall back instead of mixing sources', () => {
  withRunDir((dir) => {
    // order_count only in the before snapshot: exact is impossible, use inserts.
    fs.writeFileSync(path.join(dir, 'db-before.json'), JSON.stringify(dbSnapshot(10, 100)));
    fs.writeFileSync(path.join(dir, 'db-after.json'), JSON.stringify(dbSnapshot(70)));
    assert.deepEqual(dbOrderMetrics(entry({ dir })), { count: 60, source: 'approx', per_minute: 60 });

    // Counter went backwards: exact is rejected, no inserts available either.
    fs.writeFileSync(path.join(dir, 'db-before.json'), JSON.stringify({ status: 'ok', engine: 'postgres', data: { order_count: 100 } }));
    fs.writeFileSync(path.join(dir, 'db-after.json'), JSON.stringify({ status: 'ok', engine: 'postgres', data: { order_count: 90 } }));
    assert.deepEqual(dbOrderMetrics(entry({ dir })), { count: null, source: null, per_minute: null });
    assert.equal(dbOrdersPerMinute(entry({ dir })), null);
  });
});

test('aggregate summarizes exact and approximate DB orders separately', () => {
  const exactDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bench-report-'));
  const approxDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bench-report-'));
  try {
    for (const dir of [exactDir, approxDir]) {
      fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ duration_seconds: 60 }));
    }
    fs.writeFileSync(path.join(exactDir, 'db-before.json'), JSON.stringify(dbSnapshot(0, 100)));
    fs.writeFileSync(path.join(exactDir, 'db-after.json'), JSON.stringify(dbSnapshot(999, 160)));
    fs.writeFileSync(path.join(approxDir, 'db-before.json'), JSON.stringify(dbSnapshot(10)));
    fs.writeFileSync(path.join(approxDir, 'db-after.json'), JSON.stringify(dbSnapshot(130)));

    const groups = aggregate([entry({ dir: exactDir }), entry({ dir: approxDir })]);
    assert.equal(groups.length, 1);
    assert.equal(groups[0].db_orders_exact_per_min.count, 1);
    assert.equal(groups[0].db_orders_exact_per_min.median, 60);
    assert.equal(groups[0].db_orders_approx_per_min.count, 1);
    assert.equal(groups[0].db_orders_approx_per_min.median, 120);
  } finally {
    fs.rmSync(exactDir, { recursive: true, force: true });
    fs.rmSync(approxDir, { recursive: true, force: true });
  }
});

test('journey funnel aggregates repetitions and renders N/A when absent', () => {
  const a = entry();
  a.verdict.journey_funnel = { browse: { entered: 10, completed: 8, abandoned: 2 } };
  const b = entry();
  b.verdict.journey_funnel = { browse: { entered: 20, completed: 16, abandoned: 4 } };
  const groups = aggregate([a, b]);
  assert.equal(groups[0].journey_funnel.browse.completed.median, 12);
  assert.equal(groups[0].journey_funnel.browse.entered.max, 20);
  const table = journeyTable(groups);
  assert.deepEqual(table.rows[0].slice(3, 5), ['browse', '15 (10–20)']);
  assert.equal(table.rows[0][7], '80.00%');

  assert.equal(journeyTable(aggregate([entry()])), null, 'no funnel data is N/A, not a zero row');
});

test('payment states render as a census and N/A when no state exists', () => {
  assert.equal(paymentStateTable(aggregate([entry()])), null);
  const run = entry();
  run.verdict.payment_states = { captured: 10, pending: 2 };
  const table = paymentStateTable(aggregate([run]));
  assert.deepEqual(table.headers.slice(4), ['captured', 'pending']);
  assert.match(table.rows[0][4], /^10 /);
});

test('oracle results take the worst value and distinguish pass, violation and N/A', () => {
  const clean = entry();
  clean.verdict.oracles = { values: { paid_without_capture: 0 } };
  const dirty = entry();
  dirty.verdict.oracles = { values: { paid_without_capture: 3, refund_exceeding_capture: -1 } };
  const table = oracleTable(aggregate([clean, dirty]));
  const paid = table.rows.find((row) => row[3] === 'paid_without_capture');
  const refund = table.rows.find((row) => row[3] === 'refund_exceeding_capture');
  assert.deepEqual(paid.slice(4), ['3', 'VIOLATION']);
  assert.deepEqual(refund.slice(4), ['N/A', 'N/A'], 'an absent oracle is N/A, never zero');
});

test('payment fault classification separates expected faults from product bugs', () => {
  const run = entry();
  run.verdict.oracles = {
    values: { refund_exceeding_capture: 2, paid_without_capture: 1 },
    classification: {
      expected_fault: 2,
      product_bug: 1,
      warning: 53,
      by_scenario: {
        double_refund: { expected_fault: 2, product_bug: 0, warning: 0 },
        no_token: { expected_fault: 0, product_bug: 1, warning: 53 },
      },
    },
  };
  const groups = aggregate([run]);
  const table = oracleClassificationTable(groups);
  assert.deepEqual(table.headers, [
    'Phase', 'Platform', 'Profile', 'Scenario',
    'Expected fault', 'Product bug', 'Warning', 'Total',
  ]);
  assert.deepEqual(table.rows.find((row) => row[3] === 'double_refund').slice(4), ['2', '0', '0', '2']);
  assert.deepEqual(table.rows.find((row) => row[3] === 'no_token').slice(4), ['0', '1', '53', '54']);
  assert.deepEqual(oracleClassificationTotals(groups), { expected_fault: 2, product_bug: 1, warning: 53 });
  assert.equal(oracleClassificationTable(aggregate([entry()])), null, 'absent classification is N/A');
});

test('latency stats and chaos segments compare before, during and after a window', () => {
  assert.equal(latencyStats([]).p95_ms, null);
  assert.equal(latencyStats([10, 20]).median_ms, 15);
  const start = Date.parse('2026-01-01T00:10:00Z');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bench-latency-'));
  try {
    const points = [
      { type: 'Point', metric: 'bench_op_duration_ms', data: { time: new Date(start - 10000).toISOString(), value: 10 } },
      { type: 'Point', metric: 'bench_op_duration_ms', data: { time: new Date(start + 10000).toISOString(), value: 100 } },
      { type: 'Point', metric: 'bench_op_duration_ms', data: { time: new Date(start + 70000).toISOString(), value: 20 } },
    ];
    fs.writeFileSync(path.join(dir, 'k6.json'), `${points.map((p) => JSON.stringify(p)).join('\n')}\n`);
    const run = entry({ dir });
    run.verdict.chaos = {
      runs: 1,
      errors: 0,
      windows: [{
        fault: 'db_latency', target: 'db', at_seconds: 600, duration_seconds: 60,
        started_at: new Date(start).toISOString(), status: 'ok',
      }],
    };
    const segments = chaosLatencySegments(run);
    assert.equal(segments[0].metric, 'bench_op_duration_ms');
    assert.equal(segments[0].before.p95_ms, 10);
    assert.equal(segments[0].during.p95_ms, 100);
    assert.equal(segments[0].after.p95_ms, 20);
    const table = chaosTable(aggregate([run]));
    assert.deepEqual(table.rows[0].slice(8), ['10', '100', '20']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('an oracle collection error renders as ERROR, while an unmapped platform stays N/A', () => {
  const failed = entry();
  failed.verdict.oracles = {
    status: 'error',
    reason: 'SQLSTATE 42P01: relation "orders_order" does not exist',
    values: { paid_without_capture: -1 },
  };
  const errorTable = oracleTable(aggregate([failed]));
  assert.deepEqual(errorTable.rows[0].slice(4), ['ERROR', 'ERROR']);

  const unmapped = entry();
  unmapped.verdict.oracles = { status: 'N/A', reason: 'no mapping', values: { paid_without_capture: -1 } };
  const naTable = oracleTable(aggregate([unmapped]));
  assert.deepEqual(naTable.rows[0].slice(4), ['N/A', 'N/A']);
});

test('chaos windows render N/A without a timeline and rows with one', () => {
  assert.equal(chaosTable(aggregate([entry()])), null);
  const run = entry();
  run.verdict.chaos = {
    runs: 1,
    errors: 0,
    windows: [{ fault: 'kill_worker', target: 'worker', at_seconds: 120, duration_seconds: 60, status: 'ok' }],
  };
  const table = chaosTable(aggregate([run]));
  assert.deepEqual(table.rows[0].slice(3, 8), ['kill_worker', 'worker', '120', '60', 'ok']);
  assert.deepEqual(table.rows[0].slice(8), ['N/A', 'N/A', 'N/A'], 'no samples means latency is N/A');
});

test('markdown report has explicit N/A sections for absent optional evidence', () => {
  const md = renderMarkdown(aggregate([entry()]), {
    generated_at: '2026-01-01T00:00:00Z', run_count: 1, platforms: ['saleor'], dry_run: false,
  });
  for (const title of ['Journey funnel', 'Payment states', 'Correctness oracles', 'Payment fault classification', 'Chaos windows']) {
    assert.match(md, new RegExp(`## ${title}`));
  }
  assert.match(md, /N\/A - no oracle results/);
});

test('Redis evidence aggregates into a report row and is N/A when absent', () => {
  withRunDir((dir) => {
    fs.writeFileSync(path.join(dir, 'redis.json'), JSON.stringify({
      status: 'ok',
      summary: {
        used_memory_bytes: 1048576, maxmemory_bytes: 2097152, memory_pct: 50,
        hit_rate: 0.9, keyspace_hits: 90, keyspace_misses: 10, evicted_keys: 2,
        expired_keys: 3, instantaneous_ops_per_sec: 42, connected_clients: 5,
        blocked_clients: 1, rejected_connections: 0, total_commands_processed: 1000,
        slowlog_entries: 2,
      },
    }));
    const groups = aggregate([entry({ dir })]);
    assert.equal(groups[0].redis.status, 'ok');
    assert.equal(groups[0].redis.metrics.hit_rate.median, 0.9);
    const table = redisTable(groups);
    assert.equal(table.rows[0][3], 'ok');
    assert.equal(table.rows[0][4], '1.0 (1.0–1.0)');
    assert.equal(table.rows[0][7], '90.00% (90.00%–90.00%)');
  });
  assert.equal(redisTable(aggregate([entry()])), null, 'no Redis evidence is N/A, not zero');
});

test('request reconciliation computes fan-out and N/A when dispatch ids are absent', () => {
  withRunDir((dir) => {
    fs.writeFileSync(path.join(dir, 'k6-summary.json'), JSON.stringify({ http_reqs_count: 100 }));
    fs.writeFileSync(path.join(dir, 'nginx-summary.json'), JSON.stringify({
      requests: 120, dispatch_lines: 90, unique_dispatch_ids: 80, dispatch_header_present: true,
    }));
    const groups = aggregate([entry({ dir })]);
    assert.equal(groups[0].request_reconciliation[0].fanout, 1.2);
    assert.equal(groups[0].request_reconciliation[0].residual, 20);
    assert.deepEqual(
      requestReconciliationTable(groups).rows[0].slice(4),
      ['100', '120', '90', '80', '1.20', '20'],
    );

    fs.writeFileSync(path.join(dir, 'nginx-summary.json'), JSON.stringify({
      requests: 120, dispatch_lines: 0, unique_dispatch_ids: 0, dispatch_header_present: false,
    }));
    const absent = aggregate([entry({ dir })]);
    assert.deepEqual(
      requestReconciliationTable(absent).rows[0].slice(4),
      ['100', '120', 'N/A', 'N/A', 'N/A', '20'],
    );
  });
  assert.equal(reconcileRequests([entry()]), null);
});

test('faults.jsonl aggregates injected, matched and mismatched faults with bounded stacks', () => {
  withRunDir((dir) => {
    const stack = Array.from({ length: 20 }, (_, i) => `line ${i} ${'x'.repeat(80)}`).join('\n');
    const records = [
      {
        dispatchId: 'd1', orderId: 'o1', scenario: 'double_refund', planHash: 'h',
        expected: {}, observed: {}, match: true, classification: 'expected_fault',
      },
      {
        dispatchId: 'd2', orderId: 'o2', scenario: 'webhook_lost', planHash: 'h',
        expected: {}, observed: { errorName: 'IntegrityError', sqlstate: '23505', providerState: 'captured', stack },
        match: false, classification: 'mismatch_product_bug',
      },
    ];
    fs.writeFileSync(path.join(dir, 'faults.jsonl'), `${records.map((r) => JSON.stringify(r)).join('\n')}\n`);
    const groups = aggregate([entry({ dir })]);
    assert.equal(groups[0].faults.injected, 2);
    assert.equal(groups[0].faults.matches, 1);
    assert.equal(groups[0].faults.expected_fault, 0);
    assert.equal(groups[0].faults.mismatch_product_bug, 1);
    assert.equal(groups[0].faults.stacks.length, 1);
    assert.deepEqual(faultsTable(groups).rows[0].slice(3), ['1', '2', '1', '0', '1', '0']);
    const stacks = faultStackTable(groups);
    assert.equal(stacks.rows[0][8], 'IntegrityError');
    assert.equal(stacks.rows[0][9], '23505');
    assert.match(stacks.rows[0][11], /^line 0/);
    assert.equal(stacks.rows[0][11].split(' | ').length, 8, 'stacks are bounded to 8 lines');
    assert.ok(boundedStack(stack).length <= 803);
  });
  assert.equal(aggregateFaults([entry()]), null);
});

test('top pg_stat_statements rows are ranked, bounded and show N/A reasons', () => {
  withRunDir((dir) => {
    const statements = Array.from({ length: 12 }, (_, i) => ({
      calls: 10 + i,
      mean_exec_time: 1 + i,
      total_exec_time: (12 - i) * 100,
      shared_blks_hit: 100 + i,
      shared_blks_read: i,
      temp_blks_read: 1,
      temp_blks_written: 2,
      wal_bytes: 50 * i,
      query: `SELECT ${'x'.repeat(200)} FROM t${i}`,
    }));
    fs.writeFileSync(path.join(dir, 'pg-capacity.json'), JSON.stringify({
      sections: {
        statements,
        statements_summary: { total_exec_time_ms: statements.reduce((s, r) => s + r.total_exec_time, 0) },
        statements_status: 'ok',
      },
    }));
    const groups = aggregate([entry({ dir })]);
    const rows = groups[0].pg_statements[0].rows;
    assert.equal(rows.length, 10, 'top-10 only');
    assert.equal(rows[0].rank, 1);
    assert.equal(rows[0].total_ms, 1200);
    assert.equal(rows[0].total_s, 1.2);
    assert.ok(rows[0].pct_time > rows[1].pct_time);
    assert.equal(rows[0].temp_blocks, 3);
    const table = pgStatementsTable(groups);
    assert.deepEqual(table.headers.slice(3, 5), ['Rank', 'Calls']);
    assert.equal(table.rows[0][3], '1');
    assert.match(table.rows[0][11], /^SELECT x/);
    assert.ok(table.rows[0][11].length <= 164, 'query is truncated');

    fs.writeFileSync(path.join(dir, 'pg-capacity.json'), JSON.stringify({
      sections: {
        statements: [], statements_summary: null,
        statements_status: 'N/A', statements_reason: 'pg_stat_statements extension is not installed',
      },
    }));
    const na = pgStatementsTable(aggregate([entry({ dir })]));
    assert.equal(na.rows[0][3], 'N/A');
    assert.match(na.rows[0][11], /not installed/);
  });
  assert.equal(aggregatePgStatements([entry()]), null);
});

test('container CPU is grouped into app/db/redis/nginx and missing groups stay N/A', () => {
  assert.equal(groupForContainer('bench-cartwright-backend-1'), 'app');
  assert.equal(groupForContainer('bench-cartwright-worker-1'), 'app');
  assert.equal(groupForContainer('bench-cartwright-beat-1'), 'app');
  assert.equal(groupForContainer('bench-cartwright-db-1'), 'db');
  assert.equal(groupForContainer('bench-cartwright-redis-1'), 'redis');
  assert.equal(groupForContainer('bench-cartwright-nginx-1'), 'nginx');
  assert.equal(groupForContainer('bench-cartwright-migrate-1'), 'other');

  withRunDir((dir) => {
    const sample = (ts, name, cpu) => JSON.stringify({ ts, name, cpu_pct: cpu });
    fs.writeFileSync(path.join(dir, 'containers.jsonl'), [
      sample('t1', 'bench-backend-1', 30), sample('t1', 'bench-worker-1', 10), sample('t1', 'bench-db-1', 40),
      sample('t1', 'bench-redis-1', 10), sample('t1', 'bench-nginx-1', 10),
      sample('t2', 'bench-backend-1', 50), sample('t2', 'bench-worker-1', 10), sample('t2', 'bench-db-1', 20),
      sample('t2', 'bench-redis-1', 10), sample('t2', 'bench-nginx-1', 10),
    ].join('\n'));
    const groups = aggregate([entry({ dir })]);
    const run = groups[0].container_cpu[0];
    assert.equal(run.groups.app.mean_pct, 50);
    assert.equal(run.groups.app.samples, 2);
    assert.equal(run.groups.db.mean_pct, 30);
    assert.equal(run.groups.other, null, 'a missing group is N/A, not zero');
    assert.equal(run.groups.app.share_pct, 50);
    const table = containerCpuTable(groups);
    const other = table.rows.find((row) => row[4] === 'other');
    assert.deepEqual(other.slice(5), ['N/A', 'N/A', 'N/A', 'N/A', 'N/A', 'N/A']);
  });
  assert.equal(aggregateContainerCpu([entry()]), null);
});

test('oracle coverage is a platform x oracle matrix where error wins over N/A', () => {
  withRunDir((dir) => {
    fs.writeFileSync(path.join(dir, 'oracles.json'), JSON.stringify({
      oracles: {
        paid_without_capture: { status: 'pass' },
        terminal_state_regressed: { status: 'N/A' },
      },
    }));
    const groups = aggregate([entry({ dir })]);
    const table = oracleCoverageTable(groups);
    assert.deepEqual(table.headers, ['Platform', 'paid_without_capture', 'terminal_state_regressed']);
    assert.deepEqual(table.rows[0], ['saleor', 'ok', 'N/A']);

    fs.writeFileSync(path.join(dir, 'oracles.json'), JSON.stringify({
      oracles: { paid_without_capture: { status: 'error' } },
    }));
    assert.deepEqual(oracleCoverageTable(aggregate([entry({ dir })])).rows[0], ['saleor', 'error']);
  });
  assert.equal(oracleCoverageTable(aggregate([entry()])), null);
});

test('sweep summary formats per-cell and per-run orders with N/A, not zero', () => {
  const entries = [
    {
      kind: 'meta', sweep_id: 'sweep-1', generated_at: '2026-01-01T00:00:00Z',
      plan: 'plan.json', k6_script: 'ramp.js', profile: 'tuned', cells: ['2x8', '4x8'],
    },
    {
      kind: 'run', cell: '2x8', run_id: 'r1', platform: 'cartwright', profile: 'tuned',
      phase: 'combined_full', orders_completed: 120, duration_seconds: 60,
      orders_per_min: 120, db_orders: 100, db_orders_source: 'exact', db_orders_per_min: 100,
    },
    {
      kind: 'run', cell: '2x8', run_id: 'r2', platform: 'cartwright', profile: 'tuned',
      phase: 'combined_full', orders_completed: 120, duration_seconds: 60,
      orders_per_min: 120, db_orders: 50, db_orders_source: 'approx', db_orders_per_min: 50,
      db_orders_table: 'orders_order',
    },
    { kind: 'cell_error', cell: '4x8', error: 'bench.sh run failed' },
  ];
  const md = renderSweepSummary(entries);
  assert.match(md, /# Gunicorn worker x thread sweep/);
  // Exact and approximate runs in the same cell stay in separate columns.
  assert.match(md, /\| 2x8 \| 2 \| 8 \| 2 \| 120 \(120–120\) \| 100 \(100–100\) \| 50 \(50–50\) \|/);
  assert.match(md, /\| 4x8 \| 4 \| 8 \| 0 \| N\/A \| N\/A \| N\/A \|/);
  assert.match(md, /never combined into one median/);
  assert.match(md, /- 4x8: bench.sh run failed/);

  const csv = renderSweepCsv(entries);
  const lines = csv.trim().split('\n');
  assert.equal(lines[0], 'cell,run_id,platform,profile,phase,orders_completed,duration_seconds,orders_per_min,db_orders,db_orders_source,db_orders_per_min,db_orders_table');
  assert.match(lines[1], /^2x8,r1,cartwright,tuned,combined_full,120,60,120,100,exact,100,$/);
  assert.match(lines[2], /^2x8,r2,cartwright,tuned,combined_full,120,60,120,50,approx,50,orders_order$/);
});

test('non-complete runs are segregated with status/reason and never rendered as evidence', () => {
  const invalid = entry({
    status: completeStatus({ state: 'invalid', reason: 'zero workload: no iterations or requests', checks: [{ name: 'workload', status: 'fail', reason: 'zero workload' }] }),
  });
  const aborted = entry({
    platform: 'medusa',
    status: completeStatus({ state: 'aborted', platform: 'medusa', reason: 'k6 failed' }),
  });
  const diag = entry({
    platform: 'vendure',
    status: completeStatus({ state: 'diagnostic', platform: 'vendure', reason: 'diag run' }),
  });
  const legacy = entry();
  delete legacy.verdict.status;
  legacy.dir = '/tmp/nonexistent-legacy-run-dir';

  const groups = aggregate([invalid, aborted, diag, legacy]);
  assert.equal(groups.length, 0);
  assert.equal(groups.segregated.length, 4);
  assert.deepEqual(groups.statusSummary.by_state, { invalid: 2, aborted: 1, diagnostic: 1 });
  assert.match(statusText(groups), /Included complete evidence runs: 0/);
  assert.match(groups.segregated.find((run) => run.run_id === 'r1').reason, /zero workload/);
  assert.match(excludedRunsTable(groups).headers.join(','), /State/);
  const md = renderMarkdown(groups, {
    generated_at: '2026-01-01T00:00:00Z', run_count: 4, platforms: [], dry_run: false,
  });
  assert.match(md, /Excluded non-evidence runs: 4/);
  assert.match(md, /zero workload/);
  assert.match(md, /legacy run is not evidence/);
  // No metric row for any excluded platform can appear in the evidence tables.
  assert.match(md, /## Throughput/);
  const throughput = md.split('## Throughput')[1].split('## Latency')[0];
  assert.doesNotMatch(throughput, /medusa|vendure/);
});

test('a complete status with failing check or no_workload is downgraded to invalid', () => {
  const failing = entry({
    status: completeStatus({
      state: 'complete',
      checks: [{ name: 'k6_summary', status: 'fail', reason: 'missing k6-summary.json' }],
    }),
  });
  const noWork = entry({
    status: completeStatus({ state: 'complete', no_workload: true }),
  });
  assert.equal(classifyEntry(failing).state, 'invalid');
  assert.match(classifyEntry(failing).reason, /checks fail/);
  assert.equal(classifyEntry(noWork).state, 'invalid');
  assert.match(classifyEntry(noWork).reason, /no_workload/);
  const groups = aggregate([failing, noWork]);
  assert.equal(groups.length, 0);
  assert.equal(groups.segregated.length, 2);
});

test('runs group by family, platform, profile and journey/fault/run-profile dimensions; seed is a rep label', () => {
  const a = entry({ seed: 20261219, journey_profile: 'realistic', run_profile: 'combined', fault_profile: { payment_fault_rate: 0.05 } });
  const same = entry({ seed: 20261219, journey_profile: 'realistic', run_profile: 'combined', fault_profile: { payment_fault_rate: 0.05 } });
  const diffSeed = entry({ seed: 20260101, journey_profile: 'realistic', run_profile: 'combined', fault_profile: { payment_fault_rate: 0.05 } });
  const diffJourney = entry({ seed: 20261219, journey_profile: 'checkout_focus', run_profile: 'combined', fault_profile: { payment_fault_rate: 0.05 } });
  const diffFault = entry({ seed: 20261219, journey_profile: 'realistic', run_profile: 'combined', fault_profile: { payment_fault_rate: 0 } });
  const diffRunProfile = entry({ seed: 20261219, journey_profile: 'realistic', run_profile: 'correctness', fault_profile: { payment_fault_rate: 0.05 } });
  const groups = aggregate([a, same, diffSeed, diffJourney, diffFault, diffRunProfile]);
  assert.equal(groups.length, 4, 'per-rep seeds pool; journey/fault/run_profile still separate');
  const keyed = groups.find((group) => group.journey_profile === 'realistic'
    && group.run_profile === 'combined' && /0\.05/.test(group.fault_signature));
  assert.equal(keyed.repetitions, 3);
  assert.equal(keyed.seed_count, 2, 'two distinct seeds among three runs');
  assert.deepEqual(keyed.seeds, ['20260101', '20261219']);
  assert.notEqual(runDimensions(diffSeed).seed, runDimensions(a).seed);
  const md = renderMarkdown(groups, {
    generated_at: '2026-01-01T00:00:00Z', run_count: 6, platforms: ['saleor'], dry_run: false,
  });
  assert.match(md, /Run profile/);
  assert.match(md, /20260101/);
  assert.match(md, /checkout_focus/);
});

test('admin-family metrics are excluded from the headline but kept as raw rows', () => {
  const groups = aggregate([
    // Comparable families: identical on both platforms.
    entry({ platform: 'saleor', phase: 'combined_full', p95: 100, rps: 10, errors: 0.01 }),
    entry({ platform: 'medusa', phase: 'combined_full', p95: 100, rps: 10, errors: 0.01 }),
    // Admin family: wildly different, but never part of the score.
    entry({ platform: 'saleor', phase: 'admin', p95: 50, rps: 100 }),
    entry({ platform: 'medusa', phase: 'admin', p95: 9000, rps: 1 }),
  ]);
  assert.equal(groups.length, 2, 'only comparable groups are in the scored list');
  assert.equal(groups.nonComparative.length, 2, 'admin groups are kept separately');
  assert.ok(groups.every((group) => group.comparative === true));
  assert.ok(groups.nonComparative.every((group) => group.comparative === false));
  assert.ok(groups.nonComparative.every((group) => /admin/.test(group.comparative_reason)));

  const saleor = groups.headline.rows.find((row) => row.platform === 'saleor');
  const medusa = groups.headline.rows.find((row) => row.platform === 'medusa');
  assert.equal(saleor.rank, medusa.rank, 'equal comparable metrics are a tie');
  assert.equal(saleor.p95_ms, 100);
  assert.equal(medusa.p95_ms, 100);
  assert.deepEqual(groups.headline.ties, [['medusa', 'saleor']]);

  const raw = nonComparativeTable(groups);
  assert.equal(raw.rows.length, 2);
  assert.ok(raw.rows.some((row) => row.includes('9000 (9000–9000)')));
  assert.ok(raw.rows.some((row) => row.includes('50 (50–50)')));

  const md = renderMarkdown(groups, {
    generated_at: '2026-01-01T00:00:00Z', run_count: 4, platforms: ['medusa', 'saleor'], dry_run: false,
  });
  const headlineSection = md.split('## Headline ranking')[1].split('## Non-comparative')[0];
  assert.doesNotMatch(headlineSection, /9000/, 'admin metrics never reach the headline');
  assert.match(headlineSection, /Tie: medusa, saleor/);
  const adminSection = md.split('## Non-comparative')[1].split('## Throughput')[0];
  assert.match(adminSection, /9000 \(9000–9000\)/);
  assert.match(adminSection, /excluded from the comparative score/);
});

test('distinct-seed repetitions pool with median, min-max and sample variance', () => {
  const groups = aggregate([
    entry({ seed: 11, rps: 10 }),
    entry({ seed: 12, rps: 20 }),
    entry({ seed: 13, rps: 30 }),
  ]);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].repetitions, 3);
  assert.equal(groups[0].seed_count, 3);
  assert.equal(groups[0].independent_repetitions, 3);
  assert.equal(groups[0].achieved_rps.median, 20);
  assert.equal(groups[0].achieved_rps.min, 10);
  assert.equal(groups[0].achieved_rps.max, 30);
  assert.equal(groups[0].achieved_rps.variance, 100, 'sample variance of 10,20,30');
  assert.equal(groups[0].warnings.length, 0);
});

test('same-seed replays pool but are warned as correlated, not independent', () => {
  const groups = aggregate([entry({ seed: 7, rps: 10 }), entry({ seed: 7, rps: 30 })]);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].repetitions, 2);
  assert.equal(groups[0].seed_count, 1);
  assert.match(groups[0].warnings.join(' '), /same-seed replays are correlated/);
});

test('small-n groups warn about missing variance and confidence intervals', () => {
  const one = aggregate([entry()]);
  assert.match(one[0].warnings.join(' '), /n=1: single repetition/);
  const two = aggregate([entry({ seed: 1 }), entry({ seed: 2 })]);
  assert.equal(two[0].warnings.length, 0);
  const warnings = statisticalWarnings(one);
  assert.ok(warnings.some((warning) => /no confidence intervals/i.test(warning)));
  const md = renderMarkdown(one, {
    generated_at: '2026-01-01T00:00:00Z', run_count: 1, platforms: ['saleor'], dry_run: false,
  });
  assert.match(md, /## Statistical warnings/);
  assert.match(md, /n=1: single repetition/);
  assert.match(md, /No confidence intervals are computed/);
});

test('errorRate prefers unexpected and never silently falls back to http_req_failed', () => {
  const failedOnly = entry({ http_req_failed: 0.45 });
  failedOnly.verdict.steps[0].errors.unexpected_error_rate = -1;
  assert.equal(errorRate(failedOnly), null);
  assert.equal(httpReqFailedRate(failedOnly), 0.45);
  const groups = aggregate([failedOnly]);
  assert.equal(groups[0].error_rate.count, 0);
  assert.equal(groups[0].error_rate_availability, 0);
  assert.equal(groups[0].http_req_failed_rate.median, 0.45);
  const md = renderMarkdown(groups, {
    generated_at: '2026-01-01T00:00:00Z', run_count: 1, platforms: ['saleor'], dry_run: false,
  });
  const errorsSection = md.split('## Errors')[1].split('## Orders')[0];
  assert.match(errorsSection, /N\/A \(0\/1\)/);
  assert.match(errorsSection, /45\.00%/);
  assert.match(md, /never silently filled from `http_req_failed`/);

  const unexpected = entry({ errors: 0.02, http_req_failed: 0.45 });
  assert.equal(errorRate(unexpected), 0.02);
  const groups2 = aggregate([unexpected]);
  assert.equal(groups2[0].error_rate.median, 0.02);
  assert.equal(groups2[0].http_req_failed_rate.median, 0.45);
});

test('N/A metric for one platform is never ranked and emits comparability warnings', () => {
  const measured = entry({ platform: 'saleor' });
  const missing = entry({ platform: 'medusa', p95: -1, corrected_p95: -1, errors: -1 });
  missing.verdict.steps[0].errors.unexpected_error_rate = -1;
  const groups = aggregate([measured, missing]);
  const warnings = comparabilityWarnings(groups);
  assert.ok(warnings.some((warning) => /Raw p95/.test(warning) && /medusa/.test(warning)));
  assert.ok(warnings.some((warning) => /Unexpected error rate/.test(warning)));
  assert.ok(warnings.every((warning) => /never zero/.test(warning)));
  assert.equal(groups.find((group) => group.platform === 'medusa').p95_ms.count, 0);
  const md = renderMarkdown(groups, {
    generated_at: '2026-01-01T00:00:00Z', run_count: 2, platforms: ['medusa', 'saleor'], dry_run: false,
  });
  assert.match(md, /## Comparability warnings/);
  assert.match(md, /Do not rank platforms on this metric/);
});

test('corrected p95 table renders values when present and N/A with reasons when absent', () => {
  const present = entry({ p95: 320, corrected_p95: 420, corrected_method: 'max_observed_upper_bound', dropped: 100 });
  present.verdict.steps[0].timeout_censored = true;
  const table = correctedP95Table(aggregate([present]));
  assert.match(table.headers.join(','), /Corrected p95/);
  assert.equal(table.rows[0][table.headers.indexOf('Corrected p95 (ms)')], '420 (420–420)');
  const md = renderMarkdown(aggregate([present]), {
    generated_at: '2026-01-01T00:00:00Z', run_count: 1, platforms: ['saleor'], dry_run: false,
  });
  assert.match(md, /## Corrected p95 \/ arrival correction/);
  assert.match(md, /420/);
  assert.match(md, /max_observed_upper_bound/);
  assert.match(md, /1\/1/);

  const absent = entry({ corrected_p95: -1, p95: 200 });
  absent.verdict.corrected_p95_reason = 'no harness arrival correction and no corrected-duration metric';
  assert.equal(correctedP95Table(aggregate([absent])), null);
  const mdAbsent = renderMarkdown(aggregate([absent]), {
    generated_at: '2026-01-01T00:00:00Z', run_count: 1, platforms: ['saleor'], dry_run: false,
  });
  const correctedSection = mdAbsent.split('## Corrected p95 / arrival correction')[1].split('## Errors')[0];
  assert.match(correctedSection, /N\/A - no corrected p95/);
  assert.match(correctedSection, /Reasons: no harness arrival correction/);
});

test('knee, SLO status and retries render from the real verdict shape (JSON and markdown)', () => {
  const run = entry({ seed: 42 });
  run.verdict.knee = {
    available: true, status: 'determined', rps: 32, failure_rps: 48,
    steps: 3, reason: null, missing_signals: [],
  };
  const step = run.verdict.steps[0];
  step.knee = true;
  step.knee_status = 'pass';
  step.knee_reason = null;
  step.slo_status = 'pass';
  step.slo_reasons = [];
  step.errors.retries = 7;

  const groups = aggregate([run]);
  assert.equal(groups[0].knee_status, 'determined');
  assert.equal(groups[0].knee_rps.median, 32);
  assert.equal(groups[0].knee_failure_rps.median, 48);
  assert.equal(groups[0].slo_status, 'pass');
  assert.equal(groups[0].retries.median, 7);
  assert.equal(groups[0].knee_evidence, true);

  const table = kneeTable(groups);
  assert.deepEqual(table.rows[0].slice(-8), [
    '1', '1', 'determined', '32 (32–32)', '48 (48–48)', 'pass', 'N/A', '7 (7–7)',
  ]);
  const md = renderMarkdown(groups, {
    generated_at: '2026-01-01T00:00:00Z', run_count: 1, platforms: ['saleor'], dry_run: false,
  });
  assert.match(md, /## Knee \/ SLO \/ retries/);
  assert.match(md, /determined/);
  assert.match(md, /7 \(7–7\)/);

  // The JSON summary line carries the same fields.
  const json = summaryRow(run);
  assert.equal(json.knee_status, 'determined');
  assert.equal(json.knee_rps, 32);
  assert.equal(json.slo_status, 'pass');
  assert.equal(json.retries, 7);

  // An invalid run is never upgraded by a later N/A or determined label.
  const invalid = entry({ seed: 43 });
  invalid.verdict.knee = {
    available: false, status: 'invalid', rps: null, failure_rps: null,
    steps: 1, reason: 'run status is invalid', missing_signals: ['run'],
  };
  invalid.verdict.steps[0].knee_status = 'N/A';
  invalid.verdict.steps[0].slo_status = 'N/A';
  assert.equal(aggregate([invalid])[0].knee_status, 'invalid');
});

test('optional sections render N/A with the recorded reasons', () => {
  const run = entry();
  run.verdict.journey_funnel_reason = 'journey counters absent in this run';
  run.verdict.payment_states_reason = 'oracles.json missing';
  run.verdict.oracles = { status: 'N/A', reason: 'no oracle mapping', values: {} };
  run.verdict.chaos_reason = 'no chaos timeline configured';
  const md = renderMarkdown(aggregate([run]), {
    generated_at: '2026-01-01T00:00:00Z', run_count: 1, platforms: ['saleor'], dry_run: false,
  });
  assert.match(md, /N\/A - no journey funnel data[\s\S]*journey counters absent in this run/);
  assert.match(md, /N\/A - no payment-state census[\s\S]*oracles\.json missing/);
  assert.match(md, /N\/A - no oracle results[\s\S]*no oracle mapping/);
  assert.match(md, /N\/A - no chaos timeline[\s\S]*no chaos timeline configured/);
});

test('order reconciliation table shows discrepancy rows and stays N/A without reconciliation data', () => {
  const run = entry({
    orders_reconciliation: {
      k6_orders: 120, db_exact_orders: 128, delta: -8, discrepancy: true,
      status: 'discrepancy', reason: 'k6 orders_completed (120) disagrees with DB exact order_count delta (128) by -8',
    },
  });
  const table = ordersReconciliationTable(aggregate([run]));
  assert.match(table.headers.join(','), /Discrepancy/);
  assert.equal(table.rows[0][table.headers.indexOf('Discrepancy')], 'DISCREPANCY');
  assert.match(table.rows[0][table.headers.indexOf('Reason')], /disagrees/);
  assert.equal(ordersReconciliationTable(aggregate([entry()])), null);
});

test('report combines status.json and verdict.status; the stricter state wins and no-verdict dirs are never evidence', () => {
  withRunDir((dir) => {
    const sidecarInvalid = {
      schema: 'commerce-bench/status/1', run_id: 'r1', state: 'invalid',
      reason: 'load delivery failure: dropped arrivals',
      reasons: ['load delivery failure: dropped arrivals'],
      checks: [
        { name: 'workload', status: 'pass', detail: 'ok', reason: null },
        { name: 'load_delivery', status: 'fail', detail: 'dropped=5', reason: 'dropped=5' },
      ],
      no_workload: false,
    };
    fs.writeFileSync(path.join(dir, 'status.json'), JSON.stringify(sidecarInvalid));
    const run = entry({ dir });
    const groups = aggregate([run]);
    assert.equal(groups.length, 0);
    assert.equal(groups.segregated.length, 1);
    assert.equal(groups.segregated[0].state, 'invalid');
    assert.match(groups.segregated[0].reason, /load_delivery|dropped/);
    assert.ok(groups.segregated[0].failed_checks.some((line) => /load_delivery/.test(line)));

    // Sidecar says complete, but verdict.status is invalid: never evidence.
    fs.writeFileSync(path.join(dir, 'status.json'), JSON.stringify(completeStatus({ state: 'complete' })));
    const conflicting = entry({ dir });
    conflicting.verdict.status = completeStatus({ state: 'invalid', reason: 'zero workload' });
    const conflictGroups = aggregate([conflicting]);
    assert.equal(conflictGroups.length, 0);
    assert.match(conflictGroups.segregated[0].reason, /zero workload/);

    // Status-only directory (no verdict.json) is never evidence even if state=complete.
    fs.writeFileSync(path.join(dir, 'status.json'), JSON.stringify(completeStatus({ state: 'complete' })));
    const statusOnly = { dir, verdict: null };
    const onlyGroups = aggregate([statusOnly]);
    assert.equal(onlyGroups.length, 0);
    assert.equal(onlyGroups.segregated.length, 1);
    assert.equal(onlyGroups.segregated[0].state, 'invalid');
    assert.match(onlyGroups.segregated[0].reason, /no verdict\.json/);
  });
});
