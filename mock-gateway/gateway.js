'use strict';
// Mock payment gateway: Stripe-shaped intents, signed webhooks, seeded fault injection, full event log.
const http = require('http');
const crypto = require('crypto');

const FAULTS = ['timeout', 'http_500', 'duplicate', 'delayed', 'out_of_order', 'bad_signature'];
const RETRY_S = [1, 2, 4, 8, 16, 29]; // cumulative 60 s window
// Payment providers send webhooks from a small published set of addresses, not one. Each delivery names its sender in
// X-Forwarded-For, taken in turn from 12 addresses (TEST-NET-3), so an engine that limits requests per client address
// sees what it would see from a real provider; engines that ignore the client address are unaffected.
const SENDERS = Array.from({ length: 12 }, (_, i) => `203.0.113.${10 + i}`);

// mulberry32 over a 32-bit seed mixed with the sequence number: same seed => same fault sequence for every engine.
function prng(seed, n, salt = 0) {
  let t = (seed ^ Math.imul(n + 1, 0x9e3779b1) ^ Math.imul(salt + 7, 0x85ebca6b)) >>> 0;
  t = (t + 0x6d2b79f5) >>> 0;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}
// lognormal fitted to p50/p95; returns ms
function lognormalMs(p50, p95, u1, u2) {
  if (!p50) return 0;
  const mu = Math.log(p50), sigma = (Math.log(p95) - mu) / 1.6448536;
  const z = Math.sqrt(-2 * Math.log(Math.max(u1, 1e-12))) * Math.cos(2 * Math.PI * u2);
  return Math.exp(mu + sigma * z);
}
function sign(secret, body, t) {
  return 't=' + t + ',v1=' + crypto.createHmac('sha256', secret).update(t + '.' + body).digest('hex');
}
function verify(secret, body, header, toleranceS = 300, now = Math.floor(Date.now() / 1000)) {
  const m = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(header || '');
  if (!m || Math.abs(now - Number(m[1])) > toleranceS) return false;
  const want = sign(secret, body, Number(m[1])).split('v1=')[1];
  return crypto.timingSafeEqual(Buffer.from(want), Buffer.from(m[2]));
}

const PROFILES = { spec: { p50: 120, p95: 350 }, zero: { p50: 0, p95: 0 } };

function createGateway(opts = {}) {
  const sleep = opts.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const post = opts.post || httpPost;
  let S;
  function reset(cfg = {}) {
    if (S) S.timers.forEach(clearTimeout);
    S = {
      cfg: {
        seed: cfg.seed ?? 42, profile: cfg.profile || 'spec', fault_rate: cfg.fault_rate ?? 0.03,
        secret: cfg.secret || process.env.MOCK_WEBHOOK_SECRET || 'bench-webhook-secret',
        client_timeout_ms: cfg.client_timeout_ms ?? 10000, faults: cfg.faults || FAULTS,
        bad_sig_resend_ms: cfg.bad_sig_resend_ms ?? 10000,
      },
      seq: 0, intents: new Map(), byKey: new Map(), events: [], deliveries: [], requests: [], timers: new Set(),
      eventSeq: 0,
    };
    return S.cfg;
  }
  reset(opts.config);
  const later = (ms, fn) => { const t = setTimeout(() => { S.timers.delete(t); fn(); }, ms); S.timers.add(t); return t; };

  function latency(n, salt) {
    const p = PROFILES[S.cfg.profile] || PROFILES.spec;
    return lognormalMs(p.p50, p.p95, prng(S.cfg.seed, n, salt), prng(S.cfg.seed, n, salt + 1));
  }

  function emit(intent, type, { badSig = false, delayMs = 0, repeatAfterMs = null } = {}) {
    const ev = { id: 'evt_' + (++S.eventSeq).toString().padStart(8, '0'), type, created: Date.now(),
      data: { intent_id: intent.id, reference: intent.reference, amount_minor: intent.amount_minor,
        currency: intent.currency, status: intent.status, metadata: intent.metadata } };
    S.events.push({ ...ev, fault: intent.fault, intent_seq: intent.seq, bad_signature: badSig });
    if (intent.webhook_url) later(delayMs, () => deliver(ev, intent.webhook_url, 0, badSig));
    if (intent.webhook_url && repeatAfterMs != null) later(delayMs + repeatAfterMs, () => deliver(ev, intent.webhook_url, 0, false));
    return ev;
  }

  async function deliver(ev, url, attempt, badSig, replay = false) {
    const body = JSON.stringify(ev);
    const t = Math.floor(Date.now() / 1000);
    const sig = badSig ? 't=' + t + ',v1=' + '0'.repeat(64) : sign(S.cfg.secret, body, t);
    const started = Date.now();
    let status = 0, error = null, retryAfter = null;
    const sender = SENDERS[(S.sent = (S.sent || 0) + 1) % SENDERS.length];
    try {
      const r = await post(url, body, { 'content-type': 'application/json', 'x-mock-signature': sig, 'x-mock-event-id': ev.id, 'x-forwarded-for': sender });
      if (typeof r === 'number') status = r; else { status = r.status; retryAfter = r.retry_after ?? null; }
    } catch (e) { error = String(e.code || e.message || e); }
    // retry_after is recorded so a refusal under load (429, or 503 with Retry-After) is counted as shed, not failure.
    // Retries keep the fixed provider schedule (RETRY_S): providers do not honour Retry-After on webhooks.
    S.deliveries.push({ event_id: ev.id, type: ev.type, intent_id: ev.data.intent_id, attempt, status, error,
      retry_after: retryAfter, bad_signature: badSig, replay, ms: Date.now() - started, at: started });
    const ok = status >= 200 && status < 300;
    if (!ok && !badSig && attempt < RETRY_S.length) later(RETRY_S[attempt] * 1000, () => deliver(ev, url, attempt + 1, false, replay));
  }

  function settle(intent) {
    if (intent.status === 'succeeded') return;
    intent.status = 'succeeded'; intent.captured_minor = intent.amount_minor; intent.captures += 1;
    const f = intent.fault;
    if (f === 'duplicate') emit(intent, 'payment_intent.succeeded', { repeatAfterMs: 50 + Math.floor(prng(S.cfg.seed, intent.seq, 9) * 1950) });
    else if (f === 'delayed') emit(intent, 'payment_intent.succeeded', { delayMs: 2000 + Math.floor(prng(S.cfg.seed, intent.seq, 9) * 3000) });
    else if (f === 'out_of_order') { emit(intent, 'payment_intent.captured'); emit(intent, 'payment_intent.succeeded', { delayMs: 500 }); }
    else if (f === 'bad_signature') { emit(intent, 'payment_intent.succeeded', { badSig: true }); emit(intent, 'payment_intent.succeeded', { delayMs: S.cfg.bad_sig_resend_ms }); }
    else emit(intent, 'payment_intent.succeeded');
  }

  const pub = (i) => ({ id: i.id, object: 'payment_intent', amount_minor: i.amount_minor, currency: i.currency,
    reference: i.reference, status: i.status, client_secret: i.id + '_secret', captured_minor: i.captured_minor,
    metadata: i.metadata, created: i.created });

  async function createIntent(body, idemKey) {
    if (!Number.isInteger(body.amount_minor) || body.amount_minor <= 0) return [400, { error: { code: 'invalid_amount' } }];
    if (!/^[A-Z]{3}$/.test(body.currency || '')) return [400, { error: { code: 'invalid_currency' } }];
    if (idemKey && S.byKey.has(idemKey)) return [200, pub(S.intents.get(S.byKey.get(idemKey)))];
    const seq = ++S.seq;
    const faulty = prng(S.cfg.seed, seq, 1) < S.cfg.fault_rate;
    const fault = faulty ? S.cfg.faults[Math.floor(prng(S.cfg.seed, seq, 2) * S.cfg.faults.length)] : null;
    const id = 'pi_' + seq.toString().padStart(8, '0');
    const it = { id, seq, fault, amount_minor: body.amount_minor, currency: body.currency, reference: String(body.reference || ''),
      webhook_url: body.webhook_url || null, metadata: body.metadata || {}, status: 'requires_confirmation',
      captured_minor: 0, captures: 0, confirms: 0, created: Date.now(), refunded_minor: 0 };
    S.intents.set(id, it); if (idemKey) S.byKey.set(idemKey, id);
    await sleep(latency(seq, 3));
    return [200, pub(it)];
  }

  async function confirm(it) {
    it.confirms += 1;
    await sleep(latency(it.seq, 5));
    if (it.status === 'succeeded') return [200, pub(it)];       // idempotent
    if (it.fault === 'http_500' && it.confirms === 1) return [500, { error: { code: 'gateway_error' } }];
    if (it.fault === 'timeout' && it.confirms === 1) {
      settle(it);                                                 // money moves; client never hears
      await sleep(S.cfg.client_timeout_ms + 2000);
      return [200, pub(it)];
    }
    settle(it);
    return [200, pub(it)];
  }

  async function route(method, path, body, headers) {
    if (method === 'GET' && path === '/health') return [200, { ok: true }];
    if (method === 'POST' && path === '/v1/admin/reset') return [200, { config: reset(body) }];
    if (method === 'GET' && path === '/v1/stats') return [200, stats()];
    if (method === 'GET' && path === '/v1/events') return [200, { events: S.events, deliveries: S.deliveries, intents: [...S.intents.values()].map((i) => ({ ...pub(i), seq: i.seq, fault: i.fault, captures: i.captures, confirms: i.confirms })) }];
    if (method === 'POST' && path === '/v1/admin/redeliver') return [200, redeliver(body)];
    if (method === 'POST' && path === '/v1/intents') return createIntent(body, headers['idempotency-key']);
    const b = /^\/v1\/barrier\/([\w-]+)$/.exec(path);
    if (b && method === 'POST') return barrier(b[1], Number(body.parties || 1), Number(body.timeout_ms || 120000));
    const m = /^\/v1\/intents\/([^/]+)(?:\/(confirm|capture|refund))?$/.exec(path);
    if (m) {
      const it = S.intents.get(m[1]);
      if (!it) return [404, { error: { code: 'no_such_intent' } }];
      if (!m[2] && method === 'GET') return [200, pub(it)];
      if (m[2] === 'confirm' && method === 'POST') return confirm(it);
      if (m[2] === 'capture' && method === 'POST') {           // manual capture path; auto-captured intents answer idempotently
        if (it.status !== 'succeeded') return [409, { error: { code: 'not_confirmed' } }];
        it.capture_calls = (it.capture_calls || 0) + 1; return [200, pub(it)];
      }
      if (m[2] === 'refund' && method === 'POST') {
        const amt = body.amount_minor ?? it.captured_minor - it.refunded_minor;
        if (amt <= 0 || amt > it.captured_minor - it.refunded_minor) return [400, { error: { code: 'invalid_refund' } }];
        it.refunded_minor += amt; emit(it, 'charge.refunded'); return [200, pub(it)];
      }
    }
    return [404, { error: { code: 'not_found' } }];
  }

  // Webhook bucket: replays the latest succeeded event of a recent intent (a duplicate the engine must ignore).
  function redeliver({ n = 1, intent_id = null, copies = 1 } = {}) {
    if (intent_id) {                                        // race wave: N concurrent copies of one intent's success event
      const e = [...S.events].reverse().find((x) => x.data.intent_id === intent_id && x.type === 'payment_intent.succeeded' && !x.bad_signature);
      const it = S.intents.get(intent_id);
      if (!e || !it || !it.webhook_url) return { sent: 0 };
      const { fault, intent_seq, bad_signature, ...ev } = e;
      for (let k = 0; k < copies; k++) { S.events.push({ ...ev, replay: true, fault: null, intent_seq, bad_signature: false }); later(0, () => deliver(ev, it.webhook_url, 0, false, true)); }
      return { sent: copies };
    }
    const ok = S.events.filter((e) => e.type === 'payment_intent.succeeded' && !e.bad_signature);
    let sent = 0;
    for (let k = 0; k < n && ok.length; k++) {
      const e = ok[ok.length - 1 - (k % Math.min(ok.length, 50))];
      const it = S.intents.get(e.data.intent_id);
      if (!it || !it.webhook_url) continue;
      const { fault, intent_seq, bad_signature, ...ev } = e;
      S.events.push({ ...ev, replay: true, fault: null, intent_seq, bad_signature: false });
      later(0, () => deliver(ev, it.webhook_url, 0, false, true)); sent++;
    }
    return { sent };
  }

  // race-wave barrier: every caller is held until `parties` have arrived, then all are answered at once
  function barrier(name, parties, timeoutMs) {
    S.barriers = S.barriers || new Map();
    let br = S.barriers.get(name);
    if (!br) { br = { waiters: [], released: false }; S.barriers.set(name, br); }
    if (br.released) return Promise.resolve([200, { released: true, late: true }]);
    return new Promise((resolve) => {
      br.waiters.push(resolve);
      if (br.waiters.length >= parties) { br.released = true; if (br.timer) { clearTimeout(br.timer); S.timers.delete(br.timer); } const t = Date.now(); br.waiters.forEach((w) => w([200, { released: true, arrived: br.waiters.length, at: t }])); }
      else if (!br.timer) br.timer = later(timeoutMs, () => { if (!br.released) { br.released = true; br.waiters.forEach((w) => w([200, { released: true, timed_out: true, arrived: br.waiters.length }])); } });
    });
  }

  function stats() {
    const ints = [...S.intents.values()];
    const byFault = {};
    for (const i of ints) { const k = i.fault || 'none'; byFault[k] = (byFault[k] || 0) + 1; }
    const refs = {};
    for (const i of ints) if (i.status === 'succeeded' && i.reference) refs[i.reference] = (refs[i.reference] || 0) + 1;
    return { intents: ints.length, succeeded: ints.filter((i) => i.status === 'succeeded').length, by_fault: byFault,
      events: S.events.length, deliveries: S.deliveries.length,
      delivery_failures: S.deliveries.filter((d) => !(d.status >= 200 && d.status < 300)).length,
      references_charged_more_than_once: Object.values(refs).filter((c) => c > 1).length, config: S.cfg };
  }

  const server = http.createServer((req, res) => {
    const chunks = []; let size = 0;
    req.on('data', (c) => { size += c.length; if (size > 1e6) req.destroy(); else chunks.push(c); });
    req.on('end', async () => {
      let body = {};
      try { body = chunks.length ? JSON.parse(Buffer.concat(chunks)) : {}; }
      catch { return send(res, 400, { error: { code: 'invalid_json' } }); }
      const url = new URL(req.url, 'http://x');
      const t0 = Date.now();
      try {
        const [st, out] = await route(req.method, url.pathname, body, req.headers);
        if (url.pathname.startsWith('/v1/intents')) S.requests.push({ m: req.method, p: url.pathname.replace(/pi_\d+/, ':id'), st, ms: Date.now() - t0 });
        send(res, st, out);
      } catch (e) { send(res, 500, { error: { code: 'internal', message: String(e) } }); }
    });
  });
  return { server, reset, route, stats, state: () => S };
}

function send(res, st, obj) {
  if (res.headersSent || res.destroyed) return;
  const b = JSON.stringify(obj);
  res.writeHead(st, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(b) }); res.end(b);
}
function httpPost(url, body, headers) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const r = http.request({ hostname: u.hostname, port: u.port || 80, path: u.pathname + u.search, method: 'POST',
      headers: { ...headers, 'content-length': Buffer.byteLength(body) }, timeout: 10000 }, (res) => { res.resume(); res.on('end', () => resolve({ status: res.statusCode, retry_after: res.headers['retry-after'] ?? null })); });
    r.on('timeout', () => r.destroy(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' })));
    r.on('error', reject); r.end(body);
  });
}

module.exports = { createGateway, sign, verify, prng, lognormalMs, FAULTS, RETRY_S };
if (require.main === module) {
  const g = createGateway();
  const port = Number(process.env.PORT || 9099);
  g.server.listen(port, process.env.HOST || '0.0.0.0', () => console.log('[mock-gateway] listening on', port));
}
