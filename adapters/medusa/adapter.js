/**
 * Medusa adapter for the vendor-neutral commerce benchmark.
 *
 * Target: Medusa v2.24.x (pinned in compose.yml / fixtures/medusa-app/package.json).
 * The adapter talks only to the Medusa Store API and Admin API over HTTP.
 * It never imports Medusa packages, so it stays inside the shared harness process.
 *
 * Every HTTP request goes through request(), which emits exactly one tagged record:
 *   { platform, family, operation, route, step, method, status, duration_ms }
 *
 * Capability gaps throw CapabilityGapError. Expected negative responses throw
 * ExpectedNegativeResponse. Anything else non-2xx throws UnexpectedResponseError.
 */

'use strict'

import { randomUUID } from 'node:crypto'

export const PLATFORM = 'medusa'
export const ADAPTER_VERSION = '1.1.0'
export const MEDUSA_VERSION = '2.24.3'

// Legacy coupon handles map to the first canonical code of their group. The
// canonical seed creates BENCH-ONCE-01..10, BENCH-PCT10-01..80 and
// BENCH-FIXED100-01..10; the old unsuffixed codes are accepted as aliases and
// never create extra promotion rows.
export const COUPON_ALIASES = Object.freeze({
  'BENCH-ONCE': 'BENCH-ONCE-01',
  'BENCH-PCT10': 'BENCH-PCT10-01',
  'BENCH-FIXED100': 'BENCH-FIXED100-01',
})

export function canonicalCouponCode(code) {
  const text = String(code ?? '').trim()
  return COUPON_ALIASES[text] || text
}

const DEFAULT_TIMEOUT_MS = 15_000
const DEFAULT_PAGE_SIZE = 20

export class CapabilityGapError extends Error {
  constructor(operation, reason, detail) {
    super(`Medusa capability gap for "${operation}": ${reason}`)
    this.name = 'CapabilityGapError'
    this.code = 'CAPABILITY_GAP'
    this.operation = operation
    this.reason = reason
    this.detail = detail
    this.expected = true
  }
}

export class ExpectedNegativeResponse extends Error {
  constructor(message, record, code = 'EXPECTED_NEGATIVE') {
    super(message)
    this.name = 'ExpectedNegativeResponse'
    this.code = code
    this.expected = true
    this.status = record?.status
    this.route = record?.route
    this.body = record?.body
    if (record?.cause) this.cause = record.cause
  }
}

export class UnexpectedResponseError extends Error {
  constructor(message, record, code = 'UNEXPECTED_RESPONSE') {
    super(message)
    this.name = 'UnexpectedResponseError'
    this.code = code
    this.expected = false
    this.status = record?.status
    this.route = record?.route
    this.body = record?.body
    if (record?.cause) this.cause = record.cause
  }
}

export class PlatformError extends Error {
  constructor(message, { code = 'PLATFORM_ERROR', details } = {}) {
    super(message)
    this.name = 'PlatformError'
    this.code = code
    this.expected = false
    this.details = details
  }
}

/* ------------------------------------------------------------------ */
/* Capability declaration                                              */
/* ------------------------------------------------------------------ */

export const capabilities = Object.freeze({
  init: { status: 'supported' },
  seed: {
    status: 'partial',
    reason: 'Executes fixtures/seed.sh through ctx.runFixture() or ctx.execFile(). A harness ctx without that runner hook raises a capability gap; the adapter cannot seed the stack over HTTP alone.',
  },
  reset: {
    status: 'partial',
    reason: 'Executes fixtures/reset.sh through ctx.runFixture() or ctx.execFile(). The reset restores the snapshot and fails loudly when snapshot metadata/profile/dataset is missing or mismatched; it never re-seeds.',
  },
  login: { status: 'supported', note: 'Customer emailpass JWT; admin/staff emailpass JWT when user.kind === "admin" or user.staff === true.' },
  refresh: {
    status: 'partial',
    reason: 'Medusa issues a bearer JWT without a refresh token in this stack. The adapter re-authenticates with the session email and the shared fixture password and replaces the token; it is a renewal, not a server-side token refresh.',
  },
  logout: {
    status: 'partial',
    reason: 'Medusa JWT auth is stateless; there is no server-side revoke endpoint for bearer tokens. The adapter discards the local token only.',
  },
  register: {
    status: 'supported',
    note: 'POST /auth/customer/emailpass/register then POST /store/customers with the returned bearer token.',
  },
  forgotPassword: {
    status: 'na',
    reason: 'Medusa sends the reset token through a notification provider. The benchmark disables outbound notifications and the token is never returned in-band, so the reset cannot be completed honestly.',
  },
  catalogList: { status: 'supported' },
  productDetail: { status: 'supported' },
  search: {
    status: 'partial',
    reason: 'Out of the box this uses GET /store/products?q=... (Postgres product query). The dedicated POST /store/search index is only used when ctx.searchIndex === true.',
  },
  cartAdd: { status: 'supported' },
  cartUpdate: { status: 'supported' },
  cartRemove: { status: 'supported' },
  couponApply: { status: 'supported' },
  checkout: {
    status: 'supported',
    note: 'Address + shipping method + payment collection/session + cart complete. payment_method prepaid|cod; both use the configured provider (mock gateway by default), COD is never captured. Guest contact uses an explicit email or a documented synthetic guest email; it never reuses a shared BENCH_CUSTOMER_EMAIL identity.',
  },
  pay: {
    status: 'partial',
    reason: 'Customer/storefront path only. COD returns captured:false with no transaction. For prepaid, capture goes through the benchmark-only storefront seam POST /bench/payments/{id}/capture (capturePaymentWorkflow + mock-gateway payment provider), never admin credentials. The stock Medusa Store API has no capture endpoint, so if the seam/provider is absent pay raises a typed gap. Captured is reported only with Medusa capture evidence; gateway faults surface as failures.',
  },
  orderRead: { status: 'supported' },
  adminRead: {
    status: 'partial',
    reason: 'Allow-listed Admin API resources (orders, products, customers, payments, returns, refunds, fulfillments, ...). dashboard and auditLog have no Medusa 2.24 Admin API resource and raise a capability gap.',
  },
  adminMutate: { status: 'supported', note: 'Action allow-list; see README.' },
  adminBulkPrice: {
    status: 'supported',
    note: 'POST /admin/products/{id}/variants/batch with per-variant price updates; a product read resolves existing variant ids/prices when only a percent delta is supplied.',
  },
  adminBulkStock: {
    status: 'supported',
    note: 'POST /admin/inventory-items/location-levels/batch with explicit inventory_item_id/location_id/stocked_quantity rows (Medusa has no product-level stock write).',
  },
  adminOrdersPage: {
    status: 'supported',
    note: 'GET /admin/orders with limit/offset/order/fields and an offset cursor.',
  },
  adminExportCsv: {
    status: 'partial',
    reason: 'POST /admin/orders/export starts Medusa\'s real asynchronous export workflow and returns 202 {transaction_id}; the CSV itself is delivered by the export/notification pipeline, not in the HTTP response.',
  },
  invariants: {
    status: 'partial',
    reason: 'Needs SQL access (ctx.runSql / ctx.db.query / ctx.execFile psql). Covers the 7 methodology checks where the Medusa schema allows: stock/oversell/captures/coupon/reservations are SQL counters; ledger-vs-stock-movement and webhook recovery are declared N/A (no stock-movement ledger; recovery is gateway evidence). Must be validated at integration.',
  },
})

/* ------------------------------------------------------------------ */
/* Small utilities                                                     */
/* ------------------------------------------------------------------ */

function requireString(value, name) {
  if (typeof value !== 'string' || value.length === 0) {
    throw new CapabilityGapError('init', `${name} is required in ctx`)
  }
  return value
}

/**
 * Resolve one adapter setting from the ctx field, ctx.config, or the
 * environment. In k6/driver mode the runner supplies credentials and the
 * seeded store ids through the environment, so reading ctx.env keeps the
 * adapter usable without the harness having to know Medusa's field names.
 */
function setting(ctx, key, envNames = []) {
  for (const value of [ctx?.[key], ctx?.config?.[key]]) {
    if (value !== undefined && value !== null && value !== '') return value
  }
  const env = ctx?.env || {}
  for (const name of envNames) {
    const value = env[name]
    if (value !== undefined && value !== null && value !== '') return value
  }
  return undefined
}

function publishableKey(ctx) {
  return setting(ctx, 'publishableKey', ['MEDUSA_PUBLISHABLE_KEY', 'BENCH_PUBLISHABLE_KEY'])
}

function adminCredentials(ctx) {
  return {
    email: setting(ctx, 'adminEmail', ['MEDUSA_ADMIN_EMAIL', 'BENCH_ADMIN_EMAIL']),
    password: setting(ctx, 'adminPassword', ['MEDUSA_ADMIN_PASSWORD', 'BENCH_ADMIN_PASSWORD']),
  }
}

function staffPassword(ctx) {
  return setting(ctx, 'staffPassword', ['MEDUSA_STAFF_PASSWORD', 'BENCH_STAFF_PASSWORD'])
    || setAdminFallback(ctx)
}

function setAdminFallback(ctx) {
  const { password } = adminCredentials(ctx)
  return password
}

function customerPassword(ctx) {
  return setting(ctx, 'customerPassword', ['MEDUSA_CUSTOMER_PASSWORD', 'BENCH_CUSTOMER_PASSWORD'])
}

function encodeCursor(offset) {
  return Buffer.from(JSON.stringify({ offset }), 'utf8').toString('base64url')
}

function decodeCursor(cursor) {
  if (cursor == null) return 0
  if (typeof cursor === 'number') return cursor
  try {
    const parsed = JSON.parse(Buffer.from(String(cursor), 'base64url').toString('utf8'))
    return Number.isInteger(parsed.offset) ? parsed.offset : 0
  } catch {
    const n = Number(cursor)
    return Number.isInteger(n) ? n : 0
  }
}

function truncate(value, max = 2000) {
  const text = typeof value === 'string' ? value : JSON.stringify(value)
  if (text == null) return ''
  return text.length > max ? `${text.slice(0, max)}...[truncated]` : text
}

async function readBody(res) {
  const text = await res.text()
  if (!text) return null
  try {
    return JSON.parse(text)
  } catch {
    return text
  }
}

function errorCode(body) {
  if (!body || typeof body !== 'object') return undefined
  return body.code || body.type || body.error?.code || body.error?.type
}

function errorMessage(body) {
  if (!body) return 'empty response body'
  if (typeof body === 'string') return body
  return body.message || body.error?.message || body.error || truncate(body, 300)
}

/* ------------------------------------------------------------------ */
/* Tagged HTTP layer                                                   */
/* ------------------------------------------------------------------ */

function requestTag(ctx, spec) {
  return {
    platform: PLATFORM,
    family: spec.family || ctx.family || 'unspecified',
    operation: spec.operation,
    route: spec.route,
    step: spec.step || 'request',
  }
}

async function emitRecord(ctx, record) {
  if (typeof ctx.recordRequest === 'function') {
    await ctx.recordRequest(record)
    return
  }
  if (Array.isArray(ctx.requests)) {
    ctx.requests.push(record)
  }
}

async function request(ctx, session, spec) {
  const base = requireString(ctx.baseUrl, 'baseUrl')
  const url = new URL(spec.path, base.endsWith('/') ? base : `${base}/`)

  for (const [key, value] of Object.entries(spec.query || {})) {
    if (value !== undefined && value !== null && value !== '') {
      url.searchParams.set(key, String(value))
    }
  }

  const headers = {
    accept: 'application/json',
    'user-agent': ctx.userAgent || 'commerce-bench/1.0',
    ...(ctx.requestHeaders || {}),
    ...(spec.headers || {}),
  }
  const apiKey = publishableKey(ctx)
  if (apiKey && spec.publishable !== false) {
    headers['x-publishable-api-key'] = apiKey
  }
  if (spec.body !== undefined) {
    headers['content-type'] = 'application/json'
  }

  let usedSession = session
  if (spec.auth === 'admin') {
    // Prefer a supplied admin session (per-VU staff pool or cached admin
    // session) instead of re-authenticating on every request. Tag the login
    // itself as auth work (operation adminLogin, family auth).
    if (usedSession?.type === 'admin' && usedSession?.token) {
      // reuse the caller's admin session
    } else {
      usedSession = await ensureAdminSession(ctx, spec.staff || spec.staffIdentity || null)
    }
  }
  if (spec.auth !== 'none' && spec.auth !== 'admin' && usedSession?.token) {
    headers.authorization = `Bearer ${usedSession.token}`
  }
  if (spec.auth === 'admin' && usedSession?.token) {
    headers.authorization = `Bearer ${usedSession.token}`
  }

  const tag = requestTag(ctx, spec)
  const started = Date.now()
  const controller = new AbortController()
  const timeoutMs = spec.timeoutMs || ctx.timeoutMs || DEFAULT_TIMEOUT_MS
  const timer = setTimeout(() => controller.abort(), timeoutMs)

  let res
  try {
    res = await fetch(url, {
      method: spec.method || 'GET',
      headers,
      body: spec.body === undefined ? undefined : JSON.stringify(spec.body),
      signal: controller.signal,
      redirect: 'manual',
    })
  } finally {
    clearTimeout(timer)
  }

  const body = await readBody(res)
  const durationMs = Date.now() - started
  const record = {
    ...tag,
    method: spec.method || 'GET',
    status: res.status,
    duration_ms: durationMs,
    ...(spec.extraTag || {}),
  }

  if (ctx.recordResponseBody === true) {
    record.body = body
  }

  await emitRecord(ctx, record)

  const expected = spec.expectedStatus || [200]
  if (spec.negativeStatus?.includes(res.status)) {
    throw new ExpectedNegativeResponse(
      `${tag.operation} ${tag.route} returned expected ${res.status}: ${errorMessage(body)}`,
      { ...record, body }
    )
  }
  if (!expected.includes(res.status)) {
    throw new UnexpectedResponseError(
      `${tag.operation} ${tag.route} returned ${res.status}: ${errorMessage(body)}`,
      { ...record, body }
    )
  }

  return { status: res.status, headers: res.headers, body, record }
}

/* ------------------------------------------------------------------ */
/* Session helpers                                                     */
/* ------------------------------------------------------------------ */

function cartIdOf(ctx, session) {
  const id = session?.cartId
    || ctx?.cartId
    || ctx?.state?.cartId
    || ctx?.config?.cartId
  if (!id) {
    throw new CapabilityGapError('cartAdd', 'no cart in session/ctx; call cartAdd first or set ctx.cartId')
  }
  return id
}

/**
 * Resolve an admin/staff session for one VU.
 *
 * A per-VU staff identity (the `staff` argument from the harness staff pool or
 * ctx.staffIdentity) logs in as that seeded staff user with the shared staff
 * password. Without one, the configured admin account is used (declared
 * shared-admin limitation). Sessions are cached in ctx.state per identity
 * across dispatches for the VU so the auth cost is one login, tagged as auth
 * work, rather than a hidden login on every admin request.
 */
async function ensureAdminSession(ctx, staffIdentity = null) {
  if (ctx.adminSession?.token) return ctx.adminSession
  if (ctx.adminSession?.accessToken) return ctx.adminSession
  if (ctx.__adminSession?.token) return ctx.__adminSession
  const identity = staffIdentity || ctx.staffIdentity || ctx.state?.staffIdentity || null
  const staffEmail = identity?.email || identity?.username || null
  const state = ctx.state || ctx
  if (!state.__adminSessions || typeof state.__adminSessions !== 'object') state.__adminSessions = {}
  const key = staffEmail || '__shared_admin__'
  if (state.__adminSessions[key]?.token) return state.__adminSessions[key]

  const { email: adminEmail, password: adminPassword } = adminCredentials(ctx)
  const email = staffEmail || adminEmail
  const password = staffEmail ? staffPassword(ctx) : adminPassword
  if (!email || !password) {
    throw new CapabilityGapError(
      'adminRead',
      'admin credentials are required for Admin API access (ctx.adminEmail/adminPassword or BENCH_ADMIN_EMAIL/BENCH_ADMIN_PASSWORD; staff pool uses BENCH_STAFF_PASSWORD)',
    )
  }
  const { body } = await request(ctx, null, {
    method: 'POST',
    path: '/auth/user/emailpass',
    operation: 'adminLogin',
    family: 'auth',
    route: 'POST /auth/user/emailpass',
    step: 'authenticate_admin',
    auth: 'none',
    publishable: false,
    body: { email, password },
    expectedStatus: [200],
    negativeStatus: [400, 401, 422],
  })
  if (!body?.token) {
    throw new UnexpectedResponseError('admin login returned no token', { route: 'POST /auth/user/emailpass', status: 200 })
  }
  const session = {
    type: 'admin',
    token: body.token,
    email,
    staff: Boolean(staffEmail),
    ...(staffEmail ? { username: staffEmail } : {}),
  }
  state.__adminSessions[key] = session
  if (state !== ctx) ctx.__adminSession = session
  return session
}

/* ------------------------------------------------------------------ */
/* Lifecycle                                                           */
/* ------------------------------------------------------------------ */

export async function init(ctx) {
  requireString(ctx.baseUrl, 'baseUrl')
  if (!publishableKey(ctx)) {
    throw new CapabilityGapError('init', 'publishableKey is required for Store API calls')
  }
  const { body } = await request(ctx, null, {
    method: 'GET',
    path: '/health',
    operation: 'init',
    family: ctx.family || 'meta',
    route: 'GET /health',
    step: 'health',
    publishable: false,
    expectedStatus: [200],
  })
  return {
    platform: PLATFORM,
    adapterVersion: ADAPTER_VERSION,
    medusaVersion: ctx.medusaVersion || MEDUSA_VERSION,
    health: body,
    capabilities,
  }
}

async function runFixture(ctx, name, input) {
  if (typeof ctx.runFixture === 'function') {
    return ctx.runFixture(name, input)
  }
  if (typeof ctx.execFile === 'function') {
    const script = `${ctx.fixturesDir || './fixtures'}/${name}.sh`
    return ctx.execFile(script, [], { env: { ...ctx.fixtureEnv, ...input?.env } })
  }
  throw new CapabilityGapError(name, 'the harness must provide ctx.runFixture() or ctx.execFile() to run fixture scripts')
}

export async function seed(ctx) {
  return runFixture(ctx, 'seed', { env: ctx.fixtureEnv })
}

export async function reset(ctx) {
  return runFixture(ctx, 'reset', { env: ctx.fixtureEnv })
}

/* ------------------------------------------------------------------ */
/* Auth                                                                */
/* ------------------------------------------------------------------ */

export async function login(ctx, { user } = {}) {
  if (!user) throw new CapabilityGapError('login', 'user is required')
  const isAdmin = user.kind === 'admin' || user.role === 'admin' || user.role === 'staff' || user.staff === true
  const email = user.email || (isAdmin ? user.username : undefined)
  // Fixture identities use one shared local password; the runner exports it.
  // Staff identities use the staff password (falling back to the admin one).
  const password = user.password
    || (isAdmin
      ? (user.email || user.username ? staffPassword(ctx) : adminCredentials(ctx).password)
      : setting(ctx, 'customerPassword', ['MEDUSA_CUSTOMER_PASSWORD', 'BENCH_CUSTOMER_PASSWORD']))

  if (!email || !password) {
    throw new CapabilityGapError('login', 'user.email and user.password are required')
  }

  const path = isAdmin ? '/auth/user/emailpass' : '/auth/customer/emailpass'
  const { body } = await request(ctx, null, {
    method: 'POST',
    path,
    operation: 'login',
    family: 'auth',
    route: `POST ${path}`,
    step: isAdmin ? 'authenticate_admin' : 'authenticate_customer',
    auth: 'none',
    publishable: false,
    body: { email, password },
    negativeStatus: [400, 401, 422],
    expectedStatus: [200],
  })

  if (!body?.token) {
    throw new UnexpectedResponseError('login returned no token', { status: 200, route: `POST ${path}` })
  }

  const session = {
    type: isAdmin ? 'admin' : 'customer',
    token: body.token,
    email,
    staff: Boolean(isAdmin && (user.role === 'staff' || user.staff === true)),
    customerId: user.customerId,
    cartId: user.cartId,
  }

  if (!isAdmin && !session.customerId) {
    // /store/customers/me is the canonical way to resolve the customer for a JWT.
    const me = await request(ctx, session, {
      method: 'GET',
      path: '/store/customers/me',
      operation: 'login',
      family: 'auth',
      route: 'GET /store/customers/me',
      step: 'resolve_customer',
      auth: 'bearer',
      expectedStatus: [200],
    })
    session.customerId = me.body?.customer?.id
  }

  return session
}

/**
 * Renew a bearer session.
 *
 * Medusa's emailpass provider returns a plain JWT in this stack; there is no
 * refresh token to rotate. The honest renewal is a fresh emailpass login for
 * the same identity using the shared fixture password, which replaces the
 * token. The operation is declared `partial` for exactly that reason.
 */
export async function refresh(ctx, session) {
  if (!session || !session.email) {
    throw new CapabilityGapError('refresh', 'the session has no email identity to re-authenticate')
  }
  const isAdmin = session.type === 'admin'
  const password = isAdmin
    ? (session.staff ? staffPassword(ctx) : adminCredentials(ctx).password)
    : customerPassword(ctx)
  if (!password) {
    throw new CapabilityGapError('refresh', 'the shared fixture password is not configured for this identity')
  }
  const path = isAdmin ? '/auth/user/emailpass' : '/auth/customer/emailpass'
  const { body } = await request(ctx, null, {
    method: 'POST',
    path,
    operation: 'refresh',
    family: 'auth',
    route: `POST ${path}`,
    step: isAdmin ? 'reauthenticate_admin' : 'reauthenticate_customer',
    auth: 'none',
    publishable: false,
    body: { email: session.email, password },
    negativeStatus: [400, 401, 422],
    expectedStatus: [200],
  })
  if (!body?.token) {
    throw new UnexpectedResponseError('refresh returned no token', { status: 200, route: `POST ${path}` })
  }
  session.token = body.token
  return { ...session, refreshed: true, mode: 'reauthenticate' }
}

export async function register(ctx, { user } = {}) {
  const email = user?.email
  const password = user?.password || customerPassword(ctx)
  if (!email || !password) {
    throw new CapabilityGapError('register', 'user.email and a password are required')
  }
  const registered = await request(ctx, null, {
    method: 'POST',
    path: '/auth/customer/emailpass/register',
    operation: 'register',
    family: ctx.family || 'auth',
    route: 'POST /auth/customer/emailpass/register',
    step: 'register_identity',
    auth: 'none',
    publishable: false,
    body: { email, password },
    negativeStatus: [400, 401, 409, 422],
    expectedStatus: [200],
  })
  const token = registered.body?.token
  if (!token) {
    throw new UnexpectedResponseError('register returned no token', { status: 200, route: 'POST /auth/customer/emailpass/register' })
  }
  const session = { type: 'customer', token, email }
  const created = await request(ctx, session, {
    method: 'POST',
    path: '/store/customers',
    operation: 'register',
    family: ctx.family || 'auth',
    route: 'POST /store/customers',
    step: 'create_customer',
    auth: 'bearer',
    body: { email, first_name: user?.firstName || user?.first_name || 'Bench', last_name: user?.lastName || user?.last_name || 'Customer' },
    negativeStatus: [400, 401, 409, 422],
    expectedStatus: [200, 201],
  })
  session.customerId = created.body?.customer?.id
  return session
}

export async function forgotPassword(ctx, { user } = {}) {
  void user
  throw new CapabilityGapError(
    'forgotPassword',
    'Medusa delivers the password-reset token through a notification provider; outbound notifications are disabled in this benchmark and the token is never returned in-band',
  )
}

export async function logout(ctx, session) {
  if (!session) return { ok: true, revoked: false }
  // Medusa bearer JWTs cannot be revoked server-side. Drop them locally.
  const removed = Boolean(session.token)
  session.token = undefined
  session.cartId = undefined
  return {
    ok: true,
    revoked: false,
    discarded: removed,
    reason: 'Medusa JWT is stateless; no server-side logout endpoint for bearer tokens.',
  }
}

/* ------------------------------------------------------------------ */
/* Catalog                                                             */
/* ------------------------------------------------------------------ */

export async function catalogList(ctx, session, { cursor, limit, pageSize } = {}) {
  const offset = decodeCursor(cursor)
  const size = Number(limit || pageSize || ctx.pageSize || DEFAULT_PAGE_SIZE)
  const { body } = await request(ctx, session, {
    method: 'GET',
    path: '/store/products',
    query: { limit: size, offset, region_id: setting(ctx, 'regionId', ['MEDUSA_REGION_ID', 'BENCH_REGION_ID']) },
    operation: 'catalogList',
    family: ctx.family || 'catalog_reads',
    route: 'GET /store/products',
    step: 'list',
    auth: 'optional',
    expectedStatus: [200],
  })
  const products = body?.products || []
  const count = body?.count ?? products.length
  return {
    items: products,
    count,
    nextCursor: offset + products.length < count ? encodeCursor(offset + products.length) : null,
  }
}

export async function productDetail(ctx, session, { productId } = {}) {
  if (!productId) throw new CapabilityGapError('productDetail', 'productId is required')
  const { body } = await request(ctx, session, {
    method: 'GET',
    path: `/store/products/${encodeURIComponent(productId)}`,
    query: { region_id: setting(ctx, 'regionId', ['MEDUSA_REGION_ID', 'BENCH_REGION_ID']) },
    operation: 'productDetail',
    family: ctx.family || 'catalog_reads',
    route: 'GET /store/products/{id}',
    step: 'detail',
    expectedStatus: [200, 404],
    negativeStatus: [404],
  })
  return { product: body?.product ?? body }
}

export async function search(ctx, session, { query: q, limit, pageSize } = {}) {
  if (!q) throw new CapabilityGapError('search', 'query is required')
  const size = Number(limit || pageSize || ctx.pageSize || DEFAULT_PAGE_SIZE)

  const useSearchIndex = ctx.searchIndex === true
    || String(setting(ctx, 'searchIndex', ['MEDUSA_SEARCH_INDEX', 'BENCH_SEARCH_INDEX']) ?? '').toLowerCase() === 'true'
  if (useSearchIndex) {
    const { body } = await request(ctx, session, {
      method: 'POST',
      path: '/store/search',
      operation: 'search',
      family: ctx.family || 'catalog_reads',
      route: 'POST /store/search',
      step: 'search_index',
      body: { entity: 'product', filters: { q }, pagination: { take: size } },
      expectedStatus: [200, 400, 404],
      negativeStatus: [400, 404],
    })
    return { hits: body?.results?.[0]?.hits || [], metadata: body?.results?.[0]?.metadata, mode: 'search_index' }
  }

  const { body } = await request(ctx, session, {
    method: 'GET',
    path: '/store/products',
    query: { q, limit: size, region_id: setting(ctx, 'regionId', ['MEDUSA_REGION_ID', 'BENCH_REGION_ID']) },
    operation: 'search',
    family: ctx.family || 'catalog_reads',
    route: 'GET /store/products?q={query}',
    step: 'product_query',
    expectedStatus: [200],
  })
  return {
    hits: (body?.products || []).map((p) => ({ id: p.id, title: p.title, handle: p.handle, score: null })),
    metadata: { count: body?.count ?? body?.products?.length ?? 0, query: q },
    mode: 'product_query',
  }
}

/* ------------------------------------------------------------------ */
/* Cart                                                                */
/* ------------------------------------------------------------------ */

async function ensureCart(ctx, session) {
  const existing = session?.cartId || ctx?.cartId || ctx?.state?.cartId
  if (existing) {
    if (session) session.cartId = existing
    if (ctx?.state) ctx.state.cartId = existing
    return existing
  }
  const { body } = await request(ctx, session, {
    method: 'POST',
    path: '/store/carts',
    operation: 'cartCreate',
    family: ctx.family || 'cart',
    route: 'POST /store/carts',
    step: 'create_cart',
    auth: 'optional',
    body: {
      region_id: setting(ctx, 'regionId', ['MEDUSA_REGION_ID', 'BENCH_REGION_ID']),
      sales_channel_id: setting(ctx, 'salesChannelId', ['MEDUSA_SALES_CHANNEL_ID', 'BENCH_SALES_CHANNEL_ID']),
    },
    expectedStatus: [200],
  })
  const cart = body?.cart ?? body
  if (!cart?.id) throw new UnexpectedResponseError('cart create returned no id', { status: 200, route: 'POST /store/carts' })
  if (session) session.cartId = cart.id
  // The runner driver keeps per-VU state separately from the session handle;
  // a guest has no session object, so the cart id must also land there or the
  // next cart operation cannot address the cart.
  if (ctx?.state) ctx.state.cartId = cart.id
  return cart.id
}

async function resolveVariantId(ctx, session, input) {
  if (input.variantId) return input.variantId
  if (!input.productId) {
    throw new CapabilityGapError('cartAdd', 'productId or variantId is required')
  }
  const { product } = await productDetail(ctx, session, { productId: input.productId })
  const variants = product?.variants || []
  if (!variants.length) {
    throw new CapabilityGapError('cartAdd', `product ${input.productId} has no variant`)
  }
  // Canonical variant rule shared with Saleor: first variant by default, or the
  // explicit index. An out-of-range explicit index is an expected negative,
  // never a silent fallback to items[0]/variants[0].
  const index = input.variantIndex === undefined || input.variantIndex === null ? 0 : Number(input.variantIndex)
  if (!Number.isInteger(index) || index < 0 || index >= variants.length) {
    throw new ExpectedNegativeResponse(
      `product ${input.productId} has no variant at index ${input.variantIndex} (available: 0..${variants.length - 1})`,
      { status: 200, route: 'GET /store/products/{id}' },
      'VARIANT_NOT_FOUND',
    )
  }
  const variant = variants[index]
  if (!variant?.id) {
    throw new CapabilityGapError('cartAdd', `product ${input.productId} has no variant`)
  }
  return variant.id
}

export async function cartAdd(ctx, session, { productId, variantId, qty, quantity, variantIndex } = {}) {
  const rawQuantity = quantity !== undefined ? quantity : qty
  const quantityToAdd = rawQuantity === undefined || rawQuantity === null ? 1 : Number(rawQuantity)
  if (!Number.isInteger(quantityToAdd) || quantityToAdd < 1) {
    throw new ExpectedNegativeResponse(
      `cartAdd requires a positive integer qty, got ${JSON.stringify(rawQuantity)}`,
      { status: 400, route: 'POST /store/carts/{id}/line-items' },
      'QUANTITY_INVALID',
    )
  }
  const cartId = await ensureCart(ctx, session)
  const resolvedVariantId = await resolveVariantId(ctx, session, { productId, variantId, variantIndex })
  const { body } = await request(ctx, session, {
    method: 'POST',
    path: `/store/carts/${encodeURIComponent(cartId)}/line-items`,
    operation: 'cartAdd',
    family: ctx.family || 'cart',
    route: 'POST /store/carts/{id}/line-items',
    step: 'add_line_item',
    auth: 'optional',
    body: { variant_id: resolvedVariantId, quantity: quantityToAdd },
    expectedStatus: [200],
  })
  const cart = body?.cart ?? body
  const line = (cart?.items || []).find((i) => i.variant_id === resolvedVariantId)
  if (!line?.id) {
    throw new ExpectedNegativeResponse(
      `line item for variant ${resolvedVariantId} is not present in cart ${cartId} after add`,
      { status: 200, route: 'POST /store/carts/{id}/line-items', body },
      'LINE_NOT_ADDED',
    )
  }
  if (session) {
    session.lineId = line.id
    session.lineIds = { ...(session.lineIds || {}), [resolvedVariantId]: line.id }
  }
  if (ctx?.state && line?.id) ctx.state.lineId = line.id
  return { cartId, lineId: line.id, variantId: resolvedVariantId, quantity: quantityToAdd, cart }
}

export async function cartUpdate(ctx, session, { lineId, qty, quantity } = {}) {
  const cartId = cartIdOf(ctx, session)
  const id = lineId || session?.lineId || ctx?.state?.lineId
  if (!id) throw new CapabilityGapError('cartUpdate', 'lineId is required')
  const rawQuantity = quantity !== undefined ? quantity : qty
  const nextQuantity = Number(rawQuantity)
  if (rawQuantity === undefined || rawQuantity === null || !Number.isFinite(nextQuantity) || nextQuantity < 0) {
    throw new ExpectedNegativeResponse(
      'cartUpdate requires a numeric qty',
      { status: 400, route: 'POST /store/carts/{id}/line-items/{line_id}' },
      'QUANTITY_INVALID',
    )
  }
  const { body } = await request(ctx, session, {
    method: 'POST',
    path: `/store/carts/${encodeURIComponent(cartId)}/line-items/${encodeURIComponent(id)}`,
    operation: 'cartUpdate',
    family: ctx.family || 'cart',
    route: 'POST /store/carts/{id}/line-items/{line_id}',
    step: 'update_line_item',
    auth: 'optional',
    body: { quantity: nextQuantity },
    expectedStatus: [200, 400, 404],
    negativeStatus: [400, 404],
  })
  const cart = body?.cart ?? null
  if (Array.isArray(cart?.items) && !cart.items.some((item) => item.id === id)) {
    throw new ExpectedNegativeResponse(
      `line ${id} is not present in cart ${cartId}`,
      { status: 200, route: 'POST /store/carts/{id}/line-items/{line_id}', body },
      'LINE_NOT_FOUND',
    )
  }
  return { cartId, lineId: id, cart }
}

export async function cartRemove(ctx, session, { lineId } = {}) {
  const cartId = cartIdOf(ctx, session)
  const id = lineId || session?.lineId || ctx?.state?.lineId
  if (!id) throw new CapabilityGapError('cartRemove', 'lineId is required')
  const { body } = await request(ctx, session, {
    method: 'DELETE',
    path: `/store/carts/${encodeURIComponent(cartId)}/line-items/${encodeURIComponent(id)}`,
    operation: 'cartRemove',
    family: ctx.family || 'cart',
    route: 'DELETE /store/carts/{id}/line-items/{line_id}',
    step: 'remove_line_item',
    auth: 'optional',
    expectedStatus: [200, 404],
    negativeStatus: [404],
  })
  // Medusa's DELETE returns the removed line item with `parent` set to the
  // refetched cart. Returning that line item as `cart` would make the
  // harness/driver store a line-item id (cali_...) as the session cart id.
  const cart = body?.cart ?? body?.parent ?? null
  if (session) session.lineId = null
  if (ctx?.state) ctx.state.lineId = null
  return { cartId, lineId: id, cart }
}

export async function couponApply(ctx, session, { code } = {}) {
  if (!code) throw new CapabilityGapError('couponApply', 'code is required')
  const requestedCode = String(code)
  const appliedCode = canonicalCouponCode(requestedCode)
  const cartId = cartIdOf(ctx, session)
  const { body } = await request(ctx, session, {
    method: 'POST',
    path: `/store/carts/${encodeURIComponent(cartId)}/promotions`,
    operation: 'couponApply',
    family: ctx.family || 'cart',
    route: 'POST /store/carts/{id}/promotions',
    step: 'apply_promotion',
    auth: 'optional',
    body: { promo_codes: [appliedCode] },
    expectedStatus: [200, 400, 422],
    negativeStatus: [400, 422],
  })
  return {
    cartId,
    code: appliedCode,
    requestedCode,
    alias: appliedCode !== requestedCode,
    cart: body?.cart ?? body,
  }
}

/* ------------------------------------------------------------------ */
/* Checkout / payment                                                  */
/* ------------------------------------------------------------------ */

async function resolveAddress(ctx, session, addressId) {
  if (addressId && typeof addressId === 'object') return addressId
  if (!addressId) {
    throw new CapabilityGapError('checkout', 'addressId (or address object) is required')
  }
  // The handle manifest may carry the full address object for a handle
  // (stateFromHandleManifest -> ctx.addresses). That is the only address
  // source a guest checkout has, and it avoids an extra read for account
  // sessions too.
  const addressesFromHandles = ctx?.addresses && typeof ctx.addresses === 'object' ? ctx.addresses : null
  if (addressesFromHandles && Object.prototype.hasOwnProperty.call(addressesFromHandles, addressId)) {
    const value = addressesFromHandles[addressId]
    if (value && typeof value === 'object') return value
  }
  if (!session?.token) {
    throw new ExpectedNegativeResponse(
      `address ${addressId} is not a known handle-manifest address and no customer session can resolve it`,
      { status: 404, route: 'checkout:addressId' },
      'ADDRESS_NOT_FOUND',
    )
  }
  const { body } = await request(ctx, session, {
    method: 'GET',
    path: '/store/customers/me',
    operation: 'checkout',
    family: ctx.family || 'checkout',
    route: 'GET /store/customers/me',
    step: 'load_addresses',
    auth: 'bearer',
    expectedStatus: [200],
  })
  const addresses = body?.customer?.addresses || []
  const found = addresses.find((a) => a.id === addressId)
  if (!found) {
    throw new ExpectedNegativeResponse(`address ${addressId} not found for customer`, {
      status: 404,
      route: 'GET /store/customers/me',
    }, 'ADDRESS_NOT_FOUND')
  }
  // The Store API sets the cart's own address from these fields; a customer
  // address id is not a cart address id and makes the update 404.
  const { id: _id, customer_id: _customerId, created_at: _created, updated_at: _updated, deleted_at: _deleted, metadata: _metadata, ...address } = found
  return address
}

export async function checkout(ctx, session, { addressId, shippingMethod, email, paymentMethod, payment_method } = {}) {
  const cartId = cartIdOf(ctx, session)
  const method = String(paymentMethod || payment_method || setting(ctx, 'paymentMethod', ['MEDUSA_PAYMENT_METHOD', 'BENCH_PAYMENT_METHOD']) || 'prepaid').toLowerCase()
  if (!['prepaid', 'cod'].includes(method)) {
    throw new CapabilityGapError('checkout', `unsupported payment_method "${method}"`, { supported: ['prepaid', 'cod'] })
  }
  if (!shippingMethod) {
    throw new CapabilityGapError('checkout', 'shippingMethod (shipping option id) is required')
  }
  const address = await resolveAddress(ctx, session, addressId)

  if (session?.token) {
    await request(ctx, session, {
      method: 'POST',
      path: `/store/carts/${encodeURIComponent(cartId)}/customer`,
      operation: 'checkout',
      family: ctx.family || 'checkout',
      route: 'POST /store/carts/{id}/customer',
      step: 'attach_customer',
      auth: 'bearer',
      expectedStatus: [200],
    })
  }

  // Guest contact email: never reuse a shared BENCH_CUSTOMER_EMAIL identity
  // for a guest. An explicit email wins; a logged-in customer uses its session
  // email; a guest gets one documented synthetic address per VU state.
  let contactEmail = email || session?.email || null
  if (!contactEmail) {
    const state = ctx?.state || {}
    if (!state.guestEmail) state.guestEmail = `bench-guest-${randomUUID()}@bench.invalid`
    contactEmail = state.guestEmail
  }

  await request(ctx, session, {
    method: 'POST',
    path: `/store/carts/${encodeURIComponent(cartId)}`,
    operation: 'checkout',
    family: ctx.family || 'checkout',
    route: 'POST /store/carts/{id}',
    step: 'set_contact_and_address',
    auth: 'optional',
    body: {
      email: contactEmail,
      shipping_address: address,
      billing_address: address,
    },
    expectedStatus: [200],
  })

  await request(ctx, session, {
    method: 'POST',
    path: `/store/carts/${encodeURIComponent(cartId)}/shipping-methods`,
    operation: 'checkout',
    family: ctx.family || 'checkout',
    route: 'POST /store/carts/{id}/shipping-methods',
    step: 'set_shipping_method',
    auth: 'optional',
    body: { option_id: shippingMethod },
    expectedStatus: [200, 400],
    negativeStatus: [400],
  })

  const collection = await request(ctx, session, {
    method: 'POST',
    path: '/store/payment-collections',
    operation: 'checkout',
    family: ctx.family || 'checkout',
    route: 'POST /store/payment-collections',
    step: 'create_payment_collection',
    auth: 'optional',
    body: { cart_id: cartId },
    expectedStatus: [200],
  })
  const collectionId = collection.body?.payment_collection?.id
  if (!collectionId) {
    throw new UnexpectedResponseError('payment collection create returned no id', {
      status: 200,
      route: 'POST /store/payment-collections',
    })
  }

  const providerId = setting(ctx, 'paymentProviderId', ['MEDUSA_PAYMENT_PROVIDER', 'BENCH_PAYMENT_PROVIDER']) || 'pp_mock-gateway_gateway'
  try {
    await request(ctx, session, {
      method: 'POST',
      path: `/store/payment-collections/${encodeURIComponent(collectionId)}/payment-sessions`,
      operation: 'checkout',
      family: ctx.family || 'checkout',
      route: 'POST /store/payment-collections/{id}/payment-sessions',
      step: 'init_payment_session',
      auth: 'optional',
      body: { provider_id: providerId },
      expectedStatus: [200, 400],
      negativeStatus: [400],
    })
  } catch (error) {
    if (error instanceof ExpectedNegativeResponse) {
      throw new CapabilityGapError(
        'checkout',
        `payment provider ${providerId} is not available in this Medusa stack: ${truncate(error.message, 200)}`,
      )
    }
    throw error
  }

  const completed = await request(ctx, session, {
    method: 'POST',
    path: `/store/carts/${encodeURIComponent(cartId)}/complete`,
    operation: 'checkout',
    family: ctx.family || 'checkout',
    route: 'POST /store/carts/{id}/complete',
    step: 'complete_cart',
    auth: 'optional',
    expectedStatus: [200, 409],
    negativeStatus: [409],
  })

  const body = completed.body || {}
  const order = body.order || (body.type === 'order' ? body.order : undefined)
  if (!order?.id) {
    const reason = body.error?.message || body.error || 'cart completion did not return an order'
    if (body.type === 'cart' || body.cart) {
      throw new ExpectedNegativeResponse(`checkout failed: ${truncate(reason, 300)}`, {
        status: completed.status,
        route: 'POST /store/carts/{id}/complete',
        body,
      })
    }
    throw new UnexpectedResponseError(`checkout returned no order: ${truncate(reason, 300)}`, {
      status: completed.status,
      route: 'POST /store/carts/{id}/complete',
      body,
    })
  }

  const captured = String(order.payment_status || '').toLowerCase() === 'captured'
  const paymentState = method === 'cod'
    ? 'cash_on_delivery_pending'
    : (captured ? 'captured' : 'awaiting_capture')
  if (session) {
    session.orderId = order.id
    session.orderNumber = order.display_id ?? order.displayId ?? null
    session.paymentMethod = method
    session.paymentState = paymentState
    // The cart is completed: reusing it for the next cart operation would
    // return "Cart ... is already completed". Start fresh next time.
    session.cartId = null
    session.lineId = null
    session.lineIds = {}
  }
  if (ctx?.state) {
    ctx.state.orderId = order.id
    ctx.state.orderNumber = order.display_id ?? order.displayId ?? null
    ctx.state.paymentMethod = method
    ctx.state.paymentState = paymentState
    // Guest sessions live in ctx.state only; clear the completed cart there too.
    ctx.state.cartId = null
    ctx.state.lineId = null
  }
  const orderNumber = order.display_id ?? order.displayId ?? null
  return {
    cartId,
    orderId: order.id,
    orderNumber: orderNumber === null || orderNumber === undefined ? null : String(orderNumber),
    order,
    orderStatus: order.status ?? null,
    paymentMethod: method,
    paymentState,
    paymentCaptured: captured,
    payment: {
      method,
      captured,
      state: paymentState,
      capturedAt: captured ? (order.updated_at ?? null) : null,
    },
  }
}

function gatewayFaultInjection(providerId) {
  return String(providerId || '').includes('mock-gateway')
    ? {
        status: 'supported',
        source: 'mock-gateway',
        reason: 'the mock gateway applies its deterministic fault schedule to confirms (default 3%); a failed or timed-out confirm surfaces as a real capture failure and never marks the payment captured',
      }
    : {
        status: 'N/A',
        reason: 'the configured Medusa payment provider has no adapter-visible fault seam; the mock-gateway provider is required for fault injection',
      }
}

/**
 * Capture an order whose payment id the Store API does not expose.
 *
 * Medusa strips every `payment_collection` field path from API responses, so a
 * completed order can never hand the customer a payment id. The benchmark-only
 * seam POST /bench/orders/{id}/capture resolves the order's payment server-side
 * (query.graph, no admin credentials) and runs the official
 * capturePaymentWorkflow. It never fabricates a capture: the gateway confirm
 * must succeed before Medusa writes the capture row.
 */
async function captureViaOrderSeam(ctx, session, { orderId, orderNumber, seamToken }) {
  let seam
  try {
    seam = await request(ctx, session, {
      method: 'POST',
      path: `/bench/orders/${encodeURIComponent(orderId)}/capture`,
      headers: { 'x-bench-payment-seam': seamToken },
      operation: 'pay',
      family: ctx.family || 'checkout',
      route: 'POST /bench/orders/{id}/capture',
      step: 'capture_order_via_gateway',
      auth: 'none',
      publishable: false,
      expectedStatus: [200],
      negativeStatus: [401, 403, 404, 409, 503],
      timeoutMs: Number(setting(ctx, 'paymentTimeoutMs', ['BENCH_PAYMENT_TIMEOUT_MS']) || 30_000),
    })
  } catch (error) {
    if (error instanceof ExpectedNegativeResponse) {
      throw new CapabilityGapError(
        'pay',
        `order capture seam returned ${error.status}: ${truncate(error.body?.message || error.message, 300)}`,
        { orderId },
      )
    }
    throw error
  }
  const seamPayment = seam.body?.payment
  if (!seamPayment?.id || !seamPayment?.captured_at) {
    throw new UnexpectedResponseError(
      'order capture seam returned 200 without a captured payment; refusing to report captured',
      { status: 200, route: 'POST /bench/orders/{id}/capture', body: seam.body },
    )
  }

  // Never trust the seam's 200 alone: the order must also show Medusa's
  // captured payment status (or the captured payment row when a deployment
  // does expose it).
  const verified = await request(ctx, session, {
    method: 'GET',
    path: `/store/orders/${encodeURIComponent(orderId)}`,
    operation: 'pay',
    family: ctx.family || 'checkout',
    route: 'GET /store/orders/{id}',
    step: 'verify_capture',
    auth: 'optional',
    expectedStatus: [200],
  })
  const verifiedOrder = verified.body?.order ?? verified.body
  const verifiedPayments = verifiedOrder?.payment_collection?.payments || []
  const capturedRow = verifiedPayments.find((row) => row.captured_at && row.id === seamPayment.id)
  const paymentStatus = String(verifiedOrder?.payment_status || '').toLowerCase()
  if (!capturedRow && paymentStatus !== 'captured') {
    throw new UnexpectedResponseError(
      'order capture seam returned a captured payment but the order does not show it; refusing to report captured',
      { status: 200, route: 'GET /store/orders/{id}', body: verified.body },
    )
  }

  const alreadyCaptured = Boolean(seam.body?.already_captured)
  return {
    orderId,
    orderNumber,
    paymentMethod: 'prepaid',
    intent: true,
    paymentId: seamPayment.id,
    providerId: seamPayment.provider_id ?? null,
    captured: true,
    verified: true,
    alreadyCaptured,
    replayed: alreadyCaptured,
    createdTransaction: !alreadyCaptured,
    payment: seamPayment,
    seam: seam.body,
    paymentFaultInjection: gatewayFaultInjection(seamPayment.provider_id),
  }
}

/**
 * Customer/storefront payment path only.
 *
 *   COD      no charge, no transaction row; returns captured:false with an
 *            explicit cash_on_delivery N/A and verifies the order exists.
 *   prepaid  Capture through a benchmark-only storefront seam that runs
 *            Medusa's official capturePaymentWorkflow with the mock-gateway
 *            provider. When the Store API exposes a payment id the seam is
 *            POST /bench/payments/{id}/capture; when it does not (always, in a
 *            stock Medusa because payment_collection fields are stripped) the
 *            seam is POST /bench/orders/{id}/capture. Admin credentials are
 *            never used for a customer payment, and captured is reported only
 *            after the order shows real capture evidence.
 */
export async function pay(ctx, session, { orderId, paymentMethod, payment_method } = {}) {
  const id = orderId || session?.orderId || ctx?.state?.orderId
  if (!id) throw new CapabilityGapError('pay', 'orderId is required')
  const method = String(
    paymentMethod || payment_method || session?.paymentMethod || ctx?.state?.paymentMethod || 'prepaid',
  ).toLowerCase()
  if (!['prepaid', 'cod'].includes(method)) {
    throw new CapabilityGapError('pay', `unsupported payment_method "${method}"`, { supported: ['prepaid', 'cod'] })
  }

  const { body } = await request(ctx, session, {
    method: 'GET',
    path: `/store/orders/${encodeURIComponent(id)}`,
    operation: 'pay',
    family: ctx.family || 'checkout',
    route: 'GET /store/orders/{id}',
    step: method === 'cod' ? 'verify_cod' : 'load_order_payment',
    auth: 'optional',
    expectedStatus: [200, 404],
    negativeStatus: [404],
  })
  const order = body?.order ?? body
  if (!order || !order.id) {
    throw new ExpectedNegativeResponse(`order ${id} not found`, { status: 404, route: 'GET /store/orders/{id}/' }, 'ORDER_NOT_FOUND')
  }
  const orderNumber = order.display_id ?? order.displayId ?? null
  const payments = order?.payment_collection?.payments || []
  // Prefer an uncaptured gateway payment, then any uncaptured payment. In a
  // stock Medusa this list is always empty (payment_collection is stripped).
  const payment = payments.find((row) => !row.captured_at && String(row.provider_id || '').includes('mock-gateway'))
    || payments.find((row) => !row.captured_at)
    || payments[0]
  const providerId = payment?.provider_id ?? null
  const gatewayProvider = String(providerId || '').includes('mock-gateway')
  const paymentFaultInjection = gatewayFaultInjection(providerId)

  if (method === 'cod') {
    return {
      orderId: id,
      orderNumber: orderNumber === null || orderNumber === undefined ? null : String(orderNumber),
      paymentMethod: 'cod',
      intent: true,
      paymentId: payment?.id ?? null,
      providerId,
      captured: false,
      verified: true,
      read: true,
      replayed: false,
      createdTransaction: false,
      paymentState: 'cash_on_delivery_pending',
      naReason: 'offline_cash_on_delivery',
      'n/a': 'offline_cash_on_delivery',
      paymentFaultInjection: {
        status: 'N/A',
        reason: 'offline cash on delivery never contacts the payment gateway',
      },
    }
  }

  const capturedPayment = payments.find((row) => row.captured_at)
  if (capturedPayment) {
    return {
      orderId: id,
      orderNumber: orderNumber === null || orderNumber === undefined ? null : String(orderNumber),
      paymentMethod: method,
      intent: true,
      paymentId: capturedPayment.id,
      providerId: capturedPayment.provider_id,
      captured: true,
      verified: true,
      alreadyCaptured: true,
      replayed: true,
      createdTransaction: false,
      payment: capturedPayment,
      paymentFaultInjection,
    }
  }

  const seamToken = setting(ctx, 'paymentSeamToken', ['BENCH_PAYMENT_SEAM_TOKEN'])
  if (!payment?.id) {
    // Stock Medusa never exposes a payment id through the Store API: the API
    // layer strips every payment_collection field path. Use the order-level
    // benchmark seam instead of inventing an id or using admin credentials.
    if (!seamToken) {
      throw new CapabilityGapError(
        'pay',
        `order ${id} exposes no payment id through the Store API (Medusa strips payment_collection fields) and the benchmark capture seam token is not configured (ctx.paymentSeamToken / BENCH_PAYMENT_SEAM_TOKEN)`,
        { orderId: id },
      )
    }
    return captureViaOrderSeam(ctx, session, {
      orderId: id,
      orderNumber: orderNumber === null || orderNumber === undefined ? null : String(orderNumber),
      seamToken,
    })
  }
  if (!gatewayProvider) {
    throw new CapabilityGapError(
      'pay',
      `payment provider ${providerId || '(none)'} has no storefront capture seam: Medusa Store API has no capture endpoint and admin capture is never used for a customer payment`,
      { orderId: id, paymentId: payment.id, providerId },
    )
  }
  if (!seamToken) {
    throw new CapabilityGapError(
      'pay',
      'benchmark capture seam token is not configured (ctx.paymentSeamToken / BENCH_PAYMENT_SEAM_TOKEN)',
      { orderId: id, paymentId: payment.id },
    )
  }

  let seam
  try {
    seam = await request(ctx, session, {
      method: 'POST',
      path: `/bench/payments/${encodeURIComponent(payment.id)}/capture`,
      headers: { 'x-bench-payment-seam': seamToken },
      operation: 'pay',
      family: ctx.family || 'checkout',
      route: 'POST /bench/payments/{id}/capture',
      step: 'capture_via_gateway',
      auth: 'none',
      publishable: false,
      expectedStatus: [200],
      negativeStatus: [401, 403, 404, 503],
      timeoutMs: Number(setting(ctx, 'paymentTimeoutMs', ['BENCH_PAYMENT_TIMEOUT_MS']) || 30_000),
    })
  } catch (error) {
    if (error instanceof ExpectedNegativeResponse) {
      throw new CapabilityGapError(
        'pay',
        `benchmark capture seam returned ${error.status}: ${truncate(error.body?.message || error.message, 300)}`,
        { orderId: id, paymentId: payment.id },
      )
    }
    throw error
  }

  // Never trust the seam's 200 alone: re-read the order and require Medusa's
  // captured payment (captured_at set by the payment module after a real
  // capture row).
  const verified = await request(ctx, session, {
    method: 'GET',
    path: `/store/orders/${encodeURIComponent(id)}`,
    operation: 'pay',
    family: ctx.family || 'checkout',
    route: 'GET /store/orders/{id}',
    step: 'verify_capture',
    auth: 'optional',
    expectedStatus: [200],
  })
  const verifiedOrder = verified.body?.order ?? verified.body
  const verifiedPayments = verifiedOrder?.payment_collection?.payments || []
  const captured = verifiedPayments.find((row) => row.captured_at && row.id === payment.id)
    || verifiedPayments.find((row) => row.captured_at)
  if (!captured) {
    throw new UnexpectedResponseError(
      'capture seam returned 200 but the order shows no captured payment; refusing to report captured',
      { status: 200, route: 'POST /bench/payments/{id}/capture', body: seam.body },
    )
  }
  return {
    orderId: id,
    orderNumber: orderNumber === null || orderNumber === undefined ? null : String(orderNumber),
    paymentMethod: method,
    intent: true,
    paymentId: captured.id,
    providerId: captured.provider_id,
    captured: true,
    verified: true,
    alreadyCaptured: false,
    replayed: false,
    createdTransaction: true,
    payment: captured,
    seam: seam.body?.payment ?? seam.body,
    paymentFaultInjection,
  }
}

export async function orderRead(ctx, session, { orderId } = {}) {
  if (!orderId) throw new CapabilityGapError('orderRead', 'orderId is required')
  /* One guest-orderRead contract across adapters: a guest read is allowed only
     when the platform has a genuine guest read token/key. Medusa's Store API
     order read is a customer-bearer endpoint, so a guest gets a typed gap and
     admin credentials are never used for a customer operation. */
  if (!session || session.type !== 'customer' || !session.token) {
    throw new CapabilityGapError(
      'orderRead',
      'Medusa Store API order reads require a signed-in customer bearer token; there is no guest order token, and admin credentials are never used for a guest/customer read',
      { orderId },
    )
  }
  const { body } = await request(ctx, session, {
    method: 'GET',
    path: `/store/orders/${encodeURIComponent(orderId)}`,
    operation: 'orderRead',
    family: ctx.family || 'checkout',
    route: 'GET /store/orders/{id}',
    step: 'read_order',
    auth: 'optional',
    expectedStatus: [200, 404],
    negativeStatus: [404],
  })
  return { order: body?.order ?? body }
}

/* ------------------------------------------------------------------ */
/* Admin                                                               */
/* ------------------------------------------------------------------ */

const ADMIN_READ_RESOURCES = new Set([
  'orders',
  'products',
  'customers',
  'inventory-items',
  'promotions',
  'regions',
  'sales-channels',
  'shipping-options',
  'stock-locations',
  'price-lists',
  'payments',
  'payment-collections',
  'returns',
  'refunds',
  'fulfillments',
  'order-changes',
  'claims',
  'exchanges',
  'product-categories',
  'collections',
])

// Journeys reference these logical resources, but Medusa 2.24 has no Admin
// API route for them. Say so precisely instead of issuing a request that 404s.
const ADMIN_READ_GAPS = Object.freeze({
  dashboard: 'Medusa has no dashboard Admin API resource; the dashboard is a UI over the other endpoints',
  auditLog: 'Medusa 2.24 core has no audit-log Admin API resource',
})

export async function adminRead(ctx, session, { resource, id, query, first, staff } = {}) {
  const name = typeof resource === 'string' ? resource : resource?.name
  if (name && ADMIN_READ_GAPS[name]) {
    throw new CapabilityGapError('adminRead', ADMIN_READ_GAPS[name])
  }
  if (!name || !ADMIN_READ_RESOURCES.has(name)) {
    throw new CapabilityGapError('adminRead', `unsupported admin resource "${name}"`, { supported: [...ADMIN_READ_RESOURCES] })
  }
  const admin = session?.type === 'admin' && session?.token
    ? session
    : await ensureAdminSession(ctx, staff || ctx.staffIdentity || ctx.state?.staffIdentity || null)
  const path = id ? `/admin/${name}/${encodeURIComponent(id)}` : `/admin/${name}`
  const pageQuery = { ...(query || {}) }
  if (first !== undefined && pageQuery.limit === undefined) pageQuery.limit = first
  const { body } = await request(ctx, admin, {
    method: 'GET',
    path,
    query: pageQuery,
    operation: 'adminRead',
    family: ctx.family || 'admin',
    route: id ? `GET /admin/${name}/{id}` : `GET /admin/${name}`,
    step: 'read',
    auth: 'admin',
    expectedStatus: [200, 404],
    negativeStatus: [404],
  })
  return { resource: name, id, data: body }
}

const ADMIN_ACTIONS = Object.freeze({
  'order.cancel': { method: 'POST', route: 'POST /admin/orders/{id}/cancel', path: (id) => `/admin/orders/${encodeURIComponent(id)}/cancel` },
  'order.archive': { method: 'POST', route: 'POST /admin/orders/{id}/archive', path: (id) => `/admin/orders/${encodeURIComponent(id)}/archive` },
  'order.complete': { method: 'POST', route: 'POST /admin/orders/{id}/complete', path: (id) => `/admin/orders/${encodeURIComponent(id)}/complete` },
  'product.update': { method: 'POST', route: 'POST /admin/products/{id}', path: (id) => `/admin/products/${encodeURIComponent(id)}` },
  'product.create': { method: 'POST', route: 'POST /admin/products', path: () => '/admin/products' },
  'product.delete': { method: 'DELETE', route: 'DELETE /admin/products/{id}', path: (id) => `/admin/products/${encodeURIComponent(id)}` },
  'customer.update': { method: 'POST', route: 'POST /admin/customers/{id}', path: (id) => `/admin/customers/${encodeURIComponent(id)}` },
  'promotion.update': { method: 'POST', route: 'POST /admin/promotions/{id}', path: (id) => `/admin/promotions/${encodeURIComponent(id)}` },
})

const ADMIN_COMPOSITE_ACTIONS = Object.freeze(['order.refund', 'order.fulfill'])

async function loadAdminOrder(ctx, admin, orderId, fields) {
  const { body } = await request(ctx, admin, {
    method: 'GET',
    path: `/admin/orders/${encodeURIComponent(orderId)}`,
    query: fields ? { fields } : undefined,
    operation: 'adminMutate',
    family: ctx.family || 'admin',
    route: 'GET /admin/orders/{id}',
    step: 'load_order',
    auth: 'admin',
    expectedStatus: [200, 404],
    negativeStatus: [404],
  })
  return body?.order ?? body
}

/**
 * Refund the captured payment of an order. Medusa refunds a payment, not an
 * order, so the order is read first to resolve its payment collection.
 */
async function refundOrder(ctx, admin, orderId, payload = {}) {
  const order = await loadAdminOrder(
    ctx, admin, orderId,
    'payment_collection.payments.id,payment_collection.payments.amount,payment_collection.payments.captured_at,payment_collection.payments.currency_code',
  )
  const payments = order?.payment_collection?.payments || []
  const payment = payload.paymentId
    ? payments.find((row) => row.id === payload.paymentId)
    : (payments.find((row) => row.captured_at) || payments[0])
  if (!payment?.id) {
    throw new CapabilityGapError('adminMutate', `order ${orderId} has no payment to refund`)
  }
  const amount = Number(payload.amount ?? payment.amount)
  const { body } = await request(ctx, admin, {
    method: 'POST',
    path: `/admin/payments/${encodeURIComponent(payment.id)}/refund`,
    operation: 'adminMutate',
    family: ctx.family || 'admin',
    route: 'POST /admin/payments/{id}/refund',
    step: 'order.refund',
    auth: 'admin',
    body: { amount, ...(payload.note ? { note: payload.note } : {}) },
    expectedStatus: [200, 201, 400, 404, 409],
    negativeStatus: [400, 404, 409],
  })
  return { action: 'order.refund', targetId: orderId, paymentId: payment.id, amount, result: body }
}

/**
 * Fulfill an order. The caller may pass `items`/`locationId`; otherwise the
 * order is read and every unfulfilled line is fulfilled at its remaining
 * quantity. A missing fulfillment detail is a gap, not an assumed zero.
 */
async function fulfillOrder(ctx, admin, orderId, payload = {}) {
  let items = Array.isArray(payload.items) ? payload.items : null
  if (!items || !items.length) {
    const order = await loadAdminOrder(ctx, admin, orderId, 'items.id,items.quantity,items.detail.fulfilled_quantity')
    items = []
    for (const item of order?.items || []) {
      const fulfilled = item.detail?.fulfilled_quantity
      if (fulfilled === undefined || fulfilled === null || !Number.isFinite(Number(fulfilled))) {
        throw new CapabilityGapError('adminMutate', 'order items do not expose fulfilled_quantity; pass payload.items explicitly')
      }
      const remaining = Number(item.quantity) - Number(fulfilled)
      if (remaining > 0) items.push({ id: item.id, quantity: remaining })
    }
  }
  if (!items.length) return { action: 'order.fulfill', targetId: orderId, fulfilled: false, reason: 'no unfulfilled items' }
  const { body } = await request(ctx, admin, {
    method: 'POST',
    path: `/admin/orders/${encodeURIComponent(orderId)}/fulfillments`,
    operation: 'adminMutate',
    family: ctx.family || 'admin',
    route: 'POST /admin/orders/{id}/fulfillments',
    step: 'order.fulfill',
    auth: 'admin',
    body: { items, ...(payload.locationId ? { location_id: payload.locationId } : {}) },
    expectedStatus: [200, 201, 400, 404, 409],
    negativeStatus: [400, 404, 409],
  })
  return { action: 'order.fulfill', targetId: orderId, items, result: body }
}

export async function adminMutate(ctx, session, { action, targetId, payload, staff } = {}) {
  const supported = [...Object.keys(ADMIN_ACTIONS), ...ADMIN_COMPOSITE_ACTIONS]
  if (!supported.includes(action)) {
    throw new CapabilityGapError('adminMutate', `unsupported action "${action}"`, { supported })
  }
  if (action !== 'product.create' && !targetId) {
    throw new CapabilityGapError('adminMutate', `targetId is required for ${action}`)
  }
  const admin = session?.type === 'admin' && session?.token
    ? session
    : await ensureAdminSession(ctx, staff || ctx.staffIdentity || ctx.state?.staffIdentity || null)
  if (action === 'order.refund') return refundOrder(ctx, admin, targetId, payload || {})
  if (action === 'order.fulfill') return fulfillOrder(ctx, admin, targetId, payload || {})

  const spec = ADMIN_ACTIONS[action]
  const { body } = await request(ctx, admin, {
    method: spec.method,
    path: spec.path(targetId),
    operation: 'adminMutate',
    family: ctx.family || 'admin',
    route: spec.route,
    step: action,
    auth: 'admin',
    body: payload,
    expectedStatus: [200, 201, 400, 404, 409],
    negativeStatus: [400, 404, 409],
  })
  return { action, targetId, result: body }
}

async function adminSessionFor(ctx, session, staff) {
  if (session?.type === 'admin' && session?.token) return session
  return ensureAdminSession(ctx, staff || ctx.staffIdentity || ctx.state?.staffIdentity || null)
}

/**
 * Bulk variant price update through the real batch endpoint
 * POST /admin/products/{id}/variants/batch. Either explicit
 * `updates: [{variantId, amount}]` or a `percent`/`amount` delta resolved from
 * the current variant prices.
 */
export async function adminBulkPrice(ctx, session, { productId, updates, percent, amount, currencyCode, staff } = {}) {
  if (!productId) throw new CapabilityGapError('adminBulkPrice', 'productId is required')
  const currency = String(currencyCode || setting(ctx, 'currencyCode', ['BENCH_CURRENCY']) || 'inr').toLowerCase()
  const admin = await adminSessionFor(ctx, session, staff)

  let changes
  if (Array.isArray(updates) && updates.length) {
    changes = updates.map((entry) => ({
      id: entry.variantId || entry.id,
      prices: [{ amount: Number(entry.amount), currency_code: currency }],
    }))
  } else {
    if (percent === undefined && amount === undefined) {
      throw new CapabilityGapError('adminBulkPrice', 'updates or percent/amount is required')
    }
    const { body } = await request(ctx, admin, {
      method: 'GET',
      path: `/admin/products/${encodeURIComponent(productId)}`,
      query: { fields: 'variants.id,variants.prices.amount,variants.prices.currency_code' },
      operation: 'adminBulkPrice',
      family: ctx.family || 'admin',
      route: 'GET /admin/products/{id}',
      step: 'load_variant_prices',
      auth: 'admin',
      expectedStatus: [200, 404],
      negativeStatus: [404],
    })
    const variants = body?.product?.variants || []
    if (!variants.length) throw new CapabilityGapError('adminBulkPrice', `product ${productId} has no variants`)
    changes = variants.map((variant) => {
      const current = (variant.prices || []).find(
        (price) => String(price.currency_code).toLowerCase() === currency,
      )
      const base = Number(current?.amount ?? 0)
      const next = amount !== undefined ? Number(amount) : Math.round(base * (1 + Number(percent) / 100))
      return {
        id: variant.id,
        prices: [current?.id ? { id: current.id, amount: next } : { amount: next, currency_code: currency }],
      }
    })
  }
  if (changes.some((entry) => !entry.id || !entry.prices.every((price) => Number.isFinite(price.amount)))) {
    throw new CapabilityGapError('adminBulkPrice', 'every update needs a variant id and a finite amount')
  }
  const { body } = await request(ctx, admin, {
    method: 'POST',
    path: `/admin/products/${encodeURIComponent(productId)}/variants/batch`,
    operation: 'adminBulkPrice',
    family: ctx.family || 'admin',
    route: 'POST /admin/products/{id}/variants/batch',
    step: 'batch_update_prices',
    auth: 'admin',
    body: { update: changes },
    expectedStatus: [200, 400, 404],
    negativeStatus: [400, 404],
  })
  return { productId, updated: changes.length, result: body }
}

/**
 * Bulk stock update through POST /admin/inventory-items/location-levels/batch.
 * Medusa stock lives on inventory levels, not products, so callers pass
 * inventory item ids (or resolve them from a product read themselves).
 */
export async function adminBulkStock(ctx, session, { locationId, updates, staff } = {}) {
  if (!locationId) throw new CapabilityGapError('adminBulkStock', 'locationId is required')
  if (!Array.isArray(updates) || !updates.length) {
    throw new CapabilityGapError('adminBulkStock', 'updates: [{inventoryItemId, stockedQuantity}] is required')
  }
  const admin = await adminSessionFor(ctx, session, staff)
  const normalized = updates.map((entry) => ({
    inventory_item_id: entry.inventoryItemId || entry.inventory_item_id,
    location_id: entry.locationId || locationId,
    stocked_quantity: Number(entry.stockedQuantity ?? entry.stocked_quantity),
  }))
  if (normalized.some((entry) => !entry.inventory_item_id || !Number.isFinite(entry.stocked_quantity) || entry.stocked_quantity < 0)) {
    throw new CapabilityGapError('adminBulkStock', 'every update needs an inventory item id and a non-negative stocked quantity')
  }
  const { body } = await request(ctx, admin, {
    method: 'POST',
    path: '/admin/inventory-items/location-levels/batch',
    operation: 'adminBulkStock',
    family: ctx.family || 'admin',
    route: 'POST /admin/inventory-items/location-levels/batch',
    step: 'batch_update_levels',
    auth: 'admin',
    body: { update: normalized },
    expectedStatus: [200, 400, 404],
    negativeStatus: [400, 404],
  })
  return { locationId, updated: normalized.length, result: body }
}

/** Paginated admin order list (GET /admin/orders) with an offset cursor. */
export async function adminOrdersPage(ctx, session, { cursor, limit, pageSize, order, fields, query, staff } = {}) {
  const offset = decodeCursor(cursor)
  const size = Number(limit || pageSize || ctx.pageSize || DEFAULT_PAGE_SIZE)
  const admin = await adminSessionFor(ctx, session, staff)
  const { body } = await request(ctx, admin, {
    method: 'GET',
    path: '/admin/orders',
    query: { limit: size, offset, order, fields, ...(query || {}) },
    operation: 'adminOrdersPage',
    family: ctx.family || 'admin',
    route: 'GET /admin/orders',
    step: 'page',
    auth: 'admin',
    expectedStatus: [200],
  })
  const orders = body?.orders || []
  const count = body?.count ?? orders.length
  return {
    items: orders,
    count,
    offset,
    limit: size,
    nextCursor: offset + orders.length < count ? encodeCursor(offset + orders.length) : null,
  }
}

/**
 * CSV export: Medusa exposes POST /admin/orders/export (202) which starts an
 * asynchronous export workflow. The HTTP response carries a transaction id,
 * not CSV bytes, so this is declared partial instead of returning a fake file.
 */
export async function adminExportCsv(ctx, session, { fields, query, staff } = {}) {
  const admin = await adminSessionFor(ctx, session, staff)
  const { body } = await request(ctx, admin, {
    method: 'POST',
    path: '/admin/orders/export',
    query: { fields, ...(query || {}) },
    operation: 'adminExportCsv',
    family: ctx.family || 'admin',
    route: 'POST /admin/orders/export',
    step: 'export',
    auth: 'admin',
    expectedStatus: [202],
  })
  return {
    transactionId: body?.transaction_id,
    async: true,
    csv: null,
    note: 'Medusa exports asynchronously; poll the export transaction / notification pipeline for the CSV.',
  }
}

/* ------------------------------------------------------------------ */
/* Invariants                                                          */
/* ------------------------------------------------------------------ */

async function loadInvariantsSql(ctx) {
  if (typeof ctx.invariantsSql === 'string') return ctx.invariantsSql
  if (typeof ctx.readFile === 'function') {
    return ctx.readFile(ctx.invariantsSqlPath || new URL('./invariants.sql', import.meta.url).pathname)
  }
  throw new CapabilityGapError('invariants', 'ctx.invariantsSql or ctx.readFile() is required to load invariants.sql')
}

function normalizeInvariants(rows) {
  const out = {}
  for (const row of rows || []) {
    const key = row.metric ?? row.name ?? row.invariant
    const value = Number(row.value ?? row.count ?? row[Object.keys(row)[1]])
    if (key && Number.isFinite(value)) out[key] = value
  }
  const canonical = ['negative_stock', 'oversold_orders', 'duplicate_captures', 'coupon_reuse', 'deadlocks']
  const missing = canonical.filter((key) => !Number.isFinite(out[key]))
  if (missing.length) {
    throw new PlatformError(
      `invariants.sql did not return the canonical counter(s): ${missing.join(', ')}; refusing to report a missing counter as zero`,
      { code: 'INVARIANT_RESULT_INCOMPLETE', details: { missing } },
    )
  }
  return {
    negative_stock: out.negative_stock,
    oversold_orders: out.oversold_orders,
    oversold_units: out.oversold_units ?? null,
    duplicate_captures: out.duplicate_captures,
    coupon_reuse: out.coupon_reuse,
    orphan_active_reservations: out.orphan_active_reservations ?? null,
    deadlocks: out.deadlocks,
    paid_without_capture: out.paid_without_capture ?? null,
    refund_exceeding_capture: out.refund_exceeding_capture ?? null,
    negative_net_paid: out.negative_net_paid ?? null,
    captured_not_received_open_beyond_bound: out.captured_not_received_open_beyond_bound ?? null,
  }
}

export async function invariants(ctx) {
  const sql = await loadInvariantsSql(ctx)
  let rows

  if (typeof ctx.runSql === 'function') {
    rows = await ctx.runSql(sql)
  } else if (ctx.db && typeof ctx.db.query === 'function') {
    const result = await ctx.db.query(sql)
    rows = result.rows ?? result
  } else if (typeof ctx.execFile === 'function') {
    const stdout = await ctx.execFile('psql', ['-X', '-A', '-F', ',', '-t', '-v', 'ON_ERROR_STOP=1', '-f', '-'], {
      input: sql,
      env: { PGHOST: ctx.dbHost, PGPORT: ctx.dbPort, PGDATABASE: ctx.dbName, PGUSER: ctx.dbUser, PGPASSWORD: ctx.dbPassword },
    })
    rows = String(stdout)
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        const [metric, value] = line.split(',')
        return { metric, value }
      })
  } else {
    throw new CapabilityGapError('invariants', 'no SQL runner available (ctx.runSql, ctx.db.query or ctx.execFile)')
  }

  return normalizeInvariants(rows)
}

/* ------------------------------------------------------------------ */
/* Default export (optional convenience for harnesses)                  */
/* ------------------------------------------------------------------ */

export default {
  PLATFORM,
  ADAPTER_VERSION,
  MEDUSA_VERSION,
  capabilities,
  CapabilityGapError,
  ExpectedNegativeResponse,
  UnexpectedResponseError,
  PlatformError,
  init,
  seed,
  reset,
  login,
  refresh,
  register,
  forgotPassword,
  logout,
  catalogList,
  productDetail,
  search,
  cartAdd,
  cartUpdate,
  cartRemove,
  couponApply,
  checkout,
  pay,
  orderRead,
  adminRead,
  adminMutate,
  adminBulkPrice,
  adminBulkStock,
  adminOrdersPage,
  adminExportCsv,
  invariants,
}
