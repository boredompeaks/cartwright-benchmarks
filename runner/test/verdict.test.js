'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const {
  validateVerdict, validateVerdictEvidence, validateStatus, validateSchema, loadSchema, loadStatusSchema,
  buildVerdict, buildStatusDoc, dbDelta, evaluateStepGate, reconcileOrderCounts,
  sloFromMatrix, kneeSummaryFromPlateau,
} = require('../verdict');
const collect = require('../collect');
const report = require('../report');

function minimalVerdict(overrides = {}) {
  return {
    run_id: 'run-1',
    platform: 'saleor',
    version: '3.23.55',
    profile: 'oob',
    family: 'combined_survey',
    steps: [{
      offered_rps: 1, achieved_rps: 1, p50_ms: 10, p95_ms: 20, p99_ms: 30, errors: {},
    }],
    invariants: {
      negative_stock: 0, oversold_orders: 0, duplicate_captures: 0, coupon_reuse: 0,
    },
    ...overrides,
  };
}

function completeStatus(overrides = {}) {
  return buildStatusDoc({
    runId: 'run-1',
    platform: 'saleor',
    profile: 'oob',
    runProfile: 'tuned',
    phase: 'combined_survey',
    state: 'complete',
    reason: null,
    reasons: [],
    checks: [{ name: 'workload', status: 'pass', detail: 'ok', reason: null }],
    qualityIssues: [],
    noWorkload: false,
    ...overrides,
  });
}

function write(dir, name, value) {
  fs.writeFileSync(path.join(dir, name), JSON.stringify(value, null, 2));
}

function makeRunDir({
  k6 = {},
  includeK6 = true,
  config = {},
  manifest = {},
  invariants = {
    status: 'ok',
    counters: { negative_stock: 0, oversold_orders: 0, duplicate_captures: 0, coupon_reuse: 0, deadlocks: 0 },
  },
  oracles = { status: 'ok', oracles: { paid_without_capture: { value: 0, status: 'pass' } } },
  nginx = { status: 'ok', five_xx: 0, requests: 1000 },
  resources = { sut_cpu_pct_of_limit: { median: 55 }, sut_memory_pct_of_limit: { median: 60 } },
  before = {
    status: 'ok', engine: 'postgres',
    data: { db: { xact_commit: 10, xact_rollback: 1, tup_returned: 100, tup_fetched: 20, tup_inserted: 5, tup_updated: 2, tup_deleted: 0, blks_read: 7, blks_hit: 1000, deadlocks: 0, temp_bytes: 0 }, order_count: 10 },
  },
  after = {
    status: 'ok', engine: 'postgres',
    data: { db: { xact_commit: 30, xact_rollback: 1, tup_returned: 300, tup_fetched: 40, tup_inserted: 15, tup_updated: 6, tup_deleted: 2, blks_read: 9, blks_hit: 2000, deadlocks: 1, temp_bytes: 0 }, order_count: 20 },
  },
} = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bench-verdict-'));
  write(dir, 'config.json', {
    platform: 'medusa', profile: 'tuned', phase: 'checkout_admin_focus', duration_seconds: 300, ...config,
  });
  write(dir, 'manifest.json', { run_id: 'run-42', platform_version: '2.24.3', ...manifest });
  if (includeK6) {
    write(dir, 'k6-summary.json', {
      source: 'k6-summary-export',
      offered_rps: 16,
      scheduled_arrivals_per_s: 16,
      achieved_rps: 10,
      achieved_rps_unit: 'family_ops_per_s',
      family_ops_per_s: 10,
      iterations_per_s: 4,
      http_req_rate: 8,
      p50_ms: 20, p95_ms: 200, p99_ms: -1,
      corrected_p95_ms: 210, corrected_p95_method: 'arrival_corrected_metric', corrected_p95_source: 'bench_corrected_duration_ms',
      errors: {
        unexpected_error_rate: 0,
        unexpected_error_rate_source: 'bench_unexpected_error_rate',
        http_req_failed_rate: 0,
        http_req_failed_rate_source: 'http_req_failed',
        http_5xx_rate: 0,
        rate_limited_429_rate: 0,
        rate_limited_429_count: 0,
        nginx_5xx: 0,
      },
      status_counts: { 200: 200 },
      vus_max: 8,
      dropped_iterations: 0,
      iterations: 100,
      http_reqs_count: 200,
      orders_completed: 50,
      duration_seconds: 300,
      ...k6,
    });
  }
  write(dir, 'resources-summary.json', resources);
  write(dir, 'invariants.json', invariants);
  write(dir, 'oracles.json', oracles);
  write(dir, 'nginx-summary.json', nginx);
  write(dir, 'db-before.json', before);
  write(dir, 'db-after.json', after);
  return dir;
}

test('minimal verdict matches schemas/verdict.schema.json', () => {
  assert.deepEqual(validateVerdict(minimalVerdict()), []);
});

test('validator reports missing required fields and bad enums', () => {
  const verdict = minimalVerdict({ platform: 'shopify' });
  delete verdict.run_id;
  const errors = validateVerdict(verdict);
  assert.ok(errors.some((e) => /run_id/.test(e)));
  assert.ok(errors.some((e) => /shopify/.test(e)));
});

test('validator checks step field types', () => {
  const verdict = minimalVerdict();
  verdict.steps[0].p95_ms = 'slow';
  const errors = validateVerdict(verdict);
  assert.ok(errors.some((e) => /steps\[0\]\.p95_ms/.test(e)));
});

test('validator rejects non-integer invariant counters', () => {
  const verdict = minimalVerdict();
  verdict.invariants.negative_stock = 1.5;
  const errors = validateVerdict(verdict);
  assert.ok(errors.some((e) => /negative_stock/.test(e)));
});

test('verdict schema accepts the capacity deployment profile and new evidence fields', () => {
  const verdict = minimalVerdict({
    profile: 'capacity',
    run_profile: 'capacity',
    status: completeStatus({ profile: 'capacity', runProfile: 'capacity' }),
    journey_funnel: { browse: { entered: 10, completed: 8, abandoned: 2 } },
    journey_sessions: { started: 10, completed: 8, abandoned: 2 },
    knee: { available: true, status: 'determined', rps: 16, failure_rps: 32, steps: 4, reason: null, missing_signals: [] },
  });
  verdict.steps[0] = {
    ...verdict.steps[0],
    scheduled_arrivals_per_s: 16,
    achieved_rps_unit: 'family_ops_per_s',
    corrected_p95_ms: 300,
    corrected_p95_method: 'max_observed_upper_bound',
    dropped_iterations: 12,
    timeout_censored: false,
    timeout_censored_fields: [],
    knee: false,
    knee_status: 'N/A',
    knee_reason: null,
    slo_status: 'pass',
    slo_reasons: [],
  };
  assert.deepEqual(validateVerdict(verdict), []);
  assert.deepEqual(validateStatus(verdict.status), []);
  assert.deepEqual(validateVerdictEvidence(verdict), []);

  const badProfile = minimalVerdict({ profile: 'invalid-profile' });
  assert.ok(validateVerdict(badProfile).some((e) => /profile/.test(e)));
  const badState = minimalVerdict({ status: completeStatus({ state: 'bogus' }) });
  assert.ok(validateVerdict(badState).some((e) => /bogus|status/.test(e)));
  assert.ok(validateStatus({ ...completeStatus(), state: 'bogus' }).length > 0);
  assert.ok(validateSchema({ state: 'complete' }, loadStatusSchema()).length > 0, 'status schema requires run_id and checks');
});

test('non-complete runs are schema-tolerated but never validate as clean evidence', () => {
  for (const state of ['invalid', 'aborted', 'smoke', 'diagnostic']) {
    const verdict = minimalVerdict({
      status: completeStatus({ state, reason: `run ${state}` }),
    });
    assert.deepEqual(validateSchema(verdict, loadSchema()), [], `${state} remains schema-valid`);
    assert.ok(validateVerdict(verdict).some((e) => /not complete evidence/.test(e)), state);
    assert.ok(validateVerdictEvidence(verdict).some((e) => /not complete evidence/.test(e)), state);
  }
  assert.ok(validateVerdictEvidence(minimalVerdict()).some((e) => /missing run lifecycle status/.test(e)));
});

test('dbDelta computes PostgreSQL counter deltas and leaves missing keys null', () => {
  const before = {
    status: 'ok', engine: 'postgres',
    data: { db: { xact_commit: 10, xact_rollback: 1, tup_returned: 100, tup_fetched: 20, tup_inserted: 5, tup_updated: 2, tup_deleted: 0, blks_read: 7, blks_hit: 1000, deadlocks: 0, temp_bytes: 0 } },
  };
  const after = {
    status: 'ok', engine: 'postgres',
    data: { db: { xact_commit: 30, xact_rollback: 1, tup_returned: 300, tup_fetched: 40, tup_inserted: 15, tup_updated: 6, tup_deleted: 2, blks_read: 9, blks_hit: 2000, deadlocks: 1, temp_bytes: 0 } },
  };
  const delta = dbDelta(before, after);
  assert.equal(delta.transactions, 20);
  assert.equal(delta.reads, 220);
  assert.equal(delta.writes, 16);
  assert.equal(delta.deadlocks, 1);

  const partial = dbDelta(
    { status: 'ok', engine: 'postgres', data: { db: { xact_commit: 10 } } },
    { status: 'ok', engine: 'postgres', data: { db: { xact_commit: 20 } } },
  );
  assert.equal(partial.commits, 10);
  assert.equal(partial.reads, null, 'a missing counter is N/A, never a zero-based delta');
  assert.equal(partial.order_count, null);
});

test('buildVerdict writes a complete, schema-valid verdict and marks single-step knee N/A', () => {
  const dir = makeRunDir();
  try {
    const verdict = buildVerdict({ 'run-dir': dir });
    assert.deepEqual(validateVerdict(verdict), []);
    assert.equal(verdict.platform, 'medusa');
    assert.equal(verdict.status.schema, 'commerce-bench/status/1');
    assert.equal(verdict.status.state, 'complete');
    assert.equal(verdict.steps[0].p99_ms, -1);
    assert.equal(verdict.steps[0].p95_ms, 200);
    assert.equal(verdict.steps[0].corrected_p95_ms, 210);
    assert.equal(verdict.steps[0].offered_rps, 16);
    assert.equal(verdict.steps[0].achieved_rps_unit, 'family_ops_per_s');
    assert.equal(verdict.steps[0].knee, false);
    assert.equal(verdict.steps[0].knee_status, 'N/A');
    assert.equal(verdict.knee.status, 'N/A');
    assert.match(verdict.knee.reason, /single aggregate step/);
    assert.equal(verdict.steps[0].slo_status, 'pass');
    // DB-exact order delta (10) is primary over k6 (50), so cost per order
    // uses 10: 20 transactions / 10 orders.
    assert.equal(verdict.steps[0].orders_completed, 10);
    assert.equal(verdict.steps[0].orders_completed_source, 'db_exact');
    assert.equal(verdict.steps[0].orders_k6, 50);
    assert.equal(verdict.steps[0].db.cost_per_order.transactions, 2);
    assert.equal(verdict.steps[0].orders_reconciliation.status, 'discrepancy');
    assert.ok(verdict.limitations.some((l) => /p99/.test(l)));
    assert.deepEqual(validateStatus(verdict.status), []);
    assert.deepEqual(validateVerdictEvidence(verdict), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('missing k6-summary.json is invalid and never emits clean invariants/oracles/5xx', () => {
  const dir = makeRunDir({ includeK6: false });
  try {
    const verdict = buildVerdict({ 'run-dir': dir });
    assert.equal(verdict.status.state, 'invalid');
    assert.equal(verdict.status.no_workload, true);
    assert.ok(verdict.status.checks.some((c) => c.name === 'k6_summary' && c.status === 'fail'));
    for (const key of ['negative_stock', 'oversold_orders', 'duplicate_captures', 'coupon_reuse', 'deadlocks']) {
      assert.equal(verdict.invariants[key], -1, `${key} is N/A, not zero`);
    }
    assert.equal(verdict.oracles.status, 'N/A');
    assert.equal(verdict.oracles.values && Object.keys(verdict.oracles.values).length, 0);
    assert.equal(verdict.steps[0].errors.nginx_5xx, -1);
    assert.equal(verdict.steps[0].orders_completed, -1);
    assert.equal(verdict.steps[0].db.status, 'N/A');
    assert.equal(verdict.steps[0].cpu_pct, -1);
    assert.equal(verdict.steps[0].knee, false);
    assert.equal(verdict.knee.status, 'invalid');
    assert.deepEqual(validateSchema(verdict, loadSchema()), []);
    assert.ok(validateVerdict(verdict).some((e) => /not complete evidence/.test(e)));
    assert.ok(validateVerdictEvidence(verdict).some((e) => /not complete evidence/.test(e)));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('source=missing and zero-workload summaries are invalid; no clean zeros', () => {
  for (const k6 of [
    { source: 'missing', status: 'N/A', offered_rps: -1, p95_ms: -1, iterations: -1, http_reqs_count: -1 },
    { source: 'k6-summary-export', offered_rps: 16, p95_ms: 200, iterations: 0, http_reqs_count: 0, dropped_iterations: 0 },
    { source: 'k6-summary-export', offered_rps: 16, p95_ms: 200, iterations: -1, http_reqs_count: -1 },
  ]) {
    const dir = makeRunDir({ k6 });
    try {
      const verdict = buildVerdict({ 'run-dir': dir });
      assert.equal(verdict.status.state, 'invalid');
      assert.equal(verdict.status.no_workload, true);
      assert.ok(verdict.status.checks.some((c) => c.name === 'workload' && c.status === 'fail'));
      assert.equal(verdict.steps[0].errors.nginx_5xx, -1);
      assert.equal(verdict.invariants.negative_stock, -1);
      assert.equal(verdict.oracles.status, 'N/A');
      assert.equal(verdict.steps[0].knee, false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('k6_failed is aborted, smoke and diagnostic runs are labelled but not clean', () => {
  const abortedDir = makeRunDir({ k6: { k6_failed: true } });
  const smokeDir = makeRunDir({ config: { run_profile: 'smoke' } });
  const diagDir = makeRunDir({ config: { run_profile: 'diagnostic' } });
  try {
    const aborted = buildVerdict({ 'run-dir': abortedDir });
    assert.equal(aborted.status.state, 'aborted');
    assert.equal(aborted.status.no_workload, true);
    assert.ok(validateVerdictEvidence(aborted).length > 0);

    const smoke = buildVerdict({ 'run-dir': smokeDir });
    assert.equal(smoke.status.state, 'smoke');
    assert.ok(validateVerdictEvidence(smoke).some((e) => /smoke/.test(e)));
    assert.equal(smoke.steps[0].knee, false);

    const diag = buildVerdict({ 'run-dir': diagDir });
    assert.equal(diag.status.state, 'diagnostic');
    assert.ok(validateVerdictEvidence(diag).length > 0);
  } finally {
    for (const dir of [abortedDir, smokeDir, diagDir]) fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('missing p95/unexpected/nginx signals are N/A (-1), never 0, and block a knee', () => {
  const dir = makeRunDir({
    k6: {
      p95_ms: -1,
      corrected_p95_ms: -1,
      errors: { http_req_failed_rate: 0, http_5xx_rate: 0, rate_limited_429_rate: 0 },
    },
    nginx: { status: 'N/A', reason: 'no nginx container' },
  });
  try {
    const verdict = buildVerdict({ 'run-dir': dir });
    const step = verdict.steps[0];
    assert.equal(step.p95_ms, -1);
    assert.equal(step.errors.unexpected_error_rate, -1);
    assert.equal(step.errors.nginx_5xx, -1);
    assert.equal(step.slo_status, 'N/A');
    assert.equal(step.knee, false);
    assert.equal(verdict.status.state, 'complete');
    assert.ok(verdict.quality_issues.some((issue) => /p95_ms/.test(issue)));
    assert.ok(verdict.quality_issues.some((issue) => /nginx_5xx/.test(issue)));
    assert.ok(verdict.limitations.some((line) => /knee is N\/A/.test(line)));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('timeout-censored percentiles and order discrepancies surface in verdict limitations', () => {
  const dir = makeRunDir({
    k6: {
      p50_ms: 30000, p95_ms: 30002, p99_ms: 60000,
      timeout_censored: true,
      timeout_censored_fields: ['p50_ms', 'p95_ms', 'p99_ms'],
      dropped_iterations: 50,
    },
  });
  try {
    const verdict = buildVerdict({ 'run-dir': dir });
    assert.equal(verdict.steps[0].timeout_censored, true);
    assert.deepEqual(verdict.steps[0].timeout_censored_fields, ['p50_ms', 'p95_ms', 'p99_ms']);
    assert.ok(verdict.limitations.some((line) => /timeout-censored percentiles/.test(line)));
    assert.ok(verdict.limitations.some((line) => /order count discrepancy/.test(line)));
    assert.equal(verdict.steps[0].orders_reconciliation.discrepancy, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('knee gates consider dropped iterations, 429, http_req_failed, invariants and oracles', () => {
  const thresholds = { p95_ms: 1000, unexpected_error_rate: 0.01, sustained_5xx: 0 };
  const clean = {
    p95_ms: 300,
    errors: { unexpected_error_rate: 0, http_req_failed_rate: 0, nginx_5xx: 0, http_5xx_rate: 0, rate_limited_429_rate: 0, rate_limited_429_count: 0 },
    dropped_iterations: 0,
  };
  const invariants = { negative_stock: 0, oversold_orders: 0, duplicate_captures: 0, coupon_reuse: 0, deadlocks: 0 };
  const oracles = { status: 'ok', values: { paid_without_capture: 0 } };
  const context = { thresholds, invariants, oracles };
  assert.equal(evaluateStepGate(clean, context).status, 'pass');

  const gates = [
    [{ ...clean, dropped_iterations: 1 }, 'dropped_iterations'],
    [{ ...clean, errors: { ...clean.errors, rate_limited_429_rate: 0.02 } }, '429'],
    [{ ...clean, errors: { ...clean.errors, rate_limited_429_count: 1 } }, '429'],
    [{ ...clean, errors: { ...clean.errors, http_req_failed_rate: 0.05 } }, 'http_req_failed_rate'],
    [{ ...clean, errors: { ...clean.errors, unexpected_error_rate: 0.02 } }, 'unexpected_error_rate'],
    [{ ...clean, errors: { ...clean.errors, nginx_5xx: 1 } }, 'nginx_5xx'],
  ];
  for (const [step, pattern] of gates) {
    const result = evaluateStepGate(step, context);
    assert.equal(result.status, 'fail');
    assert.ok(result.reasons.some((reason) => new RegExp(pattern).test(reason)), pattern);
  }
  const invariantFail = evaluateStepGate(clean, { ...context, invariants: { ...invariants, coupon_reuse: 1 } });
  assert.equal(invariantFail.status, 'fail');
  assert.ok(invariantFail.reasons.some((reason) => /invariants\.coupon_reuse/.test(reason)));
  const oracleFail = evaluateStepGate(clean, { ...context, oracles: { status: 'ok', values: { paid_without_capture: 1 } } });
  assert.equal(oracleFail.status, 'fail');
  assert.ok(oracleFail.reasons.some((reason) => /oracles\.paid_without_capture/.test(reason)));

  const missingSignal = evaluateStepGate({ ...clean, p95_ms: -1 }, context);
  assert.equal(missingSignal.status, 'N/A');
  assert.ok(missingSignal.missing.includes('p95_ms'));
  const missingOracle = evaluateStepGate(clean, { ...context, oracles: { status: 'N/A', values: {} } });
  assert.equal(missingOracle.status, 'N/A');
  assert.ok(missingOracle.missing.includes('oracles'));
});

test('plateau knee is the highest sustained window and is blocked by drops/missing signals', () => {
  // 30s windows: a 300s plateau is 10 consecutive measured steps with every
  // mandatory signal for harness/src/slo.js analyzePlateaus.
  const baseStep = (offered, overrides = {}) => ({
    offered_rps: offered,
    achieved_rps: offered,
    p50_ms: 50, p95_ms: 300, corrected_p95_ms: 320, p99_ms: 500,
    window_seconds: 30,
    iterations: 100,
    durations_ms: [100, 100, 100, 400],
    measured: true,
    errors: {
      unexpected_error_rate: 0, http_req_failed_rate: 0, nginx_5xx: 0,
      http_5xx_rate: 0, rate_limited_429_rate: 0, rate_limited_429_count: 0,
    },
    dropped_iterations: 0,
    status_counts: { 200: 100 },
    ...overrides,
  });
  const many = (count, build) => Array.from({ length: count }, (_, index) => build(index));
  const dir = makeRunDir();
  try {
    // A warm-up step that fails is excluded: only measured steps count.
    write(dir, 'steps.json', [
      baseStep(1, { measured: false, p95_ms: 5000, durations_ms: [5000] }),
      ...many(12, () => baseStep(20)),
    ]);
    const allPass = buildVerdict({ 'run-dir': dir });
    assert.equal(allPass.knee.status, 'determined');
    assert.equal(allPass.knee.available, true);
    assert.equal(allPass.knee.rps, 20);
    assert.equal(allPass.knee.plateau_seconds, 300);
    assert.equal(allPass.knee.p95_ms, 400);
    assert.equal(allPass.knee.five_xx_timeout_rate, 0);
    assert.equal(allPass.knee.dropped_fraction, 0);
    assert.equal(allPass.knee.failure_rps, null);
    assert.deepEqual(allPass.knee.missing_signals, []);
    assert.equal(allPass.knee.steps, 13);

    // Ten passing steps then failures: the sustained window caps the knee.
    write(dir, 'steps.json', [
      ...many(10, () => baseStep(10)),
      ...many(2, () => baseStep(50, { p95_ms: 900, durations_ms: [600, 600, 600, 600] })),
    ]);
    const failed = buildVerdict({ 'run-dir': dir });
    assert.equal(failed.knee.status, 'determined');
    assert.equal(failed.knee.rps, 10);
    assert.equal(failed.knee.failure_rps, 50);
    assert.equal(failed.steps[10].slo_status, 'fail');

    // A dropped-arrival window anywhere in the first 300s blocks every
    // qualifying plateau, so no knee is claimed.
    write(dir, 'steps.json', many(12, (index) => baseStep(10, index === 5
      ? { dropped_iterations: 100 }
      : {})));
    const dropped = buildVerdict({ 'run-dir': dir });
    assert.equal(dropped.knee.status, 'N/A');
    assert.equal(dropped.knee.rps, null);
    assert.match(dropped.knee.reason, /no sustained 300s plateau/);

    // A measured step without latency samples makes the analysis incomplete.
    write(dir, 'steps.json', many(12, (index) => baseStep(10, index === 7
      ? { p95_ms: -1, durations_ms: [] }
      : {})));
    const unknown = buildVerdict({ 'run-dir': dir });
    assert.equal(unknown.knee.rps, null);
    assert.equal(unknown.knee.status, 'N/A');
    assert.ok(unknown.knee.missing_signals.includes('durations_ms'));
    assert.match(unknown.knee.reason, /missing signal/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('plateau knee enforces the p99 gate and locked matrix defaults', () => {
  const step = (overrides = {}) => ({
    offered_rps: 10, achieved_rps: 10,
    p50_ms: 50, p95_ms: 300, p99_ms: 500,
    window_seconds: 30, iterations: 100,
    // 2% of samples at 1600ms: p95 stays 100, p99 crosses 1500.
    durations_ms: [...Array(98).fill(100), 1600, 1600],
    measured: true,
    errors: {},
    dropped_iterations: 0,
    status_counts: { 200: 100 },
    ...overrides,
  });
  const dir = makeRunDir();
  try {
    write(dir, 'steps.json', Array.from({ length: 12 }, () => step()));
    const verdict = buildVerdict({ 'run-dir': dir });
    assert.equal(verdict.knee.status, 'N/A');
    assert.equal(verdict.knee.rps, null);
    assert.ok(verdict.knee.p99_ms === null);
    assert.match(verdict.knee.reason, /no sustained 300s plateau/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  // Matrix defaults are locked at 500/1500/0.005/0.01 without new keys.
  assert.deepEqual(sloFromMatrix({}), {
    p95Ms: 500, p99Ms: 1500, five_xx_timeout_rate: 0.005, maxDroppedIterationsFraction: 0.01,
  });
  assert.equal(sloFromMatrix({ p95_ms: 250, p99_ms: 900 }).p95Ms, 250);
});

test('knee summary maps analyzePlateaus output without inventing a knee', () => {
  const determined = kneeSummaryFromPlateau({
    complete: true,
    knee: {
      offered_rps: 32, p95_ms: 120, p99_ms: 400,
      five_xx_timeout_rate: 0.001, dropped_fraction: 0.002,
    },
    missing_signals: [],
  }, 12, 48);
  assert.equal(determined.available, true);
  assert.equal(determined.status, 'determined');
  assert.equal(determined.rps, 32);
  assert.equal(determined.failure_rps, 48);
  assert.equal(determined.plateau_seconds, 300);
  assert.equal(determined.p95_ms, 120);
  assert.equal(determined.p99_ms, 400);
  assert.equal(determined.five_xx_timeout_rate, 0.001);
  assert.equal(determined.dropped_fraction, 0.002);
  assert.equal(determined.reason, null);
  assert.deepEqual(determined.missing_signals, []);

  const incomplete = kneeSummaryFromPlateau({
    complete: false, knee: null, missing_signals: ['durations_ms', 'iterations'],
  }, 12, null);
  assert.equal(incomplete.available, false);
  assert.equal(incomplete.status, 'N/A');
  assert.equal(incomplete.rps, null);
  assert.match(incomplete.reason, /missing signal/);

  const empty = kneeSummaryFromPlateau({ complete: false, knee: null, missing_signals: ['steps'] }, 0, null);
  assert.equal(empty.status, 'invalid');
  assert.match(empty.reason, /no measured steps/);
});

test('reconcileOrderCounts flags discrepancy and stays N/A when one side is absent', () => {
  const equal = reconcileOrderCounts(
    { orders_completed: 10 },
    { status: 'ok', data: { order_count: 100 } },
    { status: 'ok', data: { order_count: 110 } },
  );
  assert.equal(equal.status, 'ok');
  assert.equal(equal.discrepancy, false);
  assert.equal(equal.delta, 0);

  const mismatch = reconcileOrderCounts(
    { orders_completed: 9 },
    { status: 'ok', data: { order_count: 100 } },
    { status: 'ok', data: { order_count: 110 } },
  );
  assert.equal(mismatch.status, 'discrepancy');
  assert.equal(mismatch.discrepancy, true);
  assert.equal(mismatch.delta, -1);

  const unknown = reconcileOrderCounts({ orders_completed: 10 }, null, null);
  assert.equal(unknown.status, 'N/A');
  assert.equal(unknown.discrepancy, null);
  assert.equal(unknown.db_exact_orders, null);
});

test('end-to-end chain: real-shaped k6 summary -> collect -> verdict -> report', () => {
  const raw = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'k6-summary.raw.json'), 'utf8'));
  const harness = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'harness-summary.json'), 'utf8'));
  const dir = makeRunDir({
    includeK6: false,
    config: {
      platform: 'saleor', profile: 'tuned', phase: 'combined_full',
      duration_seconds: 840, seed: 20261219, run_profile: 'combined', journey_profile: 'realistic',
    },
    manifest: { run_id: 'fixture-run', platform_version: '3.23.55', platform: 'saleor', profile: 'tuned', phase: 'combined_full', seed: 20261219 },
    oracles: {
      status: 'ok',
      oracles: { paid_without_capture: { value: 0, status: 'pass' }, refund_exceeding_capture: { value: 0, status: 'pass' } },
      payment_states: { captured: 10, pending: 1 },
      oracle_classification: {
        expected_fault: 0, product_bug: 0, warning: 2,
        by_scenario: { no_token: { expected_fault: 0, product_bug: 0, warning: 2 } },
      },
    },
    before: { status: 'ok', engine: 'postgres', data: { db: { xact_commit: 0, xact_rollback: 0, tup_returned: 0, tup_fetched: 0, tup_inserted: 0, tup_updated: 0, tup_deleted: 0, blks_read: 0, blks_hit: 0, deadlocks: 0, temp_bytes: 0 }, order_count: 5000 } },
    after: { status: 'ok', engine: 'postgres', data: { db: { xact_commit: 200, xact_rollback: 0, tup_returned: 1000, tup_fetched: 1000, tup_inserted: 100, tup_updated: 50, tup_deleted: 0, blks_read: 10, blks_hit: 900, deadlocks: 0, temp_bytes: 0 }, order_count: 5128 } },
  });
  try {
    const normalized = collect.normalizeK6Summary(raw, { harness });
    assert.ok(Math.abs(normalized.offered_rps - 12180 / 840) < 1e-9);
    assert.equal(normalized.offered_rps_source, 'k6_options.scenarios');
    assert.ok(normalized.offered_rps_disagreement);
    assert.equal(normalized.dropped_iterations, 1949);
    assert.equal(normalized.p95_ms, 320.4);
    assert.equal(normalized.corrected_p95_ms, 420.3);
    assert.equal(normalized.corrected_p95_method, 'harness_explicit');
    assert.equal(normalized.achieved_rps_unit, 'family_ops_per_s');
    assert.equal(normalized.errors.unexpected_error_rate, 0.004);
    assert.ok(Math.abs(normalized.errors.http_req_failed_rate - 40 / 82400) < 1e-9);
    assert.equal(normalized.errors.http_req_failed_rate_raw, 0.012);
    assert.ok(normalized.errors.rate_limited_429_rate > 0);
    assert.equal(normalized.errors.rate_limited_429_count, 40);
    assert.equal(normalized.errors.retries, 15);
    assert.equal(Object.keys(normalized.journey_funnel).length, 5);
    assert.deepEqual(normalized.journey_sessions, { started: 520, completed: 380, abandoned: 140 });
    assert.equal(normalized.status, 'ok');
    assert.equal(normalized.has_workload, true);

    const reconciliation = collect.reconcileOrderCounts(normalized, {
      before: JSON.parse(fs.readFileSync(path.join(dir, 'db-before.json'), 'utf8')),
      after: JSON.parse(fs.readFileSync(path.join(dir, 'db-after.json'), 'utf8')),
    });
    normalized.orders_reconciliation = reconciliation;
    normalized.orders_db_exact = reconciliation.db_exact_orders;
    write(dir, 'k6-summary.json', normalized);
    write(dir, 'harness-summary.json', harness);

    const verdict = buildVerdict({ 'run-dir': dir });
    assert.deepEqual(validateVerdict(verdict), []);
    assert.deepEqual(validateVerdictEvidence(verdict), []);
    assert.equal(verdict.status.state, 'complete');
    assert.equal(verdict.steps[0].offered_rps, normalized.offered_rps);
    assert.equal(verdict.steps[0].p95_ms, 320.4);
    assert.equal(verdict.steps[0].corrected_p95_ms, 420.3);
    assert.equal(verdict.steps[0].corrected_p95_method, 'harness_explicit');
    assert.equal(verdict.steps[0].dropped_iterations, 1949);
    assert.equal(verdict.steps[0].errors.unexpected_error_rate, 0.004);
    assert.ok(Math.abs(verdict.steps[0].errors.http_req_failed_rate - 40 / 82400) < 1e-9);
    assert.equal(verdict.steps[0].orders_reconciliation.discrepancy, true);
    assert.equal(verdict.oracles.status, 'ok');
    assert.equal(verdict.journey_funnel.browse.entered, 520);
    assert.deepEqual(verdict.journey_sessions, { started: 520, completed: 380, abandoned: 140 });
    assert.equal(verdict.payment_states.captured, 10);
    assert.equal(verdict.step_timeout_check === undefined, true);
    assert.equal(verdict.knee.status, 'N/A', 'single aggregate step cannot yield a knee');

    write(dir, 'verdict.json', verdict);
    write(dir, 'status.json', verdict.status);
    const groups = report.aggregate([{ dir, verdict }]);
    assert.equal(groups.length, 1);
    assert.equal(groups.segregated.length, 0);
    const group = groups[0];
    assert.equal(group.seed, '20261219');
    assert.equal(group.journey_profile, 'realistic');
    assert.equal(group.run_profile, 'combined');
    assert.ok(Math.abs(group.offered_rps.median - normalized.offered_rps) < 1e-9);
    assert.equal(group.corrected_p95_ms.median, 420.3);
    assert.equal(group.error_rate.median, 0.004);
    assert.ok(Math.abs(group.http_req_failed_rate.median - 40 / 82400) < 1e-9);
    assert.equal(group.journey_funnel.browse.entered.median, 520);
    assert.equal(group.oracle_results.paid_without_capture, 0);
    assert.equal(group.payment_states.captured.median, 10);

    const md = report.renderMarkdown(groups, {
      generated_at: '2026-01-01T00:00:00Z', run_count: 1, platforms: ['saleor'], dry_run: false,
    });
    for (const section of ['Run status', 'Throughput', 'Latency', 'Errors', 'Corrected p95', 'Journey funnel', 'Payment states', 'Correctness oracles', 'Chaos windows']) {
      assert.match(md, new RegExp(`## ${section}`), section);
    }
    assert.match(md, /18\.71/);
    assert.match(md, /420\.3/);
    assert.match(md, /browse/);
    assert.match(md, /DISCREPANCY/);
    assert.match(md, /n=1: single repetition/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('end-to-end negative chain: invalid run cannot validate or render as evidence', () => {
  const dir = makeRunDir({
    k6: {
      source: 'missing',
      status: 'N/A',
      reason: 'k6 summary not found',
      offered_rps: -1, p95_ms: -1, p99_ms: -1, p50_ms: -1,
      iterations: -1, http_reqs_count: -1, orders_completed: -1,
    },
  });
  try {
    const verdict = buildVerdict({ 'run-dir': dir });
    assert.equal(verdict.status.state, 'invalid');
    assert.deepEqual(validateSchema(verdict, loadSchema()), [], 'schema-valid but not clean');
    assert.ok(validateVerdict(verdict).length > 0, 'not clean evidence');
    assert.ok(validateVerdictEvidence(verdict).length > 0);
    assert.equal(verdict.invariants.negative_stock, -1);
    assert.equal(verdict.oracles.status, 'N/A');
    assert.equal(verdict.steps[0].errors.nginx_5xx, -1);
    assert.equal(verdict.steps[0].knee, false);
    write(dir, 'verdict.json', verdict);
    write(dir, 'status.json', verdict.status);

    const groups = report.aggregate([{ dir, verdict }]);
    assert.equal(groups.length, 0, 'invalid run is not in evidence groups');
    assert.equal(groups.segregated.length, 1);
    assert.equal(groups.segregated[0].state, 'invalid');
    assert.match(groups.segregated[0].reason, /k6-summary|workload|missing/i);
    const md = report.renderMarkdown(groups, {
      generated_at: '2026-01-01T00:00:00Z', run_count: 1, platforms: ['medusa'], dry_run: false,
    });
    assert.match(md, /Excluded non-evidence runs: 1/);
    assert.match(md, /invalid/);
    assert.match(md, /k6-summary|workload|missing/i);
    assert.match(md, /No cross-platform N\/A metric gaps/);

    const cli = spawnSync(process.execPath, [path.join(__dirname, '..', 'verdict.js'), 'validate', path.join(dir, 'verdict.json')], { encoding: 'utf8' });
    assert.notEqual(cli.status, 0, 'CLI validate rejects a non-complete verdict');
    assert.match(cli.stderr, /INVALID/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('bench.sh placeholder status.json does not poison a valid verdict, but a real failed status does', () => {
  const dir = makeRunDir();
  try {
    write(dir, 'status.json', {
      schema: 'commerce-bench/status/1',
      run_id: 'run-42',
      state: 'invalid',
      reason: 'run initialized: bench.sh has not completed yet (placeholder); an interrupted or crashed run is never marked complete',
      reasons: ['run initialized: bench.sh has not completed yet (placeholder)'],
      checks: [],
      run: {
        platform: 'medusa', deployment_profile: 'tuned', phase: 'checkout_admin_focus',
        run_profile: 'combined', seed: 20261219, run_kind: 'complete',
      },
      artifacts: { manifest: 'manifest.json' },
    });
    const verdict = buildVerdict({ 'run-dir': dir });
    assert.equal(verdict.status.state, 'complete');
    assert.equal(verdict.run_profile, 'combined');
    assert.equal(verdict.seed, 20261219);
    assert.ok(!verdict.status.reasons.some((reason) => /placeholder/i.test(reason)));
    assert.deepEqual(validateStatus(verdict.status), []);
    assert.deepEqual(validateVerdictEvidence(verdict), []);

    // A real non-placeholder failure status is respected and keeps the run invalid.
    write(dir, 'status.json', {
      schema: 'commerce-bench/status/1',
      run_id: 'run-42',
      state: 'invalid',
      reason: 'seed mismatch: harness=1 plan=2',
      reasons: ['seed mismatch: harness=1 plan=2'],
      checks: [
        { name: 'provenance', status: 'pass', detail: 'ok', reason: null },
        { name: 'seed', status: 'fail', detail: 'plan=2 actual=1', reason: 'harness seed does not match plan seed' },
      ],
    });
    const failed = buildVerdict({ 'run-dir': dir });
    assert.equal(failed.status.state, 'invalid');
    assert.ok(failed.status.checks.some((check) => check.name === 'seed' && check.status === 'fail'));
    assert.ok(failed.status.reasons.some((reason) => /seed mismatch/.test(reason)));
    assert.equal(failed.steps[0].knee, false);
    assert.equal(failed.knee.status, 'invalid');
    assert.ok(validateVerdictEvidence(failed).some((e) => /not complete evidence/.test(e)));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('an existing smoke/diagnostic/no_workload status is respected and never yields clean workload output', () => {
  const smokeDir = makeRunDir();
  const noWorkDir = makeRunDir();
  try {
    write(smokeDir, 'status.json', {
      schema: 'commerce-bench/status/1', run_id: 'run-42', state: 'smoke',
      reason: 'smoke run', reasons: [], checks: [{ name: 'smoke', status: 'pass', reason: null }],
    });
    const smoke = buildVerdict({ 'run-dir': smokeDir });
    assert.equal(smoke.status.state, 'smoke');
    assert.equal(smoke.steps[0].knee, false);
    assert.ok(validateVerdictEvidence(smoke).some((e) => /smoke/.test(e)));

    write(noWorkDir, 'status.json', {
      schema: 'commerce-bench/status/1', run_id: 'run-42', state: 'complete',
      reason: null, reasons: [], checks: [{ name: 'workload', status: 'fail', reason: 'no workload executed' }],
    });
    const noWork = buildVerdict({ 'run-dir': noWorkDir });
    assert.equal(noWork.status.state, 'invalid');
    assert.equal(noWork.status.no_workload, true);
    assert.equal(noWork.invariants.negative_stock, -1);
    assert.equal(noWork.oracles.status, 'N/A');
    assert.equal(noWork.steps[0].errors.nginx_5xx, -1);
    assert.ok(validateVerdictEvidence(noWork).length > 0);
  } finally {
    fs.rmSync(smokeDir, { recursive: true, force: true });
    fs.rmSync(noWorkDir, { recursive: true, force: true });
  }
});

test('CLI build preserves status extras and removes stale verdict.json on invalid runs', () => {
  const dir = makeRunDir();
  const invalidDir = makeRunDir({ k6: { source: 'missing', status: 'N/A', iterations: -1, http_reqs_count: -1 } });
  try {
    write(dir, 'status.json', {
      schema: 'commerce-bench/status/1', run_id: 'run-42', state: 'invalid',
      reason: 'run initialized: bench.sh has not completed yet (placeholder); an interrupted or crashed run is never marked complete',
      reasons: ['placeholder'], checks: [], artifacts: { manifest: 'manifest.json' },
    });
    const valid = spawnSync(process.execPath, [path.join(__dirname, '..', 'verdict.js'), 'build', '--run-dir', dir], { encoding: 'utf8' });
    assert.equal(valid.status, 0, valid.stderr);
    assert.match(valid.stderr, /verdict valid/);
    const sidecar = JSON.parse(fs.readFileSync(path.join(dir, 'status.json'), 'utf8'));
    assert.equal(sidecar.state, 'complete');
    assert.deepEqual(sidecar.artifacts, { manifest: 'manifest.json' });
    const verdict = JSON.parse(fs.readFileSync(path.join(dir, 'verdict.json'), 'utf8'));
    assert.equal(verdict.status.state, 'complete');
    assert.equal(verdict.steps[0].offered_rps, 16);
    assert.equal(verdict.steps[0].knee, false);
    const validated = spawnSync(process.execPath, [path.join(__dirname, '..', 'verdict.js'), 'validate', path.join(dir, 'verdict.json')], { encoding: 'utf8' });
    assert.equal(validated.status, 0, validated.stderr);

    fs.writeFileSync(path.join(invalidDir, 'verdict.json'), JSON.stringify({ stale: true }));
    const invalid = spawnSync(process.execPath, [path.join(__dirname, '..', 'verdict.js'), 'build', '--run-dir', invalidDir], { encoding: 'utf8' });
    assert.notEqual(invalid.status, 0);
    assert.match(invalid.stderr, /INVALID|not complete evidence/);
    assert.equal(fs.existsSync(path.join(invalidDir, 'verdict.json')), false, 'stale verdict.json removed');
    assert.equal(fs.existsSync(path.join(invalidDir, 'verdict.invalid.json')), true);
    const invalidStatus = JSON.parse(fs.readFileSync(path.join(invalidDir, 'status.json'), 'utf8'));
    assert.equal(invalidStatus.state, 'invalid');
    assert.equal(invalidStatus.no_workload, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(invalidDir, { recursive: true, force: true });
  }
});

test('oracle value -1 is a missing mandatory signal, never a passing oracle', () => {
  const thresholds = { p95_ms: 1000, unexpected_error_rate: 0.01, sustained_5xx: 0 };
  const step = {
    p95_ms: 300,
    errors: {
      unexpected_error_rate: 0, http_req_failed_rate: 0, nginx_5xx: 0,
      http_5xx_rate: 0, rate_limited_429_rate: 0, rate_limited_429_count: 0,
    },
    dropped_iterations: 0,
  };
  const invariants = { negative_stock: 0, oversold_orders: 0, duplicate_captures: 0, coupon_reuse: 0 };
  const result = evaluateStepGate(step, {
    thresholds, invariants, oracles: { status: 'ok', values: { paid_without_capture: -1 } },
  });
  assert.equal(result.status, 'N/A');
  assert.ok(result.missing.includes('oracles.paid_without_capture'));
});

test('knee is undetermined when a later step has an N/A mandatory signal', () => {
  const stepAt = (offered, overrides = {}) => ({
    offered_rps: offered,
    p95_ms: 300,
    errors: {
      unexpected_error_rate: 0, http_req_failed_rate: 0, nginx_5xx: 0,
      http_5xx_rate: 0, rate_limited_429_rate: 0, rate_limited_429_count: 0,
    },
    dropped_iterations: 0,
    ...overrides,
  });
  const dir = makeRunDir();
  try {
    write(dir, 'steps.json', [stepAt(10), stepAt(20), stepAt(30, { p95_ms: -1 })]);
    const verdict = buildVerdict({ 'run-dir': dir });
    assert.equal(verdict.knee.status, 'N/A');
    assert.equal(verdict.knee.rps, null, 'a later N/A blocks the knee even though the prefix passed');
    assert.equal(verdict.steps.some((entry) => entry.knee), false);
    assert.match(verdict.knee.reason, /missing signal/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('duration_seconds is N/A when the actual k6 duration is unknown, never plan config', () => {
  const dir = makeRunDir({ config: { duration_seconds: 300 }, k6: { duration_seconds: -1 } });
  try {
    const verdict = buildVerdict({ 'run-dir': dir });
    assert.equal(verdict.steps[0].duration_seconds, -1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('unparseable status.json is a hard invalid status and the sidecar stays consistent', () => {
  const dir = makeRunDir();
  try {
    fs.writeFileSync(path.join(dir, 'status.json'), '{ this is not json');
    const verdict = buildVerdict({ 'run-dir': dir });
    assert.equal(verdict.status.state, 'invalid');
    assert.ok(verdict.status.checks.some((check) => check.name === 'status' && check.status === 'fail'));
    assert.ok(verdict.status.errors.some((entry) => entry.code === 'status_parse'));
    assert.ok(validateVerdictEvidence(verdict).length > 0);

    const built = spawnSync(process.execPath, [path.join(__dirname, '..', 'verdict.js'), 'build', '--run-dir', dir], { encoding: 'utf8' });
    assert.notEqual(built.status, 0);
    const sidecar = JSON.parse(fs.readFileSync(path.join(dir, 'status.json'), 'utf8'));
    assert.equal(sidecar.state, 'invalid');
    assert.ok(sidecar.checks.some((check) => check.name === 'status' && check.status === 'fail'));
    assert.equal(fs.existsSync(path.join(dir, 'verdict.json')), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('raw k6 Point pipeline writes plateau-ready steps and a short run cannot claim a knee', () => {
  const raw = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'k6-summary.raw.json'), 'utf8'));
  const harness = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'harness-summary.json'), 'utf8'));
  const normalized = collect.normalizeK6Summary(raw, { harness });
  const dir = makeRunDir({ includeK6: false });
  try {
    write(dir, 'k6-summary.json', normalized);
    write(dir, 'harness-summary.json', harness);
    fs.copyFileSync(path.join(__dirname, 'fixtures', 'k6-points.jsonl'), path.join(dir, 'k6.json'));
    const pipeline = collect.writeStepsFromRawK6(dir);
    assert.equal(pipeline.written, true);
    assert.equal(pipeline.steps, 3);
    const rawSteps = JSON.parse(fs.readFileSync(path.join(dir, 'steps.json'), 'utf8'));
    // collectSteps output passes through unchanged: the plateau fields survive.
    for (const step of rawSteps) {
      assert.ok(Array.isArray(step.durations_ms));
      assert.equal(typeof step.measured, 'boolean');
      assert.equal(step.window_seconds, 30);
      assert.equal(typeof step.iterations, 'number');
    }
    const verdict = buildVerdict({ 'run-dir': dir });
    assert.equal(verdict.steps.length, 3);
    // 3 x 30s is far below the locked 300s plateau: no knee, never a false one.
    assert.equal(verdict.knee.status, 'N/A');
    assert.equal(verdict.knee.rps, null);
    assert.equal(verdict.knee.plateau_seconds, 300);
    assert.match(verdict.knee.reason, /no sustained 300s plateau/);
    assert.equal(verdict.steps[verdict.steps.length - 1].knee, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
