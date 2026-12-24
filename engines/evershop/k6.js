// EverShop 2.4 adapter: storefront GraphQL (/api/graphql) for reads, EverShop's REST cart and checkout routes for writes,
// bearer JWTs from /api/customer/tokens and /api/user/tokens, admin GraphQL (/api/admin/graphql) and REST product routes.
import { call, H } from '../../k6/lib/core.js';
const X = () => H().extra;
const auth = (s) => (s && s.token ? { Authorization: `Bearer ${s.token}` } : {});
const opt = (cls, s, more = {}) => ({ cls, headers: auth(s), ...more });
// EverShop answers a refused call with {"error": {...}} and a GraphQL error with "errors" (and an HTTP 500 for a resolver error)
function bodyError(j) {
  if (!j) return null;
  if (j.errors && j.errors.length) return j.errors[0].message || 'graphql error';
  if (j.error) return j.error.message || 'error';
  return null;
}
const gql = (cls, query, s, more) => call('POST', '/api/graphql', { query }, opt(cls, s, more));
const admin = (query, a) => call('POST', '/api/admin/graphql', { query }, opt('admin_bulk', a));
const f = (k, v, op = 'eq') => `{ key: "${k}", operation: ${op}, value: "${v}" }`;
const LIST_F = 'total items { productId uuid name sku url price { regular { value } } inventory { isInStock } }';
// createCart answers the cart's uuid without its hyphens; every other route takes the uuid
const uuid = (h) => (h && h.length === 32 ? `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}` : h);
const addr = (cu) => ({ recipient: `${cu.first_name} ${cu.last_name}`, telephone: cu.phone, address_line_1: cu.address.line1, locality: cu.address.city,
  administrative_area: `IN-${cu.address.state}`, country: 'IN', postal_code: cu.address.postal_code });
const d = (r) => r.json && r.json.data;
// a signed-in shopper's cart is EverShop's "mine" cart (one per customer); a guest's cart is addressed by its uuid
const itemPath = (cart, s) => (s ? '/api/cart/mine/items' : `/api/cart/${cart.id}/items`);

const A = {
  name: 'evershop',
  bodyError,
  home: () => gql('browse_cached', `query { categories(filters: [${f('limit', 10)}]) { items { categoryId name url } } products(filters: [${f('limit', 8)}]) { ${LIST_F} } }`),
  list: (c, page, cat) => gql(cat ? 'browse_uncached' : 'browse_cached',
    `query { products(filters: [${f('limit', 24)}, ${f('page', Math.max(1, page))}, ${f('ob', 'name')}${cat ? ', ' + f('cat', cat.id) : ''}]) { ${LIST_F} } }`),
  // EverShop has a price-range filter (min_price, max_price) on its product collection
  filter: (c, cat) => gql('browse_uncached',
    `query { products(filters: [${f('limit', 24)}, ${f('cat', cat.id)}, ${f('min_price', 1000)}, ${f('max_price', 50000)}, ${f('ob', 'price')}]) { ${LIST_F} } }`),
  search: (c, q) => gql('search', `query { products(filters: [${f('keyword', String(q).replace(/["\\]/g, ''))}, ${f('limit', 24)}]) { ${LIST_F} } }`),
  pdp: (c, p) => gql('browse_cached', `query { product(id: "${p.id}") { productId name sku description price { regular { value } }
    variantGroup { items { product { productId sku price { regular { value } } inventory { isInStock } } } } } }`),
  // EverShop has no empty-cart call: the cart is made with its first item, so a new cart costs no request here
  cartCreate: () => ({ id: null, qty: {} }),
  cartGet: (c, cart, s) => gql('cart_get', `query { cart(id: "${cart.id}") { uuid grandTotal { value } items { uuid qty productSku } } }`, s),
  cartAdd: (c, cart, v, qty, s) => {
    let r;
    if (!cart.id && !s) r = call('POST', '/api/carts', { items: [{ sku: v.sku, qty }] }, opt('cart_mutation', s));
    else r = call('POST', itemPath(cart, s), { sku: v.sku, qty }, opt('cart_mutation', s));
    const o = d(r); if (!r.ok || !o) return null;
    const item = o.item || (o.items || []).find((x) => x.product_sku === v.sku);
    if (!item) return null;
    const next = { ...cart, id: cart.id || uuid(o.cartId), qty: { ...cart.qty, [item.uuid]: item.qty }, lines: o.count };
    // a signed-in customer's cart may still hold what an earlier visit left; a new cart starts empty (as on Vendure)
    if (!cart.id && s && o.count > 1) {
      const g = gql('cart_get', `query { cart(id: "${next.id}") { items { uuid } } }`, s);
      for (const it of ((d(g) || {}).cart || { items: [] }).items) {
        if (it.uuid !== item.uuid && !call('DELETE', `/api/cart/mine/items/${it.uuid}`, null, opt('cart_mutation', s)).ok) return null;
      }
      next.lines = 1;
    }
    return { line: item.uuid, cart: next };
  },
  // EverShop's quantity update is relative (increase or decrease by n): the adapter knows the line's quantity, so it sends the
  // step that makes it 2 (or 3 when it already is 2), one request either way
  cartUpdate: (c, cart, line, qty, s) => {
    const cur = (cart.qty && cart.qty[line]) || 1; const want = cur === qty ? qty + 1 : qty;
    const r = call('PATCH', s ? `/api/cart/mine/items/${line}` : `/api/cart/${cart.id}/items/${line}`,
      { action: want > cur ? 'increase' : 'decrease', qty: Math.abs(want - cur) }, opt('cart_mutation', s));
    return r.ok ? { cart: { ...cart, qty: { ...cart.qty, [line]: want } } } : null;
  },
  cartRemove: (c, cart, line, s) => (call('DELETE', s ? `/api/cart/mine/items/${line}` : `/api/cart/${cart.id}/items/${line}`, null, opt('cart_mutation', s)).ok ? {} : null),
  login: (c, cu) => {
    const r = call('POST', '/api/customer/tokens', { email: cu.email, password: cu.password }, { cls: 'auth_login', expect: ['body'] });
    const t = d(r); return r.ok && t && t.accessToken ? { token: t.accessToken, refresh: t.refreshToken } : null;
  },
  refresh: (c, s) => {
    const r = call('POST', '/api/customer/token/refresh', { refreshToken: s.refresh }, { cls: 'auth_refresh' });
    const t = d(r); return r.ok && t && t.accessToken ? { ...s, token: t.accessToken, refresh: t.refreshToken || s.refresh } : null;
  },
  logout: () => null,   // EverShop's bearer JWTs are stateless: no server-side revocation (engine.yaml parity_gaps), as with Saleor and Medusa
  profile: (c, s) => gql('auth_profile', 'query { currentCustomer { uuid email fullName addresses { uuid } orders { uuid orderNumber } } }', s),
  setAddress: (c, cart, cu, s) => {
    for (const type of ['shipping', 'billing']) {
      if (!call('POST', `/api/carts/${cart.id}/addresses`, { type, address: addr(cu) }, opt('checkout_internal', s)).ok) return null;
    }
    return { cart: { ...cart, email: s ? null : `guest+${__VU}-${Date.now()}@bench.example` } };
  },
  // read the methods offered for the address, then choose one (EverShop's checkout page does the same)
  shippingQuote: (c, cart, s) => {
    const q = gql('checkout_internal', `query { cart(id: "${cart.id}") { availableShippingMethods { code } } }`, s);
    const m = ((((d(q) || {}).cart) || {}).availableShippingMethods || [])[0]; if (!m) return null;
    return call('POST', `/api/carts/${cart.id}/shippingMethods`, { provider_code: 'core', method_code: m.code }, opt('checkout_internal', s)).ok ? { cart } : null;
  },
  applyCoupon: (c, cart, code, s) => (call('POST', `/api/carts/${cart.id}/coupons`, { coupon: code }, opt('checkout_internal', s, { expect: ['body'] })).ok ? { cart } : null),
  // EverShop's checkout makes the order (payment_status pending, stock taken by its trigger); the payment method goes in the
  // same call. Then the extension creates the gateway intent from the order's own total.
  checkout: (c, cart, s) => {
    const r = call('POST', `/api/carts/${cart.id}/checkout`, { cart_id: cart.id, paymentMethod: 'bench_gateway', customer: { email: cart.email || 'customer@bench.example' } },
      opt('checkout_internal', s, { expect: ['body'] }));
    const o = d(r); if (!r.ok || !o || !o.uuid) return null;
    const i = call('POST', '/api/bench/payment-intents', { order_id: o.uuid }, opt('checkout_internal', s));
    const it = d(i); return i.ok && it && it.intentId ? { intentId: it.intentId, orderUuid: o.uuid } : null;
  },
  // the shopper's return from the gateway: the extension reads the intent and pays the order (the webhook may have already)
  afterConfirm: (c, cart, pay, confirm, s) => {
    const r = call('POST', '/api/bench/payment-confirm', { order_id: pay.orderUuid, intent_id: pay.intentId }, opt('checkout_internal', s, { expect: ['body'] }));
    const o = d(r); return o && o.payment_status === 'bench_captured' ? { orderRef: o.order_id } : null;
  },
  adminLogin: () => {
    const r = call('POST', '/api/user/tokens', { email: X().admin_email, password: X().admin_password }, { cls: 'admin_bulk' });
    const t = d(r); return r.ok && t && t.accessToken ? { token: t.accessToken, at: Date.now() } : null;
  },
  // EverShop has no bulk product update: every variant is a product, updated with its own PATCH, so the 100-SKU batch is
  // 100 requests (Saleor and Medusa batch per product, about 20; Vendure takes the whole batch in one)
  adminBulkPrice: (c, a, items) => {
    let last = null;
    for (const v of items) last = call('PATCH', `/api/products/${v.uuid}`, { price: (v.price_minor / 100).toFixed(2) }, opt('admin_bulk', a));
    return last;
  },
  adminBulkStock: (c, a, items, qty) => {
    let last = null;
    for (const v of items) last = call('PATCH', `/api/products/${v.uuid}`, { qty: String(qty), manage_stock: 1, stock_availability: 1 }, opt('admin_bulk', a));
    return last;
  },
  adminOrderList: (c, a) => admin(`query { orders(filters: [${f('limit', 50)}]) { total items { uuid orderNumber grandTotal { value } paymentStatus { code } } } }`, a),
  // EverShop has no product export (it imports CSV only; engine.yaml parity_gaps): the stand-in reads every product's SKU, name and price
  adminExport: (c, a) => admin(`query { products(filters: [${f('limit', 1000)}]) { total items { sku name price { regular { value } } } } }`, a),
  fuzzTargets: () => {
    const v = H().products[0].variants[0];
    return [
      { method: 'POST', url: '/api/carts', body: '{"items": [{"sku": ', expect: [400] },
      { method: 'POST', url: '/api/graphql', body: '{' + '"a":'.repeat(2000), expect: [400] },
      { method: 'POST', url: '/api/graphql', body: { query: `query { products(filters: [{ key: "keyword", operation: eq, value: "' OR 1=1--${'x'.repeat(3000)}" }]) { total } }` }, expect: ['body'] },
      { method: 'POST', url: '/api/admin/graphql', body: { query: 'query { customers { items { email } } }' }, expect: [401, 403, 'body'] },
      { method: 'POST', url: '/api/carts', body: { items: [{ sku: v.sku, qty: -5 }] }, expect: [400, 'body'] },
      { method: 'POST', url: '/api/customer/tokens', body: { email: '<script>alert(1)</script>', password: 'x' }, expect: [400, 401, 'body'] },
      { method: 'POST', url: '/api/graphql', body: { query: 'query { orders { items { uuid } } }' }, expect: [400, 'body'] },
      { method: 'POST', url: '/api/graphql', body: { query: '{ __typename ' + '{ a '.repeat(300) + '}'.repeat(300) + ' }' }, expect: [400, 'body'] },
    ];
  },
};
export default A;
