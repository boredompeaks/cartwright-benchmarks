'use strict';
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const { createGateway, sign, verify, prng, lognormalMs, FAULTS } = require('../gateway');

const noSleep = () => Promise.resolve();
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

test('fault sequence is deterministic and ~3%', async () => {
  const run = async () => {
    const g = createGateway({ sleep: noSleep, post: async () => 200, config: { seed: 42 } });
    const f = [];
    for (let i = 0; i < 20000; i++) { const [, it] = await g.route('POST', '/v1/intents', { amount_minor: 100, currency: 'INR', reference: 'r' + i }, {}); f.push(g.state().intents.get(it.id).fault); }
    g.reset(); return f;
  };
  const a = await run(), b = await run();
  assert.deepStrictEqual(a, b);
  const rate = a.filter(Boolean).length / a.length;
  assert.ok(rate > 0.025 && rate < 0.035, 'rate ' + rate);
  for (const k of FAULTS) assert.ok(a.includes(k), 'fault ' + k + ' never drawn');
});

test('latency profile matches p50 120 / p95 350', () => {
  const xs = []; for (let i = 0; i < 50000; i++) xs.push(lognormalMs(120, 350, prng(1, i, 0), prng(1, i, 1)));
  xs.sort((x, y) => x - y);
  const q = (p) => xs[Math.floor(p * xs.length)];
  assert.ok(Math.abs(q(0.5) - 120) < 6, 'p50 ' + q(0.5));
  assert.ok(Math.abs(q(0.95) - 350) < 20, 'p95 ' + q(0.95));
});

test('signature round trip and tamper', () => {
  const body = '{"a":1}', t = Math.floor(Date.now() / 1000);
  const h = sign('s', body, t);
  assert.ok(verify('s', body, h));
  assert.ok(!verify('s', body + ' ', h));
  assert.ok(!verify('x', body, h));
  assert.ok(!verify('s', body, sign('s', body, t - 1000)));
});

test('idempotency key returns the same intent; bad input rejected', async () => {
  const g = createGateway({ sleep: noSleep, post: async () => 200 });
  const [, a] = await g.route('POST', '/v1/intents', { amount_minor: 500, currency: 'INR' }, { 'idempotency-key': 'k1' });
  const [, b] = await g.route('POST', '/v1/intents', { amount_minor: 500, currency: 'INR' }, { 'idempotency-key': 'k1' });
  assert.strictEqual(a.id, b.id);
  assert.strictEqual((await g.route('POST', '/v1/intents', { amount_minor: -1, currency: 'INR' }, {}))[0], 400);
  assert.strictEqual((await g.route('POST', '/v1/intents', { amount_minor: 1, currency: 'inr' }, {}))[0], 400);
});

function forced(fault, extra = {}) {
  const sent = [];
  const g = createGateway({ sleep: noSleep, post: async (url, body, h) => { sent.push({ body: JSON.parse(body), sig: h['x-mock-signature'] }); return extra.status ? extra.status(sent.length) : 200; },
    config: { fault_rate: 1, faults: [fault], bad_sig_resend_ms: 30, client_timeout_ms: 5 } });
  return { g, sent };
}
async function payOne(g) {
  const [, it] = await g.route('POST', '/v1/intents', { amount_minor: 1000, currency: 'INR', reference: 'o1', webhook_url: 'http://x/hook' }, {});
  return it.id;
}

test('http_500: first confirm 500, retry succeeds, one capture', async () => {
  const { g } = forced('http_500');
  const id = await payOne(g);
  assert.strictEqual((await g.route('POST', `/v1/intents/${id}/confirm`, {}, {}))[0], 500);
  assert.strictEqual((await g.route('POST', `/v1/intents/${id}/confirm`, {}, {}))[1].status, 'succeeded');
  await g.route('POST', `/v1/intents/${id}/confirm`, {}, {});
  assert.strictEqual(g.state().intents.get(id).captures, 1);
});

test('duplicate: two identical succeeded events', async () => {
  const { g, sent } = forced('duplicate');
  const id = await payOne(g); await g.route('POST', `/v1/intents/${id}/confirm`, {}, {});
  await wait(2200);
  assert.strictEqual(sent.length, 2);
  assert.strictEqual(sent[0].body.id, sent[1].body.id);
});

test('out_of_order: captured before succeeded', async () => {
  const { g, sent } = forced('out_of_order');
  const id = await payOne(g); await g.route('POST', `/v1/intents/${id}/confirm`, {}, {});
  await wait(700);
  assert.deepStrictEqual(sent.map((s) => s.body.type), ['payment_intent.captured', 'payment_intent.succeeded']);
});

test('bad_signature: first fails verify, resend verifies', async () => {
  const { g, sent } = forced('bad_signature');
  const id = await payOne(g); await g.route('POST', `/v1/intents/${id}/confirm`, {}, {});
  await wait(100);
  assert.strictEqual(sent.length, 2);
  const s = g.state().cfg.secret;
  assert.ok(!verify(s, JSON.stringify(sent[0].body), sent[0].sig));
  assert.ok(verify(s, JSON.stringify(sent[1].body), sent[1].sig));
});

test('timeout: money moves even though client times out', async () => {
  const { g, sent } = forced('timeout');
  const id = await payOne(g);
  const [, r] = await g.route('POST', `/v1/intents/${id}/confirm`, {}, {});
  assert.strictEqual(r.status, 'succeeded');
  await wait(20);
  assert.strictEqual(sent.length, 1);
});

test('webhook retried after receiver 500, over real HTTP', async () => {
  let hits = 0;
  const rx = http.createServer((q, s) => { q.resume(); q.on('end', () => { hits++; s.writeHead(hits === 1 ? 500 : 200); s.end(); }); });
  await new Promise((r) => rx.listen(0, '127.0.0.1', r));
  const g = createGateway({ sleep: noSleep, config: { fault_rate: 0 } });
  const [, it] = await g.route('POST', '/v1/intents', { amount_minor: 1000, currency: 'INR', reference: 'o', webhook_url: `http://127.0.0.1:${rx.address().port}/h` }, {});
  await g.route('POST', `/v1/intents/${it.id}/confirm`, {}, {});
  await wait(1500);
  const d = g.state().deliveries;
  assert.deepStrictEqual(d.map((x) => x.status), [500, 200]);
  g.reset(); rx.close();
});

test('refund cannot exceed capture; redeliver replays', async () => {
  const { g, sent } = forced('none');
  g.reset({ fault_rate: 0 });
  const id = await payOne(g); await g.route('POST', `/v1/intents/${id}/confirm`, {}, {});
  assert.strictEqual((await g.route('POST', `/v1/intents/${id}/refund`, { amount_minor: 2000 }, {}))[0], 400);
  assert.strictEqual((await g.route('POST', `/v1/intents/${id}/refund`, { amount_minor: 400 }, {}))[0], 200);
  const [, r] = await g.route('POST', '/v1/admin/redeliver', { n: 3 }, {});
  assert.strictEqual(r.sent, 3);
  await wait(20);
  assert.ok(sent.length >= 4);
});

test('barrier releases all parties together; late arrivals pass', async () => {
  const g = createGateway({ sleep: noSleep, post: async () => 200 });
  const ps = [1, 2, 3].map(() => g.route('POST', '/v1/barrier/w1', { parties: 3 }, {}));
  const out = await Promise.all(ps);
  assert.ok(out.every(([st, b]) => st === 200 && b.released && b.arrived === 3));
  const [, late] = await g.route('POST', '/v1/barrier/w1', { parties: 3 }, {});
  assert.ok(late.late);
  const [, to] = await g.route('POST', '/v1/barrier/w2', { parties: 5, timeout_ms: 20 }, {});
  assert.ok(to.timed_out);
});

test('redeliver copies of one intent event', async () => {
  const { g, sent } = forced('none'); g.reset({ fault_rate: 0 });
  const id = await payOne(g); await g.route('POST', `/v1/intents/${id}/confirm`, {}, {});
  const [, r] = await g.route('POST', '/v1/admin/redeliver', { intent_id: id, copies: 5 }, {});
  assert.strictEqual(r.sent, 5); await wait(20);
  assert.strictEqual(new Set(sent.map((s) => s.body.id)).size, 1);
  assert.strictEqual(sent.length, 6);
});
