import test from 'node:test';
import assert from 'node:assert/strict';
import { createMemoryRegistry, recordOperation, recordHttpStatus, METRIC_NAMES, summarizeHttpStatuses } from '../src/metrics.js';
import { buildVerdict, validateVerdict, boundedJson, emptyInvariants } from '../src/verdict.js';
import { analyzeSteps, evaluateStep } from '../src/slo.js';

const slo = { p95Ms: 1000, unexpectedErrorRate: 0.01, sustained5xx: 0 };

function step(overrides = {}) {
  return {
    offered_rps: 10,
    achieved_rps: 9,
    p50_ms: 100,
    p95_ms: 900,
    p99_ms: 950,
    requests: 100,
    errors: { ok: 100 },
    status_counts: { 200: 100 },
    dropped_iterations: 0,
    ...overrides,
  };
}

test('memory registry aggregates per operation and family', () => {
  const registry = createMemoryRegistry();
  recordOperation(registry, { platform: 'p', phase: 'x', family: 'cart', operation: 'cartAdd', route: 'r', step: 's', durationMs: 10, outcome: 'ok' });
  recordOperation(registry, { platform: 'p', phase: 'x', family: 'cart', operation: 'cartAdd', route: 'r', step: 's', durationMs: 20, outcome: 'unexpected_error' });
  const snapshot = registry.snapshot();
  const trends = Object.values(snapshot.trends).filter((entry) => entry.name === METRIC_NAMES.OP_DURATION);
  assert.equal(trends.length, 1);
  assert.equal(trends[0].count, 2);
  assert.equal(trends[0].p50, 15);
  const outcomes = Object.values(snapshot.counters).filter((entry) => entry.name === METRIC_NAMES.OP_OUTCOME);
  assert.equal(outcomes.length, 2);
  const unexpected = Object.values(snapshot.rates).find((entry) => entry.name === METRIC_NAMES.UNEXPECTED_ERROR_RATE);
  assert.equal(unexpected.ones, 1);
  assert.equal(unexpected.count, 2);
});

test('builds a schema-valid verdict', () => {
  const verdict = buildVerdict({
    runId: 'run-1',
    platform: 'saleor',
    version: '3.23.55',
    profile: 'oob',
    family: 'checkout',
    steps: [step()],
    invariants: emptyInvariants({ deadlocks: 1 }),
  });
  const validation = validateVerdict(verdict);
  assert.deepEqual(validation.errors, []);
  assert.equal(validation.valid, true);
  assert.equal(verdict.invariants.deadlocks, 1);
});

test('rejects invalid verdicts', () => {
  assert.equal(validateVerdict(null).valid, false);
  assert.equal(validateVerdict({}).valid, false);
  const badPlatform = buildVerdict({ runId: 'r', platform: 'mock', version: '1', profile: 'oob', family: 'f', steps: [], invariants: emptyInvariants() });
  const validation = validateVerdict(badPlatform);
  assert.equal(validation.valid, false);
  assert.ok(validation.errors.some((error) => error.includes('platform')));
  const badStep = {
    run_id: 'r', platform: 'saleor', version: '1', profile: 'oob', family: 'f',
    steps: [{ offered_rps: 1 }], invariants: emptyInvariants(),
  };
  assert.equal(validateVerdict(badStep).valid, false);
});

test('redacts secrets and bounds long values', () => {
  const verdict = buildVerdict({
    runId: `run-${'x'.repeat(500)}`,
    platform: 'saleor',
    version: '1',
    profile: 'oob',
    family: 'f',
    steps: [{ ...step(), errors: { password: 1, ok: 2 }, status_counts: Object.fromEntries(Array.from({ length: 100 }, (_, index) => [String(200 + index), index])) }],
    invariants: emptyInvariants(),
  });
  assert.ok(verdict.run_id.length <= 120);
  assert.equal(verdict.steps[0].errors.password, 1); // keys are bounded, values are counts
  assert.ok(Object.keys(verdict.steps[0].status_counts).length <= 40);
  const json = boundedJson({ a: 'x'.repeat(1000) }, { maxBytes: 100 });
  assert.ok(json.length < 200);
  assert.match(json, /truncated/);
});

test('SLO evaluation per step', () => {
  assert.equal(evaluateStep(step(), slo).meetsSlo, true);
  assert.equal(evaluateStep(step({ p95_ms: 1001 }), slo).meetsSlo, false);
  assert.equal(evaluateStep(step({ errors: { unexpected_error: 2 }, requests: 100 }), slo).meetsSlo, false);
  assert.equal(evaluateStep(step({ status_counts: { 503: 1 } }), slo).meetsSlo, false);
});

test('knee and sustained failure detection', () => {
  const steps = [
    step({ offered_rps: 10 }),
    step({ offered_rps: 20 }),
    step({ offered_rps: 30, p95_ms: 1500 }),
    step({ offered_rps: 40, p95_ms: 1600 }),
    step({ offered_rps: 50 }),
  ];
  const analysis = analyzeSteps(steps, slo, { sustainedSteps: 2 });
  assert.equal(analysis.failure.offered_rps, 30);
  assert.equal(analysis.knee.offered_rps, 20);
  assert.equal(analysis.steps.find((entry) => entry.knee).offered_rps, 20);
});

test('a single violation is not a sustained failure but it ends the passing prefix', () => {
  const analysis = analyzeSteps([step({ p95_ms: 1500 }), step()], slo, { sustainedSteps: 2 });
  assert.equal(analysis.failure, null);
  // No passing prefix: a later pass cannot extend the knee past a violation.
  assert.equal(analysis.knee, null);
});

test('all-passing steps yield the highest knee and no failure', () => {
  const analysis = analyzeSteps([step({ offered_rps: 5 }), step({ offered_rps: 25 })], slo);
  assert.equal(analysis.failure, null);
  assert.equal(analysis.knee.offered_rps, 25);
});

test('missing mandatory signals are unknown, never a zero that passes the SLO', () => {
  // Missing p95 must not default to 0 ms and pass.
  const missingP95 = evaluateStep(step({ p95_ms: undefined }), slo);
  assert.equal(missingP95.meetsSlo, false);
  assert.equal(missingP95.status, 'unknown');
  assert.ok(missingP95.missing.includes('p95_ms'));
  assert.equal(missingP95.observed.p95_ms, null);

  // N/A sentinel (-1) is also unknown.
  assert.equal(evaluateStep(step({ p95_ms: -1 }), slo).status, 'unknown');
  // Missing error outcome evidence is unknown.
  assert.equal(evaluateStep(step({ errors: {}, requests: 100 }), slo).status, 'unknown');
  // Empty status counts cannot prove zero 5xx.
  assert.equal(evaluateStep(step({ status_counts: {} }), slo).status, 'unknown');
  // Missing dropped_iterations is unknown.
  assert.equal(evaluateStep(step({ dropped_iterations: undefined }), slo).status, 'unknown');

  // A run with any unknown step cannot claim a knee.
  const analysis = analyzeSteps([step({ offered_rps: 10 }), step({ offered_rps: 20, p95_ms: null })], slo);
  assert.equal(analysis.incomplete, true);
  assert.equal(analysis.knee, null);
  assert.equal(analysis.steps.every((entry) => entry.knee === false), true);
});

test('dropped iterations violate the open-loop gate', () => {
  const dropped = evaluateStep(step({ dropped_iterations: 5 }), slo);
  assert.equal(dropped.meetsSlo, false);
  assert.equal(dropped.status, 'violation');
  assert.ok(dropped.violations.some((v) => v.metric === 'dropped_iterations'));
});

test('rate_limited is reported separately from other unexpected errors and expected negatives', () => {
  const throttled = evaluateStep(step({
    errors: { ok: 90, rate_limited: 5, expected_negative: 4, unexpected_error: 1 },
  }), slo);
  // rate_limited + unexpected_error = 6/100 >= 1%; expected_negative excluded.
  assert.equal(throttled.observed.unexpected_error_rate, 0.06);
  assert.equal(throttled.observed.rate_limited_rate, 0.05);
  assert.equal(throttled.observed.expected_negative_rate, 0.04);
  assert.equal(throttled.meetsSlo, false);

  const onlyExpected = evaluateStep(step({ errors: { ok: 95, expected_negative: 5 } }), slo);
  assert.equal(onlyExpected.meetsSlo, true);
  assert.equal(onlyExpected.observed.unexpected_error_rate, 0);
});

test('invariants and oracles gate the SLO when present and are unknown when N/A', () => {
  const clean = evaluateStep(step({ invariants: { oversold_orders: 0 } }), slo);
  assert.equal(clean.status, 'pass');
  const violated = evaluateStep(step({ invariants: { oversold_orders: 2 } }), slo);
  assert.equal(violated.status, 'violation');
  assert.ok(violated.violations.some((v) => v.metric === 'invariants.oversold_orders'));
  const unknownInvariant = evaluateStep(step({ invariants: { oversold_orders: -1 } }), slo);
  assert.equal(unknownInvariant.status, 'unknown');
  assert.ok(unknownInvariant.missing.includes('invariants.oversold_orders'));

  const analysis = analyzeSteps([step(), step({ offered_rps: 20 })], slo, {
    oracles: { paid_without_capture: 3 },
  });
  assert.equal(analysis.incomplete, false);
  assert.equal(analysis.steps[0].status, 'violation');
  assert.ok(analysis.steps[0].violations.some((v) => v.metric === 'oracles.paid_without_capture'));

  const unknownOracle = analyzeSteps([step()], slo, { oracles: { paid_without_capture: -1 } });
  assert.equal(unknownOracle.incomplete, true);
  assert.equal(unknownOracle.knee, null);
});

test('platform status summary keeps expected negatives out of the failure rate', () => {
  const summary = summarizeHttpStatuses({ 200: 4000, 404: 500, 429: 300, 503: 200 });
  assert.equal(summary.total, 5000);
  assert.equal(summary.ok, 4000);
  assert.equal(summary.expected_negative, 500);
  assert.equal(summary.rate_limited, 300);
  assert.equal(summary.unexpected, 500);
  assert.equal(summary.unexpected_rate, 500 / 5000);
  assert.equal(summarizeHttpStatuses({}).unexpected_rate, null, 'no statuses is unknown, not zero');
});

test('scalar summary rates are untagged and classify statuses like the SLO', () => {
  const registry = createMemoryRegistry();
  for (const status of [200, 302, 404, 429, 503, 408]) {
    recordHttpStatus(registry, {
      platform: 'p', phase: 'x', family: 'cart', operation: 'cartAdd', route: 'r', status,
    });
  }
  const rates = Object.values(registry.snapshot().rates);
  const unexpected = rates.find((entry) => entry.name === METRIC_NAMES.HTTP_UNEXPECTED_RATE);
  const limited = rates.find((entry) => entry.name === METRIC_NAMES.RATE_LIMITED_429_RATE);
  assert.deepEqual(unexpected.tags, {}, 'the summary rate has no tags');
  assert.equal(unexpected.count, 6);
  // 429, 503 and 408 are unexpected; 404 is an expected negative and 200/302 are ok.
  assert.equal(unexpected.ones, 3);
  assert.equal(unexpected.rate, 0.5);
  assert.deepEqual(limited.tags, {});
  assert.equal(limited.count, 6);
  assert.equal(limited.ones, 1);
  assert.equal(limited.rate, 1 / 6);

  // Setup traffic never enters workload rates.
  recordHttpStatus(registry, {
    platform: 'p', phase: 'x', family: 'setup', operation: 'init', route: 'init', status: 503,
  });
  const after = Object.values(registry.snapshot().rates)
    .find((entry) => entry.name === METRIC_NAMES.HTTP_UNEXPECTED_RATE);
  assert.equal(after.count, 6);
  assert.equal(after.ones, 3);
});
