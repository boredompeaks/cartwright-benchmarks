import test from 'node:test';
import assert from 'node:assert/strict';
import { analyzePlateaus, analyzeSteps } from '../src/slo.js';

// The locked methodology thresholds, in the raw matrix.yaml spelling.
const slo = {
  p95_ms: 500,
  p99_ms: 1500,
  five_xx_timeout_rate: 0.005,
  max_dropped_iterations_fraction: 0.01,
};

function step(index, overrides = {}) {
  return {
    index,
    window_seconds: 30,
    window_start: new Date(Date.parse('2026-01-01T00:00:00Z') + index * 30000).toISOString(),
    offered_rps: 10,
    achieved_rps: 9.5,
    durations_ms: Array.from({ length: 100 }, (_, value) => value + 1),
    requests: 100,
    errors: { ok: 100 },
    status_counts: { 200: 100 },
    iterations: 100,
    dropped_iterations: 0,
    ...overrides,
  };
}

function makeSteps(count, overrides = {}) {
  return Array.from({ length: count }, (_, index) => step(
    index,
    typeof overrides === 'function' ? overrides(index) : overrides,
  ));
}

test('a complete 10-step plateau passes and yields the knee contract', () => {
  const analysis = analyzePlateaus(makeSteps(10), slo);
  assert.equal(analysis.complete, true);
  assert.equal(analysis.incomplete, false);
  assert.deepEqual(analysis.missing_signals, []);
  assert.equal(analysis.plateaus.length, 1);
  const plateau = analysis.plateaus[0];
  assert.equal(plateau.passes, true);
  assert.equal(plateau.known, true);
  assert.equal(plateau.p95_ms, 95.05);
  assert.equal(plateau.p99_ms, 99.01);
  assert.equal(plateau.five_xx_timeout_rate, 0);
  assert.equal(plateau.dropped_fraction, 0);
  assert.equal(plateau.offered_rps, 10);
  assert.equal(plateau.achieved_rps, 9.5);
  assert.equal(plateau.window_seconds, 300);
  assert.equal(plateau.window_start_index, 0);
  assert.equal(plateau.window_end_index, 9);
  assert.equal(plateau.window_start, '2026-01-01T00:00:00.000Z');
  assert.equal(plateau.window_end, '2026-01-01T00:05:00.000Z');
  assert.deepEqual(Object.keys(analysis.knee).sort(), [
    'achieved_rps', 'dropped_fraction', 'five_xx_timeout_rate', 'index', 'offered_rps',
    'p95_ms', 'p99_ms', 'window_end', 'window_end_index', 'window_seconds',
    'window_start', 'window_start_index',
  ]);
  assert.equal(analysis.knee.index, 0);
});

test('the knee is the qualifying rolling window with the highest offered rate', () => {
  const steps = makeSteps(12, (index) => ({ offered_rps: 10 + index }));
  const analysis = analyzePlateaus(steps, slo);
  assert.equal(analysis.plateaus.length, 3);
  assert.equal(analysis.knee.index, 2, 'later window wins when the rate is highest');
  assert.equal(analysis.knee.offered_rps, 16.5);
  assert.equal(analysis.knee.window_start_index, 2);
  assert.equal(analysis.knee.window_end_index, 11);
});

test('p95 and p99 gates use the exact merged samples, not averaged percentiles', () => {
  const highTail = [...Array(80).fill(100), ...Array(20).fill(10000)];
  const steps = makeSteps(16, (index) => (index === 15 ? { durations_ms: highTail } : {}));
  const analysis = analyzePlateaus(steps, slo);
  // The p99 fails (10000 > 1500) while p95 stays 100 for the bad window.
  const bad = analysis.plateaus.find((plateau) => plateau.window_end_index === 15);
  assert.ok(bad.p95_ms <= 500, 'p95 alone would pass');
  assert.equal(bad.p99_ms, 10000);
  assert.equal(bad.passes, false);
  assert.equal(analysis.knee.index, 5);
  assert.equal(analysis.knee.window_end_index, 14);

  // Inclusive upper bound: exactly at the threshold passes, above fails.
  assert.equal(analyzePlateaus(makeSteps(10), { ...slo, p95_ms: 95.05 }).knee.p95_ms, 95.05);
  assert.equal(analyzePlateaus(makeSteps(10), { ...slo, p95_ms: 95.04 }).knee, null);
  assert.equal(analyzePlateaus(makeSteps(10), { ...slo, p99_ms: 99.01 }).knee.p99_ms, 99.01);
  assert.equal(analyzePlateaus(makeSteps(10), { ...slo, p99_ms: 99 }).knee, null);
});

test('5xx-or-timeout rate is strictly below the threshold and merges status plus timeouts', () => {
  const atLimit = analyzePlateaus(makeSteps(10, {
    status_counts: { 200: 995, 503: 5 }, errors: { ok: 995, unexpected_error: 5 },
  }), slo);
  assert.equal(atLimit.plateaus[0].five_xx_timeout_rate, 0.005);
  assert.equal(atLimit.plateaus[0].passes, false);
  assert.equal(atLimit.knee, null);

  const below = analyzePlateaus(makeSteps(10, {
    status_counts: { 200: 996, 503: 4 }, errors: { ok: 996, unexpected_error: 4 },
  }), slo);
  assert.equal(below.plateaus[0].five_xx_timeout_rate, 0.004);
  assert.ok(below.knee);

  // 504 statuses and timeout outcomes are the same request: only timeouts the
  // statuses do not cover are added (5 timeouts - 2 504s = 3 extra).
  const timeouts = analyzePlateaus(makeSteps(10, {
    status_counts: { 200: 90, 504: 2 }, errors: { ok: 90, timeout: 5 },
  }), slo);
  assert.equal(timeouts.plateaus[0].five_xx_timeout_rate, 0.052632);

  // Outcome-only evidence cannot prove the 5xx part: the rate is unknown.
  const outcomeOnly = analyzePlateaus(makeSteps(10, {
    status_counts: {}, errors: { ok: 99, timeout: 1 },
  }), slo);
  assert.equal(outcomeOnly.incomplete, true);
  assert.ok(outcomeOnly.missing_signals.includes('five_xx_timeout_rate'));
  assert.equal(outcomeOnly.knee, null);

  // An explicit rate plus a request count is accepted when statuses are absent.
  const explicit = analyzePlateaus(makeSteps(10, {
    status_counts: {}, errors: {}, five_xx_timeout_rate: 0.002, requests: 100,
  }), slo);
  assert.equal(explicit.plateaus[0].five_xx_timeout_rate, 0.002);
  assert.ok(explicit.knee);
});

test('dropped-iteration fraction is strictly below the threshold', () => {
  const atLimit = analyzePlateaus(makeSteps(10, { dropped_iterations: 1, iterations: 99 }), slo);
  assert.equal(atLimit.plateaus[0].dropped_fraction, 0.01);
  assert.equal(atLimit.plateaus[0].passes, false);
  assert.equal(atLimit.knee, null);

  const below = analyzePlateaus(makeSteps(10, { dropped_iterations: 1, iterations: 100 }), slo);
  assert.equal(below.plateaus[0].dropped_fraction, 0.009901);
  assert.ok(below.knee);
});

test('warm-up and cool-down steps are excluded by measured', () => {
  // The warm-up step has no latency samples: if it were measured the whole
  // analysis would be incomplete.
  const steps = [
    step(0, { measured: false, durations_ms: undefined }),
    ...Array.from({ length: 10 }, (_, index) => step(index + 1)),
    step(11, { measured: false }),
  ];
  const analysis = analyzePlateaus(steps, slo);
  assert.equal(analysis.complete, true);
  assert.deepEqual(analysis.missing_signals, []);
  assert.equal(analysis.knee.window_start_index, 1);
  assert.equal(analysis.knee.window_end_index, 10);

  // Without the flags the missing warm-up latency makes it incomplete
  // (backward-compatible: an absent field means measured).
  const withoutFlags = steps.map(({ measured, ...rest }) => rest);
  const legacy = analyzePlateaus(withoutFlags, slo);
  assert.equal(legacy.incomplete, true);
  assert.ok(legacy.missing_signals.includes('durations_ms'));
  assert.equal(legacy.knee, null);
});

test('missing mandatory signals never produce a knee', () => {
  const variants = [
    [{ durations_ms: undefined }, 'durations_ms'],
    [{ status_counts: {}, errors: {} }, 'five_xx_timeout_rate'],
    [{ dropped_iterations: undefined }, 'dropped_iterations'],
    [{ iterations: undefined }, 'iterations'],
    [{ offered_rps: undefined }, 'offered_rps'],
    [{ window_seconds: undefined }, 'window_seconds'],
  ];
  for (const [overrides, signal] of variants) {
    const steps = makeSteps(10, (index) => (index === 4 ? overrides : {}));
    const analysis = analyzePlateaus(steps, slo);
    assert.equal(analysis.complete, false, signal);
    assert.equal(analysis.incomplete, true, signal);
    assert.ok(analysis.missing_signals.includes(signal), signal);
    assert.equal(analysis.knee, null, signal);
  }
  // An empty arrival window has no dropped fraction: 0/0 is unknown, not a pass.
  const noArrivals = analyzePlateaus(makeSteps(10, { iterations: 0, dropped_iterations: 0 }), slo);
  assert.equal(noArrivals.incomplete, true);
  assert.ok(noArrivals.missing_signals.includes('dropped_fraction'));
  assert.equal(noArrivals.knee, null);

  // An empty run has no evidence at all.
  const empty = analyzePlateaus([], slo);
  assert.equal(empty.incomplete, true);
  assert.deepEqual(empty.missing_signals, ['steps']);
  assert.equal(empty.knee, null);
});

test('a gap between steps breaks the plateau window', () => {
  const steps = [...makeSteps(5), ...Array.from({ length: 10 }, (_, index) => step(6 + index))];
  const analysis = analyzePlateaus(steps, slo);
  assert.equal(analysis.plateaus.length, 1);
  assert.equal(analysis.plateaus[0].window_start_index, 6);
  assert.equal(analysis.plateaus[0].window_end_index, 15);
});

test('short runs are complete but have no plateau, hence no knee', () => {
  const analysis = analyzePlateaus(makeSteps(5), slo);
  assert.equal(analysis.complete, true);
  assert.deepEqual(analysis.plateaus, []);
  assert.equal(analysis.knee, null);
});

test('plateau length follows window_seconds and rounds up to the target', () => {
  const sixty = makeSteps(5, { window_seconds: 60 });
  const analysis = analyzePlateaus(sixty, slo, { plateauSeconds: 300 });
  assert.equal(analysis.plateaus.length, 1);
  assert.equal(analysis.knee.window_seconds, 300);

  // 310s needs 11 thirty-second steps.
  assert.equal(analyzePlateaus(makeSteps(10), slo, { plateauSeconds: 310 }).plateaus.length, 0);
  assert.equal(analyzePlateaus(makeSteps(11), slo, { plateauSeconds: 310 }).plateaus.length, 1);

  assert.throws(() => analyzePlateaus(makeSteps(10), slo, { plateauSeconds: 0 }), /plateauSeconds/);
});

test('thresholds accept camelCase normalized SLOs and default to the locked values', () => {
  const camel = { p95Ms: 50, p99Ms: 1500, fiveXxTimeoutRate: 0.005, maxDroppedIterationsFraction: 0.01 };
  assert.equal(analyzePlateaus(makeSteps(10), camel).knee, null);
  assert.equal(analyzePlateaus(makeSteps(10), { p95Ms: 500 }).knee.p95_ms, 95.05);
  // No slo at all: locked methodology defaults (p95 500) pass this data.
  assert.ok(analyzePlateaus(makeSteps(10)).knee);
});

test('existing analyzeSteps prefix knee is unchanged', () => {
  const legacy = makeSteps(3, (index) => ({ p95_ms: 100 + index, p99_ms: 150 }));
  legacy[2].p95_ms = 2000;
  const analysis = analyzeSteps(legacy, { p95Ms: 500, unexpectedErrorRate: 0.01, sustained5xx: 0 });
  assert.equal(analysis.knee.index, 1);
});
