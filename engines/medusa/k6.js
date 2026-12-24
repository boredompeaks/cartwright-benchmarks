// Medusa 2.24 adapter (REST store and admin API). Every store request carries the publishable key, as Medusa requires.
import { call, H, uid } from '../../k6/lib/core.js';
const STATES = { MH: 'Maharashtra', KA: 'Karnataka', TN: 'Tamil Nadu', TG: 'Telangana', DL: 'Delhi', WB: 'West Bengal', GJ: 'Gujarat' };
const X = () => H().extra;
const hdr = (s, extra) => Object.assign({ 'x-publishable-api-key': X().publishable_key }, s && s.token ? { Authorization: `Bearer ${s.token}` } : {}, extra || {});
const get = (cls, url, s, o = {}) => call('GET', url, null, { cls, headers: hdr(s), ...o });
const post = (cls, url, body, s, o = {}) => call('POST', url, body, { cls, headers: hdr(s), ...o });
const reg = () => `region_id=${X().region_id}`;
const LIST_F = 'fields=id,title,handle,thumbnail,*variants.calculated_price';
// Medusa answers a failed cart completion with HTTP 200 and {type: "cart", error}; that is an application error
function bodyError(j) {
  if (j && j.type === 'cart' && j.error) return j.error.message || 'cart completion failed';
  return null;
}
const addr = (cu) => ({ first_name: cu.first_name, last_name: cu.last_name, address_1: cu.address.line1, city: cu.address.city, country_code: 'in',
  postal_code: cu.address.postal_code, province: STATES[cu.address.state], phone: cu.phone });
const cartOf = (r) => r.ok && r.json && r.json.cart;

const A = {
  name: 'medusa',
  bodyError,
  // REST has no multi-query document: the home page is the category tree plus a product row (2 requests; calibration counts them)
  home: (c) => { get('browse_cached', '/store/product-categories?parent_category_id=null&limit=10&fields=id,name,handle');
    return get('browse_cached', `/store/products?limit=8&order=-created_at&${LIST_F}&${reg()}`); },
  list: (c, page, cat) => get(cat ? 'browse_uncached' : 'browse_cached',
    `/store/products?limit=24&offset=${(Math.max(1, page) - 1) * 24}&order=title&${LIST_F}&${reg()}${cat ? `&category_id[]=${cat.id}` : ''}`),
  // Medusa's store API has no price-range filter (engine.yaml parity_gaps); the filter is category + newest first
  filter: (c, cat) => get('browse_uncached', `/store/products?limit=24&category_id[]=${cat.id}&order=-created_at&${LIST_F}&${reg()}`),
  search: (c, q) => get('search', `/store/products?limit=24&q=${encodeURIComponent(q)}&fields=id,title,handle&${reg()}`),
  pdp: (c, p) => get('browse_cached', `/store/products?handle=${encodeURIComponent(p.slug)}&fields=id,title,description,*categories,*options,*variants.calculated_price,+variants.inventory_quantity&${reg()}`),
  cartCreate: (c, s) => {
    const r = post('cart_mutation', '/store/carts', { region_id: X().region_id, ...(s ? {} : { email: `guest+${uid()}@bench.example` }) }, s);
    const k = cartOf(r); return k ? { id: k.id } : null;
  },
  cartGet: (c, cart, s) => get('cart_get', `/store/carts/${cart.id}`, s),
  cartAdd: (c, cart, v, qty, s) => {
    const k = cartOf(post('cart_mutation', `/store/carts/${cart.id}/line-items`, { variant_id: v.id, quantity: qty }, s));
    if (!k) return null;
    const l = (k.items || []).find((x) => x.variant_id === v.id);
    return { line: l && l.id, cart: { ...cart, lines: (k.items || []).length } };
  },
  cartUpdate: (c, cart, line, qty, s) => (post('cart_mutation', `/store/carts/${cart.id}/line-items/${line}`, { quantity: qty }, s).ok ? {} : null),
  cartRemove: (c, cart, line, s) => (call('DELETE', `/store/carts/${cart.id}/line-items/${line}`, null, { cls: 'cart_mutation', headers: hdr(s) }).ok ? {} : null),
  login: (c, cu) => {
    const r = post('auth_login', '/auth/customer/emailpass', { email: cu.email, password: cu.password }, null, { expect: [401] });
    return r.ok && r.json && r.json.token ? { token: r.json.token } : null;
  },
  refresh: (c, s) => { const r = post('auth_refresh', '/auth/token/refresh', {}, s); return r.ok && r.json && r.json.token ? { ...s, token: r.json.token } : null; },
  logout: () => null,   // Medusa's bearer JWTs are stateless: no server-side revocation (engine.yaml parity_gaps), as with Saleor
  profile: (c, s) => { get('auth_profile', '/store/customers/me?fields=id,email,*addresses', s); return get('auth_profile', '/store/orders?limit=5&fields=id,display_id,total', s); },
  setAddress: (c, cart, cu, s) => {
    const k = cartOf(post('checkout_internal', `/store/carts/${cart.id}`, { ...(s ? {} : { email: cu.email }), shipping_address: addr(cu), billing_address: addr(cu) }, s));
    return k ? { cart } : null;
  },
  shippingQuote: (c, cart, s) => {
    const r = get('checkout_internal', `/store/shipping-options?cart_id=${cart.id}`, s);
    const o = r.ok && r.json && (r.json.shipping_options || [])[0]; if (!o) return null;
    return cartOf(post('checkout_internal', `/store/carts/${cart.id}/shipping-methods`, { option_id: o.id }, s)) ? { cart } : null;
  },
  // an unknown, expired or used-up code is a declared rejection (HTTP 400), not an engine failure
  applyCoupon: (c, cart, code, s) => (post('checkout_internal', `/store/carts/${cart.id}/promotions`, { promo_codes: [code] }, s, { expect: [400] }).ok ? { cart } : null),
  // payment collection, then a session: the provider creates the gateway intent server-side and returns its id
  checkout: (c, cart, s) => {
    const pc = post('checkout_internal', '/store/payment-collections', { cart_id: cart.id }, s);
    const id = pc.ok && pc.json && pc.json.payment_collection && pc.json.payment_collection.id; if (!id) return null;
    const r = post('checkout_internal', `/store/payment-collections/${id}/payment-sessions`, { provider_id: 'pp_bench-gateway_gateway' }, s);
    const ps = r.ok && r.json && r.json.payment_collection && (r.json.payment_collection.payment_sessions || [])[0];
    return ps && ps.data && ps.data.intent_id ? { intentId: ps.data.intent_id, session: ps.id } : null;
  },
  // after the shopper's confirm: complete the cart; Medusa asks the provider for the intent's state while authorizing
  afterConfirm: (c, cart, pay, confirm, s) => {
    const r = post('checkout_internal', `/store/carts/${cart.id}/complete`, {}, s, { expect: ['body'] });
    return r.json && r.json.type === 'order' && r.json.order ? { orderRef: r.json.order.id } : null;
  },
  adminLogin: () => {
    const r = call('POST', '/auth/user/emailpass', { email: X().admin_email, password: X().admin_password }, { cls: 'admin_bulk' });
    return r.ok && r.json && r.json.token ? { token: r.json.token, at: Date.now() } : null;
  },
  // Medusa's bulk variant update is per product (variants/batch), so 100 SKUs of 20 products take 20 requests, as with Saleor
  adminBulkPrice: (c, a, items) => {
    const by = {}; for (const v of items) (by[v.product_id] = by[v.product_id] || []).push(v);
    let last = null;
    for (const [pid, vs] of Object.entries(by)) {
      last = call('POST', `/admin/products/${pid}/variants/batch`, { update: vs.map((v) => ({ id: v.id, prices: [{ currency_code: 'inr', amount: v.price_minor / 100 }] })) },
        { cls: 'admin_bulk', headers: { Authorization: `Bearer ${a.token}` } });
    }
    return last;
  },
  adminBulkStock: (c, a, items, qty) => call('POST', '/admin/inventory-items/location-levels/batch',
    { update: items.map((v) => ({ inventory_item_id: v.inventory_item_id, location_id: X().location_id, stocked_quantity: qty })) },
    { cls: 'admin_bulk', headers: { Authorization: `Bearer ${a.token}` } }),
  adminOrderList: (c, a) => call('GET', '/admin/orders?limit=50&order=-created_at&fields=id,display_id,status,total', null, { cls: 'admin_bulk', headers: { Authorization: `Bearer ${a.token}` } }),
  adminExport: (c, a) => call('POST', '/admin/products/export', {}, { cls: 'admin_bulk', headers: { Authorization: `Bearer ${a.token}` } }),
  fuzzTargets: () => {
    const h = { 'x-publishable-api-key': X().publishable_key };
    const v = H().products[0].variants[0];
    return [
      { method: 'POST', url: '/store/carts', headers: h, body: '{"region_id": ', expect: [400] },
      { method: 'POST', url: '/store/carts', headers: h, body: '{' + '"a":'.repeat(2000), expect: [400] },
      { method: 'GET', url: `/store/products?q=${encodeURIComponent("' OR 1=1--" + 'x'.repeat(3000))}`, headers: h, expect: [200, 400, 414] },
      { method: 'GET', url: '/admin/orders?limit=5', expect: [401] },
      { method: 'POST', url: '/store/carts/cart_nope/line-items', headers: h, body: { variant_id: v.id, quantity: -5 }, expect: [400, 404] },
      { method: 'POST', url: '/auth/customer/emailpass', body: { email: '<script>alert(1)</script>', password: 'x' }, expect: [400, 401] },
      { method: 'GET', url: '/store/products?limit=1', expect: [400] },                       // no publishable key
      { method: 'POST', url: '/store/carts', headers: h, body: JSON.stringify({ region_id: X().region_id, metadata: JSON.parse('{' + '"a":{'.repeat(300) + '}'.repeat(300) + '}') }), expect: [200, 400] },
    ];
  },
};
export default A;
