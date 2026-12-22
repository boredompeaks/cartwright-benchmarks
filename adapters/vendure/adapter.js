'use strict';

/**
 * Vendure adapter for the generic cartwright-benchmarks socket.
 *
 * Target: Vendure 3.x (pinned in compose.yml and fixtures/vendure-app),
 * Node >= 20, zero npm dependencies. The adapter talks to the Vendure Shop
 * API and Admin API over GraphQL and to the shared mock payment gateway over
 * HTTP. It never imports Vendure packages, so it stays inside the harness
 * process.
 *
 * Every HTTP request is tagged with { platform, family, operation, route, step }
 * and forwarded to ctx.tag()/ctx.tags when the harness provides them.
 *
 * Capability gaps throw CapabilityGapError. Business-rule rejections throw
 * ExpectedNegativeError. Transport/5xx failures throw TransportError. Nothing
 * is retried on the measured path; setup traffic may retry idempotent requests.
 *
 * This adapter is verified statically and with unit tests against a local
 * GraphQL stub. It has not been run against a live Vendure stack.
 */

const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const https = require('node:https');
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');
const { URL } = require('node:url');

const PLATFORM = 'vendure';
const ADAPTER_VERSION = '1.0.0';
const CONTRACT_VERSION = 'commerce-bench/1';
const VENDURE_VERSION = '3.6.0';
const MAX_RESPONSE_BYTES = 32 * 1024 * 1024;
const USER_AGENT = `commerce-bench-adapter/${PLATFORM}/${ADAPTER_VERSION}`;
const DEFAULT_PAGE_SIZE = 20;
const DEFAULT_TIMEOUT_MS = 30000;
const SETUP_MAX_ATTEMPTS = 3;
const SETUP_RETRY_BASE_MS = 250;

const CAPABILITIES_PATH = path.join(__dirname, 'capabilities.json');
const INVARIANTS_SQL_PATH = path.join(__dirname, 'invariants.sql');
const DATASET_YAML_PATH = path.join(__dirname, '..', '..', 'dataset.yaml');

/* ------------------------------------------------------------------------- */
/* Errors                                                                    */
/* ------------------------------------------------------------------------- */

class BenchAdapterError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = this.constructor.name;
    this.code = code;
    this.details = details;
    this.platform = PLATFORM;
  }

  toJSON() {
    return {
      name: this.name,
      platform: PLATFORM,
      code: this.code,
      message: this.message,
      details: this.details,
    };
  }
}

class ConfigurationError extends BenchAdapterError {
  constructor(message, details) {
    super('CONFIGURATION_ERROR', message, details);
    this.expected = false;
  }
}

class CapabilityGapError extends BenchAdapterError {
  constructor(operation, reason, details = {}) {
    super('CAPABILITY_GAP', `${operation} is not supported by the Vendure adapter: ${reason}`, {
      operation,
      reason,
      ...details,
    });
    this.operation = operation;
    this.reason = reason;
    this.expected = true;
  }
}

class PlatformError extends BenchAdapterError {
  constructor(code, message, details = {}) {
    super(code, message, details);
    this.expected = false;
  }
}

/** A business-rule rejection the harness counts separately from failures. */
class ExpectedNegativeError extends PlatformError {
  constructor(code, message, details = {}) {
    super(code, message, details);
    this.name = 'ExpectedNegativeError';
    this.expected = true;
  }
}

class AuthError extends PlatformError {
  constructor(code, message, details = {}) {
    super(code, message, details);
    this.name = 'AuthError';
    this.expected = true;
  }
}

class TransportError extends BenchAdapterError {
  constructor(code, message, details = {}) {
    super(code, message, details);
    this.expected = false;
  }
}

/* ------------------------------------------------------------------------- */
/* Configuration                                                            */
/* ------------------------------------------------------------------------- */

const DEFAULT_CONFIG = Object.freeze({
  baseUrl: 'http://127.0.0.1:8080',
  shopApiPath: '/shop-api',
  adminApiPath: '/admin-api',
  channelToken: '',
  languageCode: 'en',
  currencyCode: 'INR',
  timeoutMs: DEFAULT_TIMEOUT_MS,
  adminUsername: '',
  adminPassword: '',
  staffPassword: '',
  customerPassword: '',
  customerEmail: '',
  snapshotDir: path.join(__dirname, 'fixtures', '.snapshots', 'bench-v1'),
  composeDir: __dirname,
  databaseUrl: '',
  cacheUrl: '',
  gatewayUrl: '',
  gatewaySecret: 'mock-gateway-secret',
  paymentMethodCode: 'bench-mock-gateway',
  paymentFallback: 'plugin',
  productPoolSize: 1000,
  customerPoolSize: 512,
});

const CONFIG_ENV = Object.freeze({
  baseUrl: ['VENDURE_URL', 'VENDURE_BASE_URL', 'BENCH_BASE_URL'],
  shopApiPath: ['VENDURE_SHOP_API_PATH'],
  adminApiPath: ['VENDURE_ADMIN_API_PATH'],
  channelToken: ['VENDURE_CHANNEL_TOKEN', 'BENCH_CHANNEL_TOKEN'],
  languageCode: ['VENDURE_LANGUAGE_CODE'],
  currencyCode: ['VENDURE_CURRENCY'],
  timeoutMs: ['VENDURE_TIMEOUT_MS'],
  adminUsername: ['VENDURE_ADMIN_USERNAME', 'BENCH_ADMIN_USERNAME', 'BENCH_ADMIN_EMAIL'],
  adminPassword: ['VENDURE_ADMIN_PASSWORD', 'BENCH_ADMIN_PASSWORD'],
  staffPassword: ['VENDURE_STAFF_PASSWORD', 'BENCH_STAFF_PASSWORD'],
  customerPassword: ['VENDURE_CUSTOMER_PASSWORD', 'BENCH_CUSTOMER_PASSWORD'],
  customerEmail: ['VENDURE_CUSTOMER_EMAIL', 'BENCH_CUSTOMER_EMAIL'],
  snapshotDir: ['VENDURE_SNAPSHOT_DIR'],
  composeDir: ['VENDURE_COMPOSE_DIR'],
  databaseUrl: ['VENDURE_DATABASE_URL', 'DATABASE_URL'],
  cacheUrl: ['VENDURE_CACHE_URL', 'REDIS_URL'],
  gatewayUrl: ['BENCH_GATEWAY_URL', 'MOCK_GATEWAY_URL'],
  gatewaySecret: ['MOCK_WEBHOOK_SECRET', 'BENCH_GATEWAY_SECRET'],
  paymentMethodCode: ['VENDURE_PAYMENT_METHOD_CODE'],
  paymentFallback: ['BENCH_PAYMENT_FALLBACK'],
  productPoolSize: ['BENCH_PRODUCT_POOL_SIZE'],
  customerPoolSize: ['BENCH_CUSTOMER_POOL_SIZE'],
});

function pruneUndefined(object) {
  return Object.fromEntries(Object.entries(object).filter(([, value]) => value !== undefined));
}

function resolveConfig(ctx = {}) {
  const env = ctx.env || process.env;
  const fromEnv = {};
  for (const [key, names] of Object.entries(CONFIG_ENV)) {
    for (const name of names) {
      const value = env[name];
      if (value !== undefined && value !== null && value !== '') {
        fromEnv[key] = value;
        break;
      }
    }
  }
  const config = {
    ...DEFAULT_CONFIG,
    ...fromEnv,
    ...pruneUndefined(ctx.config || {}),
  };
  if (ctx.baseUrl && !fromEnv.baseUrl && !(ctx.config && ctx.config.baseUrl)) config.baseUrl = ctx.baseUrl;
  config.timeoutMs = Number(config.timeoutMs) || DEFAULT_TIMEOUT_MS;
  config.productPoolSize = Math.max(1, Number(config.productPoolSize) || DEFAULT_CONFIG.productPoolSize);
  config.customerPoolSize = Math.max(1, Number(config.customerPoolSize) || DEFAULT_CONFIG.customerPoolSize);
  config.baseUrl = String(config.baseUrl).replace(/\/+$/, '');
  for (const key of ['snapshotDir', 'composeDir']) {
    if (config[key] && !path.isAbsolute(config[key])) config[key] = path.resolve(__dirname, config[key]);
  }
  const origin = joinUrl(config.baseUrl, '');
  config.shopApiUrl = apiUrl(config.baseUrl, config.shopApiPath);
  config.adminApiUrl = apiUrl(config.baseUrl, config.adminApiPath);
  config.origin = origin;
  try {
    // Fails fast on a malformed target.
    // eslint-disable-next-line no-new
    new URL(config.shopApiUrl);
    // eslint-disable-next-line no-new
    new URL(config.adminApiUrl);
  } catch {
    throw new ConfigurationError(`VENDURE_URL is not a valid URL: ${config.baseUrl}`);
  }
  return config;
}

function joinUrl(base, suffix) {
  return `${String(base).replace(/\/+$/, '')}/${String(suffix).replace(/^\/+/, '')}`.replace(/\/+$/, '');
}

function apiUrl(baseUrl, apiPath) {
  const base = String(baseUrl).replace(/\/+$/, '');
  const wanted = String(apiPath || '').replace(/\/+$/, '');
  if (wanted && (base === wanted || base.endsWith(wanted))) return base;
  // An origin was supplied, or the other API's endpoint: strip a known
  // endpoint suffix before appending the requested one.
  const origin = base.replace(/\/(shop|admin)-api$/, '');
  return joinUrl(origin, wanted || '');
}

function requireConfig(config, keys, purpose) {
  const missing = keys.filter((key) => !config[key]);
  if (missing.length) {
    throw new ConfigurationError(`Missing configuration for ${purpose}: ${missing.join(', ')}`, { missing });
  }
}

/* ------------------------------------------------------------------------- */
/* Dataset                                                                   */
/* ------------------------------------------------------------------------- */

/**
 * Task-brief / docs/METHODOLOGY.md profile. dataset.yaml currently declares a
 * different canonical profile; BENCH_DATASET_FILE switches to it and BENCH_*
 * overrides always win. The effective counts are recorded in the snapshot
 * provenance so a restore can never silently mix profiles.
 */
const CANONICAL_DATASET = Object.freeze({
  categories: 50,
  products: 2000,
  hotProducts: 200,
  variantsPerProduct: 5,
  coldStock: 1000000,
  hotStock: 100000,
  productImages: 1,
  customers: 5000,
  addressesPerCustomer: 2,
  staffIdentities: 64,
  customerPoolSize: 512,
  productPoolSize: 1000,
  coupons: 100,
  expiredCoupons: 2,
  historicalOrders: 50000,
  shippingMethods: 3,
  taxClasses: 2,
  seed: 42,
});

const DATASET_ENV_KEYS = Object.freeze({
  products: ['BENCH_PRODUCT_COUNT', 'BENCH_PRODUCTS'],
  variantsPerProduct: ['BENCH_VARIANTS_PER_PRODUCT'],
  categories: ['BENCH_CATEGORY_COUNT', 'BENCH_CATEGORIES'],
  customers: ['BENCH_CUSTOMER_COUNT', 'BENCH_CUSTOMERS'],
  addressesPerCustomer: ['BENCH_ADDRESSES_PER_CUSTOMER'],
  historicalOrders: ['BENCH_HISTORICAL_ORDER_COUNT', 'BENCH_HISTORICAL_ORDERS'],
  staffIdentities: ['BENCH_STAFF_POOL_SIZE'],
  hotProducts: ['BENCH_HOT_PRODUCT_COUNT', 'BENCH_HOT_PRODUCTS'],
  coupons: ['BENCH_COUPON_COUNT', 'BENCH_COUPONS'],
  expiredCoupons: ['BENCH_EXPIRED_COUPON_COUNT'],
  shippingMethods: ['BENCH_SHIPPING_METHOD_COUNT'],
  taxClasses: ['BENCH_TAX_CLASS_COUNT'],
  coldStock: ['BENCH_COLD_STOCK'],
  hotStock: ['BENCH_HOT_STOCK'],
  seed: ['BENCH_SEED', 'BENCH_DATASET_SEED'],
});

function normalizeDatasetCounts(source = {}) {
  const dataset = { ...CANONICAL_DATASET };
  for (const [key, value] of Object.entries(source || {})) {
    if (value === undefined || value === null || value === '' || !(key in CANONICAL_DATASET)) continue;
    const number = Number(value);
    if (!Number.isFinite(number) || number < 0) {
      throw new ConfigurationError(`dataset.${key} must be a non-negative number, got ${JSON.stringify(value)}`);
    }
    dataset[key] = Math.trunc(number);
  }
  return dataset;
}

function validateDataset(dataset) {
  for (const key of ['products', 'variantsPerProduct', 'customers', 'historicalOrders']) {
    if (dataset[key] < 1) throw new ConfigurationError(`dataset.${key} must be >= 1`);
  }
  if (dataset.hotProducts > dataset.products) {
    throw new ConfigurationError(`dataset.hotProducts (${dataset.hotProducts}) cannot exceed products (${dataset.products})`);
  }
  if (!Number.isFinite(dataset.seed)) throw new ConfigurationError('dataset.seed must be a fixed numeric seed');
  return dataset;
}

/** Reads the strict-YAML `canonical:` block and the legacy Markdown table. */
function parseDatasetYaml(text) {
  const labels = {
    categories: 'categories',
    products: 'products',
    'variants per product': 'variantsPerProduct',
    'stock per cold variant': 'coldStock',
    'hot sku stock': 'hotStock',
    'product images': 'productImages',
    customers: 'customers',
    'staff/admin identities': 'staffIdentities',
    'staff identities': 'staffIdentities',
    'hot products': 'hotProducts',
    'addresses per customer': 'addressesPerCustomer',
    addresses: 'addressesPerCustomer',
    coupons: 'coupons',
    'historical orders': 'historicalOrders',
    'shipping methods': 'shippingMethods',
    'tax classes/rates': 'taxClasses',
    'tax classes': 'taxClasses',
    'customer pool size': 'customerPoolSize',
    'product pool size': 'productPoolSize',
  };
  const parsed = {};
  let inCanonical = false;
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (/^canonical\s*:/.test(line)) {
      inCanonical = true;
      continue;
    }
    if (inCanonical && /^[A-Za-z_][\w-]*\s*:/.test(line) && !/^\s{2,}/.test(rawLine)) inCanonical = false;
    if (line.startsWith('|')) {
      const cells = line.split('|').map((cell) => cell.trim());
      if (cells.length < 4) continue;
      const key = labels[cells[1].toLowerCase()];
      if (!key) continue;
      const match = cells[2].replace(/,/g, '').match(/-?\d+/);
      if (match) parsed[key] = Number(match[0]);
      continue;
    }
    const pair = line.match(/^([A-Za-z_][A-Za-z0-9_]*)\s*:\s*(-?\d[\d,]*)\s*$/);
    if (!pair) continue;
    const [, label, raw] = pair;
    const normalized = label.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/[_-]+/g, ' ').toLowerCase();
    const key = labels[normalized] || labels[label.toLowerCase()];
    if (key && (inCanonical || key === 'seed')) parsed[key] = Number(raw.replace(/,/g, ''));
  }
  const seedLine = String(text || '').match(/^seed\s*:\s*(\d+)/m);
  if (seedLine) parsed.seed = Number(seedLine[1]);
  // coupon_rule is the legacy five-handle view. `coupons` in this adapter is
  // the ACTIVE count (the task profile means "100 active + 2 expired"), so a
  // file with N total coupons and E expired entries resolves to N-E active.
  const couponBlock = String(text || '').match(/^coupon_rule:\s*\n([\s\S]*?)(?=^[A-Za-z_]+:|(?![\s\S]))/m);
  if (couponBlock) {
    const block = couponBlock[1];
    const total = [...block.matchAll(/^\s*-\s*code:\s*\S+/gm)].length;
    const expired = [...block.matchAll(/^\s*expired:\s*true\s*$/gm)].length;
    if (total > 0) {
      parsed.expiredCoupons = expired;
      parsed.coupons = Math.max(0, total - expired);
    }
  }
  // coupon_scheme is authoritative when present.
  const couponScheme = String(text || '').match(/^coupon_scheme:\s*\n([\s\S]*?)(?=^[A-Za-z_]+:|(?![\s\S]))/m);
  if (couponScheme) {
    const active = couponScheme[1].match(/^\s*active:\s*(\d+)\s*$/m);
    const expired = couponScheme[1].match(/^\s*expired:\s*(\d+)\s*$/m);
    if (active) parsed.coupons = Number(active[1]);
    if (expired) parsed.expiredCoupons = Number(expired[1]);
  }
  return parsed;
}

function datasetEnvOverrides(env = {}) {
  const overrides = {};
  for (const [key, names] of Object.entries(DATASET_ENV_KEYS)) {
    for (const name of names) {
      const value = env[name];
      if (value === undefined || value === null || value === '') continue;
      const number = Number(value);
      if (!Number.isFinite(number) || number < 0) {
        throw new ConfigurationError(`${name} must be a non-negative number, got ${JSON.stringify(value)}`);
      }
      overrides[key] = Math.trunc(number);
      break;
    }
  }
  return overrides;
}

function resolveDataset(ctx = {}) {
  const env = ctx.env || process.env;
  // dataset.yaml is the single source of truth; BENCH_DATASET_FILE may point at
  // another copy but a missing file is a hard error, never a silent fallback.
  const datasetFile = ctx.datasetFile || env.BENCH_DATASET_FILE || DATASET_YAML_PATH;
  let fromFile = {};
  let rawText = '';
  try {
    rawText = fs.readFileSync(datasetFile, 'utf8');
    fromFile = parseDatasetYaml(rawText);
  } catch (error) {
    throw new ConfigurationError(`cannot read dataset file ${datasetFile}: ${error.message}`);
  }
  const envOverrides = datasetEnvOverrides(env);
  const ctxOverrides = ctx.dataset || {};
  const merged = normalizeDatasetCounts({ ...fromFile, ...envOverrides, ...ctxOverrides });
  const productsOverridden = envOverrides.products !== undefined || ctxOverrides.products !== undefined;
  const hotOverridden = envOverrides.hotProducts !== undefined || ctxOverrides.hotProducts !== undefined;
  if (productsOverridden && !hotOverridden && merged.products !== CANONICAL_DATASET.products) {
    merged.hotProducts = Math.min(
      merged.products,
      Math.max(1, Math.round((merged.products * CANONICAL_DATASET.hotProducts) / CANONICAL_DATASET.products)),
    );
  }
  validateDataset(merged);
  return {
    dataset: merged,
    datasetHash: crypto.createHash('sha256').update(JSON.stringify(merged)).digest('hex'),
    datasetSpecHash: crypto.createHash('sha256').update(rawText).digest('hex'),
    source: datasetFile,
  };
}

/* ------------------------------------------------------------------------- */
/* Small utilities                                                           */
/* ------------------------------------------------------------------------- */

function pad(value, width = 5) {
  return String(value).padStart(width, '0');
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, Number(value)));
}

function chunk(items, size) {
  const result = [];
  for (let index = 0; index < items.length; index += size) result.push(items.slice(index, index + size));
  return result;
}

async function pool(items, limit, worker) {
  const results = new Array(items.length);
  let cursor = 0;
  const runners = Array.from({ length: Math.min(Math.max(1, limit), items.length) }, async () => {
    while (true) {
      const index = cursor;
      cursor += 1;
      if (index >= items.length) return;
      results[index] = await worker(items[index], index);
    }
  });
  await Promise.all(runners);
  return results;
}

function sleepMs(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function execFileAsync(file, args, options = {}) {
  return new Promise((resolve, reject) => {
    execFile(
      file,
      args,
      { timeout: options.timeout || 300000, maxBuffer: 64 * 1024 * 1024, ...options },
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

function encodeCursor(offset) {
  return Buffer.from(JSON.stringify({ offset }), 'utf8').toString('base64url');
}

function decodeCursor(cursor, fallbackPage) {
  if (cursor === undefined || cursor === null || cursor === '') {
    if (fallbackPage !== undefined && fallbackPage !== null) {
      const page = Math.max(1, Number(fallbackPage) || 1);
      return (page - 1) * DEFAULT_PAGE_SIZE;
    }
    return 0;
  }
  if (typeof cursor === 'number') return cursor;
  try {
    const parsed = JSON.parse(Buffer.from(String(cursor), 'base64url').toString('utf8'));
    if (Number.isInteger(parsed.offset)) return parsed.offset;
  } catch {
    /* fall through */
  }
  const numeric = Number(cursor);
  return Number.isInteger(numeric) ? numeric : 0;
}

function pageSizeOf(args = {}) {
  const size = Number(args.pageSize ?? args.limit ?? args.take ?? DEFAULT_PAGE_SIZE);
  return Math.max(1, Math.min(200, Number.isFinite(size) ? Math.trunc(size) : DEFAULT_PAGE_SIZE));
}

/** Vendure Money is integer minor units. Never use floats for money. */
function toMinorUnits(value) {
  if (value === undefined || value === null || value === '') return undefined;
  // Numbers come from the GraphQL Money scalar and are already minor units.
  if (typeof value === 'number') return Number.isInteger(value) ? value : Math.round(value * 100);
  // Strings are canonical decimal major units ("100" = 100.00, "19.99").
  const text = String(value).trim();
  const match = text.match(/^(-?)(\d+)(?:\.(\d{1,2}))?$/);
  if (!match) throw new ConfigurationError(`invalid money value: ${JSON.stringify(value)}`);
  const sign = match[1] === '-' ? -1 : 1;
  const whole = Number(match[2]);
  const cents = Number((match[3] || '').padEnd(2, '0'));
  return sign * (whole * 100 + cents);
}

function fromMinorUnits(minor) {
  if (minor === undefined || minor === null) return null;
  const value = Number(minor);
  if (!Number.isFinite(value)) return null;
  const sign = value < 0 ? '-' : '';
  const abs = Math.abs(Math.trunc(value));
  return `${sign}${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, '0')}`;
}

function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
}

function hmacHex(secret, payload) {
  return crypto.createHmac('sha256', String(secret)).update(payload).digest('hex');
}

function safeEqualHex(a, b) {
  const left = Buffer.from(String(a || ''), 'utf8');
  const right = Buffer.from(String(b || ''), 'utf8');
  return left.length === right.length && left.length > 0 && crypto.timingSafeEqual(left, right);
}

function mulberry32(seed) {
  let state = Number(seed) >>> 0;
  return function random() {
    state += 0x6d2b79f5;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/* ------------------------------------------------------------------------- */
/* Tagging                                                                   */
/* ------------------------------------------------------------------------- */

function tagRequest(ctx, fields) {
  const record = { platform: PLATFORM, ...fields };
  const isAuthWork = ['login', 'refresh', 'logout', 'adminLogin'].includes(record.operation);
  if (ctx && ctx.family && record.family !== 'setup' && !isAuthWork) record.family = ctx.family;
  if (ctx && ctx.family === 'setup' && isAuthWork) record.family = 'setup';
  for (const key of ['family', 'operation', 'route', 'step']) {
    if (!record[key]) throw new ConfigurationError(`HTTP request is missing the "${key}" tag`, { tags: record });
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

const httpAgent = new http.Agent({ keepAlive: true, maxSockets: 128 });
const httpsAgent = new https.Agent({ keepAlive: true, maxSockets: 128 });

async function httpRequest(config, ctx, options) {
  const {
    method = 'POST',
    url,
    headers = {},
    body,
    tags,
    timeoutMs = config.timeoutMs,
    session = null,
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
  if (session && session.token) requestHeaders.authorization = `Bearer ${session.token}`;
  if (session && session.cookies && Object.keys(session.cookies).length) {
    requestHeaders.cookie = Object.entries(session.cookies).map(([name, value]) => `${name}=${value}`).join('; ');
  }
  if (config.channelToken) requestHeaders['vendure-token'] = String(config.channelToken);
  if (tags.family === 'setup') requestHeaders.connection = 'close';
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
          const result = {
            status: response.statusCode,
            headers: response.headers,
            body: Buffer.concat(chunks).toString('utf8'),
            durationMs,
            tags,
          };
          captureSessionToken(session, response.headers);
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
    request.setTimeout(timeoutMs, () => request.destroy(new Error(`request timed out after ${timeoutMs}ms`)));
    request.on('error', (error) => {
      reject(
        new TransportError('TRANSPORT_ERROR', `Vendure request failed: ${error.message}`, {
          tags,
          durationMs: Number(process.hrtime.bigint() - startedAt) / 1e6,
          cause: error.message,
        }),
      );
    });
    if (payload) request.write(payload);
    request.end();
  });
}

function captureSessionToken(session, headers = {}) {
  if (!session) return;
  const token = headers['vendure-auth-token'];
  if (token) {
    session.token = Array.isArray(token) ? token[0] : String(token);
    session.authMethod = 'bearer';
  }
  const setCookie = headers['set-cookie'];
  if (setCookie) {
    session.cookies = session.cookies || {};
    for (const cookie of Array.isArray(setCookie) ? setCookie : [setCookie]) {
      const pair = String(cookie).split(';')[0];
      const index = pair.indexOf('=');
      if (index > 0) session.cookies[pair.slice(0, index).trim()] = pair.slice(index + 1).trim();
    }
    if (Object.keys(session.cookies).length) session.authMethod = session.authMethod || 'cookie';
  }
}

/* ------------------------------------------------------------------------- */
/* GraphQL                                                                   */
/* ------------------------------------------------------------------------- */

function parseGraphQLResponse(response, tags) {
  const { status, body } = response;
  let json;
  try {
    json = body ? JSON.parse(body) : {};
  } catch {
    if (status === 401 || status === 403) {
      throw new AuthError(`HTTP_${status}`, `Vendure rejected the request (HTTP ${status})`, { tags, status });
    }
    if ([400, 404, 405, 422].includes(status)) {
      throw new ExpectedNegativeError('HTTP_4XX', `Vendure returned HTTP ${status}`, { tags, status });
    }
    throw new TransportError('INVALID_JSON', `Vendure returned a non-JSON response (HTTP ${status})`, { tags, status });
  }
  if (status === 401 || status === 403) {
    throw new AuthError(`HTTP_${status}`, `Vendure rejected the request (HTTP ${status})`, { tags, status });
  }
  if (status === 429) {
    throw new PlatformError('RATE_LIMITED', 'Vendure rate limited the request', { tags, status });
  }
  if (status >= 500) {
    throw new TransportError('HTTP_5XX', `Vendure returned HTTP ${status}`, { tags, status });
  }
  if (status >= 400 && !(json.errors && json.errors.length)) {
    throw new ExpectedNegativeError('HTTP_4XX', `Vendure returned HTTP ${status}`, { tags, status });
  }
  return json;
}

const AUTH_GRAPHQL_CODES = new Set([
  'UNAUTHORIZED',
  'FORBIDDEN',
  'NOT_VERIFIED_ERROR',
  'SESSION_EXPIRED_ERROR',
  'CHANNEL_NOT_FOUND_ERROR',
]);

function graphQLError(errors, tags) {
  const first = errors[0] || {};
  const code = first.extensions?.code || first.extensions?.errorCode || 'GRAPHQL_ERROR';
  const message = first.message || 'Unknown GraphQL error';
  const details = {
    tags,
    errors: errors.map((error) => ({ message: error.message, code: error.extensions?.code, path: error.path })),
  };
  if (AUTH_GRAPHQL_CODES.has(code)) return new AuthError(code, message, details);
  if (['GRAPHQL_ERROR', 'BAD_USER_INPUT', 'VALIDATION_ERROR', 'NOT_FOUND'].includes(code)) {
    return new ExpectedNegativeError(code, message, details);
  }
  return new PlatformError(code, message, details);
}

function isRetryableSetupError(error) {
  if (!error || error.expected === true) return false;
  if (error instanceof TransportError) return true;
  if (error.code === 'RATE_LIMITED') return true;
  const status = Number(error.status ?? error.details?.status);
  return status === 408 || status === 429 || status >= 500;
}

async function withSetupRetry(tags, run) {
  const attempts = tags && tags.family === 'setup' ? SETUP_MAX_ATTEMPTS : 1;
  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return await run();
    } catch (error) {
      lastError = error;
      if (attempt === attempts || !isRetryableSetupError(error)) throw error;
      await sleepMs(SETUP_RETRY_BASE_MS * attempt);
    }
  }
  throw lastError;
}

async function gql(config, ctx, session, options) {
  const { api = 'shop', query, variables = {}, operationName, tags } = options;
  if (!tags) throw new ConfigurationError('gql requires tags');
  const url = api === 'admin' ? config.adminApiUrl : config.shopApiUrl;
  const run = async () => {
    const response = await httpRequest(config, ctx, {
      method: 'POST',
      url,
      headers: { 'content-type': 'application/json' },
      body: { query, variables, operationName },
      tags,
      session,
    });
    const json = parseGraphQLResponse(response, tags);
    if (json.errors && json.errors.length) throw graphQLError(json.errors, tags);
    if (!json.data) throw new PlatformError('EMPTY_DATA', 'Vendure returned no data', { tags });
    return json.data;
  };
  return withSetupRetry(tags, run);
}

/* ------------------------------------------------------------------------- */
/* Sessions                                                                  */
/* ------------------------------------------------------------------------- */

const credentialCache = new WeakMap();

function newSession(fields = {}) {
  return {
    platform: PLATFORM,
    kind: fields.kind || 'customer',
    email: fields.email || null,
    username: fields.username || null,
    api: fields.api || (fields.kind === 'staff' || fields.kind === 'admin' ? 'admin' : 'shop'),
    token: fields.token || null,
    cookies: {},
    userId: fields.userId || null,
    identifier: fields.identifier || null,
    cartId: null,
    orderId: null,
    orderCode: null,
    variantCache: {},
    createdAt: Date.now(),
  };
}

function sessionFor(ctx, session) {
  if (session) return session;
  if (!ctx || !ctx.state) return null;
  if (!ctx.state.guestSession) {
    const explicit = ctx.state.guestEmail || ctx.guestEmail || '';
    const guestEmail = explicit || `bench-guest-${crypto.randomUUID()}@bench.invalid`;
    ctx.state.guestSession = newSession({ kind: 'guest', email: guestEmail });
  }
  return ctx.state.guestSession;
}

function requireSession(session, operation) {
  if (!session || !session.token) {
    throw new AuthError('NO_SESSION', `${operation} requires an authenticated session`);
  }
  return session;
}

/* ------------------------------------------------------------------------- */
/* GraphQL documents                                                         */
/* ------------------------------------------------------------------------- */

// Customer addresses and order addresses are different GraphQL types:
// CustomerAddress exposes id/default flags, OrderAddress does not; both
// expose country, but only OrderAddress has a flat countryCode.
const CUSTOMER_ADDRESS_FIELDS = `id fullName company streetLine1 streetLine2 city province postalCode phoneNumber
  defaultShippingAddress defaultBillingAddress country { id code name }`;

const ORDER_ADDRESS_FIELDS = `fullName company streetLine1 streetLine2 city province postalCode phoneNumber countryCode country`;

const ORDER_FIELDS = `id code state active total totalWithTax subTotalWithTax currencyCode couponCodes
  lines {
    id quantity unitPrice unitPriceWithTax linePrice linePriceWithTax
    productVariant { id sku name product { id name slug } }
  }
  customer { id emailAddress }
  shippingAddress { ${ORDER_ADDRESS_FIELDS} }
  billingAddress { ${ORDER_ADDRESS_FIELDS} }
  shippingLines { id price priceWithTax shippingMethod { id name } }`;

const ADMIN_ORDER_FIELDS = `id code state active total totalWithTax currencyCode orderPlacedAt
  customer { id emailAddress }
  payments { id method state amount transactionId errorMessage createdAt }`;

const PRODUCT_FIELDS = `id name slug description createdAt updatedAt
  featuredAsset { id preview }
  collections { id name slug }
  variants { id name sku price priceWithTax stockLevel }`;

const Q = {
  ACTIVE_CHANNEL: `query BenchActiveChannel {
    activeChannel { id code }
  }`,

  HOME: `query BenchHome($take: Int!) {
    activeChannel { id code }
    activeOrder { ${ORDER_FIELDS} }
    products(options: { take: $take }) { totalItems items { ${PRODUCT_FIELDS} } }
    collections(options: { take: $take }) { totalItems items { id name slug } }
  }`,

  PRODUCTS: `query BenchProducts($take: Int!, $skip: Int!) {
    products(options: { take: $take, skip: $skip }) {
      totalItems
      items { ${PRODUCT_FIELDS} }
    }
  }`,

  PRODUCT: `query BenchProduct($id: ID, $slug: String) {
    product(id: $id, slug: $slug) { ${PRODUCT_FIELDS} }
  }`,

  SEARCH: `query BenchSearch($input: SearchInput!) {
    search(input: $input) {
      totalItems
      items {
        productId productName slug productVariantId productVariantName sku score
        price { ... on SinglePrice { value } ... on PriceRange { min max } }
        priceWithTax { ... on SinglePrice { value } ... on PriceRange { min max } }
      }
    }
  }`,

  ACTIVE_ORDER: `query BenchActiveOrder { activeOrder { ${ORDER_FIELDS} } }`,

  ADD_ITEM: `mutation BenchAddItem($variantId: ID!, $quantity: Int!) {
    addItemToOrder(productVariantId: $variantId, quantity: $quantity) {
      ... on Order { ${ORDER_FIELDS} }
      ... on ErrorResult { errorCode message }
      ... on InsufficientStockError { quantityAvailable }
      ... on OrderLimitError { maxItems }
    }
  }`,

  ADJUST_LINE: `mutation BenchAdjustLine($lineId: ID!, $quantity: Int!) {
    adjustOrderLine(orderLineId: $lineId, quantity: $quantity) {
      ... on Order { ${ORDER_FIELDS} }
      ... on ErrorResult { errorCode message }
      ... on InsufficientStockError { quantityAvailable }
    }
  }`,

  REMOVE_LINE: `mutation BenchRemoveLine($lineId: ID!) {
    removeOrderLine(orderLineId: $lineId) {
      ... on Order { ${ORDER_FIELDS} }
      ... on ErrorResult { errorCode message }
    }
  }`,

  APPLY_COUPON: `mutation BenchApplyCoupon($code: String!) {
    applyCouponCode(couponCode: $code) {
      ... on Order { ${ORDER_FIELDS} }
      ... on ErrorResult { errorCode message }
    }
  }`,

  REMOVE_COUPON: `mutation BenchRemoveCoupon($code: String!) {
    removeCouponCode(couponCode: $code) {
      ... on Order { ${ORDER_FIELDS} }
      ... on ErrorResult { errorCode message }
    }
  }`,

  LOGIN: `mutation BenchLogin($username: String!, $password: String!) {
    login(username: $username, password: $password) {
      ... on CurrentUser { id identifier }
      ... on ErrorResult { errorCode message }
    }
  }`,

  LOGOUT: `mutation BenchLogout { logout { success } }`,

  ACTIVE_CUSTOMER: `query BenchActiveCustomer {
    activeCustomer { id firstName lastName emailAddress phoneNumber
      addresses { ${CUSTOMER_ADDRESS_FIELDS} }
    }
    activeOrder { ${ORDER_FIELDS} }
  }`,

  ADMIN_ME: `query BenchAdminMe { me { id identifier } }`,

  REGISTER: `mutation BenchRegister($input: RegisterCustomerInput!) {
    registerCustomerAccount(input: $input) {
      ... on Success { success }
      ... on ErrorResult { errorCode message }
    }
  }`,

  SET_CUSTOMER: `mutation BenchSetCustomer($input: CreateCustomerInput!) {
    setCustomerForOrder(input: $input) {
      ... on Order { id code state }
      ... on ErrorResult { errorCode message }
    }
  }`,

  SET_SHIPPING_ADDRESS: `mutation BenchSetShippingAddress($input: CreateAddressInput!) {
    setOrderShippingAddress(input: $input) {
      ... on Order { id code state }
      ... on ErrorResult { errorCode message }
    }
  }`,

  SET_BILLING_ADDRESS: `mutation BenchSetBillingAddress($input: CreateAddressInput!) {
    setOrderBillingAddress(input: $input) {
      ... on Order { id code state }
      ... on ErrorResult { errorCode message }
    }
  }`,

  ELIGIBLE_SHIPPING_METHODS: `query BenchEligibleShippingMethods {
    eligibleShippingMethods { id name price priceWithTax }
  }`,

  SET_SHIPPING_METHOD: `mutation BenchSetShippingMethod($id: [ID!]!) {
    setOrderShippingMethod(shippingMethodId: $id) {
      ... on Order { id code state totalWithTax }
      ... on ErrorResult { errorCode message }
    }
  }`,

  ELIGIBLE_PAYMENT_METHODS: `query BenchEligiblePaymentMethods {
    eligiblePaymentMethods { id code name isEligible }
  }`,

  TRANSITION_ORDER: `mutation BenchTransitionOrder($state: String!) {
    transitionOrderToState(state: $state) {
      ... on Order { id code state totalWithTax }
      ... on ErrorResult { errorCode message }
    }
  }`,

  ADD_PAYMENT: `mutation BenchAddPayment($input: PaymentInput!) {
    addPaymentToOrder(input: $input) {
      ... on Order { id code state totalWithTax }
      ... on ErrorResult { errorCode message }
      ... on PaymentFailedError { paymentErrorMessage }
      ... on PaymentDeclinedError { paymentErrorMessage }
      ... on IneligiblePaymentMethodError { eligibilityCheckerMessage }
    }
  }`,

  ADMIN_ORDERS: `query BenchAdminOrders($options: OrderListOptions) {
    orders(options: $options) {
      totalItems
      items { ${ADMIN_ORDER_FIELDS} }
    }
  }`,

  ADMIN_ORDER: `query BenchAdminOrder($id: ID!) {
    order(id: $id) { ${ADMIN_ORDER_FIELDS} }
  }`,

  ADMIN_PRODUCT_VARIANTS: `query BenchAdminVariants($options: ProductVariantListOptions) {
    productVariants(options: $options) {
      totalItems
      items { id sku price stockOnHand product { id name } }
    }
  }`,

  ADMIN_VARIANT: `query BenchAdminVariant($id: ID!) {
    productVariant(id: $id) { id sku price stockOnHand product { id name } }
  }`,

  ADMIN_UPDATE_VARIANT: `mutation BenchUpdateVariant($input: UpdateProductVariantInput!) {
    updateProductVariant(input: $input) { id sku price stockOnHand }
  }`,

  ADMIN_PRODUCTS: `query BenchAdminProducts($options: ProductListOptions) {
    products(options: $options) { totalItems items { id name slug enabled variants { id sku price stockOnHand } } }
  }`,

  ADMIN_CUSTOMERS: `query BenchAdminCustomers($options: CustomerListOptions) {
    customers(options: $options) { totalItems items { id firstName lastName emailAddress phoneNumber } }
  }`,

  ADMIN_PROMOTIONS: `query BenchAdminPromotions($options: PromotionListOptions) {
    promotions(options: $options) { totalItems items { id name couponCode enabled usageLimit startsAt endsAt } }
  }`,

  ADMIN_COLLECTIONS: `query BenchAdminCollections($options: CollectionListOptions) {
    collections(options: $options) { totalItems items { id name slug } }
  }`,

  ADMIN_FACETS: `query BenchAdminFacets($options: FacetListOptions) {
    facets(options: $options) { totalItems items { id name code } }
  }`,

  ADMIN_CHANNELS: `query BenchAdminChannels { channels { items { id code token } } }`,

  ADMIN_STOCK_LOCATIONS: `query BenchAdminStockLocations($options: StockLocationListOptions) {
    stockLocations(options: $options) { totalItems items { id name } }
  }`,

  ADMIN_SHIPPING_METHODS: `query BenchAdminShippingMethods($options: ShippingMethodListOptions) {
    shippingMethods(options: $options) { totalItems items { id name code } }
  }`,

  ADMIN_PAYMENT_METHODS: `query BenchAdminPaymentMethods($options: PaymentMethodListOptions) {
    paymentMethods(options: $options) { totalItems items { id code name enabled } }
  }`,

  ADMIN_ORDER_HISTORY: `query BenchAdminOrderHistory($id: ID!) {
    order(id: $id) { id code state totalWithTax payments { id method state amount transactionId } }
  }`,

  ADMIN_ADD_NOTE: `mutation BenchAddNote($input: AddNoteToOrderInput!) {
    addNoteToOrder(input: $input) { id }
  }`,

  ADMIN_CANCEL_ORDER: `mutation BenchCancelOrder($input: CancelOrderInput!) {
    cancelOrder(input: $input) {
      ... on Order { id state }
      ... on ErrorResult { errorCode message }
    }
  }`,

  ADMIN_REFUND_ORDER: `mutation BenchRefundOrder($input: RefundOrderInput!) {
    refundOrder(input: $input) {
      ... on Refund { id amount state }
      ... on ErrorResult { errorCode message }
    }
  }`,

  ADMIN_FULFILL_ORDER: `mutation BenchFulfillOrder($input: FulfillOrderInput!) {
    fulfillOrder(input: $input) {
      ... on Fulfillment { id state method }
      ... on ErrorResult { errorCode message }
    }
  }`,

  ADMIN_UPDATE_CUSTOMER: `mutation BenchUpdateCustomer($input: UpdateCustomerInput!) {
    updateCustomer(input: $input) { id emailAddress firstName lastName }
  }`,

  ADMIN_UPDATE_PROMOTION: `mutation BenchUpdatePromotion($input: UpdatePromotionInput!) {
    updatePromotion(input: $input) { id name couponCode enabled }
  }`,
};

/* ------------------------------------------------------------------------- */
/* Normalisers                                                               */
/* ------------------------------------------------------------------------- */

function normalizeVariant(variant) {
  if (!variant) return null;
  return {
    id: variant.id,
    sku: variant.sku ?? null,
    name: variant.name ?? null,
    price: fromMinorUnits(variant.price),
    priceMinor: variant.price ?? null,
    priceWithTax: fromMinorUnits(variant.priceWithTax),
    stockLevel: variant.stockLevel ?? null,
    stockOnHand: variant.stockOnHand ?? null,
  };
}

function normalizeProduct(product) {
  if (!product) return null;
  const variants = (product.variants || []).map(normalizeVariant);
  const first = variants[0] || null;
  return {
    id: product.id,
    name: product.name,
    slug: product.slug,
    description: product.description ?? null,
    enabled: product.enabled ?? true,
    featuredAsset: product.featuredAsset ?? null,
    collections: (product.collections || []).map((collection) => ({
      id: collection.id,
      name: collection.name,
      slug: collection.slug,
    })),
    variants,
    variantId: first ? first.id : null,
    price: first ? first.price : null,
    priceMinor: first ? first.priceMinor : null,
    totalVariants: variants.length,
  };
}

function normalizeOrderLine(line) {
  if (!line) return null;
  return {
    lineId: line.id,
    id: line.id,
    variantId: line.productVariant?.id ?? null,
    sku: line.productVariant?.sku ?? null,
    productId: line.productVariant?.product?.id ?? null,
    productName: line.productVariant?.product?.name ?? null,
    variantName: line.productVariant?.name ?? null,
    quantity: line.quantity,
    unitPrice: fromMinorUnits(line.unitPrice),
    unitPriceWithTax: fromMinorUnits(line.unitPriceWithTax),
    linePrice: fromMinorUnits(line.linePrice),
    linePriceWithTax: fromMinorUnits(line.linePriceWithTax),
  };
}

function normalizeOrder(order) {
  if (!order) return null;
  return {
    cartId: order.id,
    orderId: order.id,
    id: order.id,
    code: order.code ?? null,
    orderNumber: order.code ?? null,
    state: order.state ?? null,
    active: order.active ?? null,
    currency: order.currencyCode ?? null,
    total: fromMinorUnits(order.total),
    totalWithTax: fromMinorUnits(order.totalWithTax),
    totalMinor: order.total ?? null,
    totalWithTaxMinor: order.totalWithTax ?? null,
    couponCodes: order.couponCodes || [],
    lines: (order.lines || []).map(normalizeOrderLine),
    items: (order.lines || []).map(normalizeOrderLine),
    customer: order.customer ? { id: order.customer.id, email: order.customer.emailAddress } : null,
    shippingAddress: order.shippingAddress ? normalizeAddress(order.shippingAddress) : null,
    billingAddress: order.billingAddress ? normalizeAddress(order.billingAddress) : null,
    shippingLines: (order.shippingLines || []).map((line) => ({
      id: line.id,
      price: fromMinorUnits(line.price),
      priceWithTax: fromMinorUnits(line.priceWithTax),
      methodId: line.shippingMethod?.id ?? null,
      methodName: line.shippingMethod?.name ?? null,
    })),
    payments: (order.payments || []).map(normalizePayment),
  };
}

function normalizePayment(payment) {
  if (!payment) return null;
  return {
    id: payment.id,
    method: payment.method,
    state: payment.state,
    amount: fromMinorUnits(payment.amount),
    amountMinor: payment.amount ?? null,
    transactionId: payment.transactionId ?? null,
    errorMessage: payment.errorMessage ?? null,
    createdAt: payment.createdAt ?? null,
  };
}

function normalizeAddress(address) {
  if (!address) return null;
  return {
    id: address.id,
    fullName: address.fullName ?? null,
    company: address.company ?? null,
    streetLine1: address.streetLine1 ?? null,
    streetLine2: address.streetLine2 ?? null,
    city: address.city ?? null,
    province: address.province ?? null,
    postalCode: address.postalCode ?? null,
    phoneNumber: address.phoneNumber ?? null,
    countryCode: address.country?.code ?? null,
    countryName: address.country?.name ?? null,
    defaultShippingAddress: address.defaultShippingAddress ?? false,
    defaultBillingAddress: address.defaultBillingAddress ?? false,
  };
}

function addressInput(address = {}) {
  return {
    fullName: address.fullName || address.full_name || address.name || 'Bench Customer',
    company: address.company || address.companyName || undefined,
    streetLine1: address.streetLine1 || address.street_line1 || address.address1 || address.address_1 || '1 Bench Street',
    streetLine2: address.streetLine2 || address.street_line2 || address.address2 || undefined,
    city: address.city || 'Mumbai',
    province: address.province || address.state || 'Maharashtra',
    postalCode: address.postalCode || address.postal_code || address.zip || '400001',
    countryCode: address.countryCode || address.country_code || address.country || 'IN',
    phoneNumber: address.phoneNumber || address.phone || '9876543210',
    defaultShippingAddress: address.defaultShippingAddress ?? undefined,
    defaultBillingAddress: address.defaultBillingAddress ?? undefined,
  };
}

function normalizeConnection(connection, key, normalizer) {
  if (!connection) return { items: [], total: 0, nextCursor: null };
  return {
    items: (connection.items || []).map((item) => (normalizer ? normalizer(item) : item)),
    total: connection.totalItems ?? 0,
    nextCursor: null,
  };
}

/* ------------------------------------------------------------------------- */
/* Union / ErrorResult handling                                              */
/* ------------------------------------------------------------------------- */

const INTERNAL_ERROR_CODES = new Set(['INTERNAL_SERVER_ERROR', 'UNKNOWN_ERROR']);

function resultOrError(result, tags, field) {
  if (!result) throw new PlatformError('EMPTY_PAYLOAD', `Vendure returned no payload for ${field}`, { tags });
  if (result.errorCode) {
    const code = result.errorCode;
    const message = result.message || result.paymentErrorMessage || result.eligibilityCheckerMessage || code;
    const details = { tags, field, ...result };
    if (AUTH_GRAPHQL_CODES.has(code)) throw new AuthError(code, message, details);
    if (INTERNAL_ERROR_CODES.has(code)) throw new PlatformError(code, message, details);
    throw new ExpectedNegativeError(code, message, details);
  }
  return result;
}

/* ------------------------------------------------------------------------- */
/* Catalog                                                                   */
/* ------------------------------------------------------------------------- */

async function init(ctx) {
  const config = resolveConfig(ctx);
  const tags = tagRequest(ctx, { family: 'setup', operation: 'init', route: 'graphql:shop.activeChannel', step: 'request' });
  const data = await gql(config, ctx, null, { api: 'shop', query: Q.ACTIVE_CHANNEL, tags });
  return {
    platform: PLATFORM,
    adapterVersion: ADAPTER_VERSION,
    contractVersion: CONTRACT_VERSION,
    vendureVersion: VENDURE_VERSION,
    apiUrl: config.shopApiUrl,
    adminApiUrl: config.adminApiUrl,
    reachable: true,
    activeChannel: data.activeChannel || null,
    payment: {
      mode: 'mock-gateway',
      methodCode: config.paymentMethodCode,
      fallback: config.paymentFallback,
    },
  };
}

async function home(ctx, session) {
  const config = resolveConfig(ctx);
  session = sessionFor(ctx, session);
  const data = await gql(config, ctx, session, {
    api: 'shop',
    query: Q.HOME,
    variables: { take: 6 },
    tags: tagRequest(ctx, { family: 'catalog_reads', operation: 'home', route: 'graphql:shop.home', step: 'request' }),
  });
  return {
    activeChannel: data.activeChannel || null,
    activeOrder: normalizeOrder(data.activeOrder),
    products: (data.products?.items || []).map(normalizeProduct),
    collections: data.collections?.items || [],
  };
}

async function catalogList(ctx, session, args = {}) {
  const config = resolveConfig(ctx);
  session = sessionFor(ctx, session);
  const take = pageSizeOf(args);
  const offset = decodeCursor(args.cursor, args.page);
  const data = await gql(config, ctx, session, {
    api: 'shop',
    query: Q.PRODUCTS,
    variables: { take, skip: offset },
    tags: tagRequest(ctx, {
      family: 'catalog_reads',
      operation: 'catalogList',
      route: 'graphql:shop.products',
      step: offset ? 'page' : 'first',
    }),
  });
  const items = (data.products?.items || []).map(normalizeProduct);
  const total = data.products?.totalItems ?? items.length;
  const nextOffset = offset + items.length;
  return {
    items,
    total,
    count: items.length,
    nextCursor: nextOffset < total && items.length ? encodeCursor(nextOffset) : null,
  };
}

async function search(ctx, session, args = {}) {
  const config = resolveConfig(ctx);
  session = sessionFor(ctx, session);
  const term = args.query ?? args.term ?? args.q;
  if (!term) throw new ConfigurationError('search requires a query term');
  const take = pageSizeOf(args);
  const offset = decodeCursor(args.cursor, args.page);
  const data = await gql(config, ctx, session, {
    api: 'shop',
    query: Q.SEARCH,
    variables: { input: { term: String(term), take, skip: offset, groupByProduct: true } },
    tags: tagRequest(ctx, { family: 'catalog_reads', operation: 'search', route: 'graphql:shop.search', step: 'request' }),
  });
  const priceOf = (price) => (price ? price.value ?? price.min ?? null : null);
  const items = (data.search?.items || []).map((item) => ({
    id: item.productId,
    name: item.productName,
    slug: item.slug,
    variantId: item.productVariantId ?? null,
    sku: item.sku ?? null,
    price: priceOf(item.price) === null ? null : fromMinorUnits(priceOf(item.price)),
    priceWithTax: priceOf(item.priceWithTax) === null ? null : fromMinorUnits(priceOf(item.priceWithTax)),
    score: item.score ?? null,
  }));
  const total = data.search?.totalItems ?? items.length;
  const nextOffset = offset + items.length;
  return { items, total, nextCursor: nextOffset < total && items.length ? encodeCursor(nextOffset) : null };
}

async function productDetail(ctx, session, args = {}) {
  const config = resolveConfig(ctx);
  session = sessionFor(ctx, session);
  const productId = args.productId ?? args.id ?? null;
  const slug = args.slug ?? null;
  if (!productId && !slug) throw new ConfigurationError('productDetail requires productId or slug');
  const data = await gql(config, ctx, session, {
    api: 'shop',
    query: Q.PRODUCT,
    variables: { id: productId, slug },
    tags: tagRequest(ctx, { family: 'catalog_reads', operation: 'productDetail', route: 'graphql:shop.product', step: 'request' }),
  });
  if (!data.product) {
    throw new ExpectedNegativeError('PRODUCT_NOT_FOUND', `product ${productId || slug} not found`);
  }
  return normalizeProduct(data.product);
}

/* ------------------------------------------------------------------------- */
/* Cart                                                                      */
/* ------------------------------------------------------------------------- */

async function getActiveOrder(config, ctx, session) {
  const data = await gql(config, ctx, session, {
    api: 'shop',
    query: Q.ACTIVE_ORDER,
    tags: tagRequest(ctx, { family: 'cart', operation: 'cartGet', route: 'graphql:shop.activeOrder', step: 'request' }),
  });
  return normalizeOrder(data.activeOrder);
}

function cartResult(order, tags) {
  const payload = resultOrError(order, tags, 'order');
  const normalized = normalizeOrder(payload);
  if (payload.id && payload.code) {
    // Order payloads carry id/code; ErrorResults never reach here.
    normalized.cartId = payload.id;
  }
  return normalized;
}

async function resolveVariantId(config, ctx, session, args = {}) {
  if (args.variantId) return args.variantId;
  const productId = args.productId ?? args.id;
  if (!productId) throw new ConfigurationError('cartAdd requires productId or variantId');
  const cache = session ? (session.variantCache = session.variantCache || {}) : {};
  const cached = cache[productId];
  if (cached && cached.length) {
    return cached[clamp(args.variantIndex ?? 0, 0, cached.length - 1)];
  }
  const data = await gql(config, ctx, session, {
    api: 'shop',
    query: Q.PRODUCT,
    variables: { id: productId, slug: null },
    tags: tagRequest(ctx, { family: 'cart', operation: 'cartAdd', route: 'graphql:shop.product', step: 'resolve-variant' }),
  });
  if (!data.product || !(data.product.variants || []).length) {
    throw new ExpectedNegativeError('PRODUCT_NOT_FOUND', `product ${productId} has no sellable variant`);
  }
  const variants = data.product.variants.map((variant) => variant.id);
  cache[productId] = variants;
  if (args.sku) {
    const match = data.product.variants.find((variant) => variant.sku === args.sku);
    if (!match) throw new ExpectedNegativeError('VARIANT_NOT_FOUND', `no variant with sku ${args.sku} on product ${productId}`);
    return match.id;
  }
  return variants[clamp(args.variantIndex ?? 0, 0, variants.length - 1)];
}

async function cartGet(ctx, session) {
  const config = resolveConfig(ctx);
  session = sessionFor(ctx, session);
  return getActiveOrder(config, ctx, session);
}

async function cartAdd(ctx, session, args = {}) {
  const config = resolveConfig(ctx);
  session = sessionFor(ctx, session);
  const variantId = await resolveVariantId(config, ctx, session, args);
  const quantity = Math.trunc(Number(args.qty ?? args.quantity ?? 1));
  const tags = tagRequest(ctx, { family: 'cart', operation: 'cartAdd', route: 'graphql:shop.addItemToOrder', step: 'request' });
  if (!Number.isFinite(quantity) || quantity === 0) {
    throw new ExpectedNegativeError('NEGATIVE_QUANTITY_ERROR', 'cartAdd quantity must be a non-zero integer');
  }  const data = await gql(config, ctx, session, { api: 'shop', query: Q.ADD_ITEM, variables: { variantId, quantity }, tags });
  const cart = cartResult(data.addItemToOrder, tags);
  if (session && cart) {
    session.cartId = cart.cartId;
    session.orderId = cart.orderId;
    session.orderCode = cart.code;
  }
  return cart;
}

async function cartUpdate(ctx, session, args = {}) {
  const config = resolveConfig(ctx);
  session = sessionFor(ctx, session);
  const lineId = args.lineId ?? args.line_id;
  if (!lineId) throw new ConfigurationError('cartUpdate requires lineId');
  const quantity = Math.trunc(Number(args.qty ?? args.quantity ?? 1));
  const tags = tagRequest(ctx, { family: 'cart', operation: 'cartUpdate', route: 'graphql:shop.adjustOrderLine', step: 'request' });
  if (!Number.isFinite(quantity)) {
    throw new ExpectedNegativeError('NEGATIVE_QUANTITY_ERROR', 'cartUpdate quantity must be a finite integer');
  }
  if (quantity <= 0) return cartRemove(ctx, session, { lineId });
  const data = await gql(config, ctx, session, { api: 'shop', query: Q.ADJUST_LINE, variables: { lineId, quantity }, tags });
  return cartResult(data.adjustOrderLine, tags);
}

async function cartRemove(ctx, session, args = {}) {
  const config = resolveConfig(ctx);
  session = sessionFor(ctx, session);
  const lineId = args.lineId ?? args.line_id;
  if (!lineId) throw new ConfigurationError('cartRemove requires lineId');
  const tags = tagRequest(ctx, { family: 'cart', operation: 'cartRemove', route: 'graphql:shop.removeOrderLine', step: 'request' });
  const data = await gql(config, ctx, session, { api: 'shop', query: Q.REMOVE_LINE, variables: { lineId }, tags });
  return cartResult(data.removeOrderLine, tags);
}

async function couponApply(ctx, session, args = {}) {
  const config = resolveConfig(ctx);
  session = sessionFor(ctx, session);
  const code = args.code ?? args.couponCode;
  if (!code) throw new ConfigurationError('couponApply requires a coupon code');
  const remove = args.remove === true || args.action === 'remove';
  const tags = tagRequest(ctx, {
    family: 'cart',
    operation: 'couponApply',
    route: remove ? 'graphql:shop.removeCouponCode' : 'graphql:shop.applyCouponCode',
    step: 'request',
  });
  const data = await gql(config, ctx, session, {
    api: 'shop',
    query: remove ? Q.REMOVE_COUPON : Q.APPLY_COUPON,
    variables: { code },
    tags,
  });
  return cartResult(remove ? data.removeCouponCode : data.applyCouponCode, tags);
}

/* ------------------------------------------------------------------------- */
/* Auth                                                                      */
/* ------------------------------------------------------------------------- */

function authArgs(args = {}) {
  const user = args.user || {};
  return {
    username: args.username || args.email || user.username || user.email || null,
    password: args.password || user.password || null,
    kind: args.kind || user.kind || (user.staff || user.admin ? 'staff' : 'customer'),
  };
}

async function login(ctx, args = {}) {
  const config = resolveConfig(ctx);
  const { username, password, kind } = authArgs(args);
  const wantsAdmin = kind === 'admin' || kind === 'staff';
  const identity = username || (wantsAdmin ? config.adminUsername : config.customerEmail);
  const secret = password || (wantsAdmin ? (config.staffPassword || config.adminPassword) : config.customerPassword);
  if (!identity || !secret) {
    throw new ConfigurationError(
      `login requires a username and password (or VENDURE_${wantsAdmin ? 'ADMIN' : 'CUSTOMER'}_* configuration)`,
    );
  }
  const api = wantsAdmin ? 'admin' : 'shop';
  const session = newSession({ kind: wantsAdmin ? 'staff' : 'customer', email: identity, username: identity, api });
  const tags = tagRequest(ctx, { family: 'auth', operation: 'login', route: `graphql:${api}.login`, step: 'request' });
  const data = await gql(config, ctx, session, { api, query: Q.LOGIN, variables: { username: identity, password: secret }, tags });
  const payload = data.login;
  if (payload.errorCode) {
    if (payload.errorCode === 'INVALID_CREDENTIALS_ERROR') {
      throw new ExpectedNegativeError(payload.errorCode, payload.message || 'invalid credentials');
    }
    throw new AuthError(payload.errorCode, payload.message || payload.errorCode);
  }
  session.userId = payload.id;
  session.identifier = payload.identifier;
  credentialCache.set(session, { username: identity, password: secret });
  if (!session.token && !(session.cookies && Object.keys(session.cookies).length)) {
    throw new AuthError('NO_SESSION_TOKEN', 'Vendure login returned no session token (check authOptions.tokenMethod)');
  }
  const profileData = wantsAdmin ? await adminProfile(config, ctx, session) : await customerProfile(config, ctx, session);
  session.profile = profileData;
  if (profileData && profileData.activeOrder) {
    session.cartId = profileData.activeOrder.cartId;
    session.orderId = profileData.activeOrder.orderId;
    session.orderCode = profileData.activeOrder.code;
  }
  return session;
}

async function customerProfile(config, ctx, session) {
  const data = await gql(config, ctx, session, {
    api: 'shop',
    query: Q.ACTIVE_CUSTOMER,
    tags: tagRequest(ctx, { family: 'auth', operation: 'profile', route: 'graphql:shop.activeCustomer', step: 'request' }),
  });
  return {
    kind: 'customer',
    customer: data.activeCustomer
      ? {
          id: data.activeCustomer.id,
          firstName: data.activeCustomer.firstName,
          lastName: data.activeCustomer.lastName,
          email: data.activeCustomer.emailAddress,
          phoneNumber: data.activeCustomer.phoneNumber,
          addresses: (data.activeCustomer.addresses || []).map(normalizeAddress),
        }
      : null,
    activeOrder: normalizeOrder(data.activeOrder),
  };
}

async function adminProfile(config, ctx, session) {
  const data = await gql(config, ctx, session, {
    api: 'admin',
    query: Q.ADMIN_ME,
    tags: tagRequest(ctx, { family: 'auth', operation: 'profile', route: 'graphql:admin.me', step: 'request' }),
  });
  return { kind: 'staff', user: data.me || null };
}

async function profile(ctx, session) {
  const config = resolveConfig(ctx);
  session = requireSession(session, 'profile');
  return session.api === 'admin' ? adminProfile(config, ctx, session) : customerProfile(config, ctx, session);
}

async function refresh(ctx, session) {
  const config = resolveConfig(ctx);
  if (!session) throw new AuthError('NO_SESSION', 'refresh requires a session');
  const cached = credentialCache.get(session);
  if (!cached) {
    throw new CapabilityGapError(
      'refresh',
      'Vendure issues a session token, not a refresh token; re-authentication needs credentials cached from an earlier login in this process',
    );
  }
  const renewed = await login(ctx, { username: cached.username, password: cached.password, kind: session.kind });
  for (const key of Object.keys(session)) delete session[key];
  Object.assign(session, renewed);
  credentialCache.set(session, cached);
  return {
    ...session,
    renewed: true,
    rotated: false,
    reason: 'Vendure core has no refresh token; the session was re-authenticated and the old token discarded.',
  };
}

async function logout(ctx, session) {
  const config = resolveConfig(ctx);
  if (!session) return { loggedOut: true, revoked: false, reason: 'no session' };
  const api = session.api === 'admin' ? 'admin' : 'shop';
  let revoked = false;
  let error = null;
  if (session.token) {
    try {
      const data = await gql(config, ctx, session, {
        api,
        query: Q.LOGOUT,
        tags: tagRequest(ctx, { family: 'auth', operation: 'logout', route: `graphql:${api}.logout`, step: 'request' }),
      });
      revoked = data.logout?.success === true;
    } catch (caught) {
      error = caught.message;
    }
  }
  session.token = null;
  session.cookies = {};
  session.loggedOut = true;
  return { loggedOut: true, revoked, error };
}

async function register(ctx, args = {}) {
  const config = resolveConfig(ctx);
  const { username, password } = authArgs(args);
  if (!username || !password) throw new ConfigurationError('register requires email and password');
  const session = newSession({ kind: 'customer', email: username, username, api: 'shop' });
  const tags = tagRequest(ctx, { family: 'auth', operation: 'register', route: 'graphql:shop.registerCustomerAccount', step: 'request' });
  const data = await gql(config, ctx, session, {
    api: 'shop',
    query: Q.REGISTER,
    variables: {
      input: {
        emailAddress: username,
        firstName: args.firstName || 'Bench',
        lastName: args.lastName || 'Customer',
        password,
      },
    },
    tags,
  });
  const result = data.registerCustomerAccount;
  if (result.errorCode) throw new ExpectedNegativeError(result.errorCode, result.message || result.errorCode);
  try {
    return await login(ctx, { username, password, kind: 'customer' });
  } catch (error) {
    if (error instanceof AuthError || (error.details && /NOT_VERIFIED/.test(String(error.code)))) {
      return { registered: true, verified: false, session: null, reason: 'account verification is required; no in-band session was issued' };
    }
    throw error;
  }
}

async function forgotPassword(ctx, args = {}) {
  const email = args.email ?? args.username;
  throw new CapabilityGapError(
    'forgotPassword',
    `requestPasswordReset for ${email || 'an account'} sends the reset token through an email notification handler; outbound notifications are disabled and the token is never returned in-band`,
  );
}

/* ------------------------------------------------------------------------- */
/* Checkout and payment                                                      */
/* ------------------------------------------------------------------------- */

function defaultAddressInput(args = {}) {
  return addressInput({
    fullName: args.fullName || 'Bench Customer',
    email: args.email,
    streetLine1: '1 Bench Street',
    city: 'Mumbai',
    province: 'Maharashtra',
    postalCode: '400001',
    countryCode: 'IN',
    phoneNumber: '9876543210',
  });
}

async function resolveAddress(config, ctx, session, args = {}) {
  if (args.address && typeof args.address === 'object') return addressInput(args.address);
  const addressId = args.addressId ?? args.address_id;
  // The handle manifest can carry an address object for a synthetic handle
  // (no DB row). It is an explicit mapping, not an invented address.
  const manifestAddress = addressId && ctx.state && ctx.state.addresses ? ctx.state.addresses[addressId] : null;
  if (manifestAddress) return addressInput(manifestAddress);
  if (!addressId && session && session.api === 'shop' && session.token) {
    const data = await gql(config, ctx, session, {
      api: 'shop',
      query: Q.ACTIVE_CUSTOMER,
      tags: tagRequest(ctx, { family: 'checkout', operation: 'checkout', route: 'graphql:shop.activeCustomer.addresses', step: 'resolve-address' }),
    });
    const first = (data.activeCustomer?.addresses || [])[0];
    if (first) return addressInput(normalizeAddress(first));
  }
  if (!addressId) {
    return defaultAddressInput(args);
  }
  const data = await gql(config, ctx, session, {
    api: 'shop',
    query: Q.ACTIVE_CUSTOMER,
    tags: tagRequest(ctx, { family: 'checkout', operation: 'checkout', route: 'graphql:shop.activeCustomer.addresses', step: 'resolve-address' }),
  });
  const match = (data.activeCustomer?.addresses || []).find((address) => String(address.id) === String(addressId));
  if (match) return addressInput(normalizeAddress(match));
  // Synthetic handle-manifest addresses have no DB row, and the adapter driver
  // does not forward the manifest into ctx.state. The canonical benchmark
  // address is exactly the default input, so use it instead of failing every
  // checkout that asks for a manifest handle.
  if (/^bench-address-/.test(String(addressId))) return defaultAddressInput(args);
  throw new ExpectedNegativeError('ADDRESS_NOT_FOUND', `address ${addressId} is not in the customer address book`);
}

async function checkout(ctx, session, args = {}) {
  const config = resolveConfig(ctx);
  session = sessionFor(ctx, session);
  const tags = (route, step) => tagRequest(ctx, { family: 'checkout', operation: 'checkout', route, step });

  let order = await getActiveOrder(config, ctx, session);
  if (!order) {
    // A guest checkout needs an item first; an empty checkout is an honest negative.
    throw new ExpectedNegativeError('NO_ACTIVE_ORDER_ERROR', 'checkout requires an active order with at least one line');
  }

  if (!order.customer) {
    const email = args.email
      || (session && session.email)
      || (session && session.profile && session.profile.customer && session.profile.customer.email)
      || null;
    if (!email) throw new ExpectedNegativeError('EMAIL_REQUIRED', 'guest checkout requires an email');
    const data = await gql(config, ctx, session, {
      api: 'shop',
      query: Q.SET_CUSTOMER,
      variables: {
        input: {
          emailAddress: email,
          firstName: args.firstName || 'Bench',
          lastName: args.lastName || 'Guest',
          phoneNumber: args.phoneNumber || '9876543210',
        },
      },
      tags: tags('graphql:shop.setCustomerForOrder', 'set-customer'),
    });
    resultOrError(data.setCustomerForOrder, tags('graphql:shop.setCustomerForOrder', 'set-customer'), 'setCustomerForOrder');
  }

  const address = await resolveAddress(config, ctx, session, args);
  let data = await gql(config, ctx, session, {
    api: 'shop',
    query: Q.SET_SHIPPING_ADDRESS,
    variables: { input: address },
    tags: tags('graphql:shop.setOrderShippingAddress', 'set-shipping-address'),
  });
  resultOrError(data.setOrderShippingAddress, tags('graphql:shop.setOrderShippingAddress', 'set-shipping-address'), 'setOrderShippingAddress');

  if (args.setBillingAddress !== false) {
    data = await gql(config, ctx, session, {
      api: 'shop',
      query: Q.SET_BILLING_ADDRESS,
      variables: { input: address },
      tags: tags('graphql:shop.setOrderBillingAddress', 'set-billing-address'),
    });
    resultOrError(data.setOrderBillingAddress, tags('graphql:shop.setOrderBillingAddress', 'set-billing-address'), 'setOrderBillingAddress');
  }

  const shipping = await gql(config, ctx, session, {
    api: 'shop',
    query: Q.ELIGIBLE_SHIPPING_METHODS,
    tags: tags('graphql:shop.eligibleShippingMethods', 'shipping-methods'),
  });
  const methods = shipping.eligibleShippingMethods || [];
  if (!methods.length) throw new ExpectedNegativeError('NO_ELIGIBLE_SHIPPING_METHOD', 'no eligible shipping method for this order');
  const wanted = args.shippingMethod ?? args.shippingMethodId ?? null;
  const method =
    (wanted && methods.find((entry) => String(entry.id) === String(wanted))) ||
    (wanted && methods.find((entry) => entry.code === wanted || entry.name === wanted)) ||
    methods[0];
  data = await gql(config, ctx, session, {
    api: 'shop',
    query: Q.SET_SHIPPING_METHOD,
    variables: { id: [method.id] },
    tags: tags('graphql:shop.setOrderShippingMethod', 'set-shipping-method'),
  });
  resultOrError(data.setOrderShippingMethod, tags('graphql:shop.setOrderShippingMethod', 'set-shipping-method'), 'setOrderShippingMethod');

  const current = await getActiveOrder(config, ctx, session);
  if (current && current.state === 'AddingItems') {
    try {
      data = await gql(config, ctx, session, {
        api: 'shop',
        query: Q.TRANSITION_ORDER,
        variables: { state: 'ArrangingPayment' },
        tags: tags('graphql:shop.transitionOrderToState', 'arranging-payment'),
      });
      resultOrError(data.transitionOrderToState, tags('graphql:shop.transitionOrderToState', 'arranging-payment'), 'transitionOrderToState');
    } catch (error) {
      // A concurrent transition may already have moved the order; re-read.
      const reread = await getActiveOrder(config, ctx, session);
      if (!reread || reread.state === 'AddingItems') throw error;
    }
  }

  const paymentMethods = await gql(config, ctx, session, {
    api: 'shop',
    query: Q.ELIGIBLE_PAYMENT_METHODS,
    tags: tags('graphql:shop.eligiblePaymentMethods', 'payment-methods'),
  });
  const finalOrder = (await getActiveOrder(config, ctx, session)) || order;
  session.cartId = finalOrder.cartId;
  session.orderId = finalOrder.orderId;
  session.orderCode = finalOrder.code;
  return {
    ...finalOrder,
    readyToPay: true,
    shippingMethod: { id: method.id, name: method.name, price: fromMinorUnits(method.price) },
    paymentMethods: (paymentMethods.eligiblePaymentMethods || []).map((entry) => ({
      id: entry.id,
      code: entry.code,
      name: entry.name,
      isEligible: entry.isEligible,
    })),
    placed: false,
    note: 'Vendure places the order in pay (addPaymentToOrder); checkout stops at ArrangingPayment.',
  };
}

async function gatewayRequest(config, ctx, options = {}) {
  requireConfig(config, ['gatewayUrl'], 'mock gateway');
  const tags = options.tags || tagRequest(ctx, {
    family: 'checkout',
    operation: options.operation || 'pay',
    route: `gateway:${options.path}`,
    step: options.step || 'request',
  });
  const response = await httpRequest(config, ctx, {
    method: options.method || 'POST',
    url: joinUrl(config.gatewayUrl, options.path),
    headers: { 'content-type': 'application/json', ...(options.headers || {}) },
    body: options.body,
    tags,
  });
  let json = {};
  try {
    json = response.body ? JSON.parse(response.body) : {};
  } catch {
    throw new TransportError('GATEWAY_INVALID_JSON', `mock gateway returned non-JSON (HTTP ${response.status})`, { tags });
  }
  if (response.status >= 500) {
    throw new TransportError('GATEWAY_5XX', `mock gateway returned HTTP ${response.status}`, { tags, body: json });
  }
  if (response.status >= 400) {
    throw new ExpectedNegativeError(json.error || 'GATEWAY_REJECTED', `mock gateway returned HTTP ${response.status}`, { tags, body: json });
  }
  return { ...json, httpStatus: response.status };
}

async function pay(ctx, session, args = {}) {
  const config = resolveConfig(ctx);
  session = sessionFor(ctx, session);
  const tags = (route, step) => tagRequest(ctx, { family: 'checkout', operation: 'pay', route, step });
  const order = await getActiveOrder(config, ctx, session);
  if (!order) throw new ExpectedNegativeError('NO_ACTIVE_ORDER_ERROR', 'pay requires an active order (run checkout first)');
  if (args.orderId && String(args.orderId) !== String(order.orderId)) {
    throw new ExpectedNegativeError('ORDER_MISMATCH', `active order ${order.orderId} does not match requested ${args.orderId}`);
  }
  if (order.state !== 'ArrangingPayment') {
    throw new ExpectedNegativeError('ORDER_STATE_TRANSITION_ERROR', `pay requires ArrangingPayment, order is ${order.state}`);
  }

  const methods = await gql(config, ctx, session, {
    api: 'shop',
    query: Q.ELIGIBLE_PAYMENT_METHODS,
    tags: tags('graphql:shop.eligiblePaymentMethods', 'payment-methods'),
  });
  const eligible = (methods.eligiblePaymentMethods || []).filter((entry) => entry.isEligible !== false);
  const methodCode = args.method || config.paymentMethodCode || eligible[0]?.code;
  if (!methodCode) throw new ExpectedNegativeError('INELIGIBLE_PAYMENT_METHOD_ERROR', 'no eligible payment method');
  if (eligible.length && !eligible.some((entry) => entry.code === methodCode)) {
    throw new ExpectedNegativeError('INELIGIBLE_PAYMENT_METHOD_ERROR', `payment method ${methodCode} is not eligible`);
  }

  const amountMinor = toMinorUnits(args.amount ?? order.totalWithTaxMinor);
  const currency = args.currency || order.currency || config.currencyCode;
  const orderRef = order.code || order.orderId;
  const idempotencyKey = args.idempotencyKey || `vendure:${orderRef}:${methodCode}`;
  const metadata = { orderRef, idempotencyKey, amountMinor, currency };
  const fallback = args.fallback || config.paymentFallback;

  if (fallback === 'adapter') {
    const intent = await gatewayRequest(config, ctx, {
      operation: 'pay',
      step: 'intent',
      path: '/v1/intents',
      body: { amount_minor: amountMinor, currency, order_ref: orderRef, idempotency_key: idempotencyKey },
      tags: tags('gateway:v1.intents', 'intent'),
      headers: { 'idempotency-key': idempotencyKey },
    });
    const confirmation = await gatewayRequest(config, ctx, {
      operation: 'pay',
      step: 'confirm',
      path: `/v1/intents/${encodeURIComponent(intent.id)}/confirm`,
      body: { idempotency_key: idempotencyKey, payment_ref: intent.id },
      tags: tags('gateway:v1.intents.confirm', 'confirm'),
      headers: { 'idempotency-key': idempotencyKey },
    });
    metadata.intentId = intent.id;
    metadata.paymentRef = confirmation.payment_id || null;
    metadata.confirmed = confirmation.status === 'succeeded';
    metadata.benchFallback = true;
    if (!metadata.confirmed) {
      throw new ExpectedNegativeError('PAYMENT_DECLINED_ERROR', 'mock gateway did not confirm the payment', { intent, confirmation });
    }
  }

  const data = await gql(config, ctx, session, {
    api: 'shop',
    query: Q.ADD_PAYMENT,
    variables: { input: { method: methodCode, metadata } },
    tags: tags('graphql:shop.addPaymentToOrder', 'request'),
  });
  const result = resultOrError(data.addPaymentToOrder, tags('graphql:shop.addPaymentToOrder', 'request'), 'addPaymentToOrder');
  const state = result.state;
  return {
    orderId: result.id,
    orderNumber: result.code,
    state,
    paymentMethod: methodCode,
    authorized: ['PaymentAuthorized', 'PaymentSettled', 'OrderPlaced', 'Completed'].includes(state),
    captured: ['PaymentSettled', 'OrderPlaced', 'Completed'].includes(state),
    paymentState: state,
    gatewayIntentId: metadata.intentId || null,
    gatewayPaymentId: metadata.paymentRef || null,
    fallback: fallback === 'adapter' ? 'adapter-mediated' : 'plugin',
    total: fromMinorUnits(result.totalWithTax),
    totalMinor: result.totalWithTax ?? null,
    currency,
  };
}

/* ------------------------------------------------------------------------- */
/* Webhook reconciliation                                                    */
/* ------------------------------------------------------------------------- */

function verifyGatewayEvent(event, secret) {
  const signature = event.signature;
  if (!signature) return false;
  const { signature: _ignored, ...rest } = event;
  const candidates = [canonicalJson(rest), JSON.stringify(rest)];
  return candidates.some((payload) => safeEqualHex(signature, hmacHex(secret, payload)));
}

async function webhook(ctx, session, args = {}) {
  const config = resolveConfig(ctx);
  requireConfig(config, ['gatewayUrl'], 'webhook (BENCH_GATEWAY_URL)');
  const tags = (step) => tagRequest(ctx, { family: 'webhooks', operation: 'webhook', route: 'gateway:v1.events', step });
  const since = Number(args.since ?? 0) || 0;
  const eventsResponse = await gatewayRequest(config, ctx, {
    method: 'GET',
    path: `/v1/events?since=${since}`,
    operation: 'webhook',
    step: 'poll',
    tags: tags('poll'),
  });
  const events = Array.isArray(eventsResponse) ? eventsResponse : eventsResponse.events || [];
  const nextSince = eventsResponse.next_seq ?? eventsResponse.nextSince ?? (events.length ? Number(events[events.length - 1].seq ?? since + events.length) : since);
  const seen = ctx.state ? (ctx.state.webhookSeen = ctx.state.webhookSeen || {}) : {};
  const results = { received: events.length, processed: 0, duplicates: 0, failed: 0, invalidSignature: 0, nextSince, reconciled: [] };

  let admin = null;
  for (const event of events) {
    const eventId = event.event_id || event.id;
    if (!eventId) {
      results.failed += 1;
      continue;
    }
    if (seen[eventId] === 'done') {
      results.duplicates += 1;
      continue;
    }
    if (!verifyGatewayEvent(event, config.gatewaySecret)) {
      results.invalidSignature += 1;
      continue;
    }
    try {
      if (!admin) admin = await ensureAdmin(ctx, session, args.staff);
      const orderCode = event.order_ref || event.orderRef;
      if (!orderCode) throw new ExpectedNegativeError('ORDER_REF_MISSING', 'gateway event has no order_ref');
      const orderData = await adminGql(ctx, admin, Q.ADMIN_ORDERS, {
        options: { filter: { code: { eq: String(orderCode) } }, take: 1 },
      }, 'webhook', 'order-lookup');
      const order = orderData.orders?.items?.[0];
      if (!order) throw new ExpectedNegativeError('ORDER_NOT_FOUND', `no Vendure order for gateway order_ref ${orderCode}`);
      await adminGql(ctx, admin, Q.ADMIN_ADD_NOTE, {
        input: {
          id: order.id,
          note: `bench gateway event ${eventId} ${event.type || 'unknown'} ${event.status || ''} payment=${event.payment_id || ''}`.trim(),
          isPublic: false,
        },
      }, 'webhook', 'reconcile-note');
      seen[eventId] = 'done';
      results.processed += 1;
      results.reconciled.push({ eventId, orderId: order.id, orderCode, type: event.type || null, status: event.status || null });
    } catch (error) {
      results.failed += 1;
      results.reconciled.push({ eventId, error: error.message, code: error.code || null });
    }
  }
  const total = results.processed + results.failed + results.invalidSignature;
  results.recoveryRate = total ? results.processed / total : 1;
  results.target = '100% of injected faults reconciled within 60s';
  return results;
}

/* ------------------------------------------------------------------------- */
/* Admin                                                                     */
/* ------------------------------------------------------------------------- */

function adminCredentials(ctx, staff = null) {
  const config = resolveConfig(ctx);
  if (staff && (staff.username || staff.email)) {
    return {
      username: staff.username || staff.email,
      password: staff.password || config.staffPassword || config.adminPassword,
    };
  }
  return { username: config.adminUsername, password: config.adminPassword };
}

async function ensureAdmin(ctx, session, staff = null) {
  const config = resolveConfig(ctx);
  if (session && (session.kind === 'staff' || session.kind === 'admin') && session.token) return session;
  if (ctx.state && ctx.state.adminSession && ctx.state.adminSession.token) return ctx.state.adminSession;
  const credentials = adminCredentials(ctx, staff);
  if (!credentials.username || !credentials.password) {
    throw capabilityGap(
      'adminApi',
      'admin operations require staff credentials (VENDURE_ADMIN_USERNAME/VENDURE_ADMIN_PASSWORD or a supplied staff identity)',
    );
  }
  const admin = newSession({ kind: 'staff', email: credentials.username, username: credentials.username, api: 'admin' });
  const tags = tagRequest(ctx, { family: 'admin', operation: 'adminLogin', route: 'graphql:admin.login', step: 'request' });
  const data = await gql(config, ctx, admin, {
    api: 'admin',
    query: Q.LOGIN,
    variables: { username: credentials.username, password: credentials.password },
    tags,
  });
  if (data.login.errorCode) throw new AuthError(data.login.errorCode, data.login.message || data.login.errorCode);
  credentialCache.set(admin, credentials);
  if (ctx.state) ctx.state.adminSession = admin;
  return admin;
}

// Alias keeps the gap error name readable in ensureAdmin.
function capabilityGap(operation, reason) {
  return new CapabilityGapError(operation, reason);
}

async function adminGql(ctx, session, query, variables, operation, step, api = 'admin') {
  const config = resolveConfig(ctx);
  return gql(config, ctx, session, {
    api,
    query,
    variables,
    tags: tagRequest(ctx, {
      family: 'admin',
      operation,
      route: `graphql:${api}.${step}`,
      step,
    }),
  });
}

async function adminOrdersPage(ctx, session, args = {}) {
  const admin = await ensureAdmin(ctx, session, args.staff);
  const take = pageSizeOf(args);
  const skip = decodeCursor(args.cursor, args.page);
  const options = {
    take,
    skip,
    ...(args.filter ? { filter: args.filter } : {}),
    ...(args.sort ? { sort: args.sort } : { sort: { createdAt: 'DESC' } }),
  };
  const data = await adminGql(ctx, admin, Q.ADMIN_ORDERS, { options }, 'adminOrdersPage', 'orders');
  const items = (data.orders?.items || []).map((order) => ({
    ...order,
    total: fromMinorUnits(order.totalWithTax),
    totalMinor: order.totalWithTax ?? null,
  }));
  const total = data.orders?.totalItems ?? items.length;
  const next = skip + items.length;
  return { items, total, nextCursor: next < total && items.length ? encodeCursor(next) : null };
}

async function adminExportCsv(ctx, session, args = {}) {
  const take = pageSizeOf(args);
  const limit = Math.max(1, Number(args.limit) || take * 5);
  let cursor = args.cursor ?? null;
  const rows = [];
  let page = null;
  do {
    page = await adminOrdersPage(ctx, session, { cursor, pageSize: take, staff: args.staff, filter: args.filter });
    rows.push(...page.items);
    cursor = page.nextCursor;
  } while (cursor && rows.length < limit);
  const selected = rows.slice(0, limit);
  const columns = ['id', 'code', 'state', 'totalMinor', 'currencyCode', 'orderPlacedAt', 'customerEmail'];
  const escape = (value) => {
    if (value === null || value === undefined) return '';
    const text = String(value);
    return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
  };
  const lines = [columns.join(',')];
  for (const row of selected) {
    lines.push(
      [
        row.id,
        row.code,
        row.state,
        row.totalMinor,
        row.currencyCode,
        row.orderPlacedAt,
        row.customer?.emailAddress,
      ].map(escape).join(','),
    );
  }
  return {
    csv: lines.join('\n'),
    rows: selected.length,
    nextCursor: cursor,
    columns,
    note: 'adapter-side CSV serialisation of the real Admin API orders query (Vendure core has no CSV export query)',
  };
}

async function resolveVariantIds(ctx, admin, args = {}) {
  if (Array.isArray(args.ids) && args.ids.length) return args.ids;
  if (Array.isArray(args.variantIds) && args.variantIds.length) return args.variantIds;
  const take = Math.max(1, Math.min(500, Number(args.count) || 20));
  const data = await adminGql(ctx, admin, Q.ADMIN_PRODUCT_VARIANTS, { options: { take } }, 'adminBulk', 'productVariants');
  return (data.productVariants?.items || []).map((variant) => variant.id);
}

async function adminBulkPrice(ctx, session, args = {}) {
  const admin = await ensureAdmin(ctx, session, args.staff);
  const ids = await resolveVariantIds(ctx, admin, args);
  const results = await pool(ids, clamp(args.concurrency || 4, 1, 16), async (id) => {
    try {
      let price = toMinorUnits(args.price);
      if (price === undefined && args.priceDelta !== undefined) {
        const current = await adminGql(ctx, admin, Q.ADMIN_VARIANT, { id }, 'adminBulkPrice', 'read-variant');
        price = Number(current.productVariant?.price || 0) + toMinorUnits(args.priceDelta);
      }
      if (price === undefined) throw new ConfigurationError('adminBulkPrice requires price or priceDelta');
      const data = await adminGql(ctx, admin, Q.ADMIN_UPDATE_VARIANT, { input: { id, price } }, 'adminBulkPrice', 'update-variant');
      return { id, ok: true, price: data.updateProductVariant?.price ?? price };
    } catch (error) {
      return { id, ok: false, error: error.message, code: error.code || null };
    }
  });
  const updated = results.filter((entry) => entry.ok).length;
  return { requested: ids.length, updated, failed: ids.length - updated, results };
}

async function adminBulkStock(ctx, session, args = {}) {
  const admin = await ensureAdmin(ctx, session, args.staff);
  const ids = await resolveVariantIds(ctx, admin, args);
  const results = await pool(ids, clamp(args.concurrency || 4, 1, 16), async (id) => {
    try {
      let stockOnHand = args.stockOnHand !== undefined ? Math.trunc(Number(args.stockOnHand)) : undefined;
      if (stockOnHand === undefined && args.stockDelta !== undefined) {
        const current = await adminGql(ctx, admin, Q.ADMIN_VARIANT, { id }, 'adminBulkStock', 'read-variant');
        stockOnHand = Number(current.productVariant?.stockOnHand || 0) + Math.trunc(Number(args.stockDelta));
      }
      if (stockOnHand === undefined || !Number.isFinite(stockOnHand)) {
        throw new ConfigurationError('adminBulkStock requires stockOnHand or stockDelta');
      }
      const data = await adminGql(ctx, admin, Q.ADMIN_UPDATE_VARIANT, { input: { id, stockOnHand } }, 'adminBulkStock', 'update-variant');
      return { id, ok: true, stockOnHand: data.updateProductVariant?.stockOnHand ?? stockOnHand };
    } catch (error) {
      return { id, ok: false, error: error.message, code: error.code || null };
    }
  });
  const updated = results.filter((entry) => entry.ok).length;
  return { requested: ids.length, updated, failed: ids.length - updated, results };
}

async function adminRead(ctx, session, args = {}) {
  const admin = await ensureAdmin(ctx, session, args.staff);
  const resource = args.resource || 'orders';
  const take = pageSizeOf(args);
  const skip = decodeCursor(args.cursor, args.page);
  const options = { take, skip };
  const map = {
    orders: [Q.ADMIN_ORDERS, 'orders', (order) => ({ ...order, total: fromMinorUnits(order.totalWithTax) })],
    products: [Q.ADMIN_PRODUCTS, 'products', null],
    'product-variants': [Q.ADMIN_PRODUCT_VARIANTS, 'productVariants', null],
    customers: [Q.ADMIN_CUSTOMERS, 'customers', null],
    promotions: [Q.ADMIN_PROMOTIONS, 'promotions', null],
    collections: [Q.ADMIN_COLLECTIONS, 'collections', null],
    facets: [Q.ADMIN_FACETS, 'facets', null],
    'shipping-methods': [Q.ADMIN_SHIPPING_METHODS, 'shippingMethods', null],
    'payment-methods': [Q.ADMIN_PAYMENT_METHODS, 'paymentMethods', null],
    'stock-locations': [Q.ADMIN_STOCK_LOCATIONS, 'stockLocations', null],
  };
  if (resource === 'channels') {
    const data = await adminGql(ctx, admin, Q.ADMIN_CHANNELS, {}, 'adminRead', 'channels');
    const channels = data.channels?.items || [];
    return { resource, items: channels, total: channels.length, nextCursor: null };
  }
  if (resource === 'auditLog') {
    if (!args.orderId) throw new ExpectedNegativeError('ORDER_ID_REQUIRED', 'auditLog adminRead requires orderId');
    const data = await adminGql(ctx, admin, Q.ADMIN_ORDER_HISTORY, { id: args.orderId }, 'adminRead', 'order-history');
    return {
      resource,
      items: data.order?.payments || [],
      order: data.order || null,
      total: data.order?.payments?.length || 0,
      nextCursor: null,
      partial: true,
      reason: 'Vendure exposes order history/notes and payment rows, not a general append-only audit log.',
    };
  }
  const entry = map[resource];
  if (!entry) throw new CapabilityGapError('adminRead', `resource ${resource} is not in the allow-list`);
  const [query, key, normalizer] = entry;
  const data = await adminGql(ctx, admin, query, { options }, 'adminRead', key);
  const items = (data[key]?.items || []).map((item) => (normalizer ? normalizer(item) : item));
  const total = data[key]?.totalItems ?? items.length;
  const next = skip + items.length;
  return { resource, items, total, nextCursor: next < total && items.length ? encodeCursor(next) : null };
}

async function adminMutate(ctx, session, args = {}) {
  const admin = await ensureAdmin(ctx, session, args.staff);
  const action = args.action;
  const input = args.input || {};
  const targetId = args.targetId ?? args.id;
  switch (action) {
    case 'order.cancel': {
      if (!targetId) throw new ConfigurationError('order.cancel requires targetId');
      const data = await adminGql(ctx, admin, Q.ADMIN_CANCEL_ORDER, { input: { orderId: targetId, cancelShipping: true, ...input } }, 'adminMutate', 'cancelOrder');
      return resultOrError(data.cancelOrder, tagRequest(ctx, { family: 'admin', operation: 'adminMutate', route: 'graphql:admin.cancelOrder', step: 'result' }), 'cancelOrder');
    }
    case 'order.refund': {
      if (!targetId) throw new ConfigurationError('order.refund requires targetId (orderId)');
      const data = await adminGql(ctx, admin, Q.ADMIN_REFUND_ORDER, { input: { orderId: targetId, ...input } }, 'adminMutate', 'refundOrder');
      return resultOrError(data.refundOrder, tagRequest(ctx, { family: 'admin', operation: 'adminMutate', route: 'graphql:admin.refundOrder', step: 'result' }), 'refundOrder');
    }
    case 'order.fulfill': {
      if (!targetId) throw new ConfigurationError('order.fulfill requires targetId (orderId)');
      const data = await adminGql(ctx, admin, Q.ADMIN_FULFILL_ORDER, { input: { orderId: targetId, ...input } }, 'adminMutate', 'fulfillOrder');
      return resultOrError(data.fulfillOrder, tagRequest(ctx, { family: 'admin', operation: 'adminMutate', route: 'graphql:admin.fulfillOrder', step: 'result' }), 'fulfillOrder');
    }
    case 'product.update': {
      if (!targetId) throw new ConfigurationError('product.update requires targetId (variantId)');
      const data = await adminGql(ctx, admin, Q.ADMIN_UPDATE_VARIANT, { input: { id: targetId, ...input } }, 'adminMutate', 'updateProductVariant');
      return data.updateProductVariant;
    }
    case 'customer.update': {
      if (!targetId) throw new ConfigurationError('customer.update requires targetId');
      const data = await adminGql(ctx, admin, Q.ADMIN_UPDATE_CUSTOMER, { input: { id: targetId, ...input } }, 'adminMutate', 'updateCustomer');
      return data.updateCustomer;
    }
    case 'promotion.update': {
      if (!targetId) throw new ConfigurationError('promotion.update requires targetId');
      const data = await adminGql(ctx, admin, Q.ADMIN_UPDATE_PROMOTION, { input: { id: targetId, ...input } }, 'adminMutate', 'updatePromotion');
      return data.updatePromotion;
    }
    default:
      throw new CapabilityGapError('adminMutate', `action ${action || '(missing)'} is not in the allow-list`);
  }
}

/* ------------------------------------------------------------------------- */
/* Order read                                                                */
/* ------------------------------------------------------------------------- */

async function orderRead(ctx, session, args = {}) {
  const config = resolveConfig(ctx);
  session = sessionFor(ctx, session);
  const orderId = args.orderId ?? args.id;
  if (session && session.kind !== 'guest' && session.api === 'shop' && session.token) {
    const order = await getActiveOrder(config, ctx, session);
    if (order && (!orderId || String(order.orderId) === String(orderId))) return order;
  }
  if (session && session.kind === 'staff' && session.token && orderId) {
    const data = await adminGql(ctx, session, Q.ADMIN_ORDER, { id: orderId }, 'orderRead', 'order');
    if (!data.order) throw new ExpectedNegativeError('ORDER_NOT_FOUND', `order ${orderId} not found`);
    return normalizeOrder(data.order);
  }
  throw new CapabilityGapError(
    'orderRead',
    'a guest has no order token in Vendure and a customer session can only read its own active order; admin credentials are never borrowed for a customer read',
  );
}

/* ------------------------------------------------------------------------- */
/* Race helpers and fuzz                                                     */
/* ------------------------------------------------------------------------- */

function freshGuest() {
  return newSession({ kind: 'guest', email: `bench-race-${crypto.randomUUID()}@bench.invalid`, api: 'shop' });
}

async function raceOversell(ctx, session, args = {}) {
  const config = resolveConfig(ctx);
  const concurrent = clamp(args.concurrent ?? 8, 2, 64);
  const quantity = Math.max(1, Math.trunc(Number(args.quantity) || 1));
  const admin = await ensureAdmin(ctx, session, args.staff);
  const variantId = args.variantId || (await resolveVariantIds(ctx, admin, { ids: args.ids, count: 1 }))[0];
  if (!variantId) throw new ConfigurationError('raceOversell requires a variantId');
  const before = await adminGql(ctx, admin, Q.ADMIN_VARIANT, { id: variantId }, 'raceOversell', 'stock-before');
  const initialStock = Number(args.initialStock ?? before.productVariant?.stockOnHand ?? 0);

  const attempts = await Promise.all(
    Array.from({ length: concurrent }, async (_unused, index) => {
      const guest = freshGuest();
      try {
        const data = await gql(config, ctx, guest, {
          api: 'shop',
          query: Q.ADD_ITEM,
          variables: { variantId, quantity },
          tags: tagRequest(ctx, {
            family: 'race',
            operation: 'raceOversell',
            route: 'graphql:shop.addItemToOrder',
            step: `attempt-${index}`,
          }),
        });
        const result = data.addItemToOrder;
        if (result && result.errorCode) return { ok: false, code: result.errorCode, quantityAvailable: result.quantityAvailable ?? null };
        return { ok: true, orderId: result?.id || null, code: result?.code || null };
      } catch (error) {
        return { ok: false, code: error.code || 'ERROR', error: error.message };
      }
    }),
  );
  const after = await adminGql(ctx, admin, Q.ADMIN_VARIANT, { id: variantId }, 'raceOversell', 'stock-after');
  const finalStock = Number(after.productVariant?.stockOnHand ?? 0);
  const accepted = attempts.filter((entry) => entry.ok).length;
  const acceptedUnits = accepted * quantity;
  return {
    variantId,
    concurrent,
    quantity,
    initialStock,
    finalStock,
    accepted,
    rejected: attempts.length - accepted,
    acceptedUnits,
    oversold: initialStock >= 0 && acceptedUnits > initialStock,
    attempts,
  };
}

async function raceCoupon(ctx, session, args = {}) {
  const config = resolveConfig(ctx);
  const concurrent = clamp(args.concurrent ?? 8, 2, 64);
  const code = args.code || args.couponCode;
  if (!code) throw new ConfigurationError('raceCoupon requires a coupon code');
  const quantity = Math.max(1, Math.trunc(Number(args.quantity) || 1));
  const admin = await ensureAdmin(ctx, session, args.staff);
  const variantId = args.variantId || (await resolveVariantIds(ctx, admin, { ids: args.ids, count: 1 }))[0];
  if (!variantId) throw new ConfigurationError('raceCoupon requires a variantId');

  const attempts = await Promise.all(
    Array.from({ length: concurrent }, async (_unused, index) => {
      const guest = freshGuest();
      try {
        const add = await gql(config, ctx, guest, {
          api: 'shop',
          query: Q.ADD_ITEM,
          variables: { variantId, quantity },
          tags: tagRequest(ctx, { family: 'race', operation: 'raceCoupon', route: 'graphql:shop.addItemToOrder', step: `add-${index}` }),
        });
        if (add.addItemToOrder?.errorCode) return { ok: false, stage: 'add', code: add.addItemToOrder.errorCode };
        const applied = await gql(config, ctx, guest, {
          api: 'shop',
          query: Q.APPLY_COUPON,
          variables: { code },
          tags: tagRequest(ctx, { family: 'race', operation: 'raceCoupon', route: 'graphql:shop.applyCouponCode', step: `coupon-${index}` }),
        });
        if (applied.applyCouponCode?.errorCode) return { ok: false, stage: 'coupon', code: applied.applyCouponCode.errorCode };
        return { ok: true, orderId: applied.applyCouponCode?.id || null };
      } catch (error) {
        return { ok: false, stage: 'transport', code: error.code || 'ERROR', error: error.message };
      }
    }),
  );
  const accepted = attempts.filter((entry) => entry.ok).length;
  return {
    code,
    concurrent,
    accepted,
    rejected: attempts.length - accepted,
    overburn: args.usageLimit !== undefined ? accepted > Number(args.usageLimit) : null,
    usageLimit: args.usageLimit ?? null,
    attempts,
    note: 'Vendure may accept the coupon on the order and reject it later at checkout; both counters are reported.',
  };
}

async function raceDoubleCapture(ctx, session, args = {}) {
  const config = resolveConfig(ctx);
  requireConfig(config, ['gatewayUrl'], 'raceDoubleCapture (BENCH_GATEWAY_URL)');
  const concurrent = clamp(args.concurrent ?? 8, 2, 64);
  const idempotencyKey = args.idempotencyKey || `race-double-${crypto.randomUUID()}`;
  const amountMinor = toMinorUnits(args.amount ?? '68.99');
  const intent =
    args.intentId ||
    (await gatewayRequest(config, ctx, {
      operation: 'raceDoubleCapture',
      step: 'intent',
      path: '/v1/intents',
      body: {
        amount_minor: amountMinor,
        currency: args.currency || 'INR',
        order_ref: args.orderRef || `race-${idempotencyKey}`,
        idempotency_key: idempotencyKey,
      },
      headers: { 'idempotency-key': idempotencyKey },
    })).id;

  const results = await Promise.all(
    Array.from({ length: concurrent }, async (_unused, index) => {
      try {
        const response = await gatewayRequest(config, ctx, {
          operation: 'raceDoubleCapture',
          step: `confirm-${index}`,
          path: `/v1/intents/${encodeURIComponent(intent)}/confirm`,
          body: { idempotency_key: idempotencyKey, payment_ref: intent },
          headers: { 'idempotency-key': idempotencyKey },
        });
        return { ok: true, paymentId: response.payment_id || null, duplicate: response.duplicate === true, status: response.status };
      } catch (error) {
        return { ok: false, code: error.code, error: error.message };
      }
    }),
  );
  const paymentIds = [...new Set(results.filter((entry) => entry.ok && entry.paymentId).map((entry) => entry.paymentId))];
  return {
    intentId: intent,
    concurrent,
    succeeded: results.filter((entry) => entry.ok).length,
    distinctPaymentIds: paymentIds.length,
    duplicateCaptures: Math.max(0, paymentIds.length - 1),
    duplicatesReported: results.filter((entry) => entry.duplicate).length,
    results,
  };
}

async function fuzz(ctx, session, args = {}) {
  const config = resolveConfig(ctx);
  session = sessionFor(ctx, session);
  const iterations = clamp(args.iterations ?? 24, 1, 200);
  const random = mulberry32(args.seed ?? 42);
  const operations = [
    () => productDetail(ctx, session, { productId: `does-not-exist-${Math.floor(random() * 1e9)}` }),
    () => cartAdd(ctx, session, { variantId: `bad-variant-${Math.floor(random() * 1e9)}`, qty: -1 * (1 + Math.floor(random() * 5)) }),
    () => couponApply(ctx, session, { code: `BOGUS-${Math.floor(random() * 1e9)}` }),
    () => gql(config, ctx, { ...session, token: 'invalid-token' }, {
      api: 'shop',
      query: Q.ACTIVE_ORDER,
      tags: tagRequest(ctx, { family: 'fuzz', operation: 'fuzz', route: 'graphql:shop.activeOrder', step: 'invalid-token' }),
    }),
    () => gql(config, ctx, session, {
      api: 'shop',
      query: 'query BenchMalformed { activeOrder { thisFieldDoesNotExist } }',
      tags: tagRequest(ctx, { family: 'fuzz', operation: 'fuzz', route: 'graphql:shop.malformed', step: 'malformed-query' }),
    }),
  ];
  const results = [];
  for (let index = 0; index < iterations; index += 1) {
    const operation = operations[Math.floor(random() * operations.length)];
    try {
      await operation();
      results.push({ index, outcome: 'unexpected-success' });
    } catch (error) {
      const serverError = error instanceof TransportError || /HTTP_5XX|INTERNAL/.test(String(error.code));
      results.push({
        index,
        outcome: serverError ? 'server-error' : 'expected-negative',
        code: error.code || null,
        message: error.message,
      });
    }
  }
  return {
    iterations,
    seed: args.seed ?? 42,
    expectedNegatives: results.filter((entry) => entry.outcome === 'expected-negative').length,
    unexpectedSuccesses: results.filter((entry) => entry.outcome === 'unexpected-success').length,
    serverErrors: results.filter((entry) => entry.outcome === 'server-error').length,
    results,
    note: 'deterministic invalid-input matrix; not coverage-guided.',
  };
}

/* ------------------------------------------------------------------------- */
/* Invariants                                                                */
/* ------------------------------------------------------------------------- */

function psqlEnv(databaseUrl) {
  const env = {};
  if (!databaseUrl) return env;
  try {
    const url = new URL(databaseUrl);
    if (url.hostname) env.PGHOST = url.hostname;
    if (url.port) env.PGPORT = url.port;
    if (url.username) env.PGUSER = decodeURIComponent(url.username);
    if (url.password) env.PGPASSWORD = decodeURIComponent(url.password);
    if (url.pathname && url.pathname !== '/') env.PGDATABASE = url.pathname.replace(/^\//, '');
  } catch {
    /* databaseUrl may be a libpq keyword string; psql reads it directly */
  }
  return env;
}

function parseInvariantRows(stdout) {
  const counters = {};
  const unavailable = {};
  for (const line of String(stdout || '').split(/\r?\n/)) {
    if (!line.trim()) continue;
    const [metric, rawValue, ...rest] = line.split('|');
    if (!metric) continue;
    const reason = rest.join('|').trim();
    if (rawValue === undefined || rawValue.trim() === '' || /^null$/i.test(rawValue.trim())) {
      if (reason) unavailable[metric] = reason;
      continue;
    }
    const value = Number(rawValue);
    if (Number.isFinite(value)) counters[metric] = value;
    else if (reason) unavailable[metric] = reason;
  }
  return { counters, unavailable };
}

async function invariants(ctx) {
  const config = resolveConfig(ctx);
  const tags = tagRequest(ctx, { family: 'setup', operation: 'invariants', route: 'sql:invariants', step: 'query' });
  const sql = fs.readFileSync(INVARIANTS_SQL_PATH, 'utf8');
  let stdout;
  if (typeof ctx.sql === 'function') {
    const rows = await ctx.sql(sql, tags);
    stdout = Array.isArray(rows)
      ? rows.map((row) => (typeof row === 'string' ? row : `${row.metric}|${row.value ?? ''}|${row.na_reason ?? ''}`)).join('\n')
      : String(rows);
  } else if (ctx.db && typeof ctx.db.query === 'function') {
    const rows = await ctx.db.query(sql);
    stdout = (rows || []).map((row) => `${row.metric}|${row.value ?? ''}|${row.na_reason ?? ''}`).join('\n');
  } else if (typeof ctx.execFile === 'function') {
    const result = await ctx.execFile('psql', ['-X', '-q', '-A', '-t', '-F', '|', '-v', 'ON_ERROR_STOP=1', '-f', INVARIANTS_SQL_PATH], {
      env: { ...process.env, ...psqlEnv(config.databaseUrl) },
    });
    stdout = result.stdout ?? result;
  } else if (config.databaseUrl) {
    try {
      ({ stdout } = await execFileAsync(
        'psql',
        ['-X', '-q', '-A', '-t', '-F', '|', '-v', 'ON_ERROR_STOP=1', '-f', INVARIANTS_SQL_PATH],
        { env: { ...process.env, ...psqlEnv(config.databaseUrl) } },
      ));
    } catch (error) {
      throw new PlatformError('SQL_PROBE_FAILED', `invariants SQL failed: ${error.stderr || error.message}`, { tags });
    }
  } else {
    throw new CapabilityGapError(
      'invariants',
      'invariants require SQL access (ctx.sql, ctx.db.query, ctx.execFile or VENDURE_DATABASE_URL)',
    );
  }

  const { counters, unavailable } = parseInvariantRows(stdout);
  const required = [
    'negative_stock',
    'oversold_orders',
    'duplicate_captures',
    'coupon_reuse',
    'orphan_reservations',
    'ledger_stock_mismatch',
    'webhook_recovery',
    'deadlocks',
  ];
  const missing = required.filter((key) => !Number.isFinite(counters[key]) && !unavailable[key]);
  if (missing.length) {
    throw new PlatformError(
      'INVARIANT_RESULT_INCOMPLETE',
      `invariants.sql did not return ${missing.join(', ')}; refusing to report a missing counter as zero`,
      { missing, tags },
    );
  }
  return {
    negative_stock: counters.negative_stock,
    oversold_orders: counters.oversold_orders,
    duplicate_captures: counters.duplicate_captures,
    coupon_reuse: counters.coupon_reuse,
    coupon_overburn: counters.coupon_reuse,
    orphan_reservations: counters.orphan_reservations ?? null,
    ledger_stock_mismatch: counters.ledger_stock_mismatch ?? null,
    webhook_recovery: counters.webhook_recovery ?? 'N/A',
    webhook_recovery_reason: unavailable.webhook_recovery || null,
    deadlocks: counters.deadlocks,
    paid_without_capture: counters.paid_without_capture ?? null,
    unavailable,
    na: Object.keys(unavailable).length ? unavailable : null,
  };
}

/* ------------------------------------------------------------------------- */
/* Fixture operations                                                        */
/* ------------------------------------------------------------------------- */

function fixtureRunner(ctx) {
  if (ctx && typeof ctx.runFixture === 'function') return (script, args = []) => ctx.runFixture(script, args);
  if (ctx && typeof ctx.execFile === 'function') {
    return (script, args = []) => ctx.execFile(path.join(__dirname, 'fixtures', script), args, {
      cwd: __dirname,
      env: { ...process.env, ...(ctx.env || {}) },
    });
  }
  return null;
}

async function seed(ctx) {
  const run = fixtureRunner(ctx);
  if (!run) throw fixtureGap('seed', 'seed.sh');
  return run('seed.sh', []);
}

async function snapshot(ctx) {
  const run = fixtureRunner(ctx);
  if (!run) throw fixtureGap('snapshot', 'snapshot.sh');
  return run('snapshot.sh', []);
}

async function reset(ctx) {
  const run = fixtureRunner(ctx);
  if (!run) throw fixtureGap('reset', 'reset.sh');
  return run('reset.sh', []);
}

function fixtureGap(operation, script) {
  return new CapabilityGapError(
    operation,
    `${operation} needs ctx.runFixture() or ctx.execFile() to run fixtures/${script}; the canonical dataset is not loaded over HTTP`,
  );
}

/* ------------------------------------------------------------------------- */
/* Capabilities                                                              */
/* ------------------------------------------------------------------------- */

function loadCapabilities() {
  return JSON.parse(fs.readFileSync(CAPABILITIES_PATH, 'utf8'));
}

/* ------------------------------------------------------------------------- */
/* CLI                                                                       */
/* ------------------------------------------------------------------------- */

async function main(argv) {
  const command = argv[2] || 'help';
  const ctx = { env: process.env, config: {}, logger: console };
  switch (command) {
    case 'seed':
      console.log(JSON.stringify(await seed(ctx), null, 2));
      break;
    case 'snapshot':
      console.log(JSON.stringify(await snapshot(ctx), null, 2));
      break;
    case 'reset':
      console.log(JSON.stringify(await reset(ctx), null, 2));
      break;
    case 'invariants':
      console.log(JSON.stringify(await invariants(ctx), null, 2));
      break;
    case 'ping':
      console.log(JSON.stringify(await init(ctx), null, 2));
      break;
    case 'capabilities':
      console.log(JSON.stringify(loadCapabilities(), null, 2));
      break;
    case 'dataset':
      console.log(JSON.stringify(resolveDataset(ctx), null, 2));
      break;
    case 'help':
    default:
      console.log('usage: node adapter.js <seed|snapshot|reset|invariants|ping|capabilities|dataset>');
      if (command !== 'help') process.exitCode = 2;
  }
}

/* ------------------------------------------------------------------------- */
/* Exports                                                                   */
/* ------------------------------------------------------------------------- */

const operations = {
  init,
  home,
  seed,
  snapshot,
  reset,
  invariants,
  catalogList,
  search,
  productDetail,
  cartGet,
  cartAdd,
  cartUpdate,
  cartRemove,
  couponApply,
  login,
  refresh,
  logout,
  profile,
  register,
  forgotPassword,
  checkout,
  pay,
  webhook,
  orderRead,
  adminRead,
  adminMutate,
  adminBulkPrice,
  adminBulkStock,
  adminOrdersPage,
  adminExportCsv,
  raceOversell,
  raceCoupon,
  raceDoubleCapture,
  fuzz,
};

module.exports = {
  platform: PLATFORM,
  adapterVersion: ADAPTER_VERSION,
  contractVersion: CONTRACT_VERSION,
  vendureVersion: VENDURE_VERSION,
  operations,
  ...operations,
  capabilities: loadCapabilities(),
  loadCapabilities,
  resolveConfig,
  resolveDataset,
  parseDatasetYaml,
  parseInvariantRows,
  normalizeOrder,
  normalizeProduct,
  normalizeAddress,
  toMinorUnits,
  fromMinorUnits,
  canonicalJson,
  encodeCursor,
  decodeCursor,
  CANONICAL_DATASET,
  DEFAULT_CONFIG,
  errors: {
    BenchAdapterError,
    ConfigurationError,
    CapabilityGapError,
    PlatformError,
    ExpectedNegativeError,
    AuthError,
    TransportError,
  },
};

if (require.main === module) {
  main(process.argv)
    .then(() => {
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
