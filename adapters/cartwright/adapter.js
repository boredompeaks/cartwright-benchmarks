'use strict';

/**
 * Cartwright adapter for the commerce-bench benchmark.
 *
 * Target: Cartwright 0.1.0 (Django 6.1 / DRF commerce API). The adapter owns
 * every platform-specific detail: JWT + session-cookie authentication, the
 * session cart, the checkout/guest-order split, the local fake payment provider
 * and the SQL invariant probes.
 *
 * Zero npm dependencies: Node >= 20 built-ins only.
 *
 * The module exports the operations from docs/ADAPTER-CONTRACT.md. When run as
 * a CLI it also exposes the fixture entry points used by fixtures/*.sh:
 *
 *   node adapter.js seed
 *   node adapter.js snapshot
 *   node adapter.js reset
 *   node adapter.js invariants
 *   node adapter.js ping
 *   node adapter.js capabilities
 *
 * Every HTTP request is tagged with { platform, family, operation, route, step }.
 * Tags are forwarded to ctx.tag()/ctx.tags when the harness provides them and
 * are always attached to the request as the `x-commerce-bench-tags` header
 * (base64url-encoded JSON).
 *
 * The API surface is the v1 mount only (/api/v1/{store,account,admin,webhooks}/
 * plus /health/). Cartwright 0.1.0 removed the legacy /api/ mount, so a
 * CARTWRIGHT_API_MOUNT other than v1 fails fast as a configuration error.
 */
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const https = require('node:https');
const crypto = require('node:crypto');
const { execFile, spawn } = require('node:child_process');
const { URL, pathToFileURL } = require('node:url');

const PLATFORM = 'cartwright';
const ADAPTER_VERSION = '1.2.0';
const CONTRACT_VERSION = 'commerce-bench/1';
const CARTWRIGHT_VERSION = '0.1.0';
const CARTWRIGHT_COMMIT = '6668a35b6c29d76542b5b7f183f6b84d90624ad2';
const MAX_RESPONSE_BYTES = 32 * 1024 * 1024;
const USER_AGENT = `commerce-bench-adapter/${PLATFORM}/${ADAPTER_VERSION}`;

const CAPABILITIES_PATH = path.join(__dirname, 'capabilities.json');
const INVARIANTS_SQL_PATH = path.join(__dirname, 'invariants.sql');

/**
 * Public fixture constant shared with fixtures/bench_fake_payment.py.
 * It is NOT a secret and MUST never be used outside the local benchmark:
 * it only makes the deterministic fake provider id/signature reproducible from
 * both the Python provider and this JavaScript client.
 */
const FAKE_PAYMENT_KEY = 'commerce-bench-fake-payment-v1';

/**
 * Canonical dataset for this benchmark generation (mirrors socket.json).
 *
 * `dataset.yaml` is owned by the benchmark core; this adapter keeps the same
 * canonical numbers so it can seed and validate without depending on the core
 * file's current revision. Every count is overridable through the BENCH_* env
 * names documented in README.md / .env.example; ctx.dataset overrides win for
 * harness calls.
 */
const CANONICAL_DATASET = Object.freeze({
  seed: 42,
  categories: 50,
  products: 2000,
  hotProducts: 200,
  variantsPerProduct: 5,
  productImages: 1,
  coldStock: 1000000,
  hotStock: 100000,
  customers: 5000,
  addressesPerCustomer: 2,
  staffIdentities: 64,
  customerPoolSize: 512,
  productPoolSize: 1000,
  coupons: 102,
  couponsActive: 100,
  couponsExpired: 2,
  couponOnce: 10,
  couponPercent: 80,
  couponFixed: 10,
  historicalOrders: 50000,
  shippingMethods: 3,
  taxClasses: 2,
});

const DEFAULT_CONFIG = Object.freeze({
  apiUrl: 'http://127.0.0.1:8000',
  mount: 'v1',
  staffUsername: '',
  staffPassword: '',
  staffTotpSecret: '',
  customerUsername: '',
  customerPassword: '',
  guestEmail: '',
  shippingMethod: '',
  couponCode: '',
  productId: '',
  paymentMethod: 'prepaid',
  paymentFaultRate: 0,
  paymentFaultSeed: 0,
  address: null,
  timeoutMs: 30000,
  maxRetries: 0,
  mockGatewayUrl: '',
  gatewayTimeoutMs: 10000,
  databaseUrl: '',
  snapshotDir: path.join(__dirname, 'fixtures', '.snapshot'),
  composeDir: __dirname,
  cartwrightVersion: CARTWRIGHT_VERSION,
  cartwrightCommit: CARTWRIGHT_COMMIT,
});

/* ------------------------------------------------------------------------- */
/* Errors                                                                    */
/* ------------------------------------------------------------------------- */

class BenchAdapterError extends Error {
  constructor(code, message, details = {}, cause = undefined) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = this.constructor.name;
    this.code = code;
    this.details = details;
    this.platform = PLATFORM;
    if (cause !== undefined) this.cause = cause;
  }

  toJSON() {
    return {
      name: this.name,
      platform: PLATFORM,
      code: this.code,
      message: this.message,
      details: this.details,
      stack: typeof this.stack === 'string' ? this.stack : null,
      cause: this.cause
        ? (this.cause instanceof Error
          ? { name: this.cause.name, message: this.cause.message, stack: this.cause.stack || null }
          : String(this.cause))
        : null,
    };
  }
}

class ConfigurationError extends BenchAdapterError {
  constructor(message, details, cause) {
    super('CONFIGURATION_ERROR', message, details, cause);
  }
}

class CapabilityGapError extends BenchAdapterError {
  constructor(operation, reason, details = {}, cause) {
    super('CAPABILITY_GAP', `${operation} is not supported by the Cartwright adapter: ${reason}`, {
      operation,
      reason,
      ...details,
    }, cause);
    this.operation = operation;
    this.reason = reason;
    this.expected = true;
  }
}

class PlatformError extends BenchAdapterError {
  constructor(code, message, details = {}, cause) {
    super(code, message, details, cause);
    this.expected = false;
  }
}

/** A business-rule rejection the harness should count separately from errors. */
class ExpectedNegativeError extends PlatformError {
  constructor(code, message, details = {}, cause) {
    super(code, message, details, cause);
    this.name = 'ExpectedNegativeError';
    this.expected = true;
  }
}

class AuthError extends PlatformError {
  constructor(code, message, details = {}, cause) {
    super(code, message, details, cause);
    this.name = 'AuthError';
  }
}

class ThrottledError extends ExpectedNegativeError {
  constructor(message, details = {}, cause) {
    super('THROTTLED', message, details, cause);
    this.name = 'ThrottledError';
  }
}

class TransportError extends BenchAdapterError {
  constructor(code, message, details = {}, cause) {
    super(code, message, details, cause);
  }
}

/* ------------------------------------------------------------------------- */
/* Configuration and small helpers                                           */
/* ------------------------------------------------------------------------- */

function pruneUndefined(object) {
  return Object.fromEntries(Object.entries(object).filter(([, value]) => value !== undefined));
}

function toBoolean(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  if (typeof value === 'boolean') return value;
  return !['0', 'false', 'no', 'off'].includes(String(value).toLowerCase());
}

function parseJsonEnv(raw, name) {
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    throw new ConfigurationError(`${name} must be valid JSON`);
  }
}

function resolveConfig(ctx = {}) {
  const env = ctx.env || process.env;
  const fromEnv = pruneUndefined({
    apiUrl: env.CARTWRIGHT_API_URL,
    mount: env.CARTWRIGHT_API_MOUNT,
    staffUsername: env.CARTWRIGHT_STAFF_USERNAME,
    staffPassword: env.CARTWRIGHT_STAFF_PASSWORD,
    staffTotpSecret: env.CARTWRIGHT_STAFF_TOTP_SECRET,
    customerUsername: env.CARTWRIGHT_CUSTOMER_USERNAME,
    customerPassword: env.CARTWRIGHT_CUSTOMER_PASSWORD,
    guestEmail: env.CARTWRIGHT_GUEST_EMAIL,
    shippingMethod: env.CARTWRIGHT_SHIPPING_METHOD,
    couponCode: env.CARTWRIGHT_COUPON_CODE,
    productId: env.CARTWRIGHT_PRODUCT_ID,
    paymentMethod: env.CARTWRIGHT_PAYMENT_METHOD,
    paymentFaultRate: env.BENCH_PAYMENT_FAULT_RATE,
    paymentFaultSeed: env.BENCH_PAYMENT_FAULT_SEED,
    timeoutMs: env.CARTWRIGHT_TIMEOUT_MS,
    maxRetries: env.CARTWRIGHT_MAX_RETRIES,
    mockGatewayUrl: env.MOCK_GATEWAY_URL,
    gatewayTimeoutMs: env.MOCK_GATEWAY_TIMEOUT_MS,
    databaseUrl: env.CARTWRIGHT_DATABASE_URL,
    snapshotDir: env.CARTWRIGHT_SNAPSHOT_DIR,
    composeDir: env.CARTWRIGHT_COMPOSE_DIR,
    cartwrightVersion: env.CARTWRIGHT_VERSION,
    cartwrightCommit: env.CARTWRIGHT_COMMIT,
  });
  if (env.CARTWRIGHT_ADDRESS_JSON) fromEnv.address = parseJsonEnv(env.CARTWRIGHT_ADDRESS_JSON, 'CARTWRIGHT_ADDRESS_JSON');

  const config = { ...DEFAULT_CONFIG, ...fromEnv, ...pruneUndefined(ctx.config || {}) };
  config.mount = String(config.mount || 'v1').toLowerCase();
  if (config.mount !== 'v1') {
    // Cartwright 0.1.0 removed the legacy /api/ mount; every route below is
    // the /api/v1/... surface from backend/config/urls.py.
    throw new ConfigurationError(
      `CARTWRIGHT_API_MOUNT=${config.mount} is not supported: Cartwright 0.1.0 serves only the /api/v1/ mount (legacy /api/ was removed)`,
      { mount: config.mount },
    );
  }
  config.timeoutMs = Number(config.timeoutMs) || DEFAULT_CONFIG.timeoutMs;
  config.maxRetries = Number(config.maxRetries) || 0;
  config.apiUrl = String(config.apiUrl).replace(/\/+$/, '');
  for (const key of ['snapshotDir', 'composeDir']) {
    if (config[key] && !path.isAbsolute(config[key])) config[key] = path.resolve(__dirname, config[key]);
  }

  try {
    // Fails fast on a malformed target.
    // eslint-disable-next-line no-new
    new URL(config.apiUrl);
  } catch {
    throw new ConfigurationError(`CARTWRIGHT_API_URL is not a valid URL: ${config.apiUrl}`);
  }
  return config;
}

function requireConfig(config, keys, purpose) {
  const missing = keys.filter((key) => !config[key]);
  if (missing.length) {
    throw new ConfigurationError(`Missing configuration for ${purpose}: ${missing.join(', ')}`, {
      missing,
    });
  }
}

function canonicalDataset(overrides = {}) {
  const dataset = { ...CANONICAL_DATASET };
  for (const [key, value] of Object.entries(overrides || {})) {
    if (value !== undefined && value !== null && key in CANONICAL_DATASET) {
      dataset[key] = Number(value);
    }
  }
  return dataset;
}

function makeLogger(ctx = {}) {
  const logger = ctx.logger || console;
  const write = (level, message, fields) => {
    const suffix = fields && Object.keys(fields).length ? ` ${JSON.stringify(fields)}` : '';
    if (typeof logger[level] === 'function') logger[level](`[cartwright] ${message}${suffix}`);
    else if (typeof logger.log === 'function') logger.log(`[cartwright] ${message}${suffix}`);
  };
  return {
    debug: (message, fields) => write('debug', message, fields),
    info: (message, fields) => write('info', message, fields),
    warn: (message, fields) => write('warn', message, fields),
    error: (message, fields) => write('error', message, fields),
  };
}

function pad(value, width = 5) {
  return String(value).padStart(width, '0');
}

function execFileAsync(file, args, options = {}) {
  return new Promise((resolve, reject) => {
    execFile(
      file,
      args,
      { timeout: options.timeout || 3600000, maxBuffer: 64 * 1024 * 1024, ...options },
      (error, stdout, stderr) => {
        if (error) {
          reject(Object.assign(error, { stdout, stderr }));
          return;
        }
        resolve({ stdout, stderr });
      },
    );
  });
}

function execFileWithInput(file, args, { input = '', env, timeout = 600000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { env: env || process.env, stdio: ['pipe', 'pipe', 'pipe'] });
    const out = [];
    const err = [];
    const timer = setTimeout(() => child.kill('SIGKILL'), timeout);
    child.stdout.on('data', (data) => out.push(data));
    child.stderr.on('data', (data) => err.push(data));
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      const stdout = Buffer.concat(out).toString('utf8');
      const stderr = Buffer.concat(err).toString('utf8');
      if (code !== 0) {
        reject(Object.assign(new Error(`${file} exited with ${code}`), { code, stdout, stderr }));
        return;
      }
      resolve({ stdout, stderr });
    });
    child.stdin.end(input);
  });
}

/* ------------------------------------------------------------------------- */
/* Tagging                                                                   */
/* ------------------------------------------------------------------------- */

function tagRequest(ctx, fields) {
  const record = { platform: PLATFORM, ...fields };
  // The harness may run the same operation under an interference family
  // (for example checkout_hot reuses checkout). Setup traffic keeps its own
  // family so fixture requests are not mixed into workload metrics, and auth
  // work (login/refresh/logout) always stays tagged family=auth as its own
  // operation rather than being hidden inside another workload family.
  if (ctx && ctx.family && record.family !== 'setup' && record.family !== 'auth') {
    record.family = ctx.family;
  }
  for (const key of ['family', 'operation', 'route', 'step']) {
    if (!record[key]) {
      throw new ConfigurationError(`HTTP request is missing the "${key}" tag`, { tags: record });
    }
  }
  if (ctx && typeof ctx.tag === 'function') {
    try {
      ctx.tag(record);
    } catch {
      /* tagging must never break a request */
    }
  } else if (ctx && ctx.tags && typeof ctx.tags.add === 'function') {
    try {
      ctx.tags.add(record);
    } catch {
      /* ignore */
    }
  }
  return record;
}

function encodeTags(tags) {
  return Buffer.from(JSON.stringify(tags), 'utf8').toString('base64url');
}

/* ------------------------------------------------------------------------- */
/* HTTP                                                                      */
/* ------------------------------------------------------------------------- */

const httpAgent = new http.Agent({ keepAlive: true, maxSockets: 256 });
const httpsAgent = new https.Agent({ keepAlive: true, maxSockets: 256 });

function absorbSetCookie(session, setCookie) {
  if (!session || !session.cookies) return;
  const list = Array.isArray(setCookie) ? setCookie : setCookie ? [setCookie] : [];
  for (const raw of list) {
    const first = String(raw).split(';')[0];
    const index = first.indexOf('=');
    if (index < 0) continue;
    const name = first.slice(0, index).trim();
    const value = first.slice(index + 1).trim();
    if (!name) continue;
    const expired = /(?:^|;)\s*max-age=0\b/i.test(String(raw)) || value === '';
    if (expired) delete session.cookies[name];
    else session.cookies[name] = value;
    if (name === 'csrftoken') session.csrf = expired ? '' : value;
    if (name === 'refresh_token') session.refresh = expired ? '' : value;
    if (name === 'sessionid') session.sessionId = expired ? '' : value;
  }
}

function cookieHeader(session) {
  if (!session || !session.cookies) return '';
  return Object.entries(session.cookies).map(([name, value]) => `${name}=${value}`).join('; ');
}

async function rawHttpRequest(config, ctx, options) {
  const {
    method = 'GET',
    url,
    headers = {},
    body,
    tags,
    session,
    includeAuth = true,
    timeoutMs = config.timeoutMs,
  } = options;
  if (!tags) throw new ConfigurationError('httpRequest requires tags');

  const target = new URL(url);
  const transport = target.protocol === 'https:' ? https : http;
  const agent = target.protocol === 'https:' ? httpsAgent : httpAgent;
  const payload =
    body === undefined || body === null
      ? null
      : Buffer.isBuffer(body)
        ? body
        : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));

  const requestHeaders = {
    'user-agent': USER_AGENT,
    accept: 'application/json',
    'x-commerce-bench-platform': PLATFORM,
    'x-commerce-bench-operation': String(tags.operation),
    'x-commerce-bench-tags': encodeTags(tags),
    ...headers,
  };
  const cookies = cookieHeader(session);
  if (cookies && !requestHeaders.cookie) requestHeaders.cookie = cookies;
  if (includeAuth && session && session.access && !requestHeaders.authorization) {
    requestHeaders.authorization = `Bearer ${session.access}`;
  }
  if (
    session &&
    session.csrf &&
    !['GET', 'HEAD', 'OPTIONS'].includes(String(method).toUpperCase()) &&
    !requestHeaders['x-csrftoken']
  ) {
    requestHeaders['x-csrftoken'] = session.csrf;
  }
  if (payload) requestHeaders['content-length'] = String(payload.length);

  return new Promise((resolve, reject) => {
    const startedAt = process.hrtime.bigint();
    const request = transport.request(
      {
        protocol: target.protocol,
        hostname: target.hostname,
        port: target.port || undefined,
        path: `${target.pathname}${target.search}`,
        method,
        headers: requestHeaders,
        agent,
      },
      (response) => {
        const chunks = [];
        let size = 0;
        response.on('data', (data) => {
          size += data.length;
          if (size > MAX_RESPONSE_BYTES) {
            request.destroy(new Error(`response exceeded ${MAX_RESPONSE_BYTES} bytes`));
            return;
          }
          chunks.push(data);
        });
        response.on('end', () => {
          const durationMs = Number(process.hrtime.bigint() - startedAt) / 1e6;
          absorbSetCookie(session, response.headers['set-cookie']);
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = text ? JSON.parse(text) : null;
          } catch {
            json = null;
          }
          const result = {
            status: response.statusCode,
            headers: response.headers,
            body: text,
            json,
            durationMs,
            tags,
          };
          if (ctx && typeof ctx.onResponse === 'function') {
            try {
              ctx.onResponse({ ...tags, status: result.status, durationMs, bytes: size });
            } catch {
              /* hooks must never break a request */
            }
          }
          resolve(result);
        });
      },
    );

    request.setTimeout(timeoutMs, () => {
      request.destroy(new Error(`request timed out after ${timeoutMs}ms`));
    });
    request.on('error', (error) => {
      const durationMs = Number(process.hrtime.bigint() - startedAt) / 1e6;
      reject(
        new TransportError('TRANSPORT_ERROR', `Cartwright request failed: ${error.message}`, {
          tags,
          durationMs,
          cause: error.message,
        }, error),
      );
    });
    if (payload) request.write(payload);
    request.end();
  });
}

/**
 * One HTTP request, no hidden auth retry.
 *
 * The shared contract is one attempt with no transparent 401 refresh/replay:
 * a replayed mutation whose first attempt actually succeeded could duplicate
 * carts or orders, and the extra refresh request would be auth cost hidden
 * inside another operation on only some platforms. Callers that want a fresh
 * access token invoke the explicit `refresh` operation (tagged family=auth,
 * operation=refresh); the request then runs again only if the caller chooses.
 */
async function httpRequest(config, ctx, options) {
  return rawHttpRequest(config, ctx, options);
}

/** JSON request helper: sets Content-Type for object bodies. */
function httpJson(config, ctx, options) {
  const headers = { ...(options.headers || {}) };
  let body = options.body;
  if (body !== undefined && body !== null && typeof body !== 'string' && !Buffer.isBuffer(body)) {
    if (!headers['content-type']) headers['content-type'] = 'application/json';
    body = JSON.stringify(body);
  }
  return httpRequest(config, ctx, { ...options, headers, body });
}

/* ------------------------------------------------------------------------- */
/* Mounts                                                                    */
/* ------------------------------------------------------------------------- */

function mounts(config) {
  if (config.mount !== 'v1') {
    throw new ConfigurationError(`unsupported Cartwright API mount: ${config.mount}`);
  }
  return {
    account: '/api/v1/account',
    products: '/api/v1/store/products',
    cart: '/api/v1/store/cart',
    orders: '/api/v1/store/orders',
    admin: '/api/v1/admin',
    config: '/api/v1/store/config',
    shipping: '/api/v1/store/shipping',
  };
}

/* ------------------------------------------------------------------------- */
/* TOTP (RFC 6238, the same parameters as backend/common/totp.py)             */
/* ------------------------------------------------------------------------- */

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

function base32Decode(secret) {
  const clean = String(secret || '').replace(/=+$/, '').replace(/\s+/g, '').toUpperCase();
  let bits = 0;
  let value = 0;
  const out = [];
  for (const char of clean) {
    const index = BASE32_ALPHABET.indexOf(char);
    if (index < 0) continue;
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

function hotp(secret, counter) {
  const message = Buffer.alloc(8);
  message.writeBigUInt64BE(BigInt(counter));
  const digest = crypto.createHmac('sha1', base32Decode(secret)).update(message).digest();
  const offset = digest[digest.length - 1] & 0x0f;
  const code = (digest.readUInt32BE(offset) & 0x7fffffff) % 1000000;
  return String(code).padStart(6, '0');
}

function totpCode(secret, at = Date.now()) {
  return hotp(secret, Math.floor(at / 1000 / 30));
}

/* ------------------------------------------------------------------------- */
/* Deterministic local fake payment provider                                 */
/* ------------------------------------------------------------------------- */

function fakeSignature(message) {
  return crypto.createHmac('sha256', FAKE_PAYMENT_KEY).update(message).digest('hex');
}

function fakePaymentId(gatewayOrderId, amountMinor, currency) {
  const base = `pay_bench_${gatewayOrderId}_${amountMinor}_${String(currency).toUpperCase()}`;
  // 8 hex chars keeps even the longest signed fault-token suffix inside the
  // 100-character razorpay_payment_id column; mirrored by
  // fixtures/bench_fake_payment.py.
  return `${base}_${fakeSignature(`payment:${base}`).slice(0, 8)}`;
}

function fakePaymentSignature(gatewayOrderId, paymentId) {
  return fakeSignature(`payment-signature:${gatewayOrderId}|${paymentId}`);
}

/* ------------------------------------------------------------------------- */
/* Shared mock payment gateway (docs/GATEWAY-CONTRACT.md)                    */
/* ------------------------------------------------------------------------- */

/**
 * Adapter-mediated gateway client.
 *
 * Cartwright's provider seam is the local fake provider; rather than teaching
 * that Python module to speak the shared gateway protocol, the adapter calls
 * the gateway for the benchmark payment intent/confirm and passes the resulting
 * references into the Cartwright payment/verify call as X-Bench-Gateway-*
 * headers (ignored by the platform, recorded in the result). This fallback is
 * declared in socket.json under payment.fallback. When MOCK_GATEWAY_URL is not
 * configured the adapter keeps the existing fake-provider-only behaviour.
 */
function mockGatewayConfig(config) {
  const url = String(config.mockGatewayUrl || '').trim().replace(/\/+$/, '');
  if (!url) return null;
  return { url, timeoutMs: Number(config.gatewayTimeoutMs) || 10000 };
}

async function mockGatewayRequest(config, ctx, { method, pathname, body, step }) {
  const gateway = mockGatewayConfig(config);
  const response = await httpJson(config, ctx, {
    method,
    url: `${gateway.url}${pathname}`,
    body,
    timeoutMs: gateway.timeoutMs,
    tags: tagRequest(ctx, {
      family: 'checkout',
      operation: 'pay',
      route: `${method} ${pathname}`,
      step,
    }),
  });
  return response;
}

async function mockGatewayCapture(config, ctx, { orderRef, amountMinor, currency }) {
  const gateway = mockGatewayConfig(config);
  if (!gateway) return { status: 'na', reason: 'MOCK_GATEWAY_URL is not configured' };
  const intentKey = `bench-intent-${orderRef}`;
  const intent = await mockGatewayRequest(config, ctx, {
    method: 'POST',
    pathname: '/v1/intents',
    step: 'gatewayIntent',
    body: {
      amount_minor: amountMinor,
      currency,
      order_ref: orderRef,
      idempotency_key: intentKey,
    },
  });
  if (![200, 201].includes(intent.status)) {
    throw new PlatformError('GATEWAY_INTENT_FAILED', `mock gateway intent returned HTTP ${intent.status}`, {
      status: intent.status,
      body: intent.json,
      orderRef,
    });
  }
  const intentId = intent.json && intent.json.id;
  if (!intentId) {
    throw new PlatformError('GATEWAY_INTENT_FAILED', 'mock gateway intent response carried no id', {
      body: intent.json,
      orderRef,
    });
  }
  const confirmKey = `bench-confirm-${orderRef}`;
  const confirm = await mockGatewayRequest(config, ctx, {
    method: 'POST',
    pathname: `/v1/intents/${encodeURIComponent(intentId)}/confirm`,
    step: 'gatewayConfirm',
    body: { idempotency_key: confirmKey, payment_ref: orderRef },
  });
  if (![200, 201, 409].includes(confirm.status)) {
    throw new PlatformError('GATEWAY_CONFIRM_FAILED', `mock gateway confirm returned HTTP ${confirm.status}`, {
      status: confirm.status,
      body: confirm.json,
      intentId,
      orderRef,
    });
  }
  const result = {
    status: 'ok',
    intentId,
    paymentId: (confirm.json && confirm.json.payment_id) || null,
    intentStatus: (intent.json && intent.json.status) || null,
    confirmStatus: (confirm.json && confirm.json.status) || null,
    duplicate: Boolean(confirm.json && confirm.json.duplicate),
    amountMinor,
    currency,
    orderRef,
    latencyMs: intent.durationMs + confirm.durationMs,
  };
  const runDir = ctx.env && ctx.env.BENCH_RUN_DIR;
  if (runDir) {
    try {
      fs.mkdirSync(runDir, { recursive: true });
      fs.appendFileSync(
        path.join(runDir, 'gateway-payments.jsonl'),
        `${JSON.stringify({ ts: new Date().toISOString(), ...result })}\n`,
      );
    } catch {
      /* evidence must never change the payment outcome */
    }
  }
  return result;
}

/**
 * Payment fault injection. The plan is built by the shared harness module so
 * the adapter, the state machine and the fake provider agree on the token.
 * node adapter.js is CommonJS; the harness module is ESM, so load it lazily.
 */
const PAYMENT_STATES_MODULE_URL = pathToFileURL(
  path.join(__dirname, '..', '..', 'harness', 'src', 'payment-states.js'),
).href;
let paymentStatesModulePromise = null;

function loadPaymentStatesModule() {
  if (!paymentStatesModulePromise) paymentStatesModulePromise = import(PAYMENT_STATES_MODULE_URL);
  return paymentStatesModulePromise;
}

/**
 * Cartwright exposes a /webhooks/ URL mount, but the adapter contract documents
 * no client-callable payment-webhook delivery endpoint and the benchmark
 * configures no webhook integration. Record the gap instead of inventing one.
 */
const PAYMENT_WEBHOOK_DELIVERY = Object.freeze({
  status: 'n/a',
  reason: 'Cartwright has a /webhooks/ mount but no documented client-callable payment-webhook delivery endpoint; the payment verify path is exercised instead.',
});

function normalizePaymentFaultSeed(value) {
  if (value === undefined || value === null || value === '') return 0;
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : String(value);
}

function paymentFaultSettings(config) {
  const rate = Number(config.paymentFaultRate);
  return {
    rate: Number.isFinite(rate) ? Math.min(1, Math.max(0, rate)) : 0,
    seed: normalizePaymentFaultSeed(config.paymentFaultSeed),
  };
}

async function paymentFaultPlanFor(config, gatewayOrderId) {
  const { rate, seed } = paymentFaultSettings(config);
  if (rate <= 0) return null;
  if (typeof gatewayOrderId !== 'string' || !gatewayOrderId.startsWith('order_bench_')) return null;
  const { buildPaymentFaultPlan, parseFaultToken } = await loadPaymentStatesModule();
  const existing = parseFaultToken(gatewayOrderId);
  if (existing) {
    // A retried intent can return the gateway id we already tokenised. Rebuild
    // the same plan instead of appending a second token.
    if (!existing.valid) {
      throw new ConfigurationError('gateway order id carries an invalid bench payment fault token');
    }
    return buildPaymentFaultPlan({ seed, orderId: existing.base, rate, scenario: existing.scenario });
  }
  return buildPaymentFaultPlan({ seed, orderId: gatewayOrderId, rate });
}

function paymentFaultMetadata(plan, paymentId = null) {
  if (!plan) return undefined;
  return {
    scenario: plan.scenario,
    planHash: plan.planHash,
    token: plan.token,
    tokenLocation: 'gateway_payment_id',
    seed: plan.seed,
    rate: plan.rate,
    orderId: plan.orderId,
    // Cartwright binds verify to orders_order.razorpay_order_id, so the
    // gateway ORDER id stays clean; the signed token rides the gateway PAYMENT
    // id suffix and is stored as orders_order.razorpay_payment_id (the oracle's
    // order_gateway_payment_id mapping). Legacy plans may carry a tokenized
    // gatewayOrderId, which is reported separately as planGatewayOrderId.
    gatewayOrderId: plan.orderId,
    gatewayPaymentId: paymentId || plan.gatewayOrderId,
    planGatewayOrderId: plan.gatewayOrderId,
    expectedProviderState: plan.expected.providerState,
    expectedClientState: plan.expected.clientState,
    expectedOrderPaymentStatus: plan.expected.orderPaymentStatus,
    webhookDelivery: { ...PAYMENT_WEBHOOK_DELIVERY },
  };
}

function withPaymentFaultPlan(result, plan, paymentId = null) {
  const paymentFaultPlan = paymentFaultMetadata(plan, paymentId);
  return paymentFaultPlan ? { ...result, paymentFaultPlan } : result;
}

function withPaymentFaultDetails(details, plan, paymentId = null) {
  const paymentFaultPlan = paymentFaultMetadata(plan, paymentId);
  return paymentFaultPlan ? { ...details, paymentFaultPlan } : details;
}

/* ------------------------------------------------------------------------- */
/* Payment fault evidence                                                    */
/* ------------------------------------------------------------------------- */

const MAX_FAULT_EVIDENCE_BYTES = 8192;

function boundText(value, maxLength) {
  if (value === undefined || value === null) return null;
  const text = String(value);
  return text.length <= maxLength ? text : `${text.slice(0, maxLength - 1)}…`;
}

function sqlstateFromError(error) {
  const details = error && error.details;
  const candidates = [
    error && error.sqlstate,
    details && details.sqlstate,
    details && details.sqlState,
    error && error.code,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && /^[0-9A-Z]{5}$/.test(candidate)) return candidate;
  }
  return null;
}

function providerStateFromBody(body) {
  if (!body || typeof body !== 'object') return 'unknown';
  for (const key of ['provider_status', 'payment_status', 'status', 'state']) {
    const value = body[key];
    if (typeof value === 'string' && value) return value;
  }
  return 'unknown';
}

function paymentDispatchId(ctx, session, orderId) {
  const explicit = ctx.dispatchId || (ctx.run && ctx.run.dispatchId);
  if (explicit) return String(explicit);
  const runId = (ctx.run && ctx.run.runId) || 'local';
  const iteration = ctx.run && ctx.run.iteration !== undefined ? ctx.run.iteration : 'na';
  const sessionId = (session && session.id) || 'nosession';
  return [runId, iteration, sessionId, 'pay', orderId].join(':');
}

function boundedEvidenceLine(record, maxBytes = MAX_FAULT_EVIDENCE_BYTES) {
  let line = JSON.stringify(record);
  if (Buffer.byteLength(line) <= maxBytes) return line;
  const copy = JSON.parse(line);
  copy.observed.stack = boundText(copy.observed.stack, 1000);
  copy.observed.message = boundText(copy.observed.message, 300);
  line = JSON.stringify(copy);
  if (Buffer.byteLength(line) <= maxBytes) return line;
  copy.observed.stack = null;
  return JSON.stringify(copy);
}

async function recordPaymentFaultEvidence({
  ctx, session, orderId, gatewayOrderId, gatewayPaymentId, plan, observed,
}) {
  if (!plan || plan.scenario === 'none') return null;
  const runDir = ctx.env && ctx.env.BENCH_RUN_DIR;
  if (!runDir) return null;
  const { classifyFaultEvidence } = await loadPaymentStatesModule();
  const classification = classifyFaultEvidence({ plan, observed });
  const record = {
    ts: new Date().toISOString(),
    dispatchId: paymentDispatchId(ctx, session, orderId),
    orderId: orderId === undefined ? null : orderId,
    // The gateway order id is clean (the backend binds verify to it); the
    // signed fault token is on the gateway payment id suffix.
    gatewayOrderId: gatewayOrderId || plan.orderId,
    gatewayPaymentId: gatewayPaymentId || null,
    scenario: plan.scenario,
    planHash: plan.planHash,
    expected: {
      providerState: plan.expected.providerState,
      clientState: plan.expected.clientState,
    },
    observed: {
      outcome: observed.outcome,
      status: observed.status === undefined ? null : observed.status,
      errorName: observed.errorName || null,
      message: boundText(observed.message, 500),
      sqlstate: observed.sqlstate || null,
      providerState: observed.providerState || 'unknown',
      stack: boundText(observed.stack, 4096),
    },
    match: classification.match,
    classification: classification.classification,
  };
  const line = boundedEvidenceLine(record);
  try {
    fs.mkdirSync(runDir, { recursive: true });
    fs.appendFileSync(path.join(runDir, 'faults.jsonl'), `${line}\n`);
  } catch (error) {
    if (ctx.logger && typeof ctx.logger.warn === 'function') {
      ctx.logger.warn('payment fault evidence write failed', { message: error.message });
    }
  }
  return record;
}

async function recordPaymentFaultError({
  ctx, session, orderId, gatewayOrderId, gatewayPaymentId, plan, error, status,
}) {
  return recordPaymentFaultEvidence({
    ctx,
    session,
    orderId,
    gatewayOrderId,
    gatewayPaymentId,
    plan,
    observed: {
      outcome: 'error',
      status: status !== undefined ? status : (error && error.details && error.details.status),
      errorName: error && error.name,
      message: error && error.message,
      sqlstate: sqlstateFromError(error),
      providerState: providerStateFromBody(error && error.details && error.details.body),
      stack: error && error.stack,
    },
  });
}

async function recordPaymentFaultSuccess({
  ctx, session, orderId, gatewayOrderId, gatewayPaymentId, plan, status, providerState = 'captured', body,
}) {
  return recordPaymentFaultEvidence({
    ctx,
    session,
    orderId,
    gatewayOrderId,
    gatewayPaymentId,
    plan,
    observed: {
      outcome: 'success',
      status,
      errorName: null,
      message: null,
      sqlstate: null,
      providerState: providerState || providerStateFromBody(body),
      stack: null,
    },
  });
}

/* ------------------------------------------------------------------------- */
/* Sessions                                                                  */
/* ------------------------------------------------------------------------- */

function newSession(kind = 'guest') {
  return {
    platform: PLATFORM,
    id: crypto.randomBytes(6).toString('hex'),
    kind,
    username: '',
    userId: null,
    access: '',
    refresh: '',
    csrf: '',
    sessionId: '',
    cookies: {},
    authenticated: false,
    bootstrapped: false,
    cartId: null,
    cartItemId: null,
    addressId: null,
    orderId: null,
    orderNumber: null,
    guestToken: null,
    checkoutSeq: 0,
    createdAt: Date.now(),
  };
}

/**
 * Per-dispatch session storage.
 *
 * The adapter module is loaded once per driver process, so a module-level
 * session would leak cart, order and token state across iterations and VUs
 * (and let a staff login overwrite the customer cart). Sessions live in the
 * ctx.state handle the harness/driver creates for one dispatch instead,
 * keyed by role so customer and staff sessions stay separate. When a ctx has
 * no state object, a WeakMap keyed by that same per-dispatch ctx provides the
 * same lifetime: entries can never be observed by another dispatch.
 */
const dispatchSessions = new WeakMap();

function sessionStore(ctx) {
  if (ctx && ctx.state && typeof ctx.state === 'object') return ctx.state;
  if (!ctx || (typeof ctx !== 'object' && typeof ctx !== 'function')) return null;
  let store = dispatchSessions.get(ctx);
  if (!store) {
    store = {};
    dispatchSessions.set(ctx, store);
  }
  return store;
}

function storedSession(ctx, kind) {
  const store = sessionStore(ctx);
  const sessions = store && store.sessions;
  return sessions && sessions[kind] ? sessions[kind] : null;
}

function rememberSession(ctx, kind, session) {
  const store = sessionStore(ctx);
  if (store) {
    if (!store.sessions) store.sessions = {};
    store.sessions[kind] = session;
  }
  return session;
}

/**
 * Return the caller's session, or this dispatch's session for `kind`.
 * Nothing is shared between dispatches; a caller that wants continuity must
 * pass the session handle returned by a previous operation.
 */
function ensureSession(ctx, session, kind = 'guest') {
  if (session) return session;
  const existing = storedSession(ctx, kind);
  if (existing) return existing;
  return rememberSession(ctx, kind, newSession(kind));
}

function userSpec(config, user, kind) {
  const spec = typeof user === 'string' ? { username: user } : user || {};
  const wantsStaff =
    kind === 'staff' ||
    spec.role === 'admin' ||
    spec.role === 'staff' ||
    spec.admin === true;
  if (wantsStaff) {
    return {
      kind: 'staff',
      username: spec.username || spec.login || spec.email || config.staffUsername,
      password: spec.password || config.staffPassword,
      totpSecret: spec.totpSecret || spec.totp_secret || config.staffTotpSecret,
      access: spec.access || '',
      refresh: spec.refresh || '',
    };
  }
  return {
    kind: 'customer',
    username: spec.username || spec.login || spec.email || config.customerUsername,
    password: spec.password || config.customerPassword,
    totpSecret: '',
    access: spec.access || '',
    refresh: spec.refresh || '',
  };
}

async function bootstrap(config, ctx, session, { family, operation, step = 'bootstrap' }) {
  if (session.bootstrapped) return;
  const m = mounts(config);
  const response = await httpRequest(config, ctx, {
    method: 'GET',
    url: `${config.apiUrl}${m.cart}/`,
    session,
    headers: session.access ? { authorization: `Bearer ${session.access}` } : {},
    tags: tagRequest(ctx, {
      family,
      operation,
      route: `GET ${m.cart}/`,
      step,
    }),
  });
  if (response.status !== 200) {
    if (response.status === 429) throw new ThrottledError('Cartwright throttled the cart bootstrap', { status: 429 });
    throw new PlatformError('BOOTSTRAP_FAILED', `Cartwright cart bootstrap returned HTTP ${response.status}`, {
      status: response.status,
    });
  }
  session.bootstrapped = true;
}

/* ------------------------------------------------------------------------- */
/* Lifecycle / fixtures                                                      */
/* ------------------------------------------------------------------------- */

async function runFixtureScript(ctx, script, extraEnv = {}) {
  const name = String(script).replace(/\.sh$/, '');
  if (ctx && typeof ctx.runFixture === 'function') {
    try {
      const result = await ctx.runFixture(name, {
        env: { ...(ctx.env || {}), ...extraEnv },
      });
      return {
        script,
        via: 'ctx.runFixture',
        ...(result && typeof result === 'object' ? result : { output: result }),
      };
    } catch (error) {
      throw new PlatformError(
        'FIXTURE_FAILED',
        `${script} failed: ${(error && (error.stderr || error.message)) || String(error)}`,
        { script, exitCode: error && error.code },
        error,
      );
    }
  }
  const config = resolveConfig(ctx);
  const env = { ...process.env, ...(ctx.env || {}), ...extraEnv, CARTWRIGHT_COMPOSE_DIR: config.composeDir };
  const scriptPath = path.join(__dirname, 'fixtures', script);
  if (!fs.existsSync(scriptPath)) throw new CapabilityGapError(script, 'fixture script is missing');
  try {
    const { stdout, stderr } = await execFileAsync('bash', [scriptPath], { env, timeout: 3600000 });
    return { script, stdout: stdout.trim(), stderr: stderr.trim() };
  } catch (error) {
    throw new PlatformError(
      'FIXTURE_FAILED',
      `${script} failed: ${error.stderr || error.message}`,
      { script, exitCode: error.code },
      error,
    );
  }
}

async function seed(ctx = {}) {
  return runFixtureScript(ctx, 'seed.sh');
}

async function reset(ctx = {}) {
  return runFixtureScript(ctx, 'reset.sh');
}

async function snapshot(ctx = {}) {
  return runFixtureScript(ctx, 'snapshot.sh');
}

function loadCapabilities() {
  return JSON.parse(fs.readFileSync(CAPABILITIES_PATH, 'utf8'));
}

/* ------------------------------------------------------------------------- */
/* init                                                                      */
/* ------------------------------------------------------------------------- */

async function init(ctx = {}) {
  const config = resolveConfig(ctx);
  const session = ensureSession(ctx, ctx.session);
  const probe = async (pathname, operation, step) => {
    const response = await httpRequest(config, ctx, {
      method: 'GET',
      url: `${config.apiUrl}${pathname}`,
      session,
      tags: tagRequest(ctx, { family: 'setup', operation, route: `GET ${pathname}`, step }),
    });
    return response;
  };

  const health = await probe('/health/', 'init', 'health');
  if (health.status !== 200) {
    // /health/ is 503 while any check is degraded (for example the outbox
    // heartbeat before the worker's first drain). Only a broken database is
    // fatal here; the degraded payload is reported to the caller.
    const checks = (health.json && health.json.checks) || {};
    if (checks.database === false || health.json === null) {
      throw new PlatformError('HEALTH_FAILED', `Cartwright /health/ returned HTTP ${health.status}`, {
        status: health.status,
        body: health.json,
      });
    }
  }

  const m = mounts(config);
  const settingsResponse = await probe(`${m.config}/`, 'init', 'storeConfig');
  if (settingsResponse.status !== 200) {
    throw new PlatformError(
      'CONFIG_FAILED',
      `Cartwright store config returned HTTP ${settingsResponse.status}`,
      { status: settingsResponse.status },
    );
  }

  const catalog = await probe(`${m.products}/?page=1`, 'init', 'catalog');
  if (catalog.status !== 200) {
    throw new PlatformError(
      'CATALOG_FAILED',
      `Cartwright product list returned HTTP ${catalog.status}`,
      { status: catalog.status },
    );
  }

  const capabilities = loadCapabilities();
  const required = ctx.requiredOperations || [];
  for (const operation of required) {
    const entry = capabilities.operations[operation];
    const status = String((entry && entry.status) || '').toLowerCase();
    if (!entry || ['na', 'n/a', 'unsupported', 'gap', 'not_supported'].includes(status)) {
      throw new CapabilityGapError(
        operation,
        (entry && entry.reason) || 'operation is not declared in capabilities.json',
      );
    }
  }

  return {
    platform: PLATFORM,
    adapterVersion: ADAPTER_VERSION,
    contractVersion: CONTRACT_VERSION,
    cartwrightVersion: config.cartwrightVersion,
    cartwrightCommit: config.cartwrightCommit,
    apiUrl: config.apiUrl,
    mount: config.mount,
    health: health.json,
    storeConfig: settingsResponse.json,
    catalogueCount: catalog.json && catalog.json.count,
    topology: {
      app: 'django-gunicorn',
      database: 'postgresql',
      cache: 'redis',
      worker: 'celery',
      beat: 'celery',
    },
    capabilities: Object.fromEntries(
      Object.entries(capabilities.operations).map(([key, value]) => [key, value.status]),
    ),
  };
}

/* ------------------------------------------------------------------------- */
/* Auth                                                                      */
/* ------------------------------------------------------------------------- */

async function login(ctx = {}, { user } = {}) {
  const config = resolveConfig(ctx);
  const spec = userSpec(config, user, 'customer');
  if (!spec.username && !spec.access) {
    throw new ConfigurationError(
      'Login requires a username (CARTWRIGHT_CUSTOMER_USERNAME / CARTWRIGHT_STAFF_USERNAME) or a pre-provisioned access token',
    );
  }
  const session = newSession(spec.kind);
  session.username = spec.username;
  if (spec.access) {
    session.access = spec.access;
    session.refresh = spec.refresh || '';
    session.authenticated = true;
    session.kind = spec.kind;
    return session;
  }
  if (!spec.password) {
    throw new ConfigurationError(
      `Login for ${spec.kind} requires a password (env or user.password)`,
    );
  }
  if (spec.kind === 'staff' && !spec.totpSecret) {
    throw new ConfigurationError(
      'Staff login requires the per-identity TOTP secret (handles staffPool entry or a pre-provisioned access token); refusing a password-only staff login',
      { username: spec.username, kind: spec.kind },
    );
  }

  await bootstrap(config, ctx, session, { family: 'auth', operation: 'login' });

  const m = mounts(config);
  const staff = spec.kind === 'staff';
  const body = { username: spec.username, password: spec.password };
  if (staff && spec.totpSecret) body.totp = totpCode(spec.totpSecret);

  const response = await httpJson(config, ctx, {
    method: 'POST',
    url: `${config.apiUrl}${m.account}/${staff ? 'login' : 'storefront/login'}/`,
    session,
    body,
    tags: tagRequest(ctx, {
      family: 'auth',
      operation: 'login',
      route: `POST ${m.account}/${staff ? 'login' : 'storefront/login'}/`,
      step: 'request',
    }),
  });

  if (response.status === 200) {
    session.access = (response.json && response.json.access) || '';
    session.refresh = session.refresh || '';
    session.authenticated = Boolean(session.access);
    session.userId = response.json && response.json.user ? response.json.user.id : null;
    session.email = (response.json && response.json.user && response.json.user.email) || '';
    session.cartId = response.json && response.json.cart_id ? response.json.cart_id : null;
    return session;
  }
  if (response.status === 429) {
    throw new ThrottledError('Cartwright throttled the login', { status: 429 });
  }
  if ([400, 401, 403].includes(response.status)) {
    throw new AuthError(`HTTP_${response.status}`, `Cartwright rejected the login (HTTP ${response.status})`, {
      status: response.status,
      body: response.json,
    });
  }
  throw new PlatformError('LOGIN_FAILED', `Cartwright login returned HTTP ${response.status}`, {
    status: response.status,
  });
}

async function logout(ctx = {}, session) {
  const config = resolveConfig(ctx);
  const s = ensureSession(ctx, session);
  const m = mounts(config);
  const response = await httpJson(config, ctx, {
    method: 'POST',
    url: `${config.apiUrl}${m.account}/logout/`,
    session: s,
    body: {},
    tags: tagRequest(ctx, {
      family: 'auth',
      operation: 'logout',
      route: `POST ${m.account}/logout/`,
      step: 'request',
    }),
  });
  if (response.status === 200) {
    s.access = '';
    s.refresh = '';
    s.authenticated = false;
    return { loggedOut: true };
  }
  if (response.status === 429) throw new ThrottledError('Cartwright throttled the logout', { status: 429 });
  if ([400, 401, 403].includes(response.status)) {
    s.access = '';
    s.authenticated = false;
    return { loggedOut: false, status: response.status, body: response.json };
  }
  throw new PlatformError('LOGOUT_FAILED', `Cartwright logout returned HTTP ${response.status}`, {
    status: response.status,
  });
}

async function refresh(ctx = {}, session) {
  const config = resolveConfig(ctx);
  const s = ensureSession(ctx, session);
  if (s._refreshPromise) return s._refreshPromise;
  s._refreshPromise = (async () => {
    const m = mounts(config);
    const response = await httpJson(config, ctx, {
      method: 'POST',
      url: `${config.apiUrl}${m.account}/token/refresh/`,
      session: s,
      includeAuth: false,
      body: {},
      tags: tagRequest(ctx, {
        family: 'auth',
        operation: 'refresh',
        route: `POST ${m.account}/token/refresh/`,
        step: 'request',
      }),
    });
    if (response.status === 200) {
      s.access = (response.json && response.json.access) || s.access;
      s.authenticated = Boolean(s.access);
      return { refreshed: true, accessExpiresAt: null };
    }
    if (response.status === 429) throw new ThrottledError('Cartwright throttled the refresh', { status: 429 });
    if ([400, 401, 403].includes(response.status)) {
      s.access = '';
      s.authenticated = false;
      throw new AuthError(`HTTP_${response.status}`, 'Cartwright rejected the refresh token', {
        status: response.status,
        body: response.json,
      });
    }
    throw new PlatformError('REFRESH_FAILED', `Cartwright refresh returned HTTP ${response.status}`, {
      status: response.status,
    });
  })().finally(() => {
    delete s._refreshPromise;
  });
  return s._refreshPromise;
}

async function register(ctx = {}, { user } = {}) {
  const config = resolveConfig(ctx);
  const session = ensureSession(ctx, ctx.session);
  await bootstrap(config, ctx, session, { family: 'auth', operation: 'register' });
  const m = mounts(config);
  const nonce = crypto.randomBytes(8).toString('hex');
  const spec = user || {};
  const body = {
    username: spec.username || `bench-reg-${nonce}`,
    email: spec.email || `bench-reg-${nonce}@example.invalid`,
    // Passes the default Django validators (length, common-password,
    // numeric, and not similar to the username/email) without being a real
    // credential.
    password: spec.password || `Pw-${crypto.randomBytes(9).toString('base64url')}-9A!`,
  };
  const response = await httpJson(config, ctx, {
    method: 'POST',
    url: `${config.apiUrl}${m.account}/register/`,
    session,
    body,
    tags: tagRequest(ctx, {
      family: 'auth',
      operation: 'register',
      route: `POST ${m.account}/register/`,
      step: 'request',
    }),
  });
  if (response.status === 201) return { registered: true, user: response.json && response.json.user };
  if (response.status === 429) throw new ThrottledError('Cartwright throttled registration', { status: 429 });
  if ([400, 403, 503].includes(response.status)) {
    throw new ExpectedNegativeError(`HTTP_${response.status}`, `Cartwright refused the registration (HTTP ${response.status})`, {
      status: response.status,
      body: response.json,
    });
  }
  throw new PlatformError('REGISTER_FAILED', `Cartwright registration returned HTTP ${response.status}`, {
    status: response.status,
  });
}

async function forgotPassword(ctx = {}, { email } = {}) {
  const config = resolveConfig(ctx);
  const session = ensureSession(ctx, ctx.session);
  const target = String(email || session.email || '').trim();
  if (!target) {
    throw new ConfigurationError(
      'forgotPassword requires the customer email from the operation argument or a signed-in session; refusing a default address',
    );
  }
  await bootstrap(config, ctx, session, { family: 'auth', operation: 'forgotPassword' });
  const m = mounts(config);
  const response = await httpJson(config, ctx, {
    method: 'POST',
    url: `${config.apiUrl}${m.account}/password-reset/`,
    session,
    body: { email: target },
    tags: tagRequest(ctx, {
      family: 'auth',
      operation: 'forgotPassword',
      route: `POST ${m.account}/password-reset/`,
      step: 'request',
    }),
  });
  if (response.status === 200) {
    // The reset link is delivered through the notification outbox; the token
    // is deliberately never returned in-band.
    return { accepted: true, delivered: false };
  }
  if (response.status === 429) throw new ThrottledError('Cartwright throttled the reset request', { status: 429 });
  if (response.status === 503) {
    throw new ExpectedNegativeError('EMAIL_UNAVAILABLE', 'Cartwright could not enqueue the reset email', {
      status: 503,
    });
  }
  throw new PlatformError('FORGOT_PASSWORD_FAILED', `Cartwright password reset returned HTTP ${response.status}`, {
    status: response.status,
  });
}

/* ------------------------------------------------------------------------- */
/* Catalogue                                                                 */
/* ------------------------------------------------------------------------- */

function canonicalSlug(productId) {
  const raw = String(productId === undefined || productId === null ? '' : productId).trim();
  if (/^\d+$/.test(raw)) return `bench-product-${pad(raw)}`;
  return raw.replace(/^\/+|\/+$/g, '');
}

function normalizeProduct(product) {
  if (!product) return null;
  return {
    id: product.id,
    slug: product.slug,
    name: product.name,
    description: product.description,
    price: product.price,
    stock: product.stock,
    inStock: product.in_stock,
    category: product.category,
    image: product.image,
    variantCount: product.variant_count,
    variants: (product.variants || []).map((variant) => ({
      id: variant.id,
      name: variant.name,
      sku: variant.sku,
      price: variant.price,
      stock: variant.stock,
      isActive: variant.is_active,
      position: variant.position,
    })),
  };
}

async function resolveProduct(config, ctx, session, productId, { family = 'catalog_reads', operation = 'productDetail' } = {}) {
  const m = mounts(config);
  const slug = canonicalSlug(productId);
  if (!slug) throw new ConfigurationError('productId is required');
  const response = await httpRequest(config, ctx, {
    method: 'GET',
    url: `${config.apiUrl}${m.products}/${encodeURIComponent(slug)}/`,
    session,
    tags: tagRequest(ctx, {
      family,
      operation,
      route: `GET ${m.products}/{slug}/`,
      step: 'resolveProduct',
    }),
  });
  if (response.status === 200) {
    return response.json;
  }
  if (response.status === 404) {
    throw new ExpectedNegativeError('PRODUCT_NOT_FOUND', `Cartwright has no product ${slug}`, {
      productId,
      slug,
    });
  }
  if (response.status === 429) throw new ThrottledError('Cartwright throttled the product read', { status: 429 });
  throw new PlatformError('PRODUCT_READ_FAILED', `Cartwright product read returned HTTP ${response.status}`, {
    status: response.status,
  });
}

async function catalogList(ctx = {}, session, { cursor, page: pageArg, pageSize, page_size } = {}) {
  const config = resolveConfig(ctx);
  const s = ensureSession(ctx, session);
  const m = mounts(config);
  const cursorPage = Number(cursor);
  const requestedPage = Number(pageArg);
  const page = (Number.isInteger(cursorPage) && cursorPage > 0
    ? cursorPage
    : (Number.isInteger(requestedPage) && requestedPage > 0 ? requestedPage : 1));
  const size = Number(pageSize || page_size);
  const sizeQuery = Number.isInteger(size) && size > 0 ? `&page_size=${Math.min(size, 100)}` : '';
  const response = await httpRequest(config, ctx, {
    method: 'GET',
    url: `${config.apiUrl}${m.products}/?page=${page}${sizeQuery}`,
    session: s,
    tags: tagRequest(ctx, {
      family: 'catalog_reads',
      operation: 'catalogList',
      route: `GET ${m.products}/`,
      step: 'list',
    }),
  });
  if (response.status === 200) {
    const body = response.json || {};
    return {
      items: (body.results || []).map(normalizeProduct),
      count: body.count,
      totalPages: body.total_pages,
      page,
      pageSize: sizeQuery ? Math.min(size, 100) : (body.results || []).length || null,
      nextCursor: body.next_page ? (body.current_page || page) + 1 : null,
    };
  }
  if (response.status === 429) throw new ThrottledError('Cartwright throttled the catalogue', { status: 429 });
  throw new PlatformError('CATALOG_LIST_FAILED', `Cartwright product list returned HTTP ${response.status}`, {
    status: response.status,
  });
}

async function productDetail(ctx = {}, session, { productId } = {}) {
  const config = resolveConfig(ctx);
  const product = await resolveProduct(config, ctx, ensureSession(ctx, session), productId);
  return normalizeProduct(product);
}

async function search(ctx = {}, session, { query } = {}) {
  const config = resolveConfig(ctx);
  const term = query === undefined || query === null ? '' : String(query).trim();
  if (!term) {
    throw new ConfigurationError('search requires a non-empty query; refusing a hidden default search term');
  }
  const s = ensureSession(ctx, session);
  const m = mounts(config);
  const response = await httpRequest(config, ctx, {
    method: 'GET',
    url: `${config.apiUrl}${m.products}/?search=${encodeURIComponent(term)}&page=1`,
    session: s,
    tags: tagRequest(ctx, {
      family: 'catalog_reads',
      operation: 'search',
      route: `GET ${m.products}/?search=`,
      step: 'search',
    }),
  });
  if (response.status === 200) {
    const body = response.json || {};
    return {
      query: term,
      items: (body.results || []).map(normalizeProduct),
      count: body.count,
    };
  }
  if (response.status === 429) throw new ThrottledError('Cartwright throttled the search', { status: 429 });
  throw new PlatformError('SEARCH_FAILED', `Cartwright search returned HTTP ${response.status}`, {
    status: response.status,
  });
}

/* ------------------------------------------------------------------------- */
/* Cart                                                                      */
/* ------------------------------------------------------------------------- */

function normalizeCart(cart) {
  if (!cart) return null;
  return {
    id: cart.id,
    couponCode: cart.coupon_code || null,
    items: (cart.items || []).map((item) => ({
      id: item.id,
      lineId: item.id,
      quantity: item.quantity,
      variant: item.variant,
      product: item.product
        ? {
          id: item.product.id,
          name: item.product.name,
          slug: item.product.slug,
          price: item.product.price,
        }
        : null,
    })),
  };
}

function rememberCart(session, cart) {
  const normalized = normalizeCart(cart);
  if (!normalized) return normalized;
  session.cartId = normalized.id;
  // No implicit "first line" default: cart operations must address an
  // explicit lineId from the caller (the harness reads it from this result).
  return normalized;
}

async function cartAdd(ctx = {}, session, { productId, qty } = {}) {
  const config = resolveConfig(ctx);
  const s = ensureSession(ctx, session);
  await bootstrap(config, ctx, s, { family: 'cart', operation: 'cartAdd' });
  const product = await resolveProduct(config, ctx, s, productId, {
    family: 'cart',
    operation: 'cartAdd',
  });
  // Shared cart-add resolution rule: the first active variant in catalogue
  // order (position, id) — Cartwright's Small variant for every seeded product.
  const variant = (product.variants || []).find((item) => item.is_active !== false) || null;
  if (!variant) {
    throw new ExpectedNegativeError(
      'VARIANT_UNAVAILABLE',
      `Cartwright product ${product.slug || productId} has no active variant to add`,
      { productId, slug: product.slug },
    );
  }
  const m = mounts(config);
  const body = { product_id: product.id, quantity: qty === undefined ? 1 : qty, variant_id: variant.id };

  const response = await httpJson(config, ctx, {
    method: 'POST',
    url: `${config.apiUrl}${m.cart}/`,
    session: s,
    body,
    tags: tagRequest(ctx, {
      family: 'cart',
      operation: 'cartAdd',
      route: `POST ${m.cart}/`,
      step: 'add',
    }),
  });
  if ([200, 201].includes(response.status)) {
    const cart = rememberCart(s, response.json);
    return cart;
  }
  if (response.status === 429) throw new ThrottledError('Cartwright throttled the cart add', { status: 429 });
  if ([400, 404, 409].includes(response.status)) {
    throw new ExpectedNegativeError(`HTTP_${response.status}`, `Cartwright refused the cart add (HTTP ${response.status})`, {
      status: response.status,
      body: response.json,
    });
  }
  throw new PlatformError('CART_ADD_FAILED', `Cartwright cart add returned HTTP ${response.status}`, {
    status: response.status,
  });
}

async function cartUpdate(ctx = {}, session, { lineId, qty } = {}) {
  const config = resolveConfig(ctx);
  const s = ensureSession(ctx, session);
  if (lineId === undefined || lineId === null || lineId === '') {
    throw new ConfigurationError(
      'cartUpdate requires an explicit lineId; refusing to guess a default cart line',
    );
  }
  const itemId = lineId;
  const m = mounts(config);
  const response = await httpJson(config, ctx, {
    method: 'PATCH',
    url: `${config.apiUrl}${m.cart}/${encodeURIComponent(itemId)}/`,
    session: s,
    body: { quantity: qty === undefined ? 1 : qty },
    tags: tagRequest(ctx, {
      family: 'cart',
      operation: 'cartUpdate',
      route: `PATCH ${m.cart}/{item_id}/`,
      step: 'update',
    }),
  });
  if (response.status === 200) return rememberCart(s, response.json);
  if (response.status === 429) throw new ThrottledError('Cartwright throttled the cart update', { status: 429 });
  if ([400, 404].includes(response.status)) {
    throw new ExpectedNegativeError(`HTTP_${response.status}`, response.status === 404
      ? `Cartwright has no cart line ${itemId} in this session's cart`
      : `Cartwright refused the cart update (HTTP ${response.status})`, {
      status: response.status,
      body: response.json,
      lineId: itemId,
    });
  }
  throw new PlatformError('CART_UPDATE_FAILED', `Cartwright cart update returned HTTP ${response.status}`, {
    status: response.status,
  });
}

async function cartRemove(ctx = {}, session, { lineId } = {}) {
  const config = resolveConfig(ctx);
  const s = ensureSession(ctx, session);
  if (lineId === undefined || lineId === null || lineId === '') {
    throw new ConfigurationError(
      'cartRemove requires an explicit lineId; refusing to guess a default cart line',
    );
  }
  const itemId = lineId;
  const m = mounts(config);
  const response = await httpRequest(config, ctx, {
    method: 'DELETE',
    url: `${config.apiUrl}${m.cart}/${encodeURIComponent(itemId)}/`,
    session: s,
    tags: tagRequest(ctx, {
      family: 'cart',
      operation: 'cartRemove',
      route: `DELETE ${m.cart}/{item_id}/`,
      step: 'remove',
    }),
  });
  if (response.status === 200) {
    return rememberCart(s, response.json);
  }
  if (response.status === 429) throw new ThrottledError('Cartwright throttled the cart remove', { status: 429 });
  if ([400, 404].includes(response.status)) {
    throw new ExpectedNegativeError(`HTTP_${response.status}`, response.status === 404
      ? `Cartwright has no cart line ${itemId} in this session's cart`
      : `Cartwright refused the cart remove (HTTP ${response.status})`, {
      status: response.status,
      body: response.json,
      lineId: itemId,
    });
  }
  throw new PlatformError('CART_REMOVE_FAILED', `Cartwright cart remove returned HTTP ${response.status}`, {
    status: response.status,
  });
}

async function couponApply(ctx = {}, session, { code } = {}) {
  const config = resolveConfig(ctx);
  const s = ensureSession(ctx, session);
  const couponCode = String(code || config.couponCode || '').trim();
  if (!couponCode) {
    throw new ExpectedNegativeError(
      'COUPON_CODE_REQUIRED',
      'couponApply requires a coupon code (operation argument or CARTWRIGHT_COUPON_CODE); refusing a default code',
    );
  }
  await bootstrap(config, ctx, s, { family: 'cart', operation: 'couponApply' });
  const m = mounts(config);
  const response = await httpJson(config, ctx, {
    method: 'POST',
    url: `${config.apiUrl}${m.cart}/coupon/`,
    session: s,
    body: { code: couponCode },
    tags: tagRequest(ctx, {
      family: 'cart',
      operation: 'couponApply',
      route: `POST ${m.cart}/coupon/`,
      step: 'apply',
    }),
  });
  if (response.status === 200) return rememberCart(s, response.json);
  if (response.status === 429) throw new ThrottledError('Cartwright throttled the coupon apply', { status: 429 });
  if ([400, 404].includes(response.status)) {
    throw new ExpectedNegativeError(`HTTP_${response.status}`, response.status === 400
      ? `Cartwright refused the coupon ${couponCode} (HTTP 400)`
      : `Cartwright has no cart for the coupon apply (HTTP 404)`, {
      status: response.status,
      body: response.json,
      code: couponCode,
    });
  }
  throw new PlatformError('COUPON_APPLY_FAILED', `Cartwright coupon apply returned HTTP ${response.status}`, {
    status: response.status,
  });
}

/* ------------------------------------------------------------------------- */
/* Checkout and orders                                                       */
/* ------------------------------------------------------------------------- */

function normalizeOrder(order) {
  if (!order) return null;
  return {
    id: order.id,
    orderId: order.id,
    orderNumber: order.order_number,
    status: order.status,
    paymentStatus: order.payment_status,
    fulfilmentStatus: order.fulfilment_status,
    paymentMethod: order.payment_method,
    totalAmount: order.total_amount,
    discountAmount: order.discount_amount,
    shippingAmount: order.shipping_amount,
    shippingMethod: order.shipping_method,
    shippingMethodCode: order.shipping_method_code,
    currency: order.currency,
    coupon: order.coupon,
    guestEmail: order.guest_email,
    guestToken: order.guest_token,
    itemCount: (order.items || []).length,
    items: order.items,
    createdAt: order.created_at,
    paidAt: order.paid_at,
  };
}

const CHECKOUT_PAYMENT_METHODS = Object.freeze(['prepaid', 'cod']);

/**
 * A manifest/ctx address fixture, keyed by handle. The handle manifest carries
 * the full address object for the canonical address handle; using it is a
 * real fixture resolution (never a synthesized address for an unknown id).
 */
function fixtureAddressFor(ctx, addressId) {
  if (addressId === undefined || addressId === null || addressId === '') return null;
  const maps = [ctx && ctx.addresses, ctx && ctx.state && ctx.state.addresses];
  for (const map of maps) {
    if (map && typeof map === 'object') {
      const entry = map[String(addressId)] ?? map[addressId];
      if (entry && typeof entry === 'object') return entry;
    }
  }
  return null;
}

function configuredAddress(ctx, config) {
  if (ctx && ctx.address && typeof ctx.address === 'object') return ctx.address;
  if (ctx && ctx.state && ctx.state.address && typeof ctx.state.address === 'object') return ctx.state.address;
  if (config && config.address && typeof config.address === 'object') return config.address;
  return null;
}

async function resolveAddress(config, ctx, session, addressId) {
  const m = mounts(config);
  const missingId = addressId === undefined || addressId === null || addressId === '';
  if (session.access) {
    const response = await httpRequest(config, ctx, {
      method: 'GET',
      url: `${config.apiUrl}${m.account}/addresses/`,
      session,
      tags: tagRequest(ctx, {
        family: 'checkout',
        operation: 'checkout',
        route: `GET ${m.account}/addresses/`,
        step: 'addresses',
      }),
    });
    if (response.status === 200) {
      if (!Array.isArray(response.json)) {
        throw new PlatformError('ADDRESS_READ_FAILED', 'Cartwright addresses endpoint returned a non-array body', {
          status: response.status,
        });
      }
      if (missingId) {
        throw new ExpectedNegativeError(
          'ADDRESS_ID_REQUIRED',
          'checkout on an account session requires an addressId; refusing to pick one implicitly',
          { available: response.json.map((row) => row.id) },
        );
      }
      const wanted = response.json.find((row) => String(row.id) === String(addressId));
      if (wanted) {
        session.addressId = wanted.id;
        return wanted;
      }
      const fixture = fixtureAddressFor(ctx, addressId);
      if (fixture) return fixture;
      throw new ExpectedNegativeError(
        'ADDRESS_NOT_FOUND',
        `Cartwright customer has no address with id ${addressId} and the manifest does not carry one for that handle`,
        { addressId, owned: response.json.map((row) => row.id) },
      );
    }
    if (response.status === 429) throw new ThrottledError('Cartwright throttled the address read', { status: 429 });
    if (response.status === 401) throw new AuthError('HTTP_401', 'Cartwright refused the address read', { status: 401 });
    throw new PlatformError('ADDRESS_READ_FAILED', `Cartwright address read returned HTTP ${response.status}`, {
      status: response.status,
    });
  }

  // No account session: an addressId is only resolvable from the manifest
  // fixture (or a configured address whose own id matches it) — never from a
  // synthetic address.
  const fixture = fixtureAddressFor(ctx, addressId);
  if (fixture) return fixture;
  const configured = configuredAddress(ctx, config);
  if (!missingId) {
    if (configured && configured.id !== undefined && String(configured.id) === String(addressId)) {
      return configured;
    }
    throw new ExpectedNegativeError(
      'ADDRESS_NOT_FOUND',
      `no account session can resolve saved addressId ${addressId}; a guest checkout needs a manifest/ctx address fixture for that handle`,
      { addressId },
    );
  }
  if (configured) return configured;
  throw new ExpectedNegativeError(
    'ADDRESS_REQUIRED',
    'checkout requires a resolvable addressId (account session) or an explicit address fixture (ctx.addresses/CARTWRIGHT_ADDRESS_JSON); refusing a synthetic address',
  );
}

function checkoutAddressFields(address, session) {
  const fullName = String(address.full_name || address.name || session.username || address.label || '').trim();
  const line = String(address.address || [address.line1, address.line2].filter(Boolean).join(' ') || '').trim();
  const phone = String(address.phone || '').trim();
  const city = String(address.city || '').trim();
  const state = String(address.state || '').trim();
  const pincode = String(address.postal_code || address.pincode || '').trim();
  const missing = [];
  if (!fullName) missing.push('full_name');
  if (!phone) missing.push('phone');
  if (!line) missing.push('address');
  if (!city) missing.push('city');
  if (!state) missing.push('state');
  if (!pincode) missing.push('pincode');
  if (missing.length) {
    throw new ExpectedNegativeError(
      'ADDRESS_INCOMPLETE',
      `resolved address is missing required field(s): ${missing.join(', ')}; refusing to invent address values`,
      { addressId: address.id ?? null, missing },
    );
  }
  return {
    full_name: fullName,
    phone,
    address: line,
    city,
    state,
    pincode,
  };
}

async function checkout(ctx = {}, session, {
  addressId, shippingMethod, paymentMethod, payment_method,
} = {}) {
  const config = resolveConfig(ctx);
  // An explicit step argument wins over the deployment default. Never fall
  // back silently: an unknown method is a capability gap, and a platform
  // rejection remains a visible failure.
  const requestedPaymentMethod = String(
    paymentMethod || payment_method || config.paymentMethod || 'prepaid',
  ).toLowerCase();
  if (!CHECKOUT_PAYMENT_METHODS.includes(requestedPaymentMethod)) {
    throw new CapabilityGapError(
      'checkout',
      `payment method "${requestedPaymentMethod}" is not supported`,
      { paymentMethod: requestedPaymentMethod, supported: CHECKOUT_PAYMENT_METHODS.slice() },
    );
  }
  const s = ensureSession(ctx, session);
  await bootstrap(config, ctx, s, { family: 'checkout', operation: 'checkout' });
  const address = await resolveAddress(config, ctx, s, addressId);
  const m = mounts(config);
  const addressFields = checkoutAddressFields(address, s);

  const body = {
    ...addressFields,
    payment_method: requestedPaymentMethod,
  };
  if (!s.access) {
    const guestEmail = String(ctx.guestEmail || config.guestEmail || (ctx.state && ctx.state.guestEmail) || '').trim();
    if (!guestEmail) {
      throw new ConfigurationError(
        'guest checkout requires an explicit guest email (CARTWRIGHT_GUEST_EMAIL or ctx.guestEmail); refusing to synthesize one',
        { operation: 'checkout', sessionKind: s.kind },
      );
    }
    body.guest_email = guestEmail;
  }
  if (shippingMethod || config.shippingMethod) body.shipping_method = shippingMethod || config.shippingMethod;
  if (config.couponCode) body.coupon_code = config.couponCode;

  const idempotencyKey = `bench-${s.id || crypto.randomBytes(6).toString('hex')}-${Number.isInteger(s.checkoutSeq) ? ++s.checkoutSeq : (s.checkoutSeq = 1)}`;
  const response = await httpJson(config, ctx, {
    method: 'POST',
    url: `${config.apiUrl}${m.orders}/checkout/`,
    session: s,
    headers: { 'Idempotency-Key': idempotencyKey },
    body,
    tags: tagRequest(ctx, {
      family: 'checkout',
      operation: 'checkout',
      route: `POST ${m.orders}/checkout/`,
      step: 'createOrder',
    }),
  });

  if ([200, 201].includes(response.status)) {
    const order = normalizeOrder(response.json);
    s.orderId = order.id;
    s.orderNumber = order.orderNumber;
    if (order.guestToken) s.guestToken = order.guestToken;
    const effectiveMethod = order.paymentMethod || requestedPaymentMethod;
    // Checkout places the order (pending payment / cod_pending) and never
    // captures in this operation. Report the persisted state honestly.
    return {
      ...order,
      orderId: order.id,
      orderNumber: order.orderNumber,
      paymentMethod: effectiveMethod,
      captured: false,
      paymentPending: ['pending', 'cod_pending'].includes(order.paymentStatus),
      cod: effectiveMethod === 'cod',
      ...(effectiveMethod === 'cod' ? { naReason: 'offline_cash_on_delivery', 'n/a': 'offline_cash_on_delivery' } : {}),
    };
  }
  if (response.status === 429) throw new ThrottledError('Cartwright throttled checkout', { status: 429 });
  if ([400, 404, 409].includes(response.status)) {
    throw new ExpectedNegativeError(`HTTP_${response.status}`, `Cartwright refused checkout (HTTP ${response.status})`, {
      status: response.status,
      body: response.json,
    });
  }
  if (response.status === 503) {
    throw new PlatformError('CHECKOUT_UNAVAILABLE', 'Cartwright checkout is temporarily unavailable', {
      status: 503,
    });
  }
  throw new PlatformError('CHECKOUT_FAILED', `Cartwright checkout returned HTTP ${response.status}`, {
    status: response.status,
  });
}

async function readOrder(config, ctx, session, orderId, { family = 'checkout', operation = 'orderRead' } = {}) {
  const m = mounts(config);
  if (orderId === undefined || orderId === null || orderId === '') {
    throw new ConfigurationError(`${operation} requires an explicit orderId`);
  }
  if (session.access && /^\d+$/.test(String(orderId))) {
    const response = await httpRequest(config, ctx, {
      method: 'GET',
      url: `${config.apiUrl}${m.orders}/${orderId}/`,
      session,
      tags: tagRequest(ctx, {
        family,
        operation,
        route: `GET ${m.orders}/{order_id}/`,
        step: 'read',
      }),
    });
    if (response.status === 200) return response.json;
    if (response.status === 404) throw new ExpectedNegativeError('ORDER_NOT_FOUND', `Cartwright has no order ${orderId} for this account`, { orderId });
    if (response.status === 429) throw new ThrottledError('Cartwright throttled the order read', { status: 429 });
    if (response.status === 401) throw new AuthError('HTTP_401', 'Cartwright refused the order read', { status: 401 });
    throw new PlatformError('ORDER_READ_FAILED', `Cartwright order read returned HTTP ${response.status}`, {
      status: response.status,
    });
  }
  if (session.access && !/^\d+$/.test(String(orderId))) {
    throw new ExpectedNegativeError(
      'ORDER_NOT_FOUND',
      `Cartwright account order reads address a numeric order id; got ${JSON.stringify(orderId)}`,
      { orderId },
    );
  }

  if (session.guestToken) {
    let number = '';
    const numeric = /^\d+$/.test(String(orderId));
    if (!numeric) {
      number = String(orderId);
    } else if (session.orderNumber && (session.orderId === undefined || session.orderId === null
      || String(orderId) === String(session.orderId))) {
      number = session.orderNumber;
    } else if (session.orderNumber) {
      throw new ExpectedNegativeError(
        'ORDER_NOT_FOUND',
        `guest order reads are keyed by order number; ${orderId} is not this session's order`,
        { orderId },
      );
    }
    const suffix = number ? `${encodeURIComponent(number)}/` : '';
    const response = await httpRequest(config, ctx, {
      method: 'GET',
      url: `${config.apiUrl}${m.orders}/guest/${suffix}`,
      session,
      headers: { 'X-Guest-Order-Token': session.guestToken },
      tags: tagRequest(ctx, {
        family,
        operation,
        route: `GET ${m.orders}/guest/{order_number}/`,
        step: 'readGuest',
      }),
    });
    if (response.status === 200) return response.json;
    if (response.status === 404) throw new ExpectedNegativeError('ORDER_NOT_FOUND', 'Cartwright has no such guest order', { orderId });
    if (response.status === 429) throw new ThrottledError('Cartwright throttled the guest order read', { status: 429 });
    throw new PlatformError('ORDER_READ_FAILED', `Cartwright guest order read returned HTTP ${response.status}`, {
      status: response.status,
    });
  }
  throw new CapabilityGapError('orderRead', 'no account session or guest order token is available');
}

async function pay(ctx = {}, session, { orderId } = {}) {
  const config = resolveConfig(ctx);
  const s = ensureSession(ctx, session);
  const id = orderId || s.orderId;
  if (!id) throw new ConfigurationError('pay requires orderId');
  const m = mounts(config);

  // Read the persisted order first: unknown/foreign ids are a typed negative,
  // a COD order has no provider capture step, and an already-paid order is an
  // idempotent success without a second intent or capture.
  const current = await readOrder(config, ctx, s, id, { family: 'checkout', operation: 'pay' });
  if (current && ['captured', 'partially_refunded', 'refunded', 'cod_collected'].includes(current.payment_status)) {
    return {
      orderId: Number(id),
      intent: false,
      intentCreated: false,
      captured: true,
      verified: true,
      alreadyPaid: true,
      paymentStatus: current.payment_status,
      orderStatus: current.status,
      paymentMethod: current.payment_method,
    };
  }
  if (current && current.payment_method === 'cod') {
    // Offline COD genuinely has no capture step; report the honest N/A after
    // reading the persisted order state.
    return {
      orderId: Number(id),
      intent: false,
      intentCreated: false,
      captured: false,
      verified: true,
      read: true,
      naReason: 'offline_cash_on_delivery',
      'n/a': 'offline_cash_on_delivery',
      provider: 'cash_on_delivery',
      paymentMethod: 'cod',
      paymentStatus: current.payment_status,
      orderStatus: current.status,
    };
  }

  const intent = await httpJson(config, ctx, {
    method: 'POST',
    url: `${config.apiUrl}${m.orders}/payment/`,
    session: s,
    headers: s.guestToken ? { 'X-Guest-Order-Token': s.guestToken } : {},
    body: { order_id: Number(id) },
    tags: tagRequest(ctx, {
      family: 'checkout',
      operation: 'pay',
      route: `POST ${m.orders}/payment/`,
      step: 'createIntent',
    }),
  });
  if (intent.status === 429) throw new ThrottledError('Cartwright throttled the payment intent', { status: 429 });
  if ([400, 404, 409].includes(intent.status)) {
    if (intent.json && /cash on delivery/i.test(String(intent.json.error || ''))) {
      return {
        orderId: Number(id),
        intent: false,
        intentCreated: false,
        captured: false,
        verified: true,
        read: true,
        naReason: 'offline_cash_on_delivery',
        'n/a': 'offline_cash_on_delivery',
        provider: 'cash_on_delivery',
        paymentMethod: 'cod',
        paymentStatus: current.payment_status,
      };
    }
    if (intent.status === 409) {
      throw new ExpectedNegativeError('PAYMENT_INTENT_IN_PROGRESS', 'Cartwright payment intent is being created; retry shortly', {
        status: 409,
        body: intent.json,
      });
    }
    throw new ExpectedNegativeError(`HTTP_${intent.status}`, `Cartwright refused the payment intent (HTTP ${intent.status})`, {
      status: intent.status,
      body: intent.json,
    });
  }
  if (intent.status === 503) {
    throw new PlatformError('PAYMENT_UNAVAILABLE', 'Cartwright payment intent is unavailable', { status: 503 });
  }
  if (intent.status !== 200) {
    throw new PlatformError('PAYMENT_INTENT_FAILED', `Cartwright payment intent returned HTTP ${intent.status}`, {
      status: intent.status,
    });
  }

  const gatewayOrderId = intent.json.razorpay_order_id;
  const amountMinor = intent.json.amount;
  const currency = intent.json.currency;
  // Benchmark payment authority: the shared mock gateway creates and confirms
  // the intent before Cartwright's local verify path runs. Its references are
  // forwarded as X-Bench-Gateway-* headers; the platform ignores them.
  const gateway = await mockGatewayCapture(config, ctx, {
    orderRef: gatewayOrderId,
    amountMinor,
    currency,
  });
  const gatewayHeaders = gateway.status === 'ok'
    ? {
      'x-bench-gateway-intent-id': String(gateway.intentId),
      ...(gateway.paymentId ? { 'x-bench-gateway-payment-id': String(gateway.paymentId) } : {}),
    }
    : {};
  const faultPlan = await paymentFaultPlanFor(config, gatewayOrderId);
  // The gateway ORDER id sent to verify stays the exact value Cartwright
  // bound to the order. The signed fault token rides the gateway PAYMENT id
  // suffix, which the backend stores as razorpay_payment_id and the oracle
  // regex reads as the gateway payment id.
  const paymentIdBase = fakePaymentId(gatewayOrderId, amountMinor, currency);
  const legacyOrderToken = String(gatewayOrderId).includes('_bf1_');
  const paymentId = faultPlan && faultPlan.scenario !== 'none' && !legacyOrderToken
    ? `${paymentIdBase}_${faultPlan.token}`
    : paymentIdBase;
  const signature = fakePaymentSignature(gatewayOrderId, paymentId);

  let verify;
  try {
    verify = await httpJson(config, ctx, {
      method: 'POST',
      url: `${config.apiUrl}${m.orders}/payment/verify/`,
      session: s,
      headers: {
        ...(s.guestToken ? { 'X-Guest-Order-Token': s.guestToken } : {}),
        ...gatewayHeaders,
      },
      body: {
        order_id: Number(id),
        razorpay_order_id: gatewayOrderId,
        razorpay_payment_id: paymentId,
        razorpay_signature: signature,
      },
      tags: tagRequest(ctx, {
        family: 'checkout',
        operation: 'pay',
        route: `POST ${m.orders}/payment/verify/`,
        step: 'verify',
      }),
    });
  } catch (error) {
    await recordPaymentFaultError({
      ctx, session: s, orderId: id, gatewayOrderId, gatewayPaymentId: paymentId, plan: faultPlan, error,
    });
    throw error;
  }
  if (verify.status === 200) {
    await recordPaymentFaultSuccess({
      ctx, session: s, orderId: id, gatewayOrderId, gatewayPaymentId: paymentId, plan: faultPlan,
      status: 200, providerState: 'captured', body: verify.json,
    });
    return withPaymentFaultPlan({
      orderId: Number(id),
      intent: true,
      intentCreated: true,
      captured: true,
      verified: true,
      paymentId,
      provider: 'bench_fake_payment',
      status: verify.json && verify.json.status,
      paymentStatus: 'captured',
      ...(gateway.status === 'ok' ? { gateway } : {}),
    }, faultPlan, paymentId);
  }
  if (verify.status === 429) {
    const error = new ThrottledError(
      'Cartwright throttled the payment verify',
      withPaymentFaultDetails({ status: 429 }, faultPlan, paymentId),
    );
    await recordPaymentFaultError({
      ctx, session: s, orderId: id, gatewayOrderId, gatewayPaymentId: paymentId, plan: faultPlan, error, status: 429,
    });
    throw error;
  }
  if (verify.status === 400 && verify.json && /already been processed/i.test(String(verify.json.error || ''))) {
    await recordPaymentFaultSuccess({
      ctx, session: s, orderId: id, gatewayOrderId, gatewayPaymentId: paymentId, plan: faultPlan,
      status: 400, providerState: 'captured', body: verify.json,
    });
    return withPaymentFaultPlan({
      orderId: Number(id),
      intent: true,
      intentCreated: true,
      captured: true,
      verified: true,
      alreadyProcessed: true,
      paymentId,
      ...(gateway.status === 'ok' ? { gateway } : {}),
    }, faultPlan, paymentId);
  }
  if ([400, 409].includes(verify.status)) {
    const error = new ExpectedNegativeError(`HTTP_${verify.status}`, `Cartwright refused the payment verify (HTTP ${verify.status})`, withPaymentFaultDetails({
      status: verify.status,
      body: verify.json,
    }, faultPlan, paymentId));
    await recordPaymentFaultError({
      ctx, session: s, orderId: id, gatewayOrderId, gatewayPaymentId: paymentId, plan: faultPlan, error, status: verify.status,
    });
    throw error;
  }
  if (verify.status === 503) {
    const error = new PlatformError('PAYMENT_VERIFY_UNAVAILABLE', 'Cartwright payment verify is temporarily unavailable', withPaymentFaultDetails({
      status: 503,
      body: verify.json,
    }, faultPlan, paymentId));
    await recordPaymentFaultError({
      ctx, session: s, orderId: id, gatewayOrderId, gatewayPaymentId: paymentId, plan: faultPlan, error, status: 503,
    });
    throw error;
  }
  const error = new PlatformError('PAYMENT_VERIFY_FAILED', `Cartwright payment verify returned HTTP ${verify.status}`, withPaymentFaultDetails({
    status: verify.status,
    body: verify.json,
  }, faultPlan, paymentId));
  await recordPaymentFaultError({
    ctx, session: s, orderId: id, gatewayOrderId, gatewayPaymentId: paymentId, plan: faultPlan, error, status: verify.status,
  });
  throw error;
}

async function orderRead(ctx = {}, session, { orderId } = {}) {
  const config = resolveConfig(ctx);
  const s = ensureSession(ctx, session);
  const id = orderId || s.orderId;
  if (id === undefined || id === null || id === '') throw new ConfigurationError('orderRead requires orderId');
  const order = await readOrder(config, ctx, s, id);
  return normalizeOrder(order);
}

/**
 * Deliver one caller-supplied signed provider webhook to Cartwright's real
 * endpoint. The adapter does not mint the signature: the caller (runner or
 * gateway bridge) must pass the raw body and its X-Razorpay-Signature value.
 */
async function webhook(ctx = {}, session, { body, signature, eventId } = {}) {
  const config = resolveConfig(ctx);
  const raw = body === undefined || body === null
    ? ''
    : (typeof body === 'string' ? body : JSON.stringify(body));
  if (!raw) throw new ConfigurationError('webhook requires the raw event body');
  if (!signature) throw new ConfigurationError('webhook requires the X-Razorpay-Signature value');
  const response = await httpRequest(config, ctx, {
    method: 'POST',
    url: `${config.apiUrl}/api/v1/webhooks/razorpay/`,
    session: ensureSession(ctx, session),
    headers: {
      'content-type': 'application/json',
      'x-razorpay-signature': String(signature),
      ...(eventId ? { 'x-razorpay-event-id': String(eventId) } : {}),
    },
    body: raw,
    tags: tagRequest(ctx, {
      family: 'checkout',
      operation: 'webhook',
      route: 'POST /api/v1/webhooks/razorpay/',
      step: 'deliver',
    }),
  });
  if ([200, 201].includes(response.status)) {
    return { delivered: true, status: response.status, body: response.json };
  }
  if (response.status === 400) {
    throw new ExpectedNegativeError('WEBHOOK_REJECTED', 'Cartwright rejected the webhook signature or payload', {
      status: 400,
      body: response.json,
    });
  }
  if (response.status === 429) throw new ThrottledError('Cartwright throttled the webhook', { status: 429 });
  if (response.status === 503) {
    throw new PlatformError('WEBHOOK_NOT_CONFIGURED', 'Cartwright has no RAZORPAY_WEBHOOK_SECRET configured', { status: 503 });
  }
  throw new PlatformError('WEBHOOK_FAILED', `Cartwright webhook returned HTTP ${response.status}`, {
    status: response.status,
  });
}

/* ------------------------------------------------------------------------- */
/* Admin                                                                     */
/* ------------------------------------------------------------------------- */

async function ensureStaff(ctx, session, staffIdentity = null, operation = 'adminRead') {
  // Never turn a customer cart/checkout session into a staff session: an
  // admin dispatch must not overwrite the caller's customer state.
  if (session && session.kind === 'staff' && session.access) return session;
  const existing = storedSession(ctx, 'staff');
  if (existing && existing.access) return existing;
  // The harness assigns one TOTP identity per admin-capable VU. Reusing a
  // single staff identity across concurrent VUs collides with the per-user
  // replay watermark, so the identity travels with the dispatch. When the
  // handle manifest supplied a staffPool and this dispatch has no identity
  // (for example a VU past the pool end), fail closed with a capability gap
  // rather than sharing another VU's identity.
  const identity = staffIdentity || (ctx.state && ctx.state.staffIdentity) || null;
  const pool = ctx.state && Array.isArray(ctx.state.staffPool) ? ctx.state.staffPool : null;
  if (pool && pool.length && !identity) {
    throw new CapabilityGapError(
      operation,
      'no per-VU staff identity supplied (ctx.state.staffPool is configured and VU is past the pool); refusing to share a TOTP identity',
    );
  }
  if (identity && (!identity.username || !identity.totpSecret)) {
    throw new ConfigurationError(
      'a supplied staff identity must carry both username and its per-identity totpSecret',
      { operation },
    );
  }
  const staff = await login(ctx, { user: { role: 'admin', ...(identity || {}) } });
  return rememberSession(ctx, 'staff', staff);
}

async function adminRead(ctx = {}, session, {
  resource, targetId, staff: staffIdentity, page: pageArg, pageSize, page_size,
} = {}) {
  const config = resolveConfig(ctx);
  const s = await ensureStaff(ctx, session, staffIdentity, 'adminRead');
  const m = mounts(config);
  const key = String(resource || '').toLowerCase();
  const cursorPage = Number(pageArg);
  const page = Number.isInteger(cursorPage) && cursorPage > 0 ? cursorPage : 1;
  const requestedSize = Number(pageSize || page_size);
  const size = Number.isInteger(requestedSize) && requestedSize > 0 ? Math.min(requestedSize, 100) : 20;
  const routes = {
    dashboard: { path: `${m.admin}/dashboard/`, route: `GET ${m.admin}/dashboard/` },
    auditlog: { path: `${m.admin}/audit-log/?page=${page}`, route: `GET ${m.admin}/audit-log/` },
    'audit-log': { path: `${m.admin}/audit-log/?page=${page}`, route: `GET ${m.admin}/audit-log/` },
    audit_log: { path: `${m.admin}/audit-log/?page=${page}`, route: `GET ${m.admin}/audit-log/` },
    health: { path: `${m.admin}/health/`, route: `GET ${m.admin}/health/` },
    orders: { path: `${m.admin}/orders/?page=${page}&page_size=${size}`, route: `GET ${m.admin}/orders/` },
    order: targetId
      ? { path: `${m.admin}/orders/${encodeURIComponent(targetId)}/`, route: `GET ${m.admin}/orders/{order_id}/` }
      : null,
  };
  if (key === 'order' && !targetId) {
    throw new ExpectedNegativeError('TARGET_REQUIRED', 'adminRead order requires targetId');
  }
  const entry = routes[key];
  if (!entry) {
    throw new CapabilityGapError('adminRead', `unknown admin resource "${resource}"`, { resource });
  }
  const response = await httpRequest(config, ctx, {
    method: 'GET',
    url: `${config.apiUrl}${entry.path}`,
    session: s,
    tags: tagRequest(ctx, {
      family: 'admin',
      operation: 'adminRead',
      route: entry.route,
      step: key,
    }),
  });
  if (response.status === 200) {
    const json = response.json;
    const items = json && Array.isArray(json.results)
      ? json.results
      : (key === 'order' && json ? [json] : []);
    return {
      resource: key,
      status: 200,
      contentType: response.headers['content-type'] || null,
      page,
      pageSize: size,
      items,
      total: json && typeof json.count === 'number' ? json.count : items.length,
      totalPages: json && typeof json.total_pages === 'number' ? json.total_pages : null,
      totalCount: json && typeof json.count === 'number' ? json.count : items.length,
      hasNextPage: Boolean(json && json.next_page),
      nextCursor: json && json.next_page ? (json.current_page || page) + 1 : null,
      // Some admin pages (dashboard, audit log) are HTML; keep a bounded text
      // body instead of silently returning null.
      body: json !== null ? json : response.body.slice(0, 200000),
    };
  }
  if (response.status === 429) throw new ThrottledError('Cartwright throttled the admin read', { status: 429 });
  if (response.status === 401) throw new AuthError('HTTP_401', 'Cartwright refused the admin read', { status: 401 });
  if (response.status === 403) {
    throw new ExpectedNegativeError('HTTP_403', 'Cartwright forbade the admin read', { status: 403 });
  }
  if (response.status === 404) {
    throw new ExpectedNegativeError('HTTP_404', 'Cartwright has no such admin resource', { status: 404 });
  }
  throw new PlatformError('ADMIN_READ_FAILED', `Cartwright admin read returned HTTP ${response.status}`, {
    status: response.status,
  });
}

async function adminMutate(ctx = {}, session, { action, targetId, input, staff: staffIdentity } = {}) {
  const config = resolveConfig(ctx);
  const s = await ensureStaff(ctx, session, staffIdentity, 'adminMutate');
  const m = mounts(config);
  const name = String(action || '');
  const stamp = `${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;

  const send = async ({ method, pathname, route, step, body, headers }) => {
    const response = await httpJson(config, ctx, {
      method,
      url: `${config.apiUrl}${pathname}`,
      session: s,
      headers,
      body,
      tags: tagRequest(ctx, {
        family: 'admin',
        operation: 'adminMutate',
        route,
        step,
      }),
    });
    if ([200, 201, 204].includes(response.status)) {
      return {
        action: name,
        targetId: targetId === undefined ? null : targetId,
        status: response.status,
        ok: true,
        body: response.json,
      };
    }
    if (response.status === 429) throw new ThrottledError('Cartwright throttled the admin mutation', { status: 429 });
    if (response.status === 403) {
      throw new ExpectedNegativeError('HTTP_403', 'Cartwright forbade the admin mutation', { status: 403 });
    }
    if ([400, 404, 409].includes(response.status)) {
      throw new ExpectedNegativeError(`HTTP_${response.status}`, `Cartwright refused ${name} (HTTP ${response.status})`, {
        status: response.status,
        body: response.json,
      });
    }
    throw new PlatformError('ADMIN_MUTATE_FAILED', `Cartwright ${name} returned HTTP ${response.status}`, {
      status: response.status,
    });
  };

  switch (name) {
    case 'order.fulfill': {
      if (!targetId) throw new ExpectedNegativeError('TARGET_REQUIRED', 'order.fulfill requires targetId');
      return send({
        method: 'POST',
        pathname: `${m.admin}/orders/${targetId}/fulfill/`,
        route: `POST ${m.admin}/orders/{order_id}/fulfill/`,
        step: 'fulfill',
        body: {},
      });
    }
    case 'order.cancel': {
      if (!targetId) throw new ExpectedNegativeError('TARGET_REQUIRED', 'order.cancel requires targetId');
      return send({
        method: 'POST',
        pathname: `${m.admin}/orders/${targetId}/cancel/`,
        route: `POST ${m.admin}/orders/{order_id}/cancel/`,
        step: 'cancel',
        body: {},
      });
    }
    case 'order.refund': {
      if (!targetId) throw new ExpectedNegativeError('TARGET_REQUIRED', 'order.refund requires targetId');
      const result = await send({
        method: 'POST',
        pathname: `${m.admin}/orders/${targetId}/refund/`,
        route: `POST ${m.admin}/orders/{order_id}/refund/`,
        step: 'refund',
        headers: { 'Idempotency-Key': `bench-refund-${stamp}` },
        body: { reason: 'commerce-bench synthetic refund', ...(input || {}) },
      });
      const { rate, seed } = paymentFaultSettings(config);
      if (rate <= 0) return result;
      return {
        ...result,
        paymentFaultPlan: {
          status: 'n/a',
          reason: 'The admin refund endpoint resolves the stored provider payment reference server-side; the adapter cannot rewrite the gateway order id at refund time. A fault token injected by pay remains attached to the order.',
          seed,
          rate,
          webhookDelivery: { ...PAYMENT_WEBHOOK_DELIVERY },
        },
      };
    }
    case 'inventory.adjust': {
      const productId = (input && (input.productId || input.product_id)) || targetId;
      if (!productId) throw new ExpectedNegativeError('TARGET_REQUIRED', 'inventory.adjust requires targetId or input.productId');
      const product = await resolveProduct(config, ctx, s, productId, {
        family: 'admin',
        operation: 'adminMutate',
      });
      const variant = (product.variants || [])[0];
      return send({
        method: 'POST',
        pathname: `${m.admin}/inventory/adjustments/`,
        route: `POST ${m.admin}/inventory/adjustments/`,
        step: 'inventoryAdjust',
        body: {
          product_id: product.id,
          ...(variant ? { variant_id: variant.id } : {}),
          delta: input && Number.isInteger(input.delta) ? input.delta : 1,
          reason: (input && input.reason) || 'correction',
          note: (input && input.note) || `commerce-bench ${stamp}`,
        },
      });
    }
    case 'product.create': {
      const body = input || {
        name: `Bench Synthetic ${stamp}`,
        slug: `bench-synthetic-${stamp}`.toLowerCase(),
        description: 'Synthetic benchmark product; safe to delete.',
        price: '1.00',
        size: 100,
        stock: 1,
        category: 'Bench Category 01',
        variants: [{ name: 'Default', price: '1.00', stock: 1, is_active: true, position: 0 }],
      };
      return send({
        method: 'POST',
        pathname: `${m.products}/`,
        route: `POST ${m.products}/`,
        step: 'productCreate',
        body,
      });
    }
    case 'product.update': {
      if (!targetId) throw new ExpectedNegativeError('TARGET_REQUIRED', 'product.update requires targetId (slug)');
      return send({
        method: 'PATCH',
        pathname: `${m.products}/${encodeURIComponent(targetId)}/`,
        route: `PATCH ${m.products}/{slug}/`,
        step: 'productUpdate',
        body: input || { description: `commerce-bench update ${stamp}` },
      });
    }
    case 'product.delete': {
      if (!targetId) throw new ExpectedNegativeError('TARGET_REQUIRED', 'product.delete requires targetId (slug)');
      return send({
        method: 'DELETE',
        pathname: `${m.products}/${encodeURIComponent(targetId)}/`,
        route: `DELETE ${m.products}/{slug}/`,
        step: 'productDelete',
      });
    }
    default:
      throw new CapabilityGapError('adminMutate', `unknown admin action "${action}"`, { action });
  }
}

/* ------------------------------------------------------------------------- */
/* Admin bulk / export (partial by construction)                             */
/* ------------------------------------------------------------------------- */

const ADMIN_BULK_LIMIT = 100;

function bulkItems(input) {
  if (Array.isArray(input)) return input;
  if (input && Array.isArray(input.items)) return input.items;
  return null;
}

/**
 * No dedicated bulk JSON endpoint exists in Cartwright 0.1.0: the adapter
 * fans out one bounded request per item over the documented per-product
 * endpoints. The result is not atomic and says so.
 */
async function adminBulkPrice(ctx = {}, session, { items, staff } = {}) {
  const list = bulkItems(items);
  if (!list || !list.length) {
    throw new ConfigurationError('adminBulkPrice requires a non-empty items array');
  }
  if (list.length > ADMIN_BULK_LIMIT) {
    throw new ConfigurationError(`adminBulkPrice accepts at most ${ADMIN_BULK_LIMIT} items per call`, {
      requested: list.length,
    });
  }
  const results = [];
  for (const item of list) {
    const targetId = (item && (item.productId || item.product_id || item.slug || item.targetId)) || null;
    try {
      const result = await adminMutate(ctx, session, {
        action: 'product.update',
        targetId,
        input: { price: item.price },
        staff,
      });
      results.push({ targetId, ok: true, status: result.status });
    } catch (error) {
      if (!error.expected) throw error;
      results.push({ targetId, ok: false, code: error.code });
    }
  }
  return {
    action: 'adminBulkPrice',
    mode: 'per-product-fanout',
    atomic: false,
    requested: list.length,
    ok: results.filter((entry) => entry.ok).length,
    results,
  };
}

async function adminBulkStock(ctx = {}, session, { items, staff } = {}) {
  const list = bulkItems(items);
  if (!list || !list.length) {
    throw new ConfigurationError('adminBulkStock requires a non-empty items array');
  }
  if (list.length > ADMIN_BULK_LIMIT) {
    throw new ConfigurationError(`adminBulkStock accepts at most ${ADMIN_BULK_LIMIT} items per call`, {
      requested: list.length,
    });
  }
  const results = [];
  for (const item of list) {
    const productId = (item && (item.productId || item.product_id || item.slug)) || null;
    try {
      const result = await adminMutate(ctx, session, {
        action: 'inventory.adjust',
        targetId: productId,
        input: {
          productId,
          delta: item && Number.isInteger(item.delta) ? item.delta : 1,
          reason: (item && item.reason) || 'correction',
        },
        staff,
      });
      results.push({ productId, ok: true, status: result.status });
    } catch (error) {
      if (!error.expected) throw error;
      results.push({ productId, ok: false, code: error.code });
    }
  }
  return {
    action: 'adminBulkStock',
    mode: 'per-product-fanout',
    atomic: false,
    requested: list.length,
    ok: results.filter((entry) => entry.ok).length,
    results,
  };
}

async function adminOrdersPage(ctx = {}, session, { page, pageSize, page_size, staff } = {}) {
  return adminRead(ctx, session, { resource: 'orders', page, pageSize, page_size, staff });
}

async function adminExportCsv(ctx = {}, session, { staff } = {}) {
  // Keep the staff requirement real: an unauthenticated caller gets the same
  // auth error a supported admin operation would, then the typed gap.
  const config = resolveConfig(ctx);
  await ensureStaff(ctx, session, staff, 'adminExportCsv');
  throw new CapabilityGapError(
    'adminExportCsv',
    `Cartwright 0.1.0 exposes paginated JSON admin orders only (${mounts(config).admin}/orders/) and no CSV export endpoint; CSV can be derived client-side from adminOrdersPage JSON but that is not a platform export`,
    { route: `GET ${mounts(config).admin}/orders/` },
  );
}


/* ------------------------------------------------------------------------- */
/* Invariants                                                                */
/* ------------------------------------------------------------------------- */

function psqlEnv(databaseUrl) {
  const url = new URL(databaseUrl);
  const env = {
    PGHOST: url.hostname,
    PGPORT: url.port || '5432',
    PGUSER: decodeURIComponent(url.username),
    PGDATABASE: decodeURIComponent(url.pathname.replace(/^\//, '')),
    PGCONNECT_TIMEOUT: '10',
  };
  if (url.password) env.PGPASSWORD = decodeURIComponent(url.password);
  const sslmode = url.searchParams.get('sslmode');
  if (sslmode) env.PGSSLMODE = sslmode;
  return env;
}

function parseInvariantRows(stdout) {
  const result = {};
  for (const rawLine of String(stdout).split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('--') || line.startsWith('metric|')) continue;
    const separator = line.includes('|') ? '|' : (line.includes('\t') ? '\t' : null);
    if (!separator) continue;
    const [metric, value] = line.split(separator);
    if (!metric) continue;
    const number = Number(value);
    if (!Number.isFinite(number)) continue;
    result[metric.trim()] = number;
  }
  return result;
}

const CANONICAL_INVARIANT_KEYS = Object.freeze([
  // The seven methodology checks (docs/METHODOLOGY.md).
  'negative_stock',
  'oversold_orders',
  'duplicate_captures',
  'coupon_over_burn',
  'orphan_reservations',
  'ledger_mismatch',
  'webhook_recovery',
  // Harness-compatible alias for the coupon check and diagnostics.
  'coupon_reuse',
  'deadlocks',
  'duplicate_cart_lines',
]);

async function invariants(ctx = {}) {
  const config = resolveConfig(ctx);
  requireConfig(config, ['databaseUrl'], 'invariants (CARTWRIGHT_DATABASE_URL)');
  const tags = tagRequest(ctx, {
    family: 'setup',
    operation: 'invariants',
    route: 'sql:invariants',
    step: 'query',
  });
  const sqlText = fs.readFileSync(INVARIANTS_SQL_PATH, 'utf8');

  let stdout;
  if (typeof ctx.sql === 'function') {
    const rows = await ctx.sql(sqlText, tags);
    stdout = Array.isArray(rows)
      ? rows.map((row) => {
        if (typeof row === 'string') return row;
        if (Array.isArray(row)) return `${row[0]}|${row[1]}`;
        if (row && typeof row === 'object') return `${row.metric ?? row.name ?? ''}|${row.value ?? row.count ?? ''}`;
        return String(row);
      }).join('\n')
      : String(rows);
  } else {
    const env = { ...process.env, ...psqlEnv(config.databaseUrl) };
    const args = ['-X', '-q', '-A', '-t', '-F', '|', '-v', 'ON_ERROR_STOP=1', '-f', INVARIANTS_SQL_PATH];
    try {
      ({ stdout } = await execFileAsync('psql', args, { env }));
    } catch (error) {
      if (error.code !== 'ENOENT') {
        throw new PlatformError('SQL_PROBE_FAILED', `invariants SQL failed: ${error.stderr || error.message}`, {
          tags,
          exitCode: error.code,
        }, error);
      }
      // No host psql: run the same file inside the pinned database container.
      const composeEnv = { ...env, CARTWRIGHT_COMPOSE_DIR: config.composeDir };
      const composeArgs = [
        'compose',
        '-f',
        path.join(config.composeDir, 'compose.yml'),
        'exec',
        '-T',
        'db',
        'psql',
        '-U',
        env.PGUSER,
        '-d',
        env.PGDATABASE,
        '-X',
        '-q',
        '-A',
        '-t',
        '-F',
        '|',
        '-v',
        'ON_ERROR_STOP=1',
        '-f',
        '-',
      ];
      try {
        ({ stdout } = await execFileWithInput('docker', composeArgs, { input: sqlText, env: composeEnv }));
      } catch (inner) {
        throw new PlatformError('SQL_PROBE_FAILED', `invariants SQL failed: ${inner.stderr || inner.message}`, {
          tags,
          exitCode: inner.code,
        }, inner);
      }
    }
  }

  const counters = parseInvariantRows(stdout);
  // Named counters only. A missing metric is the runner's N/A sentinel (-1),
  // never a reassuring zero.
  const result = {};
  for (const key of CANONICAL_INVARIANT_KEYS) {
    result[key] = Number.isFinite(counters[key]) ? counters[key] : -1;
  }
  return result;
}

/* ------------------------------------------------------------------------- */
/* CLI                                                                       */
/* ------------------------------------------------------------------------- */

async function main(argv) {
  const command = argv[2] || 'help';
  const ctx = { env: process.env, config: {}, logger: console };
  switch (command) {
    case 'seed': {
      console.log(JSON.stringify(await seed(ctx), null, 2));
      break;
    }
    case 'snapshot': {
      console.log(JSON.stringify(await snapshot(ctx), null, 2));
      break;
    }
    case 'reset': {
      console.log(JSON.stringify(await reset(ctx), null, 2));
      break;
    }
    case 'invariants': {
      console.log(JSON.stringify(await invariants(ctx), null, 2));
      break;
    }
    case 'ping': {
      console.log(JSON.stringify(await init(ctx), null, 2));
      break;
    }
    case 'capabilities': {
      console.log(JSON.stringify(loadCapabilities(), null, 2));
      break;
    }
    case 'help':
    default:
      console.log('usage: node adapter.js <seed|snapshot|reset|invariants|ping|capabilities>');
      if (command !== 'help') process.exitCode = 2;
  }
}

const operations = {
  init,
  seed,
  reset,
  login,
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
  webhook,
  adminRead,
  adminMutate,
  adminBulkPrice,
  adminBulkStock,
  adminOrdersPage,
  adminExportCsv,
  invariants,
};

module.exports = {
  platform: PLATFORM,
  adapterVersion: ADAPTER_VERSION,
  contractVersion: CONTRACT_VERSION,
  cartwrightVersion: CARTWRIGHT_VERSION,
  cartwrightCommit: CARTWRIGHT_COMMIT,
  operations,
  ...operations,
  register,
  forgotPassword,
  refresh,
  snapshot,
  loadCapabilities,
  resolveConfig,
  internals: {
    totpCode,
    fakePaymentId,
    fakePaymentSignature,
    canonicalSlug,
    canonicalDataset,
    CANONICAL_DATASET,
  },
  errors: {
    BenchAdapterError,
    ConfigurationError,
    CapabilityGapError,
    PlatformError,
    ExpectedNegativeError,
    AuthError,
    ThrottledError,
    TransportError,
  },
};

if (require.main === module) {
  main(process.argv)
    .then(() => {
      // Flush keep-alive sockets so short CLI runs exit promptly.
      httpAgent.destroy();
      httpsAgent.destroy();
    })
    .catch((error) => {
      const safe = error instanceof BenchAdapterError ? error.toJSON() : { name: error.name, message: error.message };
      console.error(JSON.stringify(safe, null, 2));
      httpAgent.destroy();
      httpsAgent.destroy();
      process.exit(1);
    });
}
