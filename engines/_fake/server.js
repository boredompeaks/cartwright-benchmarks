'use strict';
// A tiny in-memory store that speaks a REST API, used to test the harness end to end without a real engine.
// FAKE_BUGS=oversell,double_capture,coupon,leak plants defects the invariants and classifier must catch.
const http = require('http');
const { verify } = require('../../mock-gateway/gateway');
const BUGS = new Set((process.env.FAKE_BUGS || '').split(',').filter(Boolean));
const GW = process.env.GATEWAY_URL || 'http://127.0.0.1:9099';
const SELF = process.env.SELF_URL || 'http://127.0.0.1:8081';
const SECRET = process.env.MOCK_WEBHOOK_SECRET || 'bench-webhook-secret';
const ds = JSON.parse(require('fs').readFileSync(process.env.DATASET, 'utf8'));

let db;
function reset() {
  db = { variants: new Map(), products: ds.products.concat(ds.race_products), carts: new Map(), orders: new Map(), payments: [],
    events: new Set(), coupons: new Map(ds.coupons.map((c) => [c.code, { ...c, used: 0 }])), sessions: new Map(), seq: 0, initial: new Map(), adjust: new Map() };
  for (const p of db.products) for (const v of p.variants) { db.variants.set(v.sku, { ...v, product: p.id, active: p.active, reserved: 0 }); db.initial.set(v.sku, v.stock); }
}
reset();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const J = (res, st, o, h = {}) => { const b = JSON.stringify(o); res.writeHead(st, { 'content-type': 'application/json', ...h }); res.end(b); };
const gwPost = (path, body, key) => new Promise((resolve) => {
  const u = new URL(GW + path); const b = JSON.stringify(body);
  const r = http.request({ hostname: u.hostname, port: u.port, path: u.pathname, method: 'POST', headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(b), ...(key ? { 'idempotency-key': key } : {}) } },
    (res) => { let d = ''; res.on('data', (c) => (d += c)); res.on('end', () => { try { resolve(JSON.parse(d)); } catch { resolve(null); } }); });
  r.on('error', () => resolve(null)); r.end(b);
});
function total(c) {
  let sub = 0; for (const l of c.lines) sub += db.variants.get(l.sku).price_minor * l.qty;
  let disc = 0; if (c.coupon) { const k = db.coupons.get(c.coupon); disc = k.type === 'percent' ? Math.floor(sub * k.value / 100) : Math.min(sub, k.value); }
  const net = sub - disc; return net + Math.floor(net * 18 / 100) + (c.shipping ? 4900 : 0);
}
async function route(m, p, b, h, raw) {
  await sleep(1);
  if (p === '/health') return [200, { ok: true }];
  if (p === '/__reset' && m === 'POST') { reset(); return [200, {}]; }
  if (p === '/store/home') return [200, { featured: db.products.slice(0, 8).map((x) => x.id) }];
  if (p === '/store/products' && m === 'GET') { const pg = Number(h.page || 1); const list = db.products.filter((x) => x.active && (!h.cat || x.category === h.cat)); return [200, { items: list.slice((pg - 1) * 24, pg * 24).map((x) => x.id), count: list.length }]; }
  if (p === '/store/search') { if (!h.q) return [400, { error: 'q required' }]; return [200, { items: db.products.filter((x) => x.name.toLowerCase().includes(String(h.q).toLowerCase())).slice(0, 24).map((x) => x.id) }]; }
  let r;
  if ((r = /^\/store\/products\/([\w-]+)$/.exec(p))) { const x = db.products.find((y) => y.id === r[1]); return x ? [200, x] : [404, { error: 'not found' }]; }
  if (p === '/auth/login' && m === 'POST') { const c = ds.customers.find((x) => x.email === b.email); if (!c || b.password !== c.password) return [401, { error: 'bad credentials' }]; const t = 'tok_' + (++db.seq); db.sessions.set(t, c.id); return [200, { token: t }]; }
  if (p === '/auth/refresh' && m === 'POST') { const id = db.sessions.get(h.auth); if (!id) return [401, { error: 'expired' }]; db.sessions.delete(h.auth); const t = 'tok_' + (++db.seq); db.sessions.set(t, id); return [200, { token: t }]; }
  if (p === '/auth/logout' && m === 'POST') { db.sessions.delete(h.auth); return [204, {}]; }
  if (p === '/me') { const id = db.sessions.get(h.auth); return id ? [200, { id }] : [401, { error: 'unauthorized' }]; }
  if (p === '/store/carts' && m === 'POST') { const id = 'cart_' + (++db.seq); db.carts.set(id, { id, lines: [], coupon: null, address: null, shipping: false, done: false }); return [200, { id }]; }
  if ((r = /^\/store\/carts\/([\w]+)(?:\/(lines|address|shipping|coupon|checkout|complete))?(?:\/(\w+))?$/.exec(p))) {
    const c = db.carts.get(r[1]); if (!c) return [404, { error: 'no cart' }];
    if (!r[2] && m === 'GET') return [200, { ...c, total: total(c) }];
    if (r[2] === 'lines' && m === 'POST') {
      if (BUGS.has('leak') && b.qty === undefined) return [500, { error: 'TypeError: Cannot read properties of undefined\n    at add (/app/server.js:42:7)' }];
      const v = db.variants.get(b.sku); if (!v || !v.active) return [400, { error: 'invalid variant' }];
      if (!Number.isInteger(b.qty) || b.qty < 1 || b.qty > 100) return [400, { error: 'invalid qty' }];
      const id = 'l_' + (++db.seq); c.lines.push({ id, sku: b.sku, qty: b.qty }); return [200, { cart: c.id, line: id }];
    }
    if (r[2] === 'lines' && m === 'PATCH') { const l = c.lines.find((x) => x.id === r[3]); if (!l) return [404, { error: 'no line' }]; l.qty = b.qty; return [200, {}]; }
    if (r[2] === 'lines' && m === 'DELETE') { c.lines = c.lines.filter((x) => x.id !== r[3]); return [200, {}]; }
    if (r[2] === 'address') { c.address = b; return [200, {}]; }
    if (r[2] === 'shipping') { c.shipping = true; return [200, { options: [{ id: 'flat', amount_minor: 4900 }] }]; }
    if (r[2] === 'coupon') { const k = db.coupons.get(b.code); if (!k || (k.usage_limit && k.used >= k.usage_limit)) return [400, { error: 'coupon invalid' }]; c.coupon = b.code; return [200, {}]; }
    if (r[2] === 'checkout' && m === 'POST') {
      if (c.done) return [409, { error: 'already completed', order: c.order }];
      if (!c.lines.length || !c.address || !c.shipping) return [400, { error: 'incomplete' }];
      for (const l of c.lines) { const v = db.variants.get(l.sku); if (!BUGS.has('oversell') && v.stock < l.qty) return [409, { error: 'out of stock' }]; }
      if (c.coupon) { const k = db.coupons.get(c.coupon); if (!BUGS.has('coupon') && k.usage_limit && k.used >= k.usage_limit) return [409, { error: 'coupon used' }]; }
      // "transaction": no awaits between the checks above and the writes below
      for (const l of c.lines) db.variants.get(l.sku).stock -= l.qty;
      if (c.coupon) db.coupons.get(c.coupon).used += 1;
      c.done = true; const oid = 'ord_' + (++db.seq); c.order = oid;
      const o = { id: oid, cart: c.id, lines: c.lines.map((l) => ({ ...l })), total: total(c), coupon: c.coupon, status: 'pending', captured: 0, created_at: Date.now() / 1000, paid_at: null };
      db.orders.set(oid, o);
      const it = await gwPost('/v1/intents', { amount_minor: o.total, currency: 'INR', reference: oid, webhook_url: SELF + '/hooks/pay' }, 'order-' + oid);
      if (!it || !it.id) return [502, { error: 'gateway' }];
      o.intent = it.id; return [200, { order: oid, intent: it.id }];
    }
  }
  if (p === '/hooks/pay' && m === 'POST') {
    if (!verify(SECRET, raw, h.sig)) return [400, { error: 'bad signature' }];
    if (!BUGS.has('double_capture') && db.events.has(b.id)) return [200, { duplicate: true }];
    db.events.add(b.id);
    const o = db.orders.get(b.data.reference); if (!o) return [404, {}];
    if (b.type === 'payment_intent.succeeded' || b.type === 'payment_intent.captured') {
      if (BUGS.has('double_capture') || o.status !== 'paid') { o.captured += 1; db.payments.push({ order: o.id, intent: b.data.intent_id, amount: b.data.amount_minor }); }
      if (o.status !== 'paid') o.paid_at = Date.now() / 1000;
      o.status = 'paid';
    }
    return [200, {}];
  }
  if (p.startsWith('/admin/')) {
    if (h.auth !== 'admin-token') return [401, { error: 'unauthorized' }];
    if (p === '/admin/variants/price' && m === 'POST') { for (const it of b.items || []) { const v = db.variants.get(it.sku); if (v) v.price_minor = it.price_minor; } return [200, { updated: (b.items || []).length }]; }
    if (p === '/admin/variants/stock' && m === 'POST') { for (const it of b.items || []) { const v = db.variants.get(it.sku); if (v) { db.adjust.set(it.sku, (db.adjust.get(it.sku) || 0) + (it.stock - v.stock)); v.stock = it.stock; } } return [200, {}]; }
    if (p === '/admin/orders') return [200, { items: [...db.orders.keys()].slice(0, 50) }];
    if (p === '/admin/export' && m === 'POST') return [202, { job: 'exp_' + (++db.seq) }];
  }
  if (p === '/__invariants') return [200, invariants()];
  if (p === '/__orders') return [200, [...db.orders.values()].map((o) => ({ id: o.id, created_at: o.created_at, paid_at: o.paid_at, intent: o.intent }))];
  if (p === '/__counts') return [200, { products: ds.products.length, variants: ds.products.length * 5, customers: ds.customers.length, orders: ds.orders.length + db.orders.size, coupons: db.coupons.size }];
  return [404, { error: 'no route' }];
}
function invariants() {
  let neg = 0, oversold = 0, ledger = 0;
  const sold = new Map(); for (const o of db.orders.values()) for (const l of o.lines) sold.set(l.sku, (sold.get(l.sku) || 0) + l.qty);
  for (const [sku, v] of db.variants) {
    const init = db.initial.get(sku), adj = db.adjust.get(sku) || 0, s = sold.get(sku) || 0;
    if (v.stock < 0) neg++;
    if (s > init + adj) oversold += s - (init + adj);
    if (init + adj - s !== v.stock) ledger++;
  }
  const dup = [...db.orders.values()].filter((o) => o.captured > 1).length;
  let over = 0; for (const k of db.coupons.values()) if (k.usage_limit && k.used > k.usage_limit) over++;
  const perCart = new Map(); for (const o of db.orders.values()) perCart.set(o.cart, (perCart.get(o.cart) || 0) + 1);
  return { negative_stock_rows: neg, oversold_units: oversold, duplicate_captures: dup, coupon_overburns: over,
    orphan_reservations: 0, ledger_mismatch_rows: ledger, duplicate_orders_per_cart: [...perCart.values()].filter((x) => x > 1).length,
    orders_total: db.orders.size, orders_paid: [...db.orders.values()].filter((o) => o.status === 'paid').length };
}
http.createServer((req, res) => {
  const ch = []; req.on('data', (c) => ch.push(c)); req.on('end', async () => {
    const raw = Buffer.concat(ch).toString(); let b = {};
    if (raw) { try { b = JSON.parse(raw); } catch { return J(res, BUGS.has('leak') ? 500 : 400, { error: BUGS.has('leak') ? 'SyntaxError at JSON.parse (/app/server.js:9:1)' : 'invalid json' }); } }
    const u = new URL(req.url, 'http://x'); const q = Object.fromEntries(u.searchParams);
    q.auth = (req.headers.authorization || '').replace(/^Bearer /, ''); q.sig = req.headers['x-mock-signature'];
    try { const [st, o] = await route(req.method, u.pathname, b, q, raw); J(res, st, o); } catch (e) { J(res, 500, { error: String(e) }); }
  });
}).listen(Number(process.env.PORT || 8081), '0.0.0.0', () => console.log('[fake-engine] up'));
