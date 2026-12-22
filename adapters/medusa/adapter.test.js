import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'

import * as adapter from './adapter.js'
import { capabilities } from './adapter.js'
import { baseHandlesFromRows, buildHandleManifest, DEFAULT_HANDLE_MANIFEST_MAX_BYTES } from './fixtures/handles-build.js'
import {
  parseHandleManifest, validateHandleManifest, stateFromHandleManifest,
} from '../../harness/src/handles.js'

const ADAPTER_SOURCE = readFileSync(new URL('./adapter.js', import.meta.url), 'utf8')
const DATASET_YAML_URL = new URL('../../dataset.yaml', import.meta.url)
const DATASET_YAML = readFileSync(DATASET_YAML_URL, 'utf8')
const CANONICAL_SPEC_HASH = createHash('sha256').update(DATASET_YAML).digest('hex')

const CANONICAL_JOURNEY_OPERATIONS = [
  'catalogList', 'productDetail', 'search', 'login', 'refresh', 'logout',
  'register', 'forgotPassword', 'cartAdd', 'cartUpdate', 'cartRemove',
  'couponApply', 'checkout', 'pay', 'orderRead', 'adminRead', 'adminMutate',
]

const DECLARED_STATUSES = new Set(['supported', 'partial', 'na', 'unsupported'])

function sendJson(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(body))
}

function defaultHandler(req, res) {
  const url = new URL(req.url, 'http://medusa.test')
  const p = url.pathname
  const m = req.method

  if (m === 'GET' && p === '/health') return sendJson(res, 200, { status: 'ok' })
  if (m === 'POST' && p === '/auth/customer/emailpass') return sendJson(res, 200, { token: 'customer-token' })
  if (m === 'POST' && p === '/auth/user/emailpass') return sendJson(res, 200, { token: 'admin-token' })
  if (m === 'POST' && p === '/auth/customer/emailpass/register') return sendJson(res, 200, { token: 'register-token' })
  if (m === 'GET' && p === '/store/customers/me') {
    return sendJson(res, 200, { customer: { id: 'cus_1', addresses: [{ id: 'cuaddr_1', first_name: 'Bench', last_name: 'One', address_1: '1 Way', city: 'Benchville', country_code: 'us', province: 'us-ny', postal_code: '00000', phone: '000' }] } })
  }
  if (m === 'POST' && p === '/store/customers') return sendJson(res, 200, { customer: { id: 'cus_new' } })

  if (m === 'GET' && p === '/store/products') {
    const offset = Number(url.searchParams.get('offset') || 0)
    return sendJson(res, 200, { products: [{ id: 'prod_1', handle: 'bench-product-0' }], count: 3, offset })
  }
  if (m === 'GET' && p === '/store/products/prod_1') {
    return sendJson(res, 200, { product: { id: 'prod_1', variants: [{ id: 'var_1' }, { id: 'var_2' }] } })
  }

  if (m === 'POST' && p === '/store/carts') return sendJson(res, 200, { cart: { id: 'cart_1', items: [] } })
  if (m === 'POST' && p === '/store/carts/cart_1/line-items') {
    return sendJson(res, 200, { cart: { id: 'cart_1', items: [{ id: 'li_1', variant_id: 'var_1', quantity: 1 }] } })
  }
  if (m === 'POST' && p === '/store/carts/cart_1/line-items/li_1') {
    return sendJson(res, 200, { cart: { id: 'cart_1', items: [{ id: 'li_1', variant_id: 'var_1', quantity: 2 }] } })
  }
  if (m === 'DELETE' && p === '/store/carts/cart_1/line-items/li_1') {
    return sendJson(res, 200, { id: 'li_1', parent: { id: 'cart_1', items: [] } })
  }
  if (m === 'POST' && p === '/store/carts/cart_1/promotions') {
    return sendJson(res, 200, { cart: { id: 'cart_1', items: [{ id: 'li_1' }] } })
  }
  if (m === 'POST' && p === '/store/carts/cart_1/customer') return sendJson(res, 200, { cart: { id: 'cart_1' } })
  if (m === 'POST' && p === '/store/carts/cart_1') return sendJson(res, 200, { cart: { id: 'cart_1' } })
  if (m === 'POST' && p === '/store/carts/cart_1/shipping-methods') return sendJson(res, 200, { cart: { id: 'cart_1' } })
  if (m === 'POST' && p === '/store/payment-collections') return sendJson(res, 200, { payment_collection: { id: 'pc_1' } })
  if (m === 'POST' && p === '/store/payment-collections/pc_1/payment-sessions') return sendJson(res, 200, { payment_session: { id: 'ps_1' } })
  if (m === 'POST' && p === '/store/carts/cart_1/complete') {
    return sendJson(res, 200, { type: 'order', order: { id: 'order_1', display_id: 1 } })
  }

  if (m === 'GET' && p === '/store/orders/order_1') {
    return sendJson(res, 200, {
      order: {
        id: 'order_1',
        display_id: 1,
        payment_collection: { payments: [{ id: 'pay_1', provider_id: 'pp_system_default', amount: 1000, captured_at: null }] },
      },
    })
  }
  if (m === 'GET' && p === '/store/orders/order_captured') {
    return sendJson(res, 200, {
      order: {
        id: 'order_captured',
        display_id: 2,
        payment_collection: { payments: [{ id: 'pay_captured', provider_id: 'pp_system_default', amount: 1000, captured_at: '2026-01-01T00:00:00Z' }] },
      },
    })
  }
  if (m === 'POST' && p === '/admin/payments/pay_1/capture') {
    return sendJson(res, 200, { payment: { id: 'pay_1', captured_at: new Date().toISOString() } })
  }
  if (m === 'POST' && p === '/admin/payments/pay_1/refund') {
    return sendJson(res, 200, { refund: { id: 'ref_1', amount: 1000 } })
  }

  if (m === 'GET' && p === '/admin/orders') return sendJson(res, 200, { orders: [{ id: 'order_1' }], count: 1 })
  if (m === 'GET' && p === '/admin/orders/order_1') {
    return sendJson(res, 200, {
      order: {
        id: 'order_1',
        items: [{ id: 'item_1', quantity: 2, detail: { fulfilled_quantity: 0 } }],
        payment_collection: { payments: [{ id: 'pay_1', amount: 1000, captured_at: '2026-01-01T00:00:00Z' }] },
      },
    })
  }
  if (m === 'POST' && p === '/admin/orders/order_1/cancel') return sendJson(res, 200, { order: { id: 'order_1', status: 'canceled' } })
  if (m === 'POST' && p === '/admin/orders/order_1/fulfillments') return sendJson(res, 200, { fulfillment: { id: 'ful_1' } })

  return sendJson(res, 404, { message: `unhandled ${m} ${p}` })
}

async function withServer(fn, handler = defaultHandler) {
  const requests = []
  const server = http.createServer((req, res) => {
    const chunks = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => {
      requests.push({
        method: req.method,
        url: req.url,
        path: new URL(req.url, 'http://medusa.test').pathname,
        headers: req.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      })
      handler(req, res)
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  try {
    return await fn(`http://127.0.0.1:${port}`, requests)
  } finally {
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
  }
}

function makeCtx(apiUrl, overrides = {}) {
  const requests = []
  return {
    baseUrl: apiUrl,
    env: {},
    config: {
      publishableKey: 'pk_test',
      regionId: 'reg_1',
      salesChannelId: 'sc_1',
      customerPassword: 'customer-password',
      adminEmail: 'admin@bench.invalid',
      adminPassword: 'admin-password',
      staffPassword: 'staff-password',
      paymentProviderId: 'pp_system_default',
    },
    requestHeaders: {},
    state: {},
    family: 'test',
    recordRequest: (record) => requests.push(record),
    requests,
    ...overrides,
  }
}

const jsonBody = (request) => (request.body ? JSON.parse(request.body) : null)
const findRequest = (requests, method, path) => requests.find((r) => r.method === method && r.path === path)

/* ------------------------------------------------------------------ */
/* Capability manifest                                                 */
/* ------------------------------------------------------------------ */

test('compose pins PostgreSQL 17 / Redis 8 and the tier overlays fit their budgets', () => {
  const compose = readFileSync(new URL('./compose.yml', import.meta.url), 'utf8')
  assert.match(compose, /postgres:17\.12-alpine@sha256:/)
  assert.match(compose, /redis:8-alpine@sha256:/)
  const sumLimits = (text) => [...text.matchAll(/mem_limit:\s*(\d+)m/g)]
    .reduce((total, match) => total + Number(match[1]), 0)
  const tierA = sumLimits(readFileSync(new URL('./compose.tier-a.yml', import.meta.url), 'utf8'))
  const tierB = sumLimits(readFileSync(new URL('./compose.tier-b.yml', import.meta.url), 'utf8'))
  assert.equal(tierA, 3584)
  assert.equal(tierB, 7168)
  assert.ok(tierA + 256 <= 4096, 'Tier A plus Nginx fits 4 GiB')
  assert.ok(tierB + 256 <= 8192, 'Tier B plus Nginx fits 8 GiB')
})

test('every canonical journey operation is implemented or explicitly declared', () => {
  for (const operation of CANONICAL_JOURNEY_OPERATIONS) {
    const capability = capabilities[operation]
    assert.ok(capability, `missing capability declaration for ${operation}`)
    assert.ok(DECLARED_STATUSES.has(capability.status), `${operation} has status ${capability.status}`)
    if (capability.status === 'na' || capability.status === 'unsupported') {
      assert.ok(capability.reason && capability.reason.length > 20, `${operation} gap needs a precise reason`)
      assert.equal(typeof adapter[operation], 'function', `${operation} should still export an explicit gap`)
    } else {
      assert.equal(typeof adapter[operation], 'function', `${operation} is declared ${capability.status} but not exported`)
    }
  }
})

test('required contract operations are exported', () => {
  for (const operation of [
    'init', 'seed', 'reset', 'login', 'logout', 'catalogList', 'productDetail', 'search',
    'cartAdd', 'cartUpdate', 'cartRemove', 'couponApply', 'checkout', 'pay', 'orderRead',
    'adminRead', 'adminMutate', 'adminBulkPrice', 'adminBulkStock', 'adminOrdersPage',
    'adminExportCsv', 'invariants',
  ]) {
    assert.equal(typeof adapter[operation], 'function', operation)
  }
})

test('socket.json declares the adapter socket contract', () => {
  const socket = JSON.parse(readFileSync(new URL('./socket.json', import.meta.url), 'utf8'))
  assert.equal(socket.schema, 'cartwright-benchmarks/socket/1')
  assert.equal(socket.engine, 'medusa')
  assert.equal(socket.category, 'self-hosted-headless-commerce')
  assert.equal(socket.comparison, 'primary')
  assert.match(socket.stack, /Node\/TypeScript\/PostgreSQL\/Redis/)
  assert.match(socket.pins.db, /^postgres:17/)
  assert.match(socket.pins.cache, /^redis:8/)
  assert.equal(socket.pins.medusa, '2.24.3')
  assert.equal(socket.tiers.a.vcpu, 2)
  assert.equal(socket.tiers.a.memory_gib, 4)
  assert.equal(socket.tiers.b.vcpu, 4)
  assert.equal(socket.tiers.b.memory_gib, 8)
  assert.equal(socket.payment.mode, 'mock-gateway')
  assert.ok(socket.payment.fallback?.reason)
  assert.equal(socket.seed.restore, 'fixtures/reset.sh')
  assert.equal(socket.invariants, 'invariants.sql')
  assert.ok(Array.isArray(socket.known_gaps) && socket.known_gaps.length > 0)
})

/* ------------------------------------------------------------------ */
/* Auth                                                                */
/* ------------------------------------------------------------------ */

test('customer login resolves the customer and admin login uses the admin door', async () => {
  await withServer(async (apiUrl, requests) => {
    const customer = await adapter.login(makeCtx(apiUrl), { user: { email: 'c0@bench.invalid', password: 'pw' } })
    assert.equal(customer.type, 'customer')
    assert.equal(customer.customerId, 'cus_1')
    assert.ok(findRequest(requests, 'POST', '/auth/customer/emailpass'))
    assert.ok(findRequest(requests, 'GET', '/store/customers/me'))

    const admin = await adapter.login(makeCtx(apiUrl), { user: { kind: 'admin', email: 'admin@bench.invalid', password: 'pw' } })
    assert.equal(admin.type, 'admin')
    assert.ok(findRequest(requests, 'POST', '/auth/user/emailpass'))
  })
})

test('refresh re-authenticates the same identity and replaces the token', async () => {
  await withServer(async (apiUrl, requests) => {
    const ctx = makeCtx(apiUrl)
    const session = { type: 'customer', email: 'c0@bench.invalid', token: 'old' }
    const refreshed = await adapter.refresh(ctx, session)
    assert.equal(refreshed.token, 'customer-token')
    assert.equal(refreshed.refreshed, true)
    assert.equal(refreshed.mode, 'reauthenticate')
    const login = findRequest(requests, 'POST', '/auth/customer/emailpass')
    assert.deepEqual(jsonBody(login), { email: 'c0@bench.invalid', password: 'customer-password' })
  })
})

test('register creates the auth identity then the customer with its bearer token', async () => {
  await withServer(async (apiUrl, requests) => {
    const session = await adapter.register(makeCtx(apiUrl), { user: { email: 'new@bench.invalid', password: 'pw' } })
    assert.equal(session.customerId, 'cus_new')
    assert.equal(session.token, 'register-token')
    const create = findRequest(requests, 'POST', '/store/customers')
    assert.equal(create.headers.authorization, 'Bearer register-token')
    assert.deepEqual(jsonBody(create).email, 'new@bench.invalid')
  })
})

test('forgotPassword is an explicit N/A, not a fake success', async () => {
  await assert.rejects(
    () => adapter.forgotPassword(makeCtx('http://127.0.0.1:1'), { user: { email: 'c0@bench.invalid' } }),
    (error) => error.code === 'CAPABILITY_GAP' && /notification/i.test(error.reason),
  )
})

test('logout discards the token locally and says it was not revoked', async () => {
  const session = { type: 'customer', token: 't', cartId: 'cart_1' }
  const result = await adapter.logout({}, session)
  assert.equal(result.ok, true)
  assert.equal(result.revoked, false)
  assert.equal(session.token, undefined)
})

/* ------------------------------------------------------------------ */
/* Catalog                                                            */
/* ------------------------------------------------------------------ */

test('catalogList paginates with an opaque offset cursor', async () => {
  await withServer(async (apiUrl, requests) => {
    const ctx = makeCtx(apiUrl, { pageSize: 1 })
    const first = await adapter.catalogList(ctx, null, {})
    assert.equal(first.count, 3)
    assert.ok(first.nextCursor)
    await adapter.catalogList(ctx, null, { cursor: first.nextCursor })
    const second = requests.filter((r) => r.path === '/store/products')[1]
    assert.equal(new URL(second.url, 'http://x').searchParams.get('offset'), '1')
  })
})

test('productDetail and search issue the documented routes', async () => {
  await withServer(async (apiUrl, requests) => {
    const ctx = makeCtx(apiUrl)
    await adapter.productDetail(ctx, null, { productId: 'prod_1' })
    const result = await adapter.search(ctx, null, { query: 'bench' })
    assert.equal(result.mode, 'product_query')
    assert.ok(findRequest(requests, 'GET', '/store/products/prod_1'))
    const search = requests.filter((r) => r.path === '/store/products').at(-1)
    assert.equal(new URL(search.url, 'http://x').searchParams.get('q'), 'bench')
  })
})

/* ------------------------------------------------------------------ */
/* Cart                                                               */
/* ------------------------------------------------------------------ */

test('legacy coupon aliases resolve to the first canonical code of each group', async () => {
  assert.equal(adapter.canonicalCouponCode('BENCH-ONCE'), 'BENCH-ONCE-01')
  assert.equal(adapter.canonicalCouponCode('BENCH-PCT10'), 'BENCH-PCT10-01')
  assert.equal(adapter.canonicalCouponCode('BENCH-FIXED100'), 'BENCH-FIXED100-01')
  assert.equal(adapter.canonicalCouponCode('BENCH-PCT10-07'), 'BENCH-PCT10-07')
  await withServer(async (apiUrl, requests) => {
    const ctx = makeCtx(apiUrl)
    ctx.state.cartId = 'cart_1'
    const result = await adapter.couponApply(ctx, null, { code: 'BENCH-PCT10' })
    assert.equal(result.code, 'BENCH-PCT10-01')
    assert.equal(result.requestedCode, 'BENCH-PCT10')
    assert.equal(result.alias, true)
    const applied = findRequest(requests, 'POST', '/store/carts/cart_1/promotions')
    assert.deepEqual(jsonBody(applied), { promo_codes: ['BENCH-PCT10-01'] })
  })
})

test('cart flow survives a null session through ctx.state', async () => {
  await withServer(async (apiUrl, requests) => {
    const ctx = makeCtx(apiUrl)
    const added = await adapter.cartAdd(ctx, null, { productId: 'prod_1', qty: 1 })
    assert.equal(added.cartId, 'cart_1')
    assert.equal(ctx.state.cartId, 'cart_1')
    assert.equal(ctx.state.lineId, 'li_1')

    await adapter.cartUpdate(ctx, null, { qty: 2 })
    assert.ok(findRequest(requests, 'POST', '/store/carts/cart_1/line-items/li_1'))

    await adapter.couponApply(ctx, null, { code: 'BENCH-PCT' })
    assert.ok(findRequest(requests, 'POST', '/store/carts/cart_1/promotions'))

    const removed = await adapter.cartRemove(ctx, null, {})
    assert.equal(removed.cart.id, 'cart_1')
    assert.equal(ctx.state.lineId, null)
  })
})

/* ------------------------------------------------------------------ */
/* Checkout / payment                                                 */
/* ------------------------------------------------------------------ */

const ADDRESS = {
  first_name: 'Bench', last_name: 'Guest', address_1: '1 Way', city: 'Benchville',
  country_code: 'us', province: 'us-ny', postal_code: '00000', phone: '000',
}

test('guest checkout uses the manifest address object and creates the order', async () => {
  await withServer(async (apiUrl, requests) => {
    const ctx = makeCtx(apiUrl, { addresses: { cuaddr_1: ADDRESS } })
    ctx.state.cartId = 'cart_1'
    const result = await adapter.checkout(ctx, null, { addressId: 'cuaddr_1', shippingMethod: 'so_1' })
    assert.equal(result.orderId, 'order_1')
    assert.equal(result.paymentMethod, 'prepaid')
    const addressUpdate = findRequest(requests, 'POST', '/store/carts/cart_1')
    assert.deepEqual(jsonBody(addressUpdate).shipping_address, ADDRESS)
    assert.ok(findRequest(requests, 'POST', '/store/payment-collections'))
    assert.ok(findRequest(requests, 'POST', '/store/carts/cart_1/complete'))
  })
})

test('checkout accepts COD and pay does not capture it, with no admin shortcut', async () => {
  await withServer(async (apiUrl, requests) => {
    const ctx = makeCtx(apiUrl, { addresses: { cuaddr_1: ADDRESS } })
    ctx.state.cartId = 'cart_1'
    const result = await adapter.checkout(ctx, null, { addressId: 'cuaddr_1', shippingMethod: 'so_1', payment_method: 'cod' })
    assert.equal(result.paymentMethod, 'cod')
    assert.equal(result.orderNumber, '1')
    assert.equal(result.paymentCaptured, false)
    assert.equal(result.paymentState, 'cash_on_delivery_pending')
    const paid = await adapter.pay(ctx, { orderId: 'order_1', paymentMethod: 'cod' }, {})
    assert.equal(paid.captured, false)
    assert.equal(paid.verified, true)
    assert.equal(paid.naReason, 'offline_cash_on_delivery')
    assert.equal(paid.createdTransaction, false)
    assert.equal(findRequest(requests, 'POST', '/admin/payments/pay_1/capture'), undefined)
    assert.equal(findRequest(requests, 'POST', '/auth/user/emailpass'), undefined)
  })
})

test('prepaid customer pay is a capability gap: no admin login and no admin capture', async () => {
  await withServer(async (apiUrl, requests) => {
    const ctx = makeCtx(apiUrl)
    await assert.rejects(
      () => adapter.pay(ctx, { orderId: 'order_1' }, {}),
      (error) => error.code === 'CAPABILITY_GAP' && /admin|Store API/i.test(error.message),
    )
    assert.equal(findRequest(requests, 'POST', '/admin/payments/pay_1/capture'), undefined)
    assert.equal(findRequest(requests, 'POST', '/auth/user/emailpass'), undefined)
  })
})

test('prepaid pay reports an already-captured payment honestly without writing', async () => {
  await withServer(async (apiUrl, requests) => {
    const ctx = makeCtx(apiUrl)
    const result = await adapter.pay(ctx, { orderId: 'order_captured' }, {})
    assert.equal(result.captured, true)
    assert.equal(result.verified, true)
    assert.equal(result.alreadyCaptured, true)
    assert.equal(result.replayed, true)
    assert.equal(result.createdTransaction, false)
    assert.equal(findRequest(requests, 'POST', '/admin/payments/pay_1/capture'), undefined)
  })
})

test('COD pay reports captured:false with the explicit N/A and never captures', async () => {
  await withServer(async (apiUrl, requests) => {
    const ctx = makeCtx(apiUrl)
    const result = await adapter.pay(ctx, { orderId: 'order_1' }, { payment_method: 'cod' })
    assert.equal(result.captured, false)
    assert.equal(result.verified, true)
    assert.equal(result.naReason, 'offline_cash_on_delivery')
    assert.equal(result.paymentFaultInjection.status, 'N/A')
    assert.match(result.paymentFaultInjection.reason, /cash on delivery|gateway/i)
    assert.equal(findRequest(requests, 'POST', '/admin/payments/pay_1/capture'), undefined)
  })
})

test('prepaid pay captures through the benchmark seam and requires Medusa capture evidence', async () => {
  let reads = 0
  const handler = (req, res) => {
    const url = new URL(req.url, 'http://medusa.test')
    if (req.method === 'GET' && url.pathname === '/store/orders/order_1') {
      reads += 1
      const captured = reads > 1
      return sendJson(res, 200, {
        order: {
          id: 'order_1',
          display_id: 1,
          payment_collection: {
            payments: [{
              id: 'pay_1',
              provider_id: 'pp_mock-gateway_gateway',
              amount: 1000,
              captured_at: captured ? '2026-01-01T00:00:00Z' : null,
            }],
          },
        },
      })
    }
    if (req.method === 'POST' && url.pathname === '/bench/payments/pay_1/capture') {
      assert.equal(req.headers['x-bench-payment-seam'], 'seam-token')
      return sendJson(res, 200, { payment: { id: 'pay_1', captured_at: '2026-01-01T00:00:00Z' } })
    }
    return defaultHandler(req, res)
  }
  await withServer(async (apiUrl, requests) => {
    const ctx = makeCtx(apiUrl)
    ctx.config.paymentSeamToken = 'seam-token'
    const result = await adapter.pay(ctx, { orderId: 'order_1' }, {})
    assert.equal(result.captured, true)
    assert.equal(result.verified, true)
    assert.equal(result.createdTransaction, true)
    assert.equal(result.alreadyCaptured, false)
    assert.equal(result.paymentFaultInjection.status, 'supported')
    assert.equal(reads, 2, 'the order is re-read before reporting captured')
    assert.ok(findRequest(requests, 'POST', '/bench/payments/pay_1/capture'))
    assert.equal(findRequest(requests, 'POST', '/admin/payments/pay_1/capture'), undefined)
    assert.equal(findRequest(requests, 'POST', '/auth/user/emailpass'), undefined)
  }, handler)
})

test('prepaid pay never reports captured when the seam fails or shows no capture', async () => {
  const handler = (req, res) => {
    const url = new URL(req.url, 'http://medusa.test')
    if (req.method === 'GET' && url.pathname === '/store/orders/order_1') {
      return sendJson(res, 200, {
        order: {
          id: 'order_1',
          display_id: 1,
          payment_collection: { payments: [{ id: 'pay_1', provider_id: 'pp_mock-gateway_gateway', amount: 1000, captured_at: null }] },
        },
      })
    }
    if (req.method === 'POST' && url.pathname === '/bench/payments/pay_1/capture') {
      return sendJson(res, 404, { message: 'capture seam not deployed' })
    }
    return defaultHandler(req, res)
  }
  await withServer(async (apiUrl) => {
    const ctx = makeCtx(apiUrl)
    ctx.config.paymentSeamToken = 'seam-token'
    await assert.rejects(
      () => adapter.pay(ctx, { orderId: 'order_1' }, {}),
      (error) => error.code === 'CAPABILITY_GAP' && /capture seam/i.test(error.reason),
    )
  }, handler)
})

test('prepaid pay resolves a hidden payment through the order capture seam', async () => {
  let reads = 0
  const handler = (req, res) => {
    const url = new URL(req.url, 'http://medusa.test')
    if (req.method === 'GET' && url.pathname === '/store/orders/order_hidden') {
      reads += 1
      // Stock Medusa strips payment_collection from every response; only the
      // order-level payment_status is visible.
      return sendJson(res, 200, {
        order: { id: 'order_hidden', display_id: 7, payment_status: reads > 1 ? 'captured' : 'authorized' },
      })
    }
    if (req.method === 'POST' && url.pathname === '/bench/orders/order_hidden/capture') {
      assert.equal(req.headers['x-bench-payment-seam'], 'seam-token')
      return sendJson(res, 200, {
        payment: { id: 'pay_hidden', provider_id: 'pp_mock-gateway_gateway', captured_at: '2026-01-01T00:00:00Z' },
        already_captured: false,
      })
    }
    return defaultHandler(req, res)
  }
  await withServer(async (apiUrl, requests) => {
    const ctx = makeCtx(apiUrl)
    ctx.config.paymentSeamToken = 'seam-token'
    const result = await adapter.pay(ctx, { orderId: 'order_hidden' }, {})
    assert.equal(result.captured, true)
    assert.equal(result.verified, true)
    assert.equal(result.paymentId, 'pay_hidden')
    assert.equal(result.alreadyCaptured, false)
    assert.equal(result.createdTransaction, true)
    assert.equal(result.paymentFaultInjection.status, 'supported')
    assert.equal(reads, 2, 'the order is re-read before reporting captured')
    assert.ok(findRequest(requests, 'POST', '/bench/orders/order_hidden/capture'))
    assert.equal(findRequest(requests, 'POST', '/admin/payments/pay_hidden/capture'), undefined)
    assert.equal(findRequest(requests, 'POST', '/auth/user/emailpass'), undefined)
  }, handler)
})

test('prepaid order seam is idempotent for an already-captured payment', async () => {
  const handler = (req, res) => {
    const url = new URL(req.url, 'http://medusa.test')
    if (req.method === 'GET' && url.pathname === '/store/orders/order_hidden') {
      return sendJson(res, 200, { order: { id: 'order_hidden', display_id: 7, payment_status: 'captured' } })
    }
    if (req.method === 'POST' && url.pathname === '/bench/orders/order_hidden/capture') {
      return sendJson(res, 200, {
        payment: { id: 'pay_hidden', provider_id: 'pp_mock-gateway_gateway', captured_at: '2026-01-01T00:00:00Z' },
        already_captured: true,
      })
    }
    return defaultHandler(req, res)
  }
  await withServer(async (apiUrl) => {
    const ctx = makeCtx(apiUrl)
    ctx.config.paymentSeamToken = 'seam-token'
    const result = await adapter.pay(ctx, { orderId: 'order_hidden' }, {})
    assert.equal(result.captured, true)
    assert.equal(result.alreadyCaptured, true)
    assert.equal(result.replayed, true)
    assert.equal(result.createdTransaction, false)
  }, handler)
})

test('a hidden payment without the order seam token is a capability gap, not a fake capture', async () => {
  const handler = (req, res) => {
    const url = new URL(req.url, 'http://medusa.test')
    if (req.method === 'GET' && url.pathname === '/store/orders/order_hidden') {
      return sendJson(res, 200, { order: { id: 'order_hidden', display_id: 7, payment_status: 'authorized' } })
    }
    return defaultHandler(req, res)
  }
  await withServer(async (apiUrl, requests) => {
    const ctx = makeCtx(apiUrl)
    await assert.rejects(
      () => adapter.pay(ctx, { orderId: 'order_hidden' }, {}),
      (error) => error.code === 'CAPABILITY_GAP' && /payment id|seam token/i.test(error.reason),
    )
    assert.equal(findRequest(requests, 'POST', '/bench/orders/order_hidden/capture'), undefined)
    assert.equal(findRequest(requests, 'POST', '/auth/user/emailpass'), undefined)
  }, handler)
})

test('an absent order capture seam is a typed capability gap', async () => {
  const handler = (req, res) => {
    const url = new URL(req.url, 'http://medusa.test')
    if (req.method === 'GET' && url.pathname === '/store/orders/order_hidden') {
      return sendJson(res, 200, { order: { id: 'order_hidden', display_id: 7, payment_status: 'authorized' } })
    }
    if (req.method === 'POST' && url.pathname === '/bench/orders/order_hidden/capture') {
      return sendJson(res, 404, { message: 'order capture seam not deployed' })
    }
    return defaultHandler(req, res)
  }
  await withServer(async (apiUrl) => {
    const ctx = makeCtx(apiUrl)
    ctx.config.paymentSeamToken = 'seam-token'
    await assert.rejects(
      () => adapter.pay(ctx, { orderId: 'order_hidden' }, {}),
      (error) => error.code === 'CAPABILITY_GAP' && /order capture seam/i.test(error.reason),
    )
  }, handler)
})

test('the order seam cannot make pay report captured without Medusa evidence', async () => {
  const handler = (req, res) => {
    const url = new URL(req.url, 'http://medusa.test')
    if (req.method === 'GET' && url.pathname === '/store/orders/order_hidden') {
      return sendJson(res, 200, { order: { id: 'order_hidden', display_id: 7, payment_status: 'authorized' } })
    }
    if (req.method === 'POST' && url.pathname === '/bench/orders/order_hidden/capture') {
      return sendJson(res, 200, {
        payment: { id: 'pay_hidden', provider_id: 'pp_mock-gateway_gateway', captured_at: '2026-01-01T00:00:00Z' },
        already_captured: false,
      })
    }
    return defaultHandler(req, res)
  }
  await withServer(async (apiUrl) => {
    const ctx = makeCtx(apiUrl)
    ctx.config.paymentSeamToken = 'seam-token'
    await assert.rejects(
      () => adapter.pay(ctx, { orderId: 'order_hidden' }, {}),
      (error) => error.code === 'UNEXPECTED_RESPONSE' && /does not show it|captured payment/i.test(error.message),
    )
  }, handler)
})

test('unknown orderId/addressId/productId/lineId are typed expected negatives', async () => {
  await withServer(async (apiUrl) => {
    const ctx = makeCtx(apiUrl, { addresses: { cuaddr_1: ADDRESS } })
    await assert.rejects(
      () => adapter.pay(ctx, { orderId: 'order_missing' }, {}),
      (error) => error.expected === true && (error.code === 'EXPECTED_NEGATIVE' || error.code === 'ORDER_NOT_FOUND'),
    )
    await assert.rejects(
      () => adapter.orderRead(ctx, null, { orderId: 'order_missing' }),
      (error) => error.code === 'CAPABILITY_GAP' && error.expected === true,
    )
    await assert.rejects(
      () => adapter.orderRead(ctx, { type: 'customer', token: 't' }, { orderId: 'order_missing' }),
      (error) => error.code === 'EXPECTED_NEGATIVE' && error.expected === true,
    )
    await assert.rejects(
      () => adapter.productDetail(ctx, null, { productId: 'prod_missing' }),
      (error) => error.code === 'EXPECTED_NEGATIVE' && error.expected === true,
    )
    await assert.rejects(
      () => adapter.cartAdd(ctx, null, { productId: 'prod_missing', qty: 1 }),
      (error) => error.code === 'EXPECTED_NEGATIVE' && error.expected === true,
    )
    ctx.state.cartId = 'cart_1'
    await assert.rejects(
      () => adapter.cartUpdate(ctx, null, { lineId: 'li_missing', qty: 2 }),
      (error) => error.code === 'EXPECTED_NEGATIVE' && error.expected === true,
    )
    await assert.rejects(
      () => adapter.cartRemove(ctx, null, { lineId: 'li_missing' }),
      (error) => error.code === 'EXPECTED_NEGATIVE' && error.expected === true,
    )
    await assert.rejects(
      () => adapter.checkout(ctx, null, { addressId: 'addr_missing', shippingMethod: 'so_1' }),
      (error) => error.code === 'ADDRESS_NOT_FOUND' && error.expected === true,
    )
    await assert.rejects(
      () => adapter.checkout(ctx, null, { addressId: 'cuaddr_1', shippingMethod: 'so_1', payment_method: 'wire' }),
      (error) => error.code === 'CAPABILITY_GAP',
    )
  })
})

test('cartAdd never falls back to cart.items[0] or an out-of-range variant', async () => {
  const handler = (req, res) => {
    const url = new URL(req.url, 'http://medusa.test')
    if (req.method === 'GET' && url.pathname === '/store/products/prod_1') {
      return sendJson(res, 200, { product: { id: 'prod_1', variants: [{ id: 'var_1' }, { id: 'var_2' }] } })
    }
    if (req.method === 'POST' && url.pathname === '/store/carts/cart_1/line-items') {
      // Wrong variant came back: the adapter must reject instead of using items[0].
      return sendJson(res, 200, { cart: { id: 'cart_1', items: [{ id: 'li_other', variant_id: 'var_other', quantity: 1 }] } })
    }
    return defaultHandler(req, res)
  }
  await withServer(async (apiUrl) => {
    const ctx = makeCtx(apiUrl)
    ctx.state.cartId = 'cart_1'
    await assert.rejects(
      () => adapter.cartAdd(ctx, null, { productId: 'prod_1', qty: 1 }),
      (error) => error.code === 'LINE_NOT_ADDED' && error.expected === true,
    )
    await assert.rejects(
      () => adapter.cartAdd(ctx, null, { productId: 'prod_1', qty: 1, variantIndex: 9 }),
      (error) => error.code === 'VARIANT_NOT_FOUND' && error.expected === true,
    )
    await assert.rejects(
      () => adapter.cartAdd(ctx, null, { productId: 'prod_1', qty: 0 }),
      (error) => error.code === 'QUANTITY_INVALID' && error.expected === true,
    )
  }, handler)
})

test('guest checkout never reuses the shared BENCH_CUSTOMER_EMAIL identity', async () => {
  await withServer(async (apiUrl, requests) => {
    const ctx = makeCtx(apiUrl, { addresses: { cuaddr_1: ADDRESS } })
    ctx.config.customerEmail = 'shared@bench.invalid'
    ctx.env = { MEDUSA_CUSTOMER_EMAIL: 'shared@bench.invalid', BENCH_CUSTOMER_EMAIL: 'shared@bench.invalid' }
    ctx.state.cartId = 'cart_1'
    await adapter.checkout(ctx, null, { addressId: 'cuaddr_1', shippingMethod: 'so_1' })
    const setContact = requests.find((entry) => entry.method === 'POST' && entry.path === '/store/carts/cart_1')
    const body = jsonBody(setContact)
    assert.notEqual(body.email, 'shared@bench.invalid')
    assert.match(body.email, /^bench-guest-[0-9a-f-]+@bench\.invalid$/)
  })
})

test('an unsupported checkout payment method is a capability gap', async () => {
  await withServer(async (apiUrl) => {
    const ctx = makeCtx(apiUrl, { addresses: { cuaddr_1: ADDRESS } })
    ctx.state.cartId = 'cart_1'
    await assert.rejects(
      () => adapter.checkout(ctx, null, { addressId: 'cuaddr_1', shippingMethod: 'so_1', payment_method: 'wire' }),
      (error) => error.code === 'CAPABILITY_GAP',
    )
  })
})

/* ------------------------------------------------------------------ */
/* Admin                                                              */
/* ------------------------------------------------------------------ */

test('adminRead reads an allow-listed resource and declares dashboard/auditLog gaps', async () => {
  await withServer(async (apiUrl, requests) => {
    const ctx = makeCtx(apiUrl)
    const result = await adapter.adminRead(ctx, null, { resource: 'orders', first: 5 })
    assert.equal(result.resource, 'orders')
    const read = findRequest(requests, 'GET', '/admin/orders')
    assert.equal(new URL(read.url, 'http://x').searchParams.get('limit'), '5')

    for (const resource of ['dashboard', 'auditLog']) {
      await assert.rejects(
        () => adapter.adminRead(ctx, null, { resource }),
        (error) => error.code === 'CAPABILITY_GAP' && error.reason.length > 10,
      )
    }
  })
})

test('adminMutate cancels an order', async () => {
  await withServer(async (apiUrl, requests) => {
    const result = await adapter.adminMutate(makeCtx(apiUrl), null, { action: 'order.cancel', targetId: 'order_1' })
    assert.equal(result.result.order.status, 'canceled')
    assert.ok(findRequest(requests, 'POST', '/admin/orders/order_1/cancel'))
  })
})

test('adminMutate order.refund resolves the payment and refunds it', async () => {
  await withServer(async (apiUrl, requests) => {
    const result = await adapter.adminMutate(makeCtx(apiUrl), null, {
      action: 'order.refund', targetId: 'order_1', payload: { amount: 500 },
    })
    assert.equal(result.paymentId, 'pay_1')
    assert.equal(result.amount, 500)
    const refund = findRequest(requests, 'POST', '/admin/payments/pay_1/refund')
    assert.deepEqual(jsonBody(refund), { amount: 500 })
  })
})

test('adminMutate order.fulfill reads unfulfilled items and posts a fulfillment', async () => {
  await withServer(async (apiUrl, requests) => {
    const result = await adapter.adminMutate(makeCtx(apiUrl), null, { action: 'order.fulfill', targetId: 'order_1' })
    assert.deepEqual(result.items, [{ id: 'item_1', quantity: 2 }])
    assert.ok(findRequest(requests, 'POST', '/admin/orders/order_1/fulfillments'))
  })
})

test('adminOrdersPage paginates GET /admin/orders with an offset cursor', async () => {
  const handler = (req, res) => {
    const url = new URL(req.url, 'http://medusa.test')
    if (req.method === 'GET' && url.pathname === '/admin/orders') {
      return sendJson(res, 200, { orders: [{ id: 'order_1' }], count: 3 })
    }
    return defaultHandler(req, res)
  }
  await withServer(async (apiUrl, requests) => {
    const ctx = makeCtx(apiUrl, { pageSize: 1 })
    const first = await adapter.adminOrdersPage(ctx, null, {})
    assert.equal(first.count, 3)
    assert.ok(first.nextCursor)
    const second = await adapter.adminOrdersPage(ctx, null, { cursor: first.nextCursor })
    const reads = requests.filter((entry) => entry.method === 'GET' && entry.path === '/admin/orders')
    assert.equal(new URL(reads[0].url, 'http://x').searchParams.get('offset'), '0')
    assert.equal(new URL(reads[1].url, 'http://x').searchParams.get('offset'), '1')
    assert.equal(second.offset, 1)
  }, handler)
})

test('adminBulkPrice posts the real variant batch endpoint', async () => {
  const handler = (req, res) => {
    const url = new URL(req.url, 'http://medusa.test')
    if (req.method === 'POST' && url.pathname === '/admin/products/prod_1/variants/batch') {
      return sendJson(res, 200, { updated: [{ id: 'var_1' }] })
    }
    return defaultHandler(req, res)
  }
  await withServer(async (apiUrl, requests) => {
    const result = await adapter.adminBulkPrice(makeCtx(apiUrl), null, {
      productId: 'prod_1',
      updates: [{ variantId: 'var_1', amount: 2599 }],
    })
    assert.equal(result.updated, 1)
    const batch = findRequest(requests, 'POST', '/admin/products/prod_1/variants/batch')
    assert.deepEqual(jsonBody(batch), { update: [{ id: 'var_1', prices: [{ amount: 2599, currency_code: 'inr' }] }] })
  }, handler)
})

test('adminBulkStock posts inventory location levels batch', async () => {
  const handler = (req, res) => {
    const url = new URL(req.url, 'http://medusa.test')
    if (req.method === 'POST' && url.pathname === '/admin/inventory-items/location-levels/batch') {
      return sendJson(res, 200, { updated: [{ id: 'ilev_1' }] })
    }
    return defaultHandler(req, res)
  }
  await withServer(async (apiUrl, requests) => {
    const result = await adapter.adminBulkStock(makeCtx(apiUrl), null, {
      locationId: 'loc_1',
      updates: [{ inventoryItemId: 'iitem_1', stockedQuantity: 25 }],
    })
    assert.equal(result.updated, 1)
    const batch = findRequest(requests, 'POST', '/admin/inventory-items/location-levels/batch')
    assert.deepEqual(jsonBody(batch), { update: [{ inventory_item_id: 'iitem_1', location_id: 'loc_1', stocked_quantity: 25 }] })
  }, handler)
})

test('adminExportCsv reports the asynchronous export instead of faking CSV bytes', async () => {
  const handler = (req, res) => {
    const url = new URL(req.url, 'http://medusa.test')
    if (req.method === 'POST' && url.pathname === '/admin/orders/export') {
      return sendJson(res, 202, { transaction_id: 'tx_1' })
    }
    return defaultHandler(req, res)
  }
  await withServer(async (apiUrl) => {
    const result = await adapter.adminExportCsv(makeCtx(apiUrl), null, {})
    assert.equal(result.transactionId, 'tx_1')
    assert.equal(result.async, true)
    assert.equal(result.csv, null)
  }, handler)
})

/* ------------------------------------------------------------------ */
/* Invariants / transport                                             */
/* ------------------------------------------------------------------ */

test('invariants normalize the canonical and payment-state counters', async () => {
  const rows = [
    { metric: 'negative_stock', value: 0 },
    { metric: 'oversold_orders', value: 0 },
    { metric: 'oversold_units', value: 6 },
    { metric: 'duplicate_captures', value: 1 },
    { metric: 'coupon_reuse', value: 0 },
    { metric: 'orphan_active_reservations', value: 7 },
    { metric: 'deadlocks', value: 0 },
    { metric: 'refund_exceeding_capture', value: 2 },
    { metric: 'paid_without_capture', value: 3 },
    { metric: 'negative_net_paid', value: 4 },
    { metric: 'captured_not_received_open_beyond_bound', value: 5 },
  ]
  const result = await adapter.invariants({
    invariantsSql: 'SELECT 1',
    runSql: async () => rows,
  })
  assert.equal(result.oversold_units, 6)
  assert.equal(result.orphan_active_reservations, 7)
  assert.equal(result.duplicate_captures, 1)
  assert.equal(result.refund_exceeding_capture, 2)
  assert.equal(result.paid_without_capture, 3)
  assert.equal(result.negative_net_paid, 4)
  assert.equal(result.captured_not_received_open_beyond_bound, 5)
  assert.equal(result.coupon_reuse, 0)
  assert.equal(result.oversold_orders, 0)
})

test('invariants refuse to coerce a missing canonical counter to zero', async () => {
  await assert.rejects(
    () => adapter.invariants({ invariantsSql: 'SELECT 1', runSql: async () => [{ metric: 'negative_stock', value: 0 }] }),
    (error) => error.code === 'INVARIANT_RESULT_INCOMPLETE',
  )
})

test('seed/reset use the runner fixture hook and fail as a typed gap without it', async () => {
  const calls = []
  const result = await adapter.seed({
    runFixture: async (name, input) => {
      calls.push({ name, input })
      return { ok: true, fixture: name }
    },
  })
  assert.equal(result.fixture, 'seed')
  const reset = await adapter.reset({
    runFixture: async (name) => {
      calls.push({ name })
      return { ok: true, fixture: name }
    },
  })
  assert.equal(reset.fixture, 'reset')
  assert.deepEqual(calls.map((entry) => entry.name), ['seed', 'reset'])
  await assert.rejects(
    () => adapter.reset({}),
    (error) => error.code === 'CAPABILITY_GAP' && /runFixture|execFile/.test(error.message),
  )
})

test('adminRead uses a per-VU staff identity when supplied and caches the login', async () => {
  await withServer(async (apiUrl, requests) => {
    const ctx = makeCtx(apiUrl)
    const staff = { username: 'bench-staff-002@example.invalid' }
    await adapter.adminRead(ctx, null, { resource: 'orders', first: 5, staff })
    const logins = requests.filter((entry) => entry.method === 'POST' && entry.path === '/auth/user/emailpass')
    assert.equal(logins.length, 1)
    assert.deepEqual(jsonBody(logins[0]), {
      email: 'bench-staff-002@example.invalid',
      password: 'staff-password',
    })
    await adapter.adminRead(ctx, null, { resource: 'orders', first: 5, staff })
    assert.equal(
      requests.filter((entry) => entry.method === 'POST' && entry.path === '/auth/user/emailpass').length,
      1,
      'the per-VU admin session is reused from ctx.state',
    )
  })
})

test('no hidden refresh or automatic replay on a 401/403 workload error', async () => {
  const handler = (req, res) => {
    const url = new URL(req.url, 'http://medusa.test')
    if (req.method === 'GET' && url.pathname === '/store/products') {
      return sendJson(res, 401, { message: 'unauthorized' })
    }
    return defaultHandler(req, res)
  }
  await withServer(async (apiUrl, requests) => {
    const ctx = makeCtx(apiUrl)
    const session = { type: 'customer', token: 'expired-token', email: 'c0@bench.invalid' }
    await assert.rejects(() => adapter.catalogList(ctx, session, {}))
    assert.equal(requests.filter((entry) => entry.method === 'POST' && entry.path === '/auth/customer/emailpass').length, 0)
    assert.equal(requests.filter((entry) => entry.method === 'GET' && entry.path === '/store/products').length, 1)
  }, handler)
})

test('snapshot metadata validates dataset identity/profile and fails on missing/mismatch', async () => {
  const fs = await import('node:fs')
  const os = await import('node:os')
  const path = await import('node:path')
  const meta = await import('./fixtures/snapshot-meta.js')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'medusa-snap-'))
  try {
    fs.writeFileSync(path.join(dir, 'db.dump'), 'dump-bytes')
    fs.writeFileSync(path.join(dir, 'uploads.tar'), 'upload-bytes')
    fs.writeFileSync(path.join(dir, 'publishable_key'), 'pk_test')
    const built = meta.buildSnapshotMetadata(dir, { env: {} })
    assert.match(built.dataset_hash, /^[0-9a-f]{64}$/)
    assert.equal(built.dataset_spec_hash, CANONICAL_SPEC_HASH)
    assert.equal(built.profile, 'shared')
    const ok = meta.validateSnapshotMetadata(dir, { env: { BENCH_PROFILE: 'oob' } })
    assert.equal(ok.ok, true, ok.errors.join('; '))
    const mismatch = meta.validateSnapshotMetadata(dir, { env: { BENCH_DATASET_SEED: '7' } })
    assert.equal(mismatch.ok, false)
    assert.ok(mismatch.errors.some((error) => /dataset hash/.test(error)))
    fs.rmSync(path.join(dir, 'snapshot.json'))
    const missing = meta.validateSnapshotMetadata(dir, { env: {} })
    assert.equal(missing.ok, false)
    assert.ok(missing.errors.some((error) => /metadata missing/.test(error)))
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('dataset resolution uses the canonical BENCH_* env names and proportional hot scaling', async () => {
  const meta = await import('./fixtures/snapshot-meta.js')
  const resolved = meta.resolveDataset({
    env: {
      BENCH_PRODUCT_COUNT: '500',
      BENCH_VARIANTS_PER_PRODUCT: '1',
      BENCH_CATEGORY_COUNT: '20',
      BENCH_CUSTOMER_COUNT: '50',
      BENCH_ADDRESSES_PER_CUSTOMER: '1',
      BENCH_HISTORICAL_ORDER_COUNT: '25',
      BENCH_STAFF_POOL_SIZE: '4',
      BENCH_DATASET_SEED: '42',
    },
  })
  assert.equal(resolved.dataset.products, 500)
  // Canonical hot share is 200/2000 = 10%.
  assert.equal(resolved.dataset.hotProducts, 50)
  assert.equal(resolved.dataset.variantsPerProduct, 1)
  assert.equal(resolved.dataset.customers, 50)
  assert.equal(resolved.dataset.addressesPerCustomer, 1)
  assert.equal(resolved.dataset.historicalOrders, 25)
  assert.equal(resolved.dataset.staffIdentities, 4)
  assert.equal(resolved.dataset.customerPoolSize, 512)
  assert.equal(resolved.dataset.productPoolSize, 1000)
  assert.equal(resolved.dataset.seed, 42)
  assert.match(resolved.datasetHash, /^[0-9a-f]{64}$/)
})

test('adapter canonical dataset matches the benchmark canonical (seed 42)', async () => {
  const meta = await import('./fixtures/snapshot-meta.js')
  const canonical = meta.CANONICAL_DATASET
  assert.equal(canonical.seed, 42)
  assert.equal(canonical.products, 2000)
  assert.equal(canonical.variantsPerProduct, 5)
  assert.equal(canonical.categories, 50)
  assert.equal(canonical.customers, 5000)
  assert.equal(canonical.historicalOrders, 50000)
  assert.equal(canonical.coupons, 102)
  assert.equal(canonical.staffIdentities, 64)
  assert.equal(canonical.hotProducts, 200)
  assert.equal(canonical.productPoolSize, 1000)
  assert.equal(canonical.customerPoolSize, 512)
  // Resolving with no overrides reads the canonical dataset.yaml.
  const resolved = meta.resolveDataset({ env: {} })
  assert.deepEqual(resolved.dataset, { ...canonical })
  assert.equal(resolved.datasetSpecHash, CANONICAL_SPEC_HASH)
  assert.notEqual(resolved.datasetSpecHash, createHash('sha256').update('defaults').digest('hex'))
  // A missing dataset file is a hard error, never a silent fallback.
  assert.throws(() => meta.resolveDataset({ env: {}, datasetFile: '/nonexistent/dataset.yaml' }), /dataset file not found/)
})

test('oracle SQL renders for Medusa and keeps payment_event_applied_twice/payment-gateway oracles honest N/A', async () => {
  const { createRequire } = await import('node:module')
  const fs = await import('node:fs')
  const require = createRequire(import.meta.url)
  const collect = require('../../runner/collect.js')
  const sql = fs.readFileSync(new URL('../../runner/sql/commerce-oracles.sql', import.meta.url), 'utf8')
  const blocks = collect.parseOracleSqlFile(sql)
  const oracles = JSON.parse(fs.readFileSync(new URL('./oracles.json', import.meta.url), 'utf8'))
  const options = { dialect: 'postgres', mapping: oracles.mapping, unsupported: oracles.unsupported }
  const views = collect.renderOracleViews(oracles.views, options)
  assert.match(views, /"bench_oracle_orders" AS \(/)
  assert.match(views, /"bench_oracle_payments" AS \(/)
  assert.match(views, /"bench_oracle_refunds" AS \(/)
  const statuses = {}
  for (const block of blocks.filter((entry) => !entry.aux)) {
    const rendered = collect.renderOracleBlock(block, options)
    statuses[block.name] = rendered.status
    if (rendered.status === 'ok') {
      assert.ok(rendered.sql && !/\{\{[^}]+\}\}/.test(rendered.sql), `${block.name} left a placeholder`)
    }
  }
  assert.equal(statuses.paid_without_capture, 'N/A')
  assert.equal(statuses.terminal_state_regressed, 'N/A')
  // Canonical payment_event_applied_twice needs gateway id + applied outcome.
  // The adapter declares payment_gateway_id unsupported, so once the runner
  // SQL adds those two @requires keys the oracle renders N/A with that reason.
  const twice = blocks.find((block) => block.name === 'payment_event_applied_twice')
  const strict = { ...twice, requires: [...twice.requires, 'payment_gateway_id', 'payment_outcome'] }
  const renderedStrict = collect.renderOracleBlock(strict, options)
  assert.equal(renderedStrict.status, 'N/A')
  assert.match(renderedStrict.reason, /gateway/i)
})

test('handles build emits the seeded staff identity pool as evidence without a fake TOTP secret', () => {
  const staff = Array.from({ length: 64 }, (_, index) => `bench-staff-${String(index + 1).padStart(4, '0')}@example.invalid`)
  const { manifest, stats } = buildHandleManifest({
    base: baseHandles(),
    products: productRows(1200),
    customers: customerRows(600),
    staff,
    productCap: 1000,
    customerCap: 512,
    staffCap: 64,
  })
  assert.equal(stats.productPool, 1000)
  assert.equal(stats.customerPool, 512)
  assert.equal(stats.staffPool, 64)
  assert.equal(manifest.staffIdentities.length, 64)
  assert.equal(manifest.staffIdentities[0].username, 'bench-staff-0001@example.invalid')
  assert.deepEqual(manifest.staffPool, [])
  const parsed = parseHandleManifest(manifest)
  const validation = validateHandleManifest(parsed, { platform: 'medusa' })
  assert.equal(validation.valid, true, validation.errors.join('; '))
})

test('restored snapshots rebuild the base handles from database rows', () => {
  const rows = [
    'product\tprod_1\tbench-product-00001',
    'product\tprod_2\tbench-product-00002',
    'order\torder_1\t7',
    'shipping\tso_1\tBench Standard',
    'address\tcuaddr_1',
  ]
  const base = baseHandlesFromRows(rows)
  assert.equal(base.version, 1)
  assert.equal(base.platform, 'medusa')
  assert.deepEqual(base.handles.product, { handle: 'prod_1', id: 'prod_1', slug: 'bench-product-00001' })
  assert.deepEqual(base.handles.hotProduct, base.handles.product)
  assert.deepEqual(base.handles.order, { handle: 'order_1', id: 'order_1', displayId: 7 })
  assert.deepEqual(base.handles.shippingMethod, { handle: 'so_1', id: 'so_1', name: 'Bench Standard' })
  assert.deepEqual(base.handles.address, { handle: 'cuaddr_1', id: 'cuaddr_1' })
  assert.equal(base.handles.coupon.handle, 'BENCH-ONCE-01')
  assert.equal(base.handles.couponPercent.handle, 'BENCH-PCT10-01')

  const { manifest } = buildHandleManifest({ base, products: productRows(2), customers: customerRows(2) })
  const validation = validateHandleManifest(parseHandleManifest(manifest), { platform: 'medusa' })
  assert.equal(validation.valid, true, validation.errors.join('; '))

  const partial = baseHandlesFromRows(['order\torder_2\t3'])
  assert.equal(partial.handles.product, undefined)
  assert.equal(partial.handles.address, undefined)
})

test('the adapter leaves X-Forwarded-For to the runner transport patch', async () => {
  await withServer(async (apiUrl, requests) => {
    const original = globalThis.fetch
    globalThis.fetch = (url, init = {}) => original(url, {
      ...init,
      headers: { ...(init.headers || {}), 'X-Forwarded-For': '198.18.0.7' },
    })
    try {
      await adapter.catalogList(makeCtx(apiUrl), null, {})
    } finally {
      globalThis.fetch = original
    }
    assert.equal(requests[0].headers['x-forwarded-for'], '198.18.0.7')
  })
})

test('the adapter never hardcodes a client address or a throttle workaround', () => {
  assert.doesNotMatch(ADAPTER_SOURCE, /X-Forwarded-For/i)
  assert.doesNotMatch(ADAPTER_SOURCE, /rate.?limit/i)
})

/* ------------------------------------------------------------------ */
/* Handle manifest / product pool                                     */
/* ------------------------------------------------------------------ */

function baseHandles() {
  return {
    handles: {
      product: { handle: 'prod_hot' },
      hotProduct: { handle: 'prod_hot' },
      order: { handle: 'order_1' },
      address: { handle: 'cuaddr_1' },
      shippingMethod: { handle: 'so_1' },
      coupon: { handle: 'BENCH-SINGLE' },
      couponPercent: { handle: 'BENCH-PCT' },
    },
  }
}

function productRows(count) {
  return Array.from({ length: count }, (_, index) => ({
    id: `prod_${String(index).padStart(26, '0')}`,
    handle: `bench-product-${index}`,
  }))
}

function customerRows(count) {
  return Array.from({ length: count }, (_, index) => ({
    email: `customer${index}@bench.invalid`,
    id: `cus_${String(index).padStart(26, '0')}`,
  }))
}

test('handles build a capped, deduped product pool the harness parser accepts', () => {
  const products = productRows(1500)
  products.splice(3, 0, { ...products[1], handle: 'duplicate-id' })
  const { manifest, stats } = buildHandleManifest({
    base: baseHandles(),
    products,
    customers: customerRows(700),
    productCap: 1000,
    customerCap: 512,
  })

  assert.equal(stats.productPool, 1000, 'pool length is the cap when the catalogue is large enough')
  assert.equal(stats.customerPool, 512)
  assert.ok(stats.bytes <= DEFAULT_HANDLE_MANIFEST_MAX_BYTES)

  const ids = manifest.productPool.map((entry) => entry.id)
  assert.equal(new Set(ids).size, ids.length, 'product ids are deduped')
  assert.ok(ids.includes('prod_hot'), 'the canonical hot product is kept')
  assert.equal(manifest.productPool[0].id, 'prod_hot', 'canonical handles come first')
  assert.ok(manifest.productPool.every((entry) => entry.id))
  assert.ok(manifest.productPool.some((entry) => entry.slug))

  const parsed = parseHandleManifest(manifest)
  const validation = validateHandleManifest(parsed, { platform: 'medusa' })
  assert.equal(validation.valid, true, validation.errors.join('; '))
  const state = stateFromHandleManifest(parsed)
  assert.equal(state.productIds.length, 1000)
  assert.equal(state.productPoolSource, 'manifest')
})

test('a short catalogue reports the real count instead of padding', () => {
  const products = productRows(37)
  const base = baseHandles()
  base.handles.product = { handle: products[0].id }
  base.handles.hotProduct = { handle: products[0].id }
  const { manifest, stats } = buildHandleManifest({
    base,
    products,
    customers: customerRows(10),
    productCap: 1000,
    customerCap: 512,
  })
  assert.equal(stats.productAvailable, 37)
  assert.equal(stats.productPool, 37)
  assert.equal(manifest.productPool.length, 37)
})

test('the byte budget shrinks the customer pool before the product pool', () => {
  const { stats } = buildHandleManifest({
    base: baseHandles(),
    products: productRows(200),
    customers: customerRows(100),
    productCap: 100,
    customerCap: 100,
    maxBytes: 8000,
  })
  assert.ok(stats.bytes <= 8000, `${stats.bytes} > 8000`)
  assert.equal(stats.productPool, 100, 'the product pool keeps its cap')
  assert.ok(stats.customerPool < 100, 'the customer pool is reduced to fit')
})

/* ------------------------------------------------------------------ */
/* Oracle mapping proposal                                             */
/* ------------------------------------------------------------------ */

test('oracles.json maps or explicitly rejects every SQL-required oracle key', () => {
  const sql = readFileSync(new URL('../../runner/sql/commerce-oracles.sql', import.meta.url), 'utf8')
  const keys = [...new Set([...sql.matchAll(/^\s*--\s*@requires\s+([a-z_][a-z0-9_ ]*)$/gm)]
    .flatMap((match) => match[1].trim().split(/\s+/)))]
    .filter((key) => key !== 'run_started_at')
  assert.ok(keys.length > 30, 'parsed the SQL @requires union')

  const proposal = JSON.parse(readFileSync(new URL('./oracles.json', import.meta.url), 'utf8'))
  assert.equal(proposal.engine, 'postgres')
  assert.equal(proposal.dialect, 'postgres')

  const covered = new Set([...Object.keys(proposal.mapping), ...Object.keys(proposal.unsupported)])
  assert.deepEqual([...covered].sort(), [...keys].sort())
  for (const [key, reason] of Object.entries(proposal.unsupported)) {
    assert.ok(reason.length > 20, `${key} needs a precise reason`)
  }
  // Honest direct bindings and view-derived semantics only.
  assert.equal(proposal.mapping.orders_table, 'bench_oracle_orders')
  assert.equal(proposal.mapping.order_id, 'id')
  assert.equal(proposal.mapping.refunds_table, 'bench_oracle_refunds')
  assert.equal(proposal.mapping.refund_amount, 'amount')
  assert.equal(proposal.mapping.refund_status, 'status')
  assert.equal(proposal.mapping.refund_order_id, 'order_id')
  assert.ok(!String(proposal.mapping.refund_order_id).includes('payment_id'), 'refund.payment_id is not renamed to an order id')
  assert.ok(Array.isArray(proposal.views) && proposal.views.length >= 3)
  for (const view of proposal.views) {
    assert.ok(view.name && view.sql, 'each view has a name and SQL')
    assert.match(view.sql, /^--/, 'each view documents its real tables and why it is valid')
  }
})
