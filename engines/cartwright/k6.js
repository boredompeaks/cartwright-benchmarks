// Cartwright (main) adapter: the v1 REST API. Storefront /api/v1/store (session cart: Django session and CSRF cookies,
// the CSRF token echoed in X-CSRFToken as Cartwright's own storefront does), customer JWTs from /account/storefront/login
// (access token in the body, refresh token in an HttpOnly cookie), staff JWTs from /account/login with a trusted MFA device.
import http from 'k6/http';
import { call, H, BASE } from '../../k6/lib/core.js';
const X = () => H().extra;
const S = '/api/v1/store', A = '/api/v1/account';
const STATES = { TG: 'TS' };   // GST state codes where they differ from the dataset's
// every JSON error is Cartwright's envelope {error, code, details} with its HTTP status
function bodyError(j) { return j && typeof j === 'object' && !Array.isArray(j) && typeof j.error === 'string' && typeof j.code === 'string' ? j.code : null; }
const jar = () => http.cookieJar();
const csrf = () => { const c = jar().cookiesForURL(BASE + S + '/cart/').csrftoken; return c && c.length ? c[0] : ''; };
// the session cart and its CSRF token, and the signed-in shopper's bearer token
const hdr = (s, more = {}) => ({ 'X-CSRFToken': csrf(), ...(s && s.access ? { Authorization: 'Bearer ' + s.access } : {}), ...more });
const store = (cls, method, path, body, s, more = {}) => call(method, S + path, body, { cls, ...more, headers: hdr(s, more.headers) });
const digits = (p) => String(p).replace(/\D/g, '').slice(-12);
const addr = (cu, email) => ({ full_name: `${cu.first_name} ${cu.last_name}`, phone: digits(cu.phone), address: cu.address.line1,
  city: cu.address.city, state: STATES[cu.address.state] || cu.address.state, pincode: cu.address.postal_code, ...(email ? { guest_email: email } : {}) });
let seq = 0;
const key = (p) => `${p}-${__VU}-${Date.now()}-${++seq}`;
const LIST = (q) => `${S}/products/?${q}`;
const productOf = (id) => { const h = H(); return h.products.find((p) => String(p.id) === String(id)) || (h.race || []).find((p) => String(p.id) === String(id)); };
let admin = null;   // the staff token, shared by this VU's admin operations
const adminCall = (method, path, body) => call(method, path, body, { cls: 'admin_bulk', headers: { Authorization: 'Bearer ' + admin } });

const AD = {
  name: 'cartwright',
  bodyError,
  home: () => call('GET', LIST('page=1'), null, { cls: 'browse_cached' }),
  list: (c, page, cat) => call('GET', LIST(`page=${Math.max(1, page)}&ordering=name${cat ? '&category=' + encodeURIComponent(cat.slug) : ''}`), null, { cls: cat ? 'browse_uncached' : 'browse_cached' }),
  filter: (c, cat) => call('GET', LIST(`category=${encodeURIComponent(cat.slug)}&min_price=1000&max_price=50000&ordering=price`), null, { cls: 'browse_uncached' }),
  search: (c, q) => call('GET', LIST(`search=${encodeURIComponent(q)}`), null, { cls: 'search' }),
  pdp: (c, p) => call('GET', `${S}/products/${p.slug}/`, null, { cls: 'browse_cached' }),
  // the cart lives in the Django session: a new cart is a new session (the session cookie is dropped; a signed-in
  // shopper keeps the refresh-token cookie). The first cart read sets the CSRF cookie. One key per cart is the checkout's
  // Idempotency-Key, which Cartwright requires: a resubmit of the same cart is the same submission.
  cartCreate: (c, s) => {
    if (!s) jar().clear(BASE); else jar().delete(BASE + '/', 'sessionid');
    const r = store('cart_get', 'GET', '/cart/', null, s);
    return r.ok && csrf() ? { key: key('ck'), lines: 0 } : null;
  },
  cartGet: (c, cart, s) => store('cart_get', 'GET', '/cart/', null, s),
  cartAdd: (c, cart, v, qty, s) => {
    const r = store('cart_mutation', 'POST', '/cart/', { product_id: Number(v.product_id), variant_id: Number(v.id), quantity: qty }, s);
    const o = r.json; if (!r.ok || !o || !o.items) return null;
    const it = o.items.find((x) => String(x.variant && typeof x.variant === 'object' ? x.variant.id : x.variant) === String(v.id));
    return it ? { line: it.id, cart: { ...cart, lines: o.items.length } } : null;
  },
  cartUpdate: (c, cart, line, qty, s) => (store('cart_mutation', 'PATCH', `/cart/${line}/`, { quantity: qty }, s).ok ? {} : null),
  cartRemove: (c, cart, line, s) => (store('cart_mutation', 'DELETE', `/cart/${line}/`, null, s).ok ? {} : null),
  login: (c, cu) => {
    jar().clear(BASE);
    const r = call('POST', `${A}/storefront/login/`, { username: cu.email, password: cu.password }, { cls: 'auth_login' });
    return r.ok && r.json && r.json.access ? { access: r.json.access } : null;
  },
  // the refresh token rides in its HttpOnly cookie (path /api/); the answer is a new access token
  refresh: (c, s) => {
    const r = call('POST', `${A}/token/refresh/`, {}, { cls: 'auth_refresh' });
    return r.ok && r.json && r.json.access ? { ...s, access: r.json.access } : null;
  },
  logout: (c, s) => call('POST', `${A}/logout/`, {}, { cls: 'auth_logout', headers: { Authorization: 'Bearer ' + s.access } }),
  // Cartwright has no profile endpoint; the account's saved addresses are the signed-in account read
  profile: (c, s) => call('GET', `${A}/addresses/`, null, { cls: 'auth_profile', headers: { Authorization: 'Bearer ' + s.access } }),
  // Cartwright takes the address with the checkout itself: nothing to send yet (engine.yaml parity_gaps)
  setAddress: (c, cart, cu, s) => ({ cart: { ...cart, cu, email: s ? null : `guest+${__VU}-${Date.now()}@bench.example` } }),
  // the delivery price for the address and the cart, as the storefront shows it before checkout
  shippingQuote: (c, cart, s) => {
    const st = STATES[cart.cu.address.state] || cart.cu.address.state;
    const r = store('checkout_internal', 'GET', `/shipping/estimate/?pincode=${cart.cu.address.postal_code}&state=${st}`, null, s);
    return r.ok && r.json && (r.json.options || []).some((o) => o.method === X().shipping_method) ? { cart } : null;
  },
  applyCoupon: (c, cart, code, s) => (store('checkout_internal', 'POST', '/cart/coupon/', { code }, s, { expect: [400] }).ok ? { cart } : null),
  // checkout makes the order from the session cart; the payment call makes the gateway intent from the order's own total
  checkout: (c, cart, s) => {
    const r = store('checkout_internal', 'POST', '/orders/checkout/', { ...addr(cart.cu, cart.email), shipping_method: X().shipping_method, payment_method: 'prepaid' },
      s, { expect: ['body'], headers: { 'Idempotency-Key': cart.key } });
    const o = r.json; if (!r.ok || !o || !o.id) return null;
    const g = o.guest_token ? { 'X-Guest-Order-Token': o.guest_token } : {};
    const p = store('checkout_internal', 'POST', '/orders/payment/', { order_id: o.id }, s, { expect: ['body'], headers: g });
    return p.ok && p.json && p.json.razorpay_order_id ? { intentId: p.json.razorpay_order_id, orderId: o.id, number: o.order_number, guest: g } : null;
  },
  // the shopper's return from the gateway: the intent's client secret is the payment's proof. When the webhook paid the
  // order first, Cartwright answers 400 "already been processed"; the client then reads the order (one request)
  afterConfirm: (c, cart, pay, confirm, s) => {
    const r = store('checkout_internal', 'POST', '/orders/payment/verify/', { order_id: pay.orderId, razorpay_order_id: pay.intentId,
      razorpay_payment_id: pay.intentId, razorpay_signature: (confirm && confirm.client_secret) || '' }, s, { expect: [400, 'body'], headers: pay.guest });
    if (r.ok && r.res.status === 200) return { orderRef: String(pay.orderId) };
    if (r.res.status !== 400) return null;
    const g = s ? store('checkout_internal', 'GET', `/orders/${pay.orderId}/`, null, s) : store('checkout_internal', 'GET', `/orders/guest/${pay.number}/`, null, s, { headers: pay.guest });
    return g.ok && g.json && g.json.payment_status === 'captured' ? { orderRef: String(pay.orderId) } : null;
  },
  // staff sign in with password + their trusted MFA device (the trust cookie, as the operator's browser holds it)
  adminLogin: () => {
    if (admin) return { at: Date.now() };
    const r = call('POST', `${A}/login/`, { username: X().admin_user, password: X().admin_password },
      { cls: 'admin_bulk', headers: { Cookie: 'mfa_trusted_device=' + X().admin_trust } });
    if (!r.ok || !r.json || !r.json.access) return null;
    admin = r.json.access; return { at: Date.now() };
  },
  // a variant's price is set through its product (the bulk price endpoint takes only single-variant products): one
  // PATCH per product naming all its variants, so the 100-SKU batch of 20 products is 20 requests
  adminBulkPrice: (c, a, items) => {
    const by = {}; for (const v of items) (by[v.product_id] = by[v.product_id] || []).push(v);
    let last = null;
    for (const [pid, vs] of Object.entries(by)) {
      const p = productOf(pid);
      last = adminCall('PATCH', `${S}/products/${p.slug}/`, { variants: vs.map((v) => ({ name: v.name, price: (v.price_minor / 100).toFixed(2) })) });
    }
    return last;
  },
  // bulk stock takes up to 100 lines in one request, as deltas: the client reads the products' current stock first
  // (a variant listed twice, as the small smoke pool's wrap-around does, is set once: deltas would add up)
  adminBulkStock: (c, a, items0, qty) => {
    const seen = {}; const items = items0.filter((v) => (seen[v.id] ? false : (seen[v.id] = true)));
    const cur = {};
    for (const pid of [...new Set(items.map((v) => String(v.product_id)))]) {
      const r = adminCall('GET', `${S}/products/${productOf(pid).slug}/`, null);
      if (!r.ok || !r.json) return r;
      for (const v of r.json.variants || []) cur[String(v.id)] = v.stock;
    }
    return adminCall('POST', '/api/v1/admin/products/bulk-stock/', { items: items.map((v) => ({ product_id: Number(v.product_id), variant_id: Number(v.id),
      delta: qty - (cur[String(v.id)] || 0), reason: 'correction', note: 'bench admin stock set' })).filter((x) => x.delta !== 0) });
  },
  adminOrderList: (c, a, page) => adminCall('GET', `/api/v1/admin/orders/?page=${page || 1}&page_size=50`, null),
  // Cartwright has no product export; the stand-in reads the catalogue's first page with SKU, name and price (engine.yaml)
  adminExport: () => adminCall('GET', LIST('page=1'), null),
  fuzzTargets: () => {
    const p = H().products[0]; const v = p.variants[0];
    return [
      { method: 'POST', url: `${S}/cart/`, body: '{"product_id": ', expect: [400, 403] },
      { method: 'POST', url: `${S}/cart/`, body: '{' + '"a":'.repeat(2000), expect: [400, 403] },
      { method: 'GET', url: LIST(`search=${encodeURIComponent("' OR 1=1--" + 'x'.repeat(3000))}`), body: null, expect: [400, 'body'] },
      { method: 'GET', url: '/api/v1/admin/orders/', body: null, expect: [401, 403] },
      { method: 'POST', url: `${S}/cart/`, body: { product_id: Number(p.id), variant_id: Number(v.id), quantity: -5 }, expect: [400, 403, 'body'] },
      { method: 'POST', url: `${A}/storefront/login/`, body: { username: '<script>alert(1)</script>', password: 'x' }, expect: [400, 401, 'body'] },
      { method: 'GET', url: '/api/v1/admin/products/bulk-price/', body: null, expect: [401, 403, 405] },
      { method: 'GET', url: LIST('page=1000000'), body: null, expect: [200, 400, 404, 'body'] },
    ];
  },
};
export default AD;
