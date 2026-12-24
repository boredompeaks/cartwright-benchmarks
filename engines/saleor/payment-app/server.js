'use strict';
// Saleor payment app for the benchmark gateway (Transactions API), no dependencies.
//  Saleor -> POST /saleor  TRANSACTION_INITIALIZE_SESSION: create a gateway intent (server-side), answer CHARGE_ACTION_REQUIRED
//                          TRANSACTION_PROCESS_SESSION: read the intent; succeeded -> CHARGE_SUCCESS, else stay pending
//  gateway -> POST /gateway  signed webhook: verify, then transactionEventReport CHARGE_SUCCESS (Saleor dedupes on pspReference)
// Sync webhooks from Saleor arrive over loopback on the SUT host; their JWS signature is not checked (noted in engine.yaml).
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const SALEOR = process.env.SALEOR_API_URL || 'http://127.0.0.1:8000/graphql/';
const GW = process.env.GATEWAY_URL || 'http://127.0.0.1:9099';
const SELF = process.env.APP_PUBLIC_URL || 'http://127.0.0.1:3001';
const SECRET = process.env.MOCK_WEBHOOK_SECRET || 'bench-webhook-secret';
let TOKEN = null;
const token = () => TOKEN || (TOKEN = fs.readFileSync(process.env.APP_TOKEN_FILE || '/state/app_token', 'utf8').trim());
const agent = new http.Agent({ keepAlive: true, maxSockets: 256 });

function verify(body, header) {
  const m = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(header || '');
  if (!m || Math.abs(Date.now() / 1000 - Number(m[1])) > 300) return false;
  const want = crypto.createHmac('sha256', SECRET).update(m[1] + '.' + body).digest('hex');
  return crypto.timingSafeEqual(Buffer.from(want), Buffer.from(m[2]));
}
function req(url, method, body, headers = {}) {
  return new Promise((resolve) => {
    const u = new URL(url); const b = body ? JSON.stringify(body) : null;
    const r = http.request({ hostname: u.hostname, port: u.port, path: u.pathname + u.search, method, agent, timeout: 15000,
      headers: { 'content-type': 'application/json', ...(b ? { 'content-length': Buffer.byteLength(b) } : {}), ...headers } }, (res) => {
      let d = ''; res.on('data', (c) => (d += c)); res.on('end', () => { let j = null; try { j = JSON.parse(d); } catch {} resolve({ status: res.statusCode, json: j }); });
    });
    r.on('timeout', () => r.destroy(new Error('timeout'))); r.on('error', (e) => resolve({ status: 0, error: String(e) })); if (b) r.end(b); else r.end();
  });
}
const toMinor = (a) => Math.round(Number(a) * 100);
const REPORT = `mutation R($id: ID!, $amount: PositiveDecimal!, $psp: String!, $type: TransactionEventTypeEnum!, $msg: String) {
  transactionEventReport(id: $id, amount: $amount, pspReference: $psp, type: $type, message: $msg) { alreadyProcessed errors { field code message } } }`;

async function onSaleor(p) {
  const ev = p.data ? p : p;                                  // subscription payload is the event object itself
  const action = ev.action || {}; const tr = ev.transaction || {}; const src = ev.sourceObject || {};
  if ('idempotencyKey' in ev) {
    // initialize: one intent per transaction; idempotency key = Saleor's transaction id
    const it = await req(GW + '/v1/intents', 'POST', { amount_minor: toMinor(action.amount), currency: action.currency, reference: src.id,
      webhook_url: SELF + '/gateway', metadata: { transaction: tr.id } }, { 'idempotency-key': 'saleor-' + tr.id });
    if (it.status !== 200 || !it.json || !it.json.id) return { result: 'CHARGE_FAILURE', amount: action.amount, message: 'gateway intent failed' };
    return { pspReference: it.json.id, result: 'CHARGE_ACTION_REQUIRED', amount: action.amount, data: { intentId: it.json.id, clientSecret: it.json.client_secret } };
  }
  // process: the shopper confirmed at the gateway; read the intent's real state
  const g = await req(GW + '/v1/intents/' + encodeURIComponent(tr.pspReference), 'GET');
  if (g.status === 200 && g.json.status === 'succeeded') return { pspReference: tr.pspReference, result: 'CHARGE_SUCCESS', amount: action.amount };
  return { pspReference: tr.pspReference, result: 'CHARGE_ACTION_REQUIRED', amount: action.amount, data: { intentId: tr.pspReference } };
}

async function onGateway(raw, sig) {
  if (!verify(raw, sig)) return [400, { error: 'bad signature' }];
  const ev = JSON.parse(raw); const d = ev.data || {};
  if (!/^payment_intent\.(succeeded|captured)$/.test(ev.type)) return [200, { ignored: ev.type }];
  const id = d.metadata && d.metadata.transaction;
  if (!id) return [200, { ignored: 'no transaction' }];
  const r = await req(SALEOR, 'POST', { query: REPORT, variables: { id, amount: (d.amount_minor / 100).toFixed(2), psp: d.intent_id, type: 'CHARGE_SUCCESS', msg: ev.id } },
    { authorization: 'Bearer ' + token() });
  if (r.status !== 200 || !r.json || r.json.errors) return [502, { error: 'saleor', detail: r.json }];   // gateway retries
  const errs = r.json.data && r.json.data.transactionEventReport && r.json.data.transactionEventReport.errors;
  if (errs && errs.length) return [502, { error: 'saleor', detail: errs }];
  return [200, { ok: true, already: r.json.data.transactionEventReport.alreadyProcessed }];
}

http.createServer((q, s) => {
  const ch = []; q.on('data', (c) => ch.push(c)); q.on('end', async () => {
    const raw = Buffer.concat(ch).toString();
    const send = (st, o) => { const b = JSON.stringify(o); s.writeHead(st, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(b) }); s.end(b); };
    try {
      if (q.url === '/health') return send(200, { ok: true });
      if (q.method === 'POST' && q.url === '/saleor') return send(200, await onSaleor(JSON.parse(raw)));
      if (q.method === 'POST' && q.url === '/gateway') { const [st, o] = await onGateway(raw, q.headers['x-mock-signature']); return send(st, o); }
      send(404, { error: 'not found' });
    } catch (e) { send(500, { error: String(e) }); }
  });
}).listen(Number(process.env.PORT || 3001), '0.0.0.0', () => console.log('[saleor-payment-app] up'));
