// Reference adapter (fake engine). Real adapters implement the same methods against their engine's API.
import { call, H } from '../../k6/lib/core.js';
const auth = (s) => (s ? { Authorization: `Bearer ${s.token}` } : {});
const A = {
  name: 'fake',
  bodyError: (j) => (j && j.error ? j.error : null),
  home: () => call('GET', '/store/home', null, { cls: 'browse_cached' }),
  list: (c, page, cat) => call('GET', `/store/products?page=${page}${cat ? `&cat=${cat.id}` : ''}`, null, { cls: cat ? 'browse_uncached' : 'browse_cached' }),
  filter: (c, cat) => call('GET', `/store/products?cat=${cat.id}&page=2`, null, { cls: 'browse_uncached' }),
  search: (c, q) => call('GET', `/store/search?q=${encodeURIComponent(q)}`, null, { cls: 'search' }),
  pdp: (c, p) => call('GET', `/store/products/${p.id}`, null, { cls: 'browse_cached' }),
  cartCreate: () => { const r = call('POST', '/store/carts', {}, { cls: 'cart_mutation' }); return r.ok ? { id: r.json.id } : null; },
  cartGet: (c, cart) => call('GET', `/store/carts/${cart.id}`, null, { cls: 'cart_get' }),
  cartAdd: (c, cart, v, qty) => { const r = call('POST', `/store/carts/${cart.id}/lines`, { sku: v.sku, qty }, { cls: 'cart_mutation' }); return r.ok ? { line: r.json.line } : null; },
  cartUpdate: (c, cart, line, qty) => call('PATCH', `/store/carts/${cart.id}/lines/${line}`, { qty }, { cls: 'cart_mutation' }).ok ? {} : null,
  cartRemove: (c, cart, line) => call('DELETE', `/store/carts/${cart.id}/lines/${line}`, null, { cls: 'cart_mutation' }).ok ? {} : null,
  login: (c, cu) => { const r = call('POST', '/auth/login', { email: cu.email, password: cu.password }, { cls: 'auth_login' }); return r.ok ? { token: r.json.token } : null; },
  refresh: (c, s) => { const r = call('POST', '/auth/refresh', {}, { cls: 'auth_refresh', headers: auth(s) }); return r.ok ? { token: r.json.token } : null; },
  logout: (c, s) => call('POST', '/auth/logout', {}, { cls: 'auth_refresh', headers: auth(s) }),
  profile: (c, s) => call('GET', '/me', null, { cls: 'auth_profile', headers: auth(s) }),
  setAddress: (c, cart, cu) => (call('POST', `/store/carts/${cart.id}/address`, cu.address, { cls: 'checkout_internal' }).ok ? {} : null),
  shippingQuote: (c, cart) => (call('POST', `/store/carts/${cart.id}/shipping`, {}, { cls: 'checkout_internal' }).ok ? {} : null),
  applyCoupon: (c, cart, code) => (call('POST', `/store/carts/${cart.id}/coupon`, { code }, { cls: 'checkout_internal', expect: [400] }).ok ? {} : null),
  checkout: (c, cart) => { const r = call('POST', `/store/carts/${cart.id}/checkout`, {}, { cls: 'checkout_internal', expect: [409] }); return r.ok ? { orderRef: r.json.order, intentId: r.json.intent } : null; },
  adminLogin: () => ({ token: 'admin-token' }),
  adminBulkPrice: (c, a, items) => call('POST', '/admin/variants/price', { items: items.map((v) => ({ sku: v.sku, price_minor: v.price_minor })) }, { cls: 'admin_bulk', headers: auth(a) }),
  adminBulkStock: (c, a, items, qty) => call('POST', '/admin/variants/stock', { items: items.map((v) => ({ sku: v.sku, stock: qty })) }, { cls: 'admin_bulk', headers: auth(a) }),
  adminOrderList: (c, a, page) => call('GET', `/admin/orders?page=${page}`, null, { cls: 'admin_bulk', headers: auth(a) }),
  adminExport: (c, a) => call('POST', '/admin/export', {}, { cls: 'admin_bulk', headers: auth(a) }),
  fuzzTargets: () => {
    const p = H().products[0];
    return [
      { method: 'POST', url: '/store/carts/x/lines', body: '{"sku": ', expect: [400, 404] },
      { method: 'POST', url: '/store/carts', body: '{' + '"a":'.repeat(2000), expect: [400] },
      { method: 'GET', url: "/store/search?q=' OR 1=1--", expect: [200] },
      { method: 'GET', url: '/store/search?q=<script>alert(1)</script>', expect: [200] },
      { method: 'GET', url: '/store/products/does-not-exist-999', expect: [404] },
      { method: 'POST', url: '/admin/variants/price', body: { items: [] }, expect: [401, 403] },
      { method: 'POST', url: '/auth/login', body: { email: 'x'.repeat(5000), password: 1 }, expect: [400, 401, 422] },
      { method: 'GET', url: `/store/products/${p.id}%00`, expect: [400, 404] },
    ];
  },
};
export default A;
