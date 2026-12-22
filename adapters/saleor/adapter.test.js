'use strict';

/**
 * Focused unit tests for the Saleor adapter.
 *
 * A tiny local GraphQL HTTP server stands in for Saleor: no stack, no load.
 * They observe what the adapter actually sends and what it returns:
 *   - the capability manifest covers every canonical operation;
 *   - the handle manifest emits a customer pool and no TOTP-less staff pool;
 *   - login/refresh, catalogue, cart/checkout (including COD);
 *   - pay replay (one capture per order) and admin capability gaps;
 *   - invariant row mapping.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

const adapter = require('./adapter');
const capabilities = require('./capabilities.json');

/* ------------------------------------------------------------------------- */
/* Fake GraphQL server                                                       */
/* ------------------------------------------------------------------------- */

function sendJson(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

function base64url(value) {
  return Buffer.from(JSON.stringify(value)).toString('base64url');
}

function jwt(expSeconds) {
  return `${base64url({ alg: 'none', typ: 'JWT' })}.${base64url({ exp: expSeconds, sub: '1' })}.signature`;
}

const ADDRESS = {
  id: 'addr-1',
  firstName: 'Bench',
  lastName: 'Customer',
  streetAddress1: '1 Bench Street',
  streetAddress2: '',
  city: 'Bench City',
  countryArea: 'NY',
  postalCode: '10001',
  country: { code: 'US' },
};

function checkoutFields(overrides = {}) {
  return {
    id: 'checkout-1',
    token: 'checkout-token-1',
    email: 'bench-customer-00000@example.invalid',
    voucherCode: null,
    user: { id: 'VXNlcjox' },
    totalPrice: { gross: { amount: '10.00', currency: 'USD' } },
    lines: [],
    shippingMethods: [],
    ...overrides,
  };
}

function makeHandler(state) {
  return (req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      let body = {};
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      } catch {
        sendJson(res, 400, { errors: [{ message: 'bad json' }] });
        return;
      }
      const query = String(body.query || '');
      const variables = body.variables || {};
      state.requests.push({ query, variables });

      const ok = (data) => sendJson(res, 200, { data });
      const fail = (message, code = 'GRAPHQL_ERROR') => sendJson(res, 200, {
        errors: [{ message, extensions: { code } }],
      });

      if (query.includes('mutation BenchTokenCreate')) {
        const staff = variables.email === 'bench-admin@example.invalid';
        return ok({
          tokenCreate: {
            token: jwt(Math.floor(Date.now() / 1000) + 3600),
            refreshToken: staff ? 'staff-refresh' : 'customer-refresh',
            csrfToken: 'csrf',
            user: { id: staff ? 'VXNlcjoy' : 'VXNlcjox', email: variables.email, isStaff: staff },
            errors: [],
          },
        });
      }
      if (query.includes('mutation BenchTokenRefresh')) {
        return ok({ tokenRefresh: { token: jwt(Math.floor(Date.now() / 1000) + 3600) } });
      }
      if (query.includes('mutation BenchTokensDeactivateAll')) {
        return ok({ tokensDeactivateAll: { errors: [] } });
      }
      if (query.includes('query BenchProducts(')) {
        if (state.authExpireOnce) {
          state.authExpireOnce = false;
          return fail('signature has expired', 'JWT_SIGNATURE_EXPIRED');
        }
        if (variables.search) {
          return ok({
            products: {
              totalCount: 1,
              pageInfo: { hasNextPage: false, endCursor: 'c1' },
              edges: [{ node: { id: 'UHJvZHVjdDox', name: 'Bench Product', slug: 'bench-product-00000' } }],
            },
          });
        }
        const slugs = Array.isArray(variables.slugs) ? variables.slugs : null;
        return ok({
          products: {
            totalCount: 10000,
            pageInfo: { hasNextPage: true, endCursor: 'cursor-2' },
            edges: (slugs || ['bench-product-00000']).map((slug, index) => ({
              node: { id: `UHJvZHVjdDp${index + 1}`, name: `Bench Product ${slug}`, slug },
            })),
          },
        });
      }
      if (query.includes('query BenchOrderByReference')) {
        return ok({ order: variables.externalReference === 'ORD-2024-00000001' ? { id: 'order-1', number: '1' } : null });
      }
      if (query.includes('query BenchShippingZones')) {
        return ok({
          shippingZones: {
            edges: [{
              node: {
                id: 'zone-1',
                name: 'Bench Shipping',
                channels: [{ id: 'channel-1' }],
                shippingMethods: [
                  { id: 'ship-1', name: 'Bench Standard', channelListings: [] },
                  { id: 'ship-2', name: 'Bench Express', channelListings: [] },
                ],
              },
            }],
          },
        });
      }
      if (query.includes('query BenchCustomers')) {
        const email = variables.search;
        return ok({
          customers: {
            totalCount: 1,
            pageInfo: { hasNextPage: false, endCursor: null },
            edges: [{ node: { id: `VXNlcj:${email}`, email, firstName: 'Bench', lastName: 'Customer' } }],
          },
        });
      }
      if (query.includes('query BenchCustomerAddresses')) {
        return ok({
          user: {
            id: variables.id,
            email: 'bench-customer-00001@example.invalid',
            addresses: state.noAddresses ? [] : [ADDRESS],
          },
        });
      }
      if (query.includes('query BenchVouchers')) {
        return ok({
          vouchers: {
            totalCount: 2,
            pageInfo: { hasNextPage: false, endCursor: null },
            edges: [
              { node: { id: 'voucher-1', code: 'BENCH-ONCE-01', singleUse: true, usageLimit: 1, endDate: null, channelListings: [] } },
              { node: { id: 'voucher-2', code: 'BENCH-PCT10-01', singleUse: false, usageLimit: null, endDate: null, channelListings: [] } },
            ],
          },
        });
      }
      if (query.includes('query BenchOrderList')) {
        return ok({ orders: { totalCount: 0, pageInfo: { hasNextPage: false, endCursor: null }, edges: [] } });
      }
      if (query.includes('query BenchProduct(')) {
        if (variables.id !== 'UHJvZHVjdDox') return ok({ product: null });
        return ok({
          product: {
            id: variables.id,
            name: 'Bench Product',
            slug: 'bench-product-00000',
            variants: [
              { id: 'variant-1', sku: 'BENCH-00000-S', name: 'Size S' },
              { id: 'variant-2', sku: 'BENCH-00000-M', name: 'Size M' },
            ],
            media: [],
            isAvailable: true,
          },
        });
      }
      if (query.includes('mutation BenchCheckoutCreate')) {
        return ok({ checkoutCreate: { checkout: checkoutFields(), errors: [] } });
      }
      if (query.includes('mutation BenchCheckoutCustomerAttach')) {
        return ok({ checkoutCustomerAttach: { checkout: { id: 'checkout-1' }, errors: [] } });
      }
      if (query.includes('mutation BenchCheckoutLinesAdd')) {
        return ok({
          checkoutLinesAdd: {
            checkout: checkoutFields({
              lines: [{ id: 'line-1', quantity: 1, variant: { id: 'variant-1', sku: 'BENCH-00000-S' } }],
            }),
            errors: [],
          },
        });
      }
      if (query.includes('mutation BenchCheckoutLinesUpdate')) {
        const requested = variables.lines?.[0]?.lineId;
        if (state.staleLineId && requested === state.staleLineId) {
          return ok({ checkoutLinesUpdate: { checkout: checkoutFields({ lines: [] }), errors: [] } });
        }
        return ok({
          checkoutLinesUpdate: {
            checkout: checkoutFields({
              lines: [{ id: requested, quantity: variables.lines?.[0]?.quantity }],
            }),
            errors: [],
          },
        });
      }
      if (query.includes('mutation BenchCheckoutLinesDelete')) {
        const ids = variables.linesIds || [];
        if (state.staleLineId && ids.includes(state.staleLineId)) {
          return ok({
            checkoutLinesDelete: {
              checkout: checkoutFields({ lines: [{ id: state.staleLineId, quantity: 1, variant: { id: 'variant-1', sku: 'BENCH-00000-S' } }] }),
              errors: [],
            },
          });
        }
        return ok({ checkoutLinesDelete: { checkout: checkoutFields({ lines: [] }), errors: [] } });
      }
      if (query.includes('mutation BenchCheckoutAddPromoCode')) {
        return ok({
          checkoutAddPromoCode: {
            checkout: {
              id: 'checkout-1', voucherCode: variables.promoCode, discountName: 'Bench',
              discount: { amount: '1.00' }, totalPrice: { gross: { amount: '9.00' } },
            },
            errors: [],
          },
        });
      }
      if (query.includes('mutation BenchCheckoutEmailUpdate')) {
        return ok({ checkoutEmailUpdate: { checkout: { id: 'checkout-1', email: variables.email }, errors: [] } });
      }
      if (query.includes('mutation BenchCheckoutShippingAddress')) {
        return ok({ checkoutShippingAddressUpdate: { checkout: { id: 'checkout-1', shippingAddress: { id: 'addr-1' } }, errors: [] } });
      }
      if (query.includes('mutation BenchCheckoutBillingAddress')) {
        return ok({ checkoutBillingAddressUpdate: { checkout: { id: 'checkout-1', billingAddress: { id: 'addr-1' } }, errors: [] } });
      }
      if (query.includes('query BenchCheckoutShippingMethods')) {
        return ok({
          checkout: {
            id: 'checkout-1',
            isShippingRequired: true,
            shippingMethods: [{ id: 'ship-1', name: 'Bench Standard', active: true, price: { amount: '5.00', currency: 'USD' } }],
            totalPrice: { gross: { amount: '15.00', currency: 'USD' } },
          },
        });
      }
      if (query.includes('mutation BenchCheckoutDeliveryUpdate')) {
        return ok({ checkoutDeliveryMethodUpdate: { checkout: { id: 'checkout-1' }, errors: [] } });
      }
      if (query.includes('mutation BenchCheckoutComplete')) {
        return ok({
          checkoutComplete: {
            order: {
              id: 'order-1', number: '1', status: 'unfulfilled', chargeStatus: 'none',
              total: { gross: { amount: '15.00', currency: 'USD' } }, lines: [],
            },
            confirmationNeeded: false,
            errors: [],
          },
        });
      }
      if (query.includes('query BenchMeAddresses')) {
        return ok({ me: { id: 'VXNlcjox', email: 'bench-customer-00000@example.invalid', addresses: [ADDRESS] } });
      }
      if (query.includes('query BenchOrderTransactions')) {
        return ok({
          order: {
            id: 'order-1', number: '1',
            total: { gross: { amount: '15.00', currency: 'USD' } },
            transactions: state.transactions,
          },
        });
      }
      if (query.includes('mutation BenchTransactionCreate')) {
        const transaction = {
          id: 'tx-1',
          pspReference: variables.transaction?.pspReference,
          chargedAmount: variables.transaction?.amountCharged,
        };
        state.transactions.push(transaction);
        // Saleor derives charge status from the charged transaction and
        // returns the uppercase OrderChargeStatus enum (FULL), not 'full'.
        state.orderChargeStatus = 'FULL';
        state.orderTotalCharged = variables.transaction?.amountCharged;
        return ok({ transactionCreate: { transaction, errors: [] } });
      }
      if (query.includes('query BenchOrder(')) {
        if (String(variables.id || '').includes('missing')) return ok({ order: null });
        return ok({
          order: {
            id: 'order-1', number: '1', status: 'unfulfilled', chargeStatus: state.orderChargeStatus || 'none',
            created: new Date().toISOString(),
            total: { gross: { amount: '15.00', currency: 'USD' } },
            totalCharged: state.orderTotalCharged || { amount: '0.00', currency: 'USD' },
            user: { id: 'VXNlcjox', email: 'bench-customer-00000@example.invalid' },
            channel: { slug: 'bench' },
            lines: [{ id: 'ol-1', quantity: 1, quantityToFulfill: 1, productName: 'Bench Product' }],
          },
        });
      }
      if (query.includes('query BenchDashboard')) {
        return ok({
          shop: { name: 'Bench' },
          channel: { id: 'channel-1', slug: 'bench', currencyCode: 'USD' },
          orders: { totalCount: 5001 },
          products: { totalCount: 10000 },
          checkouts: { totalCount: 0 },
        });
      }
      if (query.includes('query BenchHomepageEvents')) {
        return ok({
          homepageEvents: {
            totalCount: 1,
            pageInfo: { hasNextPage: false, endCursor: 'e1' },
            edges: [{ node: { id: 'event-1', date: new Date().toISOString(), type: 'ORDER_CREATED', orderNumber: '1' } }],
          },
        });
      }
      if (query.includes('query BenchWarehouses')) {
        return ok({ warehouses: { edges: [{ node: { id: 'wh-1', name: 'Bench Warehouse', slug: 'bench-warehouse' } }] } });
      }
      if (query.includes('mutation BenchOrderFulfill')) {
        return ok({
          orderFulfill: {
            order: { id: 'order-1', status: 'fulfilled' },
            fulfillments: [{ id: 'ful-1', status: 'fulfilled' }],
            errors: [],
          },
        });
      }
      if (query.includes('mutation BenchAccountRegister')) {
        return ok({ accountRegister: { user: { id: 'VXNlcjoz', email: variables.input?.email }, errors: [] } });
      }
      if (query.includes('mutation BenchRequestPasswordReset')) {
        return ok({ requestPasswordReset: { errors: [] } });
      }
      return fail(`unhandled operation: ${query.slice(0, 60)}`);
    });
  };
}

async function withServer(fn) {
  const state = { requests: [], transactions: [], authExpireOnce: false, staleLineId: null };
  const server = http.createServer(makeHandler(state));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const apiUrl = `http://127.0.0.1:${port}/graphql/`;
  try {
    return await fn(apiUrl, state);
  } finally {
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

function makeCtx(apiUrl) {
  const tags = [];
  return {
    env: {},
    config: {
      apiUrl,
      adminEmail: 'bench-admin@example.invalid',
      adminPassword: 'admin-test-password',
      staffPassword: 'staff-test-password',
      customerPassword: 'customer-test-password',
    },
    family: 'test',
    state: {},
    tag: (record) => tags.push(record),
    tags,
    logger: { debug() {}, info() {}, warn() {}, error() {} },
  };
}

/** Minimal mock gateway (docs/GATEWAY-CONTRACT.md) for payment tests. */
async function withGateway(fn, options = {}) {
  const state = { requests: [], intents: new Map(), confirmFault: Boolean(options.confirmFault), intentStatus: options.intentStatus || 'requires_payment' };
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const body = raw ? JSON.parse(raw) : {};
      state.requests.push({ method: req.method, path: req.url.split('?')[0], body });
      const send = (status, payload) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(payload));
      };
      if (req.method === 'POST' && req.url === '/v1/intents') {
        const intent = { id: 'pi_test_1', status: 'requires_payment', amount_minor: body.amount_minor, currency: body.currency };
        state.intents.set(intent.id, intent);
        return send(200, intent);
      }
      const confirm = req.url.match(/^\/v1\/intents\/([^/]+)\/confirm$/);
      if (req.method === 'POST' && confirm) {
        if (state.confirmFault) return send(500, { error: 'injected_fault' });
        return send(200, { id: confirm[1], status: 'succeeded', payment_id: 'pay_test_1', duplicate: false });
      }
      const read = req.url.match(/^\/v1\/intents\/([^/]+)$/);
      if (req.method === 'GET' && read) {
        return send(200, { id: read[1], status: state.intentStatus });
      }
      const refund = req.url.match(/^\/v1\/intents\/([^/]+)\/refund$/);
      if (req.method === 'POST' && refund) {
        return send(200, { id: refund[1], status: 'refunded' });
      }
      return send(404, { error: 'not_found' });
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    return await fn(`http://127.0.0.1:${port}`, state);
  } finally {
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

async function customerSession(ctx) {
  return adapter.login(ctx, {
    user: { email: 'bench-customer-00000@example.invalid', password: 'customer-test-password' },
  });
}

/* ------------------------------------------------------------------------- */
/* Manifest                                                                  */
/* ------------------------------------------------------------------------- */

test('capabilities declare every canonical operation without silent gaps', async () => {
  const { ALL_OPERATIONS } = await import('../../harness/src/dispatch.js');
  for (const operation of ALL_OPERATIONS) {
    const entry = capabilities.operations[operation];
    assert.ok(entry, `${operation} is missing from capabilities.json`);
    assert.ok(
      ['supported', 'partial', 'unsupported', 'na'].includes(entry.status),
      `${operation} has an unknown status ${entry.status}`,
    );
    if (entry.status !== 'supported') {
      assert.ok(entry.reason || entry.notes, `${operation} is ${entry.status} without a reason`);
    }
  }
  assert.ok(capabilities.operations.adminMutate.actions.includes('order.fulfill'));
  assert.ok(capabilities.operations.adminRead.resources.includes('dashboard'));
  assert.ok(capabilities.operations.adminRead.resources.includes('auditLog'));
  assert.equal(capabilities.operations.adminBulkStock.status, 'supported');
  assert.equal(capabilities.operations.adminBulkPrice.status, 'partial');
  assert.equal(capabilities.operations.adminOrdersPage.status, 'supported');
  assert.equal(capabilities.operations.adminExportCsv.status, 'na');
  assert.equal(capabilities.payment.faults.status, 'supported');
  assert.match(capabilities.payment.faults.reason, /webhook recovery is N\/A/i);
  assert.match(capabilities.payment.fallback.never_faked, /captured[:=]true/);
  assert.equal(capabilities.tax.rate_percent, 0);
});

test('socket.json declares the adapter socket, pins and tiers', () => {
  const socket = require('./socket.json');
  assert.equal(socket.schema, 'cartwright-benchmarks/socket/1');
  assert.equal(socket.engine, 'saleor');
  assert.equal(socket.category, 'self-hosted-headless-commerce');
  assert.equal(socket.tiers.a.vcpu, 2);
  assert.equal(socket.tiers.a.memory_gib, 4);
  assert.equal(socket.tiers.b.vcpu, 4);
  assert.equal(socket.tiers.b.memory_gib, 8);
  assert.match(socket.pins.saleor_image_digest, /^sha256:[0-9a-f]{64}$/);
  assert.match(socket.pins.db, /^postgres:17/);
  assert.match(socket.pins.cache, /^redis:8/);
  assert.equal(socket.payment.mode, 'mock-gateway');
  assert.equal(socket.payment.fallback.active, true);
  assert.equal(socket.seed.snapshot, 'fixtures/.snapshot');
  assert.equal(socket.seed.restore, 'fixtures/reset.sh');
  assert.equal(socket.seed.canonical.seed, 42);
  assert.equal(socket.seed.canonical.couponsTotal, 102);
});

test('handle manifest emits customerPool and no TOTP-less staffPool', async () => {
  const { parseHandleManifest, validateHandleManifest } = await import('../../harness/src/handles.js');
  const refs = {
    products: [{ id: 'UHJvZHVjdDox', slug: 'bench-product-00000', variants: [] }],
    customers: [
      { email: 'bench-customer-00000@example.invalid', id: 'VXNlcjox', addresses: [{ id: 'addr-1' }] },
      { email: 'bench-customer-00001@example.invalid', id: 'VXNlcjoy', addresses: [{ id: 'addr-2' }] },
    ],
    shippingMethods: [{ id: 'ship-1', name: 'Bench Standard' }],
    vouchers: [{ code: 'BENCH-SINGLE-USE', singleUse: true }, { code: 'BENCH-PERCENT-10' }],
  };
  const manifest = adapter.buildHandleManifest(refs, { firstOrder: { id: 'order-1', number: '1' } });
  assert.equal(manifest.customerPool.length, 2);
  assert.equal(manifest.staffPool, undefined);
  assert.equal(manifest.handles.product.handle, 'UHJvZHVjdDox');
  assert.equal(manifest.handles.coupon.handle, 'BENCH-SINGLE-USE');

  const parsed = parseHandleManifest(manifest, { platform: 'saleor' });
  const result = validateHandleManifest(parsed, { platform: 'saleor' });
  assert.equal(result.valid, true, result.errors.join('; '));
});

test('customer pool defaults to 512, is configurable, and stays under the exec limit', () => {
  assert.equal(adapter.customerPoolSize({}), 512);
  assert.equal(adapter.customerPoolSize({ SALEOR_CUSTOMER_POOL_SIZE: '300' }), 300);
  assert.equal(adapter.customerPoolSize({ BENCH_CUSTOMER_POOL_SIZE: '256' }), 256);
  assert.equal(adapter.customerPoolSize({ SALEOR_CUSTOMER_POOL_SIZE: '0' }), 512, 'invalid values fall back');

  const customers = Array.from({ length: 600 }, (_, index) => ({
    email: `bench-customer-${String(index).padStart(5, '0')}@example.invalid`,
    id: `VXNlcj:${index}`,
    addresses: [],
  }));
  const manifest = adapter.buildHandleManifest({
    products: [{ id: 'UHJvZHVjdDox', slug: 'bench-product-00000' }],
    customers,
    shippingMethods: [{ id: 'ship-1', name: 'Bench Standard' }],
    vouchers: [{ code: 'BENCH-SINGLE-USE', singleUse: true }, { code: 'BENCH-PERCENT-10' }],
  }, { firstOrder: { id: 'order-1', number: '1' } });

  assert.equal(manifest.customerPool.length, 512);
  assert.equal(manifest.customerPool[0].email, 'bench-customer-00000@example.invalid');
  const bytes = Buffer.byteLength(`${JSON.stringify(manifest)}\n`, 'utf8');
  assert.ok(bytes < adapter.MAX_HANDLES_BYTES, `${bytes} bytes >= ${adapter.MAX_HANDLES_BYTES}`);
});

test('product pool defaults to 1000, dedupes, and is accepted by the harness parser', async () => {
  assert.equal(adapter.productPoolSize({}), 1000);
  assert.equal(adapter.productPoolSize({ BENCH_PRODUCT_POOL_SIZE: '250' }), 250);
  assert.equal(adapter.productPoolSize({ BENCH_PRODUCT_POOL_SIZE: '0' }), 1000, 'invalid values fall back');

  const products = Array.from({ length: 1200 }, (_, index) => ({
    id: Buffer.from(`Product:${index + 1}`).toString('base64'),
    slug: `bench-product-${String(index).padStart(5, '0')}`,
  }));
  // A duplicate id must not be weighted twice.
  products.push({ ...products[10] });
  const customers = Array.from({ length: 512 }, (_, index) => ({
    email: `bench-customer-${String(index).padStart(5, '0')}@example.invalid`,
    id: `VXNlcj:${index}`,
    addresses: index === 0 ? [{ id: 'addr-1' }] : [],
  }));
  const manifest = adapter.buildHandleManifest({
    products,
    customers,
    shippingMethods: [{ id: 'ship-1', name: 'Bench Standard' }],
    vouchers: [{ code: 'BENCH-SINGLE-USE', singleUse: true }, { code: 'BENCH-PERCENT-10' }],
  }, { firstOrder: { id: 'order-1', number: '1' } });

  assert.equal(manifest.productPool.length, 1000);
  assert.equal(new Set(manifest.productPool.map((entry) => entry.id)).size, 1000);
  assert.deepEqual(manifest.productPool[0], { id: products[0].id, slug: products[0].slug });

  const bytes = Buffer.byteLength(`${JSON.stringify(manifest)}\n`, 'utf8');
  assert.ok(bytes < adapter.MAX_HANDLES_BYTES, `${bytes} bytes >= ${adapter.MAX_HANDLES_BYTES}`);

  const { parseHandleManifest, validateHandleManifest, stateFromHandleManifest } =
    await import('../../harness/src/handles.js');
  const parsed = parseHandleManifest(manifest, { platform: 'saleor' });
  const validation = validateHandleManifest(parsed, { platform: 'saleor' });
  assert.equal(validation.valid, true, validation.errors.join('; '));
  const state = stateFromHandleManifest(parsed);
  assert.equal(state.productIds.length, 1000);
  assert.equal(state.productPoolSource, 'manifest');
  assert.equal(state.productIds[0], products[0].id);
});

test('handles rebuilds the manifest from a restored snapshot with read-only lookups', async () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  await withServer(async (apiUrl, state) => {
    const ctx = makeCtx(apiUrl);
    ctx.env = { BENCH_PRODUCT_POOL_SIZE: '2', SALEOR_CUSTOMER_POOL_SIZE: '2' };
    ctx.config = {
      ...ctx.config,
      adminEmail: 'bench-admin@example.invalid',
      adminPassword: 'admin-test-password',
    };
    const out = path.join(os.tmpdir(), `saleor-handles-${process.pid}-${Date.now()}.json`);
    const previous = process.env.BENCH_HANDLES_OUT;
    process.env.BENCH_HANDLES_OUT = out;
    try {
      const result = await adapter.handles(ctx);
      const manifest = JSON.parse(fs.readFileSync(out, 'utf8'));
      assert.equal(manifest.platform, 'saleor');
      assert.equal(manifest.handles.product.slug, 'bench-product-00001');
      assert.equal(manifest.handles.order.number, '1');
      assert.equal(manifest.handles.shippingMethod.name, 'Bench Standard');
      // Checkout offers ShippingMethod:<pk>; the zone id is ShippingMethodType:<pk>.
      // The name is the only selector both paths accept.
      assert.equal(manifest.handles.shippingMethod.handle, 'Bench Standard');
      assert.equal(manifest.handles.address.address.country, 'US');
      assert.equal(manifest.handles.coupon.handle, 'BENCH-ONCE-01');
      assert.equal(manifest.handles.couponPercent.handle, 'BENCH-PCT10-01');
      assert.equal(manifest.customerPool.length, 2);
      assert.equal(manifest.productPool.length, 2);
      assert.equal(result.productPool, 2);
      assert.equal(fs.statSync(out).mode & 0o777, 0o600);
      // Only the admin login may mutate; the handle rebuild itself is read-only.
      const mutations = state.requests.filter((entry) => /mutation/.test(entry.query));
      assert.ok(mutations.every((entry) => entry.query.includes('BenchTokenCreate')), 'handle rebuild issued a mutation');
    } finally {
      if (previous === undefined) delete process.env.BENCH_HANDLES_OUT;
      else process.env.BENCH_HANDLES_OUT = previous;
      fs.rmSync(out, { force: true });
    }
  });
});

test('handles fails loudly when the restored dataset lacks a canonical handle', async () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  await withServer(async (apiUrl, state) => {
    const ctx = makeCtx(apiUrl);
    ctx.env = { BENCH_PRODUCT_POOL_SIZE: '1', SALEOR_CUSTOMER_POOL_SIZE: '1' };
    ctx.config = {
      ...ctx.config,
      adminEmail: 'bench-admin@example.invalid',
      adminPassword: 'admin-test-password',
    };
    const out = path.join(os.tmpdir(), `saleor-handles-missing-${process.pid}.json`);
    const previous = process.env.BENCH_HANDLES_OUT;
    process.env.BENCH_HANDLES_OUT = out;
    // A restored snapshot without the address row must not produce a partial
    // manifest that the harness would silently accept.
    state.noAddresses = true;
    try {
      await assert.rejects(
        () => adapter.handles(ctx),
        (error) => error.code === 'HANDLES_INCOMPLETE' && /address/.test(error.message),
      );
      assert.equal(fs.existsSync(out), false, 'a partial manifest was written');
    } finally {
      if (previous === undefined) delete process.env.BENCH_HANDLES_OUT;
      else process.env.BENCH_HANDLES_OUT = previous;
      fs.rmSync(out, { force: true });
    }
  });
});

test('oracles proposal derives missing semantics with views and records every omitted key', () => {
  const oracles = require('./oracles.json');
  assert.equal(oracles.engine, 'postgres');
  assert.equal(oracles.dialect, 'postgresql');
  const mapping = oracles.mapping;
  assert.equal(mapping.orders_table, 'saleor_order');
  assert.equal(mapping.payments_table, 'saleor_payment_event');
  assert.equal(mapping.refunds_table, 'order_ordergrantedrefund');
  assert.equal(mapping.status_events_table, 'order_orderevent');
  assert.equal(mapping.order_payment_status, 'charge_status');

  // The derived semantics come from views, never from a renamed base column.
  const views = Object.fromEntries(oracles.views.map((view) => [view.name, view.sql]));
  assert.deepEqual(Object.keys(views), ['saleor_order', 'saleor_payment_event']);
  for (const sql of Object.values(views)) {
    assert.match(sql, /^--/, 'every view documents its real source tables');
    assert.match(sql, /order_order|payment_transactionitem|payment_transactionevent/);
  }
  assert.equal(mapping.order_paid_at, 'paid_at');
  assert.equal(mapping.order_gateway_payment_id, 'gateway_payment_id');
  assert.notEqual(mapping.order_paid_at, 'created_at');
  assert.notEqual(mapping.order_paid_at, 'total_charged_amount');
  assert.equal(mapping.payment_event_type, 'event_type');
  assert.equal(mapping.payment_outcome, 'outcome');
  assert.equal(mapping.capture_event_pattern, "'%charge_success%'");
  assert.equal(mapping.applied_outcome, 'applied');
  assert.equal(mapping.pending_order_status, 'unconfirmed');

  assert.doesNotMatch(mapping.captured_statuses, /partial/);
  assert.ok(oracles.unsupported.status_event_from);
  assert.ok(oracles.unsupported.status_event_to);
  assert.ok(oracles.unsupported.payment_fault_token_regex);
  for (const [key, reason] of Object.entries(oracles.unsupported)) {
    assert.equal(key in mapping, false, `${key} is both mapped and unsupported`);
    assert.ok(String(reason).trim().length > 0, `${key} has no reason`);
  }
});

/* ------------------------------------------------------------------------- */
/* Auth                                                                      */
/* ------------------------------------------------------------------------- */

test('login returns a JWT session and refresh rotates the access token', async () => {
  await withServer(async (apiUrl, state) => {
    const ctx = makeCtx(apiUrl);
    const session = await customerSession(ctx);
    assert.equal(session.kind, 'customer');
    assert.ok(session.accessToken);
    assert.equal(session.refreshToken, 'customer-refresh');

    const refreshed = await adapter.refresh(ctx, session);
    assert.equal(refreshed.refreshed, true);
    assert.ok(state.requests.some((entry) => entry.query.includes('BenchTokenRefresh')));
  });
});

test('login without a password is a configuration error, not a request', async () => {
  await withServer(async (apiUrl, state) => {
    const ctx = makeCtx(apiUrl);
    delete ctx.config.customerPassword;
    await assert.rejects(
      () => adapter.login(ctx, { user: { email: 'bench-customer-00000@example.invalid' } }),
      (error) => error.code === 'CONFIGURATION_ERROR',
    );
    assert.equal(state.requests.length, 0);
  });
});

/* ------------------------------------------------------------------------- */
/* Catalogue and cart                                                        */
/* ------------------------------------------------------------------------- */

test('catalogList returns a cursor page', async () => {
  await withServer(async (apiUrl) => {
    const ctx = makeCtx(apiUrl);
    const page = await adapter.catalogList(ctx, null, { first: 24 });
    assert.equal(page.items.length, 1);
    assert.equal(page.totalCount, 10000);
    assert.equal(page.nextCursor, 'cursor-2');
    assert.equal(page.hasNextPage, true);
  });
});

test('cartAdd, cartUpdate and cartRemove share the session checkout', async () => {
  await withServer(async (apiUrl) => {
    const ctx = makeCtx(apiUrl);
    const session = await customerSession(ctx);
    const added = await adapter.cartAdd(ctx, session, { productId: 'UHJvZHVjdDox', qty: 1 });
    assert.equal(added.checkoutId, 'checkout-1');
    assert.equal(added.lineId, 'line-1');
    assert.equal(session.checkoutId, 'checkout-1');

    const updated = await adapter.cartUpdate(ctx, session, { lineId: 'line-1', qty: 2 });
    assert.equal(updated.quantity, 2);

    const removed = await adapter.cartRemove(ctx, session, { lineId: 'line-1' });
    assert.equal(removed.removed, true);
  });
});

/* ------------------------------------------------------------------------- */
/* Checkout and payment                                                      */
/* ------------------------------------------------------------------------- */

async function readyCheckout(ctx, session) {
  await adapter.cartAdd(ctx, session, { productId: 'UHJvZHVjdDox', qty: 1 });
  return adapter.checkout(ctx, session, { addressId: 'addr-1', shippingMethod: 'ship-1' });
}

test('checkout completes the order and reports the payment method', async () => {
  await withServer(async (apiUrl) => {
    const ctx = makeCtx(apiUrl);
    const session = await customerSession(ctx);
    const result = await readyCheckout(ctx, session);
    assert.equal(result.orderId, 'order-1');
    assert.equal(result.paymentMethod, 'prepaid');
    assert.equal(session.checkoutId, null);
  });
});

test('COD checkout leaves the order unpaid and pay returns captured:false with no transaction', async () => {
  await withServer(async (apiUrl, state) => {
    const ctx = makeCtx(apiUrl);
    const session = await customerSession(ctx);
    await adapter.cartAdd(ctx, session, { productId: 'UHJvZHVjdDox', qty: 1 });
    const result = await adapter.checkout(ctx, session, {
      addressId: 'addr-1', shippingMethod: 'ship-1', payment_method: 'cod',
    });
    assert.equal(result.paymentMethod, 'cod');
    assert.equal(result.orderId, 'order-1');
    assert.equal(result.orderNumber, '1');
    assert.equal(result.paymentCaptured, false);
    assert.equal(result.paymentState, 'cash_on_delivery_pending');
    assert.equal(state.requests.some((entry) => entry.query.includes('BenchTransactionCreate')), false);

    const paid = await adapter.pay(ctx, session, { orderId: result.orderId, paymentMethod: 'cod' });
    assert.equal(paid.captured, false);
    assert.equal(paid.verified, true);
    assert.equal(paid.naReason, 'offline_cash_on_delivery');
    assert.equal(paid.paymentState, 'cash_on_delivery_pending');
    assert.equal(paid.createdTransaction, false);
    assert.equal(state.requests.some((entry) => entry.query.includes('BenchTransactionCreate')), false);
  });
});

test('COD guest pay returns captured:false without an admin shortcut or transaction', async () => {
  await withServer(async (apiUrl, state) => {
    const ctx = makeCtx(apiUrl);
    ctx.addresses = {
      'addr-guest': {
        firstName: 'Bench', lastName: 'Guest', streetAddress1: '1 Guest St',
        city: 'Bench City', postalCode: '10001', countryArea: 'NY', country: 'US',
      },
    };
    const added = await adapter.cartAdd(ctx, null, { productId: 'UHJvZHVjdDox', qty: 1 });
    assert.equal(added.checkoutId, 'checkout-1');
    const checkoutResult = await adapter.checkout(ctx, null, { addressId: 'addr-guest', shippingMethod: 'ship-1', payment_method: 'cod' });
    const paid = await adapter.pay(ctx, null, { orderId: checkoutResult.orderId });
    assert.equal(paid.captured, false);
    assert.equal(paid.verified, false, 'guest has no order read token; verification is honestly false');
    assert.equal(paid.read, false);
    assert.equal(paid.naReason, 'offline_cash_on_delivery');
    assert.equal(state.requests.some((entry) => entry.query.includes('BenchTransactionCreate')), false);
    assert.equal(state.requests.some((entry) => entry.query.includes('BenchTokenCreate') && entry.variables?.email === 'bench-admin@example.invalid'), false);
  });
});

test('prepaid pay captures through the mock gateway and records exactly one Saleor transaction', async () => {
  await withServer(async (apiUrl, state) => {
    await withGateway(async (gatewayUrl, gateway) => {
      const ctx = makeCtx(apiUrl);
      ctx.config.gatewayUrl = gatewayUrl;
      const session = await customerSession(ctx);
      const checkoutResult = await readyCheckout(ctx, session);
      const paid = await adapter.pay(ctx, session, { orderId: checkoutResult.orderId });
      assert.equal(paid.captured, true);
      assert.equal(paid.paymentState, 'captured');
      assert.equal(paid.gatewayPaymentId, 'pay_test_1');
      assert.equal(paid.createdTransaction, true);
      assert.equal(gateway.requests.filter((entry) => entry.path === '/v1/intents').length, 1);
      assert.equal(gateway.requests.filter((entry) => entry.path.endsWith('/confirm')).length, 1);
      const creates = state.requests.filter((entry) => entry.query.includes('BenchTransactionCreate'));
      assert.equal(creates.length, 1, 'one charged transaction, never a duplicate');
      assert.equal(creates[0].variables.transaction.pspReference, 'pay_test_1');
      assert.equal(creates[0].variables.transaction.amountCharged.amount, '15.00');
      // Saleor 3.23 TransactionEventInput only defines these two fields;
      // sending name/type made every real capture unrecordable.
      assert.deepEqual(Object.keys(creates[0].variables.transactionEvent).sort(), ['message', 'pspReference']);

      // Replay sees the captured order and does not call the gateway again.
      const replay = await adapter.pay(ctx, session, { orderId: checkoutResult.orderId });
      assert.equal(replay.captured, true);
      assert.equal(replay.replayed, true);
      assert.equal(gateway.requests.length, 2, 'intent + confirm only, no second charge');
    });
  });
});

test('a gateway confirm fault is reconciled by intent read-back and never retried', async () => {
  await withServer(async (apiUrl, state) => {
    await withGateway(async (gatewayUrl, gateway) => {
      const ctx = makeCtx(apiUrl);
      ctx.config.gatewayUrl = gatewayUrl;
      const session = await customerSession(ctx);
      const checkoutResult = await readyCheckout(ctx, session);
      const paid = await adapter.pay(ctx, session, { orderId: checkoutResult.orderId });
      assert.equal(paid.captured, false);
      assert.equal(paid.paymentState, 'payment_failed');
      assert.equal(paid.gatewayFault.reconciled, true);
      assert.equal(gateway.requests.filter((entry) => entry.path.endsWith('/confirm')).length, 1, 'confirm is never retried');
      assert.equal(state.requests.some((entry) => entry.query.includes('BenchTransactionCreate')), false, 'no transaction without a confirmed capture');
    }, { confirmFault: true });
  });
});

test('prepaid pay reports an already-captured order honestly and still never writes a transaction', async () => {
  await withServer(async (apiUrl, state) => {
    state.orderChargeStatus = 'FULL';
    state.orderTotalCharged = { amount: '15.00', currency: 'USD' };
    const ctx = makeCtx(apiUrl);
    const session = await customerSession(ctx);
    const result = await adapter.pay(ctx, session, { orderId: 'order-1' });
    assert.equal(result.captured, true);
    assert.equal(result.verified, true);
    assert.equal(result.alreadyCaptured, true);
    assert.equal(result.replayed, true);
    assert.equal(state.requests.some((entry) => entry.query.includes('BenchTransactionCreate')), false);
  });
});

test('unknown orderId in pay/orderRead is a typed expected negative', async () => {
  await withServer(async (apiUrl) => {
    const ctx = makeCtx(apiUrl);
    const session = await customerSession(ctx);
    await assert.rejects(
      () => adapter.pay(ctx, session, { orderId: 'missing-order', paymentMethod: 'cod' }),
      (error) => error.code === 'ORDER_NOT_FOUND' && error.expected === true,
    );
    await assert.rejects(
      () => adapter.orderRead(ctx, session, { orderId: 'missing-order' }),
      (error) => error.code === 'ORDER_NOT_FOUND' && error.expected === true,
    );
  });
});

test('unknown productId, lineId and addressId are typed expected negatives, not silent fallbacks', async () => {
  await withServer(async (apiUrl, state) => {
    const ctx = makeCtx(apiUrl);
    const session = await customerSession(ctx);
    await assert.rejects(
      () => adapter.productDetail(ctx, session, { productId: 'UHJvZHVjdDptaXNzaW5n' }),
      (error) => error.code === 'PRODUCT_NOT_FOUND' && error.expected === true,
    );
    await assert.rejects(
      () => adapter.cartAdd(ctx, session, { productId: 'UHJvZHVjdDptaXNzaW5n', qty: 1 }),
      (error) => error.code === 'PRODUCT_NOT_FOUND' && error.expected === true,
    );
    const added = await adapter.cartAdd(ctx, session, { productId: 'UHJvZHVjdDox', qty: 1 });
    state.staleLineId = 'line-missing';
    await assert.rejects(
      () => adapter.cartUpdate(ctx, session, { lineId: 'line-missing', qty: 2 }),
      (error) => error.code === 'LINE_NOT_FOUND' && error.expected === true,
    );
    await assert.rejects(
      () => adapter.cartRemove(ctx, session, { lineId: 'line-missing' }),
      (error) => error.code === 'LINE_NOT_FOUND' && error.expected === true,
    );
    await assert.rejects(
      () => adapter.checkout(ctx, session, { addressId: 'addr-missing', shippingMethod: 'ship-1' }),
      (error) => error.code === 'ADDRESS_NOT_FOUND' && error.expected === true,
    );
    assert.ok(added.lineId);
  });
});

test('unknown shippingMethod and malformed quantities reject before creating an order', async () => {
  await withServer(async (apiUrl, state) => {
    const ctx = makeCtx(apiUrl);
    const session = await customerSession(ctx);
    await adapter.cartAdd(ctx, session, { productId: 'UHJvZHVjdDox', qty: 1 });
    await assert.rejects(
      () => adapter.cartUpdate(ctx, session, { lineId: 'line-1', qty: 'nope' }),
      (error) => error.code === 'QUANTITY_INVALID' && error.expected === true,
    );
    await assert.rejects(
      () => adapter.cartAdd(ctx, session, { productId: 'UHJvZHVjdDox', qty: 0 }),
      (error) => error.code === 'QUANTITY_INVALID' && error.expected === true,
    );
    await assert.rejects(
      () => adapter.checkout(ctx, session, { addressId: 'addr-1', shippingMethod: 'ship-missing' }),
      (error) => error.code === 'SHIPPING_METHOD_NOT_FOUND' && error.expected === true,
    );
    assert.equal(state.requests.some((entry) => entry.query.includes('BenchCheckoutComplete')), false);
  });
});

test('logout never calls tokensDeactivateAll and reports revoked:false', async () => {
  await withServer(async (apiUrl, state) => {
    const ctx = makeCtx(apiUrl);
    const session = await customerSession(ctx);
    const before = state.requests.length;
    const result = await adapter.logout(ctx, session);
    assert.equal(result.ok, true);
    assert.equal(result.revoked, false);
    assert.equal(result.discarded, true);
    assert.equal(session.accessToken, null);
    assert.equal(state.requests.length, before, 'logout is local discard; no tokensDeactivateAll request');
    assert.equal(state.requests.some((entry) => entry.query.includes('TokensDeactivateAll')), false);
  });
});

test('no hidden refresh or 401 replay inside a workload operation', async () => {
  await withServer(async (apiUrl, state) => {
    const ctx = makeCtx(apiUrl);
    const session = await customerSession(ctx);
    state.authExpireOnce = true;
    const before = state.requests.length;
    await assert.rejects(
      () => adapter.catalogList(ctx, session, { first: 1 }),
      (error) => error.name === 'AuthError' || error.code === 'JWT_SIGNATURE_EXPIRED',
    );
    const after = state.requests.slice(before);
    assert.equal(after.filter((entry) => entry.query.includes('BenchTokenRefresh')).length, 0, 'no implicit refresh');
    assert.equal(after.filter((entry) => entry.query.includes('BenchProducts(')).length, 1, 'exactly one attempt, no replay');
    assert.equal(after.filter((entry) => entry.query.includes('BenchProducts(')).length, 1);
  });
});

test('guest cart and checkout run without a login session', async () => {
  await withServer(async (apiUrl, state) => {
    const ctx = makeCtx(apiUrl);
    ctx.addresses = {
      'addr-guest': {
        firstName: 'Bench', lastName: 'Guest', streetAddress1: '1 Guest St',
        city: 'Bench City', postalCode: '10001', countryArea: 'NY', country: 'US',
      },
    };
    const added = await adapter.cartAdd(ctx, null, { productId: 'UHJvZHVjdDox', qty: 1 });
    assert.equal(added.checkoutId, 'checkout-1');
    assert.equal(ctx.state.guestSession.kind, 'guest');

    const result = await adapter.checkout(ctx, null, { addressId: 'addr-guest', shippingMethod: 'ship-1' });
    assert.equal(result.orderId, 'order-1');
    assert.equal(result.paymentMethod, 'prepaid');
    assert.equal(state.requests.some((entry) => entry.query.includes('BenchMeAddresses')), false);

    await assert.rejects(
      () => adapter.orderRead(ctx, null, { orderId: 'order-1' }),
      (error) => error.code === 'CAPABILITY_GAP' && /order token/.test(error.message),
    );
  });
});

test('checkout without an explicit shipping selector is a typed expected negative', async () => {
  await withServer(async (apiUrl) => {
    const ctx = makeCtx(apiUrl);
    const session = await customerSession(ctx);
    await adapter.cartAdd(ctx, session, { productId: 'UHJvZHVjdDox', qty: 1 });
    await assert.rejects(
      () => adapter.checkout(ctx, session, { addressId: 'addr-1' }),
      (error) => error.code === 'SHIPPING_METHOD_REQUIRED' && error.expected === true,
    );
  });
});

test('guest checkout without an addressId is a typed expected negative, never a synthetic address', async () => {
  await withServer(async (apiUrl) => {
    const ctx = makeCtx(apiUrl);
    await adapter.cartAdd(ctx, null, { productId: 'UHJvZHVjdDox', qty: 1 });
    await assert.rejects(
      () => adapter.checkout(ctx, null, {}),
      (error) => error.code === 'ADDRESS_NOT_FOUND'
        && error.expected === true
        && /explicit addressId/.test(error.message),
    );
  });
});

test('an unknown payment method is a typed capability gap before checkout mutations', async () => {
  await withServer(async (apiUrl, state) => {
    const ctx = makeCtx(apiUrl);
    const session = await customerSession(ctx);
    await adapter.cartAdd(ctx, session, { productId: 'UHJvZHVjdDox', qty: 1 });
    const before = state.requests.length;
    await assert.rejects(
      () => adapter.checkout(ctx, session, { addressId: 'addr-1', payment_method: 'wire' }),
      (error) => error.code === 'CAPABILITY_GAP' && /not supported/.test(error.message),
    );
    assert.equal(state.requests.length, before);
  });
});

/* ------------------------------------------------------------------------- */
/* Admin                                                                     */
/* ------------------------------------------------------------------------- */

test('adminRead dashboard is a real read and an unknown resource is a gap', async () => {
  await withServer(async (apiUrl, state) => {
    const ctx = makeCtx(apiUrl);
    const dashboard = await adapter.adminRead(ctx, null, { resource: 'dashboard' });
    assert.equal(dashboard.counts.orders, 5001);
    assert.equal(dashboard.counts.products, 10000);

    const before = state.requests.length;
    await assert.rejects(
      () => adapter.adminRead(ctx, null, { resource: 'nope' }),
      (error) => error.code === 'CAPABILITY_GAP',
    );
    assert.equal(state.requests.length, before, 'an unknown resource does no HTTP work');
  });
});

test('adminMutate order.fulfill fulfills the unfulfilled lines', async () => {
  await withServer(async (apiUrl) => {
    const ctx = makeCtx(apiUrl);
    const result = await adapter.adminMutate(ctx, null, {
      action: 'order.fulfill', targetId: 'order-1', input: { warehouseId: 'warehouse-1' },
    });
    assert.equal(result.action, 'order.fulfill');
    assert.equal(result.order.status, 'fulfilled');
    assert.equal(result.fulfillments.length, 1);
  });
});

test('adminMutate order.refund is an explicit gap, never a fake success', async () => {
  await withServer(async (apiUrl) => {
    const ctx = makeCtx(apiUrl);
    await assert.rejects(
      () => adapter.adminMutate(ctx, null, { action: 'order.refund', targetId: 'order-1' }),
      (error) => error.code === 'CAPABILITY_GAP' && /payment app/.test(error.message),
    );
  });
});

/* ------------------------------------------------------------------------- */
/* Invariants                                                                */
/* ------------------------------------------------------------------------- */

test('admin bulk/export operations declare honest limits without network calls', async () => {
  await assert.rejects(
    () => adapter.adminExportCsv({ env: {}, config: {} }, null),
    (error) => error.code === 'CAPABILITY_GAP',
  );
  await assert.rejects(
    () => adapter.adminBulkPrice({ env: {}, config: {} }, null, { items: [] }),
    (error) => error.code === 'ITEMS_REQUIRED',
  );
  await assert.rejects(
    () => adapter.adminBulkStock({ env: {}, config: {} }, null, { items: [{ variantId: 'v1', quantity: 1 }] }),
    (error) => error.code === 'WAREHOUSE_REQUIRED',
  );
});

test('invariant rows map to the canonical counters plus payment probes', async () => {
  const parsed = adapter.parseInvariantRows([
    'negative_stock|0',
    'oversold_orders|2',
    'duplicate_captures|1',
    'coupon_reuse|0',
    'deadlocks|3',
    'paid_without_capture|1',
    'refund_exceeding_capture|0',
    'negative_net_paid|0',
    'payment_reference_reused|0',
    'pending_payments_older_than_bound|4',
    'duplicate_cart_lines|0',
  ].join('\n'));
  assert.equal(parsed.oversold_orders, 2);
  assert.equal(parsed.paid_without_capture, 1);

  const result = await adapter.invariants({
    env: {},
    config: { databaseUrl: 'postgres://bench:bench@127.0.0.1:5432/saleor' },
    sql: async () => Object.entries(parsed).map(([metric, value]) => ({ metric, value })),
    tag() {},
    logger: { debug() {}, info() {}, warn() {}, error() {} },
  });
  assert.equal(result.negative_stock, 0);
  assert.equal(result.oversold_orders, 2);
  assert.equal(result.duplicate_captures, 1);
  assert.equal(result.coupon_reuse, 0);
  assert.equal(result.deadlocks, 3);
  assert.equal(result.paid_without_capture, 1);
  assert.equal(result.pending_payments_older_than_bound, 4);
});

test('invariants refuse to coerce a missing canonical counter to zero', async () => {
  await assert.rejects(
    () => adapter.invariants({
      env: {},
      config: { databaseUrl: 'postgres://bench:bench@127.0.0.1:5432/saleor' },
      sql: async () => [{ metric: 'negative_stock', value: 0 }],
      tag() {},
      logger: { debug() {}, info() {}, warn() {}, error() {} },
    }),
    (error) => error.code === 'INVARIANT_RESULT_INCOMPLETE' && /canonical counter/.test(error.message),
  );
});

test('oracle SQL renders with every mapped key bound and terminal_state_regressed is honest N/A', () => {
  const collect = require('../../runner/collect.js');
  const fs = require('node:fs');
  const path = require('node:path');
  const sql = fs.readFileSync(path.join(__dirname, '..', '..', 'runner', 'sql', 'commerce-oracles.sql'), 'utf8');
  const blocks = collect.parseOracleSqlFile(sql);
  const oracles = require('./oracles.json');
  const options = { dialect: 'postgres', mapping: { ...oracles.mapping, run_started_at: '2026-01-01T00:00:00Z' }, unsupported: oracles.unsupported };
  const views = collect.renderOracleViews(oracles.views, options);
  assert.equal(typeof views, 'string');
  assert.match(views, /"saleor_order" AS \(/);
  assert.match(views, /"saleor_payment_event" AS \(/);
  const statuses = {};
  for (const block of blocks.filter((entry) => !entry.aux)) {
    const rendered = collect.renderOracleBlock(block, options);
    statuses[block.name] = rendered.status;
    if (rendered.status === 'ok') {
      assert.ok(rendered.sql && !/\{\{[^}]+\}\}/.test(rendered.sql), `${block.name} left a placeholder`);
    } else {
      assert.match(rendered.reason, /order_orderevent|unsupported|not provided/i, `${block.name} N/A reason`);
    }
  }
  assert.equal(statuses.terminal_state_regressed, 'N/A');
  assert.equal(statuses.paid_without_capture, 'ok');
  assert.equal(statuses.payment_event_applied_twice, 'ok');
  assert.equal(statuses.pending_payments_older_than_bound, 'ok');
});

test('a per-VU staff identity is used for admin login and never fabricated as a TOTP secret', async () => {
  await withServer(async (apiUrl, state) => {
    const ctx = makeCtx(apiUrl);
    await adapter.adminRead(ctx, null, {
      resource: 'orders',
      staff: { username: 'bench-staff-003@example.invalid' },
    });
    const login = state.requests.find((entry) => entry.query.includes('BenchTokenCreate'));
    assert.equal(login.variables.email, 'bench-staff-003@example.invalid');
    assert.equal(login.variables.password, 'staff-test-password');

    const refs = {
      dataset: { staffIdentities: 64 },
      products: [{ id: 'UHJvZHVjdDox', slug: 'bench-product-00000' }],
      customers: [{
        email: 'bench-customer-00000@example.invalid',
        id: 'VXNlcjox',
        addresses: [{ id: 'addr-1', firstName: 'Bench', lastName: 'Customer', streetAddress1: '1 Bench Street', city: 'Bench City', postalCode: '10001', countryArea: 'NY', country: { code: 'US' } }],
      }],
      shippingMethods: [{ id: 'ship-1', name: 'Bench Standard' }],
      vouchers: [{ code: 'BENCH-SINGLE-USE', singleUse: true }, { code: 'BENCH-PERCENT-10' }],
    };
    const manifest = adapter.buildHandleManifest(refs, { firstOrder: { id: 'order-1', number: '1' } });
    assert.equal(manifest.staffPool, undefined);
    assert.equal(manifest.staffIdentities.length, 64);
    assert.equal(manifest.staffIdentities[0].username, 'bench-staff-0001@example.invalid');
    assert.equal(manifest.handles.address.address.country, 'US');
  });
});

test('reset/snapshot use the runner fixture hook when present', async () => {
  const calls = [];
  const ctx = {
    env: {},
    runFixture: async (name, input) => {
      calls.push({ name, input });
      return { ok: true, fixture: name };
    },
  };
  const resetResult = await adapter.reset(ctx);
  assert.equal(resetResult.fixture, 'reset');
  const snapshotResult = await adapter.snapshot(ctx);
  assert.equal(snapshotResult.fixture, 'snapshot');
  assert.deepEqual(calls.map((entry) => entry.name), ['reset', 'snapshot']);
});

test('dataset resolution reads dataset.yaml and applies canonical BENCH_* env overrides', () => {
  const resolved = adapter.resolveDataset({
    env: {
      BENCH_PRODUCT_COUNT: '1000',
      BENCH_VARIANTS_PER_PRODUCT: '2',
      BENCH_CATEGORY_COUNT: '20',
      BENCH_CUSTOMER_COUNT: '100',
      BENCH_ADDRESSES_PER_CUSTOMER: '2',
      BENCH_HISTORICAL_ORDER_COUNT: '50',
      BENCH_STAFF_POOL_SIZE: '8',
      BENCH_DATASET_SEED: '42',
    },
  });
  assert.equal(resolved.dataset.products, 1000);
  assert.equal(resolved.dataset.hotProducts, 100, 'hot count scales proportionally (10% of products)');
  assert.equal(resolved.dataset.customers, 100);
  assert.equal(resolved.dataset.historicalOrders, 50);
  assert.equal(resolved.dataset.staffIdentities, 8);
  assert.equal(resolved.dataset.seed, 42);
  assert.match(resolved.datasetHash, /^[0-9a-f]{64}$/);
  assert.throws(
    () => adapter.resolveDataset({ env: { BENCH_PRODUCT_COUNT: 'abc' } }),
    (error) => error.code === 'CONFIGURATION_ERROR',
  );
});

test('canonical coupon groups are 10/80/10 plus 2 expired with legacy aliases', () => {
  const specs = adapter.voucherSpecs(102);
  assert.equal(specs.length, 102);
  assert.equal(specs.filter((spec) => spec.group === 'BENCH-ONCE').length, 10);
  assert.equal(specs.filter((spec) => spec.group === 'BENCH-PCT10').length, 80);
  assert.equal(specs.filter((spec) => spec.group === 'BENCH-FIXED100').length, 10);
  assert.equal(specs.filter((spec) => spec.expired).length, 2);
  assert.deepEqual(specs.slice(0, 2).map((spec) => spec.code), ['BENCH-ONCE-01', 'BENCH-ONCE-02']);
  assert.equal(adapter.voucherSpecs(100).length, 100, 'the count is the total, expired included');
  assert.equal(adapter.resolveCouponAlias('BENCH-ONCE'), 'BENCH-ONCE-01');
  assert.equal(adapter.resolveCouponAlias('BENCH-PCT10'), 'BENCH-PCT10-01');
  assert.equal(adapter.resolveCouponAlias('BENCH-FIXED100'), 'BENCH-FIXED100-01');
  assert.equal(adapter.resolveCouponAlias('BENCH-PCT10-07'), 'BENCH-PCT10-07');
});

test('bulk order status never claims more fulfillment than the order input carries', () => {
  // Saleor 3.23 rejects FULFILLED/PARTIALLY_FULFILLED with no fulfillment
  // lines ("Invalid order status."); historical orders are seeded without any.
  assert.equal(adapter.bulkOrderStatus({ orderQuantity: 1, fulfillmentQuantity: 0 }), 'UNFULFILLED');
  assert.equal(adapter.bulkOrderStatus({ orderQuantity: 2, fulfillmentQuantity: 1 }), 'PARTIALLY_FULFILLED');
  assert.equal(adapter.bulkOrderStatus({ orderQuantity: 2, fulfillmentQuantity: 2 }), 'FULFILLED');
});

test('invariant parser keeps N/A as text instead of coercing it to zero', () => {
  const parsed = adapter.parseInvariantRows([
    'negative_stock|0',
    'webhook_recovery|N/A',
    'webhook_recovery_reason|no receiver',
  ].join('\n'));
  assert.equal(parsed.negative_stock, 0);
  assert.equal(parsed.webhook_recovery, 'N/A');
  assert.equal(parsed.webhook_recovery_reason, 'no receiver');
});

test('a previous-generation dataset.yaml supplies the spec hash but not stale counts', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'saleor-dataset-'));
  try {
    const stale = path.join(dir, 'stale.yaml');
    fs.writeFileSync(stale, 'schema: commerce-bench/dataset/2\nseed: 20261217\ncanonical:\n  products: 10000\n  variantsPerProduct: 2\n');
    const resolved = adapter.resolveDataset({ env: {}, datasetFile: stale });
    assert.equal(resolved.dataset.products, adapter.CANONICAL_DATASET.products);
    assert.equal(resolved.dataset.variantsPerProduct, adapter.CANONICAL_DATASET.variantsPerProduct);
    assert.equal(resolved.dataset.seed, adapter.CANONICAL_DATASET.seed);
    assert.match(resolved.datasetSpecHash, /^[0-9a-f]{64}$/);

    const current = path.join(dir, 'current.yaml');
    fs.writeFileSync(current, 'schema: commerce-bench/dataset/3\nseed: 42\ncanonical:\n  products: 300\n');
    const updated = adapter.resolveDataset({ env: {}, datasetFile: current });
    assert.equal(updated.dataset.products, 300, 'a current-generation file is still authoritative');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('snapshot metadata validates dataset identity/profile and fails on mismatch', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const meta = require('./fixtures/snapshot-meta.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'saleor-snap-'));
  try {
    fs.writeFileSync(path.join(dir, 'saleor.dump'), 'dump-bytes');
    fs.writeFileSync(path.join(dir, 'media.tgz'), 'media-bytes');
    const built = meta.buildSnapshotMetadata(dir, { env: {} });
    assert.match(built.dataset_hash, /^[0-9a-f]{64}$/);
    assert.equal(built.profile, 'shared');
    const ok = meta.validateSnapshotMetadata(dir, { env: { BENCH_PROFILE: 'tuned' } });
    assert.equal(ok.ok, true, ok.errors.join('; '));
    const mismatch = meta.validateSnapshotMetadata(dir, { env: { BENCH_DATASET_SEED: '99' } });
    assert.equal(mismatch.ok, false);
    assert.ok(mismatch.errors.some((error) => /dataset hash/.test(error)));
    fs.rmSync(path.join(dir, 'snapshot.json'));
    const missing = meta.validateSnapshotMetadata(dir, { env: {} });
    assert.equal(missing.ok, false);
    assert.ok(missing.errors.some((error) => /metadata missing/.test(error)));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
