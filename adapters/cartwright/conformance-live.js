#!/usr/bin/env node
'use strict';

/**
 * Live conformance probe for the Cartwright adapter (orchestrator-only).
 *
 * Requires a stack that is already up and seeded (fixtures/seed.sh) and the
 * fixture credentials in the environment (or in adapters/cartwright/.env,
 * which this script loads into process.env without ever printing values).
 *
 *   cd adapters/cartwright
 *   node conformance-live.js
 *   node conformance-live.js --base-url http://127.0.0.1:8080
 *   node conformance-live.js --with-lifecycle   # also seed/snapshot/reset hooks (destructive)
 *
 * It exercises the shared contract on REAL routes:
 *   - init probes;
 *   - bare-numeric productDetail + unknown productId rejection;
 *   - customer login, catalogue list/search;
 *   - cartAdd -> explicit cartUpdate/cartRemove + unknown lineId rejection;
 *   - coupon unknown rejection;
 *   - checkout unknown/missing addressId rejection + real prepaid checkout;
 *   - orderRead verifies persisted pending state; pay (customer fake provider
 *     intent -> verify) returns captured; orderRead verifies captured state;
 *   - COD checkout -> pay captured:false -> orderRead cod_pending;
 *   - explicit refresh and per-session logout;
 *   - per-VU staff pool: two distinct staff identities log in;
 *   - adminRead orders (JSON), unknown resource gap, adminMutate order.cancel
 *     on the pending COD order;
 *   - invariants via the adapter (if CARTWRIGHT_DATABASE_URL is configured).
 *
 * It prints one JSON object and exits non-zero when any probe fails. No secret
 * is logged; only fixture usernames/routes and error summaries appear.
 */

const fs = require('node:fs');
const path = require('node:path');

const adapter = require('./adapter');

const HERE = __dirname;

function loadDotEnv(file) {
  if (!fs.existsSync(file)) return;
  for (const rawLine of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const index = line.indexOf('=');
    if (index <= 0) continue;
    let key = line.slice(0, index).trim();
    if (key.startsWith('export ')) key = key.slice(7).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || process.env[key] !== undefined) continue;
    let value = line.slice(index + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    process.env[key] = value;
  }
}

function parseArgs(argv) {
  const args = { baseUrl: null, withLifecycle: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--base-url') args.baseUrl = argv[++index];
    else if (arg === '--with-lifecycle') args.withLifecycle = true;
    else if (arg === '--help' || arg === '-h') {
      console.log('usage: node conformance-live.js [--base-url URL] [--with-lifecycle]');
      process.exit(0);
    } else {
      console.error(`unknown argument: ${arg}`);
      process.exit(2);
    }
  }
  return args;
}

function readHandles() {
  if (process.env.BENCH_HANDLES_JSON) {
    try {
      return JSON.parse(process.env.BENCH_HANDLES_JSON);
    } catch {
      /* fall back to the file */
    }
  }
  const file = path.join(HERE, 'fixtures', 'handles.json');
  if (!fs.existsSync(file)) {
    throw new Error(`handle manifest missing at ${file}; run fixtures/seed.sh against the stack first`);
  }
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function makeCtx(baseUrl, requests) {
  const silent = { debug() {}, info() {}, warn() {}, error() {}, log() {} };
  return {
    env: { ...process.env, CARTWRIGHT_API_URL: baseUrl },
    config: { apiUrl: baseUrl },
    state: { sessions: {} },
    family: 'conformance',
    requiredOperations: [
      'init', 'seed', 'reset', 'login', 'logout', 'catalogList', 'productDetail', 'search',
      'cartAdd', 'cartUpdate', 'cartRemove', 'couponApply', 'checkout', 'pay', 'orderRead',
      'adminRead', 'adminMutate', 'invariants',
    ],
    tag: (record) => requests.push(record),
    tags: { add: (record) => requests.push(record) },
    logger: silent,
  };
}

function expectRejection(error, { codes = [], names = [] } = {}) {
  if (!error) throw new Error('expected a typed rejection but the operation succeeded');
  const code = String(error.code || '');
  const name = String(error.name || '');
  const expected = error.expected === true
    || name === 'ExpectedNegativeError'
    || code === 'CAPABILITY_GAP'
    || name === 'CapabilityGapError';
  const matches = (codes.length === 0 && names.length === 0)
    || codes.includes(code)
    || names.includes(name);
  if (!expected || !matches) {
    throw new Error(`rejection was not the expected typed error: name=${name} code=${code} message=${error.message}`);
  }
  if (!error.stack) throw new Error(`typed rejection has no stack (name=${name} code=${code})`);
  return { name, code, message: error.message };
}

async function main() {
  loadDotEnv(path.join(HERE, '.env'));
  const args = parseArgs(process.argv.slice(2));
  const baseUrl = String(
    args.baseUrl || process.env.CARTWRIGHT_API_URL || process.env.BENCH_BASE_URL || 'http://127.0.0.1:8000',
  ).replace(/\/+$/, '');
  const handles = readHandles();
  const requests = [];
  const ctx = makeCtx(baseUrl, requests);
  const results = [];
  let failures = 0;

  const report = async (name, fn) => {
    try {
      const detail = await fn();
      results.push({ name, ok: true, detail: detail === undefined ? null : detail });
      return detail;
    } catch (error) {
      failures += 1;
      results.push({
        name,
        ok: false,
        error: {
          name: error && error.name,
          code: error && error.code,
          message: error && error.message,
        },
      });
      return null;
    }
  };

  const productPool = Array.isArray(handles.productPool) ? handles.productPool : [];
  const productHandles = productPool
    .map((entry) => String(entry.id ?? entry.handle ?? entry.slug ?? ''))
    .filter(Boolean);
  const productId = productHandles[0] || String(handles.handles?.product?.id ?? handles.handles?.product?.handle ?? '1');
  const secondProductId = productHandles[1] || productId;
  const addressId = handles.handles?.address?.handle ?? handles.handles?.address?.id ?? null;
  const addressObject = handles.handles?.address?.address ?? null;
  if (addressObject && addressId) ctx.state.addresses = { [String(addressId)]: addressObject };
  ctx.state.addressId = addressId;
  ctx.state.shippingMethodId = handles.handles?.shippingMethod?.handle ?? null;
  ctx.state.couponCode = handles.handles?.coupon?.handle ?? null;
  ctx.state.staffPool = Array.isArray(handles.staffPool) ? handles.staffPool : [];
  ctx.state.customerPool = Array.isArray(handles.customerPool) ? handles.customerPool : [];
  ctx.state.staffIdentity = ctx.state.staffPool[0] || null;
  ctx.state.productIds = productHandles;
  ctx.state.hotProductIds = [String(handles.handles?.hotProduct?.id ?? handles.handles?.hotProduct?.handle ?? productId)];

  const customer = ctx.state.customerPool[0] || null;
  const customerPassword = process.env.CARTWRIGHT_CUSTOMER_PASSWORD || process.env.BENCH_CUSTOMER_PASSWORD || '';
  const staffPassword = process.env.CARTWRIGHT_STAFF_PASSWORD || process.env.BENCH_STAFF_PASSWORD || '';

  if (!customer || !customerPassword) {
    throw new Error('live conformance needs handles.customerPool[0] and CARTWRIGHT_CUSTOMER_PASSWORD/BENCH_CUSTOMER_PASSWORD');
  }
  if (ctx.state.staffPool.length < 2 || !staffPassword) {
    throw new Error('live conformance needs at least two staffPool identities and CARTWRIGHT_STAFF_PASSWORD/BENCH_STAFF_PASSWORD');
  }

  await report('init', async () => {
    const info = await adapter.init(ctx);
    return { platform: info.platform, commit: info.cartwrightCommit, capabilities: Object.keys(info.capabilities).length };
  });

  await report('productDetail known (numeric handle)', async () => {
    const product = await adapter.productDetail(ctx, null, { productId });
    if (!product || product.id === undefined || product.id === null) throw new Error('productDetail returned no id');
    return { productId, slug: product.slug, variants: (product.variants || []).length };
  });

  await report('productDetail unknown numeric rejected', async () => {
    let caught = null;
    try {
      await adapter.productDetail(ctx, null, { productId: '999999999' });
    } catch (error) {
      caught = error;
    }
    return expectRejection(caught, { codes: ['PRODUCT_NOT_FOUND'] });
  });

  const customerSession = await report('customer login (handles.customerPool[0])', async () => {
    const session = await adapter.login(ctx, {
      user: { username: customer.username, email: customer.email, password: customerPassword },
    });
    if (!session.access) throw new Error('customer login returned no access token');
    return { username: customer.username, hasRefreshCookie: Boolean(session.refresh) };
  });

  if (!customerSession) {
    console.log(JSON.stringify({ ok: false, baseUrl, results }, null, 2));
    process.exit(1);
  }

  await report('catalogList + search', async () => {
    const list = await adapter.catalogList(ctx, customerSession, { page: 1, pageSize: 20 });
    if (!Array.isArray(list.items) || !list.items.length) throw new Error('catalogList returned no items');
    const search = await adapter.search(ctx, customerSession, { query: 'bench' });
    if (!Array.isArray(search.items)) throw new Error('search returned no items array');
    return { catalogCount: list.count, pageItems: list.items.length, searchCount: search.count };
  });

  const cart = await report('cartAdd', async () => {
    const result = await adapter.cartAdd(ctx, customerSession, { productId, qty: 1 });
    const line = (result.items || []).find((item) => item.product && String(item.product.id) === String(result.items?.[0]?.product?.id))
      || (result.items || [])[0];
    if (!line) throw new Error('cartAdd returned no line');
    return { cartId: result.id, lineId: line.lineId ?? line.id };
  });

  const lineId = cart && cart.lineId;
  await report('cartUpdate unknown lineId rejected', async () => {
    let caught = null;
    try {
      await adapter.cartUpdate(ctx, customerSession, { lineId: 999999999, qty: 1 });
    } catch (error) {
      caught = error;
    }
    return expectRejection(caught, { codes: ['HTTP_404', 'HTTP_400'] });
  });

  await report('cartRemove unknown lineId rejected', async () => {
    let caught = null;
    try {
      await adapter.cartRemove(ctx, customerSession, { lineId: 999999999 });
    } catch (error) {
      caught = error;
    }
    return expectRejection(caught, { codes: ['HTTP_404', 'HTTP_400'] });
  });

  await report('cartUpdate explicit lineId', async () => {
    if (!lineId) throw new Error('no lineId from cartAdd');
    const result = await adapter.cartUpdate(ctx, customerSession, { lineId, qty: 2 });
    const line = (result.items || []).find((item) => String(item.lineId ?? item.id) === String(lineId));
    if (!line || Number(line.quantity) !== 2) throw new Error(`cartUpdate did not persist qty=2 (got ${JSON.stringify(line)})`);
    return { lineId, quantity: line.quantity };
  });

  await report('couponApply unknown code rejected', async () => {
    let caught = null;
    try {
      await adapter.couponApply(ctx, customerSession, { code: 'BENCH-DOES-NOT-EXIST' });
    } catch (error) {
      caught = error;
    }
    return expectRejection(caught, { codes: ['HTTP_400', 'HTTP_404'] });
  });

  await report('checkout unknown addressId rejected', async () => {
    let caught = null;
    try {
      await adapter.checkout(ctx, customerSession, {
        addressId: 999999999,
        shippingMethod: ctx.state.shippingMethodId,
      });
    } catch (error) {
      caught = error;
    }
    return expectRejection(caught, { codes: ['ADDRESS_NOT_FOUND', 'HTTP_404'] });
  });

  await report('checkout missing addressId rejected', async () => {
    let caught = null;
    try {
      await adapter.checkout(ctx, customerSession, { shippingMethod: ctx.state.shippingMethodId });
    } catch (error) {
      caught = error;
    }
    return expectRejection(caught, { codes: ['ADDRESS_ID_REQUIRED', 'ADDRESS_REQUIRED'] });
  });

  const order = await report('checkout prepaid creates pending order', async () => {
    if (!addressId) throw new Error('manifest has no address handle');
    const result = await adapter.checkout(ctx, customerSession, {
      addressId,
      shippingMethod: ctx.state.shippingMethodId,
    });
    if (!result.orderId || !result.orderNumber) throw new Error('checkout returned no orderId/orderNumber');
    if (result.captured !== false) throw new Error('checkout must report captured:false');
    if (result.paymentMethod !== 'prepaid') throw new Error(`checkout reported paymentMethod=${result.paymentMethod}`);
    if (!['pending', 'cod_pending'].includes(result.paymentStatus)) {
      throw new Error(`checkout reported unexpected paymentStatus=${result.paymentStatus}`);
    }
    return {
      orderId: result.orderId,
      orderNumber: result.orderNumber,
      status: result.status,
      paymentStatus: result.paymentStatus,
      captured: result.captured,
    };
  });

  await report('orderRead verifies persisted pending order', async () => {
    if (!order) throw new Error('no checkout order');
    const read = await adapter.orderRead(ctx, customerSession, { orderId: order.orderId });
    if (String(read.orderId ?? read.id) !== String(order.orderId)) throw new Error('orderRead returned a different order');
    if (read.paymentStatus !== order.paymentStatus) {
      throw new Error(`orderRead paymentStatus ${read.paymentStatus} != checkout ${order.paymentStatus}`);
    }
    return { orderId: read.orderId, status: read.status, paymentStatus: read.paymentStatus };
  });

  await report('pay prepaid captures via provider verify', async () => {
    if (!order) throw new Error('no checkout order');
    const paid = await adapter.pay(ctx, customerSession, { orderId: order.orderId });
    if (paid.captured !== true || paid.verified !== true) {
      throw new Error(`pay did not capture: ${JSON.stringify({ captured: paid.captured, verified: paid.verified })}`);
    }
    return { orderId: paid.orderId, captured: paid.captured, verified: paid.verified, paymentId: paid.paymentId };
  });

  await report('orderRead verifies persisted captured state', async () => {
    if (!order) throw new Error('no checkout order');
    const read = await adapter.orderRead(ctx, customerSession, { orderId: order.orderId });
    if (!['captured', 'partially_refunded'].includes(read.paymentStatus)) {
      throw new Error(`orderRead paymentStatus after pay is ${read.paymentStatus}, expected captured`);
    }
    if (!read.paidAt) throw new Error('orderRead captured order has no paidAt');
    return { orderId: read.orderId, status: read.status, paymentStatus: read.paymentStatus, paidAt: read.paidAt };
  });

  const codOrder = await report('checkout COD creates cod_pending order', async () => {
    await adapter.cartAdd(ctx, customerSession, { productId: secondProductId, qty: 1 });
    const result = await adapter.checkout(ctx, customerSession, {
      addressId,
      shippingMethod: ctx.state.shippingMethodId,
      payment_method: 'cod',
    });
    if (result.paymentMethod !== 'cod') throw new Error(`COD checkout reported paymentMethod=${result.paymentMethod}`);
    if (result.paymentStatus !== 'cod_pending') throw new Error(`COD checkout reported paymentStatus=${result.paymentStatus}`);
    if (result.captured !== false) throw new Error('COD checkout must report captured:false');
    return { orderId: result.orderId, orderNumber: result.orderNumber, paymentStatus: result.paymentStatus };
  });

  await report('pay COD returns captured:false (no charge)', async () => {
    if (!codOrder) throw new Error('no COD order');
    const paid = await adapter.pay(ctx, customerSession, { orderId: codOrder.orderId });
    if (paid.captured !== false) throw new Error('COD pay must report captured:false');
    if (paid.naReason !== 'cash_on_delivery') throw new Error(`COD pay naReason=${paid.naReason}`);
    const read = await adapter.orderRead(ctx, customerSession, { orderId: codOrder.orderId });
    if (read.paymentStatus !== 'cod_pending') throw new Error(`COD orderRead paymentStatus=${read.paymentStatus}`);
    return { orderId: paid.orderId, captured: paid.captured, naReason: paid.naReason, paymentStatus: read.paymentStatus };
  });

  await report('explicit refresh', async () => {
    const refreshed = await adapter.refresh(ctx, customerSession);
    if (refreshed.refreshed !== true) throw new Error('explicit refresh did not report refreshed:true');
    if (!customerSession.access) throw new Error('explicit refresh left no access token');
    return { refreshed: refreshed.refreshed };
  });

  await report('logout is per-session', async () => {
    const result = await adapter.logout(ctx, customerSession);
    if (result.loggedOut !== true) throw new Error(`logout returned loggedOut=${result.loggedOut}`);
    return { loggedOut: result.loggedOut };
  });

  let staffSession1 = null;
  let staffSession2 = null;
  await report('staff pool: two distinct identities log in with TOTP', async () => {
    const first = ctx.state.staffPool[0];
    const second = ctx.state.staffPool[1];
    const s1 = await adapter.login(ctx, {
      user: { role: 'admin', username: first.username, totpSecret: first.totpSecret, password: staffPassword },
    });
    const s2 = await adapter.login(ctx, {
      user: { role: 'admin', username: second.username, totpSecret: second.totpSecret, password: staffPassword },
    });
    if (s1.username === s2.username) throw new Error('two staff logins used the same username');
    if (!s1.access || !s2.access) throw new Error('staff login returned no access token');
    staffSession1 = s1;
    staffSession2 = s2;
    return { identities: [s1.username, s2.username] };
  });

  await report('adminRead orders (JSON) with per-VU staff identity', async () => {
    if (!staffSession1) throw new Error('no staff session from the pool login');
    const result = await adapter.adminRead(ctx, staffSession1, {
      resource: 'orders',
      page: 1,
      pageSize: 20,
    });
    if (result.status !== 200) throw new Error(`adminRead orders status=${result.status}`);
    if (!Array.isArray(result.items)) throw new Error('adminRead orders returned no items array');
    return { status: result.status, total: result.total, items: result.items.length };
  });

  await report('adminRead unknown resource is a capability gap', async () => {
    if (!staffSession2) throw new Error('no second staff session');
    let caught = null;
    try {
      await adapter.adminRead(ctx, staffSession2, { resource: 'definitely-not-a-resource' });
    } catch (error) {
      caught = error;
    }
    return expectRejection(caught, { codes: ['CAPABILITY_GAP'] });
  });

  await report('staff logout is per-session (other identity keeps working)', async () => {
    if (!staffSession1 || !staffSession2) throw new Error('staff sessions missing');
    const out = await adapter.logout(ctx, staffSession1);
    if (out.loggedOut !== true) throw new Error(`staff logout loggedOut=${out.loggedOut}`);
    const other = await adapter.adminRead(ctx, staffSession2, { resource: 'orders', page: 1, pageSize: 20 });
    if (other.status !== 200) throw new Error(`second staff identity lost access after first logout: ${other.status}`);
    return { loggedOut: true, otherIdentityStatus: other.status };
  });

  await report('adminMutate order.cancel on a pending order', async () => {
    if (!codOrder) throw new Error('no COD order to cancel');
    if (!staffSession2) throw new Error('no second staff session (first was logged out)');
    const result = await adapter.adminMutate(ctx, staffSession2, {
      action: 'order.cancel',
      targetId: codOrder.orderId,
    });
    if (![200, 201, 204].includes(result.status)) throw new Error(`order.cancel status=${result.status}`);
    return { status: result.status, action: result.action, targetId: result.targetId };
  });

  await report('invariants returns named canonical counters', async () => {
    if (!process.env.CARTWRIGHT_DATABASE_URL) throw new Error('CARTWRIGHT_DATABASE_URL is not configured');
    const counters = await adapter.invariants(ctx);
    for (const key of ['negative_stock', 'oversold_orders', 'duplicate_captures', 'coupon_reuse', 'deadlocks']) {
      if (typeof counters[key] !== 'number') throw new Error(`invariants missing numeric ${key}`);
    }
    return counters;
  });

  if (args.withLifecycle) {
    await report('seed/snapshot/reset hooks (destructive)', async () => {
      await adapter.seed(ctx);
      await adapter.snapshot(ctx);
      const reset = await adapter.reset(ctx);
      return { resetScript: reset.script || 'reset.sh' };
    });
  }

  const summary = {
    ok: failures === 0,
    baseUrl,
    platform: adapter.platform,
    adapterVersion: adapter.adapterVersion,
    cartwrightCommit: adapter.cartwrightCommit,
    requestsTagged: requests.length,
    passed: results.filter((entry) => entry.ok).length,
    failed: failures,
    results,
  };
  console.log(JSON.stringify(summary, null, 2));
  if (failures > 0) process.exit(1);
}

main().catch((error) => {
  console.log(JSON.stringify({
    ok: false,
    error: {
      name: error && error.name,
      code: error && error.code,
      message: error && error.message,
    },
  }, null, 2));
  process.exit(1);
});
