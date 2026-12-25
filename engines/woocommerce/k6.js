// WooCommerce 11.4 adapter: the Store API (/wp-json/wc/store/v1) for the storefront, with its Cart-Token; WordPress's own
// login (wp-login.php cookie, then the REST nonce from admin-ajax rest-nonce, as a headless WordPress client does);
// the WC REST API v3 with an Application Password for the admin.
import http from 'k6/http';
import encoding from 'k6/encoding';
import { call, H, BASE } from '../../k6/lib/core.js';
const X = () => H().extra;
const S = '/wp-json/wc/store/v1';
const STATES = { MH: 'MH', KA: 'KA', TN: 'TN', TG: 'TS', DL: 'DL', WB: 'WB', GJ: 'GJ' };   // WooCommerce's codes for India's states
// a Store API error answers {code, message, data: {status}} with its HTTP status
function bodyError(j) { return j && typeof j === 'object' && !Array.isArray(j) && j.code && j.message && j.data && j.data.status >= 400 ? j.code : null; }
const tokenOf = (r) => r.res.headers['Cart-Token'] || r.res.headers['cart-token'] || null;
// every Store API call carries the cart's token, and the signed-in shopper's REST nonce
const hdr = (cart, s) => ({ ...(cart && cart.token ? { 'Cart-Token': cart.token } : {}), ...(s && s.nonce ? { 'X-WP-Nonce': s.nonce } : {}) });
const store = (cls, method, path, body, cart, s, more = {}) => call(method, S + path, body, { cls, headers: hdr(cart, s), ...more });
const admin = (method, path, body) => call(method, '/wp-json/wc/v3' + path, body,
  { cls: 'admin_bulk', headers: { Authorization: 'Basic ' + encoding.b64encode(`${X().admin_user}:${X().admin_app_password}`) } });
const addr = (cu, email) => ({ first_name: cu.first_name, last_name: cu.last_name, address_1: cu.address.line1, city: cu.address.city,
  state: STATES[cu.address.state] || cu.address.state, postcode: cu.address.postal_code, country: 'IN', phone: cu.phone, ...(email ? { email } : {}) });
// k6 keeps one cookie jar per VU: a journey that is not signed in starts without the cookies an earlier journey left
const forget = () => http.cookieJar().clear(BASE);
const LIST = (q) => `${S}/products?per_page=24&_fields=id,name,prices,is_in_stock,permalink${q}`;

const A = {
  name: 'woocommerce',
  bodyError,
  home: () => call('GET', `${S}/products/categories?per_page=10&parent=0`, null, { cls: 'browse_cached' }) && call('GET', LIST('&featured=false&per_page=8'), null, { cls: 'browse_cached' }),
  list: (c, page, cat) => call('GET', LIST(`&page=${Math.max(1, page)}&orderby=title&order=asc${cat ? '&category=' + cat.id : ''}`), null, { cls: cat ? 'browse_uncached' : 'browse_cached' }),
  // the Store API has a price-range filter (in the currency's smallest unit)
  filter: (c, cat) => call('GET', LIST(`&category=${cat.id}&min_price=100000&max_price=5000000&orderby=price&order=asc`), null, { cls: 'browse_uncached' }),
  search: (c, q) => call('GET', LIST(`&search=${encodeURIComponent(q)}`), null, { cls: 'search' }),
  pdp: (c, p) => call('GET', `${S}/products/${p.id}`, null, { cls: 'browse_cached' }),
  // the Store API makes a cart session on the first cart request and answers its Cart-Token; a signed-in shopper's cart is
  // their persistent cart, so a new cart empties what an earlier visit left (one call), as on Vendure and EverShop
  cartCreate: (c, s) => {
    if (!s) forget();
    const r = store('cart_get', 'GET', '/cart', null, null, s);
    const t = tokenOf(r); if (!r.ok || !t) return null;
    const cart = { token: t, lines: 0 };
    if (s && r.json && r.json.items_count > 0 && !store('cart_mutation', 'DELETE', '/cart/items', null, cart, s).ok) return null;
    return cart;
  },
  cartGet: (c, cart, s) => store('cart_get', 'GET', '/cart', null, cart, s),
  cartAdd: (c, cart, v, qty, s) => {
    const r = store('cart_mutation', 'POST', '/cart/add-item', { id: Number(v.id), quantity: qty }, cart, s);
    const o = r.json; if (!r.ok || !o || !o.items) return null;
    const it = o.items.find((x) => String(x.id) === String(v.id));
    return it ? { line: it.key, cart: { ...cart, token: tokenOf(r) || cart.token, lines: o.items.length } } : null;
  },
  cartUpdate: (c, cart, line, qty, s) => (store('cart_mutation', 'POST', '/cart/update-item', { key: line, quantity: qty }, cart, s).ok ? {} : null),
  cartRemove: (c, cart, line, s) => (store('cart_mutation', 'POST', '/cart/remove-item', { key: line }, cart, s).ok ? {} : null),
  // WordPress's login form sets the auth cookie; the REST nonce (wp_rest) makes REST calls run as that user
  login: (c, cu) => {
    forget();
    const r = call('POST', '/wp-login.php', `log=${encodeURIComponent(cu.email)}&pwd=${encodeURIComponent(cu.password)}&wp-submit=Log+In`,
      { cls: 'auth_login', json: false, headers: { 'Content-Type': 'application/x-www-form-urlencoded' } });
    if (!r.ok || !Object.keys(r.res.cookies).some((k) => k.indexOf('wordpress_logged_in_') === 0)) return null;
    const n = call('GET', '/wp-admin/admin-ajax.php?action=rest-nonce', null, { cls: 'auth_login', json: false });
    return n.ok && /^[0-9a-f]{10}$/.test(n.res.body) ? { nonce: n.res.body } : null;
  },
  // WordPress sessions are server-side and the auth cookie is long-lived; what a client refreshes is the REST nonce
  refresh: (c, s) => {
    const n = call('GET', '/wp-admin/admin-ajax.php?action=rest-nonce', null, { cls: 'auth_refresh', json: false });
    return n.ok && /^[0-9a-f]{10}$/.test(n.res.body) ? { ...s, nonce: n.res.body } : null;
  },
  logout: () => null,   // WordPress logs out only through a link with a nonce from its own pages; the client drops its cookies (engine.yaml parity_gaps)
  profile: (c, s) => call('GET', '/wp-json/wp/v2/users/me?context=edit&_fields=id,email,name', null, { cls: 'auth_profile', headers: { 'X-WP-Nonce': s.nonce } }),
  setAddress: (c, cart, cu, s) => {
    const email = s ? cu.email : `guest+${__VU}-${Date.now()}@bench.example`;
    const r = store('checkout_internal', 'POST', '/cart/update-customer', { billing_address: addr(cu, email), shipping_address: addr(cu) }, cart, s);
    return r.ok ? { cart: { ...cart, email, cu } } : null;
  },
  // read the rates offered for the address, then choose one (the Store API's own checkout does the same)
  shippingQuote: (c, cart, s) => {
    const q = store('checkout_internal', 'GET', '/cart', null, cart, s);
    const p = q.ok && q.json && (q.json.shipping_rates || [])[0]; const rate = p && (p.shipping_rates || [])[0];
    if (!rate) return null;
    return store('checkout_internal', 'POST', '/cart/select-shipping-rate', { package_id: p.package_id, rate_id: rate.rate_id }, cart, s).ok ? { cart } : null;
  },
  applyCoupon: (c, cart, code, s) => (store('checkout_internal', 'POST', '/cart/apply-coupon', { code }, cart, s, { expect: [400] }).ok ? { cart } : null),
  // the Store API checkout makes the order and calls the gateway's process_payment, which creates the intent
  checkout: (c, cart, s) => {
    const r = store('checkout_internal', 'POST', '/checkout', { billing_address: addr(cart.cu, cart.email), shipping_address: addr(cart.cu),
      payment_method: 'bench_gateway', payment_data: [] }, cart, s, { expect: ['body'] });
    const o = r.json; if (!r.ok || !o || !o.order_id || !o.payment_result) return null;
    const d = (o.payment_result.payment_details || []).find((x) => x.key === 'intent_id');
    return d ? { intentId: d.value, orderId: o.order_id, orderKey: o.order_key } : null;
  },
  // the shopper's return from the gateway: the plugin reads the intent and pays the order (the webhook may have already)
  afterConfirm: (c, cart, pay, confirm, s) => {
    const r = call('POST', '/wp-json/bench/v1/payment-confirm', { order_id: pay.orderId, order_key: pay.orderKey, intent_id: pay.intentId },
      { cls: 'checkout_internal', expect: ['body'] });
    return r.ok && r.json && ['processing', 'completed'].includes(r.json.status) ? { orderRef: String(r.json.order_id) } : null;
  },
  adminLogin: () => ({ at: Date.now() }),   // an Application Password is sent with each request: there is no admin session to open
  // WooCommerce's batch endpoint updates a product's variations together, so 100 SKUs of 20 products take 20 requests
  adminBulkPrice: (c, a, items) => {
    const by = {}; for (const v of items) (by[v.product_id] = by[v.product_id] || []).push(v);
    let last = null;
    for (const [pid, vs] of Object.entries(by)) last = admin('POST', `/products/${pid}/variations/batch`, { update: vs.map((v) => ({ id: Number(v.id), regular_price: (v.price_minor / 100).toFixed(2) })) });
    return last;
  },
  adminBulkStock: (c, a, items, qty) => {
    const by = {}; for (const v of items) (by[v.product_id] = by[v.product_id] || []).push(v);
    let last = null;
    for (const [pid, vs] of Object.entries(by)) last = admin('POST', `/products/${pid}/variations/batch`, { update: vs.map((v) => ({ id: Number(v.id), manage_stock: true, stock_quantity: qty })) });
    return last;
  },
  adminOrderList: () => admin('GET', '/orders?per_page=50&orderby=date&order=desc&_fields=id,number,status,total', null),
  // WooCommerce's product CSV export runs in the admin screen, not the REST API (engine.yaml parity_gaps): the stand-in reads
  // the largest page the REST API gives (100 products) with SKU, name and price
  adminExport: () => admin('GET', '/products?per_page=100&_fields=sku,name,price', null),
  fuzzTargets: () => {
    const v = H().products[0].variants[0];
    return [
      { method: 'POST', url: `${S}/cart/add-item`, body: '{"id": ', expect: [400] },
      { method: 'POST', url: `${S}/cart/add-item`, body: '{' + '"a":'.repeat(2000), expect: [400] },
      { method: 'GET', url: `${S}/products?search=${encodeURIComponent("' OR 1=1--" + 'x'.repeat(3000))}`, body: null, expect: [400, 'body'] },
      { method: 'GET', url: '/wp-json/wc/v3/customers', body: null, expect: [401, 403] },
      { method: 'POST', url: `${S}/cart/add-item`, body: { id: Number(v.id), quantity: -5 }, expect: [400, 'body'] },
      { method: 'POST', url: '/wp-login.php', body: 'log=%3Cscript%3Ealert(1)%3C%2Fscript%3E&pwd=x', expect: [200, 400, 'body'] },
      { method: 'GET', url: '/wp-json/wc/v3/orders', body: null, expect: [401, 403] },
      { method: 'GET', url: `${S}/products?per_page=1000000`, body: null, expect: [400, 'body'] },
    ];
  },
};
export default A;
