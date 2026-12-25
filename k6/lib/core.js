// Shared k6 runtime: config, request wrapper with outcome classification, samplers.
import http from 'k6/http';
import { Counter, Trend } from 'k6/metrics';
import { SharedArray } from 'k6/data';

export const CFG = JSON.parse(open(__ENV.BENCH_JSON || '/bench/run/bench.json'));
export const CALIB = __ENV.CALIBRATION ? JSON.parse(open(__ENV.CALIBRATION)) : {};
// Handles are split: big lists live in SharedArrays (one shared copy; each [i] access parses ONE element),
// small parts are parsed once per VU. Reading a whole SharedArray element per call burns the load generator's CPU.
let _raw = null; const raw = () => _raw || (_raw = JSON.parse(open(__ENV.HANDLES || '/bench/run/handles.json')));
const BIG = ['products', 'customers', 'admin_pool_variants', 'search_terms'];
const _big = {}; for (const k of BIG) _big[k] = new SharedArray('h_' + k, () => raw()[k] || []);
const _small = new SharedArray('h_small', () => { const o = {}; for (const [k, v] of Object.entries(raw())) if (!BIG.includes(k)) o[k] = v; return [o]; });
let _hc = null;
export const H = () => { if (!_hc) { _hc = Object.assign({}, _small[0], _big); } return _hc; };
export const BASE = __ENV.BASE_URL || 'http://127.0.0.1:8080';
export const GW = __ENV.GATEWAY_URL || 'http://127.0.0.1:9099';
export const TIMEOUT = `${(CFG.loadgen && CFG.loadgen.client_timeout_s) || 10}s`;

export const outcomes = new Counter('outcomes');            // tags: bucket, cls, svc, outcome
export const latency = new Trend('lat', true);              // tags: bucket, cls, svc, outcome
export const ordersCreated = new Counter('orders_created');
export const ordersPaid = new Counter('orders_paid');
// requests one journey made (one point per iteration, tag bucket): the report's mix gate needs their spread, not only
// their mean, because a bucket whose journeys vary in size (admin: 1 or 100 requests) is noisier than its mean suggests
export const journeyRequests = new Trend('journey_requests');
let _jn = 0, _jop = null;
// a journey with kinds of very different size (admin: a 1-request order list or a 20-request batch) names its kind, so
// calibration can weigh each kind's size by how often it is chosen instead of by the few journeys one probe completes
// counted when the kind is chosen, so kinds whose journeys outlast a step under overload are not under-counted
export const journeyOps = new Counter('journey_ops');
let _jb = null;
export function journeyOp(op) { _jop = op; journeyOps.add(1, { bucket: _jb, op }); }
export function journey(bucket, fn) { return (...a) => { _jn = 0; _jop = null; _jb = bucket; try { return fn(...a); } finally { journeyRequests.add(_jn, _jop ? { bucket, op: _jop } : { bucket }); } }; }

const LEAK = /Traceback \(most recent call last\)|\bat [\w.<>]+ \(?\/[^)]+\.(?:js|ts):\d+|SQLSTATE|syntax error at or near|PHP (?:Fatal|Warning|Notice)|Stack trace:|django\.db\.|QueryFailedError|psycopg/;

// Pure: decide the outcome of one response. Exported for unit tests.
export function classify({ status, errorCode, headers = {}, body = '' }, { bucket, expect = [], bodyError = null }) {
  // k6 sets error_code 1400-1599 for plain HTTP 4xx/5xx; only other codes are network errors or timeouts
  if (!status || (errorCode && !(errorCode >= 1400 && errorCode < 1600))) return 'fail';
  const retry = headers['Retry-After'] || headers['retry-after'];
  if (status === 429 || (status === 503 && retry !== undefined)) return 'shed';
  if (bucket === 'fuzz' && LEAK.test(body || '')) return 'fail_leak';
  // a 5xx on hostile input with no internals in the body is an unhandled error, not a leak: Table D counts them apart
  if (status >= 500) return bucket === 'fuzz' ? 'fail_500' : 'fail';
  // fuzz: any 4xx is the correct answer. Elsewhere a 4xx the adapter did not declare is a functional error, reported on
  // its own (fail_4xx); the spec's true-failure rate stays 5xx + timeouts + network errors + dropped iterations.
  if (status >= 400) return bucket === 'fuzz' || expect.includes(status) || expect.includes('4xx') ? 'rejected' : 'fail_4xx';
  if (bodyError) return expect.includes('body') || bucket === 'fuzz' ? 'rejected' : 'fail_4xx';   // GraphQL errors / ErrorResult on a 200
  return 'ok';
}

let _adapter = null;
export function bindAdapter(a) { _adapter = a; }
let _bucket = 'none';
export function setBucket(b) { _bucket = b; }

// call(): every engine request goes through here. opts: {cls, svc, headers, expect, json(bool), bucket}
export function call(method, url, body, opts = {}) {
  const bucket = opts.bucket || _bucket, svc = opts.svc || 'internal', cls = opts.cls || 'unknown';
  const headers = Object.assign({ 'Content-Type': 'application/json', 'X-Forwarded-For': xff() }, opts.headers || {});
  const payload = body === null || body === undefined ? null : (typeof body === 'string' ? body : JSON.stringify(body));
  const tags = { bucket, cls, svc };
  const res = http.request(method, url.startsWith('http') ? url : BASE + url, payload, { headers, tags, timeout: opts.timeout || TIMEOUT, redirects: 0 });
  let json = null;
  if (res.body && opts.json !== false) { try { json = JSON.parse(res.body); } catch (e) { json = null; } }
  const be = _adapter && _adapter.bodyError && json ? _adapter.bodyError(json, res) : null;
  const outcome = classify({ status: res.status, errorCode: res.error_code, headers: res.headers, body: res.body }, { bucket, expect: opts.expect || [], bodyError: be });
  const t = { bucket, cls, svc, outcome };
  outcomes.add(1, t); _jn += 1;
  latency.add(res.timings.duration, t);
  if (outcome !== 'ok' && __ENV.DEBUG) console.warn(`[${outcome}] ${cls} ${method} ${url} -> ${res.status} ${String(res.body).slice(0, 300)}`);
  return { res, json, outcome, ok: outcome === 'ok', bodyError: be };
}

// --- samplers (deterministic per VU+iteration when SEED set) ---
let _s = (Number(__ENV.SEED || 42) ^ ((__VU || 0) * 2654435761)) >>> 0;
export function rnd() { _s = (_s + 0x6d2b79f5) >>> 0; let t = _s; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }
export function pick(a) { return a[Math.floor(rnd() * a.length)]; }
export function chance(p) { return rnd() < p; }
export function zipfSampler(n, s) {
  const cum = new Float64Array(n); let t = 0;
  for (let k = 0; k < n; k++) { t += 1 / Math.pow(k + 1, s); cum[k] = t; }
  return () => { const u = rnd() * t; let lo = 0, hi = n - 1; while (lo < hi) { const m = (lo + hi) >> 1; if (cum[m] < u) lo = m + 1; else hi = m; } return lo; };
}
// 10.64.0.0/12 pool: one stable address per VU, so per-IP limits see many shoppers, as in production
export function xff() { const v = (__VU || 1) * 7919; return `10.${64 + ((v >> 16) & 15)}.${(v >> 8) & 255}.${(v & 255) || 1}`; }
export function uid() { return `${__VU}-${typeof __ITER === "undefined" ? "s" : __ITER}-${Date.now()}-${Math.floor(rnd() * 1e9)}`; }
