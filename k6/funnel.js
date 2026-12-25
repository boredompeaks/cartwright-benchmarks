// Open-model combined-load funnel. One arrival-rate scenario per bucket; one adapter step per iteration.
import { Counter } from 'k6/metrics';
import { CFG, CALIB, H, GW, call, bindAdapter, setBucket, rnd, pick, chance, zipfSampler, uid, ordersCreated, journey, journeyOp } from './lib/core.js';
const replayEmpty = new Counter('webhook_replay_empty');   // the gateway had no paid intent to replay yet
import { funnelScenarios } from './lib/scenarios.js';

export function suite(A) {
  bindAdapter(A);
  const J = CFG.journey;
  const options = {
    scenarios: funnelScenarios(CFG, __ENV, CALIB),
    discardResponseBodies: false,
    summaryTrendStats: ['avg', 'p(50)', 'p(95)', 'p(99)', 'p(99.9)', 'max'],
    systemTags: ['status', 'method', 'scenario', 'error_code'],
  };
  let zipf = null, ckZipf = null;
  const S = { cart: null, ck: [], auth: null, admin: null, fuzz: null };
  const ctx = () => A.ctx ? A.ctx() : {};
  function hot() { const h = H(); if (!zipf) zipf = zipfSampler(h.products.length, CFG.zipf_s); return h.products[zipf()]; }
  function buyable() {                                    // never admin-pool or inactive products
    const h = H(); const n = h.products.length - (h.admin_pool_size || 0);
    if (!ckZipf) ckZipf = zipfSampler(n, CFG.zipf_s); return h.products[ckZipf()];
  }

  // A browse session (home, list pages, filter, search, product pages) runs inside one iteration, like every other journey.
  // (It used to take one step per iteration, from per-VU state: a fresh VU then always starts at home, so requests per
  // iteration depended on how many VUs k6 rotates through, which differs between a probe and a trial, and the calibration
  // drifted on engines whose home costs more than one request.)
  function browse() {
    setBucket('browse');
    const q = ['home'];
    if (!chance(J.browse.bounce)) {
      const pages = 1 + Math.floor(rnd() * J.browse.list_pages);
      for (let p = 1; p <= pages; p++) q.push(['list', p]);
      if (chance(J.browse.filter)) q.push('filter');
      if (chance(J.browse.search)) q.push('search');
      if (chance(J.browse.pdp)) { const k = 1 + Math.floor(rnd() * 3); for (let i = 0; i < k; i++) q.push('pdp'); }
    }
    const h = H();
    for (const s of q) {
      let r;
      if (s === 'home') r = A.home(ctx());
      else if (s === 'filter') r = A.filter(ctx(), pick(h.categories));
      else if (s === 'search') r = A.search(ctx(), pick(h.search_terms));
      else if (s === 'pdp') r = A.pdp(ctx(), hot());
      else r = A.list(ctx(), s[1], chance(0.5) ? pick(h.categories) : null);
      if (!r || r.ok === false) return;   // the shopper leaves when a page fails
    }
  }

  // Every journey runs inside one iteration, so the work per arrival does not depend on which VU k6 hands the next iteration
  // to. (Carrying a journey across iterations in per-VU state made it crawl when the VU pool was large: a probe ladder up
  // to 256 req/s pre-allocates ~40 checkout VUs, and below 32 req/s no checkout reached payment.)
  // Cart session: create + first item, then each next step is add/update/remove/get with the journey weights; the weights'
  // remainder (1 - their sum) is the chance the shopper leaves after a step. A repeat variant merges into its line.
  function cart() {
    setBucket('cart');
    const w = J.cart; const tot = w.add + w.update + w.remove + w.get;
    const c0 = A.cartCreate(ctx()); if (!c0) return;
    const st = { c: c0, lines: [] };
    let op = 'add';
    for (let n = 0; n < 30; n++) {
      if ((op === 'update' || op === 'remove') && !st.lines.length) op = 'add';
      if (op === 'add') { const p = buyable(); const v = pick(p.variants); const r = A.cartAdd(ctx(), st.c, v, 1); if (!r) return; if (r.line && !st.lines.includes(r.line)) st.lines.push(r.line); if (r.cart) st.c = r.cart; }
      else if (op === 'update') { const l = pick(st.lines); const r = A.cartUpdate(ctx(), st.c, l, 2); if (r && r.cart) st.c = r.cart; }
      else if (op === 'remove') { const k = Math.floor(rnd() * st.lines.length); const r = A.cartRemove(ctx(), st.c, st.lines[k]); st.lines.splice(k, 1); if (r && r.cart) st.c = r.cart; }
      else A.cartGet(ctx(), st.c);
      if (st.lines.length > 8) return;                       // shoppers leave; keeps carts realistic in size
      let u = rnd(); if (u >= tot) return;                   // leaves
      op = (u -= w.add) < 0 ? 'add' : (u -= w.update) < 0 ? 'update' : (u -= w.remove) < 0 ? 'remove' : 'get';
    }
  }

  // checkout journey as a step queue; every step is one adapter call
  function newCheckout() {
    // a signed-in checkout uses this VU's own customer, so two concurrent journeys never share an account (engines that keep
    // one active cart per customer, like Vendure, would otherwise see two shoppers editing the same cart)
    const h = H(); const st = { guest: chance(J.checkout.guest), customer: h.customers[(__VU - 1) % h.customers.length] };
    const q = [];
    if (!st.guest) q.push('login');
    q.push('create', 'add', 'address', 'shipping');
    if (chance(J.checkout.coupon)) q.push('coupon');
    q.push('checkout');
    if (chance(J.checkout.pay)) { q.push('confirm'); if (A.afterConfirm) q.push('after'); }
    st.q = q; return st;
  }
  function checkout() {
    setBucket('checkout');
    const st = newCheckout(); const c = ctx();
    for (const s of st.q) {
      let r;
      if (s === 'login') { r = A.login(c, st.customer); if (!r) return; st.session = r; }
      else if (s === 'create') { r = A.cartCreate(c, st.session); if (!r) return; st.cart = r; }
      else if (s === 'add') { const v = pick(buyable().variants); r = A.cartAdd(c, st.cart, v, 1 + Math.floor(rnd() * 2), st.session); if (!r) return; if (r.cart) st.cart = r.cart; }
      else if (s === 'address') { r = A.setAddress(c, st.cart, st.customer, st.session); if (!r) return; if (r.cart) st.cart = r.cart; }
      else if (s === 'shipping') { r = A.shippingQuote(c, st.cart, st.session); if (!r) return; if (r.cart) st.cart = r.cart; }
      else if (s === 'coupon') { const h = H(); r = A.applyCoupon(c, st.cart, pick(h.coupons.multi), st.session); if (r && r.cart) st.cart = r.cart; }
      else if (s === 'checkout') { r = A.checkout(c, st.cart, st.session); if (!r) return; st.pay = r; if (r.orderRef) ordersCreated.add(1); }
      else if (s === 'confirm') { st.confirm = confirmAtGateway(st.pay.intentId); if (!st.confirm) return; }
      else if (s === 'after') { r = A.afterConfirm(c, st.cart, st.pay, st.confirm, st.session); if (r && r.orderRef && !st.pay.orderRef) ordersCreated.add(1); }
    }
  }
  // shopper's step on the gateway's hosted page; retries once on 500 with the same intent (idempotent)
  function confirmAtGateway(intentId) {
    if (!intentId) return null;
    let r = call('POST', `${GW}/v1/intents/${intentId}/confirm`, {}, { cls: 'payment_gateway', svc: 'gateway' });
    if (r.res.status === 500) r = call('POST', `${GW}/v1/intents/${intentId}/confirm`, {}, { cls: 'payment_gateway', svc: 'gateway' });
    return r.json || { id: intentId, status: 'unknown' };
  }

  // Auth session: a fresh login, then follow-ups until the shopper logs out or leaves. With reuse 0.8 a session averages
  // 1 login per 5 auth requests (the spec's 80/20 reuse/fresh split); each follow-up is a logout (ends it), a refresh, or
  // a profile read, with the journey weights.
  function auth() {
    setBucket('auth');
    const h = H(); const c = ctx();
    const cu = pick(h.customers); let s = A.login(c, cu); if (!s) return;
    for (let n = 0; n < 50 && chance(J.auth.reuse); n++) {
      if (chance(J.auth.logout)) { A.logout(c, s); return; }
      if (chance(J.auth.refresh)) { const s2 = A.refresh(c, s); if (!s2) return; s = s2; }
      else A.profile(c, s);
    }
  }


  function webhook() {
    setBucket('webhook');
    const r = call('POST', `${GW}/v1/admin/redeliver`, { n: 1 }, { cls: 'webhook_trigger', svc: 'gateway' });
    if (r.json && r.json.sent === 0) replayEmpty.add(1);
  }

  function fuzz() {
    setBucket('fuzz');
    if (!S.fuzz) S.fuzz = A.fuzzTargets(ctx());
    const t = pick(S.fuzz);
    call(t.method, t.url, t.body === undefined ? null : t.body, { cls: 'fuzzer', headers: t.headers, expect: t.expect || ['4xx'], json: true });
  }

  function admin() {
    setBucket('admin');
    const h = H(); const c = ctx();
    if (!S.admin) S.admin = A.adminLogin(c);
    const u = rnd();
    // 100 SKUs = every variant of 20 hot products (rows storefront traffic is reading), price written back unchanged
    if (u < 0.3) { journeyOp('bulk_price'); const items = []; const seen = {}; for (let k = 0; k < 200 && Object.keys(seen).length < 20; k++) { const p = hot(); if (!seen[p.id]) { seen[p.id] = 1; for (const v of p.variants) items.push(v); } } A.adminBulkPrice(c, S.admin, items); }
    else if (u < 0.6) { journeyOp('bulk_stock'); const pool = h.admin_pool_variants; const items = []; const k = Math.floor(rnd() * pool.length); for (let i = 0; i < 100; i++) items.push(pool[(k + i) % pool.length]); A.adminBulkStock(c, S.admin, items, 1000 + Math.floor(rnd() * 1000)); }
    else if (u < 0.9) { journeyOp('order_list'); A.adminOrderList(c, S.admin, 1 + Math.floor(rnd() * 20)); }
    else { journeyOp('export'); A.adminExport(c, S.admin); }
  }

  const J1 = { browse, cart, checkout, auth, webhook, fuzz, admin };
  for (const k of Object.keys(J1)) J1[k] = journey(k, J1[k]);
  return { options, ...J1, setup: () => (A.setup ? A.setup(ctx()) : {}) };
}
