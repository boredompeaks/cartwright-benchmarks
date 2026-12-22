'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const { createGateway } = require('../lib/gateway');
const { canonicalJson, faultFor, sampleLatencyMs } = require('../lib/determinism');

const FAST_ENV = {
  MOCK_LATENCY_P50_MS: '0',
  MOCK_LATENCY_P95_MS: '0',
  MOCK_TIMEOUT_MIN_MS: '0',
  MOCK_TIMEOUT_MAX_MS: '0',
  MOCK_DUPLICATE_DELAY_MIN_MS: '5',
  MOCK_DUPLICATE_DELAY_MAX_MS: '5',
};

async function start(t, env = {}) {
  const gateway = createGateway({ env: { ...FAST_ENV, ...env } });
  await new Promise((resolve) => gateway.server.listen(0, '127.0.0.1', resolve));
  const { port } = gateway.server.address();
  t.after(async () => {
    await gateway.close();
  });
  return { gateway, base: `http://127.0.0.1:${port}` };
}

async function call(base, method, path, { body, rawBody, headers } = {}) {
  const init = { method, headers: { ...(headers || {}) } };
  if (rawBody !== undefined) {
    init.body = rawBody;
    init.headers['content-type'] = init.headers['content-type'] || 'application/json';
  } else if (body !== undefined) {
    init.body = JSON.stringify(body);
    init.headers['content-type'] = 'application/json';
  }
  const res = await fetch(base + path, init);
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

function createBody(overrides = {}) {
  return {
    amount_minor: 6899,
    currency: 'INR',
    order_ref: 'order_bench_1',
    idempotency_key: 'idem-1',
    ...overrides,
  };
}

function findOrderRef(predicate, prefix = 'order') {
  for (let i = 0; i < 100000; i += 1) {
    const ref = `${prefix}_${i}`;
    if (predicate(faultFor(ref, 1, { rate: 1, seed: '42' }))) return ref;
  }
  throw new Error('no order_ref found for predicate');
}

function verifyEventSignature(event, secret = 'mock-gateway-secret') {
  const { signature, ...payload } = event;
  const expected = crypto
    .createHmac('sha256', secret)
    .update(canonicalJson(payload))
    .digest('hex');
  assert.equal(signature, expected, 'event signature must match HMAC of canonical JSON');
}

test('health endpoint and unknown route', async (t) => {
  const { base } = await start(t);
  const health = await call(base, 'GET', '/health');
  assert.equal(health.status, 200);
  assert.deepEqual(health.body, { status: 'ok' });

  const missing = await call(base, 'GET', '/nope');
  assert.equal(missing.status, 404);
  assert.equal(missing.body.error.code, 'not_found');
});

test('create validates input and is idempotent', async (t) => {
  const { base } = await start(t);

  for (const [label, body] of [
    ['amount', createBody({ amount_minor: 0 })],
    ['currency', createBody({ currency: '  ' })],
    ['order_ref', createBody({ order_ref: '' })],
  ]) {
    const res = await call(base, 'POST', '/v1/intents', { body });
    assert.equal(res.status, 400, `${label} should be rejected`);
    assert.match(res.body.error.code, /^invalid_/);
  }

  const noKey = createBody();
  delete noKey.idempotency_key;
  const missingKey = await call(base, 'POST', '/v1/intents', { body: noKey });
  assert.equal(missingKey.status, 400);
  assert.equal(missingKey.body.error.code, 'missing_idempotency_key');

  const badJson = await call(base, 'POST', '/v1/intents', { rawBody: '{' });
  assert.equal(badJson.status, 400);
  assert.equal(badJson.body.error.code, 'invalid_json');

  const first = await call(base, 'POST', '/v1/intents', { body: createBody() });
  assert.equal(first.status, 201);
  assert.match(first.body.id, /^pi_/);
  assert.equal(first.body.status, 'requires_payment');
  assert.equal(first.body.amount_minor, 6899);
  assert.equal(first.body.currency, 'INR');

  const second = await call(base, 'POST', '/v1/intents', { body: createBody() });
  assert.deepEqual(second.body, first.body);

  const events = await call(base, 'GET', '/v1/events?since=0');
  assert.equal(events.body.events.length, 1);
  assert.equal(events.body.events[0].type, 'intent.created');
  assert.equal(events.body.events[0].payment_id, null);
  verifyEventSignature(events.body.events[0]);
});

test('idempotency header works without a body key', async (t) => {
  const { base } = await start(t);
  const body = createBody();
  delete body.idempotency_key;
  const res = await call(base, 'POST', '/v1/intents', {
    body,
    headers: { 'Idempotency-Key': 'header-key' },
  });
  assert.equal(res.status, 201);
  assert.equal(res.body.idempotency_key, 'header-key');
});

test('confirm is idempotent and never double-captures', async (t) => {
  const { gateway, base } = await start(t);
  const created = await call(base, 'POST', '/v1/intents', { body: createBody() });
  const id = created.body.id;

  const confirm = (key) =>
    call(base, 'POST', `/v1/intents/${id}/confirm`, {
      body: { idempotency_key: key, payment_ref: 'pref-1' },
    });

  const first = await confirm('pay-key-1');
  assert.equal(first.status, 200);
  assert.equal(first.body.status, 'succeeded');
  assert.match(first.body.payment_id, /^pay_/);
  assert.equal(first.body.duplicate, false);

  const replay = await confirm('pay-key-1');
  assert.deepEqual(replay.body, first.body);

  const otherKey = await confirm('pay-key-2');
  assert.equal(otherKey.status, 200);
  assert.equal(otherKey.body.payment_id, first.body.payment_id);
  assert.equal(otherKey.body.duplicate, true);

  const events = await call(base, 'GET', '/v1/events?since=0');
  const captured = events.body.events.filter((event) => event.type === 'payment.captured');
  assert.equal(captured.length, 1, 'exactly one capture event');
  verifyEventSignature(captured[0]);

  const intent = gateway.state.intents.get(id);
  assert.equal(intent.captured_amount_minor, 6899);
  assert.equal(gateway.state.stats.captures, 1);

  const fetched = await call(base, 'GET', `/v1/intents/${id}`);
  assert.equal(fetched.status, 200);
  assert.equal(fetched.body.status, 'succeeded');
  assert.equal(fetched.body.payment_id, first.body.payment_id);

  const missingKey = await call(base, 'POST', `/v1/intents/${id}/confirm`, { body: {} });
  assert.equal(missingKey.status, 400);

  const unknown = await call(base, 'POST', '/v1/intents/pi_nope/confirm', {
    body: { idempotency_key: 'x' },
  });
  assert.equal(unknown.status, 404);
});

test('fault schedule is deterministic for the same order_ref and attempt', () => {
  for (const ref of ['a', 'b', 'c', 'order_42']) {
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      const one = faultFor(ref, attempt, { rate: 0.03, seed: '42' });
      const two = faultFor(ref, attempt, { rate: 0.03, seed: '42' });
      assert.equal(one, two);
    }
  }
  assert.equal(faultFor('anything', 1, { rate: 0, seed: '42' }), null);
  assert.ok(faultFor('anything', 1, { rate: 1, seed: '42' }));
});

test('injected http_500 is deterministic and counted', async (t) => {
  const orderRef = findOrderRef((cls) => cls === 'http_500');
  const { base } = await start(t, { MOCK_FAULT_RATE: '1' });
  const created = await call(base, 'POST', '/v1/intents', {
    body: createBody({ order_ref: orderRef, idempotency_key: 'k-500' }),
  });
  const res = await call(base, 'POST', `/v1/intents/${created.body.id}/confirm`, {
    body: { idempotency_key: 'c-500' },
  });
  assert.equal(res.status, 500);
  assert.equal(res.body.error.code, 'injected_http_500');

  const stats = await call(base, 'GET', '/v1/stats');
  assert.equal(stats.body.faults.by_class.http_500, 1);
  assert.equal(stats.body.faults.scheduled, 1);
});

test('injected timeout_504 sleeps the configured bound then returns 504', async (t) => {
  const orderRef = findOrderRef((cls) => cls === 'timeout_504');
  const { base } = await start(t, {
    MOCK_FAULT_RATE: '1',
    MOCK_TIMEOUT_MIN_MS: '0',
    MOCK_TIMEOUT_MAX_MS: '0',
  });
  const created = await call(base, 'POST', '/v1/intents', {
    body: createBody({ order_ref: orderRef, idempotency_key: 'k-504' }),
  });
  const started = Date.now();
  const res = await call(base, 'POST', `/v1/intents/${created.body.id}/confirm`, {
    body: { idempotency_key: 'c-504' },
  });
  const elapsed = Date.now() - started;
  assert.equal(res.status, 504);
  assert.equal(res.body.error.code, 'injected_timeout_504');
  assert.ok(elapsed < 1000, `expected fast timeout with env 0, took ${elapsed}ms`);

  const stats = await call(base, 'GET', '/v1/stats');
  assert.equal(stats.body.faults.by_class.timeout_504, 1);
});

test('delayed_duplicate succeeds and queues a duplicate event', async (t) => {
  const orderRef = findOrderRef((cls) => cls === 'delayed_duplicate');
  const { base } = await start(t, { MOCK_FAULT_RATE: '1' });
  const created = await call(base, 'POST', '/v1/intents', {
    body: createBody({ order_ref: orderRef, idempotency_key: 'k-dup' }),
  });
  const res = await call(base, 'POST', `/v1/intents/${created.body.id}/confirm`, {
    body: { idempotency_key: 'c-dup' },
  });
  assert.equal(res.status, 200);
  assert.equal(res.body.status, 'succeeded');

  let events = await call(base, 'GET', '/v1/events?since=0');
  let captured = events.body.events.filter((event) => event.type === 'payment.captured');
  assert.equal(captured.length, 1);

  await new Promise((resolve) => setTimeout(resolve, 60));

  events = await call(base, 'GET', '/v1/events?since=0');
  captured = events.body.events.filter((event) => event.type === 'payment.captured');
  assert.equal(captured.length, 2, 'duplicate event must be delivered later');
  assert.equal(captured[1].duplicate_of, captured[0].event_id);
  assert.equal(captured[1].payment_id, captured[0].payment_id);
  verifyEventSignature(captured[1]);
});

test('latency sampling is deterministic and bounded', () => {
  const config = { p50: 120, p95: 350, max: 1000 };
  assert.equal(
    sampleLatencyMs('order|idem', config, 'seed'),
    sampleLatencyMs('order|idem', config, 'seed'),
  );

  const values = [];
  for (let i = 0; i < 3000; i += 1) {
    const value = sampleLatencyMs(`o${i}|k${i}`, config, 'seed');
    assert.ok(Number.isInteger(value));
    assert.ok(value >= 0 && value <= 1000, `latency ${value} outside bounds`);
    values.push(value);
  }
  values.sort((a, b) => a - b);
  const median = values[Math.floor(values.length * 0.5)];
  const p95 = values[Math.floor(values.length * 0.95)];
  assert.ok(median >= 80 && median <= 170, `median ${median} should be near 120`);
  assert.ok(p95 >= 250 && p95 <= 470, `p95 ${p95} should be near 350`);

  assert.equal(sampleLatencyMs('x', { p50: 0, p95: 0, max: 0 }, 'seed'), 0);
  assert.equal(sampleLatencyMs('x', { p50: 120, p95: 350, max: 0 }, 'seed'), 0);
});

test('events support since cursors and reject bad cursors', async (t) => {
  const { base } = await start(t);
  for (let i = 1; i <= 3; i += 1) {
    await call(base, 'POST', '/v1/intents', {
      body: createBody({ order_ref: `order_${i}`, idempotency_key: `idem_${i}` }),
    });
  }

  const all = await call(base, 'GET', '/v1/events?since=0');
  assert.equal(all.body.events.length, 3);
  assert.deepEqual(
    all.body.events.map((event) => event.seq),
    [1, 2, 3],
  );
  assert.equal(all.body.next_cursor, 3);

  const after = await call(base, 'GET', '/v1/events?since=2');
  assert.equal(after.body.events.length, 1);
  assert.equal(after.body.events[0].seq, 3);

  const bad = await call(base, 'GET', '/v1/events?since=-1');
  assert.equal(bad.status, 400);
  assert.equal(bad.body.error.code, 'invalid_since');
});

test('admin reset clears intents, events and counters', async (t) => {
  const { gateway, base } = await start(t);
  const created = await call(base, 'POST', '/v1/intents', { body: createBody() });
  await call(base, 'POST', `/v1/intents/${created.body.id}/confirm`, {
    body: { idempotency_key: 'confirm-1' },
  });
  assert.equal(gateway.state.intents.size, 1);

  const reset = await call(base, 'POST', '/v1/admin/reset');
  assert.equal(reset.status, 200);
  assert.equal(reset.body.status, 'ok');
  assert.equal(gateway.state.intents.size, 0);

  const fetched = await call(base, 'GET', `/v1/intents/${created.body.id}`);
  assert.equal(fetched.status, 404);

  const events = await call(base, 'GET', '/v1/events?since=0');
  assert.deepEqual(events.body.events, []);
  assert.equal(events.body.next_cursor, 0);

  const stats = await call(base, 'GET', '/v1/stats');
  assert.equal(stats.body.captures, 0);
  assert.equal(stats.body.events.emitted, 0);
  assert.equal(stats.body.faults.scheduled, 0);

  const recreated = await call(base, 'POST', '/v1/intents', { body: createBody() });
  assert.equal(recreated.status, 201);
});

test('refund is idempotent and validates the refundable amount', async (t) => {
  const { base } = await start(t);
  const created = await call(base, 'POST', '/v1/intents', { body: createBody() });
  const id = created.body.id;

  const early = await call(base, 'POST', `/v1/intents/${id}/refund`, {
    body: { amount_minor: 100, idempotency_key: 'r-early' },
  });
  assert.equal(early.status, 409);
  assert.equal(early.body.error.code, 'intent_not_captured');

  await call(base, 'POST', `/v1/intents/${id}/confirm`, {
    body: { idempotency_key: 'confirm-1' },
  });

  const refund = (amount, key) =>
    call(base, 'POST', `/v1/intents/${id}/refund`, {
      body: { amount_minor: amount, idempotency_key: key },
    });

  const partial = await refund(100, 'r-1');
  assert.equal(partial.status, 200);
  assert.equal(partial.body.status, 'partially_refunded');
  assert.match(partial.body.refund_id, /^re_/);

  const replay = await refund(100, 'r-1');
  assert.deepEqual(replay.body, partial.body);

  const rest = await refund(6799, 'r-2');
  assert.equal(rest.status, 200);
  assert.equal(rest.body.status, 'refunded');

  const over = await refund(1, 'r-3');
  assert.equal(over.status, 400);
  assert.equal(over.body.error.code, 'refund_exceeds_captured');

  const events = await call(base, 'GET', '/v1/events?since=0');
  const refunded = events.body.events.filter((event) => event.type === 'payment.refunded');
  assert.equal(refunded.length, 2);
  verifyEventSignature(refunded[0]);
});
