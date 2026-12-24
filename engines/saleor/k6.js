// Saleor 3.23 adapter (GraphQL). One request per method, so calibration stays near 1.
import { call, H, uid } from '../../k6/lib/core.js';
const STATES = { MH: 'Maharashtra', KA: 'Karnataka', TN: 'Tamil Nadu', TG: 'Telangana', DL: 'Delhi', WB: 'West Bengal', GJ: 'Gujarat' };
const ch = () => H().extra.channel;
const auth = (s) => (s && s.token ? { Authorization: `Bearer ${s.token}` } : {});
function gql(cls, query, variables, opts = {}) {
  return call('POST', '/graphql/', { query, variables }, { cls, ...opts });
}
// a GraphQL error or a mutation's errors[] on a 200 is an application error
function bodyError(j) {
  if (!j) return null;
  if (j.errors && j.errors.length) return j.errors[0].message || 'graphql error';
  if (j.data) for (const v of Object.values(j.data)) if (v && Array.isArray(v.errors) && v.errors.length) return v.errors[0].code || 'mutation error';
  return null;
}
const d = (r, k) => r.json && r.json.data && r.json.data[k];
const CART_F = 'id lines { id quantity variant { id } } totalPrice { gross { amount currency } } shippingMethods { id } deliveryMethod { ... on ShippingMethod { id } }';
const addr = (cu) => ({ firstName: cu.first_name, lastName: cu.last_name, streetAddress1: cu.address.line1, city: cu.address.city.toUpperCase(),
  postalCode: cu.address.postal_code, country: 'IN', countryArea: STATES[cu.address.state], phone: cu.phone });
const cursors = {};

const A = {
  name: 'saleor',
  bodyError,
  home: () => gql('browse_cached', 'query Home($ch: String!) { shop { name } categories(first: 10, level: 0) { edges { node { id name slug } } } products(first: 8, channel: $ch, sortBy: { field: RATING, direction: DESC }) { edges { node { id name slug thumbnail { url } pricing { priceRange { start { gross { amount } } } } } } } }', { ch: ch() }),
  list: (c, page, cat) => {
    const k = cat ? cat.id : '_'; const after = page > 1 ? cursors[k] || null : null;
    const r = gql(cat ? 'browse_uncached' : 'browse_cached', 'query List($ch: String!, $where: ProductWhereInput, $after: String) { products(first: 24, channel: $ch, where: $where, after: $after, sortBy: { field: NAME, direction: ASC }) { edges { node { id name slug pricing { priceRange { start { gross { amount } } } } } } pageInfo { endCursor hasNextPage } } }',
      { ch: ch(), where: cat ? { category: { oneOf: [cat.id] } } : null, after });
    const pi = d(r, 'products'); if (pi) cursors[k] = pi.pageInfo.endCursor; return r;
  },
  filter: (c, cat) => gql('browse_uncached', 'query Filter($ch: String!, $where: ProductWhereInput) { products(first: 24, channel: $ch, where: $where) { edges { node { id name slug } } } }',
    { ch: ch(), where: { category: { oneOf: [cat.id] }, price: { range: { gte: 500, lte: 5000 } } } }),
  search: (c, q) => gql('search', 'query Search($ch: String!, $q: String!) { products(first: 24, channel: $ch, search: $q) { edges { node { id name slug } } } }', { ch: ch(), q }),
  pdp: (c, p) => gql('browse_cached', 'query Pdp($ch: String!, $slug: String!) { product(slug: $slug, channel: $ch) { id name description category { name } attributes { attribute { slug } values { name } } variants { id sku name quantityAvailable pricing { price { gross { amount } } } } pricing { priceRange { start { gross { amount } } } } } }', { ch: ch(), slug: p.slug }),
  cartCreate: (c, s) => {
    const r = gql('cart_mutation', `mutation C($input: CheckoutCreateInput!) { checkoutCreate(input: $input) { checkout { ${CART_F} } errors { field code } } }`,
      { input: { channel: ch(), lines: [], email: s ? undefined : `guest+${uid()}@bench.example` } }, { headers: auth(s) });
    const co = d(r, 'checkoutCreate'); return r.ok && co.checkout ? { id: co.checkout.id } : null;
  },
  cartGet: (c, cart) => gql('cart_get', `query G($id: ID!) { checkout(id: $id) { ${CART_F} } }`, { id: cart.id }),
  cartAdd: (c, cart, v, qty, s) => {
    const r = gql('cart_mutation', `mutation A($id: ID!, $lines: [CheckoutLineInput!]!) { checkoutLinesAdd(id: $id, lines: $lines) { checkout { ${CART_F} } errors { field code } } }`,
      { id: cart.id, lines: [{ variantId: v.id, quantity: qty }] }, { headers: auth(s) });
    const co = d(r, 'checkoutLinesAdd'); if (!r.ok || !co.checkout) return null;
    const l = co.checkout.lines.find((x) => x.variant.id === v.id);
    return { line: l && l.id, cart: { ...cart, lines: co.checkout.lines.length } };
  },
  cartUpdate: (c, cart, line, qty) => (gql('cart_mutation', 'mutation U($id: ID!, $l: [CheckoutLineUpdateInput!]!) { checkoutLinesUpdate(id: $id, lines: $l) { checkout { id } errors { field code } } }', { id: cart.id, l: [{ lineId: line, quantity: qty }] }).ok ? {} : null),
  cartRemove: (c, cart, line) => (gql('cart_mutation', 'mutation D($id: ID!, $ids: [ID!]!) { checkoutLinesDelete(id: $id, linesIds: $ids) { checkout { id } errors { field code } } }', { id: cart.id, ids: [line] }).ok ? {} : null),
  login: (c, cu) => {
    const r = gql('auth_login', 'mutation L($e: String!, $p: String!) { tokenCreate(email: $e, password: $p) { token refreshToken errors { field code } } }', { e: cu.email, p: cu.password }, { expect: ['body'] });
    const t = d(r, 'tokenCreate'); return r.ok && t && t.token ? { token: t.token, refresh: t.refreshToken } : null;
  },
  refresh: (c, s) => { const r = gql('auth_refresh', 'mutation R($t: String!) { tokenRefresh(refreshToken: $t) { token errors { code } } }', { t: s.refresh }); const t = d(r, 'tokenRefresh'); return r.ok && t.token ? { ...s, token: t.token } : null; },
  logout: () => null,   // Saleor JWTs are stateless: logout is client-side only (engine.yaml parity_gaps)
  profile: (c, s) => gql('auth_profile', 'query Me { me { id email defaultShippingAddress { id } orders(first: 5) { edges { node { id number } } } } }', {}, { headers: auth(s) }),
  setAddress: (c, cart, cu, s) => {
    const r = gql('checkout_internal', `mutation S($id: ID!, $a: AddressInput!) { s: checkoutShippingAddressUpdate(id: $id, shippingAddress: $a) { checkout { shippingMethods { id } } errors { field code } } b: checkoutBillingAddressUpdate(id: $id, billingAddress: $a) { checkout { id } errors { field code } } }`,
      { id: cart.id, a: addr(cu) }, { headers: auth(s) });
    const x = d(r, 's'); return r.ok && x.checkout ? { cart: { ...cart, ship: (x.checkout.shippingMethods[0] || {}).id } } : null;
  },
  shippingQuote: (c, cart, s) => {
    if (!cart.ship) return null;
    const r = gql('checkout_internal', 'mutation M($id: ID!, $m: ID!) { checkoutDeliveryMethodUpdate(id: $id, deliveryMethodId: $m) { checkout { totalPrice { gross { amount } } } errors { field code } } }', { id: cart.id, m: cart.ship }, { headers: auth(s) });
    return r.ok ? { cart } : null;
  },
  applyCoupon: (c, cart, code, s) => (gql('checkout_internal', 'mutation P($id: ID!, $c: String!) { checkoutAddPromoCode(id: $id, promoCode: $c) { checkout { id } errors { field code } } }', { id: cart.id, c: code }, { headers: auth(s), expect: ['body'] }).ok ? { cart } : null),
  // the payment app creates the gateway intent server-side and returns its id in `data`
  checkout: (c, cart, s) => {
    const r = gql('checkout_internal', 'mutation T($id: ID!, $g: PaymentGatewayToInitialize!) { transactionInitialize(id: $id, paymentGateway: $g) { transaction { id } transactionEvent { type } data errors { field code message } } }',
      { id: cart.id, g: { id: 'bench.payments', data: {} } }, { headers: auth(s), expect: ['body'] });
    const t = d(r, 'transactionInitialize');
    return r.ok && t.transaction && t.data && t.data.intentId ? { intentId: t.data.intentId, tx: t.transaction.id } : null;
  },
  // after the shopper's confirm: Saleor asks the app for the intent's state, then completes the checkout (one request, run in order)
  afterConfirm: (c, cart, pay, confirm, s) => {
    const r = gql('checkout_internal', 'mutation F($tx: ID!, $id: ID!) { transactionProcess(id: $tx) { transactionEvent { type } errors { code } } checkoutComplete(id: $id) { order { id number total { gross { amount } } } errors { field code } } }',
      { tx: pay.tx, id: cart.id }, { headers: auth(s), expect: ['body'] });
    const o = d(r, 'checkoutComplete'); return o && o.order ? { orderRef: o.order.id } : null;
  },
  adminLogin: () => {
    const x = H().extra; const r = gql('admin_bulk', 'mutation L($e: String!, $p: String!) { tokenCreate(email: $e, password: $p) { token refreshToken errors { code } } }', { e: x.admin_email, p: x.admin_password });
    const t = d(r, 'tokenCreate'); return t && t.token ? { token: t.token, refresh: t.refreshToken, at: Date.now() } : null;
  },
  // Saleor's bulk variant update is per product (and it caps a document at 4 mutations), so 100 SKUs of 20 products
  // take 20 requests: the engine's own bulk path, counted by calibration.
  adminBulkPrice: (c, a, items) => {
    const by = {}; for (const v of items) (by[v.product_id] = by[v.product_id] || []).push(v);
    let last = null;
    for (const [pid, vs] of Object.entries(by)) {
      last = gql('admin_bulk', 'mutation P($p: ID!, $v: [ProductVariantBulkUpdateInput!]!) { productVariantBulkUpdate(product: $p, variants: $v) { count errors { field code } } }',
        { p: pid, v: vs.map((v) => ({ id: v.id, channelListings: { update: [{ channelListing: v.listing_id, price: (v.price_minor / 100).toFixed(2) }] } })) }, { headers: auth(a) });
    }
    return last;
  },
  adminBulkStock: (c, a, items, qty) => gql('admin_bulk', 'mutation S($s: [StockBulkUpdateInput!]!) { stockBulkUpdate(stocks: $s) { results { errors { code } } errors { code } } }',
    { s: items.map((v) => ({ variantId: v.id, warehouseId: H().extra.warehouse_id, quantity: qty })) }, { headers: auth(a) }),
  adminOrderList: (c, a, page) => gql('admin_bulk', 'query O { orders(first: 50, sortBy: { field: NUMBER, direction: DESC }) { edges { node { id number status total { gross { amount } } } } } }', {}, { headers: auth(a) }),
  adminExport: (c, a) => gql('admin_bulk', 'mutation E { exportProducts(input: { scope: ALL, fileType: CSV, exportInfo: { fields: [NAME, VARIANT_SKU] } }) { exportFile { id status } errors { field code } } }', {}, { headers: auth(a) }),
  fuzzTargets: () => {
    const p = H().products[0];
    return [
      { method: 'POST', url: '/graphql/', body: '{"query": "query { products(first:', expect: [400] },
      { method: 'POST', url: '/graphql/', body: '{' + '"a":'.repeat(2000), expect: [400] },
      { method: 'POST', url: '/graphql/', body: { query: 'query P($s: String!, $c: String!) { product(slug: $s, channel: $c) { id } }', variables: { s: "' OR 1=1--" + 'x'.repeat(3000), c: 'default-channel' } }, expect: ['body'] },
      { method: 'POST', url: '/graphql/', body: { query: 'query { orders(first: 5) { edges { node { id userEmail } } } }' }, expect: ['body'] },
      { method: 'POST', url: '/graphql/', body: { query: 'mutation { checkoutLinesAdd(id: "Q2hlY2tvdXQ6bm9wZQ==", lines: [{ variantId: "bad", quantity: -5 }]) { errors { code } } }' }, expect: ['body'] },
      { method: 'POST', url: '/graphql/', body: { query: 'mutation { tokenCreate(email: "<script>alert(1)</script>", password: "x") { errors { code } } }' }, expect: ['body'] },
      { method: 'POST', url: '/graphql/', body: { query: `query { product(id: "${p.id}") { id privateMetadata { key } } }` }, expect: ['body'] },
      { method: 'POST', url: '/graphql/', body: { query: '{ __typename ' + '{ a '.repeat(300) + '}'.repeat(300) + ' }' }, expect: [400, 'body'] },
    ];
  },
};
export default A;
