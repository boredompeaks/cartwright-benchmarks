// Adapter contract test: one pass over every method against a live stack, with shape checks.
// make contract ENGINE=x   (1 VU, 1 iteration; fails non-zero if any check fails)
import { check } from 'k6';
import { CFG, H, GW, call, bindAdapter, setBucket } from './lib/core.js';

const REQUIRED = ['bodyError', 'home', 'list', 'filter', 'search', 'pdp', 'cartCreate', 'cartGet', 'cartAdd', 'cartUpdate', 'cartRemove',
  'login', 'refresh', 'logout', 'profile', 'setAddress', 'shippingQuote', 'applyCoupon', 'checkout', 'adminLogin', 'adminBulkPrice',
  'adminBulkStock', 'adminOrderList', 'adminExport', 'fuzzTargets'];

export function suite(A) {
  bindAdapter(A);
  const options = { scenarios: { contract: { executor: 'per-vu-iterations', vus: 1, iterations: 1, exec: 'default', maxDuration: '300s' } },
    thresholds: { checks: ['rate==1'] } };
  const ctx = () => (A.ctx ? A.ctx() : {});
  function run() {
    const h = H(); const c = ctx();
    check(A, Object.fromEntries(REQUIRED.map((m) => [`implements ${m}`, (a) => typeof a[m] === 'function'])));
    const ok = (name, r) => check(r, { [name]: (x) => !!x && (x.ok === undefined || x.ok) });
    setBucket('browse');
    ok('home', A.home(c)); ok('list page 1', A.list(c, 1, null)); ok('list by category', A.list(c, 1, h.categories[0]));
    ok('filter', A.filter(c, h.categories[1])); ok('search', A.search(c, h.search_terms[0])); ok('pdp', A.pdp(c, h.products[0]));
    setBucket('auth');
    const cu = h.customers[0];
    const s = A.login(c, cu); check(s, { 'login returns a session': (x) => !!x });
    if (s) { ok('profile', A.profile(c, s)); const s2 = A.refresh(c, s); check(s2, { 'refresh returns a session': (x) => !!x }); if (s2) A.logout(c, s2); }
    check(A.login(c, { ...cu, password: 'wrong-password' }), { 'wrong password is refused': (x) => !x });
    setBucket('cart');
    let cart = A.cartCreate(c); check(cart, { 'cartCreate returns a cart': (x) => !!x });
    const v1 = h.products[3].variants[0], v2 = h.products[4].variants[1];
    let r = A.cartAdd(c, cart, v1, 1); check(r, { 'cartAdd returns a line': (x) => !!x && !!x.line }); if (r && r.cart) cart = r.cart;
    const l1 = r && r.line;
    r = A.cartAdd(c, cart, v2, 1); if (r && r.cart) cart = r.cart; const l2 = r && r.line;
    check(A.cartUpdate(c, cart, l1, 2), { 'cartUpdate': (x) => !!x });
    const rm = A.cartRemove(c, cart, l2); check(rm, { 'cartRemove': (x) => !!x }); if (rm && rm.cart) cart = rm.cart;
    ok('cartGet', A.cartGet(c, cart));
    setBucket('checkout');
    r = A.setAddress(c, cart, cu); check(r, { 'setAddress': (x) => !!x }); if (r && r.cart) cart = r.cart;
    r = A.shippingQuote(c, cart); check(r, { 'shippingQuote': (x) => !!x }); if (r && r.cart) cart = r.cart;
    r = A.applyCoupon(c, cart, h.coupons.multi[0]); check(r, { 'applyCoupon accepts a valid code': (x) => !!x }); if (r && r.cart) cart = r.cart;
    check(A.applyCoupon(c, cart, 'NOPE-NOT-A-CODE'), { 'applyCoupon refuses an unknown code': (x) => !x });
    const p = A.checkout(c, cart); check(p, { 'checkout returns a gateway intent': (x) => !!x && !!x.intentId });
    if (p && p.intentId) {
      const g = call('POST', `${GW}/v1/intents/${p.intentId}/confirm`, {}, { cls: 'payment_gateway', svc: 'gateway' });
      check(g, { 'gateway confirm': (x) => x.res.status === 200 || x.res.status === 500 });
      const a = A.afterConfirm ? A.afterConfirm(c, cart, p, g.json) : p;
      check(a, { 'an order exists after payment': (x) => !!x && !!(x.orderRef || p.orderRef) });
    }
    setBucket('admin');
    const ad = A.adminLogin(c); check(ad, { 'adminLogin': (x) => !!x });
    ok('adminBulkPrice', A.adminBulkPrice(c, ad, [h.products[0].variants[0], h.products[1].variants[0], h.products[2].variants[0]]));
    ok('adminBulkStock', A.adminBulkStock(c, ad, [h.admin_pool_variants[0], h.admin_pool_variants[1]], 1000));
    ok('adminOrderList', A.adminOrderList(c, ad, 1)); ok('adminExport', A.adminExport(c, ad));
    setBucket('fuzz');
    const ft = A.fuzzTargets(c); check(ft, { 'fuzz targets: at least 8': (x) => Array.isArray(x) && x.length >= 8 });
    for (const t of ft || []) {
      const fr = call(t.method, t.url, t.body === undefined ? null : t.body, { cls: 'fuzzer', headers: t.headers, expect: t.expect || ['4xx'] });
      // the contract checks the adapter: each target must reach the engine and get an answer. How the engine answers
      // (a clean 4xx, or a 5xx / leak) is a result for Table A, so it is logged, not failed here.
      check(fr, { [`fuzz target ${t.method} ${t.url.slice(0, 40)} gets an answer`]: (x) => x.res.status > 0 });
      if (fr.outcome === 'fail_leak' || fr.outcome === 'fail_500' || fr.outcome === 'fail') console.warn(`FINDING fuzz ${t.method} ${t.url} -> ${fr.res.status} (${fr.outcome}); body ${JSON.stringify(t.body).slice(0, 80)}`);
    }
  }
  // an exception in an adapter method must fail the contract: k6 would otherwise abort the iteration with every check
  // recorded so far passing, and the run would look green
  function guarded() {
    let ended = false;
    try { run(); ended = true; } catch (e) { console.error(`contract aborted: ${e && e.stack ? e.stack : e}`); }
    check(ended, { 'contract ran to the end': (x) => x === true });
  }
  return { options, default: guarded };
}
