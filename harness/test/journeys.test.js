import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import http from 'node:http';

import {
  loadJourneys, pickJourney, startSession, nextStep, applyStepResult, isComplete,
  conditionValue, sampleThinkTime, estimateSessionDurationMs, countOperations,
  expectedJourneySteps, branchProbability, thinkTimeMean, thinkTimeMedian,
  resolveGuestCheckoutSupport, orderExistsFromResult, terminalOutcome, dispatchIdFor,
} from '../src/journeys.js';
import { estimateJourneyVus, buildJourneyScenario } from '../src/scenarios.js';
import { buildLoadShape } from '../src/schedule.js';
import { loadMatrix } from '../src/matrix.js';
import { createMemoryRegistry, METRIC_NAMES, recordSessionStarted, recordSessionAbandoned, recordJourneyStep, recordOrderCompletedOnce,
  recordFunnelStage,
  buildArrivalIndex, intendedArrivalMs, arrivalLagMs, correctedDurationMs, scheduleDeficit, correctDroppedArrivals,
  recordArrivalLag, recordCorrectedDuration, recordScheduleDeficit } from '../src/metrics.js';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const TEXT = readFileSync(resolve(REPO, 'journeys.yaml'), 'utf8');
const MODEL = loadJourneys(TEXT);

function runSession(session) {
  const operations = [];
  let guard = 0;
  while (!isComplete(session) && guard < 200) {
    guard += 1;
    const next = nextStep(session);
    if (next.done) break;
    operations.push(next.operation);
    applyStepResult(session, { ok: true, outcome: 'ok' });
  }
  return operations;
}

test('journeys.yaml declares every required archetype', () => {
  const required = [
    'browse_only', 'cart_abandon', 'guest_checkout_abandon', 'signed_in_checkout_abandon',
    'guest_purchase', 'signed_in_purchase', 'guest_order_status', 'return_refund',
    'cod_order', 'admin_order_ops',
  ];
  for (const name of required) assert.ok(MODEL.journeys[name], `missing journey ${name}`);
  assert.equal(MODEL.profileName, 'default');
  assert.ok(estimateSessionDurationMs(MODEL) > 0);
});

test('journey selection is deterministic for a (seed, index)', () => {
  const first = pickJourney(123, 7, MODEL.weights);
  const second = pickJourney(123, 7, MODEL.weights);
  assert.equal(first, second);
  assert.ok(MODEL.journeys[first]);
});

test('journey selection follows the configured weights', () => {
  const counts = {};
  const draws = 5000;
  for (let index = 0; index < draws; index += 1) {
    const name = pickJourney(20261217, index, MODEL.weights);
    counts[name] = (counts[name] || 0) + 1;
  }
  const sorted = Object.entries(counts).sort((a, b) => b[1] - a[1]);
  // browse_only is the heaviest archetype (26 vs 15 next).
  assert.equal(sorted[0][0], 'browse_only');
  // Empirical share should be within a few points of the configured share.
  const total = Object.values(MODEL.weights).reduce((sum, weight) => sum + weight, 0);
  for (const [name, count] of Object.entries(counts)) {
    const expected = MODEL.weights[name] / total;
    assert.ok(Math.abs(count / draws - expected) < 0.05, `${name} share drifted`);
  }
});

test('guest sessions never sign in, even when seeded as a customer', () => {
  const session = startSession({ model: MODEL, journey: 'guest_purchase', seed: 1, index: 0, identity: 'customer' });
  assert.equal(session.signedIn, false);
  assert.equal(session.identity, 'guest');
  const operations = runSession(session);
  assert.ok(!operations.includes('login'));
  assert.ok(!operations.includes('register'));
});

test('signed-in sessions take the signed_in branch', () => {
  const session = startSession({ model: MODEL, journey: 'signed_in_purchase', seed: 2, index: 0, identity: 'customer' });
  assert.equal(session.signedIn, true);
  assert.equal(nextStep(session).operation, 'refresh');
});

test('signed-out sessions take the else branch and log in', () => {
  const session = startSession({ model: MODEL, journey: 'signed_in_purchase', seed: 3, index: 0, identity: 'guest' });
  assert.equal(session.signedIn, false);
  const next = nextStep(session);
  assert.equal(next.operation, 'login');
  applyStepResult(session, { ok: true, outcome: 'ok' });
  assert.equal(session.signedIn, true);
  assert.equal(session.identity, 'customer');
});

test('conditions resolve from session facts', () => {
  assert.equal(conditionValue({ signedIn: true }, 'signed_in'), true);
  assert.equal(conditionValue({ signedIn: true }, 'guest'), false);
  assert.equal(conditionValue({ hasCart: true }, 'has_cart'), true);
  assert.equal(conditionValue({ orderExists: true }, 'order_exists'), true);
  assert.equal(conditionValue({ guestCheckoutSupported: false }, 'guest_checkout_supported'), false);
  assert.equal(conditionValue({}, 'unknown_condition'), false);
});

test('abandonment is seeded and scaled by the abandon scale', () => {
  const never = startSession({
    model: MODEL, journey: 'browse_only', seed: 9, index: 0, identity: 'guest',
    env: { BENCH_JOURNEY_ABANDON_SCALE: '0' },
  });
  runSession(never);
  assert.equal(never.abandoned, false);
  assert.equal(never.completed, true);

  let abandoned = false;
  for (let index = 0; index < 50 && !abandoned; index += 1) {
    const session = startSession({
      model: MODEL, journey: 'browse_only', seed: 9, index, identity: 'guest',
      env: { BENCH_JOURNEY_ABANDON_SCALE: '10' },
    });
    runSession(session);
    if (session.abandoned) abandoned = true;
  }
  assert.equal(abandoned, true);
});

test('a failed step abandons the session', () => {
  const session = startSession({ model: MODEL, journey: 'browse_only', seed: 6, index: 0, identity: 'guest' });
  nextStep(session);
  applyStepResult(session, { ok: false, outcome: 'unexpected_error' });
  assert.equal(session.abandoned, true);
  assert.equal(session.abandonReason, 'step_failed');
});

test('a capability gap abandons with its own reason', () => {
  const session = startSession({ model: MODEL, journey: 'browse_only', seed: 6, index: 0, identity: 'guest' });
  nextStep(session);
  applyStepResult(session, { ok: false, outcome: 'capability_gap', capabilityGap: true });
  assert.equal(session.abandonReason, 'capability_gap');
});

test('guest checkout abandons cleanly when the adapter does not support it', () => {
  const session = startSession({
    model: MODEL, journey: 'guest_purchase', seed: 4, index: 0, identity: 'guest',
    guestCheckoutSupported: false,
  });
  const operations = [];
  let guard = 0;
  while (!isComplete(session) && guard < 100) {
    guard += 1;
    const next = nextStep(session);
    if (next.done) break;
    operations.push(next.operation);
    assert.notEqual(next.operation, 'checkout');
    applyStepResult(session, { ok: true, outcome: 'ok' });
  }
  assert.equal(session.abandoned, true);
  assert.equal(session.abandonReason, 'guest_checkout_unsupported');
  assert.equal(session.signedIn, false);
});

test('guest checkout completes when the adapter supports it', () => {
  const session = startSession({
    model: MODEL, journey: 'guest_purchase', seed: 4, index: 0, identity: 'guest',
    guestCheckoutSupported: true, env: { BENCH_JOURNEY_ABANDON_SCALE: '0' },
  });
  const operations = runSession(session);
  assert.ok(operations.includes('checkout'));
  assert.ok(operations.includes('pay'));
  assert.equal(session.signedIn, false);
  assert.equal(session.completed, true);
});

test('step sequencing follows the declared program', () => {
  const session = startSession({
    model: MODEL, journey: 'browse_only', seed: 5, index: 0, identity: 'guest',
    env: { BENCH_JOURNEY_ABANDON_SCALE: '0' },
  });
  const operations = runSession(session);
  assert.deepEqual(operations.slice(0, 4), ['catalogList', 'productDetail', 'search', 'productDetail']);
});

test('think-time distributions are deterministic and bounded', () => {
  const spec = { distribution: 'lognormal', median_ms: 500, sigma: 0.5, min_ms: 10, max_ms: 2000 };
  assert.equal(sampleThinkTime(spec, 0.5), sampleThinkTime(spec, 0.5));
  for (const uniform of [0, 0.1, 0.5, 0.99]) {
    const value = sampleThinkTime(spec, uniform);
    assert.ok(value >= 10 && value <= 2000);
  }
  assert.equal(sampleThinkTime({ distribution: 'constant', value_ms: 42 }, 0.9), 42);
  const exponential = sampleThinkTime({ distribution: 'exponential', mean_ms: 100, min_ms: 0, max_ms: 10000 }, 0.5);
  assert.ok(exponential > 0);
});

test('load validation rejects a guest journey containing login', () => {
  const bad = [
    'journeys:',
    '  bad_guest:',
    '    weight: 1',
    '    audience: guest',
    '    steps:',
    '      - op: login',
    '',
  ].join('\n');
  assert.throws(() => loadJourneys(bad), /guest/i);
});

test('load validation rejects unknown operations and conditions', () => {
  const badOp = ['journeys:', '  bad:', '    weight: 1', '    steps:', '      - op: notARealOperation', ''].join('\n');
  assert.throws(() => loadJourneys(badOp), /unknown operation/i);
  const badBranch = ['journeys:', '  bad:', '    weight: 1', '    steps:', '      - branch:', '          on: moon_phase', '          then:', '            - op: catalogList', ''].join('\n');
  assert.throws(() => loadJourneys(badBranch), /unknown condition/i);
});

test('BENCH_JOURNEY_PROFILE selects a profile and its weight multipliers', () => {
  const model = loadJourneys(TEXT, { env: { BENCH_JOURNEY_PROFILE: 'browse_heavy' } });
  assert.equal(model.profileName, 'browse_heavy');
  assert.ok(model.weights.browse_only > model.journeys.browse_only.weight);
  assert.equal(model.profile.signedInShare, 0.3);
});

test('countOperations walks nested branches', () => {
  assert.ok(countOperations(MODEL.journeys.signed_in_purchase.steps) >= 6);
});

test('journey VU sizing follows Little\'s law with a safety factor', () => {
  const sizing = estimateJourneyVus({ maxRps: 20, expectedSessionSeconds: 10, safetyFactor: 1.5 });
  assert.equal(sizing.concurrency, 200);
  assert.equal(sizing.requiredVUs, 300);
  assert.equal(sizing.preAllocatedVUs, 200);
  assert.equal(sizing.maxVUs, 300);

  const capped = estimateJourneyVus({ maxRps: 20, expectedSessionSeconds: 10, safetyFactor: 1.5, maxVUs: 250 });
  assert.equal(capped.maxVUs, 250);
  assert.equal(capped.preAllocatedVUs, 200);
});

test('BENCH_MAX_VUS overrides the journey scenario ceiling', () => {
  const matrix = loadMatrix(readFileSync(resolve(REPO, 'matrix.yaml'), 'utf8'));
  const shape = buildLoadShape(matrix.profiles.full_ramp, { seed: 1, matrix, families: Object.keys(matrix.families) });
  const scenario = buildJourneyScenario({
    shape, platform: 'mock', expectedSessionSeconds: 5, env: { BENCH_MAX_VUS: '77' },
  });
  assert.equal(scenario.executor, 'ramping-arrival-rate');
  assert.equal(scenario.maxVUs, 77);
  assert.ok(scenario.preAllocatedVUs <= 77);
  assert.equal(scenario.tags.workload, 'journey');
});

test('journey metrics keep tags bounded and low cardinality', () => {
  const registry = createMemoryRegistry();
  recordSessionStarted(registry, { platform: 'p', phase: 'x', journey: 'guest_purchase', audience: 'guest' });
  recordSessionAbandoned(registry, { platform: 'p', phase: 'x', journey: 'guest_purchase', reason: 'step_failed', atOperation: 'checkout' });
  recordJourneyStep(registry, { platform: 'p', phase: 'x', journey: 'guest_purchase', operation: 'cartAdd', durationMs: 12, outcome: 'ok' });
  const snapshot = registry.snapshot();
  const names = new Set(Object.values(snapshot.counters).map((entry) => entry.name));
  assert.ok(names.has(METRIC_NAMES.SESSION_STARTED));
  assert.ok(names.has(METRIC_NAMES.SESSION_ABANDONED));
  const allTags = [
    ...Object.values(snapshot.counters).flatMap((entry) => Object.keys(entry.tags)),
    ...Object.values(snapshot.trends).flatMap((entry) => Object.keys(entry.tags)),
  ];
  for (const forbidden of ['order_id', 'product_id', 'session_id', 'user_id']) {
    assert.ok(!allTags.includes(forbidden), `unexpected unbounded tag ${forbidden}`);
  }
});

// --- Finding 1: the duration estimate must not be biased ----------------

test('branch-aware step estimate is smaller than walking both arms', () => {
  const steps = [
    { type: 'op', op: 'catalogList' },
    {
      type: 'branch',
      on: 'has_cart',
      then: [{ type: 'op', op: 'cartAdd' }, { type: 'op', op: 'cartUpdate' }],
      else: [{ type: 'op', op: 'cartRemove' }, { type: 'op', op: 'couponApply' }],
    },
  ];
  const expected = expectedJourneySteps(steps, { branchProbabilities: { has_cart: 0.5 } });
  const bothArms = countOperations(steps);
  assert.equal(bothArms, 5);
  assert.equal(expected, 3);
  assert.ok(expected < bothArms);
});

test('branch probabilities come from an explicit map, then known conditions, then 0.5', () => {
  assert.equal(branchProbability('has_cart', { branchProbabilities: { has_cart: 0.8 } }), 0.8);
  assert.equal(branchProbability('signed_in', { signedInShare: 0.7 }), 0.7);
  assert.ok(Math.abs(branchProbability('guest', { signedInShare: 0.7 }) - 0.3) < 1e-12);
  assert.equal(branchProbability('order_exists'), 0.5);
  assert.equal(branchProbability('order_exists', { defaultProbability: 0.9 }), 0.9);
});

test('lognormal mean think time exceeds its median', () => {
  const spec = { distribution: 'lognormal', median_ms: 900, sigma: 0.6, min_ms: 0, max_ms: 100000 };
  const median = thinkTimeMedian(spec);
  const mean = thinkTimeMean(spec);
  assert.ok(mean > median);
  assert.ok(Math.abs(mean - 900 * Math.exp(0.18)) < 1e-9);
  assert.equal(thinkTimeMean({ distribution: 'constant', value_ms: 42 }), 42);
  assert.equal(thinkTimeMean({ distribution: 'exponential', mean_ms: 100 }), 100);
});

test('abandonment truncates the expected step count', () => {
  const steps = [{ type: 'op', op: 'catalogList' }, { type: 'op', op: 'productDetail' }];
  assert.equal(expectedJourneySteps(steps, { abandonScale: 0 }), 2);
  assert.equal(expectedJourneySteps(steps, { abandonScale: 1, abandon: { default: 1 } }), 1);
});

test('a service-time tail increases the estimate and the VU ceiling', () => {
  const flat = estimateSessionDurationMs(MODEL, { serviceSigma: 0 });
  const tailed = estimateSessionDurationMs(MODEL, { serviceSigma: 0.6, serviceP95Ms: 2000 });
  assert.ok(tailed > flat);
  const flatVus = estimateJourneyVus({ maxRps: 10, expectedSessionSeconds: flat / 1000, safetyFactor: 1.5 });
  const tailedVus = estimateJourneyVus({ maxRps: 10, expectedSessionSeconds: tailed / 1000, safetyFactor: 1.5 });
  assert.ok(tailedVus.maxVUs > flatVus.maxVUs);
});

test('an observed session duration overrides the model', () => {
  assert.equal(estimateSessionDurationMs(MODEL, { observedSessionSeconds: 42, serviceSigma: 5 }), 42000);
  assert.equal(estimateSessionDurationMs(MODEL, { env: { BENCH_JOURNEY_OBSERVED_SESSION_S: '7.5' } }), 7500);
});

// --- Finding 2: one terminal outcome per session --------------------------

test('a session has exactly one terminal outcome even after repeated results', () => {
  const session = startSession({
    model: MODEL, journey: 'browse_only', seed: 6, index: 0, identity: 'guest',
    env: { BENCH_JOURNEY_ABANDON_SCALE: '0' },
  });
  nextStep(session);
  applyStepResult(session, { ok: false, outcome: 'unexpected_error' });
  assert.equal(session.abandonReason, 'step_failed');
  applyStepResult(session, { ok: false, outcome: 'unexpected_error' });
  applyStepResult(session, { ok: true, outcome: 'ok' });
  assert.deepEqual(terminalOutcome(session), { outcome: 'abandoned', reason: 'step_failed' });
  assert.equal(session.history.length, 1);
});

test('the first abandon reason wins', () => {
  let found = null;
  for (let index = 0; index < 100 && !found; index += 1) {
    const session = startSession({
      model: MODEL, journey: 'browse_only', seed: 11, index, identity: 'guest',
      env: { BENCH_JOURNEY_ABANDON_SCALE: '10' },
    });
    nextStep(session);
    applyStepResult(session, { ok: true, outcome: 'ok' });
    if (session.abandoned) found = session;
  }
  assert.ok(found);
  const reason = found.abandonReason;
  // A later dispatch result cannot overwrite the terminal reason.
  applyStepResult(found, { ok: false, outcome: 'unexpected_error' });
  assert.equal(found.abandonReason, reason);
});

test('abandoned and journey-outcome metrics are one event, counted once each', () => {
  const registry = createMemoryRegistry();
  recordSessionAbandoned(registry, {
    platform: 'p', phase: 'x', journey: 'guest_purchase', reason: 'step_failed', atOperation: 'checkout',
  });
  const snapshot = registry.snapshot();
  const abandonCounters = Object.values(snapshot.counters).filter((entry) => entry.name === METRIC_NAMES.SESSION_ABANDONED);
  const outcomeCounters = Object.values(snapshot.counters)
    .filter((entry) => entry.name === METRIC_NAMES.JOURNEY_OUTCOME && entry.tags.outcome === 'abandoned');
  assert.equal(abandonCounters.reduce((sum, entry) => sum + entry.count, 0), 1);
  assert.equal(outcomeCounters.reduce((sum, entry) => sum + entry.count, 0), 1);
  // Two views of the same terminal event; never add them together.
  assert.equal(abandonCounters.length, 1);
  assert.equal(outcomeCounters.length, 1);
});

// --- Finding 3: order existence and guest checkout come from evidence ----

test('checkout success without an order id does not create an order', () => {
  const probe = [
    'journeys:',
    '  probe:',
    '    weight: 1',
    '    audience: any',
    '    abandon: {default: 0}',
    '    steps:',
    '      - op: checkout',
    '',
  ].join('\n');
  const model = loadJourneys(probe);
  const session = startSession({ model, journey: 'probe', seed: 1, index: 0, identity: 'guest', guestCheckoutSupported: true });
  nextStep(session);
  applyStepResult(session, { ok: true, outcome: 'ok', result: {} });
  assert.equal(session.orderExists, false);

  const withOrder = startSession({ model, journey: 'probe', seed: 1, index: 0, identity: 'guest', guestCheckoutSupported: true });
  nextStep(withOrder);
  applyStepResult(withOrder, { ok: true, outcome: 'ok', result: { orderId: 'order-1' } });
  assert.equal(withOrder.orderExists, true);
});

test('order existence is read from the adapter record only', () => {
  assert.equal(orderExistsFromResult('checkout', {}), false);
  assert.equal(orderExistsFromResult('checkout', { id: 'order-1' }), true);
  assert.equal(orderExistsFromResult('pay', { orderId: 'order-1' }), true);
  assert.equal(orderExistsFromResult('pay', { order: { id: 'order-1' } }), true);
  assert.equal(orderExistsFromResult('orderRead', { orderReady: true }), true);
  assert.equal(orderExistsFromResult('orderRead', { status: 'pending' }), false);
});

test('guest checkout support records whether it came from env, capability or default', () => {
  assert.deepEqual(resolveGuestCheckoutSupport({}), { supported: true, source: 'default' });
  assert.deepEqual(
    resolveGuestCheckoutSupport({ env: { BENCH_GUEST_CHECKOUT: '0' } }),
    { supported: false, source: 'env' },
  );
  assert.deepEqual(
    resolveGuestCheckoutSupport({ capability: { status: 'unsupported' } }),
    { supported: false, source: 'adapter_capability' },
  );
  assert.deepEqual(
    resolveGuestCheckoutSupport({ capability: { guestCheckout: true } }),
    { supported: true, source: 'adapter_capability' },
  );
  // The explicit override wins over a capability.
  assert.deepEqual(
    resolveGuestCheckoutSupport({ env: { BENCH_GUEST_CHECKOUT: '1' }, capability: { status: 'unsupported' } }),
    { supported: true, source: 'env' },
  );
});

// --- COD ordering and the product popularity wiring -----------------------

test('cod_order passes COD to checkout and never dispatches pay', () => {
  const session = startSession({
    model: MODEL, journey: 'cod_order', seed: 5, index: 0, identity: 'guest',
    guestCheckoutSupported: true, env: { BENCH_JOURNEY_ABANDON_SCALE: '0' },
  });
  const steps = [];
  let guard = 0;
  while (!isComplete(session) && guard < 100) {
    guard += 1;
    const next = nextStep(session);
    if (next.done) break;
    steps.push(next.step);
    applyStepResult(session, { ok: true, outcome: 'ok', result: { orderId: 'order-1' } });
  }
  const checkout = steps.find((step) => step.op === 'checkout');
  assert.ok(checkout);
  assert.deepEqual(checkout.params, { payment_method: 'cod' });
  assert.ok(!steps.some((step) => step.op === 'pay'));
});

const requireCommonJs = createRequire(import.meta.url);
const cartwrightAdapter = requireCommonJs('../../adapters/cartwright/adapter.js');

async function withCartwrightServer(fn) {
  const requests = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      requests.push({ method: req.method, url: req.url, body });
      if (req.method === 'GET' && req.url === '/api/v1/store/cart/') {
        res.writeHead(200, {
          'content-type': 'application/json',
          'set-cookie': ['csrftoken=csrf-test; Path=/', 'sessionid=session-test; Path=/'],
        });
        res.end(JSON.stringify({ id: 10, items: [] }));
        return;
      }
      if (req.method === 'POST' && req.url === '/api/v1/store/orders/checkout/') {
        const parsed = body ? JSON.parse(body) : {};
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          id: 42,
          order_number: 'ORD-42',
          status: 'pending',
          payment_status: 'pending',
          payment_method: parsed.payment_method,
          total_amount: '100.00',
          items: [],
        }));
        return;
      }
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end('{"detail":"not found"}');
    });
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  const { port } = server.address();
  try {
    return await fn(`http://127.0.0.1:${port}`, requests);
  } finally {
    server.closeAllConnections?.();
    await new Promise((done) => server.close(done));
  }
}

test('cartwright checkout defaults to prepaid', async () => {
  await withCartwrightServer(async (apiUrl, requests) => {
    const result = await cartwrightAdapter.checkout(
      {
        env: { CARTWRIGHT_API_URL: apiUrl },
        guestEmail: 'bench-guest@example.invalid',
        address: {
          id: 'bench-address-00001',
          full_name: 'Bench Guest',
          phone: '9876543210',
          address: '1 Bench Street',
          city: 'Mumbai',
          state: 'Maharashtra',
          postal_code: '400001',
        },
      },
      undefined,
      {},
    );
    assert.equal(result.paymentMethod, 'prepaid');
    const checkout = requests.find((request) => request.url === '/api/v1/store/orders/checkout/');
    assert.equal(JSON.parse(checkout.body).payment_method, 'prepaid');
  });
});

test('cartwright checkout lets an explicit COD argument win and reports cod', async () => {
  await withCartwrightServer(async (apiUrl, requests) => {
    const result = await cartwrightAdapter.checkout(
      {
        env: { CARTWRIGHT_API_URL: apiUrl, CARTWRIGHT_PAYMENT_METHOD: 'prepaid' },
        guestEmail: 'bench-guest@example.invalid',
        address: {
          id: 'bench-address-00001',
          full_name: 'Bench Guest',
          phone: '9876543210',
          address: '1 Bench Street',
          city: 'Mumbai',
          state: 'Maharashtra',
          postal_code: '400001',
        },
      },
      undefined,
      { payment_method: 'cod' },
    );
    assert.equal(result.paymentMethod, 'cod');
    const checkout = requests.find((request) => request.url === '/api/v1/store/orders/checkout/');
    assert.equal(JSON.parse(checkout.body).payment_method, 'cod');
  });
});

test('cartwright checkout refuses to synthesize an address when none is supplied', async () => {
  await withCartwrightServer(async (apiUrl, requests) => {
    await assert.rejects(
      () => cartwrightAdapter.checkout({ env: { CARTWRIGHT_API_URL: apiUrl } }, undefined, {}),
      (error) => error.code === 'ADDRESS_REQUIRED',
    );
    assert.equal(requests.filter((request) => request.url === '/api/v1/store/orders/checkout/').length, 0);
  });
});

test('cartwright checkout refuses an unsupported method instead of falling back', async () => {
  await withCartwrightServer(async (apiUrl, requests) => {
    await assert.rejects(
      () => cartwrightAdapter.checkout(
        { env: { CARTWRIGHT_API_URL: apiUrl } },
        undefined,
        { payment_method: 'bitcoin' },
      ),
      (error) => error.code === 'CAPABILITY_GAP',
    );
    assert.equal(requests.filter((request) => request.url === '/api/v1/store/orders/checkout/').length, 0);
  });
});

test('an explicitly requested unknown journey profile throws', () => {
  assert.throws(
    () => loadJourneys(TEXT, { env: { BENCH_JOURNEY_PROFILE: 'does_not_exist' } }),
    /unknown journey profile "does_not_exist"/,
  );
});

test('realistic profile exists and favours storefront journeys', () => {
  const model = loadJourneys(TEXT, { env: { BENCH_JOURNEY_PROFILE: 'realistic' } });
  assert.equal(model.profileName, 'realistic');
  const counts = {};
  const draws = 5000;
  for (let index = 0; index < draws; index += 1) {
    const name = pickJourney(20261219, index, model.weights);
    counts[name] = (counts[name] || 0) + 1;
  }
  const share = (name) => (counts[name] || 0) / draws;
  assert.ok(share('browse_only') > 0.3);
  assert.ok(share('browse_only') + share('cart_abandon') > 0.5);
  assert.ok(share('guest_purchase') < 0.1);
  assert.ok(share('admin_order_ops') < 0.03);
  assert.ok(share('guest_checkout_abandon') > share('guest_purchase'));
});

test('dispatch ids are stable per step and unique across iterations', () => {
  const base = { runId: 'run-1', vuId: 3, iteration: 7, stepOrdinal: 2 };
  assert.equal(dispatchIdFor(base), dispatchIdFor({ ...base }));
  assert.match(dispatchIdFor(base), /^bench-[0-9a-f]{8}$/);
  assert.notEqual(dispatchIdFor(base), dispatchIdFor({ ...base, iteration: 8 }));
  assert.notEqual(dispatchIdFor(base), dispatchIdFor({ ...base, stepOrdinal: 3 }));
  assert.notEqual(dispatchIdFor(base), dispatchIdFor({ ...base, vuId: 4 }));
  assert.notEqual(dispatchIdFor(base), dispatchIdFor({ ...base, runId: 'run-2' }));
});

test('order completion counts once per order', () => {
  const count = (registry) => Object.values(registry.snapshot().counters)
    .filter((entry) => entry.name === METRIC_NAMES.ORDERS_COMPLETED)
    .reduce((sum, entry) => sum + entry.count, 0);
  const tags = { platform: 'p', phase: 'x', family: 'checkout' };

  // checkout + pay for the same order = 1
  let registry = createMemoryRegistry();
  let vuState = {};
  recordOrderCompletedOnce(registry, vuState, { ok: true, operation: 'checkout', result: { orderId: 'o-1' } }, tags);
  vuState.orderId = 'o-1'; // what absorbRecord would store after checkout
  recordOrderCompletedOnce(registry, vuState, { ok: true, operation: 'pay', result: {} }, tags);
  assert.equal(count(registry), 1);

  // checkout only (COD) = 1
  registry = createMemoryRegistry();
  vuState = {};
  recordOrderCompletedOnce(registry, vuState, { ok: true, operation: 'checkout', result: { orderId: 'o-1' } }, tags);
  assert.equal(count(registry), 1);

  // failed pay = 0
  registry = createMemoryRegistry();
  vuState = {};
  recordOrderCompletedOnce(registry, vuState, { ok: false, operation: 'pay', result: {} }, tags);
  assert.equal(count(registry), 0);

  // two distinct orders = 2
  registry = createMemoryRegistry();
  vuState = {};
  recordOrderCompletedOnce(registry, vuState, { ok: true, operation: 'checkout', result: { orderId: 'o-1' } }, tags);
  vuState.orderId = 'o-1';
  recordOrderCompletedOnce(registry, vuState, { ok: true, operation: 'pay', result: {} }, tags);
  recordOrderCompletedOnce(registry, vuState, { ok: true, operation: 'checkout', result: { orderId: 'o-2' } }, tags);
  assert.equal(count(registry), 2);
});

test('mixed and steady journey profiles exist and are platform-neutral weightings', () => {
  for (const name of ['default', 'browse_heavy', 'checkout_focus', 'realistic', 'mixed', 'steady']) {
    const model = loadJourneys(TEXT, { env: { BENCH_JOURNEY_PROFILE: name } });
    assert.equal(model.profileName, name, name);
    assert.ok(estimateSessionDurationMs(model) > 0, name);
    const total = Object.values(model.weights).reduce((sum, weight) => sum + weight, 0);
    assert.ok(total > 0, name);
    for (const journey of Object.keys(MODEL.journeys)) {
      assert.ok(model.weights[journey] > 0, `${name} gives ${journey} a positive weight`);
    }
  }
  // mixed reweights a broad set of archetypes; steady leaves each at 1.0.
  const mixed = loadJourneys(TEXT, { env: { BENCH_JOURNEY_PROFILE: 'mixed' } });
  const steady = loadJourneys(TEXT, { env: { BENCH_JOURNEY_PROFILE: 'steady' } });
  assert.ok(mixed.profile.weights.admin_order_ops > 0);
  assert.ok(mixed.profile.weights.return_refund > 0);
  assert.deepEqual(steady.profile.weights, {},
    'steady applies no weight multipliers (every archetype keeps its canonical weight)');
  assert.equal(steady.weights.guest_purchase, MODEL.journeys.guest_purchase.weight);
  assert.ok(Math.abs(mixed.weights.browse_only / MODEL.journeys.browse_only.weight - 1.5) < 1e-9);
});

test('every matrix.yaml run_profile journey_profile loads in journeys.js', () => {
  const matrix = loadMatrix(readFileSync(resolve(REPO, 'matrix.yaml'), 'utf8'));
  const runProfiles = matrix.raw.run_profiles || {};
  assert.ok(Object.keys(runProfiles).length >= 9);
  for (const [name, def] of Object.entries(runProfiles)) {
    assert.ok(def.journey_profile, `run_profiles.${name} has no journey_profile`);
    const model = loadJourneys(TEXT, { env: { BENCH_JOURNEY_PROFILE: def.journey_profile } });
    assert.equal(model.profileName, def.journey_profile, `run_profiles.${name}`);
  }
  // The two formerly missing profiles specifically resolve.
  assert.ok(loadJourneys(TEXT, { env: { BENCH_JOURNEY_PROFILE: 'mixed' } }));
  assert.ok(loadJourneys(TEXT, { env: { BENCH_JOURNEY_PROFILE: 'steady' } }));
});

test('order completion counts missing ids honestly instead of collapsing them', () => {
  const count = (registry) => Object.values(registry.snapshot().counters)
    .filter((entry) => entry.name === METRIC_NAMES.ORDERS_COMPLETED)
    .reduce((sum, entry) => sum + entry.count, 0);
  const missing = (registry) => Object.values(registry.snapshot().counters)
    .filter((entry) => entry.name === METRIC_NAMES.ORDERS_COMPLETED && entry.tags.id_source === 'missing')
    .reduce((sum, entry) => sum + entry.count, 0);
  const tags = { platform: 'p', phase: 'x', family: 'checkout' };

  // Two separate checkouts without ids are two orders, not one "anonymous".
  let registry = createMemoryRegistry();
  let vuState = {};
  recordOrderCompletedOnce(registry, vuState, { ok: true, operation: 'checkout', result: {} }, tags);
  recordOrderCompletedOnce(registry, vuState, { ok: true, operation: 'checkout', result: {} }, tags);
  assert.equal(count(registry), 2);
  assert.equal(missing(registry), 2);

  // Checkout without an id followed by pay with one id: one order.
  registry = createMemoryRegistry();
  vuState = {};
  recordOrderCompletedOnce(registry, vuState, { ok: true, operation: 'checkout', result: {} }, tags);
  vuState.orderId = 'o-9';
  recordOrderCompletedOnce(registry, vuState, { ok: true, operation: 'pay', result: { orderId: 'o-9' } }, tags);
  // A replayed pay for the same order still counts zero.
  recordOrderCompletedOnce(registry, vuState, { ok: true, operation: 'pay', result: { orderId: 'o-9' } }, tags);
  assert.equal(count(registry), 1);

  // A long soak with more orders than the old 1000-key ring counts every one.
  registry = createMemoryRegistry();
  vuState = {};
  for (let index = 0; index < 1500; index += 1) {
    const id = `order-${index}`;
    recordOrderCompletedOnce(registry, vuState, { ok: true, operation: 'checkout', result: { orderId: id } }, tags);
    vuState.orderId = id;
    recordOrderCompletedOnce(registry, vuState, { ok: true, operation: 'pay', result: {} }, tags);
  }
  assert.equal(count(registry), 1500);

  // A pay with no id and no preceding checkout counts once, tagged missing.
  registry = createMemoryRegistry();
  vuState = {};
  recordOrderCompletedOnce(registry, vuState, { ok: true, operation: 'pay', result: {} }, tags);
  recordOrderCompletedOnce(registry, vuState, { ok: true, operation: 'pay', result: {} }, tags);
  assert.equal(count(registry), 1);
  assert.equal(missing(registry), 1);
});

test('session abandonment records its funnel stage distinctly from reached stages', () => {
  const registry = createMemoryRegistry();
  recordSessionStarted(registry, { platform: 'p', phase: 'x', journey: 'guest_purchase', audience: 'guest' });
  recordFunnelStage(registry, { platform: 'p', phase: 'x', journey: 'guest_purchase', stage: 'browse' });
  recordSessionAbandoned(registry, {
    platform: 'p', phase: 'x', journey: 'guest_purchase', reason: 'step_failed', atOperation: 'cartAdd',
  });
  const funnelCounters = Object.values(registry.snapshot().counters)
    .filter((entry) => entry.name === METRIC_NAMES.FUNNEL_STAGE);
  const reached = funnelCounters.find((entry) => entry.tags.kind === 'reached');
  const abandoned = funnelCounters.find((entry) => entry.tags.kind === 'abandoned');
  assert.equal(reached.tags.stage, 'browse');
  assert.equal(abandoned.tags.stage, 'cart');
  assert.equal(abandoned.tags.abandoned_at, 'cartAdd');
});

// --- Intended arrival, lag and dropped-arrival correction -----------------

test('zero lag leaves the corrected duration equal to the raw duration', () => {
  assert.equal(arrivalLagMs({ actualStartMs: 1000, intendedStartMs: 1000 }), 0);
  assert.equal(arrivalLagMs({ actualStartMs: 900, intendedStartMs: 1000 }), 0);
  assert.equal(correctedDurationMs({ arrivalLagMs: 0, durationMs: 250 }), 250);
  assert.equal(correctedDurationMs({ arrivalLagMs: 500, durationMs: 250 }), 750);
});

test('intended arrivals are monotonic and starvation shows up as lag', () => {
  const index = buildArrivalIndex([2, 2, 2, 2]);
  let previous = -1;
  for (let iteration = 0; iteration < 6; iteration += 1) {
    const intended = intendedArrivalMs(index, iteration, { startMs: 1000 });
    assert.ok(intended >= previous);
    previous = intended;
  }
  // Arrival #4 is intended in second 1; starting at 5s is starvation.
  const intended = intendedArrivalMs(index, 3, { startMs: 0 });
  const lag = arrivalLagMs({ actualStartMs: 5000, intendedStartMs: intended });
  assert.ok(lag > 0);
  assert.ok(lag >= 3000);
});

test('schedule deficit is a non-negative backlog', () => {
  assert.equal(scheduleDeficit({ offeredRps: 5, startedRps: 3 }), 2);
  assert.equal(scheduleDeficit({ offeredRps: 3, startedRps: 5 }), 0);
  assert.equal(scheduleDeficit({}), 0);
});

test('dropped arrivals produce a corrected p95 at least as large as raw', () => {
  const raw = { count: 100, p50: 10, p95: 200, p99: 400, max: 1000 };
  const corrected = correctDroppedArrivals({ raw, dropped: 50 });
  assert.ok(corrected.correctedMax.p95 >= raw.p95);
  assert.ok(corrected.correctedMax.p99 >= raw.p99);
  assert.ok(corrected.correctedWindowP95.p95 >= raw.p95);
  // The raw numbers are preserved, never replaced.
  assert.deepEqual(corrected.raw, { p95: raw.p95, p99: raw.p99 });
  assert.equal(corrected.dropped, 50);
  assert.ok(corrected.fraction > 0.3);
});

test('no drops makes the correction an identity', () => {
  const raw = { count: 100, p50: 10, p95: 200, p99: 400, max: 1000 };
  const corrected = correctDroppedArrivals({ raw, dropped: 0 });
  assert.equal(corrected.correctedMax.p95, raw.p95);
  assert.equal(corrected.correctedMax.p99, raw.p99);
  assert.equal(corrected.correctedMax.method, 'identity');
  assert.equal(corrected.fraction, 0);
});

test('arrival metrics are recorded with bounded tags', () => {
  const registry = createMemoryRegistry();
  recordArrivalLag(registry, { platform: 'p', phase: 'x', lagMs: 120 });
  recordCorrectedDuration(registry, {
    platform: 'p', phase: 'x', family: 'checkout', operation: 'checkout', lagMs: 120, durationMs: 80,
  });
  recordScheduleDeficit(registry, { platform: 'p', phase: 'x', second: 3, offeredRps: 5, startedRps: 2 });
  const snapshot = registry.snapshot();
  const trendNames = Object.values(snapshot.trends).map((entry) => entry.name);
  assert.ok(trendNames.includes(METRIC_NAMES.ARRIVAL_LAG));
  assert.ok(trendNames.includes(METRIC_NAMES.CORRECTED_DURATION));
  const corrected = Object.values(snapshot.trends).find((entry) => entry.name === METRIC_NAMES.CORRECTED_DURATION);
  assert.equal(corrected.max, 200);
  const deficit = Object.values(snapshot.gauges).find((entry) => entry.name === METRIC_NAMES.SCHEDULE_DEFICIT);
  assert.equal(deficit.value, 3);
  for (const entry of Object.values(snapshot.trends)) {
    assert.equal(entry.tags.order_id, undefined);
    assert.equal(entry.tags.dispatch_id, undefined);
  }
});

