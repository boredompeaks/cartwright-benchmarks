'use strict';

/**
 * Unit tests for the Vendure adapter against a local HTTP stub.
 *
 * The stub speaks enough Shop API, Admin API and mock-gateway shape to verify
 * the adapter's request construction, session/token handling, union
 * ErrorResult classification, pagination, checkout/pay split, webhook
 * reconciliation and race helpers. It is not a Vendure server and these tests
 * are not live verification.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const adapter = require('./adapter.js');
const DATASET_YAML = path.join(__dirname, '..', '..', 'dataset.yaml');

const PLATFORM = 'vendure';

function pad(value, width) {
  return String(value).padStart(width, '0');
}

function baseOrder(overrides = {}) {
  return {
    id: 'o1',
    code: 'ORDER-1',
    state: 'AddingItems',
    active: true,
    total: 6899,
    totalWithTax: 6899,
    subTotalWithTax: 1999,
    currencyCode: 'INR',
    couponCodes: [],
    lines: [
      {
        id: 'l1',
        quantity: 1,
        unitPrice: 1999,
        unitPriceWithTax: 1999,
        linePrice: 1999,
        linePriceWithTax: 1999,
        productVariant: {
          id: 'v1',
          sku: 'bench-product-00001-s',
          name: 'Small',
          product: { id: 'p1', name: 'Bench Product 00001', slug: 'bench-product-00001' },
        },
      },
    ],
    customer: null,
    shippingAddress: null,
    billingAddress: null,
    shippingLines: [],
    payments: [],
    ...overrides,
  };
}

function product() {
  return {
    id: 'p1',
    name: 'Bench Product 00001',
    slug: 'bench-product-00001',
    description: 'Canonical benchmark product 1',
    enabled: true,
    featuredAsset: null,
    collections: [{ id: 'col1', name: 'Bench Category 01', slug: 'bench-category-01' }],
    variants: [
      { id: 'v1', name: 'Small', sku: 'bench-product-00001-s', price: 1999, priceWithTax: 1999, stockLevel: 'IN_STOCK' },
      { id: 'v2', name: 'Large', sku: 'bench-product-00001-l', price: 2499, priceWithTax: 2499, stockLevel: 'IN_STOCK' },
    ],
  };
}

function operationName(query) {
  const match = String(query).match(/(?:query|mutation)\s+([A-Za-z_][A-Za-z0-9_]*)/);
  return match ? match[1] : '';
}

function createMock() {
  const state = {
    adminOrder: baseOrder(),
    adminToken: null,
    paymentInputs: [],
    gatewayIntents: [],
    gatewayConfirms: [],
    events: { events: [], next_seq: 0 },
    requests: [],
  };

  function order() {
    return state.adminOrder;
  }

  function handleGraphQL(req, res, api, body) {
    const query = body.query || '';
    const variables = body.variables || {};
    const op = operationName(query);
    state.requests.push({ api, op, variables, query, headers: req.headers });
    const send = (data) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data }));
    };
    const errors = (list) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ errors: list }));
    };

    if (req.headers.authorization === 'Bearer invalid-token') {
      return errors([{ message: 'unauthorized', extensions: { code: 'UNAUTHORIZED' } }]);
    }
    if (query.includes('thisFieldDoesNotExist')) {
      return errors([{ message: 'Cannot query field "thisFieldDoesNotExist"', extensions: { code: 'GRAPHQL_ERROR' } }]);
    }

    switch (op) {
      case 'BenchActiveChannel':
        return send({ activeChannel: { id: '1', code: 'bench', currencyCode: 'INR', defaultLanguageCode: 'en' } });
      case 'BenchHome':
        return send({
          activeChannel: { id: '1', code: 'bench', currencyCode: 'INR' },
          activeOrder: order(),
          products: { totalItems: 1, items: [product()] },
          collections: { totalItems: 1, items: [{ id: 'col1', name: 'Bench Category 01', slug: 'bench-category-01' }] },
        });
      case 'BenchProducts':
        return send({ products: { totalItems: 3, items: [product()] } });
      case 'BenchProduct':
        return send({ product: variables.id === 'p1' || variables.slug === 'bench-product-00001' ? product() : null });
      case 'BenchSearch':
        return send({
          search: {
            totalItems: 2,
            items: [{
              productId: 'p1',
              productName: 'Bench Product 00001',
              slug: 'bench-product-00001',
              productVariantId: 'v1',
              productVariantName: 'Small',
              sku: 'bench-product-00001-s',
              price: { value: 1999 },
              priceWithTax: { value: 1999 },
              score: 1,
            }],
          },
        });
      case 'BenchActiveOrder':
        return send({ activeOrder: order() });
      case 'BenchAddItem': {
        if (variables.quantity < 0) {
          return send({ addItemToOrder: { errorCode: 'NEGATIVE_QUANTITY_ERROR', message: 'negative quantity' } });
        }
        if (String(variables.variantId).startsWith('bad')) {
          return send({ addItemToOrder: { errorCode: 'INSUFFICIENT_STOCK_ERROR', message: 'no stock', quantityAvailable: 0 } });
        }
        state.adminOrder = {
          ...order(),
          lines: [
            ...order().lines,
            {
              id: `l${order().lines.length + 1}`,
              quantity: variables.quantity,
              unitPrice: 1999,
              unitPriceWithTax: 1999,
              linePrice: 1999 * variables.quantity,
              linePriceWithTax: 1999 * variables.quantity,
              productVariant: order().lines[0].productVariant,
            },
          ],
        };
        return send({ addItemToOrder: order() });
      }
      case 'BenchAdjustLine': {
        state.adminOrder = {
          ...order(),
          lines: order().lines.map((line) => (line.id === variables.lineId ? { ...line, quantity: variables.quantity } : line)),
        };
        return send({ adjustOrderLine: order() });
      }
      case 'BenchRemoveLine':
        state.adminOrder = { ...order(), lines: order().lines.filter((line) => line.id !== variables.lineId) };
        return send({ removeOrderLine: order() });
      case 'BenchApplyCoupon':
        if (String(variables.code).startsWith('BOGUS')) {
          return send({ applyCouponCode: { errorCode: 'COUPON_CODE_INVALID_ERROR', message: 'invalid coupon' } });
        }
        state.adminOrder = { ...order(), couponCodes: [...order().couponCodes, variables.code] };
        return send({ applyCouponCode: order() });
      case 'BenchRemoveCoupon':
        state.adminOrder = { ...order(), couponCodes: order().couponCodes.filter((code) => code !== variables.code) };
        return send({ removeCouponCode: order() });
      case 'BenchLogin': {
        const admin = api === 'admin';
        if (variables.password === 'bad') {
          return send({ login: { errorCode: 'INVALID_CREDENTIALS_ERROR', message: 'bad credentials' } });
        }
        const token = admin ? 'admin-token' : 'shop-token';
        if (admin) state.adminToken = token;
        res.setHeader('vendure-auth-token', token);
        return send({ login: { id: admin ? 'u1' : 'c1', identifier: variables.username } });
      }
      case 'BenchLogout':
        return send({ logout: { success: true } });
      case 'BenchActiveCustomer':
        return send({
          activeCustomer: {
            id: 'c1',
            firstName: 'Bench',
            lastName: 'Customer',
            emailAddress: 'bench-customer-00001@example.invalid',
            phoneNumber: '9876543210',
            addresses: [{
              id: 'a1',
              fullName: 'Bench Customer',
              streetLine1: '1 Bench Street',
              city: 'Mumbai',
              province: 'Maharashtra',
              postalCode: '400001',
              country: { code: 'IN', name: 'India' },
              defaultShippingAddress: true,
              defaultBillingAddress: true,
            }],
          },
          activeOrder: order(),
        });
      case 'BenchAdminMe':
        return send({ me: { id: 'u1', identifier: 'superadmin' } });
      case 'BenchRegister':
        return send({ registerCustomerAccount: { success: true } });
      case 'BenchSetCustomer':
        state.adminOrder = { ...order(), customer: { id: 'c1', emailAddress: variables.input.emailAddress } };
        return send({ setCustomerForOrder: order() });
      case 'BenchSetShippingAddress':
        state.adminOrder = { ...order(), shippingAddress: { id: 'a1', ...variables.input, country: { code: variables.input.countryCode } } };
        return send({ setOrderShippingAddress: order() });
      case 'BenchSetBillingAddress':
        state.adminOrder = { ...order(), billingAddress: { id: 'a1', ...variables.input, country: { code: variables.input.countryCode } } };
        return send({ setOrderBillingAddress: order() });
      case 'BenchEligibleShippingMethods':
        return send({ eligibleShippingMethods: [{ id: 'sm1', name: 'Bench Standard', code: 'bench-standard', price: 4900, priceWithTax: 4900 }] });
      case 'BenchSetShippingMethod':
        state.adminOrder = { ...order(), state: 'ArrangingPayment' };
        return send({ setOrderShippingMethod: order() });
      case 'BenchEligiblePaymentMethods':
        return send({ eligiblePaymentMethods: [{ id: 'pm1', code: 'bench-mock-gateway', name: 'Bench Mock', isEligible: true }] });
      case 'BenchTransitionOrder':
        state.adminOrder = { ...order(), state: variables.state };
        return send({ transitionOrderToState: order() });
      case 'BenchAddPayment':
        state.paymentInputs.push(variables.input);
        if (variables.input.method !== 'bench-mock-gateway') {
          return send({ addPaymentToOrder: { errorCode: 'INELIGIBLE_PAYMENT_METHOD_ERROR', message: 'not eligible' } });
        }
        state.adminOrder = { ...order(), state: 'PaymentSettled' };
        return send({ addPaymentToOrder: { id: order().id, code: order().code, state: 'PaymentSettled', totalWithTax: order().totalWithTax } });
      case 'BenchAdminOrders': {
        const skip = variables.options?.skip || 0;
        const take = variables.options?.take || 20;
        const total = 3;
        const items = [];
        for (let index = skip; index < Math.min(total, skip + take); index += 1) {
          items.push({
            id: `o${index + 1}`,
            code: `ORDER-${index + 1}`,
            state: 'OrderCompleted',
            totalWithTax: 6899,
            currencyCode: 'INR',
            orderPlacedAt: '2026-01-01T00:00:00.000Z',
            customer: { id: 'c1', emailAddress: 'bench-customer-00001@example.invalid' },
          });
        }
        return send({ orders: { totalItems: total, items } });
      }
      case 'BenchAdminOrder':
        return send({ order: { ...order(), payments: [{ id: 'pay1', method: 'bench-mock-gateway', state: 'Settled', amount: 6899, transactionId: 'pay_1', createdAt: '2026-01-01' }] } });
      case 'BenchAdminVariants':
        return send({ productVariants: { totalItems: 2, items: [{ id: 'v1', sku: 'a', price: 1999, stockOnHand: 10, product: { id: 'p1', name: 'x' } }, { id: 'v2', sku: 'b', price: 1999, stockOnHand: 10, product: { id: 'p1', name: 'x' } }] } });
      case 'BenchAdminVariant':
        return send({ productVariant: { id: variables.id, sku: 'a', price: 1999, stockOnHand: 10, product: { id: 'p1', name: 'x' } } });
      case 'BenchUpdateVariant':
        return send({ updateProductVariant: { id: variables.input.id, sku: 'a', price: variables.input.price ?? 1999, stockOnHand: variables.input.stockOnHand ?? 10 } });
      case 'BenchAddNote':
        return send({ addNoteToOrder: { id: variables.input.id } });
      default:
        return errors([{ message: `unhandled operation ${op}`, extensions: { code: 'GRAPHQL_ERROR' } }]);
    }
  }

  function handler(req, res) {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const url = new URL(req.url, 'http://vendure.test');
      const raw = Buffer.concat(chunks).toString('utf8');
      if (url.pathname === '/health') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ status: 'ok' }));
        return;
      }
      if (url.pathname === '/shop-api' || url.pathname === '/admin-api') {
        let body = {};
        try {
          body = raw ? JSON.parse(raw) : {};
        } catch {
          res.writeHead(400);
          res.end('bad json');
          return;
        }
        return handleGraphQL(req, res, url.pathname === '/admin-api' ? 'admin' : 'shop', body);
      }
      if (url.pathname === '/v1/intents' && req.method === 'POST') {
        const body = JSON.parse(raw);
        state.gatewayIntents.push(body);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ id: 'pi_1', status: 'requires_payment', ...body }));
        return;
      }
      if (/^\/v1\/intents\/[^/]+\/confirm$/.test(url.pathname) && req.method === 'POST') {
        const body = JSON.parse(raw);
        state.gatewayConfirms.push(body);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ id: 'pi_1', status: 'succeeded', payment_id: 'pay_1', duplicate: false }));
        return;
      }
      if (/^\/v1\/intents\/[^/]+\/refund$/.test(url.pathname) && req.method === 'POST') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ id: 're_1', status: 'succeeded' }));
        return;
      }
      if (url.pathname === '/v1/events' && req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(state.events));
        return;
      }
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: `unhandled ${req.method} ${url.pathname}` }));
    });
  }

  return { handler, state, order };
}

async function withServer(fn) {
  const mock = createMock();
  const server = http.createServer(mock.handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    return await fn(baseUrl, mock);
  } finally {
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

function makeCtx(baseUrl, overrides = {}) {
  const tags = [];
  return {
    baseUrl,
    env: {},
    config: {
      baseUrl,
      gatewayUrl: baseUrl,
      adminUsername: 'superadmin',
      adminPassword: 'admin-pass',
      customerPassword: 'cust-pass',
      staffPassword: 'staff-pass',
      customerEmail: 'bench-customer-00001@example.invalid',
      paymentMethodCode: 'bench-mock-gateway',
      ...(overrides.config || {}),
    },
    state: overrides.state || {},
    requests: tags,
    tag(record) {
      tags.push(record);
    },
  };
}

async function customerSession(ctx) {
  return adapter.login(ctx, {
    username: 'bench-customer-00001@example.invalid',
    password: 'cust-pass',
    kind: 'customer',
  });
}

/* ------------------------------------------------------------------------- */
/* Tests                                                                     */
/* ------------------------------------------------------------------------- */

test('init reads the active channel from the Shop API', async () => {
  await withServer(async (baseUrl, mock) => {
    const ctx = makeCtx(baseUrl);
    const result = await adapter.init(ctx);
    assert.equal(result.platform, PLATFORM);
    assert.equal(result.reachable, true);
    assert.equal(result.activeChannel.code, 'bench');
    assert.equal(result.payment.mode, 'mock-gateway');
    const request = mock.state.requests.find((entry) => entry.op === 'BenchActiveChannel');
    assert.equal(request.api, 'shop');
    assert.match(request.headers['x-commerce-bench-tags'], /^[A-Za-z0-9_-]+$/);
  });
});

test('catalogList paginates with an opaque offset cursor', async () => {
  await withServer(async (baseUrl, mock) => {
    const ctx = makeCtx(baseUrl);
    const first = await adapter.catalogList(ctx, null, { pageSize: 1 });
    assert.equal(first.items.length, 1);
    assert.equal(first.total, 3);
    assert.equal(first.items[0].variants.length, 2);
    assert.ok(first.nextCursor);
    await adapter.catalogList(ctx, null, { cursor: first.nextCursor, pageSize: 1 });
    const requests = mock.state.requests.filter((entry) => entry.op === 'BenchProducts');
    assert.equal(requests[0].variables.skip, 0);
    assert.equal(requests[1].variables.skip, 1);
    const decoded = JSON.parse(Buffer.from(first.nextCursor, 'base64url').toString('utf8'));
    assert.deepEqual(decoded, { offset: 1 });
  });
});

test('search requires a term and normalizes results', async () => {
  await withServer(async (baseUrl) => {
    const ctx = makeCtx(baseUrl);
    await assert.rejects(() => adapter.search(ctx, null, {}), (error) => error.code === 'CONFIGURATION_ERROR');
    const result = await adapter.search(ctx, null, { query: 'bench' });
    assert.equal(result.items[0].variantId, 'v1');
    assert.equal(result.items[0].price, '19.99');
    assert.equal(result.total, 2);
  });
});

test('productDetail returns a normalized product and a typed negative for unknown ids', async () => {
  await withServer(async (baseUrl) => {
    const ctx = makeCtx(baseUrl);
    const detail = await adapter.productDetail(ctx, null, { productId: 'p1' });
    assert.equal(detail.slug, 'bench-product-00001');
    assert.equal(detail.variantId, 'v1');
    await assert.rejects(
      () => adapter.productDetail(ctx, null, { productId: 'missing' }),
      (error) => error.code === 'PRODUCT_NOT_FOUND' && error.expected === true,
    );
  });
});

test('cart add/update/remove/coupon map onto Shop API mutations', async () => {
  await withServer(async (baseUrl, mock) => {
    const ctx = makeCtx(baseUrl);
    const session = await customerSession(ctx);
    const added = await adapter.cartAdd(ctx, session, { productId: 'p1', qty: 1 });
    assert.equal(added.items.length, 2);
    assert.equal(added.items[0].lineId, 'l1');
    const updated = await adapter.cartUpdate(ctx, session, { lineId: 'l1', qty: 3 });
    assert.equal(updated.items[0].quantity, 3);
    const coupon = await adapter.couponApply(ctx, session, { code: 'BENCH-PCT10' });
    assert.deepEqual(coupon.couponCodes, ['BENCH-PCT10']);
    const removed = await adapter.cartRemove(ctx, session, { lineId: 'l1' });
    assert.equal(removed.items.length, 1);
    const ops = mock.state.requests.map((entry) => entry.op);
    assert.ok(ops.includes('BenchAddItem'));
    assert.ok(ops.includes('BenchAdjustLine'));
    assert.ok(ops.includes('BenchApplyCoupon'));
    assert.ok(ops.includes('BenchRemoveLine'));
  });
});

test('coupon rejection is an expected negative, not a transport failure', async () => {
  await withServer(async (baseUrl) => {
    const ctx = makeCtx(baseUrl);
    const session = await customerSession(ctx);
    await assert.rejects(
      () => adapter.couponApply(ctx, session, { code: 'BOGUS-1' }),
      (error) => error.code === 'COUPON_CODE_INVALID_ERROR' && error.expected === true,
    );
  });
});

test('customer login captures the bearer session token; admin login uses the Admin API', async () => {
  await withServer(async (baseUrl, mock) => {
    const ctx = makeCtx(baseUrl);
    const customer = await customerSession(ctx);
    assert.equal(customer.token, 'shop-token');
    assert.equal(customer.kind, 'customer');
    assert.equal(customer.profile.customer.email, 'bench-customer-00001@example.invalid');
    const staff = await adapter.login(ctx, { username: 'superadmin', password: 'admin-pass', kind: 'staff' });
    assert.equal(staff.token, 'admin-token');
    assert.equal(staff.api, 'admin');
    assert.equal(mock.state.adminToken, 'admin-token');
    await assert.rejects(
      () => adapter.login(ctx, { username: 'x', password: 'bad', kind: 'customer' }),
      (error) => error.code === 'INVALID_CREDENTIALS_ERROR' && error.expected === true,
    );
  });
});

test('logout invalidates the session and clears the local token', async () => {
  await withServer(async (baseUrl) => {
    const ctx = makeCtx(baseUrl);
    const session = await customerSession(ctx);
    const result = await adapter.logout(ctx, session);
    assert.equal(result.loggedOut, true);
    assert.equal(result.revoked, true);
    assert.equal(session.token, null);
  });
});

test('refresh re-authenticates (no refresh token) and reports rotation false', async () => {
  await withServer(async (baseUrl) => {
    const ctx = makeCtx(baseUrl);
    const session = await customerSession(ctx);
    const renewed = await adapter.refresh(ctx, session);
    assert.equal(renewed.renewed, true);
    assert.equal(renewed.rotated, false);
    assert.equal(renewed.token, 'shop-token');
  });
});

test('checkout sets customer/address/shipping and stops at ArrangingPayment', async () => {
  await withServer(async (baseUrl) => {
    const ctx = makeCtx(baseUrl);
    const session = await customerSession(ctx);
    const result = await adapter.checkout(ctx, session, {
      email: 'bench-guest@bench.invalid',
      address: {
        fullName: 'Bench Guest',
        streetLine1: '1 Bench Street',
        city: 'Mumbai',
        province: 'Maharashtra',
        postalCode: '400001',
        countryCode: 'IN',
        phoneNumber: '9876543210',
      },
      shippingMethod: 'sm1',
    });
    assert.equal(result.state, 'ArrangingPayment');
    assert.equal(result.readyToPay, true);
    assert.equal(result.paymentMethods[0].code, 'bench-mock-gateway');
    assert.equal(result.placed, false);
  });
});

test('checkout accepts a synthetic manifest address handle the driver cannot map', async () => {
  // The driver keeps per-VU state but does not forward the handle manifest's
  // address map, so a manifest handle (no DB row) must still produce the
  // canonical address instead of failing every checkout.
  await withServer(async (baseUrl) => {
    const ctx = makeCtx(baseUrl);
    const session = await customerSession(ctx);
    const result = await adapter.checkout(ctx, session, {
      email: 'bench-guest@bench.invalid',
      addressId: 'bench-address-00001',
      shippingMethod: 'sm1',
    });
    assert.equal(result.state, 'ArrangingPayment');
    assert.equal(result.readyToPay, true);
  });
});

test('pay in plugin mode calls addPaymentToOrder with the gateway metadata', async () => {
  await withServer(async (baseUrl, mock) => {
    const ctx = makeCtx(baseUrl);
    const session = await customerSession(ctx);
    await adapter.checkout(ctx, session, { email: 'g@bench.invalid', shippingMethod: 'sm1' });
    const result = await adapter.pay(ctx, session, {});
    assert.equal(result.state, 'PaymentSettled');
    assert.equal(result.captured, true);
    assert.equal(result.fallback, 'plugin');
    assert.equal(mock.state.paymentInputs.length, 1);
    assert.equal(mock.state.paymentInputs[0].method, 'bench-mock-gateway');
    assert.equal(mock.state.paymentInputs[0].metadata.orderRef, 'ORDER-1');
    assert.equal(mock.state.gatewayIntents.length, 0);
  });
});

test('pay in adapter-mediated fallback creates and confirms the intent exactly once', async () => {
  await withServer(async (baseUrl, mock) => {
    const ctx = makeCtx(baseUrl, { config: { paymentFallback: 'adapter' } });
    const session = await customerSession(ctx);
    await adapter.checkout(ctx, session, { email: 'g@bench.invalid', shippingMethod: 'sm1' });
    const result = await adapter.pay(ctx, session, {});
    assert.equal(result.fallback, 'adapter-mediated');
    assert.equal(mock.state.gatewayIntents.length, 1);
    assert.equal(mock.state.gatewayConfirms.length, 1);
    const input = mock.state.paymentInputs[0];
    assert.equal(input.metadata.benchFallback, true);
    assert.equal(input.metadata.confirmed, true);
    assert.equal(input.metadata.paymentRef, 'pay_1');
  });
});

test('pay rejects an order that has not been through checkout', async () => {
  await withServer(async (baseUrl) => {
    const ctx = makeCtx(baseUrl);
    const session = await customerSession(ctx);
    await assert.rejects(
      () => adapter.pay(ctx, session, {}),
      (error) => error.code === 'ORDER_STATE_TRANSITION_ERROR' && error.expected === true,
    );
  });
});

function signedEvent(secret, overrides = {}) {
  const event = {
    event_id: 'evt_1',
    type: 'payment.succeeded',
    intent_id: 'pi_1',
    payment_id: 'pay_1',
    order_ref: 'ORDER-1',
    status: 'succeeded',
    seq: 1,
    created_at: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
  event.signature = crypto.createHmac('sha256', secret).update(adapter.canonicalJson(event)).digest('hex');
  return event;
}

test('webhook verifies the signature, reconciles once and deduplicates', async () => {
  await withServer(async (baseUrl, mock) => {
    mock.state.events = { events: [signedEvent('mock-gateway-secret')], next_seq: 1 };
    const ctx = makeCtx(baseUrl);
    const first = await adapter.webhook(ctx, null, {});
    assert.equal(first.received, 1);
    assert.equal(first.processed, 1);
    assert.equal(first.failed, 0);
    assert.equal(first.recoveryRate, 1);
    const second = await adapter.webhook(ctx, null, {});
    assert.equal(second.duplicates, 1);
    assert.equal(second.processed, 0);
  });
});

test('webhook rejects a tampered signature instead of reconciling it', async () => {
  await withServer(async (baseUrl, mock) => {
    const event = signedEvent('mock-gateway-secret');
    event.status = 'tampered';
    mock.state.events = { events: [event], next_seq: 1 };
    const ctx = makeCtx(baseUrl);
    const result = await adapter.webhook(ctx, null, {});
    assert.equal(result.invalidSignature, 1);
    assert.equal(result.processed, 0);
  });
});

test('adminOrdersPage paginates and adminExportCsv serialises real pages', async () => {
  await withServer(async (baseUrl) => {
    const ctx = makeCtx(baseUrl);
    const page = await adapter.adminOrdersPage(ctx, null, { pageSize: 2 });
    assert.equal(page.items.length, 2);
    assert.equal(page.total, 3);
    assert.ok(page.nextCursor);
    assert.equal(page.items[0].total, '68.99');
    const exported = await adapter.adminExportCsv(ctx, null, { pageSize: 2, limit: 3 });
    assert.equal(exported.rows, 3);
    assert.match(exported.csv, /^id,code,state,totalMinor,currencyCode,orderPlacedAt,customerEmail/);
    assert.match(exported.csv, /ORDER-1/);
  });
});

test('adminBulkPrice and adminBulkStock update every resolved variant', async () => {
  await withServer(async (baseUrl) => {
    const ctx = makeCtx(baseUrl);
    const price = await adapter.adminBulkPrice(ctx, null, { ids: ['v1', 'v2'], price: '24.99' });
    assert.equal(price.updated, 2);
    const stock = await adapter.adminBulkStock(ctx, null, { ids: ['v1'], stockOnHand: 7 });
    assert.equal(stock.updated, 1);
    assert.equal(stock.results[0].stockOnHand, 7);
  });
});

test('adminBulkPrice fails the item, not the call, when no price is supplied', async () => {
  await withServer(async (baseUrl) => {
    const ctx = makeCtx(baseUrl);
    const result = await adapter.adminBulkPrice(ctx, null, { ids: ['v1'] });
    assert.equal(result.updated, 0);
    assert.equal(result.failed, 1);
    assert.equal(result.results[0].code, 'CONFIGURATION_ERROR');
  });
});

test('raceDoubleCapture with one idempotency key yields one payment id', async () => {
  await withServer(async (baseUrl) => {
    const ctx = makeCtx(baseUrl);
    const result = await adapter.raceDoubleCapture(ctx, null, { concurrent: 4, idempotencyKey: 'race-1' });
    assert.equal(result.distinctPaymentIds, 1);
    assert.equal(result.duplicateCaptures, 0);
    assert.equal(result.succeeded, 4);
  });
});

test('raceOversell reports accepted units above the observed initial stock', async () => {
  await withServer(async (baseUrl) => {
    const ctx = makeCtx(baseUrl);
    const result = await adapter.raceOversell(ctx, null, { variantId: 'v1', concurrent: 4, quantity: 5, initialStock: 10 });
    assert.equal(result.accepted, 4);
    assert.equal(result.acceptedUnits, 20);
    assert.equal(result.oversold, true);
  });
});

test('fuzz is deterministic and classifies every attempt without 5xx', async () => {
  await withServer(async (baseUrl) => {
    const ctx = makeCtx(baseUrl);
    const session = await customerSession(ctx);
    const first = await adapter.fuzz(ctx, session, { iterations: 12, seed: 7 });
    const second = await adapter.fuzz(ctx, session, { iterations: 12, seed: 7 });
    assert.equal(first.serverErrors, 0, JSON.stringify(first.results));
    assert.equal(first.unexpectedSuccesses, 0, JSON.stringify(first.results));
    assert.deepEqual(
      first.results.map((entry) => entry.outcome),
      second.results.map((entry) => entry.outcome),
    );
  });
});

test('invariants parses counters and explicit N/A reasons', async () => {
  const parsed = adapter.parseInvariantRows([
    'negative_stock|0|',
    'oversold_orders|1|',
    'duplicate_captures|0|',
    'coupon_reuse|0|',
    'orphan_reservations|0|',
    'ledger_stock_mismatch||stock movement ledger not verified',
    'webhook_recovery||reported by the webhook operation',
    'deadlocks|2|',
  ].join('\n'));
  assert.equal(parsed.counters.negative_stock, 0);
  assert.equal(parsed.counters.oversold_orders, 1);
  assert.equal(parsed.counters.deadlocks, 2);
  assert.equal(parsed.unavailable.ledger_stock_mismatch, 'stock movement ledger not verified');
  assert.equal(parsed.unavailable.webhook_recovery, 'reported by the webhook operation');

  await withServer(async (baseUrl) => {
    const ctx = makeCtx(baseUrl);
    ctx.sql = async () => ([
      { metric: 'negative_stock', value: '0' },
      { metric: 'oversold_orders', value: '0' },
      { metric: 'duplicate_captures', value: '0' },
      { metric: 'coupon_reuse', value: '0' },
      { metric: 'orphan_reservations', value: '0' },
      { metric: 'ledger_stock_mismatch', value: '', na_reason: 'ledger not statically verified' },
      { metric: 'webhook_recovery', value: '', na_reason: 'reported by the webhook operation' },
      { metric: 'deadlocks', value: '0' },
    ]);
    const result = await adapter.invariants(ctx);
    assert.equal(result.negative_stock, 0);
    assert.equal(result.ledger_stock_mismatch, null);
    assert.equal(result.na.ledger_stock_mismatch, 'ledger not statically verified');
  });
});

test('money conversion is exact integer minor units, never floats', () => {
  assert.equal(adapter.toMinorUnits('19.99'), 1999);
  assert.equal(adapter.toMinorUnits('100'), 10000);
  assert.equal(adapter.toMinorUnits(2499), 2499);
  assert.equal(adapter.fromMinorUnits(1999), '19.99');
  assert.equal(adapter.fromMinorUnits(100), '1.00');
  assert.equal(adapter.fromMinorUnits(-5), '-0.05');
  assert.throws(() => adapter.toMinorUnits('1.2.3'));
});

test('dataset resolves canonical dataset.yaml by default and honours BENCH_* overrides', () => {
  const original = process.env.BENCH_PRODUCT_COUNT;
  delete process.env.BENCH_PRODUCT_COUNT;
  try {
    const resolved = adapter.resolveDataset({ env: {} });
    assert.equal(resolved.source, DATASET_YAML);
    assert.equal(resolved.dataset.seed, 42);
    assert.equal(resolved.dataset.products, 2000);
    assert.equal(resolved.dataset.variantsPerProduct, 5);
    assert.equal(resolved.dataset.categories, 50);
    assert.equal(resolved.dataset.historicalOrders, 50000);
    assert.equal(resolved.dataset.coupons, 100);
    assert.equal(resolved.dataset.expiredCoupons, 2);
    const canonicalSpecHash = crypto.createHash('sha256').update(fs.readFileSync(DATASET_YAML)).digest('hex');
    assert.equal(resolved.datasetSpecHash, canonicalSpecHash);
    assert.notEqual(resolved.datasetSpecHash, crypto.createHash('sha256').update('vendure-task-profile').digest('hex'));
    const overridden = adapter.resolveDataset({ env: { BENCH_PRODUCT_COUNT: '12', BENCH_SEED: '99' } });
    assert.equal(overridden.dataset.products, 12);
    assert.equal(overridden.dataset.seed, 99);
    assert.throws(
      () => adapter.resolveDataset({ env: {}, datasetFile: '/nonexistent/dataset.yaml' }),
      /cannot read dataset file/,
    );
  } finally {
    if (original !== undefined) process.env.BENCH_PRODUCT_COUNT = original;
  }
});

test('home returns the active order and first catalog page', async () => {
  await withServer(async (baseUrl) => {
    const ctx = makeCtx(baseUrl);
    const result = await adapter.home(ctx, null);
    assert.equal(result.activeOrder.code, 'ORDER-1');
    assert.equal(result.products.length, 1);
    assert.equal(result.collections[0].slug, 'bench-category-01');
  });
});

test('forgotPassword and fixture operations without a runner are typed gaps', async () => {
  await withServer(async (baseUrl) => {
    const ctx = makeCtx(baseUrl);
    await assert.rejects(() => adapter.forgotPassword(ctx, { email: 'x@example.invalid' }), (error) => error.code === 'CAPABILITY_GAP');
    await assert.rejects(() => adapter.seed(ctx), (error) => error.code === 'CAPABILITY_GAP');
    await assert.rejects(() => adapter.reset(ctx), (error) => error.code === 'CAPABILITY_GAP');
    await assert.rejects(() => adapter.snapshot(ctx), (error) => error.code === 'CAPABILITY_GAP');
  });
});

test('raceCoupon reports accepted applications above a supplied usage limit', async () => {
  await withServer(async (baseUrl) => {
    const ctx = makeCtx(baseUrl);
    const result = await adapter.raceCoupon(ctx, null, { variantId: 'v1', code: 'BENCH-ONCE-01', concurrent: 3, usageLimit: 1 });
    assert.equal(result.accepted, 3);
    assert.equal(result.overburn, true);
  });
});

test('the seeder fills only neutral timestamps and refuses to fabricate required columns', () => {
  const { buildInsert, SeedError } = require('./fixtures/seed.js');
  const columns = [
    { column_name: 'id', data_type: 'integer', is_nullable: 'NO', column_default: "nextval('x')", is_identity: 'NO' },
    { column_name: 'createdAt', data_type: 'timestamp without time zone', is_nullable: 'NO', column_default: null, is_identity: 'NO' },
    { column_name: 'optionalNote', data_type: 'text', is_nullable: 'YES', column_default: null, is_identity: 'NO' },
  ];
  const sql = buildInsert({
    table: 'sample',
    columns,
    mapping: { id: 'nextval(\'x\')' },
    from: 'FROM generate_series(1, 2) AS src(g)',
    label: 'sample',
  });
  assert.match(sql, /"createdAt"/);
  assert.match(sql, /now\(\)/);
  assert.doesNotMatch(sql, /optionalNote/);
  assert.throws(
    () => buildInsert({
      table: 'sample',
      columns: [{ column_name: 'mystery', data_type: 'uuid', is_nullable: 'NO', column_default: null, is_identity: 'NO' }],
      mapping: {},
      from: 'FROM generate_series(1, 1) AS src(g)',
      label: 'sample',
    }),
    (error) => error instanceof SeedError && /Refusing to fabricate/.test(error.message),
  );
});

test('apiUrl strips one API suffix before appending another', () => {
  const config = adapter.resolveConfig({ env: {}, config: { baseUrl: 'http://127.0.0.1:3000/shop-api' } });
  assert.equal(config.shopApiUrl, 'http://127.0.0.1:3000/shop-api');
  assert.equal(config.adminApiUrl, 'http://127.0.0.1:3000/admin-api');
});
