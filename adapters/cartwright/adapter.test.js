'use strict';

/**
 * Unit/mock tests for the Cartwright adapter (no Cartwright stack, no load).
 *
 * Each test runs against a tiny local HTTP server and asserts the real routes,
 * methods, bodies and errors the adapter emits. Coverage: init, auth
 * (login/refresh/logout/register/forgotPassword), catalogue, cart with explicit
 * lines, checkout address resolution and COD, pay (fake provider flow, COD,
 * already-paid, unknown order, fault token/evidence), orderRead (account/guest),
 * adminRead/adminMutate routes and per-VU staff pool, invariants parsing,
 * seed/reset/snapshot hooks, and the no-silent-fallback / no-auto-refresh
 * contract.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const adapter = require('./adapter');
const { fakePaymentId, fakePaymentSignature } = adapter.internals;

const PRODUCT_PATH = '/api/v1/store/products/bench-product-00001/';
const PRODUCT = {
  id: 7,
  slug: 'bench-product-00001',
  name: 'Bench Product',
  description: 'Synthetic benchmark product',
  price: '19.99',
  stock: 100000,
  in_stock: true,
  category: 'Bench Category 01',
  image: 'products/bench-product.png',
  variant_count: 2,
  variants: [
    { id: 70, name: 'Small', sku: 'bench-product-00001-s', price: '19.99', stock: 100000, is_active: true, position: 0 },
    { id: 71, name: 'Large', sku: 'bench-product-00001-l', price: '24.99', stock: 100000, is_active: true, position: 1 },
  ],
};
const CART_ITEM = {
  id: 99,
  quantity: 1,
  variant: 70,
  product: { id: 7, name: 'Bench Product', slug: 'bench-product-00001', price: '19.99' },
};
const ADDRESS = {
  id: 40001,
  label: 'Home',
  line1: '1 Bench Street',
  line2: '',
  city: 'Mumbai',
  state: 'Maharashtra',
  postal_code: '400001',
  country: 'IN',
  phone: '9876543210',
  is_default: true,
};

function sendJson(res, status, body, headers = {}) {
  res.writeHead(status, { 'content-type': 'application/json', ...headers });
  res.end(body === undefined ? '' : JSON.stringify(body));
}

function orderBody(overrides = {}) {
  return {
    id: 42,
    order_number: 'ORD-42',
    status: 'pending',
    payment_status: 'pending',
    fulfilment_status: 'unfulfilled',
    payment_method: 'prepaid',
    total_amount: '49.98',
    discount_amount: '0.00',
    shipping_amount: '49.00',
    shipping_method: 'bench-standard',
    shipping_method_code: 'bench-standard',
    currency: 'INR',
    coupon: null,
    guest_email: '',
    item_count: 1,
    items: [{ id: 1, product: 7, product_name: 'Bench Product', sku: 'bench-product-00001-s', variant_name: 'Small', price: '19.99', quantity: 2, subtotal: '39.98', currency: 'INR' }],
    created_at: '2026-12-20T00:00:00Z',
    paid_at: null,
    ...overrides,
  };
}

function defaultHandler(req, res) {
  const url = new URL(req.url, 'http://cartwright.test');
  const method = req.method;
  const pathname = url.pathname;
  const chunks = [];
  // Body is already collected by withServer; req.body is attached there.
  const body = req.body ? (() => { try { return JSON.parse(req.body); } catch { return null; } })() : null;

  if (method === 'GET' && pathname === '/health/') {
    sendJson(res, 200, { status: 'ok', checks: { database: true, media_writable: true, shipping_configured: true, notification_outbox_healthy: true } });
    return;
  }
  if (method === 'GET' && pathname === '/api/v1/store/config/') {
    sendJson(res, 200, { name: 'Bench Store', maintenance_mode: false, locale: 'en-IN' });
    return;
  }
  if (method === 'GET' && pathname === '/api/v1/store/products/') {
    sendJson(res, 200, {
      count: 2000,
      total_pages: 100,
      current_page: Number(url.searchParams.get('page') || 1),
      next_page: true,
      results: [PRODUCT],
    });
    return;
  }
  if (method === 'GET' && pathname === PRODUCT_PATH) {
    sendJson(res, 200, PRODUCT);
    return;
  }
  if (method === 'GET' && pathname === '/api/v1/store/cart/') {
    sendJson(res, 200, { id: 10, items: [], coupon_code: null }, {
      'set-cookie': ['csrftoken=csrf-test; Path=/', 'sessionid=session-test; Path=/'],
    });
    return;
  }
  if (method === 'POST' && pathname === '/api/v1/store/cart/') {
    sendJson(res, 201, { id: 10, items: [{ ...CART_ITEM, quantity: body && body.quantity ? body.quantity : 1 }], coupon_code: null });
    return;
  }
  if (method === 'PATCH' && pathname === '/api/v1/store/cart/99/') {
    sendJson(res, 200, { id: 10, items: [{ ...CART_ITEM, quantity: body && body.quantity ? body.quantity : 1 }], coupon_code: null });
    return;
  }
  if (method === 'DELETE' && pathname === '/api/v1/store/cart/99/') {
    sendJson(res, 200, { id: 10, items: [], coupon_code: null });
    return;
  }
  if (method === 'POST' && pathname === '/api/v1/store/cart/coupon/') {
    sendJson(res, 200, { id: 10, items: [CART_ITEM], coupon_code: body && body.code ? body.code : null });
    return;
  }
  if (method === 'POST' && pathname === '/api/v1/account/storefront/login/') {
    sendJson(res, 200, { access: 'customer-token', user: { id: 5, username: 'bench-customer-00001', email: 'bench-customer-00001@example.invalid' } }, {
      'set-cookie': ['refresh_token=refresh-test; Path=/api/; HttpOnly'],
    });
    return;
  }
  if (method === 'POST' && pathname === '/api/v1/account/login/') {
    sendJson(res, 200, { access: 'staff-token', user: { id: 2, username: body && body.username ? body.username : 'bench-staff' } }, {
      'set-cookie': ['refresh_token=staff-refresh; Path=/api/; HttpOnly'],
    });
    return;
  }
  if (method === 'POST' && pathname === '/api/v1/account/token/refresh/') {
    sendJson(res, 200, { access: 'refreshed-access' }, {
      'set-cookie': ['refresh_token=rotated-refresh; Path=/api/; HttpOnly'],
    });
    return;
  }
  if (method === 'POST' && pathname === '/api/v1/account/logout/') {
    sendJson(res, 200, { message: 'Logged out.' }, {
      'set-cookie': ['refresh_token=; Path=/api/; Max-Age=0'],
    });
    return;
  }
  if (method === 'POST' && pathname === '/api/v1/account/register/') {
    sendJson(res, 201, { user: { username: body && body.username, email: body && body.email } });
    return;
  }
  if (method === 'POST' && pathname === '/api/v1/account/password-reset/') {
    sendJson(res, 200, { message: 'queued' });
    return;
  }
  if (method === 'GET' && pathname === '/api/v1/account/addresses/') {
    sendJson(res, 200, [ADDRESS]);
    return;
  }
  if (method === 'POST' && pathname === '/api/v1/store/orders/checkout/') {
    const methodUsed = body && body.payment_method === 'cod' ? 'cod' : 'prepaid';
    sendJson(res, 201, orderBody({
      id: 42,
      order_number: 'ORD-42',
      status: 'pending',
      payment_status: methodUsed === 'cod' ? 'cod_pending' : 'pending',
      payment_method: methodUsed,
      guest_email: body && body.guest_email ? body.guest_email : '',
      full_name: body && body.full_name,
      address: body && body.address,
      city: body && body.city,
      state: body && body.state,
      pincode: body && body.pincode,
    }));
    return;
  }
  if (method === 'GET' && pathname === '/api/v1/store/orders/42/') {
    sendJson(res, 200, orderBody());
    return;
  }
  if (method === 'GET' && pathname === '/api/v1/store/orders/guest/ORD-G-1/') {
    sendJson(res, 200, orderBody({ id: 43, order_number: 'ORD-G-1', guest_email: 'bench-guest@example.invalid' }));
    return;
  }
  if (method === 'POST' && pathname === '/api/v1/store/orders/payment/') {
    sendJson(res, 200, { razorpay_order_id: 'order_bench_abcdef123456', amount: 6899, currency: 'INR' });
    return;
  }
  if (method === 'POST' && pathname === '/api/v1/store/orders/payment/verify/') {
    sendJson(res, 200, { message: 'Payment verified successfully', order_id: 42, status: 'confirmed' });
    return;
  }
  if (method === 'POST' && pathname === '/v1/intents') {
    sendJson(res, 200, {
      id: 'pi_test_1',
      status: 'requires_payment',
      amount_minor: body && body.amount_minor,
      currency: body && body.currency,
      order_ref: body && body.order_ref,
      idempotency_key: body && body.idempotency_key,
    });
    return;
  }
  if (method === 'POST' && pathname === '/v1/intents/pi_test_1/confirm') {
    sendJson(res, 200, { id: 'pi_test_1', status: 'succeeded', payment_id: 'pay_gw_1', duplicate: false });
    return;
  }
  if (method === 'GET' && pathname === '/api/v1/admin/dashboard/') {
    sendJson(res, 200, { ok: true, page: 'dashboard' });
    return;
  }
  if (method === 'GET' && pathname === '/api/v1/admin/health/') {
    sendJson(res, 200, { status: 'ok', checks: { database: true } });
    return;
  }
  if (method === 'GET' && pathname === '/api/v1/admin/orders/') {
    sendJson(res, 200, {
      count: 2,
      total_pages: 1,
      current_page: Number(url.searchParams.get('page') || 1),
      next_page: false,
      results: [{ id: 7, order_number: 'ORD-2024-00000001' }, { id: 8, order_number: 'ORD-2024-00000002' }],
    });
    return;
  }
  if (method === 'GET' && pathname === '/api/v1/admin/orders/7/') {
    sendJson(res, 200, orderBody({ id: 7, order_number: 'ORD-2024-00000001' }));
    return;
  }
  if (method === 'GET' && pathname === '/api/v1/admin/audit-log/') {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('<html><body>audit log</body></html>');
    return;
  }
  if (method === 'POST' && pathname === '/api/v1/admin/orders/7/fulfill/') {
    sendJson(res, 200, { message: 'fulfilled', order_id: 7, status: 'shipped' });
    return;
  }
  if (method === 'POST' && pathname === '/api/v1/admin/orders/7/cancel/') {
    sendJson(res, 200, { message: 'cancelled', order_id: 7, status: 'cancelled' });
    return;
  }
  if (method === 'POST' && pathname === '/api/v1/admin/orders/7/refund/') {
    sendJson(res, 200, { message: 'refunded', order_id: 7, refund: { id: 1, amount: '49.98', status: 'processed' } });
    return;
  }
  if (method === 'POST' && pathname === '/api/v1/admin/inventory/adjustments/') {
    sendJson(res, 201, { movement_id: 1, product_id: 7, delta: 1, stock_after: 100001, reason: 'correction', note: 'bench' });
    return;
  }
  if (method === 'POST' && pathname === '/api/v1/store/products/') {
    sendJson(res, 201, { id: 100, slug: 'bench-synthetic-test' });
    return;
  }
  if (method === 'PATCH' && pathname === '/api/v1/store/products/bench-product-00001/') {
    sendJson(res, 200, { id: 7, slug: 'bench-product-00001' });
    return;
  }
  if (method === 'DELETE' && pathname === '/api/v1/store/products/bench-product-00002/') {
    res.writeHead(204, {});
    res.end();
    return;
  }
  sendJson(res, 404, { error: 'not found', detail: 'not found' });
}

async function withServer(fn, handler = defaultHandler) {
  const requests = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      req.body = Buffer.concat(chunks).toString('utf8');
      requests.push({
        method: req.method,
        url: req.url,
        headers: req.headers,
        body: req.body,
      });
      handler(req, res);
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const apiUrl = `http://127.0.0.1:${port}`;
  try {
    return await fn(apiUrl, requests);
  } finally {
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

function makeCtx(apiUrl, overrides = {}) {
  const requests = [];
  return {
    env: {},
    config: {
      apiUrl,
      customerUsername: 'bench-customer-00001',
      customerPassword: 'customer-test-password',
      staffUsername: 'bench-staff',
      staffPassword: 'staff-test-password',
      staffTotpSecret: 'JBSWY3DPEHPK3PXP',
      guestEmail: 'bench-guest@example.invalid',
      ...(overrides.config || {}),
    },
    state: overrides.state || {},
    family: 'test',
    ...(overrides.extra || {}),
    tag: (record) => requests.push(record),
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    requests,
  };
}

function count(requests, predicate) {
  return requests.filter(predicate).length;
}

function findRequest(requests, method, pathname) {
  return requests.find((entry) => entry.method === method && entry.url.split('?')[0] === pathname);
}

/* ------------------------------------------------------------------------- */
/* Init / config / catalogue                                                 */
/* ------------------------------------------------------------------------- */

test('init probes the real health, store config and catalogue routes', async () => {
  await withServer(async (apiUrl, requests) => {
    const info = await adapter.init(makeCtx(apiUrl));
    assert.equal(info.platform, 'cartwright');
    assert.equal(info.contractVersion, 'commerce-bench/1');
    assert.equal(info.cartwrightCommit, '6668a35b6c29d76542b5b7f183f6b84d90624ad2');
    assert.equal(info.catalogueCount, 2000);
    assert.ok(findRequest(requests, 'GET', '/health/'));
    assert.ok(findRequest(requests, 'GET', '/api/v1/store/config/'));
    const list = requests.find((entry) => entry.method === 'GET' && entry.url.startsWith('/api/v1/store/products/?page=1'));
    assert.ok(list);
  });
});

test('init refuses a required operation declared N/A/unsupported', async () => {
  await withServer(async (apiUrl) => {
    await assert.rejects(
      () => adapter.init({ ...makeCtx(apiUrl), requiredOperations: ['doesNotExist'] }),
      (error) => error.code === 'CAPABILITY_GAP',
    );
  });
});

test('legacy API mount is rejected as a configuration error', async () => {
  await withServer(async (apiUrl) => {
    await assert.rejects(
      () => adapter.init(makeCtx(apiUrl, { config: { mount: 'legacy' } })),
      (error) => error.code === 'CONFIGURATION_ERROR' && /only the \/api\/v1\/ mount/.test(error.message),
    );
  });
});

test('product resolution is not cached across or within dispatches and bare numeric ids work', async () => {
  await withServer(async (apiUrl, requests) => {
    const ctx = makeCtx(apiUrl);
    await adapter.productDetail(ctx, null, { productId: '1' });
    await adapter.productDetail(ctx, null, { productId: '1' });
    const other = makeCtx(apiUrl);
    await adapter.productDetail(other, null, { productId: '1' });
    assert.equal(count(requests, (entry) => entry.method === 'GET' && entry.url === PRODUCT_PATH), 3);
    assert.ok(findRequest(requests, 'GET', '/api/v1/store/products/bench-product-00001/'));
  });
});

test('unknown productId is a typed expected negative', async () => {
  await withServer(async (apiUrl) => {
    await assert.rejects(
      () => adapter.productDetail(makeCtx(apiUrl), null, { productId: '999999' }),
      (error) => error.name === 'ExpectedNegativeError' && error.code === 'PRODUCT_NOT_FOUND' && error.expected === true,
    );
  });
});

test('catalogList pages and search requires a query', async () => {
  await withServer(async (apiUrl, requests) => {
    const ctx = makeCtx(apiUrl);
    const list = await adapter.catalogList(ctx, null, { page: 2, pageSize: 20 });
    assert.equal(list.items.length, 1);
    assert.equal(list.nextCursor, 3);
    const search = await adapter.search(ctx, null, { query: 'bench' });
    assert.equal(search.count, 2000);
    await assert.rejects(
      () => adapter.search(ctx, null, {}),
      (error) => error.code === 'CONFIGURATION_ERROR',
    );
    assert.ok(requests.some((entry) => entry.url.startsWith('/api/v1/store/products/?search=bench')));
  });
});

/* ------------------------------------------------------------------------- */
/* Sessions / auth                                                           */
/* ------------------------------------------------------------------------- */

test('sessions are per dispatch, not module singletons', async () => {
  await withServer(async (apiUrl) => {
    const first = makeCtx(apiUrl);
    const second = makeCtx(apiUrl);
    await adapter.catalogList(first, null, {});
    await adapter.catalogList(second, null, {});
    assert.ok(first.state.sessions.guest);
    assert.ok(second.state.sessions.guest);
    assert.notEqual(first.state.sessions.guest, second.state.sessions.guest);
    assert.notEqual(first.state.sessions.guest.id, second.state.sessions.guest.id);
  });
});

test('customer login uses the storefront route, keeps the refresh cookie and accepts pre-minted tokens', async () => {
  await withServer(async (apiUrl, requests) => {
    const ctx = makeCtx(apiUrl);
    const session = await adapter.login(ctx, { user: { username: 'bench-customer-00001', password: 'pw' } });
    assert.equal(session.kind, 'customer');
    assert.equal(session.access, 'customer-token');
    assert.equal(session.refresh, 'refresh-test');
    assert.equal(session.email, 'bench-customer-00001@example.invalid');
    const loginReq = findRequest(requests, 'POST', '/api/v1/account/storefront/login/');
    assert.deepEqual(JSON.parse(loginReq.body), { username: 'bench-customer-00001', password: 'pw' });

    const pre = await adapter.login(ctx, { user: { username: 'x', access: 'minted-token' } });
    assert.equal(pre.access, 'minted-token');
    assert.equal(pre.authenticated, true);
  });
});

test('explicit refresh rotates the token and is tagged family=auth/operation=refresh', async () => {
  await withServer(async (apiUrl, requests) => {
    const ctx = makeCtx(apiUrl);
    ctx.family = 'auth';
    const session = await adapter.login(ctx, { user: { username: 'bench-customer-00001', password: 'pw' } });
    const before = requests.length;
    const result = await adapter.refresh(ctx, session);
    assert.equal(result.refreshed, true);
    assert.equal(session.access, 'refreshed-access');
    assert.equal(session.refresh, 'rotated-refresh');
    const refreshReq = requests.slice(before).find((entry) => entry.method === 'POST' && entry.url === '/api/v1/account/token/refresh/');
    assert.ok(refreshReq);
    const tag = ctx.requests.find((record) => record.operation === 'refresh');
    assert.equal(tag.family, 'auth');
  });
});

test('no transparent 401 refresh or replay inside arbitrary operations', async () => {
  await withServer(async (apiUrl, requests) => {
    const ctx = makeCtx(apiUrl);
    const session = { kind: 'customer', access: 'expired-token', refresh: 'refresh-test', cookies: { refresh_token: 'refresh-test' } };
    await assert.rejects(() => adapter.catalogList(ctx, session, {}), (error) => error.code === 'CATALOG_LIST_FAILED' && error.details.status === 401);
    assert.equal(count(requests, (entry) => entry.method === 'GET' && entry.url.startsWith('/api/v1/store/products/')), 1);
    assert.equal(count(requests, (entry) => entry.url.includes('/token/refresh/')), 0);
  }, (req, res) => {
    if (req.method === 'GET' && req.url.startsWith('/api/v1/store/products/')) {
      sendJson(res, 401, { error: 'token expired' });
      return;
    }
    defaultHandler(req, res);
  });
});

test('logout blacklists only the presented refresh token (per-session)', async () => {
  await withServer(async (apiUrl, requests) => {
    const ctx = makeCtx(apiUrl);
    const session = await adapter.login(ctx, { user: { username: 'bench-customer-00001', password: 'pw' } });
    const result = await adapter.logout(ctx, session);
    assert.equal(result.loggedOut, true);
    assert.equal(session.access, '');
    assert.equal(session.refresh, '');
    assert.ok(findRequest(requests, 'POST', '/api/v1/account/logout/'));
    assert.equal(count(requests, (entry) => entry.url.includes('/account/logout/')), 1);
  });
});

test('register and forgotPassword use real routes; forgotPassword requires an explicit email', async () => {
  await withServer(async (apiUrl, requests) => {
    const ctx = makeCtx(apiUrl);
    const reg = await adapter.register(ctx, { user: { username: 'bench-reg-1', email: 'bench-reg-1@example.invalid', password: 'Pw-test-9A!' } });
    assert.equal(reg.registered, true);
    const reset = await adapter.forgotPassword(ctx, { email: 'bench-customer-00001@example.invalid' });
    assert.equal(reset.accepted, true);
    assert.equal(reset.delivered, false);
    await assert.rejects(() => adapter.forgotPassword(ctx, {}), (error) => error.code === 'CONFIGURATION_ERROR');
    const resetReq = findRequest(requests, 'POST', '/api/v1/account/password-reset/');
    assert.deepEqual(JSON.parse(resetReq.body), { email: 'bench-customer-00001@example.invalid' });
  });
});

/* ------------------------------------------------------------------------- */
/* Cart                                                                      */
/* ------------------------------------------------------------------------- */

test('cartAdd resolves product + first active variant over HTTP on every dispatch', async () => {
  await withServer(async (apiUrl, requests) => {
    for (let index = 0; index < 2; index += 1) {
      const cart = await adapter.cartAdd(makeCtx(apiUrl), null, { productId: '1', qty: 1 });
      assert.equal(cart.items[0].lineId, 99);
    }
    assert.equal(count(requests, (entry) => entry.method === 'GET' && entry.url === PRODUCT_PATH), 2);
    const posts = requests.filter((entry) => entry.method === 'POST' && entry.url === '/api/v1/store/cart/');
    assert.equal(posts.length, 2);
    for (const post of posts) {
      assert.deepEqual(JSON.parse(post.body), { product_id: 7, quantity: 1, variant_id: 70 });
    }
  });
});

test('cartAdd rejects unknown product and a product with no active variant', async () => {
  await withServer(async (apiUrl) => {
    await assert.rejects(
      () => adapter.cartAdd(makeCtx(apiUrl), null, { productId: '999999', qty: 1 }),
      (error) => error.code === 'PRODUCT_NOT_FOUND' && error.expected === true,
    );
  }, (req, res) => {
    if (req.method === 'GET' && req.url === '/api/v1/store/cart/') { sendJson(res, 200, { id: 10, items: [] }); return; }
    defaultHandler(req, res);
  });
  await withServer(async (apiUrl) => {
    await assert.rejects(
      () => adapter.cartAdd(makeCtx(apiUrl), null, { productId: '1', qty: 1 }),
      (error) => error.code === 'VARIANT_UNAVAILABLE' && error.expected === true,
    );
  }, (req, res) => {
    if (req.method === 'GET' && req.url === '/api/v1/store/cart/') { sendJson(res, 200, { id: 10, items: [] }); return; }
    if (req.method === 'GET' && req.url === PRODUCT_PATH) { sendJson(res, 200, { ...PRODUCT, variants: [] }); return; }
    defaultHandler(req, res);
  });
});

test('cartUpdate/cartRemove require an explicit lineId and reject unknown lines', async () => {
  await withServer(async (apiUrl, requests) => {
    const ctx = makeCtx(apiUrl);
    await assert.rejects(
      () => adapter.cartUpdate(ctx, null, { qty: 2 }),
      (error) => error.code === 'CONFIGURATION_ERROR' && /explicit lineId/.test(error.message),
    );
    await assert.rejects(
      () => adapter.cartRemove(ctx, null, {}),
      (error) => error.code === 'CONFIGURATION_ERROR' && /explicit lineId/.test(error.message),
    );
    const updated = await adapter.cartUpdate(ctx, null, { lineId: 99, qty: 2 });
    assert.equal(updated.items[0].quantity, 2);
    assert.deepEqual(JSON.parse(findRequest(requests, 'PATCH', '/api/v1/store/cart/99/').body), { quantity: 2 });
    const removed = await adapter.cartRemove(ctx, null, { lineId: 99 });
    assert.equal(removed.items.length, 0);
    await assert.rejects(
      () => adapter.cartUpdate(ctx, null, { lineId: 123456, qty: 2 }),
      (error) => error.code === 'HTTP_404' && error.expected === true && error.details.lineId === 123456,
    );
    await assert.rejects(
      () => adapter.cartRemove(ctx, null, { lineId: 123456 }),
      (error) => error.code === 'HTTP_404' && error.expected === true,
    );
  });
});

test('couponApply requires a code and maps an unknown coupon to a typed negative', async () => {
  await withServer(async (apiUrl, requests) => {
    const ctx = makeCtx(apiUrl);
    await assert.rejects(
      () => adapter.couponApply(ctx, null, {}),
      (error) => error.code === 'COUPON_CODE_REQUIRED' && error.expected === true,
    );
    const cart = await adapter.couponApply(ctx, null, { code: 'BENCH-PCT10' });
    assert.equal(cart.couponCode, 'BENCH-PCT10');
    const req = findRequest(requests, 'POST', '/api/v1/store/cart/coupon/');
    assert.deepEqual(JSON.parse(req.body), { code: 'BENCH-PCT10' });
  });
  await withServer(async (apiUrl) => {
    const ctx = makeCtx(apiUrl);
    await assert.rejects(
      () => adapter.couponApply(ctx, null, { code: 'BENCH-NOPE' }),
      (error) => error.code === 'HTTP_400' && error.expected === true,
    );
  }, (req, res) => {
    if (req.method === 'GET' && req.url === '/api/v1/store/cart/') { sendJson(res, 200, { id: 10, items: [] }); return; }
    if (req.method === 'POST' && req.url === '/api/v1/store/cart/coupon/') { sendJson(res, 400, { error: 'Invalid coupon code' }); return; }
    defaultHandler(req, res);
  });
});

/* ------------------------------------------------------------------------- */
/* Checkout                                                                  */
/* ------------------------------------------------------------------------- */

function checkoutSession(overrides = {}) {
  return {
    id: 'a1b2c3d4e5f6',
    checkoutSeq: 0,
    kind: 'customer',
    username: 'bench-customer-00001',
    access: 'customer-token',
    cookies: { sessionid: 'session-test' },
    ...overrides,
  };
}

test('checkout resolves the account address over HTTP and reports pending payment honestly', async () => {
  await withServer(async (apiUrl, requests) => {
    const ctx = makeCtx(apiUrl);
    const result = await adapter.checkout(ctx, checkoutSession(), { addressId: 40001, shippingMethod: 'bench-standard' });
    assert.equal(result.orderId, 42);
    assert.equal(result.orderNumber, 'ORD-42');
    assert.equal(result.paymentStatus, 'pending');
    assert.equal(result.paymentMethod, 'prepaid');
    assert.equal(result.captured, false);
    assert.equal(result.paymentPending, true);
    assert.equal(result.cod, false);
    const checkoutReq = findRequest(requests, 'POST', '/api/v1/store/orders/checkout/');
    const body = JSON.parse(checkoutReq.body);
    assert.equal(body.full_name, 'bench-customer-00001');
    assert.equal(body.phone, '9876543210');
    assert.equal(body.address, '1 Bench Street');
    assert.equal(body.city, 'Mumbai');
    assert.equal(body.state, 'Maharashtra');
    assert.equal(body.pincode, '400001');
    assert.equal(body.payment_method, 'prepaid');
    assert.equal(body.guest_email, undefined);
    assert.match(checkoutReq.headers['idempotency-key'], /^bench-[a-f0-9]+-\d+$/);
    assert.ok(findRequest(requests, 'GET', '/api/v1/account/addresses/'));
  });
});

test('checkout does not invent an address for an unknown or missing addressId', async () => {
  await withServer(async (apiUrl, requests) => {
    const session = checkoutSession();
    await assert.rejects(
      () => adapter.checkout(makeCtx(apiUrl), session, { addressId: 999999 }),
      (error) => error.code === 'ADDRESS_NOT_FOUND' && error.expected === true && error.details.addressId === 999999,
    );
    await assert.rejects(
      () => adapter.checkout(makeCtx(apiUrl), session, {}),
      (error) => error.code === 'ADDRESS_ID_REQUIRED' && error.expected === true,
    );
    assert.equal(count(requests, (entry) => entry.method === 'POST' && entry.url === '/api/v1/store/orders/checkout/'), 0);
    assert.equal(count(requests, (entry) => entry.method === 'POST'), 0);
  });
});

test('checkout accepts the manifest/ctx address fixture for the canonical handle, still rejecting unknown ids', async () => {
  await withServer(async (apiUrl, requests) => {
    const fixture = { ...ADDRESS };
    delete fixture.id;
    const ctx = makeCtx(apiUrl, { state: { addresses: { 40001: { ...fixture, full_name: 'Bench Customer 00001' } } } });
    const result = await adapter.checkout(ctx, checkoutSession(), { addressId: 40001 });
    assert.equal(result.orderId, 42);
    const body = JSON.parse(findRequest(requests, 'POST', '/api/v1/store/orders/checkout/').body);
    assert.equal(body.address, '1 Bench Street');
    assert.equal(body.full_name, 'Bench Customer 00001');
  }, (req, res) => {
    if (req.method === 'GET' && req.url === '/api/v1/account/addresses/') { sendJson(res, 200, []); return; }
    if (req.method === 'GET' && req.url === '/api/v1/store/cart/') { sendJson(res, 200, { id: 10, items: [] }); return; }
    if (req.method === 'POST' && req.url === '/api/v1/store/orders/checkout/') {
      sendJson(res, 201, orderBody());
      return;
    }
    defaultHandler(req, res);
  });
});

test('checkout rejects an incomplete resolved address instead of filling defaults', async () => {
  await withServer(async (apiUrl) => {
    const ctx = makeCtx(apiUrl, {
      state: { addresses: { 40001: { line1: '1 Bench Street', city: 'Mumbai' } } },
    });
    await assert.rejects(
      () => adapter.checkout(ctx, checkoutSession(), { addressId: 40001 }),
      (error) => error.code === 'ADDRESS_INCOMPLETE' && error.expected === true
        && error.details.missing.includes('phone') && error.details.missing.includes('pincode'),
    );
  }, (req, res) => {
    if (req.method === 'GET' && req.url === '/api/v1/store/cart/') { sendJson(res, 200, { id: 10, items: [] }); return; }
    if (req.method === 'GET' && req.url === '/api/v1/account/addresses/') { sendJson(res, 200, []); return; }
    defaultHandler(req, res);
  });
});

test('guest checkout requires an explicit guest email and address fixture', async () => {
  await withServer(async (apiUrl, requests) => {
    const ctx = makeCtx(apiUrl);
    const guestAddress = { ...ADDRESS };
    delete guestAddress.id;
    await assert.rejects(
      () => adapter.checkout(ctx, null, { addressId: 999999 }),
      (error) => error.code === 'ADDRESS_NOT_FOUND' && error.expected === true,
    );
    await assert.rejects(
      () => adapter.checkout(ctx, null, {}),
      (error) => error.code === 'ADDRESS_REQUIRED' && error.expected === true,
    );

    const withAddress = makeCtx(apiUrl, {
      config: { guestEmail: '' },
      extra: { address: { ...guestAddress, full_name: 'Bench Guest' } },
    });
    await assert.rejects(
      () => adapter.checkout(withAddress, null, {}),
      (error) => error.code === 'CONFIGURATION_ERROR' && /guest email/.test(error.message),
    );
    assert.equal(count(requests, (entry) => entry.method === 'POST'), 0);

    const withEmail = makeCtx(apiUrl, {
      extra: {
        address: { ...guestAddress, full_name: 'Bench Guest' },
        guestEmail: 'bench-guest@example.invalid',
      },
    });
    const result = await adapter.checkout(withEmail, null, {});
    assert.equal(result.orderId, 42);
    const body = JSON.parse(findRequest(requests, 'POST', '/api/v1/store/orders/checkout/').body);
    assert.equal(body.guest_email, 'bench-guest@example.invalid');
    assert.equal(body.full_name, 'Bench Guest');
  }, (req, res) => {
    if (req.method === 'GET' && req.url === '/api/v1/store/cart/') {
      sendJson(res, 200, { id: 10, items: [] }, { 'set-cookie': ['csrftoken=csrf-test; Path=/'] });
      return;
    }
    if (req.method === 'POST' && req.url === '/api/v1/store/orders/checkout/') {
      const parsed = JSON.parse(req.body);
      sendJson(res, 201, orderBody({
        guest_email: parsed.guest_email,
        payment_status: 'pending',
        payment_method: parsed.payment_method,
      }));
      return;
    }
    sendJson(res, 404, { error: 'not found' });
  });
});

test('checkout COD places a cod order with captured:false and rejects unsupported methods', async () => {
  await withServer(async (apiUrl, requests) => {
    const result = await adapter.checkout(makeCtx(apiUrl), checkoutSession(), { addressId: 40001, payment_method: 'cod' });
    assert.equal(result.paymentMethod, 'cod');
    assert.equal(result.paymentStatus, 'cod_pending');
    assert.equal(result.captured, false);
    assert.equal(result.cod, true);
    assert.equal(result.naReason, 'offline_cash_on_delivery');
    const body = JSON.parse(findRequest(requests, 'POST', '/api/v1/store/orders/checkout/').body);
    assert.equal(body.payment_method, 'cod');

    await assert.rejects(
      () => adapter.checkout(makeCtx(apiUrl), checkoutSession(), { addressId: 40001, payment_method: 'bitcoin' }),
      (error) => error.code === 'CAPABILITY_GAP' && error.expected === true,
    );
    assert.equal(count(requests, (entry) => entry.method === 'POST' && entry.url === '/api/v1/store/orders/checkout/'), 1);
  });
});

/* ------------------------------------------------------------------------- */
/* Pay / orderRead                                                           */
/* ------------------------------------------------------------------------- */

const BENCH_GATEWAY_ID = 'order_bench_abcdef123456';

function paymentHandler(state) {
  return (req, res) => {
    const url = new URL(req.url, 'http://cartwright.test');
    if (req.method === 'GET' && url.pathname === '/api/v1/store/cart/') {
      sendJson(res, 200, { id: 10, items: [] });
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/v1/store/orders/42/') {
      sendJson(res, 200, orderBody({
        payment_status: state.paymentStatus,
        payment_method: state.paymentMethod || 'prepaid',
        status: state.orderStatus || 'pending',
        paid_at: state.paidAt || null,
      }));
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/v1/store/orders/payment/') {
      state.intents += 1;
      sendJson(res, 200, {
        razorpay_order_id: state.gatewayOrderId || BENCH_GATEWAY_ID,
        amount: state.amount || 6899,
        currency: 'INR',
      });
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/v1/store/orders/payment/verify/') {
      state.verifies += 1;
      const parsed = JSON.parse(req.body);
      state.lastVerify = parsed;
      const status = state.verifyStatus || 200;
      if (status === 200) {
        state.paymentStatus = 'captured';
        state.orderStatus = 'confirmed';
        state.paidAt = '2026-12-20T00:00:01Z';
      }
      sendJson(res, status, state.verifyBody || { message: 'Payment verified successfully', order_id: 42, status: 'confirmed' });
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/v1/store/orders/payment/verify/' && state.verifyStatus) {
      state.verifies += 1;
      sendJson(res, state.verifyStatus, state.verifyBody || {});
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/v1/account/login/') {
      state.staffLogins = (state.staffLogins || 0) + 1;
      sendJson(res, 200, { access: 'staff-token' });
      return;
    }
    defaultHandler(req, res);
  };
}

function paymentSession() {
  return { kind: 'customer', access: 'customer-token', orderId: 42, cookies: { sessionid: 'session-test' } };
}

function paymentCtx(apiUrl, rate, seed = '7') {
  const ctx = makeCtx(apiUrl);
  ctx.env = {};
  if (rate !== undefined) ctx.env.BENCH_PAYMENT_FAULT_RATE = String(rate);
  if (seed !== undefined) ctx.env.BENCH_PAYMENT_FAULT_SEED = String(seed);
  return ctx;
}

test('prepaid checkout->pay->orderRead flow: pay calls only customer/provider endpoints', async () => {
  const state = { paymentStatus: 'pending', intents: 0, verifies: 0 };
  await withServer(async (apiUrl, requests) => {
    const ctx = makeCtx(apiUrl);
    const session = await adapter.login(ctx, { user: { username: 'bench-customer-00001', password: 'pw' } });
    const paid = await adapter.pay(ctx, session, { orderId: 42 });
    assert.equal(paid.captured, true);
    assert.equal(paid.verified, true);
    assert.equal(paid.paymentId, fakePaymentId(BENCH_GATEWAY_ID, 6899, 'INR'));
    assert.equal(state.intents, 1);
    assert.equal(state.verifies, 1);
    const verifyReq = requests.find((entry) => entry.method === 'POST' && entry.url === '/api/v1/store/orders/payment/verify/');
    const body = JSON.parse(verifyReq.body);
    assert.equal(body.order_id, 42);
    assert.equal(body.razorpay_order_id, BENCH_GATEWAY_ID);
    assert.equal(body.razorpay_payment_id, fakePaymentId(BENCH_GATEWAY_ID, 6899, 'INR'));
    assert.equal(body.razorpay_signature, fakePaymentSignature(BENCH_GATEWAY_ID, body.razorpay_payment_id));
    assert.equal(verifyReq.headers.authorization, 'Bearer customer-token');
    assert.equal(count(requests, (entry) => entry.url.includes('/account/login/')), 0);
    assert.equal(state.staffLogins || 0, 0);

    const read = await adapter.orderRead(ctx, session, { orderId: 42 });
    assert.equal(read.orderId, 42);
    assert.equal(read.paymentStatus, 'captured');
    assert.equal(read.paidAt, '2026-12-20T00:00:01Z');
  }, paymentHandler(state));
});

test('pay calls the shared mock gateway before Cartwright verify and forwards references', async () => {
  const state = { paymentStatus: 'pending', intents: 0, verifies: 0 };
  await withServer(async (apiUrl, requests) => {
    const ctx = paymentCtx(apiUrl, 0);
    ctx.env.MOCK_GATEWAY_URL = apiUrl;
    const paid = await adapter.pay(ctx, paymentSession(), { orderId: 42 });
    assert.equal(paid.captured, true);
    assert.equal(paid.gateway.intentId, 'pi_test_1');
    assert.equal(paid.gateway.paymentId, 'pay_gw_1');
    assert.equal(paid.gateway.orderRef, BENCH_GATEWAY_ID);
    const intentReq = requests.find((entry) => entry.method === 'POST' && entry.url === '/v1/intents');
    assert.ok(intentReq);
    const intentBody = JSON.parse(intentReq.body);
    assert.equal(intentBody.order_ref, BENCH_GATEWAY_ID);
    assert.equal(intentBody.amount_minor, 6899);
    assert.equal(intentBody.currency, 'INR');
    const confirmReq = requests.find((entry) => entry.method === 'POST' && entry.url === '/v1/intents/pi_test_1/confirm');
    assert.ok(confirmReq);
    const verifyReq = requests.find((entry) => entry.method === 'POST' && entry.url === '/api/v1/store/orders/payment/verify/');
    assert.equal(verifyReq.headers['x-bench-gateway-intent-id'], 'pi_test_1');
    assert.equal(verifyReq.headers['x-bench-gateway-payment-id'], 'pay_gw_1');
    const confirmIndex = requests.indexOf(confirmReq);
    const verifyIndex = requests.indexOf(verifyReq);
    assert.ok(confirmIndex < verifyIndex, 'gateway confirm happens before Cartwright verify');
  }, paymentHandler(state));
});

test('pay keeps the fake-provider-only path when MOCK_GATEWAY_URL is unset', async () => {
  const state = { paymentStatus: 'pending', intents: 0, verifies: 0 };
  await withServer(async (apiUrl, requests) => {
    const paid = await adapter.pay(paymentCtx(apiUrl, 0), paymentSession(), { orderId: 42 });
    assert.equal(paid.captured, true);
    assert.equal(paid.gateway, undefined);
    assert.equal(count(requests, (entry) => entry.url.startsWith('/v1/intents')), 0);
    assert.equal(state.verifies, 1);
  }, paymentHandler(state));
});

test('pay unknown orderId is a typed ORDER_NOT_FOUND before any provider call', async () => {
  const state = { paymentStatus: 'pending', intents: 0, verifies: 0 };
  await withServer(async (apiUrl, requests) => {
    await assert.rejects(
      () => adapter.pay(paymentCtx(apiUrl, 0), paymentSession(), { orderId: 999 }),
      (error) => error.code === 'ORDER_NOT_FOUND' && error.expected === true && error.details.orderId === 999,
    );
    assert.equal(count(requests, (entry) => entry.url === '/api/v1/store/orders/payment/'), 0);
    assert.equal(count(requests, (entry) => entry.url === '/api/v1/store/orders/payment/verify/'), 0);
  }, (req, res) => {
    if (req.method === 'GET' && req.url === '/api/v1/store/orders/999/') { sendJson(res, 404, { error: 'Order not found' }); return; }
    paymentHandler(state)(req, res);
  });
});

test('COD pay returns captured:false without a provider call and orderRead shows cod_pending', async () => {
  const state = { paymentStatus: 'cod_pending', paymentMethod: 'cod', intents: 0, verifies: 0 };
  await withServer(async (apiUrl, requests) => {
    const ctx = paymentCtx(apiUrl, 0);
    const paid = await adapter.pay(ctx, paymentSession(), { orderId: 42 });
    assert.equal(paid.captured, false);
    assert.equal(paid.verified, true);
    assert.equal(paid.naReason, 'offline_cash_on_delivery');
    assert.equal(paid.paymentMethod, 'cod');
    assert.equal(state.intents, 0);
    assert.equal(state.verifies, 0);
    assert.equal(count(requests, (entry) => entry.url.includes('/orders/payment/')), 0);
    const read = await adapter.orderRead(ctx, paymentSession(), { orderId: 42 });
    assert.equal(read.paymentStatus, 'cod_pending');
  }, paymentHandler(state));
});

test('pay on an already captured order returns alreadyPaid without a second intent/capture', async () => {
  const state = { paymentStatus: 'captured', orderStatus: 'confirmed', paidAt: '2026-12-20T00:00:01Z', intents: 0, verifies: 0 };
  await withServer(async (apiUrl) => {
    const paid = await adapter.pay(paymentCtx(apiUrl, 0), paymentSession(), { orderId: 42 });
    assert.equal(paid.captured, true);
    assert.equal(paid.alreadyPaid, true);
    assert.equal(paid.intentCreated, false);
    assert.equal(state.intents, 0);
    assert.equal(state.verifies, 0);
  }, paymentHandler(state));
});

test('pay emits a parseable fault token on the gateway payment id, keeps the order id clean and replays the plan', async () => {
  const state = { paymentStatus: 'pending', intents: 0, verifies: 0 };
  await withServer(async (apiUrl) => {
    const ctx = paymentCtx(apiUrl, 1);
    const session = paymentSession();
    const first = await adapter.pay(ctx, session, { orderId: 42 });
    const firstBody = state.lastVerify;
    const { parseFaultToken } = await import('../../harness/src/payment-states.js');
    const parsed = parseFaultToken(firstBody.razorpay_payment_id);
    assert.equal(parsed.valid, true);
    assert.equal(parsed.scenario, first.paymentFaultPlan.scenario);
    assert.equal(parsed.token, first.paymentFaultPlan.token);
    assert.ok(firstBody.razorpay_payment_id.endsWith(`_${first.paymentFaultPlan.token}`));
    assert.equal(firstBody.razorpay_order_id, BENCH_GATEWAY_ID);
    assert.equal(firstBody.razorpay_order_id.includes('_bf1_'), false);
    assert.match(firstBody.razorpay_payment_id, new RegExp(`^pay_bench_${BENCH_GATEWAY_ID}_`));
    assert.equal(first.paymentFaultPlan.tokenLocation, 'gateway_payment_id');
    assert.equal(first.paymentFaultPlan.gatewayOrderId, BENCH_GATEWAY_ID);
    assert.equal(first.paymentFaultPlan.gatewayPaymentId, firstBody.razorpay_payment_id);
    assert.equal(first.paymentFaultPlan.webhookDelivery.status, 'n/a');

    state.paymentStatus = 'pending';
    const second = await adapter.pay(ctx, session, { orderId: 42 });
    assert.equal(second.paymentFaultPlan.scenario, first.paymentFaultPlan.scenario);
    assert.equal(second.paymentFaultPlan.planHash, first.paymentFaultPlan.planHash);
    assert.equal(second.paymentFaultPlan.gatewayPaymentId, first.paymentFaultPlan.gatewayPaymentId);
  }, paymentHandler(state));
});

test('legacy fault token already on the gateway order id is preserved, not doubled', async () => {
  const state = { paymentStatus: 'pending', intents: 0, verifies: 0 };
  await withServer(async (apiUrl) => {
    const { withFaultToken } = await import('../../harness/src/payment-states.js');
    state.gatewayOrderId = withFaultToken(BENCH_GATEWAY_ID, 'webhook_lost');
    const result = await adapter.pay(paymentCtx(apiUrl, 1), paymentSession(), { orderId: 42 });
    const body = state.lastVerify;
    assert.equal(result.paymentFaultPlan.scenario, 'webhook_lost');
    assert.equal(body.razorpay_order_id, state.gatewayOrderId);
    assert.equal(body.razorpay_order_id.split('_bf1_').length, 2);
    assert.equal(body.razorpay_payment_id.split('_bf1_').length, 2);
  }, paymentHandler(state));
});

test('pay does not issue a second intent/capture after a successful capture', async () => {
  const state = { paymentStatus: 'pending', intents: 0, verifies: 0 };
  await withServer(async (apiUrl) => {
    const ctx = paymentCtx(apiUrl, 1);
    const session = paymentSession();
    const first = await adapter.pay(ctx, session, { orderId: 42 });
    const second = await adapter.pay(ctx, session, { orderId: 42 });
    assert.equal(first.captured, true);
    assert.equal(second.alreadyPaid, true);
    assert.equal(state.intents, 1);
    assert.equal(state.verifies, 1);
  }, paymentHandler(state));
});

function readFaultEvidence(runDir) {
  const file = path.join(runDir, 'faults.jsonl');
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

async function seedForScenario(scenario) {
  const { buildPaymentFaultPlan } = await import('../../harness/src/payment-states.js');
  for (let seed = 0; seed < 1000; seed += 1) {
    const plan = buildPaymentFaultPlan({ seed, orderId: BENCH_GATEWAY_ID, rate: 1 });
    if (plan.scenario === scenario) return String(seed);
  }
  throw new Error(`no seed found for scenario ${scenario}`);
}

test('a matching injected fault is recorded as expected_fault with stack and clean gateway order id', async () => {
  const runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cartwright-fault-'));
  const state = {
    paymentStatus: 'pending',
    intents: 0,
    verifies: 0,
    verifyStatus: 503,
    verifyBody: { error: 'Payment confirmation is unavailable; please retry', provider_status: 'captured' },
  };
  const seed = await seedForScenario('captured_not_received');
  try {
    await withServer(async (apiUrl) => {
      const ctx = paymentCtx(apiUrl, 1, seed);
      ctx.env.BENCH_RUN_DIR = runDir;
      await assert.rejects(
        () => adapter.pay(ctx, paymentSession(), { orderId: 42 }),
        (error) => error.name === 'PlatformError' && error.code === 'PAYMENT_VERIFY_UNAVAILABLE'
          && Boolean(error.stack) && Boolean(error.details.paymentFaultPlan),
      );
    }, paymentHandler(state));

    const records = readFaultEvidence(runDir);
    assert.equal(records.length, 1);
    const [record] = records;
    assert.equal(record.scenario, 'captured_not_received');
    assert.equal(record.match, true);
    assert.equal(record.classification, 'expected_fault');
    assert.equal(record.expected.providerState, 'captured');
    assert.equal(record.observed.providerState, 'captured');
    assert.equal(record.observed.status, 503);
    assert.ok(record.observed.stack);
    assert.ok(record.planHash);
    assert.equal(record.gatewayPaymentId, state.lastVerify.razorpay_payment_id);
    assert.equal(record.gatewayOrderId, state.lastVerify.razorpay_order_id);
    assert.equal(state.lastVerify.razorpay_order_id.includes('_bf1_'), false);
    assert.equal(state.lastVerify.razorpay_payment_id.includes('_bf1_'), true);
    assert.ok(fs.readFileSync(path.join(runDir, 'faults.jsonl'), 'utf8').length <= 8192);
  } finally {
    fs.rmSync(runDir, { recursive: true, force: true });
  }
});

test('a webhook_lost token whose verify raises a server error is a product-bug mismatch', async () => {
  const runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cartwright-fault-'));
  const state = {
    paymentStatus: 'pending',
    intents: 0,
    verifies: 0,
    verifyStatus: 500,
    verifyBody: { error: 'capture failed' },
  };
  const seed = await seedForScenario('webhook_lost');
  try {
    await withServer(async (apiUrl) => {
      const ctx = paymentCtx(apiUrl, 1, seed);
      ctx.env.BENCH_RUN_DIR = runDir;
      await assert.rejects(
        () => adapter.pay(ctx, paymentSession(), { orderId: 42 }),
        (error) => error.name === 'PlatformError' && error.code === 'PAYMENT_VERIFY_FAILED' && Boolean(error.stack),
      );
    }, paymentHandler(state));

    const [record] = readFaultEvidence(runDir);
    assert.equal(record.scenario, 'webhook_lost');
    assert.equal(record.match, false);
    assert.equal(record.classification, 'mismatch_product_bug');
    assert.equal(record.observed.outcome, 'error');
    assert.equal(record.observed.errorName, 'PlatformError');
    assert.ok(record.observed.stack);
    assert.equal(record.gatewayOrderId.includes('_bf1_'), false);
    assert.equal(record.gatewayPaymentId.includes('_bf1_'), true);
  } finally {
    fs.rmSync(runDir, { recursive: true, force: true });
  }
});

test('errors preserve stack traces and wraps/transport causes', async () => {
  const ctx = makeCtx('http://127.0.0.1:1');
  await assert.rejects(
    () => adapter.catalogList(ctx, null, {}),
    (error) => {
      assert.equal(error.name, 'TransportError');
      assert.ok(error.stack);
      assert.ok(error.cause, 'transport cause is preserved');
      const json = error.toJSON();
      assert.ok(json.stack);
      assert.ok(json.cause);
      return true;
    },
  );
});

test('orderRead supports account and guest routes and rejects unknown/missing ids', async () => {
  await withServer(async (apiUrl, requests) => {
    const ctx = makeCtx(apiUrl);
    const account = await adapter.orderRead(ctx, checkoutSession(), { orderId: 42 });
    assert.equal(account.orderId, 42);
    assert.ok(findRequest(requests, 'GET', '/api/v1/store/orders/42/'));

    const guest = await adapter.orderRead(ctx, { guestToken: 'guest-token', orderNumber: 'ORD-G-1', orderId: 43 }, { orderId: 43 });
    assert.equal(guest.orderNumber, 'ORD-G-1');
    const guestReq = findRequest(requests, 'GET', '/api/v1/store/orders/guest/ORD-G-1/');
    assert.equal(guestReq.headers['x-guest-order-token'], 'guest-token');

    await assert.rejects(
      () => adapter.orderRead(ctx, checkoutSession(), { orderId: 999 }),
      (error) => error.code === 'ORDER_NOT_FOUND' && error.expected === true,
    );
    await assert.rejects(
      () => adapter.orderRead(ctx, null, {}),
      (error) => error.code === 'CONFIGURATION_ERROR',
    );
    await assert.rejects(
      () => adapter.orderRead(ctx, { kind: 'guest' }, { orderId: 1 }),
      (error) => error.code === 'CAPABILITY_GAP',
    );
  });
});

test('webhook delivers a caller-signed event to the real endpoint and types rejection', async () => {
  await withServer(async (apiUrl, requests) => {
    const ctx = makeCtx(apiUrl);
    const ok = await adapter.webhook(ctx, null, {
      body: { event: 'payment.captured' }, signature: 'sig-good', eventId: 'evt_1',
    });
    assert.equal(ok.delivered, true);
    const delivered = findRequest(requests, 'POST', '/api/v1/webhooks/razorpay/');
    assert.equal(delivered.headers['x-razorpay-signature'], 'sig-good');
    assert.equal(delivered.headers['x-razorpay-event-id'], 'evt_1');
    assert.deepEqual(JSON.parse(delivered.body), { event: 'payment.captured' });

    await assert.rejects(
      () => adapter.webhook(ctx, null, { body: '{}', signature: 'sig-bad' }),
      (error) => error.code === 'WEBHOOK_REJECTED' && error.expected === true,
    );
    await assert.rejects(
      () => adapter.webhook(ctx, null, { body: '{}' }),
      (error) => error.code === 'CONFIGURATION_ERROR',
    );
  }, (req, res) => {
    if (req.method === 'POST' && req.url === '/api/v1/webhooks/razorpay/') {
      if (req.headers['x-razorpay-signature'] === 'sig-good') sendJson(res, 200, { status: 'ok' });
      else sendJson(res, 400, { error: 'invalid signature' });
      return;
    }
    defaultHandler(req, res);
  });
});

/* ------------------------------------------------------------------------- */
/* Admin                                                                     */
/* ------------------------------------------------------------------------- */

test('admin uses a separate per-VU staff session and leaves the customer session intact', async () => {
  await withServer(async (apiUrl, requests) => {
    const ctx = makeCtx(apiUrl);
    const customer = {
      kind: 'customer',
      access: 'customer-token',
      cartId: 42,
      cartItemId: 43,
      cookies: { sessionid: 'customer-session' },
    };
    const result = await adapter.adminRead(ctx, customer, {
      resource: 'dashboard',
      staff: { username: 'bench-staff-0007', totpSecret: 'JBSWY3DPEHPK3PXP' },
    });
    assert.equal(result.status, 200);
    assert.equal(customer.kind, 'customer');
    assert.equal(customer.access, 'customer-token');
    assert.equal(customer.cartId, 42);
    assert.equal(customer.cartItemId, 43);
    assert.deepEqual(customer.cookies, { sessionid: 'customer-session' });
    const staff = ctx.state.sessions.staff;
    assert.ok(staff);
    assert.notEqual(staff, customer);
    assert.equal(staff.kind, 'staff');
    assert.equal(staff.access, 'staff-token');
    const login = findRequest(requests, 'POST', '/api/v1/account/login/');
    const body = JSON.parse(login.body);
    assert.equal(body.username, 'bench-staff-0007');
    assert.match(body.totp, /^\d{6}$/);
    const adminGet = requests.find((entry) => entry.method === 'GET' && entry.url === '/api/v1/admin/dashboard/');
    assert.equal(adminGet.headers.authorization, 'Bearer staff-token');
  });
});

test('staff login is reused within a dispatch but not across dispatches, and requires TOTP', async () => {
  await withServer(async (apiUrl, requests) => {
    const ctx = makeCtx(apiUrl);
    await adapter.adminRead(ctx, null, { resource: 'dashboard' });
    await adapter.adminRead(ctx, null, { resource: 'dashboard' });
    const logins = (list) => count(list, (entry) => entry.method === 'POST' && entry.url === '/api/v1/account/login/');
    assert.equal(logins(requests), 1);
    await adapter.adminRead(makeCtx(apiUrl), null, { resource: 'dashboard' });
    assert.equal(logins(requests), 2);

    const noTotp = makeCtx(apiUrl, { config: { staffTotpSecret: '' } });
    await assert.rejects(
      () => adapter.adminRead(noTotp, null, { resource: 'dashboard' }),
      (error) => error.code === 'CONFIGURATION_ERROR' && /TOTP secret/.test(error.message),
    );
  });
});

test('a configured staffPool with no per-VU identity fails closed instead of sharing one', async () => {
  await withServer(async (apiUrl, requests) => {
    const ctx = makeCtx(apiUrl, {
      state: {
        staffPool: [{ username: 'bench-staff-0001', totpSecret: 'JBSWY3DPEHPK3PXP' }],
        staffIdentity: null,
      },
    });
    await assert.rejects(
      () => adapter.adminRead(ctx, null, { resource: 'orders' }),
      (error) => error.code === 'CAPABILITY_GAP' && /staff identity/.test(error.message),
    );
    assert.equal(requests.length, 0);
  });
});

test('adminRead uses real routes, pagination, JSON and HTML bodies, and types unknown resources', async () => {
  await withServer(async (apiUrl, requests) => {
    const ctx = makeCtx(apiUrl);
    const staff = { username: 'bench-staff-0001', totpSecret: 'JBSWY3DPEHPK3PXP' };
    const orders = await adapter.adminRead(ctx, null, { resource: 'orders', page: 2, pageSize: 20, staff });
    assert.equal(orders.status, 200);
    assert.equal(orders.items.length, 2);
    assert.equal(orders.total, 2);
    assert.equal(orders.hasNextPage, false);
    assert.ok(requests.some((entry) => entry.method === 'GET' && entry.url === '/api/v1/admin/orders/?page=2&page_size=20'));

    const detail = await adapter.adminRead(makeCtx(apiUrl), null, { resource: 'order', targetId: 7, staff });
    assert.equal(detail.items.length, 1);
    assert.equal(detail.items[0].order_number, 'ORD-2024-00000001');
    assert.ok(findRequest(requests, 'GET', '/api/v1/admin/orders/7/'));

    const html = await adapter.adminRead(makeCtx(apiUrl), null, { resource: 'auditLog', staff });
    assert.equal(html.contentType, 'text/html');
    assert.match(html.body, /audit log/);
    assert.equal(html.items.length, 0);

    const health = await adapter.adminRead(makeCtx(apiUrl), null, { resource: 'health', staff });
    assert.equal(health.body.status, 'ok');

    await assert.rejects(
      () => adapter.adminRead(makeCtx(apiUrl), null, { resource: 'unknownResource', staff }),
      (error) => error.code === 'CAPABILITY_GAP',
    );
    await assert.rejects(
      () => adapter.adminRead(makeCtx(apiUrl), null, { resource: 'order', staff }),
      (error) => error.code === 'TARGET_REQUIRED' && error.expected === true,
    );
  });
});

test('adminMutate covers the real action routes, bodies and headers and rejects unknown actions', async () => {
  await withServer(async (apiUrl, requests) => {
    const ctx = makeCtx(apiUrl);
    const staff = { username: 'bench-staff-0001', totpSecret: 'JBSWY3DPEHPK3PXP' };

    const fulfill = await adapter.adminMutate(ctx, null, { action: 'order.fulfill', targetId: 7, staff });
    assert.equal(fulfill.status, 200);
    assert.ok(findRequest(requests, 'POST', '/api/v1/admin/orders/7/fulfill/'));

    const cancel = await adapter.adminMutate(makeCtx(apiUrl), null, { action: 'order.cancel', targetId: 7, staff });
    assert.equal(cancel.status, 200);
    assert.ok(findRequest(requests, 'POST', '/api/v1/admin/orders/7/cancel/'));

    const refund = await adapter.adminMutate(makeCtx(apiUrl), null, { action: 'order.refund', targetId: 7, staff });
    assert.equal(refund.status, 200);
    const refundReq = findRequest(requests, 'POST', '/api/v1/admin/orders/7/refund/');
    assert.match(refundReq.headers['idempotency-key'], /^bench-refund-/);
    assert.match(JSON.parse(refundReq.body).reason, /synthetic refund/);

    const adjust = await adapter.adminMutate(makeCtx(apiUrl), null, { action: 'inventory.adjust', targetId: 'bench-product-00001', input: { delta: 2 }, staff });
    assert.equal(adjust.status, 201);
    const adjustReq = findRequest(requests, 'POST', '/api/v1/admin/inventory/adjustments/');
    assert.equal(JSON.parse(adjustReq.body).product_id, 7);
    assert.equal(JSON.parse(adjustReq.body).delta, 2);
    assert.equal(JSON.parse(adjustReq.body).reason, 'correction');

    const created = await adapter.adminMutate(makeCtx(apiUrl), null, { action: 'product.create', staff });
    assert.equal(created.status, 201);
    const createReq = findRequest(requests, 'POST', '/api/v1/store/products/');
    const createBody = JSON.parse(createReq.body);
    assert.match(createBody.slug, /^bench-synthetic-/);
    assert.equal(createBody.size, 100);

    const updated = await adapter.adminMutate(makeCtx(apiUrl), null, { action: 'product.update', targetId: 'bench-product-00001', staff });
    assert.equal(updated.status, 200);
    assert.ok(findRequest(requests, 'PATCH', '/api/v1/store/products/bench-product-00001/'));

    const deleted = await adapter.adminMutate(makeCtx(apiUrl), null, { action: 'product.delete', targetId: 'bench-product-00002', staff });
    assert.equal(deleted.status, 204);
    assert.ok(findRequest(requests, 'DELETE', '/api/v1/store/products/bench-product-00002/'));

    await assert.rejects(
      () => adapter.adminMutate(makeCtx(apiUrl), null, { action: 'order.explode', targetId: 7, staff }),
      (error) => error.code === 'CAPABILITY_GAP',
    );
    await assert.rejects(
      () => adapter.adminMutate(makeCtx(apiUrl), null, { action: 'order.cancel', staff }),
      (error) => error.code === 'TARGET_REQUIRED' && error.expected === true,
    );
  });
});

test('admin orders pagination, bounded bulk fan-out and CSV gap are explicit', async () => {
  await withServer(async (apiUrl, requests) => {
    const ctx = makeCtx(apiUrl);
    const staff = { username: 'bench-staff-0001', totpSecret: 'JBSWY3DPEHPK3PXP' };

    const page = await adapter.adminOrdersPage(ctx, null, { page: 1, pageSize: 5, staff });
    assert.equal(page.resource, 'orders');
    assert.equal(page.items.length, 2);
    assert.ok(findRequest(requests, 'GET', '/api/v1/admin/orders/'));

    const prices = await adapter.adminBulkPrice(ctx, null, {
      staff,
      items: [
        { productId: 'bench-product-00001', price: '21.00' },
        { productId: 'bench-product-99999', price: '22.00' },
      ],
    });
    assert.equal(prices.atomic, false);
    assert.equal(prices.requested, 2);
    assert.equal(prices.ok, 1);
    assert.equal(prices.results[1].ok, false);
    assert.ok(findRequest(requests, 'PATCH', '/api/v1/store/products/bench-product-00001/'));

    const stock = await adapter.adminBulkStock(ctx, null, {
      staff,
      items: [{ productId: 'bench-product-00001', delta: 2 }],
    });
    assert.equal(stock.ok, 1);
    assert.ok(findRequest(requests, 'POST', '/api/v1/admin/inventory/adjustments/'));

    await assert.rejects(
      () => adapter.adminExportCsv(ctx, null, { staff }),
      (error) => error.code === 'CAPABILITY_GAP' && /CSV/.test(error.message),
    );
  });
});

/* ------------------------------------------------------------------------- */
/* Invariants / lifecycle hooks                                              */
/* ------------------------------------------------------------------------- */

test('invariants parses named counters, keeps -1 for missing metrics and passes the SQL file', async () => {
  let capturedSql = '';
  const ctx = {
    env: {},
    config: { databaseUrl: 'postgres://u:p@127.0.0.1:5432/db' },
    tag(record) { this.tags.push(record); },
    tags: [],
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    async sql(text) {
      capturedSql = text;
      return [
        'negative_stock|0',
        'oversold_orders|3',
        'duplicate_captures|1',
        'coupon_over_burn|2',
        'coupon_reuse|2',
        'deadlocks|14',
        'duplicate_cart_lines|5',
      ];
    },
  };
  const counters = await adapter.invariants(ctx);
  assert.deepEqual(counters, {
    negative_stock: 0,
    oversold_orders: 3,
    duplicate_captures: 1,
    coupon_over_burn: 2,
    orphan_reservations: -1,
    ledger_mismatch: -1,
    webhook_recovery: -1,
    coupon_reuse: 2,
    deadlocks: 14,
    duplicate_cart_lines: 5,
  });
  assert.match(capturedSql, /SELECT 'oversold_orders'/);
  assert.match(capturedSql, /status <> 'cancelled'/);

  const partialCtx = {
    ...ctx,
    async sql() {
      return [{ metric: 'negative_stock', value: 0 }, { metric: 'deadlocks', value: 7 }];
    },
  };
  const partial = await adapter.invariants(partialCtx);
  assert.equal(partial.negative_stock, 0);
  assert.equal(partial.oversold_orders, -1);
  assert.equal(partial.deadlocks, 7);

  await assert.rejects(
    () => adapter.invariants({ env: {}, config: {}, tag() {}, logger: ctx.logger }),
    (error) => error.code === 'CONFIGURATION_ERROR',
  );
});

test('seed, snapshot and reset use the ctx.runFixture hook when supplied', async () => {
  const calls = [];
  const ctx = {
    env: {},
    config: {},
    runFixture: async (name, input) => {
      calls.push({ name, env: input && input.env });
      return { ok: true };
    },
    logger: { debug() {}, info() {}, warn() {}, error() {} },
  };
  await adapter.seed(ctx);
  await adapter.snapshot(ctx);
  await adapter.reset(ctx);
  assert.deepEqual(calls.map((entry) => entry.name), ['seed', 'snapshot', 'reset']);
});
