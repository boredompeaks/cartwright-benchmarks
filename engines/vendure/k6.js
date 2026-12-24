// Vendure 3.6 adapter (GraphQL shop and admin APIs, bearer sessions in the vendure-auth-token header).
import { call, H, uid } from '../../k6/lib/core.js';
const STATES = { MH: 'Maharashtra', KA: 'Karnataka', TN: 'Tamil Nadu', TG: 'Telangana', DL: 'Delhi', WB: 'West Bengal', GJ: 'Gujarat' };
const X = () => H().extra;
const tok = (cart, s) => (s && s.token) || (cart && cart.token) || null;
const auth = (t) => (t ? { Authorization: `Bearer ${t}` } : {});
const newTok = (r) => (r.res.headers['Vendure-Auth-Token'] || r.res.headers['vendure-auth-token'] || null);
function shop(cls, query, variables, t, opts = {}) { return call('POST', '/shop-api', { query, variables }, { cls, headers: auth(t), ...opts }); }
function admin(query, variables, a) { return call('POST', '/admin-api', { query, variables }, { cls: 'admin_bulk', headers: auth(a && a.token) }); }
// a GraphQL error, or an ErrorResult union member (errorCode) on a 200, is an application error
function bodyError(j) {
  if (!j) return null;
  if (j.errors && j.errors.length) return j.errors[0].message || 'graphql error';
  if (j.data) for (const v of Object.values(j.data)) if (v && typeof v === 'object' && v.errorCode) return v.errorCode;
  return null;
}
const d = (r, k) => r.json && r.json.data && r.json.data[k];
const ORDER_F = 'id code state totalWithTax lines { id quantity productVariant { id } }';
const addr = (cu) => ({ fullName: `${cu.first_name} ${cu.last_name}`, streetLine1: cu.address.line1, city: cu.address.city, postalCode: cu.address.postal_code,
  countryCode: 'IN', province: STATES[cu.address.state], phoneNumber: cu.phone });
const SEARCH_F = 'totalItems items { productId productName slug priceWithTax { ... on PriceRange { min max } ... on SinglePrice { value } } }';

const A = {
  name: 'vendure',
  bodyError,
  home: () => shop('browse_cached', `query { collections(options: { take: 10, topLevelOnly: true }) { items { id name slug } } search(input: { take: 8, groupByProduct: true }) { ${SEARCH_F} } }`),
  list: (c, page, cat) => shop(cat ? 'browse_uncached' : 'browse_cached', `query L($i: SearchInput!) { search(input: $i) { ${SEARCH_F} } }`,
    { i: { take: 24, skip: (Math.max(1, page) - 1) * 24, groupByProduct: true, sort: { name: 'ASC' }, ...(cat ? { collectionSlug: cat.slug } : {}) } }),
  // Vendure's database search has no price-range filter (only its Elasticsearch plugin does; engine.yaml parity_gaps):
  // the filter is the category ordered by price
  filter: (c, cat) => shop('browse_uncached', `query F($i: SearchInput!) { search(input: $i) { ${SEARCH_F} } }`,
    { i: { take: 24, groupByProduct: true, collectionSlug: cat.slug, sort: { price: 'ASC' } } }),
  search: (c, q) => shop('search', `query S($t: String!) { search(input: { term: $t, take: 24, groupByProduct: true }) { ${SEARCH_F} } }`, { t: q }),
  pdp: (c, p) => shop('browse_cached', 'query P($s: String!) { product(slug: $s) { id name description collections { name } facetValues { name facet { code } } variants { id sku name priceWithTax stockLevel } } }', { s: p.slug }),
  // Vendure has no "create cart" call: the active order appears with the first item. A signed-in customer keeps one active
  // order, so starting a new cart empties what an earlier visit left, and takes an order left at the payment step back to
  // AddingItems first (what a storefront does when the shopper returns to the cart). Vendure's own mutations throughout.
  cartCreate: (c, s) => {
    if (!s) return { token: null };
    const q = shop('cart_get', 'query { activeOrder { id state lines { id } } }', {}, s.token);
    if (!q.ok) return null;
    const o = d(q, 'activeOrder');
    if (!o || !o.lines.length) return { token: null };
    const back = o.state === 'ArrangingPayment' ? 't: transitionOrderToState(state: "AddingItems") { ... on Order { id } ... on ErrorResult { errorCode } } ' : '';
    const r = shop('cart_mutation', `mutation { ${back}r: removeAllOrderLines { ... on Order { id } ... on ErrorResult { errorCode } } }`, {}, s.token);
    return r.ok ? { token: null } : null;
  },
  cartGet: (c, cart, s) => shop('cart_get', `query { activeOrder { ${ORDER_F} } }`, {}, tok(cart, s)),
  cartAdd: (c, cart, v, qty, s) => {
    const r = shop('cart_mutation', `mutation A($v: ID!, $q: Int!) { addItemToOrder(productVariantId: $v, quantity: $q) { ... on Order { ${ORDER_F} } ... on ErrorResult { errorCode message } } }`,
      { v: v.id, q: qty }, tok(cart, s));
    const o = d(r, 'addItemToOrder'); if (!r.ok || !o || !o.lines) return null;
    const l = o.lines.find((x) => x.productVariant.id === String(v.id));
    return { line: l && l.id, cart: { ...cart, token: (s && s.token) || newTok(r) || cart.token, lines: o.lines.length } };
  },
  cartUpdate: (c, cart, line, qty, s) => (shop('cart_mutation', 'mutation U($l: ID!, $q: Int!) { adjustOrderLine(orderLineId: $l, quantity: $q) { ... on Order { id } ... on ErrorResult { errorCode } } }', { l: line, q: qty }, tok(cart, s)).ok ? {} : null),
  cartRemove: (c, cart, line, s) => (shop('cart_mutation', 'mutation R($l: ID!) { removeOrderLine(orderLineId: $l) { ... on Order { id } ... on ErrorResult { errorCode } } }', { l: line }, tok(cart, s)).ok ? {} : null),
  login: (c, cu) => {
    const r = shop('auth_login', 'mutation L($u: String!, $p: String!) { login(username: $u, password: $p) { ... on CurrentUser { id } ... on ErrorResult { errorCode } } }', { u: cu.email, p: cu.password }, null, { expect: ['body'] });
    const u = d(r, 'login'); const t = newTok(r); return r.ok && u && u.id && t ? { token: t } : null;
  },
  // Vendure sessions are server-side and slide on use; there is no refresh token, so "refresh" is an authenticated read
  refresh: (c, s) => (shop('auth_refresh', 'query { me { id } }', {}, s.token).ok ? s : null),
  logout: (c, s) => shop('auth_logout', 'mutation { logout { success } }', {}, s.token),   // revokes the session server-side
  profile: (c, s) => shop('auth_profile', 'query { activeCustomer { id emailAddress addresses { id } orders(options: { take: 5 }) { items { id code } } } }', {}, s.token),
  setAddress: (c, cart, cu, s) => {
    const guest = s ? '' : 'c: setCustomerForOrder(input: $cu) { ... on Order { id } ... on ErrorResult { errorCode } } ';
    const r = shop('checkout_internal', `mutation S(${s ? '' : '$cu: CreateCustomerInput!, '}$a: CreateAddressInput!) { ${guest}s: setOrderShippingAddress(input: $a) { ... on Order { id } ... on ErrorResult { errorCode } } b: setOrderBillingAddress(input: $a) { ... on Order { id } ... on ErrorResult { errorCode } } }`,
      { ...(s ? {} : { cu: { emailAddress: `guest+${uid()}@bench.example`, firstName: cu.first_name, lastName: cu.last_name } }), a: addr(cu) }, tok(cart, s));
    return r.ok ? { cart } : null;
  },
  shippingQuote: (c, cart, s) => {
    const q = shop('checkout_internal', 'query { eligibleShippingMethods { id price } }', {}, tok(cart, s));
    const m = q.ok && (d(q, 'eligibleShippingMethods') || [])[0]; if (!m) return null;
    return shop('checkout_internal', 'mutation M($m: [ID!]!) { setOrderShippingMethod(shippingMethodId: $m) { ... on Order { totalWithTax } ... on ErrorResult { errorCode } } }', { m: [m.id] }, tok(cart, s)).ok ? { cart } : null;
  },
  applyCoupon: (c, cart, code, s) => (shop('checkout_internal', 'mutation P($c: String!) { applyCouponCode(couponCode: $c) { ... on Order { id } ... on ErrorResult { errorCode } } }', { c: code }, tok(cart, s), { expect: ['body'] }).ok ? { cart } : null),
  // move the order to ArrangingPayment and have the plugin create the gateway intent (one document, run in order)
  checkout: (c, cart, s) => {
    const r = shop('checkout_internal', 'mutation T { t: transitionOrderToState(state: "ArrangingPayment") { ... on Order { id state } ... on ErrorResult { errorCode message } } i: createBenchPaymentIntent { intentId } }', {}, tok(cart, s), { expect: ['body'] });
    const i = d(r, 'i'); return r.ok && i && i.intentId ? { intentId: i.intentId } : null;
  },
  // after the shopper's confirm: add the payment; the handler reads the intent at the gateway before settling
  afterConfirm: (c, cart, pay, confirm, s) => {
    const r = shop('checkout_internal', 'mutation F($i: String!) { addPaymentToOrder(input: { method: "bench-gateway", metadata: { intentId: $i } }) { ... on Order { id code state } ... on ErrorResult { errorCode message } } }', { i: pay.intentId }, tok(cart, s), { expect: ['body'] });
    const o = d(r, 'addPaymentToOrder'); return o && o.code && o.state === 'PaymentSettled' ? { orderRef: o.code } : null;
  },
  adminLogin: () => {
    const r = admin('mutation L($u: String!, $p: String!) { login(username: $u, password: $p) { ... on CurrentUser { id } ... on ErrorResult { errorCode } } }', { u: X().admin_email, p: X().admin_password });
    const t = newTok(r); return r.ok && t ? { token: t, at: Date.now() } : null;
  },
  // Vendure updates many variants in one mutation, so the 100-SKU price batch is one request (its own bulk path)
  adminBulkPrice: (c, a, items) => admin('mutation P($i: [UpdateProductVariantInput!]!) { updateProductVariants(input: $i) { id } }',
    { i: items.map((v) => ({ id: v.id, price: v.price_minor })) }, a),
  adminBulkStock: (c, a, items, qty) => admin('mutation S($i: [UpdateProductVariantInput!]!) { updateProductVariants(input: $i) { id } }',
    { i: items.map((v) => ({ id: v.id, stockLevels: [{ stockLocationId: X().stock_location_id, stockOnHand: qty }] })) }, a),
  adminOrderList: (c, a) => admin('query { orders(options: { take: 50, sort: { createdAt: DESC } }) { items { id code state totalWithTax } totalItems } }', {}, a),
  // Vendure has no product export (engine.yaml parity_gaps): the stand-in reads every variant's SKU, name and price
  adminExport: (c, a) => admin('query { productVariants(options: { take: 1000 }) { items { sku name price } totalItems } }', {}, a),
  fuzzTargets: () => {
    const v = H().products[0].variants[0];
    return [
      { method: 'POST', url: '/shop-api', body: '{"query": "query { products(options: {', expect: [400] },
      { method: 'POST', url: '/shop-api', body: '{' + '"a":'.repeat(2000), expect: [400] },
      { method: 'POST', url: '/shop-api', body: { query: 'query S($t: String!) { search(input: { term: $t }) { totalItems } }', variables: { t: "' OR 1=1--" + 'x'.repeat(3000) } }, expect: ['body'] },
      { method: 'POST', url: '/admin-api', body: { query: 'query { orders(options: { take: 5 }) { items { id customer { emailAddress } } } }' }, expect: ['body'] },
      { method: 'POST', url: '/shop-api', body: { query: `mutation { addItemToOrder(productVariantId: "${v.id}", quantity: -5) { ... on ErrorResult { errorCode } } }` }, expect: ['body'] },
      { method: 'POST', url: '/shop-api', body: { query: 'mutation { login(username: "<script>alert(1)</script>", password: "x") { ... on ErrorResult { errorCode } } }' }, expect: ['body'] },
      { method: 'POST', url: '/shop-api', body: { query: 'query { administrators { items { emailAddress } } }' }, expect: [400, 'body'] },
      { method: 'POST', url: '/shop-api', body: { query: '{ __typename ' + '{ a '.repeat(300) + '}'.repeat(300) + ' }' }, expect: [400, 'body'] },
    ];
  },
};
export default A;
