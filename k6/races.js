// Closed-model race waves. Each VU prepares, waits at a gateway barrier, then fires in the same instant.
import http from 'k6/http';
import exec from 'k6/execution';
import { Counter } from 'k6/metrics';
import { CFG, H, GW, BASE, call, bindAdapter, setBucket, pick, uid } from './lib/core.js';

const raceOut = new Counter('race_outcomes');   // tags: race, result

export function suite(A) {
  bindAdapter(A);
  const R = CFG.races; const gap = Number(__ENV.RACE_GAP_S || 150);
  const sc = {}; let t = 0;
  for (const [name, n] of [['last_units', R.last_units.vus], ['single_use_coupon', R.single_use_coupon.vus], ['double_submit', R.double_submit.vus * 2], ['double_capture', R.double_capture.vus], ['restock_vs_buy', R.restock_vs_buy.vus + 1]]) {
    sc[name] = { executor: 'per-vu-iterations', exec: name, vus: n, iterations: 1, maxDuration: `${gap - 10}s`, startTime: `${t}s`, tags: { race: name } };
    t += gap;
  }
  const options = { scenarios: sc, setupTimeout: '600s', summaryTrendStats: ['p(50)', 'p(95)', 'p(99)', 'max'] };
  const ctx = () => (A.ctx ? A.ctx() : {});
  const wait = (name, parties) => call('POST', `${GW}/v1/barrier/${name}-${__ENV.RUN_ID || 'r'}`, { parties, timeout_ms: 90000 }, { cls: 'barrier', svc: 'gateway', timeout: '100s' });
  const normal = () => { const h = H(); return pick(h.products[Math.floor(Math.random() * 50)].variants); };

  function prep(variant, coupon) {
    const c = ctx(); const cu = pick(H().customers);
    let cart = A.cartCreate(c); if (!cart) return null;
    let r = A.cartAdd(c, cart, variant, 1); if (!r) return null; if (r.cart) cart = r.cart;
    r = A.setAddress(c, cart, cu); if (!r) return null; if (r.cart) cart = r.cart;
    r = A.shippingQuote(c, cart); if (!r) return null; if (r.cart) cart = r.cart;
    if (coupon) { r = A.applyCoupon(c, cart, coupon); if (r && r.cart) cart = r.cart; }
    return cart;
  }
  function pay(cart, pay) {
    if (!pay || !pay.intentId) return null;
    let r = call('POST', `${GW}/v1/intents/${pay.intentId}/confirm`, {}, { cls: 'payment_gateway', svc: 'gateway' });
    if (r.res.status === 500) r = call('POST', `${GW}/v1/intents/${pay.intentId}/confirm`, {}, { cls: 'payment_gateway', svc: 'gateway' });
    return A.afterConfirm ? A.afterConfirm(ctx(), cart, pay, r.json) : pay;
  }

  function setup() {
    const h = H(); const ds = [], dc = [];
    for (let i = 0; i < R.double_submit.vus; i++) { const c = prep(normal()); if (c) ds.push(c); }
    for (let i = 0; i < R.double_capture.vus; i++) {
      const c = prep(normal()); if (!c) continue;
      const p = A.checkout(ctx(), c); if (p && p.intentId) dc.push({ cart: c, pay: p });
    }
    return { ds, dc, race_variant: h.race[0], restock_variant: h.race[1], single: h.coupons.single[0] };
  }

  function last_units(d) {
    setBucket('race');
    const cart = prep(d.race_variant);
    wait('last_units', R.last_units.vus);
    if (!cart) { raceOut.add(1, { race: 'last_units', result: 'prep_failed' }); return; }
    const p = A.checkout(ctx(), cart);
    const r = pay(cart, p);
    raceOut.add(1, { race: 'last_units', result: r && (r.orderRef || (p && p.orderRef)) ? 'won' : 'lost' });
  }
  function single_use_coupon(d) {
    setBucket('race');
    const cart = prep(normal(), d.single);
    wait('single_use_coupon', R.single_use_coupon.vus);
    if (!cart) { raceOut.add(1, { race: 'single_use_coupon', result: 'prep_failed' }); return; }
    const p = A.checkout(ctx(), cart); const r = pay(cart, p);
    raceOut.add(1, { race: 'single_use_coupon', result: r && (r.orderRef || (p && p.orderRef)) ? 'won' : 'lost' });
  }
  function double_submit(d) {
    setBucket('race');
    const cart = d.ds[Math.floor(exec.scenario.iterationInTest / 2) % Math.max(1, d.ds.length)];   // two VUs per cart
    wait('double_submit', R.double_submit.vus * 2);
    if (!cart) return;
    const p = A.checkout(ctx(), cart);                     // two VUs submit the same cart at once
    const r = pay(cart, p);
    raceOut.add(1, { race: 'double_submit', result: r && (r.orderRef || (p && p.orderRef)) ? 'won' : 'lost' });
  }
  function double_capture(d) {
    setBucket('race');
    const x = d.dc[exec.scenario.iterationInTest % Math.max(1, d.dc.length)];
    wait('double_capture', R.double_capture.vus);
    if (!x) return;
    const u = `${GW}/v1/intents/${x.pay.intentId}/confirm`;
    http.batch([['POST', u, '{}', { tags: { cls: 'payment_gateway', svc: 'gateway', bucket: 'race' } }], ['POST', u, '{}', { tags: { cls: 'payment_gateway', svc: 'gateway', bucket: 'race' } }]]);
    call('POST', `${GW}/v1/admin/redeliver`, { intent_id: x.pay.intentId, copies: 5 }, { cls: 'webhook_trigger', svc: 'gateway' });
    const r = A.afterConfirm ? A.afterConfirm(ctx(), x.cart, x.pay, { status: 'succeeded' }) : x.pay;
    raceOut.add(1, { race: 'double_capture', result: r ? 'done' : 'error' });
  }
  // an admin restocks a hot, nearly sold-out item at the same instant buyers check it out: no negative stock, and
  // no more units sold than were ever on the shelf (initial + the restock), with the restock in the stock ledger
  function restock_vs_buy(d) {
    setBucket('race');
    const n = R.restock_vs_buy.vus + 1;
    if (exec.scenario.iterationInTest === 0) {
      const ad = A.adminLogin(ctx());
      wait('restock_vs_buy', n);
      const r = A.adminBulkStock(ctx(), ad, [d.restock_variant], R.restock_vs_buy.restock_to);
      raceOut.add(1, { race: 'restock_vs_buy', result: r && r.ok !== false ? 'restocked' : 'restock_failed' });
      return;
    }
    const cart = prep(d.restock_variant);
    wait('restock_vs_buy', n);
    if (!cart) { raceOut.add(1, { race: 'restock_vs_buy', result: 'prep_failed' }); return; }
    const p = A.checkout(ctx(), cart); const r = pay(cart, p);
    raceOut.add(1, { race: 'restock_vs_buy', result: r && (r.orderRef || (p && p.orderRef)) ? 'won' : 'lost' });
  }
  return { options, setup, last_units, single_use_coupon, double_submit, double_capture, restock_vs_buy };
}
