import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import {
  parseMetricKey, collectMetricSummary, summarizeJourneyFunnel, summarizeOrders,
  reconcileOrderCounts, arrivalCorrectionFromMetrics, resolveRunWindow, assertRunWindowMatches,
  parseDurationSeconds, summarizeHeadline, summarizeHttpRates,
} from '../src/summary.js';
import { buildLoadShape } from '../src/schedule.js';
import { loadMatrix } from '../src/matrix.js';
import { METRIC_NAMES } from '../src/metrics.js';
import { sha256Hex, hashUnit, configHash } from '../src/rng.js';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const matrix = loadMatrix(readFileSync(resolve(REPO, 'matrix.yaml'), 'utf8'));
const requireCommonJs = createRequire(import.meta.url);

test('metric keys with k6 tags parse into name and tags', () => {
  assert.deepEqual(parseMetricKey('bench_iteration'), { name: 'bench_iteration', tags: {} });
  const parsed = parseMetricKey('bench_funnel_stage{journey:guest_purchase,kind:reached,stage:browse}');
  assert.equal(parsed.name, 'bench_funnel_stage');
  assert.deepEqual(parsed.tags, { journey: 'guest_purchase', kind: 'reached', stage: 'browse' });
  // Route values containing colons survive.
  assert.equal(parseMetricKey('bench_op_outcome{route:graphql:products,outcome:ok}').tags.route, 'graphql:products');
});

test('collectMetricSummary keeps tagged submetrics whose base name is known', () => {
  const metrics = {
    'bench_orders_completed{family:checkout,id_source:result}': { type: 'counter', values: { count: 3 } },
    'bench_orders_completed{family:checkout,id_source:missing}': { type: 'counter', values: { count: 1 } },
    http_reqs: { type: 'counter', values: { count: 10 } },
  };
  const summary = collectMetricSummary(metrics, Object.values(METRIC_NAMES));
  assert.equal(Object.keys(summary).length, 2);
  assert.equal(summary['bench_orders_completed{family:checkout,id_source:missing}'].values.count, 1);
});

test('scalar HTTP rates appear as untagged summary metrics', () => {
  const metrics = {
    'bench_http_unexpected_rate': { type: 'rate', values: { rate: 0.25, passes: 75, fails: 25 } },
    'bench_rate_limited_429_rate': { type: 'rate', values: { rate: 0.1, passes: 90, fails: 10 } },
    // Tagged variants are separate submetrics and must not be confused with
    // the scalar value.
    'bench_http_unexpected_rate{family:checkout}': { type: 'rate', values: { rate: 0.5 } },
  };
  const rates = summarizeHttpRates(metrics);
  assert.deepEqual(rates, { http_unexpected_rate: 0.25, rate_limited_429_rate: 0.1 });
  const summary = collectMetricSummary(metrics, Object.values(METRIC_NAMES));
  assert.equal(summary['bench_http_unexpected_rate'].values.rate, 0.25);
  assert.equal(summary['bench_rate_limited_429_rate'].values.rate, 0.1);
  assert.equal(summary['bench_http_unexpected_rate{family:checkout}'].values.rate, 0.5);
  // Absent rates stay null (unknown), never a fabricated zero.
  assert.deepEqual(summarizeHttpRates({}), { http_unexpected_rate: null, rate_limited_429_rate: null });
});

test('arrival correction fires on a realistic k6 summary shape (no Trend count)', () => {
  // This is the shape k6 --summary-export actually emits: Trend values carry
  // min/max/avg/med/p(...) but NO `count`; the dedicated counter carries it.
  const metrics = {
    'bench_corrected_duration_ms': {
      type: 'trend',
      values: {
        avg: 250, min: 10, med: 120, max: 1200, 'p(50)': 120, 'p(95)': 600, 'p(99)': 900,
      },
    },
    'bench_corrected_samples': { type: 'counter', values: { count: 200, rate: 0.2 } },
    'bench_iteration': { type: 'counter', values: { count: 200, rate: 0.2 } },
    dropped_iterations: { type: 'counter', values: { count: 50, rate: 0.05 } },
  };
  const correction = arrivalCorrectionFromMetrics(metrics);
  assert.equal(correction.samples, 200, 'sample count comes from an arrival/iteration counter, not Trend count');
  assert.equal(correction.samples_source, 'bench_iteration');
  assert.equal(correction.samples_unit, 'dispatches');
  assert.equal(correction.dropped, 50);
  assert.equal(correction.available, true);
  assert.equal(correction.fraction, 0.2);
  assert.equal(correction.raw_p95_ms, 600);
  assert.equal(correction.correctedWindowP95.method, 'window_p95_upper_bound');
  assert.ok(correction.corrected_max_p95_ms >= 600);
  assert.equal(correction.corrected_max_p95_ms, 1200);
  assert.equal(correction.corrected_p95_ms, correction.correctedWindowP95.p95);
  assert.equal(correction.corrected_window_p95_ms, correction.correctedWindowP95.p95);

  // k6's arrival counter is preferred over the per-dispatch corrected samples.
  const withArrivals = {
    ...metrics,
    iterations: { type: 'counter', values: { count: 180 } },
  };
  const arrivals = arrivalCorrectionFromMetrics(withArrivals);
  assert.equal(arrivals.samples, 180);
  assert.equal(arrivals.samples_source, 'iterations');
  assert.equal(arrivals.samples_unit, 'arrivals');

  // Without any arrival/dispatch counter the corrected-sample counter is used,
  // and its unit is exposed rather than silently mixed with dropped arrivals.
  const withoutArrivals = { ...metrics };
  delete withoutArrivals.bench_iteration;
  const fallback = arrivalCorrectionFromMetrics(withoutArrivals);
  assert.equal(fallback.samples, 200);
  assert.equal(fallback.samples_source, 'bench_corrected_samples');
  assert.equal(fallback.samples_unit, 'corrected_samples');

  // With no samples but dropped arrivals the correction is unavailable, not identity.
  const noSamples = arrivalCorrectionFromMetrics({
    'bench_corrected_duration_ms': { type: 'trend', values: { 'p(95)': 600 } },
    dropped_iterations: { type: 'counter', values: { count: 10 } },
  });
  assert.equal(noSamples.available, false);
  assert.equal(noSamples.corrected_p95_ms, null);
  assert.equal(noSamples.correctedMax.method, 'unavailable');
});

test('journey funnel is emitted from counters and normalizes for the runner verdict', () => {
  const metrics = {
    'bench_funnel_stage{journey:guest_purchase,kind:reached,phase:journey,platform:mock,stage:browse}': { type: 'counter', values: { count: 20 } },
    'bench_funnel_stage{journey:guest_purchase,kind:reached,phase:journey,platform:mock,stage:cart}': { type: 'counter', values: { count: 16 } },
    'bench_funnel_stage{journey:guest_purchase,kind:abandoned,phase:journey,platform:mock,stage:cart,abandoned_at:checkout}': { type: 'counter', values: { count: 4 } },
    'bench_session_started{journey:guest_purchase,phase:journey,platform:mock}': { type: 'counter', values: { count: 20 } },
    'bench_session_completed{journey:guest_purchase,phase:journey,platform:mock}': { type: 'counter', values: { count: 12 } },
    'bench_session_abandoned{journey:guest_purchase,phase:journey,platform:mock}': { type: 'counter', values: { count: 8 } },
    'bench_journey_outcome{journey:guest_purchase,phase:journey,platform:mock,outcome:completed}': { type: 'counter', values: { count: 12 } },
    'bench_journey_outcome{journey:guest_purchase,phase:journey,platform:mock,outcome:abandoned}': { type: 'counter', values: { count: 8 } },
    'bench_step_outcome{journey:guest_purchase,operation:cartAdd,phase:journey,platform:mock,outcome:ok}': { type: 'counter', values: { count: 16 } },
    'bench_step_outcome{journey:guest_purchase,operation:cartAdd,phase:journey,platform:mock,outcome:unexpected_error}': { type: 'counter', values: { count: 4 } },
  };
  const funnel = summarizeJourneyFunnel(metrics);
  assert.equal(funnel.schema, 'commerce-bench/journey-funnel/1');
  assert.deepEqual(funnel.steps, [
    { name: 'browse', entered: 20, completed: 20, abandoned: 0 },
    { name: 'cart', entered: 16, completed: 12, abandoned: 4 },
  ]);
  assert.deepEqual(funnel.stages.cart, { entered: 16, completed: 12, abandoned: 4 });
  assert.equal(funnel.sessions.started, 20);
  assert.equal(funnel.sessions.completed, 12);
  assert.equal(funnel.sessions.abandoned, 8);
  assert.equal(funnel.sessions.outcomes.completed, 12);
  assert.deepEqual(funnel.sessions.journeys.guest_purchase, { started: 20, completed: 12, abandoned: 8 });
  assert.deepEqual(funnel.step_outcomes, { ok: 16, unexpected_error: 4 });

  // The runner verdict normalizer consumes `steps` without losing the stages.
  const runnerVerdict = requireCommonJs('../../runner/verdict.js');
  if (typeof runnerVerdict.normalizeJourneyFunnel === 'function') {
    const normalized = runnerVerdict.normalizeJourneyFunnel(funnel);
    assert.deepEqual(normalized, {
      browse: { entered: 20, completed: 20, abandoned: 0 },
      cart: { entered: 16, completed: 12, abandoned: 4 },
    });
  }
  assert.equal(summarizeJourneyFunnel({}), null, 'no funnel metrics is N/A, not zero');
});

test('orders summary separates returned, session and missing ids', () => {
  const metrics = {
    'bench_orders_completed{family:checkout,id_source:result,phase:x,platform:p}': { type: 'counter', values: { count: 10 } },
    'bench_orders_completed{family:checkout,id_source:missing,phase:x,platform:p}': { type: 'counter', values: { count: 2 } },
  };
  const orders = summarizeOrders(metrics);
  assert.equal(orders.schema, 'commerce-bench/orders/1');
  assert.equal(orders.total, 12);
  assert.equal(orders.missing_id, 2);
  assert.deepEqual(orders.by_id_source, { result: 10, missing: 2 });
  assert.equal(orders.exact, null);
  assert.equal(summarizeOrders({}), null);

  // Reconciliation against DB-exact counts flags agreement and drift.
  assert.equal(reconcileOrderCounts({ orders, dbExact: 12 }).status, 'ok');
  const missingExplained = reconcileOrderCounts({ orders, dbExact: 10 });
  assert.equal(missingExplained.status, 'mismatch');
  assert.equal(missingExplained.delta, -2);
  assert.equal(missingExplained.within_missing_id, true);
  const unexplained = reconcileOrderCounts({ orders: { total: 12, missing_id: 0 }, dbExact: 10 });
  assert.equal(unexplained.within_missing_id, false);
  assert.equal(reconcileOrderCounts({ orders, dbExact: null }).status, 'N/A');
  assert.equal(reconcileOrderCounts({ orders: null, dbExact: 5 }).status, 'N/A');
});

test('headline fields carry offered (scheduled) rate, iterations, orders and corrected p95', () => {
  const shape = buildLoadShape(matrix.profiles.scaled, {
    seed: 1, matrix, families: Object.keys(matrix.families),
  });
  const metrics = {
    'bench_iteration': { type: 'counter', values: { count: 100 } },
    'bench_corrected_duration_ms': { type: 'trend', values: { 'p(95)': 300, 'p(99)': 500, max: 900 } },
    'bench_corrected_samples': { type: 'counter', values: { count: 100 } },
    'dropped_iterations': { type: 'counter', values: { count: 10 } },
    'bench_http_unexpected_rate': { type: 'rate', values: { rate: 0.02 } },
    'bench_orders_completed{family:checkout,id_source:result,phase:x,platform:p}': { type: 'counter', values: { count: 7 } },
  };
  const duration = resolveRunWindow({ shape, env: { BENCH_STEP_DURATION: '240' }, elapsedMs: 240000 });
  const correction = arrivalCorrectionFromMetrics(metrics);
  const funnel = summarizeJourneyFunnel(metrics);
  const orders = summarizeOrders(metrics);
  const headline = summarizeHeadline({ metrics, shape, duration, correction, funnel, orders });
  assert.equal(headline.offered_rps, shapeMetadataAverage(shape));
  assert.equal(headline.scheduled_arrivals_per_s, headline.offered_rps);
  assert.equal(typeof headline.achieved_rps, 'number');
  assert.ok(headline.achieved_rps <= headline.offered_rps + 1);
  assert.equal(headline.iterations, 100);
  assert.equal(headline.orders_completed, 7);
  assert.equal(headline.journey_sessions, null);
  assert.equal(headline.corrected_p95_ms, correction.corrected_p95_ms);
  assert.equal(headline.corrected_p95_method, 'window_p95_upper_bound');
  assert.equal(headline.http_unexpected_rate, 0.02);
  assert.equal(headline.rate_limited_429_rate, null);
  // Missing signals stay null, never zero.
  const empty = summarizeHeadline({ metrics: {}, shape: null, duration: { schedule_seconds: 0 } });
  assert.equal(empty.offered_rps, null);
  assert.equal(empty.achieved_rps, null);
  assert.equal(empty.iterations, null);
  assert.equal(empty.orders_completed, null);
  assert.equal(empty.corrected_p95_ms, null);
  assert.equal(empty.http_unexpected_rate, null);
  assert.equal(empty.rate_limited_429_rate, null);
});

function shapeMetadataAverage(shape) {
  const arrivals = shape.segments.reduce(
    (sum, segment) => sum + segment.rps * (segment.endSecond - segment.startSecond), 0,
  );
  return Math.round((arrivals / Math.max(1, shape.totalSeconds)) * 1000) / 1000;
}

test('run window derives from the k6 schedule and verifies BENCH_STEP_DURATION', () => {
  const shape = buildLoadShape(matrix.profiles.full_ramp, {
    seed: 1, matrix, families: Object.keys(matrix.families),
  });
  const window = resolveRunWindow({ shape, env: {}, elapsedMs: 842000 });
  assert.equal(window.schedule_seconds, 840);
  assert.equal(window.measured_seconds, 660);
  assert.equal(window.warmup_seconds, 120);
  assert.equal(window.ramp_seconds, 480);
  assert.equal(window.soak_seconds, 180);
  assert.equal(window.cooldown_seconds, 60);
  assert.equal(window.requested_seconds, null);
  assert.equal(window.mismatch, false);
  assert.equal(window.elapsed_seconds, 842);

  const matching = resolveRunWindow({ shape, env: { BENCH_STEP_DURATION: '840' } });
  assert.equal(matching.mismatch, false);
  assert.equal(assertRunWindowMatches({ shape, env: { BENCH_STEP_DURATION: '840' } }).schedule_seconds, 840);

  const stale = resolveRunWindow({ shape, env: { BENCH_STEP_DURATION: '660' } });
  assert.equal(stale.requested_seconds, 660);
  assert.equal(stale.mismatch, true);
  assert.throws(
    () => assertRunWindowMatches({ shape, env: { BENCH_STEP_DURATION: '660' } }),
    /BENCH_STEP_DURATION=660 disagrees/,
  );
  // A legacy 14m run-profile-style plan value fails for the derived schedule.
  assert.throws(
    () => assertRunWindowMatches({ shape, env: { BENCH_STEP_DURATION: '900' } }),
    /regenerate the plan/,
  );

  // Downscaled profile derives its own 4m/3m window.
  const scaledShape = buildLoadShape(matrix.profiles.scaled, {
    seed: 1, matrix, families: Object.keys(matrix.families),
  });
  const scaled = resolveRunWindow({ shape: scaledShape, env: { BENCH_STEP_DURATION: '240' } });
  assert.equal(scaled.schedule_seconds, 240);
  assert.equal(scaled.measured_seconds, 180);
  assert.equal(scaled.mismatch, false);
  assert.equal(parseDurationSeconds('30s'), 30);
  assert.equal(parseDurationSeconds('2m'), 120);
  assert.equal(parseDurationSeconds('bogus'), null);
});

test('identity hashes are truncated SHA-256 and hashUnit joins parts unambiguously', () => {
  assert.equal(sha256Hex('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  assert.equal(sha256Hex(''), 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
  assert.notEqual(hashUnit('a', 'b'), hashUnit('a|b'));
  assert.notEqual(hashUnit(['a|b']), hashUnit(['a', 'b']));
  const first = configHash({ profile: 'full_ramp', seed: 1 });
  const second = configHash({ seed: 1, profile: 'full_ramp' });
  assert.equal(first, second);
  assert.match(first, /^[0-9a-f]{16}$/);
  assert.notEqual(first, configHash({ seed: 2, profile: 'full_ramp' }));
});
