'use strict';

/**
 * Saleor adapter for the commerce-bench benchmark.
 *
 * Target: Saleor 3.23.x (pinned in compose.yml, verified against the 3.23.55
 * release schema). Saleor is a GraphQL-only commerce API; this adapter owns
 * every platform-specific detail: JWT authentication, cursor pagination, the
 * checkout-as-cart model, the fake payment provider path and the SQL invariant
 * probes.
 *
 * Zero npm dependencies: Node >= 20 built-ins only.
 *
 * The module exports the operations from docs/ADAPTER-CONTRACT.md. When run as
 * a CLI it also exposes the fixture entry points used by fixtures/*.sh:
 *
 *   node adapter.js seed
 *   node adapter.js invariants
 *   node adapter.js ping
 *   node adapter.js capabilities
 *
 * Every HTTP request is tagged with { platform, family, operation, route, step }.
 * Tags are forwarded to ctx.tag()/ctx.tags when the harness provides them and
 * are always attached to the request as the `x-commerce-bench-tags` header
 * (base64url-encoded JSON).
 */

const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const https = require('node:https');
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');
const { URL } = require('node:url');

const PLATFORM = 'saleor';
const ADAPTER_VERSION = '1.1.0';
const CONTRACT_VERSION = 'commerce-bench/1';
const DEFAULT_SALEOR_VERSION = '3.23.55';
const MAX_RESPONSE_BYTES = 32 * 1024 * 1024;
const USER_AGENT = `commerce-bench-adapter/${PLATFORM}/${ADAPTER_VERSION}`;
// Per-VU customer identities published in the handle manifest. Each VU logs in
// as its own customer so concurrent VUs never share a cart/checkout/order. The
// benchmark caps runs at 300 VUs, so 512 leaves headroom; the pool can never
// exceed the seeded customer count (5000 in the snapshot).
const DEFAULT_CUSTOMER_POOL_SIZE = 512;
// Per-session Zipf product pool. The harness uses it for product selection, so
// a single product handle would make every session hit the same SKU. Bounded
// by the seeded catalogue (2000 in the canonical dataset).
const DEFAULT_PRODUCT_POOL_SIZE = 1000;
// The manifest travels through an exec/env boundary with a 128 KiB limit.
const MAX_HANDLES_BYTES = 128 * 1024;
// Setup/seed traffic is idempotent by natural key. Saleor's API workers recycle
// after 10k requests (uvicorn --limit-max-requests), which can reset a keep-alive
// connection mid-request; retry transport/5xx failures so a seed survives that.
// Measured workload operations are never retried.
const SETUP_MAX_ATTEMPTS = 5;
const SETUP_RETRY_BASE_MS = 250;
// Canonical dataset.yaml counts plus the fixed seed. dataset.yaml is read at
// runtime and BENCH_* environment overrides (see DATASET_ENV_KEYS) win.
const DEFAULT_DATASET_SEED = 42;
const STAFF_IDENTITY_PREFIX = 'bench-staff';

const CAPABILITIES_PATH = path.join(__dirname, 'capabilities.json');
const INVARIANTS_SQL_PATH = path.join(__dirname, 'invariants.sql');
const DATASET_YAML_PATH =
  process.env.BENCH_DATASET_FILE || path.join(__dirname, '..', '..', 'dataset.yaml');

/** Canonical dataset (dataset.yaml fallback). Overridable through env/ctx.dataset. */
const CANONICAL_DATASET = Object.freeze({
  categories: 50,
  products: 2000,
  hotProducts: 200,
  variantsPerProduct: 5,
  coldStock: 1000000,
  hotStock: 100000,
  productImages: 1,
  customers: 5000,
  staffIdentities: 64,
  addressesPerCustomer: 2,
  customerPoolSize: 512,
  productPoolSize: 1000,
  coupons: 102,
  historicalOrders: 50000,
  shippingMethods: 3,
  taxClasses: 2,
  seed: DEFAULT_DATASET_SEED,
});

/**
 * Environment override names for the canonical dataset. The same names are
 * used by every adapter's seeder; the legacy aliases are accepted so an older
 * .env keeps working.
 */
const DATASET_ENV_KEYS = Object.freeze({
  products: ['BENCH_PRODUCT_COUNT', 'BENCH_PRODUCTS'],
  variantsPerProduct: ['BENCH_VARIANTS_PER_PRODUCT'],
  categories: ['BENCH_CATEGORY_COUNT', 'BENCH_CATEGORIES'],
  customers: ['BENCH_CUSTOMER_COUNT', 'BENCH_CUSTOMERS'],
  addressesPerCustomer: ['BENCH_ADDRESSES_PER_CUSTOMER'],
  historicalOrders: ['BENCH_HISTORICAL_ORDER_COUNT', 'BENCH_HISTORICAL_ORDERS'],
  staffIdentities: ['BENCH_STAFF_POOL_SIZE'],
  hotProducts: ['BENCH_HOT_PRODUCT_COUNT', 'BENCH_HOT_PRODUCTS'],
  customerPoolSize: ['BENCH_CUSTOMER_POOL_SIZE'],
  productPoolSize: ['BENCH_PRODUCT_POOL_SIZE'],
  coupons: ['BENCH_COUPON_COUNT', 'BENCH_COUPONS'],
  shippingMethods: ['BENCH_SHIPPING_METHOD_COUNT'],
  taxClasses: ['BENCH_TAX_CLASS_COUNT'],
  coldStock: ['BENCH_COLD_STOCK'],
  hotStock: ['BENCH_HOT_STOCK'],
  seed: ['BENCH_SEED', 'BENCH_DATASET_SEED'],
});

const DEFAULT_CONFIG = Object.freeze({
  apiUrl: 'http://127.0.0.1:8000/graphql/',
  channel: 'bench',
  currency: 'INR',
  country: 'IN',
  warehouseSlug: 'bench-warehouse',
  shippingZoneSlug: 'bench-shipping',
  adminEmail: '',
  adminPassword: '',
  staffPassword: '',
  customerPassword: '',
  saleorVersion: DEFAULT_SALEOR_VERSION,
  timeoutMs: 30000,
  maxRetries: 0,
  // Shared mock payment gateway (docs/GATEWAY-CONTRACT.md). The adapter is the
  // benchmark-only payment seam for Saleor: it creates/confirms the intent here
  // and records the resulting reference in Saleor's Transactions API.
  gatewayUrl: 'http://127.0.0.1:9099',
  databaseUrl: '',
  snapshotDir: path.join(__dirname, 'fixtures', '.snapshot'),
  mediaDir: path.join(__dirname, 'runtime', 'media'),
  cacheUrl: '',
  composeDir: __dirname,
  seedImages: true,
  seedOrders: true,
  seedConcurrency: 8,
  productBatchSize: 20,
  orderBatchSize: 20,
});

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
  }
}

class CapabilityGapError extends BenchAdapterError {
  constructor(operation, reason, details = {}) {
    super('CAPABILITY_GAP', `${operation} is not supported by the Saleor adapter: ${reason}`, {
      operation,
      reason,
      ...details,
    });
    this.operation = operation;
    this.reason = reason;
  }
}

class PlatformError extends BenchAdapterError {
  constructor(code, message, details = {}) {
    super(code, message, details);
    this.expected = false;
  }
}

/** A business-rule rejection the harness should count separately from errors. */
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
  }
}

class TransportError extends BenchAdapterError {
  constructor(code, message, details = {}) {
    super(code, message, details);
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

function resolveConfig(ctx = {}) {
  const env = ctx.env || process.env;
  const fromEnv = pruneUndefined({
    apiUrl: env.SALEOR_API_URL,
    channel: env.SALEOR_CHANNEL,
    currency: env.SALEOR_CURRENCY,
    country: env.SALEOR_COUNTRY,
    warehouseSlug: env.SALEOR_WAREHOUSE_SLUG,
    shippingZoneSlug: env.SALEOR_SHIPPING_ZONE_SLUG,
    adminEmail: env.SALEOR_ADMIN_EMAIL,
    adminPassword: env.SALEOR_ADMIN_PASSWORD,
    staffPassword: env.SALEOR_STAFF_PASSWORD || env.BENCH_STAFF_PASSWORD,
    customerPassword: env.SALEOR_CUSTOMER_PASSWORD,
    saleorVersion: env.SALEOR_VERSION,
    timeoutMs: env.SALEOR_TIMEOUT_MS,
    maxRetries: env.SALEOR_MAX_RETRIES,
    gatewayUrl: env.MOCK_GATEWAY_URL || env.SALEOR_GATEWAY_URL,
    databaseUrl: env.SALEOR_DATABASE_URL,
    snapshotDir: env.SALEOR_SNAPSHOT_DIR,
    mediaDir: env.SALEOR_MEDIA_DIR,
    cacheUrl: env.SALEOR_CACHE_URL,
    composeDir: env.SALEOR_COMPOSE_DIR,
    seedImages: env.SALEOR_SEED_IMAGES,
    seedOrders: env.SALEOR_SEED_ORDERS,
    seedConcurrency: env.SALEOR_SEED_CONCURRENCY,
  });

  const config = { ...DEFAULT_CONFIG, ...fromEnv, ...pruneUndefined(ctx.config || {}) };
  config.timeoutMs = Number(config.timeoutMs) || DEFAULT_CONFIG.timeoutMs;
  config.maxRetries = Number(config.maxRetries) || 0;
  config.seedConcurrency = Math.max(1, Number(config.seedConcurrency) || 1);
  config.productBatchSize = Math.max(1, Number(config.productBatchSize) || 20);
  config.orderBatchSize = Math.max(1, Number(config.orderBatchSize) || 20);
  config.seedImages = toBoolean(config.seedImages, true);
  config.seedOrders = toBoolean(config.seedOrders, true);
  config.apiUrl = String(config.apiUrl).endsWith('/')
    ? String(config.apiUrl)
    : `${config.apiUrl}/`;
  // The runner's driver supplies the shared Nginx entry point (origin only),
  // while SALEOR_API_URL points at the GraphQL endpoint. Saleor serves GraphQL
  // at /graphql/, so an origin-only target must be completed here instead of
  // posting to "/" (nginx -> Django 404).
  try {
    const parsed = new URL(config.apiUrl);
    if (parsed.pathname === '/' || parsed.pathname === '') {
      parsed.pathname = '/graphql/';
      config.apiUrl = parsed.toString();
    }
  } catch {
    /* validated below */
  }
  for (const key of ['snapshotDir', 'mediaDir', 'composeDir']) {
    if (config[key] && !path.isAbsolute(config[key])) config[key] = path.resolve(__dirname, config[key]);
  }

  try {
    // Fails fast on a malformed target.
    // eslint-disable-next-line no-new
    new URL(config.apiUrl);
  } catch (error) {
    throw new ConfigurationError(`SALEOR_API_URL is not a valid URL: ${config.apiUrl}`);
  }
  return config;
}

function requireConfig(config, keys, purpose) {
  const missing = keys.filter((key) => !config[key]);
  if (missing.length) {
    throw new ConfigurationError(
      `Missing configuration for ${purpose}: ${missing.join(', ')}`,
      { missing },
    );
  }
}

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
  validateDataset(dataset);
  return dataset;
}

function validateDataset(dataset) {
  if (dataset.products < 1) throw new ConfigurationError('dataset.products must be >= 1');
  if (dataset.variantsPerProduct < 1) throw new ConfigurationError('dataset.variantsPerProduct must be >= 1');
  if (dataset.hotProducts > dataset.products) {
    throw new ConfigurationError(`dataset.hotProducts (${dataset.hotProducts}) cannot exceed products (${dataset.products})`);
  }
  if (!Number.isFinite(dataset.seed)) throw new ConfigurationError('dataset.seed must be a fixed numeric seed');
  return dataset;
}

/**
 * Parse the canonical dataset.yaml. The file is a Markdown table plus prose;
 * a real YAML `seed:` line is also accepted if the file moves to strict YAML.
 * Only the canonical entity rows are read; unknown prose lines are ignored.
 */
function parseDatasetYaml(text) {
  const labels = {
    'categories': 'categories',
    'products': 'products',
    'variants per product': 'variantsPerProduct',
    'stock per cold variant': 'coldStock',
    'hot sku stock': 'hotStock',
    'product images': 'productImages',
    'customers': 'customers',
    'staff/admin identities': 'staffIdentities',
    'staff identities': 'staffIdentities',
    'hot products': 'hotProducts',
    'addresses per customer': 'addressesPerCustomer',
    'addresses': 'addressesPerCustomer',
    'customer pool size': 'customerPoolSize',
    'product pool size': 'productPoolSize',
    'coupons': 'coupons',
    'historical orders': 'historicalOrders',
    'shipping methods': 'shippingMethods',
    'tax classes/rates': 'taxClasses',
    'tax classes': 'taxClasses',
  };
  const parsed = {};
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.startsWith('|')) {
      const cells = line.split('|').map((cell) => cell.trim());
      if (cells.length < 4) continue;
      const key = labels[cells[1].toLowerCase()];
      if (!key) continue;
      const match = cells[2].replace(/,/g, '').match(/-?\d+/);
      if (match) parsed[key] = Number(match[0]);
      if (key === 'products') {
        const hot = String(cells[3] || '').match(/([\d,]+)\s+hot products/i);
        if (hot) parsed.hotProducts = Number(hot[1].replace(/,/g, ''));
      }
      continue;
    }
    const yamlMatch = line.match(/^([A-Za-z_][A-Za-z0-9_]*)\s*:\s*(-?\d[\d,]*)\s*$/);
    if (yamlMatch) {
      const [, label, raw] = yamlMatch;
      const normalized = label.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/[_-]+/g, ' ').toLowerCase();
      const key = labels[normalized] || labels[label.toLowerCase()];
      if (key) parsed[key] = Number(raw.replace(/,/g, ''));
    }
    if (/^seed\s*:/i.test(line)) {
      const mismatch = line.match(/seed\s*:\s*(\d+)/i);
      if (mismatch) parsed.seed = Number(mismatch[1]);
    }
  }
  const proseSeed = String(text || '').match(/Fixed random seed[^\n]*?(\d{4,})/i);
  if (proseSeed && parsed.seed === undefined) parsed.seed = Number(proseSeed[1]);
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

/**
 * Resolve the canonical dataset for this run: dataset.yaml < env overrides <
 * explicit ctx.dataset. Downscaling the product count also scales hotProducts
 * proportionally (200/2000 = 10%) unless BENCH_HOT_PRODUCT_COUNT is explicit.
 */
function resolveDataset(ctx = {}) {
  const env = ctx.env || process.env;
  const pathToFile = ctx.datasetFile || env.BENCH_DATASET_FILE || DATASET_YAML_PATH;
  let fromFile = {};
  let rawText = '';
  try {
    if (fs.existsSync(pathToFile)) {
      rawText = fs.readFileSync(pathToFile, 'utf8');
      fromFile = parseDatasetYaml(rawText);
    }
  } catch (error) {
    throw new ConfigurationError(`cannot read dataset file ${pathToFile}: ${error.message}`);
  }
  const envOverrides = datasetEnvOverrides(env);
  const ctxOverrides = ctx.dataset || {};
  // dataset.yaml is owned by the benchmark core and may still describe the
  // previous generation while this adapter carries the new canonical contract
  // (socket.json seed.canonical). A file whose fixed seed is not this
  // generation's seed is used for its spec hash only; its counts are ignored
  // until the core document is updated.
  const fileIsCurrentGeneration = fromFile.seed === undefined
    || Number(fromFile.seed) === Number(CANONICAL_DATASET.seed);
  const fileCounts = fileIsCurrentGeneration ? fromFile : {};
  const merged = normalizeDatasetCounts({ ...fileCounts, ...envOverrides, ...ctxOverrides });
  const productsOverridden = envOverrides.products !== undefined || ctxOverrides.products !== undefined;
  const hotOverridden = envOverrides.hotProducts !== undefined || ctxOverrides.hotProducts !== undefined;
  if (productsOverridden && !hotOverridden && merged.products !== CANONICAL_DATASET.products) {
    merged.hotProducts = Math.min(
      merged.products,
      Math.max(1, Math.round((merged.products * CANONICAL_DATASET.hotProducts) / CANONICAL_DATASET.products)),
    );
  }
  validateDataset(merged);
  const dataset = fixturePattern(merged) || merged;
  // Counts+seed identity hash plus the raw dataset.yaml spec hash: the spec
  // hash changes when prices/currency/tax/rules change even if counts do not,
  // so a snapshot seeded from an older spec fails reset loudly.
  const datasetSpecHash = crypto.createHash('sha256').update(rawText || 'defaults').digest('hex');
  return {
    dataset,
    datasetHash: crypto.createHash('sha256').update(JSON.stringify(dataset)).digest('hex'),
    datasetSpecHash,
    source: fs.existsSync(pathToFile) ? pathToFile : 'defaults',
  };
}

function fixturePattern(dataset) {
  // Keep the canonical key order stable for datasetHash.
  const out = {};
  for (const key of Object.keys(CANONICAL_DATASET)) out[key] = dataset[key];
  return out;
}

function canonicalDataset(overrides = {}, env = process.env) {
  return resolveDataset({ env, dataset: overrides }).dataset;
}

function datasetHash(dataset) {
  return crypto.createHash('sha256').update(JSON.stringify(dataset)).digest('hex');
}

function staffIdentityEmail(index) {
  // dataset.yaml deterministic_ids.staff_username: bench-staff-{index:04d}, 1-based.
  return `${STAFF_IDENTITY_PREFIX}-${pad(index + 1, 4)}@example.invalid`;
}

function makeLogger(ctx = {}) {
  const logger = ctx.logger || console;
  const write = (level, message, fields) => {
    const suffix = fields && Object.keys(fields).length ? ` ${JSON.stringify(fields)}` : '';
    if (typeof logger[level] === 'function') logger[level](`[saleor] ${message}${suffix}`);
    else if (typeof logger.log === 'function') logger.log(`[saleor] ${message}${suffix}`);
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

function chunk(items, size) {
  const result = [];
  for (let index = 0; index < items.length; index += size) result.push(items.slice(index, index + size));
  return result;
}

async function pool(items, limit, worker) {
  const results = new Array(items.length);
  let cursor = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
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

function execFileAsync(file, args, options = {}) {
  return new Promise((resolve, reject) => {
    execFile(file, args, { timeout: options.timeout || 300000, maxBuffer: 64 * 1024 * 1024, ...options }, (error, stdout, stderr) => {
      if (error) {
        reject(Object.assign(error, { stdout, stderr }));
        return;
      }
      resolve({ stdout, stderr });
    });
  });
}

/* ------------------------------------------------------------------------- */
/* Tagging                                                                   */
/* ------------------------------------------------------------------------- */

function tagRequest(ctx, fields) {
  const record = { platform: PLATFORM, ...fields };
  // The harness may run the same operation under an interference family
  // (for example checkout_hot reuses checkout). Setup traffic keeps its own
  // family so fixture requests are not mixed into workload metrics.
  // Auth work (login/refresh/logout/adminLogin) is always tagged as its own
  // auth family unless it is setup traffic, so hidden auth cost is visible.
  const isAuthWork = ['login', 'refresh', 'logout', 'adminLogin'].includes(record.operation);
  if (ctx && ctx.family && record.family !== 'setup' && !isAuthWork) record.family = ctx.family;
  if (ctx && ctx.family === 'setup' && isAuthWork) record.family = 'setup';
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
  // Setup traffic must not pin a keep-alive socket to an API worker that is
  // being recycled at its request limit: uvicorn waits for open connections to
  // close before the worker exits. Measured traffic keeps keep-alive.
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
          if (ctx && typeof ctx.onResponse === 'function') {
            try {
              ctx.onResponse({
                ...tags,
                status: result.status,
                durationMs,
                bytes: size,
              });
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
        new TransportError('TRANSPORT_ERROR', `Saleor request failed: ${error.message}`, {
          tags,
          durationMs,
          cause: error.message,
        }),
      );
    });
    if (payload) request.write(payload);
    request.end();
  });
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
      throw new AuthError(`HTTP_${status}`, `Saleor rejected the request (HTTP ${status})`, { tags, status });
    }
    if ([400, 404, 405, 422].includes(status)) {
      throw new ExpectedNegativeError('HTTP_4XX', `Saleor returned HTTP ${status}`, { tags, status });
    }
    throw new TransportError('INVALID_JSON', `Saleor returned a non-JSON response (HTTP ${status})`, {
      tags,
      status,
    });
  }

  if (status >= 400 && status < 500 && !(json.errors && json.errors.length)) {
    if (status === 401 || status === 403) {
      throw new AuthError(`HTTP_${status}`, `Saleor rejected the request (HTTP ${status})`, { tags, status });
    }
    if (status === 429) {
      throw new PlatformError('RATE_LIMITED', 'Saleor rate limited the request', { tags, status });
    }
    if ([400, 404, 405, 422].includes(status)) {
      throw new ExpectedNegativeError('HTTP_4XX', `Saleor returned HTTP ${status}`, { tags, status });
    }
    throw new PlatformError('HTTP_4XX', `Saleor returned HTTP ${status}`, { tags, status });
  }
  if (status >= 500) {
    throw new TransportError('HTTP_5XX', `Saleor returned HTTP ${status}`, { tags, status });
  }
  return json;
}

function graphQLError(errors, tags) {
  const first = errors[0] || {};
  const code = first.extensions?.code || 'GRAPHQL_ERROR';
  const message = first.message || 'Unknown GraphQL error';
  const details = { tags, errors: errors.map((error) => ({ message: error.message, code: error.extensions?.code, path: error.path })) };
  if (['UNAUTHENTICATED', 'JWT_SIGNATURE_EXPIRED', 'JWT_INVALID_TOKEN'].includes(code)) {
    return new AuthError(code, message, details);
  }
  if (code === 'GRAPHQL_ERROR' || code === 'INVALID' || code === 'NOT_FOUND') {
    return new ExpectedNegativeError(code, message, details);
  }
  return new PlatformError(code, message, details);
}

function isAuthError(error) {
  return error instanceof AuthError;
}

/**
 * Retries transient failures for setup/seed requests only. Measured workload
 * requests are never retried: a retried mutation could duplicate a cart, order
 * or capture, so benchmark semantics keep exactly one attempt.
 */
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

/**
 * GraphQL call. There is no hidden refresh or 401 replay here: every workload
 * operation gets exactly one attempt, and a non-idempotent mutation is never
 * replayed. `refresh` is an explicit operation. Setup traffic may proactively
 * refresh an expiring token, tagged as auth work (family auth / operation
 * refresh), because a long seed would otherwise fail mid-run.
 */
async function gql(config, ctx, session, options) {
  const { query, variables = {}, operationName, tags } = options;
  if (!tags) throw new ConfigurationError('gql requires tags');

  if (tags.family === 'setup' && session?.refreshToken) {
    const expiresAt = session.accessTokenExpiresAt || decodeJwtExpiry(session.accessToken);
    if (expiresAt && expiresAt - Date.now() <= 30000) {
      await refreshSession(config, ctx, session);
    }
  }

  const run = async () => {
    const headers = { 'content-type': 'application/json' };
    if (session?.accessToken) headers.authorization = `Bearer ${session.accessToken}`;
    const response = await httpRequest(config, ctx, {
      method: 'POST',
      url: config.apiUrl,
      headers,
      body: { query, variables, operationName },
      tags,
    });
    const json = parseGraphQLResponse(response, tags);
    if (json.errors && json.errors.length) throw graphQLError(json.errors, tags);
    if (!json.data) throw new PlatformError('EMPTY_DATA', 'Saleor returned no data', { tags });
    return json.data;
  };

  return withSetupRetry(tags, run);
}

async function gqlMultipart(config, ctx, session, options) {
  const { query, variables, file, tags } = options;
  const boundary = `----commercebench${crypto.randomBytes(12).toString('hex')}`;
  const operations = { query, variables: { ...variables, [file.field]: null } };
  const map = { 0: [`variables.${file.field}`] };
  const head =
    `--${boundary}\r\nContent-Disposition: form-data; name="operations"\r\n\r\n${JSON.stringify(operations)}\r\n` +
    `--${boundary}\r\nContent-Disposition: form-data; name="map"\r\n\r\n${JSON.stringify(map)}\r\n` +
    `--${boundary}\r\nContent-Disposition: form-data; name="0"; filename="${file.filename}"\r\nContent-Type: ${file.contentType}\r\n\r\n`;
  const tail = `\r\n--${boundary}--\r\n`;
  const body = Buffer.concat([Buffer.from(head, 'utf8'), file.buffer, Buffer.from(tail, 'utf8')]);

  if (tags.family === 'setup' && session?.refreshToken) {
    const expiresAt = session.accessTokenExpiresAt || decodeJwtExpiry(session.accessToken);
    if (expiresAt && expiresAt - Date.now() <= 30000) {
      await refreshSession(config, ctx, session);
    }
  }
  const headers = { 'content-type': `multipart/form-data; boundary=${boundary}` };
  if (session?.accessToken) headers.authorization = `Bearer ${session.accessToken}`;
  return withSetupRetry(tags, async () => {
    const response = await httpRequest(config, ctx, {
      method: 'POST',
      url: config.apiUrl,
      headers,
      body,
      tags,
    });
    const json = parseGraphQLResponse(response, tags);
    if (json.errors && json.errors.length) throw graphQLError(json.errors, tags);
    return json.data;
  });
}

/** Unwraps a mutation payload and converts payload errors to typed errors. */
function mutationPayload(data, field, tags) {
  const payload = data && data[field];
  if (!payload) {
    throw new PlatformError('EMPTY_PAYLOAD', `Saleor returned no payload for ${field}`, { tags });
  }
  const errors = payload.errors || [];
  if (errors.length) {
    const first = errors[0] || {};
    const code = first.code || 'MUTATION_ERROR';
    throw new ExpectedNegativeError(code, `${field}: ${first.message || 'rejected by Saleor'}`, {
      tags,
      field: first.field,
      errors: errors.map((error) => ({ field: error.field, message: error.message, code: error.code })),
    });
  }
  return payload;
}

/* ------------------------------------------------------------------------- */
/* Mock payment gateway                                                      */
/* ------------------------------------------------------------------------- */

/**
 * Benchmark-only payment seam (documented in socket.json payment.fallback).
 *
 * Saleor 3.23 has no sandbox provider in core and this adapter ships no
 * separate Saleor payment app, so the adapter calls the shared mock gateway
 * itself (docs/GATEWAY-CONTRACT.md) and records the resulting reference through
 * Saleor's Transactions API. Money is only reported captured when the gateway
 * confirmed AND Saleor stored the charged transaction; a gateway capture that
 * Saleor could not record is surfaced as a reconciliation error, never as a
 * fake success.
 */
function gatewayBaseUrl(config) {
  return String(config.gatewayUrl || DEFAULT_CONFIG.gatewayUrl).replace(/\/+$/, '');
}

async function gatewayRequest(config, ctx, { method = 'POST', route, body, idempotencyKey } = {}) {
  const url = `${gatewayBaseUrl(config)}${route}`;
  const headers = {};
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (idempotencyKey) headers['idempotency-key'] = idempotencyKey;
  const tags = tagRequest(ctx, {
    family: 'checkout',
    operation: 'pay',
    route: `gateway:${route.replace(/\/v1\/intents\/[^/]+/, '/v1/intents/{id}')}`,
    step: 'gateway',
  });
  const response = await httpRequest(config, ctx, { method, url, headers, body, tags });
  let json = {};
  try {
    json = response.body ? JSON.parse(response.body) : {};
  } catch {
    json = {};
  }
  if (response.status >= 500) {
    throw new TransportError('GATEWAY_5XX', `mock gateway returned HTTP ${response.status}`, {
      status: response.status,
      body: json,
      tags,
    });
  }
  if (response.status >= 400) {
    throw new PlatformError('GATEWAY_4XX', `mock gateway rejected the request (HTTP ${response.status})`, {
      status: response.status,
      body: json,
      tags,
    });
  }
  return { status: response.status, ...json };
}

function gatewayText(value) {
  return value === undefined || value === null ? '' : String(value);
}

/**
 * Record one gateway capture in Saleor. Idempotent by PSP reference: an
 * existing charged transaction is returned instead of creating a second one.
 */
async function recordGatewayCapture(config, ctx, order, { paymentId, intentId, amountMinor, currency }) {
  const admin = await adminSessionFor(ctx);
  const tags = (step) => tagRequest(ctx, {
    family: 'checkout', operation: 'pay', route: 'graphql:transactionCreate', step,
  });
  const existing = await gql(config, ctx, admin, {
    query: Q.ORDER_TRANSACTIONS,
    variables: { id: order.id },
    tags: tags('verify'),
  });
  const prior = (existing.order?.transactions || []).find((entry) =>
    entry.pspReference === paymentId && Number(entry.chargedAmount?.amount || 0) > 0);
  if (prior) {
    return { recorded: true, replayed: true, transaction: prior, admin };
  }

  const amount = (amountMinor / 100).toFixed(2);
  const created = await gql(config, ctx, admin, {
    query: Q.TRANSACTION_CREATE,
    variables: {
      id: order.id,
      transaction: {
        name: 'Cartwright mock gateway',
        message: `Mock gateway capture ${paymentId}`,
        pspReference: paymentId,
        amountCharged: { amount, currency },
      },
      // Saleor 3.23 TransactionEventInput only has pspReference and message;
      // `name`/`type` are rejected ("Unknown field") and made every gateway
      // capture unrecordable (PAYMENT_RECONCILIATION_REQUIRED).
      transactionEvent: {
        pspReference: paymentId,
        message: `Mock gateway capture for intent ${intentId}`,
      },
    },
    tags: tags('create'),
  });
  const payload = mutationPayload(created, 'transactionCreate');
  const transaction = payload.transaction;
  if (!transaction || Number(transaction.chargedAmount?.amount || 0) <= 0) {
    throw new PlatformError('PAYMENT_NOT_RECORDED', 'Saleor did not store the gateway capture as a charged transaction', {
      paymentId, intentId,
    });
  }
  return { recorded: true, replayed: false, transaction, admin };
}

async function gatewayCapture(config, ctx, order) {
  const amountMinor = Math.round(Number(order.total?.gross?.amount || 0) * 100);
  const currency = order.total?.gross?.currency || 'INR';
  if (!(amountMinor > 0)) {
    throw new PlatformError('ORDER_TOTAL_INVALID', `cannot charge order ${order.id} with total ${gatewayText(order.total?.gross?.amount)}`);
  }
  const orderRef = order.number || order.id;
  const idempotencyKey = `saleor-${order.id}-${amountMinor}`;
  const intent = await gatewayRequest(config, ctx, {
    route: '/v1/intents',
    body: { amount_minor: amountMinor, currency, order_ref: orderRef, idempotency_key: idempotencyKey },
    idempotencyKey,
  });
  if (!intent.id) throw new PlatformError('GATEWAY_INTENT_MISSING', 'mock gateway returned no intent id', { intent });

  let confirmed;
  try {
    confirmed = await gatewayRequest(config, ctx, {
      route: `/v1/intents/${encodeURIComponent(intent.id)}/confirm`,
      body: { idempotency_key: `${idempotencyKey}-confirm`, payment_ref: idempotencyKey },
      idempotencyKey: `${idempotencyKey}-confirm`,
    });
  } catch (error) {
    // A lost confirm response may still have captured. Reconcile by reading the
    // intent; never retry the confirm (a retry could double-charge).
    let reconciled = null;
    try {
      reconciled = await gatewayRequest(config, ctx, { method: 'GET', route: `/v1/intents/${encodeURIComponent(intent.id)}` });
    } catch {
      reconciled = null;
    }
    if (reconciled?.status === 'succeeded' && reconciled.payment_id) {
      confirmed = reconciled;
    } else {
      return {
        captured: false,
        gatewayIntentId: intent.id,
        gatewayFault: {
          status: error.code || error.name,
          transportStatus: error.details?.status ?? null,
          reconciled: Boolean(reconciled),
          intentStatus: reconciled?.status ?? null,
        },
        paymentState: reconciled?.status === 'requires_payment' ? 'payment_failed' : 'payment_unknown',
      };
    }
  }
  const paymentId = confirmed.payment_id;
  if (confirmed.status !== 'succeeded' || !paymentId) {
    return {
      captured: false,
      gatewayIntentId: intent.id,
      gatewayFault: { status: confirmed.status || 'unknown', reconciled: true, intentStatus: confirmed.status || null },
      paymentState: confirmed.status === 'succeeded' ? 'payment_unknown' : 'payment_failed',
    };
  }

  let recorded;
  try {
    recorded = await recordGatewayCapture(config, ctx, order, {
      paymentId, intentId: intent.id, amountMinor, currency,
    });
  } catch (error) {
    // The gateway captured but Saleor could not store it. Refund best-effort
    // and fail loudly: an unrecorded capture must never look paid.
    let refund = null;
    try {
      refund = await gatewayRequest(config, ctx, {
        route: `/v1/intents/${encodeURIComponent(intent.id)}/refund`,
        body: { amount_minor: amountMinor, idempotency_key: `${idempotencyKey}-refund` },
        idempotencyKey: `${idempotencyKey}-refund`,
      });
    } catch {
      refund = null;
    }
    throw new PlatformError('PAYMENT_RECONCILIATION_REQUIRED', error.message, {
      orderId: order.id,
      gatewayIntentId: intent.id,
      gatewayPaymentId: paymentId,
      charged: true,
      recorded: false,
      refundIssued: Boolean(refund),
      cause: error.code || error.name,
    });
  }

  const after = await gql(config, ctx, recorded.admin, {
    query: Q.ORDER,
    variables: { id: order.id },
    tags: tagRequest(ctx, { family: 'checkout', operation: 'pay', route: 'graphql:order', step: 'verify_capture' }),
  });
  const finalOrder = after.order || {};
  if (!['full', 'overcharged', 'partial'].includes(String(finalOrder.chargeStatus || '').toLowerCase())) {
    throw new PlatformError('PAYMENT_STATE_NOT_VISIBLE', `transaction was stored but order chargeStatus is ${finalOrder.chargeStatus}`, {
      orderId: order.id, gatewayPaymentId: paymentId,
    });
  }
  return {
    captured: true,
    gatewayIntentId: intent.id,
    gatewayPaymentId: paymentId,
    transactionId: recorded.transaction.id,
    replayed: recorded.replayed,
    chargeStatus: finalOrder.chargeStatus,
    amount: amountMinor / 100,
    currency,
    paymentState: 'captured',
  };
}

/* ------------------------------------------------------------------------- */
/* Sessions and JWT                                                          */
/* ------------------------------------------------------------------------- */

const refreshLocks = new WeakMap();

function decodeJwtExpiry(token) {
  try {
    const payload = token.split('.')[1];
    if (!payload) return null;
    const decoded = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    return typeof decoded.exp === 'number' ? decoded.exp * 1000 : null;
  } catch {
    return null;
  }
}

function newSession(fields) {
  return {
    platform: PLATFORM,
    kind: fields.kind || 'customer',
    email: fields.email,
    userId: fields.userId || null,
    accessToken: fields.accessToken || null,
    refreshToken: fields.refreshToken || null,
    accessTokenExpiresAt: fields.accessToken ? decodeJwtExpiry(fields.accessToken) : null,
    checkoutId: null,
    checkoutToken: null,
    orderId: null,
    orderNumber: null,
    paymentMethod: null,
    paymentState: null,
    addressCursor: 0,
    createdAt: Date.now(),
  };
}

/**
 * The session for one dispatch.
 *
 * A guest journey has no login, so the harness passes null. Saleor supports
 * anonymous checkout, so keep one anonymous session per VU in ctx.state (the
 * driver scopes it to the VU) instead of failing every guest cart/checkout
 * step. A supplied session always wins.
 *
 * Guest contact email: a guest has no account. The adapter uses an explicit
 * caller-supplied guest email when present (ctx.state.guestEmail) and
 * otherwise a synthetic per-session `bench-guest-<uuid>@bench.invalid`
 * address. This is documented in capabilities.json (guestCheckout); it is
 * never a shared customer identity and is not used for authentication.
 */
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

function refreshSession(config, ctx, session) {
  const existing = refreshLocks.get(session);
  if (existing) return existing;
  const promise = (async () => {
    if (!session.refreshToken) {
      throw new AuthError('NO_REFRESH_TOKEN', 'Session has no refresh token');
    }
    // tokenRefresh must not carry an expired Authorization header.
    const data = await gql(config, ctx, null, {
      query: Q.TOKEN_REFRESH,
      variables: { refreshToken: session.refreshToken },
      tags: tagRequest(ctx, {
        family: 'auth',
        operation: 'refresh',
        route: 'graphql:tokenRefresh',
        step: 'request',
      }),
    });
    const payload = data.tokenRefresh;
    if (!payload || !payload.token) {
      throw new AuthError('REFRESH_FAILED', 'Saleor rejected the refresh token');
    }
    session.accessToken = payload.token;
    session.accessTokenExpiresAt = decodeJwtExpiry(payload.token);
    if (payload.refreshToken) session.refreshToken = payload.refreshToken;
    return session.accessToken;
  })().finally(() => {
    refreshLocks.delete(session);
  });
  refreshLocks.set(session, promise);
  return promise;
}

/* ------------------------------------------------------------------------- */
/* GraphQL documents                                                         */
/* ------------------------------------------------------------------------- */

// Shared checkout selection. Saleor's checkout is both the cart and the
// pre-order object; the field list is kept in one place so every operation
// observes the same shape.
const CHECKOUT_FIELDS = `id token email voucherCode user { id }
    totalPrice { gross { amount currency } }
    lines { id quantity variant { id sku product { id name } } }
    shippingMethods { id name active price { amount currency } }`;

const Q = {
  SHOP: `query BenchShop($slug: String) {
    shop { name channelCurrencies }
    channel(slug: $slug) {
      id slug name isActive currencyCode defaultCountry { code }
      warehouses { id slug name }
      orderSettings { allowUnpaidOrders }
      paymentSettings { defaultTransactionFlowStrategy }
      taxConfiguration { id }
    }
  }`,

  TOKEN_CREATE: `mutation BenchTokenCreate($email: String!, $password: String!) {
    tokenCreate(email: $email, password: $password) {
      token refreshToken csrfToken
      user { id email isStaff }
      errors { field message code }
    }
  }`,

  TOKEN_REFRESH: `mutation BenchTokenRefresh($refreshToken: String!) {
    tokenRefresh(refreshToken: $refreshToken) { token }
  }`,

  ACCOUNT_REGISTER: `mutation BenchAccountRegister($input: AccountRegisterInput!) {
    accountRegister(input: $input) {
      user { id email }
      errors { field message code }
    }
  }`,

  REQUEST_PASSWORD_RESET: `mutation BenchRequestPasswordReset($email: String!, $redirectUrl: String!, $channel: String) {
    requestPasswordReset(email: $email, redirectUrl: $redirectUrl, channel: $channel) {
      errors { field message code }
    }
  }`,

  PRODUCTS: `query BenchProducts($first: Int!, $after: String, $channel: String, $search: String, $slugs: [String!]) {
    products(first: $first, after: $after, channel: $channel, search: $search, filter: { slugs: $slugs }) {
      totalCount
      pageInfo { hasNextPage endCursor }
      edges {
        node {
          id name slug
          category { id name }
          thumbnail { url }
          media { id url }
          pricing { priceRange { start { gross { amount currency } } stop { gross { amount currency } } } }
          variants { id sku name quantityAvailable }
        }
      }
    }
  }`,

  // Seeding repair probe: a published listing without an availability date is
  // not purchasable (Product.isAvailable stays false), so existing rows from an
  // older seed must be repaired idempotently.
  PRODUCT_AVAILABILITY: `query BenchProductAvailability($first: Int!, $after: String, $channel: String) {
    products(first: $first, after: $after, channel: $channel) {
      pageInfo { hasNextPage endCursor }
      edges {
        node {
          id
          channelListings { channel { id } availableForPurchaseAt }
        }
      }
    }
  }`,

  PRODUCT_CHANNEL_LISTING_UPDATE: `mutation BenchProductChannelListingUpdate($id: ID!, $input: ProductChannelListingUpdateInput!) {
    productChannelListingUpdate(id: $id, input: $input) {
      product { id }
      errors { field message code }
    }
  }`,

  PRODUCT: `query BenchProduct($id: ID!, $channel: String) {
    product(id: $id, channel: $channel) {
      id name slug
      category { id name }
      defaultVariant { id sku }
      variants {
        id sku name quantityAvailable
        pricing { price { gross { amount currency } } }
      }
      pricing { priceRange { start { gross { amount currency } } stop { gross { amount currency } } } }
      media { id url alt }
      isAvailable
    }
  }`,


  CHECKOUT_CREATE: `mutation BenchCheckoutCreate($input: CheckoutCreateInput!) {
    checkoutCreate(input: $input) {
      checkout { ${CHECKOUT_FIELDS} }
      errors { field message code }
    }
  }`,

  CHECKOUT_CUSTOMER_ATTACH: `mutation BenchCheckoutCustomerAttach($id: ID!, $customerId: ID!) {
    checkoutCustomerAttach(id: $id, customerId: $customerId) {
      checkout { id }
      errors { field message code }
    }
  }`,

  CHECKOUT_LINES_ADD: `mutation BenchCheckoutLinesAdd($id: ID!, $lines: [CheckoutLineInput!]!) {
    checkoutLinesAdd(id: $id, lines: $lines) {
      checkout { ${CHECKOUT_FIELDS} }
      errors { field message code }
    }
  }`,

  CHECKOUT_LINES_UPDATE: `mutation BenchCheckoutLinesUpdate($id: ID!, $lines: [CheckoutLineUpdateInput!]!) {
    checkoutLinesUpdate(id: $id, lines: $lines) {
      checkout { ${CHECKOUT_FIELDS} }
      errors { field message code }
    }
  }`,

  CHECKOUT_LINES_DELETE: `mutation BenchCheckoutLinesDelete($id: ID!, $linesIds: [ID!]!) {
    checkoutLinesDelete(id: $id, linesIds: $linesIds) {
      checkout { ${CHECKOUT_FIELDS} }
      errors { field message code }
    }
  }`,

  CHECKOUT_ADD_PROMO: `mutation BenchCheckoutAddPromoCode($id: ID!, $promoCode: String!) {
    checkoutAddPromoCode(id: $id, promoCode: $promoCode) {
      checkout { id voucherCode discountName discount { amount } totalPrice { gross { amount currency } } }
      errors { field message code }
    }
  }`,

  CHECKOUT_EMAIL_UPDATE: `mutation BenchCheckoutEmailUpdate($id: ID!, $email: String!) {
    checkoutEmailUpdate(id: $id, email: $email) {
      checkout { id email }
      errors { field message code }
    }
  }`,

  CHECKOUT_SHIPPING_ADDRESS: `mutation BenchCheckoutShippingAddress($id: ID!, $address: AddressInput!) {
    checkoutShippingAddressUpdate(id: $id, shippingAddress: $address) {
      checkout { id shippingAddress { id } }
      errors { field message code }
    }
  }`,

  CHECKOUT_BILLING_ADDRESS: `mutation BenchCheckoutBillingAddress($id: ID!, $address: AddressInput!) {
    checkoutBillingAddressUpdate(id: $id, billingAddress: $address) {
      checkout { id billingAddress { id } }
      errors { field message code }
    }
  }`,

  CHECKOUT_SHIPPING_METHODS: `query BenchCheckoutShippingMethods($id: ID!) {
    checkout(id: $id) {
      id
      isShippingRequired
      shippingMethods { id name active price { amount currency } }
      totalPrice { gross { amount currency } }
    }
  }`,

  CHECKOUT_DELIVERY_UPDATE: `mutation BenchCheckoutDeliveryUpdate($id: ID!, $deliveryMethodId: ID) {
    checkoutDeliveryMethodUpdate(id: $id, deliveryMethodId: $deliveryMethodId) {
      checkout { id shippingPrice { gross { amount currency } } totalPrice { gross { amount currency } } }
      errors { field message code }
    }
  }`,

  CHECKOUT_COMPLETE: `mutation BenchCheckoutComplete($id: ID!) {
    checkoutComplete(id: $id) {
      order {
        id number
        status chargeStatus
        total { gross { amount currency } }
        lines { id quantity variant { id sku } }
      }
      confirmationNeeded
      errors { field message code }
    }
  }`,

  ORDER: `query BenchOrder($id: ID!) {
    order(id: $id) {
      id number status chargeStatus
      created
      total { gross { amount currency } }
      totalCharged { amount currency }
      user { id email }
      channel { slug }
      lines {
        id quantity quantityToFulfill productName variantName productSku
        totalPrice { gross { amount currency } }
      }
    }
  }`,

  // Saleor's homepage activity feed: real order lifecycle events
  // (payment, fulfillment, cancellation). It is the closest thing 3.23 has to
  // an audit log; see capabilities.json for the exact wording.
  HOMEPAGE_EVENTS: `query BenchHomepageEvents($first: Int!, $after: String) {
    homepageEvents(first: $first, after: $after) {
      totalCount
      pageInfo { hasNextPage endCursor }
      edges {
        node {
          id date type message orderNumber
          user { id email }
        }
      }
    }
  }`,

  DASHBOARD: `query BenchDashboard($channel: String) {
    shop { name }
    channel(slug: $channel) { id slug currencyCode }
    orders(first: 1) { totalCount }
    products(first: 1, channel: $channel) { totalCount }
    checkouts(first: 1) { totalCount }
  }`,

  ORDER_FULFILL: `mutation BenchOrderFulfill($order: ID!, $input: OrderFulfillInput!) {
    orderFulfill(order: $order, input: $input) {
      order { id status }
      fulfillments { id status }
      errors { field message code }
    }
  }`,

  ORDER_TRANSACTIONS: `query BenchOrderTransactions($id: ID!) {
    order(id: $id) {
      id number
      total { gross { amount currency } }
      transactions { id pspReference name chargedAmount { amount currency } }
    }
  }`,

  TRANSACTION_CREATE: `mutation BenchTransactionCreate($id: ID!, $transaction: TransactionCreateInput!, $transactionEvent: TransactionEventInput) {
    transactionCreate(id: $id, transaction: $transaction, transactionEvent: $transactionEvent) {
      transaction { id pspReference chargedAmount { amount currency } }
      errors { field message code }
    }
  }`,

  ME_ADDRESSES: `query BenchMeAddresses {
    me { id email addresses { id firstName lastName companyName streetAddress1 streetAddress2 city cityArea postalCode countryArea country { code } phone } }
  }`,

  CUSTOMER_ADDRESSES: `query BenchCustomerAddresses($id: ID!) {
    user(id: $id) { id email addresses { id firstName lastName companyName streetAddress1 streetAddress2 city cityArea postalCode countryArea country { code } phone } }
  }`,

  ADDRESS_CREATE: `mutation BenchAddressCreate($userId: ID!, $address: AddressInput!) {
    addressCreate(userId: $userId, input: $address) {
      address { id }
      errors { field message code }
    }
  }`,

  CUSTOMER_CREATE: `mutation BenchCustomerCreate($input: UserCreateInput!) {
    customerCreate(input: $input) {
      user { id email }
      errors { field message code }
    }
  }`,

  CUSTOMERS: `query BenchCustomers($first: Int!, $after: String, $search: String) {
    customers(first: $first, after: $after, filter: { search: $search }) {
      totalCount
      pageInfo { hasNextPage endCursor }
      edges { node { id email firstName lastName } }
    }
  }`,

  VOUCHERS: `query BenchVouchers($first: Int!, $after: String) {
    vouchers(first: $first, after: $after) {
      totalCount
      pageInfo { hasNextPage endCursor }
      edges { node { id name code type usageLimit singleUse endDate channelListings { channel { slug } discountValue } } }
    }
  }`,

  CHANNELS: `query BenchChannels {
    channels { id slug name isActive currencyCode warehouses { id } }
  }`,

  WAREHOUSES: `query BenchWarehouses($first: Int) {
    warehouses(first: $first) { edges { node { id name slug email } } }
  }`,

  SHIPPING_ZONES: `query BenchShippingZones($first: Int) {
    shippingZones(first: $first) {
      edges { node { id name warehouses { id } channels { id } shippingMethods { id name channelListings { channel { id } price { amount currency } } } } }
    }
  }`,

  TAX_CLASSES: `query BenchTaxClasses($first: Int) {
    taxClasses(first: $first) { edges { node { id name } } }
  }`,

  PRODUCT_TYPES: `query BenchProductTypes($first: Int) {
    productTypes(first: $first) { edges { node { id name slug } } }
  }`,

  CATEGORIES: `query BenchCategories($first: Int) {
    categories(first: $first) { edges { node { id name slug parent { id } } } }
  }`,

  ATTRIBUTES: `query BenchAttributes($first: Int) {
    attributes(first: $first) { edges { node { id name slug choices(first: 20) { edges { node { id name slug } } } } } }
  }`,

  ATTRIBUTE_CREATE: `mutation BenchAttributeCreate($input: AttributeCreateInput!) {
    attributeCreate(input: $input) { attribute { id name slug } errors { field message code } }
  }`,

  PRODUCT_TYPE_CREATE: `mutation BenchProductTypeCreate($input: ProductTypeInput!) {
    productTypeCreate(input: $input) { productType { id name slug } errors { field message code } }
  }`,

  CATEGORY_CREATE: `mutation BenchCategoryCreate($input: CategoryInput!, $parent: ID) {
    categoryCreate(input: $input, parent: $parent) { category { id name slug } errors { field message code } }
  }`,

  WAREHOUSE_CREATE: `mutation BenchWarehouseCreate($input: WarehouseCreateInput!) {
    createWarehouse(input: $input) { warehouse { id name slug } errors { field message code } }
  }`,

  SHIPPING_ZONE_CREATE: `mutation BenchShippingZoneCreate($input: ShippingZoneCreateInput!) {
    shippingZoneCreate(input: $input) { shippingZone { id name } errors { field message code } }
  }`,

  SHIPPING_ZONE_UPDATE: `mutation BenchShippingZoneUpdate($id: ID!, $input: ShippingZoneUpdateInput!) {
    shippingZoneUpdate(id: $id, input: $input) { shippingZone { id name } errors { field message code } }
  }`,

  SHIPPING_PRICE_CREATE: `mutation BenchShippingPriceCreate($input: ShippingPriceInput!) {
    shippingPriceCreate(input: $input) { shippingMethod { id name } errors { field message code } }
  }`,

  SHIPPING_CHANNEL_LISTING: `mutation BenchShippingChannelListing($id: ID!, $input: ShippingMethodChannelListingInput!) {
    shippingMethodChannelListingUpdate(id: $id, input: $input) { shippingMethod { id } errors { field message code } }
  }`,

  TAX_CLASS_CREATE: `mutation BenchTaxClassCreate($input: TaxClassCreateInput!) {
    taxClassCreate(input: $input) { taxClass { id name } errors { field message code } }
  }`,

  TAX_CONFIG_UPDATE: `mutation BenchTaxConfigurationUpdate($id: ID!, $input: TaxConfigurationUpdateInput!) {
    taxConfigurationUpdate(id: $id, input: $input) { taxConfiguration { id } errors { field message code } }
  }`,

  TAX_COUNTRY_UPDATE: `mutation BenchTaxCountryUpdate($countryCode: CountryCode!, $rates: [TaxClassRateInput!]!) {
    taxCountryConfigurationUpdate(countryCode: $countryCode, updateTaxClassRates: $rates) {
      taxCountryConfiguration { country { code } }
      errors { field message code }
    }
  }`,

  CHANNEL_CREATE: `mutation BenchChannelCreate($input: ChannelCreateInput!) {
    channelCreate(input: $input) { channel { id slug isActive } errors { field message code } }
  }`,

  CHANNEL_UPDATE: `mutation BenchChannelUpdate($id: ID!, $input: ChannelUpdateInput!) {
    channelUpdate(id: $id, input: $input) { channel { id slug isActive } errors { field message code } }
  }`,

  CHANNEL_ACTIVATE: `mutation BenchChannelActivate($id: ID!) {
    channelActivate(id: $id) { channel { id isActive } errors { field message code } }
  }`,

  PRODUCT_BULK_CREATE: `mutation BenchProductBulkCreate($products: [ProductBulkCreateInput!]!) {
    productBulkCreate(products: $products, errorPolicy: REJECT_EVERYTHING) {
      count
      results { product { id name slug variants { id sku } } errors { path message code } }
      errors { path message code }
    }
  }`,

  PRODUCT_MEDIA_CREATE: `mutation BenchProductMediaCreate($productId: ID!, $file: Upload!, $alt: String) {
    productMediaCreate(input: { product: $productId, image: $file, alt: $alt }) {
      media { id url }
      errors { field message code }
    }
  }`,

  PRODUCT_MEDIA_CREATE_URL: `mutation BenchProductMediaCreateUrl($productId: ID!, $mediaUrl: String!, $alt: String) {
    productMediaCreate(input: { product: $productId, mediaUrl: $mediaUrl, alt: $alt }) {
      media { id url }
      errors { field message code }
    }
  }`,

  VOUCHER_CREATE: `mutation BenchVoucherCreate($input: VoucherInput!) {
    voucherCreate(input: $input) { voucher { id name code } errors { field message code } }
  }`,

  VOUCHER_CHANNEL_LISTING: `mutation BenchVoucherChannelListing($id: ID!, $input: VoucherChannelListingInput!) {
    voucherChannelListingUpdate(id: $id, input: $input) { voucher { id } errors { field message code } }
  }`,

  ORDER_BULK_CREATE: `mutation BenchOrderBulkCreate($orders: [OrderBulkCreateInput!]!, $stockUpdatePolicy: StockUpdatePolicyEnum) {
    orderBulkCreate(orders: $orders, errorPolicy: REJECT_EVERYTHING, stockUpdatePolicy: $stockUpdatePolicy) {
      count
      results { order { id number } errors { path message code } }
      errors { path message code }
    }
  }`,

  ORDER_BY_EXTERNAL_REFERENCE: `query BenchOrderByReference($externalReference: String!) {
    order(externalReference: $externalReference) { id number }
  }`,

  ORDER_LIST: `query BenchOrderList($first: Int!, $after: String) {
    orders(first: $first, after: $after) {
      totalCount
      pageInfo { hasNextPage endCursor }
      edges { node { id number status chargeStatus total { gross { amount currency } } created } }
    }
  }`,

  CHECKOUT_LIST: `query BenchCheckoutList($first: Int!, $after: String) {
    checkouts(first: $first, after: $after) {
      pageInfo { hasNextPage endCursor }
      edges { node { id email totalPrice { gross { amount } } created } }
    }
  }`,


  PRODUCT_UPDATE: `mutation BenchProductUpdate($id: ID!, $input: ProductInput!) {
    productUpdate(id: $id, input: $input) { product { id name updatedAt } errors { field message code } }
  }`,

  PRODUCT_DELETE: `mutation BenchProductDelete($id: ID!) {
    productDelete(id: $id) { product { id } errors { field message code } }
  }`,

  VARIANT_UPDATE: `mutation BenchVariantUpdate($id: ID!, $input: ProductVariantInput!) {
    productVariantUpdate(id: $id, input: $input) { productVariant { id sku } errors { field message code } }
  }`,

  ORDER_CONFIRM: `mutation BenchOrderConfirm($id: ID!) {
    orderConfirm(id: $id) { order { id status } errors { field message code } }
  }`,

  ORDER_CANCEL: `mutation BenchOrderCancel($id: ID!) {
    orderCancel(id: $id) { order { id status } errors { field message code } }
  }`,

  ORDER_MARK_PAID: `mutation BenchOrderMarkPaid($id: ID!) {
    orderMarkAsPaid(id: $id) { order { id chargeStatus } errors { field message code } }
  }`,

  STOCK_BULK_UPDATE: `mutation BenchStockBulkUpdate($stocks: [StockBulkUpdateInput!]!) {
    stockBulkUpdate(stocks: $stocks) { count errors { field message code } }
  }`,


  UPDATE_METADATA: `mutation BenchUpdateMetadata($id: ID!, $input: [MetadataInput!]!) {
    updateMetadata(id: $id, input: $input) { errors { field message code } }
  }`,

  CUSTOMER_UPDATE: `mutation BenchCustomerUpdate($id: ID!, $input: CustomerInput!) {
    customerUpdate(id: $id, input: $input) { user { id firstName } errors { field message code } }
  }`,
};

/* ------------------------------------------------------------------------- */
/* Dataset seeding                                                           */
/* ------------------------------------------------------------------------- */

// One canonical product image shared by every platform (media/bench-product.png).
// Read it instead of embedding a second copy; BENCH_MEDIA_FILE can point at the
// same file from another checkout layout.
const BENCH_MEDIA_FILE =
  process.env.BENCH_MEDIA_FILE || path.join(__dirname, '..', '..', 'media', 'bench-product.png');
function benchImagePng() {
  return fs.readFileSync(BENCH_MEDIA_FILE);
}

/** Canonical price formula (dataset.yaml v2): slot 1 (Small) = 19.99,
 * slot 2 (Large) = 24.99, further slots fall back to base; prices include 0%
 * standard tax and are in the canonical currency (INR). */
function productPriceCents(index, variantIndex = 0) {
  return variantIndex === 1 ? 2499 : 1999;
}

function formatPrice(cents) {
  return (cents / 100).toFixed(2);
}

/** Canonical historical order amount: base price 19.99 + standard shipping
 * 49.00 = 68.99 (dataset.yaml historical_order_rule.total_amount). */
function historicalAmountCents() {
  return 6899;
}

const CANONICAL_VARIANT_NAMES = Object.freeze(['Small', 'Large']);
const CANONICAL_VARIANT_SLOTS = Object.freeze(['s', 'l']);

function variantSlot(index) {
  return CANONICAL_VARIANT_SLOTS[index] || `v${index + 1}`;
}

function variantSizeNames(count) {
  return Array.from({ length: count }, (_, index) => CANONICAL_VARIANT_NAMES[index] || `Variant ${index + 1}`);
}

function productSlug(index) {
  return `bench-product-${pad(index + 1)}`;
}

function productName(index) {
  return `Bench Product ${pad(index + 1)}`;
}

function customerEmail(index) {
  return `bench-customer-${pad(index + 1)}@example.invalid`;
}

function seedAddress(index, slot = 0) {
  return {
    firstName: 'Bench',
    lastName: `Customer ${pad(index + 1)}`,
    streetAddress1: `${pad(index + 1)} Bench Street`,
    streetAddress2: slot === 0 ? '' : `Apt ${slot + 1}`,
    city: 'Mumbai',
    postalCode: '400001',
    countryArea: 'Maharashtra',
    country: 'IN',
    phone: '9876543210',
  };
}

function seedAddressInput(index, slot = 0, country = 'IN') {
  const address = seedAddress(index, slot);
  return {
    firstName: address.firstName,
    lastName: address.lastName,
    streetAddress1: address.streetAddress1,
    ...(address.streetAddress2 ? { streetAddress2: address.streetAddress2 } : {}),
    city: address.city,
    postalCode: address.postalCode,
    countryArea: address.countryArea,
    country: address.country || country,
    phone: address.phone,
  };
}

function datasetHash(dataset) {
  return crypto.createHash('sha256').update(JSON.stringify(dataset)).digest('hex');
}

async function ensureWarehouse(config, ctx, session, log) {
  const tags = (step) => tagRequest(ctx, { family: 'setup', operation: 'seed.warehouse', route: 'graphql:warehouses', step });
  const data = await gql(config, ctx, session, {
    query: Q.WAREHOUSES,
    variables: { first: 50 },
    tags: tags('lookup'),
  });
  const found = data.warehouses.edges.map((edge) => edge.node).find((item) => item.slug === config.warehouseSlug);
  if (found) return found;

  const created = await gql(config, ctx, session, {
    query: Q.WAREHOUSE_CREATE,
    variables: {
      input: {
        name: 'Bench Warehouse',
        slug: config.warehouseSlug,
        email: 'bench-warehouse@example.invalid',
        address: {
          firstName: 'Bench',
          lastName: 'Warehouse',
          streetAddress1: '1 Bench Way',
          city: 'Mumbai',
          postalCode: '400001',
          countryArea: 'Maharashtra',
          country: config.country,
        },
      },
    },
    tags: tags('create'),
  });
  const warehouse = mutationPayload(created, 'createWarehouse').warehouse;
  log.info('warehouse created', { id: warehouse.id });
  return warehouse;
}

async function ensureShippingZone(config, ctx, session, log) {
  const tags = (step) => tagRequest(ctx, { family: 'setup', operation: 'seed.shippingZone', route: 'graphql:shippingZones', step });
  const data = await gql(config, ctx, session, {
    query: Q.SHIPPING_ZONES,
    variables: { first: 50 },
    tags: tags('lookup'),
  });
  const found = data.shippingZones.edges.map((edge) => edge.node).find((item) => item.name === 'Bench Shipping');
  if (found) return found;

  const created = await gql(config, ctx, session, {
    query: Q.SHIPPING_ZONE_CREATE,
    variables: {
      input: {
        name: 'Bench Shipping',
        description: 'commerce-bench synthetic shipping zone',
        countries: [config.country],
      },
    },
    tags: tags('create'),
  });
  const zone = mutationPayload(created, 'shippingZoneCreate').shippingZone;
  log.info('shipping zone created', { id: zone.id });
  return zone;
}

// Saleor only lets a shipping zone hold warehouses that share a channel with
// it, and the channel is created after the zone, so the warehouse assignment
// happens once the channel exists.
async function ensureShippingZoneWarehouse(config, ctx, session, log, { shippingZoneId, warehouseId }) {
  const tags = (step) => tagRequest(ctx, { family: 'setup', operation: 'seed.shippingZone', route: 'graphql:shippingZones', step });
  const zones = await gql(config, ctx, session, {
    query: Q.SHIPPING_ZONES,
    variables: { first: 50 },
    tags: tags('warehouses'),
  });
  const zone = zones.shippingZones.edges.map((edge) => edge.node).find((item) => item.id === shippingZoneId);
  if ((zone?.warehouses || []).some((item) => item.id === warehouseId)) return zone;
  const updated = await gql(config, ctx, session, {
    query: Q.SHIPPING_ZONE_UPDATE,
    variables: { id: shippingZoneId, input: { addWarehouses: [warehouseId] } },
    tags: tags('warehouseUpdate'),
  });
  mutationPayload(updated, 'shippingZoneUpdate');
  log.info('shipping zone warehouse assigned', { shippingZoneId, warehouseId });
  return zone;
}

async function ensureChannel(config, ctx, session, log, { warehouseId, shippingZoneId }) {
  const tags = (step) => tagRequest(ctx, { family: 'setup', operation: 'seed.channel', route: 'graphql:channel', step });
  const shop = await gql(config, ctx, session, {
    query: Q.SHOP,
    variables: { slug: config.channel },
    tags: tags('lookup'),
  });
  let channel = shop.channel;

  if (!channel) {
    const created = await gql(config, ctx, session, {
      query: Q.CHANNEL_CREATE,
      variables: {
        input: {
          name: 'Bench Channel',
          slug: config.channel,
          currencyCode: config.currency,
          defaultCountry: config.country,
          addWarehouses: [warehouseId],
          addShippingZones: [shippingZoneId],
          orderSettings: { allowUnpaidOrders: true, automaticallyConfirmAllNewOrders: true },
          paymentSettings: { defaultTransactionFlowStrategy: 'CHARGE' },
        },
      },
      tags: tags('create'),
    });
    channel = mutationPayload(created, 'channelCreate').channel;
    log.info('channel created', { id: channel.id, slug: channel.slug });
  } else {
    const needsWarehouse = !(channel.warehouses || []).some((item) => item.id === warehouseId);
    const zones = await gql(config, ctx, session, {
      query: Q.SHIPPING_ZONES,
      variables: { first: 50 },
      tags: tags('shippingZones'),
    });
    const zone = zones.shippingZones.edges
      .map((edge) => edge.node)
      .find((item) => item.id === shippingZoneId);
    const needsZone = !(zone?.channels || []).some((item) => item.id === channel.id);
    const needsUnpaid = channel.orderSettings?.allowUnpaidOrders !== true;
    if (needsWarehouse || needsZone || needsUnpaid) {
      const updated = await gql(config, ctx, session, {
        query: Q.CHANNEL_UPDATE,
        variables: {
          id: channel.id,
          input: {
            ...(needsWarehouse ? { addWarehouses: [warehouseId] } : {}),
            ...(needsZone ? { addShippingZones: [shippingZoneId] } : {}),
            ...(needsUnpaid ? { orderSettings: { allowUnpaidOrders: true } } : {}),
          },
        },
        tags: tags('update'),
      });
      channel = mutationPayload(updated, 'channelUpdate').channel || channel;
    }
  }

  if (!channel.isActive) {
    const activated = await gql(config, ctx, session, {
      query: Q.CHANNEL_ACTIVATE,
      variables: { id: channel.id },
      tags: tags('activate'),
    });
    mutationPayload(activated, 'channelActivate');
    channel.isActive = true;
    log.info('channel activated', { id: channel.id });
  }

  // Re-read so callers get the full channel shape (tax configuration,
  // order/payment settings) rather than the narrow mutation payload.
  const fresh = await gql(config, ctx, session, {
    query: Q.SHOP,
    variables: { slug: config.channel },
    tags: tags('refresh'),
  });
  return fresh.channel || channel;
}

async function ensureTaxClasses(config, ctx, session, log, channel) {
  const tags = (operation, step) => tagRequest(ctx, { family: 'setup', operation, route: 'graphql:taxes', step });
  const data = await gql(config, ctx, session, {
    query: Q.TAX_CLASSES,
    variables: { first: 50 },
    tags: tags('seed.taxClasses', 'lookup'),
  });
  const existing = data.taxClasses.edges.map((edge) => edge.node);
  const specs = [
    { name: 'Bench Standard', rate: 0 },
    { name: 'Bench Reduced', rate: 10 },
  ];
  const classes = {};
  for (const spec of specs) {
    let found = existing.find((item) => item.name === spec.name);
    if (!found) {
      const created = await gql(config, ctx, session, {
        query: Q.TAX_CLASS_CREATE,
        variables: {
          input: {
            name: spec.name,
            createCountryRates: [{ countryCode: config.country, rate: spec.rate }],
          },
        },
        tags: tags('seed.taxClasses', 'create'),
      });
      found = mutationPayload(created, 'taxClassCreate').taxClass;
      log.info('tax class created', { id: found.id, name: spec.name });
    }
    classes[spec.name] = found;
  }

  const taxConfigId = channel?.taxConfiguration?.id;
  if (taxConfigId) {
    const updated = await gql(config, ctx, session, {
      query: Q.TAX_CONFIG_UPDATE,
      variables: {
        id: taxConfigId,
        input: {
          chargeTaxes: true,
          taxCalculationStrategy: 'FLAT_RATES',
          displayGrossPrices: true,
          pricesEnteredWithTax: true,
        },
      },
      tags: tags('seed.taxConfiguration', 'update'),
    });
    mutationPayload(updated, 'taxConfigurationUpdate');
    const rates = await gql(config, ctx, session, {
      query: Q.TAX_COUNTRY_UPDATE,
      variables: {
        countryCode: config.country,
        rates: [
          { taxClassId: classes['Bench Standard'].id, rate: 0 },
          { taxClassId: classes['Bench Reduced'].id, rate: 10 },
        ],
      },
      tags: tags('seed.taxConfiguration', 'countryRates'),
    });
    mutationPayload(rates, 'taxCountryConfigurationUpdate');
  }
  return classes;
}

async function ensureShippingMethods(config, ctx, session, log, { shippingZoneId, channelId, taxClassId }) {
  const tags = (operation, step) =>
    tagRequest(ctx, { family: 'setup', operation, route: 'graphql:shippingPrice', step });
  const zoneData = await gql(config, ctx, session, {
    query: Q.SHIPPING_ZONES,
    variables: { first: 50 },
    tags: tags('seed.shippingMethods', 'lookup'),
  });
  const zone = zoneData.shippingZones.edges
    .map((edge) => edge.node)
    .find((item) => item.id === shippingZoneId);
  const existing = new Map((zone?.shippingMethods || []).map((method) => [method.name, method]));

  const specs = [
    { name: 'Bench Standard', price: '49.00' },
    { name: 'Bench Express', price: '149.00' },
    { name: 'Bench Economy', price: '29.00' },
  ];
  const methods = [];
  for (const spec of specs) {
    let method = existing.get(spec.name);
    if (!method) {
      const created = await gql(config, ctx, session, {
        query: Q.SHIPPING_PRICE_CREATE,
        variables: {
          input: {
            shippingZone: shippingZoneId,
            name: spec.name,
            type: 'PRICE',
            taxClass: taxClassId,
          },
        },
        tags: tags('seed.shippingMethods', 'create'),
      });
      method = mutationPayload(created, 'shippingPriceCreate').shippingMethod;
      log.info('shipping method created', { id: method.id, name: spec.name });
    }
    const listing = await gql(config, ctx, session, {
      query: Q.SHIPPING_CHANNEL_LISTING,
      variables: {
        id: method.id,
        input: { addChannels: [{ channelId, price: spec.price }] },
      },
      tags: tags('seed.shippingMethods', 'channelListing'),
    });
    mutationPayload(listing, 'shippingMethodChannelListingUpdate');
    methods.push({ id: method.id, name: spec.name, price: spec.price });
  }
  return methods;
}

async function ensureAttributes(config, ctx, session, log, dataset) {
  const tags = (step) => tagRequest(ctx, { family: 'setup', operation: 'seed.attributes', route: 'graphql:attributes', step });
  const sizeNames = variantSizeNames(dataset.variantsPerProduct);
  const read = async () => {
    const data = await gql(config, ctx, session, {
      query: Q.ATTRIBUTES,
      variables: { first: 100 },
      tags: tags('lookup'),
    });
    return data.attributes.edges.map((edge) => edge.node);
  };
  let attributes = await read();
  const specs = [
    { name: 'Size', slug: 'size', values: [...new Set(sizeNames)] },
    { name: 'Color', slug: 'color', values: ['Black', 'White'] },
  ];
  for (const spec of specs) {
    if (attributes.some((item) => item.slug === spec.slug)) continue;
    const created = await gql(config, ctx, session, {
      query: Q.ATTRIBUTE_CREATE,
      variables: {
        input: {
          name: spec.name,
          slug: spec.slug,
          type: 'PRODUCT_TYPE',
          inputType: 'DROPDOWN',
          values: spec.values.map((name) => ({ name })),
        },
      },
      tags: tags('create'),
    });
    mutationPayload(created, 'attributeCreate');
    log.info('attribute created', { slug: spec.slug });
  }
  attributes = await read();
  const result = {};
  for (const spec of specs) {
    const attribute = attributes.find((item) => item.slug === spec.slug);
    if (!attribute) throw new PlatformError('ATTRIBUTE_MISSING', `attribute ${spec.slug} not found after create`);
    const choices = attribute.choices.edges.map((edge) => edge.node);
    const available = new Set(choices.map((choice) => choice.name));
    const missing = spec.values.filter((name) => !available.has(name));
    if (missing.length) {
      throw new ConfigurationError(
        `attribute ${spec.slug} is missing choices ${missing.join(', ')} required by variantsPerProduct=${dataset.variantsPerProduct}; rebuild the dataset snapshot (BENCH_FORCE_SEED=1)`,
      );
    }
    result[spec.slug] = {
      id: attribute.id,
      choices: Object.fromEntries(choices.map((choice) => [choice.name, choice.id])),
    };
  }
  return result;
}

async function ensureProductType(config, ctx, session, log, { attributes, taxClassId }) {
  const tags = (step) => tagRequest(ctx, { family: 'setup', operation: 'seed.productType', route: 'graphql:productTypes', step });
  const data = await gql(config, ctx, session, {
    query: Q.PRODUCT_TYPES,
    variables: { first: 50 },
    tags: tags('lookup'),
  });
  const found = data.productTypes.edges.map((edge) => edge.node).find((item) => item.slug === 'bench-product');
  if (found) return found;
  const created = await gql(config, ctx, session, {
    query: Q.PRODUCT_TYPE_CREATE,
    variables: {
      input: {
        name: 'Bench Product',
        slug: 'bench-product',
        kind: 'NORMAL',
        variantAttributes: [attributes.size.id, attributes.color.id],
        isShippingRequired: true,
        taxClass: taxClassId,
      },
    },
    tags: tags('create'),
  });
  const productType = mutationPayload(created, 'productTypeCreate').productType;
  log.info('product type created', { id: productType.id });
  return productType;
}

async function ensureCategories(config, ctx, session, log, dataset) {
  const tags = (step) => tagRequest(ctx, { family: 'setup', operation: 'seed.categories', route: 'graphql:categories', step });
  const data = await gql(config, ctx, session, {
    query: Q.CATEGORIES,
    variables: { first: 100 },
    tags: tags('lookup'),
  });
  const bySlug = new Map(data.categories.edges.map((edge) => [edge.node.slug, edge.node]));
  const categories = [];
  for (let index = 0; index < dataset.categories; index += 1) {
    const slug = `bench-category-${pad(index + 1, 2)}`;
    let category = bySlug.get(slug);
    if (!category) {
      const parentIndex = index === 0 ? null : index <= 3 ? 0 : 1 + ((index - 4) % 3);
      const parentId = parentIndex === null ? null : categories[parentIndex]?.id;
      const created = await gql(config, ctx, session, {
        query: Q.CATEGORY_CREATE,
        variables: {
          input: { name: `Bench Category ${pad(index + 1, 2)}`, slug },
          parent: parentId,
        },
        tags: tags('create'),
      });
      category = mutationPayload(created, 'categoryCreate').category;
      log.info('category created', { id: category.id, slug });
    }
    categories[index] = category;
  }
  return categories;
}

async function ensureProducts(config, ctx, session, log, dataset, refs) {
  const tags = (operation, step) =>
    tagRequest(ctx, { family: 'setup', operation, route: 'graphql:products', step });
  const products = new Array(dataset.products);
  const toCreate = [];

  for (const batch of chunk([...Array(dataset.products).keys()], 100)) {
    const slugs = batch.map(productSlug);
    const data = await gql(config, ctx, session, {
      query: Q.PRODUCTS,
      variables: { first: 100, after: null, channel: config.channel, search: null, slugs },
      tags: tags('seed.products', 'lookup'),
    });
    const existing = new Map(data.products.edges.map((edge) => [edge.node.slug, edge.node]));
    for (const index of batch) {
      const found = existing.get(productSlug(index));
      if (found) {
        products[index] = {
          id: found.id,
          slug: found.slug,
          name: found.name,
          variants: found.variants,
          hasMedia: (found.media || []).length > 0,
          mediaUrl: (found.media || [])[0]?.url || null,
        };
      } else {
        toCreate.push(index);
      }
    }
  }

  const sizeNames = variantSizeNames(dataset.variantsPerProduct);
  let createdCount = 0;
  for (const group of chunk(toCreate, config.productBatchSize)) {
    const inputs = group.map((index) => {
      const hot = index < dataset.hotProducts;
      const stock = hot ? dataset.hotStock : dataset.coldStock;
      const variants = sizeNames.map((sizeName, variantIndex) => {
        const price = formatPrice(productPriceCents(index, variantIndex));
        return {
          sku: `bench-product-${pad(index + 1)}-${variantSlot(variantIndex)}`,
          name: sizeName,
          attributes: [
            { id: refs.attributes.size.id, dropdown: { id: refs.attributes.size.choices[sizeName] } },
            { id: refs.attributes.color.id, dropdown: { id: refs.attributes.color.choices[variantIndex % 2 === 0 ? 'Black' : 'White'] } },
          ],
          channelListings: [{ channelId: refs.channel.id, price }],
          stocks: [{ warehouse: refs.warehouse.id, quantity: stock }],
        };
      });
      return {
        name: productName(index),
        slug: productSlug(index),
        productType: refs.productType.id,
        category: refs.categories[index % refs.categories.length].id,
        channelListings: [
          {
            channelId: refs.channel.id,
            isPublished: true,
            visibleInListings: true,
            publishedAt: '2024-01-01T00:00:00.000Z',
            // A published listing is not purchasable until it has an
            // availability date; without it Product.isAvailable is false and
            // every cart/checkout line add is rejected as unavailable.
            availableForPurchaseAt: '2024-01-01T00:00:00.000Z',
          },
        ],
        variants,
      };
    });

    const data = await gql(config, ctx, session, {
      query: Q.PRODUCT_BULK_CREATE,
      variables: { products: inputs },
      tags: tags('seed.products', 'create'),
    });
    const payload = mutationPayload(data, 'productBulkCreate');
    (payload.results || []).forEach((result, offset) => {
      const index = group[offset];
      if (result.errors && result.errors.length) {
        throw new ExpectedNegativeError(result.errors[0].code || 'PRODUCT_CREATE_FAILED', result.errors[0].message);
      }
      products[index] = {
        id: result.product.id,
        slug: result.product.slug,
        name: result.product.name,
        variants: result.product.variants,
        hasMedia: false,
        mediaUrl: null,
      };
    });
    createdCount += group.length;
    if (createdCount % 500 === 0 || createdCount === toCreate.length) {
      log.info('products seeded', { created: createdCount, total: dataset.products });
    }
  }

  const missing = products.filter((item) => !item);
  if (missing.length) throw new PlatformError('PRODUCT_SEED_INCOMPLETE', `${missing.length} products were not seeded`);
  return products;
}

/**
 * Idempotent repair for listings created before availableForPurchaseAt was
 * set: Product.isAvailable is false without it, which makes every cart and
 * checkout line add fail as unavailable. New products get the date at create
 * time; this only touches existing rows that are missing it.
 */
async function ensureProductAvailability(config, ctx, session, log, refs) {
  const tags = (operation, step) =>
    tagRequest(ctx, { family: 'setup', operation, route: 'graphql:productChannelListing', step });
  const missing = [];
  let after = null;
  let scanned = 0;
  do {
    const data = await gql(config, ctx, session, {
      query: Q.PRODUCT_AVAILABILITY,
      variables: { first: 100, after, channel: config.channel },
      tags: tags('seed.availability', 'lookup'),
    });
    for (const edge of data.products.edges) {
      const listing = (edge.node.channelListings || []).find((item) => item.channel.id === refs.channel.id);
      if (!listing || !listing.availableForPurchaseAt) missing.push(edge.node.id);
    }
    scanned += data.products.edges.length;
    after = data.products.pageInfo.hasNextPage ? data.products.pageInfo.endCursor : null;
  } while (after);

  if (!missing.length) {
    log.info('product availability already set', { scanned });
    return { scanned, updated: 0 };
  }

  let updated = 0;
  await pool(missing, config.seedConcurrency, async (id) => {
    const data = await gql(config, ctx, session, {
      query: Q.PRODUCT_CHANNEL_LISTING_UPDATE,
      variables: {
        id,
        input: {
          updateChannels: [
            {
              channelId: refs.channel.id,
              isAvailableForPurchase: true,
              availableForPurchaseAt: '2024-01-01T00:00:00.000Z',
            },
          ],
        },
      },
      tags: tags('seed.availability', 'update'),
    });
    mutationPayload(data, 'productChannelListingUpdate');
    updated += 1;
    if (updated % 500 === 0) log.info('product availability updated', { updated, total: missing.length });
  });
  log.info('product availability repaired', { scanned, updated });
  return { scanned, updated };
}

async function ensureMedia(config, ctx, session, log, products) {
  if (!config.seedImages) return { uploaded: 0, reused: 0, skipped: products.length };
  const pending = products.filter((product) => !product.hasMedia);
  if (!pending.length) return { uploaded: 0, reused: 0, skipped: products.length };
  const pendingCount = pending.length;

  // One physical file for the whole catalogue, like the peers (Bagisto and
  // Medusa upload/reference the canonical media/bench-product.png once and
  // reuse its URL for every product). Upload it once, then attach that URL to
  // the remaining products with productMediaCreate(mediaUrl: ...), so the
  // catalogue has N logical media rows over one stored image, not one file per product.
  let sharedUrl = products.find((product) => product.mediaUrl)?.mediaUrl || null;
  let uploaded = 0;
  let reused = 0;
  const image = benchImagePng();
  if (!sharedUrl) {
    const first = pending.shift();
    const tags = tagRequest(ctx, { family: 'setup', operation: 'seed.media', route: 'graphql:productMediaCreate', step: 'upload' });
    const data = await gqlMultipart(config, ctx, session, {
      query: Q.PRODUCT_MEDIA_CREATE,
      variables: { productId: first.id, alt: 'Bench product image' },
      file: { field: 'file', filename: 'bench-product.png', contentType: 'image/png', buffer: image },
      tags,
    });
    const payload = mutationPayload(data, 'productMediaCreate');
    sharedUrl = payload.media?.url || null;
    if (!sharedUrl) {
      throw new PlatformError('MEDIA_URL_MISSING', `productMediaCreate returned no media url for product ${first.id}`);
    }
    first.hasMedia = true;
    first.mediaUrl = sharedUrl;
    uploaded += 1;
    log.info('canonical product media uploaded once', { productId: first.id, url: sharedUrl });
  }

  let done = 0;
  await pool(pending, config.seedConcurrency, async (product) => {
    const data = await gql(config, ctx, session, {
      query: Q.PRODUCT_MEDIA_CREATE_URL,
      variables: { productId: product.id, mediaUrl: sharedUrl, alt: 'Bench product image' },
      tags: tagRequest(ctx, { family: 'setup', operation: 'seed.media', route: 'graphql:productMediaCreate.mediaUrl', step: 'attach' }),
    });
    mutationPayload(data, 'productMediaCreate');
    done += 1;
    if (done % 1000 === 0) log.info('product media attached to shared url', { done, total: pending.length });
  });
  reused = pending.length;
  return { uploaded, reused, skipped: products.length - pendingCount, sharedUrl };
}

async function ensureCustomers(config, ctx, session, log, dataset) {
  const tags = (operation, step) =>
    tagRequest(ctx, { family: 'setup', operation, route: 'graphql:customers', step });
  const customers = new Array(dataset.customers);
  let done = 0;
  await pool([...Array(dataset.customers).keys()], config.seedConcurrency, async (index) => {
    const email = customerEmail(index);
    const lookup = await gql(config, ctx, session, {
      query: Q.CUSTOMERS,
      variables: { first: 1, after: null, search: email },
      tags: tags('seed.customers', 'lookup'),
    });
    let customer = lookup.customers.edges.map((edge) => edge.node).find((node) => node.email === email);
    if (!customer) {
      const created = await gql(config, ctx, session, {
        query: Q.CUSTOMER_CREATE,
        variables: {
          input: {
            email,
            firstName: 'Bench',
            lastName: `Customer ${pad(index + 1)}`,
            isActive: true,
            note: 'commerce-bench synthetic customer',
          },
        },
        tags: tags('seed.customers', 'create'),
      });
      const payload = mutationPayload(created, 'customerCreate');
      customer = payload.user;
      if (!customer) throw new PlatformError('CUSTOMER_NOT_CREATED', `customer ${email} was not created`);
    }

    const addressesData = await gql(config, ctx, session, {
      query: Q.CUSTOMER_ADDRESSES,
      variables: { id: customer.id },
      tags: tags('seed.customers', 'addresses'),
    });
    // The query selects `user(id:)`, so read the same field name. Reading
    // `customer` here always yielded [], which re-created (and re-linked) two
    // addresses per customer on every seed run.
    const addresses = [...((addressesData.user && addressesData.user.addresses) || [])];
    for (let slot = addresses.length; slot < dataset.addressesPerCustomer; slot += 1) {
      const addressCreated = await gql(config, ctx, session, {
        query: Q.ADDRESS_CREATE,
        variables: { userId: customer.id, address: seedAddress(index, slot) },
        tags: tags('seed.customers', 'addressCreate'),
      });
      const payload = mutationPayload(addressCreated, 'addressCreate');
      addresses.push(payload.address);
    }
    customers[index] = { id: customer.id, email, addresses };
    done += 1;
    if (done % 500 === 0) log.info('customers seeded', { done, total: dataset.customers });
  });
  return customers;
}

const COUPON_GROUPS = Object.freeze([
  // dataset.yaml v2 coupon_rule: role/type/value are canonical; the platform
  // code is a handle. Canonical counts are 10 / 80 / 10 of 100 active coupons.
  { alias: 'BENCH-ONCE', prefix: 'BENCH-ONCE', discountValueType: 'PERCENTAGE', value: '10', singleUse: true, usageLimit: 1 },
  { alias: 'BENCH-PCT10', prefix: 'BENCH-PCT10', discountValueType: 'PERCENTAGE', value: '10', singleUse: false, usageLimit: null },
  { alias: 'BENCH-FIXED100', prefix: 'BENCH-FIXED100', discountValueType: 'FIXED', value: '100.00', singleUse: false, usageLimit: null },
]);

// Legacy dataset.yaml handles map to the first coupon of their group. They are
// aliases, not extra vouchers: no duplicate discount rows are seeded.
const COUPON_ALIASES = Object.freeze(Object.fromEntries(
  COUPON_GROUPS.map((group) => [group.alias, `${group.prefix}-01`]),
));

const EXPIRED_VOUCHER_SPECS = Object.freeze([
  { code: 'BENCH-EXPIRED-1', discountValueType: 'PERCENTAGE', value: '10', singleUse: false, usageLimit: null, expired: true },
  { code: 'BENCH-EXPIRED-2', discountValueType: 'FIXED', value: '50.00', singleUse: false, usageLimit: null, expired: true },
]);

function resolveCouponAlias(code) {
  return COUPON_ALIASES[String(code || '')] || String(code || '');
}

/** Deterministic active-coupon split of the total: 10% single-use, 80%
 * percentage, 10% fixed after reserving the 2 expired codes. */
function couponGroupCounts(activeCount = CANONICAL_DATASET.coupons - EXPIRED_VOUCHER_SPECS.length) {
  const total = Math.max(0, Math.trunc(Number(activeCount) || 0));
  if (total === 0) return [0, 0, 0];
  const once = Math.min(total, Math.max(1, Math.round(total * 0.1)));
  const fixed = total >= 3 ? Math.min(total - once, Math.max(1, Math.round(total * 0.1))) : 0;
  return [once, Math.max(0, total - once - fixed), fixed];
}

function voucherSpecs(couponTotal = CANONICAL_DATASET.coupons) {
  const total = Math.max(0, Math.trunc(Number(couponTotal) || 0));
  const expired = Math.min(EXPIRED_VOUCHER_SPECS.length, total);
  const counts = couponGroupCounts(total - expired);
  const specs = [];
  counts.forEach((count, groupIndex) => {
    const group = COUPON_GROUPS[groupIndex];
    for (let index = 0; index < count; index += 1) {
      specs.push({
        code: `${group.prefix}-${String(index + 1).padStart(2, '0')}`,
        group: group.alias,
        discountValueType: group.discountValueType,
        value: group.value,
        singleUse: group.singleUse,
        usageLimit: group.usageLimit,
      });
    }
  });
  specs.push(...EXPIRED_VOUCHER_SPECS.slice(0, expired));
  return specs;
}

async function ensureVouchers(config, ctx, session, log, channelId, dataset = CANONICAL_DATASET) {
  const tags = (operation, step) =>
    tagRequest(ctx, { family: 'setup', operation, route: 'graphql:vouchers', step });
  // Canonical is 102 vouchers (100 active + 2 expired); page past the old
  // first:100 window so every code is found on a re-seed.
  const existingNodes = [];
  let after = null;
  for (;;) {
    const data = await gql(config, ctx, session, {
      query: Q.VOUCHERS,
      variables: { first: 100, after },
      tags: tags('seed.vouchers', 'lookup'),
    });
    existingNodes.push(...data.vouchers.edges.map((edge) => edge.node));
    if (!data.vouchers.pageInfo?.hasNextPage) break;
    after = data.vouchers.pageInfo.endCursor;
  }
  const existing = new Map(existingNodes.map((node) => [node.code, node]));
  const specs = voucherSpecs(dataset.coupons);
  const vouchers = [];
  for (const spec of specs) {
    let voucher = existing.get(spec.code);
    if (!voucher) {
      const created = await gql(config, ctx, session, {
        query: Q.VOUCHER_CREATE,
        variables: {
          input: {
            type: 'ENTIRE_ORDER',
            addCodes: [spec.code],
            startDate: '2024-01-01T00:00:00.000Z',
            ...(spec.expired ? { endDate: '2024-06-01T00:00:00.000Z' } : {}),
            discountValueType: spec.discountValueType,
            singleUse: spec.singleUse,
            ...(spec.usageLimit ? { usageLimit: spec.usageLimit } : {}),
          },
        },
        tags: tags('seed.vouchers', 'create'),
      });
      voucher = mutationPayload(created, 'voucherCreate').voucher;
      log.info('voucher created', { code: spec.code });
    }
    const listing = await gql(config, ctx, session, {
      query: Q.VOUCHER_CHANNEL_LISTING,
      variables: {
        id: voucher.id,
        input: { addChannels: [{ channelId, discountValue: spec.value }] },
      },
      tags: tags('seed.vouchers', 'channelListing'),
    });
    mutationPayload(listing, 'voucherChannelListingUpdate');
    vouchers.push({ id: voucher.id, code: spec.code, ...spec });
  }
  return vouchers;
}

/**
 * Saleor validates OrderBulkCreateInput.status against the fulfillment lines
 * carried by the same input (order_bulk_create.py validate_order_status):
 * FULFILLED or PARTIALLY_FULFILLED with no fulfillment lines is rejected with
 * "Invalid order status." Historical orders are seeded without fulfillment
 * objects, so they must stay UNFULFILLED even though the canonical fixture is
 * delivered.
 */
function bulkOrderStatus({ orderQuantity = 1, fulfillmentQuantity = 0 } = {}) {
  if (fulfillmentQuantity <= 0) return 'UNFULFILLED';
  if (fulfillmentQuantity < orderQuantity) return 'PARTIALLY_FULFILLED';
  return 'FULFILLED';
}

async function ensureHistoricalOrders(config, ctx, session, log, dataset, refs) {
  const tags = (step) => tagRequest(ctx, { family: 'setup', operation: 'seed.orders', route: 'graphql:orderBulkCreate', step });
  // dataset.yaml historical_order_rule: product index = ((order-1) mod products)+1,
  // first variant (slot 1). Products are ordered by their 1-based seed index.
  const firstVariantIds = refs.products.map((product) => product.variants?.[0]?.id);
  if (!firstVariantIds.length || firstVariantIds.some((id) => !id)) {
    throw new PlatformError('NO_VARIANTS', 'cannot seed orders without a first variant on every product');
  }

  // Coarse idempotency probe: if the first historical order exists, assume the
  // batch was seeded. A failed partial batch is recovered from the snapshot.
  const existing = await gql(config, ctx, session, {
    query: Q.ORDER_BY_EXTERNAL_REFERENCE,
    variables: { externalReference: 'ORD-2024-00000001' },
    tags: tagRequest(ctx, { family: 'setup', operation: 'seed.orders', route: 'graphql:order', step: 'lookup' }),
  });
  if (existing.order) {
    log.info('historical orders already seeded; skipping', { existing: existing.order.number });
    return { created: 0, skipped: true, firstOrder: existing.order };
  }

  const indices = [...Array(dataset.historicalOrders).keys()];
  let created = 0;
  let firstOrder = null;
  for (const batch of chunk(indices, config.orderBatchSize)) {
    const orders = batch.map((index) => {
      const customer = refs.customers[index % refs.customers.length];
      // Spread 50k historical orders across 2024 (10-minute steps) instead of
      // letting the index run past the order-number year.
      const createdAt = new Date(Date.UTC(2024, 0, 1) + index * 10 * 60 * 1000).toISOString();
      const amount = formatPrice(historicalAmountCents(index));
      return {
        externalReference: `ORD-2024-${(index + 1).toString(16).padStart(8, '0').toUpperCase()}`,
        channel: config.channel,
        createdAt,
        // Canonical historical order fixture (dataset.yaml v2): one line item
        // quantity 1, total 68.99 (19.99 base + 49.00 standard shipping).
        // No fulfillment objects are seeded, so the status must not claim a
        // fulfillment Saleor cannot see; historical payment evidence remains
        // a declared normalisation gap in PARITY.md.
        status: bulkOrderStatus({ orderQuantity: 1, fulfillmentQuantity: 0 }),
        user: { email: customer.email },
        billingAddress: seedAddress(index, 0),
        shippingAddress: seedAddress(index, 1),
        currency: config.currency,
        languageCode: 'EN',
        lines: [
          {
            variantId: firstVariantIds[index % firstVariantIds.length],
            quantity: 1,
            isShippingRequired: true,
            isGiftCard: false,
            createdAt,
            taxClassId: refs.taxClasses['Bench Standard'].id,
            totalPrice: { gross: amount, net: amount },
            undiscountedTotalPrice: { gross: amount, net: amount },
            warehouse: refs.warehouse.id,
            taxRate: '0',
          },
        ],
        deliveryMethod: {
          warehouseId: refs.warehouse.id,
        },
      };
    });

    const data = await gql(config, ctx, session, {
      query: Q.ORDER_BULK_CREATE,
      variables: { orders, stockUpdatePolicy: 'SKIP' },
      tags: tags('create'),
    });
    const payload = mutationPayload(data, 'orderBulkCreate');
    const failed = (payload.results || []).find((result) => result.errors && result.errors.length);
    if (failed) {
      throw new ExpectedNegativeError(failed.errors[0].code || 'ORDER_CREATE_FAILED', failed.errors[0].message);
    }
    if (!firstOrder) firstOrder = (payload.results || []).find((result) => result.order)?.order || null;
    created += batch.length;
    if (created % 500 === 0 || created === dataset.historicalOrders) {
      log.info('historical orders seeded', { created, total: dataset.historicalOrders });
    }
  }
  return { created, skipped: false, firstOrder };
}

function handleEntry(value, extra = {}) {
  if (value === undefined || value === null || value === '') return null;
  return { handle: String(value), ...extra };
}

/**
 * customerPool size: 512 by default, overridable through
 * SALEOR_CUSTOMER_POOL_SIZE (or the harness-style BENCH_CUSTOMER_POOL_SIZE).
 * It is bounded by the seeded customers available to buildHandleManifest.
 */
function customerPoolSize(env = process.env) {
  const raw = env.SALEOR_CUSTOMER_POOL_SIZE ?? env.BENCH_CUSTOMER_POOL_SIZE;
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : DEFAULT_CUSTOMER_POOL_SIZE;
}

/**
 * productPool size: 1000 by default, overridable through
 * BENCH_PRODUCT_POOL_SIZE (the harness knob). Bounded by the seeded catalogue
 * in buildHandleManifest; the harness itself caps a manifest pool at 10000.
 */
function productPoolSize(env = process.env) {
  const raw = env.BENCH_PRODUCT_POOL_SIZE;
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : DEFAULT_PRODUCT_POOL_SIZE;
}

function buildHandleManifest(refs, orders) {
  const product = refs.products?.[0];
  const address = refs.customers?.[0]?.addresses?.[0];
  const shipping = refs.shippingMethods?.[0];
  const single = (refs.vouchers || []).find((voucher) => voucher.singleUse) || (refs.vouchers || [])[0];
  const percent = (refs.vouchers || []).find((voucher) =>
    voucher.group === 'BENCH-PCT10'
    || String(voucher.code || '').startsWith('BENCH-PCT10-')
    || voucher.code === 'BENCH-PCT10'
    || voucher.code === 'BENCH-PERCENT-10');
  const order = orders?.firstOrder;
  const dataset = refs.dataset || {};
  // One customer per VU. The list comes from the seeded customers (looked up
  // by email, only created when missing), so on a restored snapshot it is
  // derived from the existing users rather than creating new ones. The
  // password is the shared fixture secret assigned by fixtures/seed.sh, so
  // only the identity (email/id) travels in the manifest.
  const customerPool = (refs.customers || [])
    .slice(0, customerPoolSize())
    .map((customer) => ({ email: customer.email, id: customer.id }));

  // productPool drives per-session Zipf product selection in the harness.
  // Compact {id, slug} entries: handleOf() resolves them to id, which is what
  // every Saleor product operation accepts. Dedupe by id so a manifest can
  // never weight one SKU twice.
  const productSeen = new Set();
  const productPool = [];
  for (const item of refs.products || []) {
    const id = item?.id;
    if (!id || productSeen.has(id)) continue;
    productSeen.add(id);
    productPool.push({ id, slug: item.slug });
    if (productPool.length >= productPoolSize()) break;
  }

  // The seeded staff identity pool (64 canonical). Saleor 3.23 has no TOTP;
  // the generic harness validator requires a non-empty totpSecret on every
  // staffPool entry, so the identities are published as evidence under
  // staffIdentities and the admin-auth/pool limitation is declared in
  // capabilities.json. No TOTP secret is fabricated.
  const staffCount = Number.isInteger(dataset.staffIdentities) ? dataset.staffIdentities : CANONICAL_DATASET.staffIdentities;
  const staffIdentities = Array.from({ length: Math.max(0, staffCount) }, (_, index) => {
    const email = staffIdentityEmail(index);
    return { username: email, email };
  });

  return {
    version: 1,
    platform: PLATFORM,
    customerPool,
    productPool,
    staffPool: undefined,
    staffIdentities,
    handles: {
      // Canonical bench-product-00001 is the first logical product (1-based).
      product: handleEntry(product?.id, { id: product?.id, slug: product?.slug }),
      hotProduct: handleEntry(product?.id, { id: product?.id, slug: product?.slug }),
      order: handleEntry(order?.id, { id: order?.id, number: order?.number }),
      // The address handle also carries the full AddressInput, so guest
      // checkout (which has no me.addresses) can resolve the manifest address
      // without inventing fields.
      address: handleEntry(address?.id, { id: address?.id, address: addressInputFor(address) }),
      // Checkout exposes ShippingMethod:<pk> ids, while the zone lookup used
      // to build this manifest returns ShippingMethodType:<pk>. The name is
      // the stable selector both paths accept (pickShippingMethod matches it),
      // so it is the handle; the zone id stays as descriptive metadata.
      shippingMethod: handleEntry(shipping?.name, { id: shipping?.id, name: shipping?.name }),
      coupon: handleEntry(single?.code),
      couponPercent: handleEntry(percent?.code),
    },
  };
}

function addressInputFor(address) {
  if (address && (address.firstName || address.streetAddress1)) {
    return {
      ...(address.firstName ? { firstName: address.firstName } : {}),
      ...(address.lastName ? { lastName: address.lastName } : {}),
      ...(address.companyName ? { companyName: address.companyName } : {}),
      streetAddress1: address.streetAddress1 || '',
      ...(address.streetAddress2 ? { streetAddress2: address.streetAddress2 } : {}),
      city: address.city || '',
      ...(address.cityArea ? { cityArea: address.cityArea } : {}),
      postalCode: address.postalCode || '',
      ...(address.countryArea ? { countryArea: address.countryArea } : {}),
      country: address.country?.code || address.country || 'US',
      ...(address.phone ? { phone: address.phone } : {}),
    };
  }
  // Fresh seeds that created a synthetic address return only its id from the
  // mutation; the canonical synthetic address for customer 0 / slot 0 is the
  // same deterministic value the seeder wrote.
  return seedAddressInput(0, 0);
}

/**
 * Gather the handle-manifest inputs from an already-seeded database with
 * read-only GraphQL lookups. A snapshot restores rows only; ids, identity pools
 * and coupon codes are derived values, so they must be rebuilt after every
 * restore instead of trusted from a stale fixtures/handles.json (handles.sh).
 *
 * Nothing here creates or updates data: products/customers/vouchers/shipping
 * methods/orders are looked up by their natural keys and skipped when absent,
 * so a caller can assert the canonical entries exist before writing.
 */
async function collectHandleRefs(config, ctx, session, log, dataset = CANONICAL_DATASET) {
  const env = ctx.env || process.env;
  const tags = (operation, step) =>
    tagRequest(ctx, { family: 'setup', operation, route: 'graphql:handles', step });

  // Products in canonical 1-based seed order. Each batch is looked up by slug,
  // exactly like the seed, so the pool is the snapshot's catalogue order.
  const products = [];
  const productWanted = Math.min(productPoolSize(env), Math.max(0, Number(dataset.products) || 0));
  for (const batch of chunk([...Array(productWanted).keys()], 100)) {
    const slugs = batch.map(productSlug);
    const data = await gql(config, ctx, session, {
      query: Q.PRODUCTS,
      variables: { first: batch.length, after: null, channel: config.channel, search: null, slugs },
      tags: tags('handles.products', 'lookup'),
    });
    const existing = new Map(data.products.edges.map((edge) => [edge.node.slug, edge.node]));
    for (const index of batch) {
      const found = existing.get(productSlug(index));
      if (found) products.push({ id: found.id, slug: found.slug, variants: found.variants });
    }
  }
  log.info('handle products resolved', { found: products.length, wanted: productWanted });

  // Customers are one-per-VU identities; the first one also contributes the
  // shared guest-checkout address (with its full AddressInput).
  const customers = [];
  const customerWanted = Math.min(customerPoolSize(env), Math.max(0, Number(dataset.customers) || 0));
  await pool([...Array(customerWanted).keys()], config.seedConcurrency, async (index) => {
    const email = customerEmail(index);
    const lookup = await gql(config, ctx, session, {
      query: Q.CUSTOMERS,
      variables: { first: 1, after: null, search: email },
      tags: tags('handles.customers', 'lookup'),
    });
    const customer = lookup.customers.edges.map((edge) => edge.node).find((node) => node.email === email);
    if (!customer) return;
    let addresses = [];
    if (index === 0) {
      const data = await gql(config, ctx, session, {
        query: Q.CUSTOMER_ADDRESSES,
        variables: { id: customer.id },
        tags: tags('handles.address', 'lookup'),
      });
      addresses = [...((data.user && data.user.addresses) || [])];
    }
    customers[index] = { id: customer.id, email, addresses };
  });
  const customerPool = customers.filter(Boolean);
  log.info('handle customers resolved', { found: customerPool.length, wanted: customerWanted });

  // Every voucher page: the canonical single-use and percentage coupons can be
  // anywhere in the 102-row list, so a first:100 window is not enough.
  const vouchers = [];
  let after = null;
  for (;;) {
    const data = await gql(config, ctx, session, {
      query: Q.VOUCHERS,
      variables: { first: 100, after },
      tags: tags('handles.vouchers', 'lookup'),
    });
    for (const edge of data.vouchers.edges) {
      const node = edge.node;
      vouchers.push({ id: node.id, code: node.code, singleUse: node.singleUse, usageLimit: node.usageLimit, endDate: node.endDate });
    }
    if (!data.vouchers.pageInfo?.hasNextPage) break;
    after = data.vouchers.pageInfo.endCursor;
  }
  log.info('handle vouchers resolved', { found: vouchers.length });

  // Shipping methods live on the zone; keep the canonical Standard first so it
  // is the manifest's shippingMethod handle.
  const zoneData = await gql(config, ctx, session, {
    query: Q.SHIPPING_ZONES,
    variables: { first: 50 },
    tags: tags('handles.shippingMethods', 'lookup'),
  });
  const zoneMethods = zoneData.shippingZones.edges
    .flatMap((edge) => edge.node.shippingMethods || []);
  const uniqueMethods = [...new Map(zoneMethods.map((method) => [method.id, method])).values()];
  const shippingMethods = [
    ...uniqueMethods.filter((method) => method.name === 'Bench Standard'),
    ...uniqueMethods.filter((method) => method.name !== 'Bench Standard'),
  ];
  log.info('handle shipping methods resolved', { found: shippingMethods.length });

  // The first historical order is the canonical order handle.
  const orderData = await gql(config, ctx, session, {
    query: Q.ORDER_BY_EXTERNAL_REFERENCE,
    variables: { externalReference: 'ORD-2024-00000001' },
    tags: tags('handles.order', 'lookup'),
  });

  return {
    dataset,
    products,
    customers: customerPool,
    shippingMethods,
    vouchers,
    orders: { firstOrder: orderData.order || null },
  };
}

/**
 * Rebuild fixtures/handles.json from the current database (handles.sh calls
 * this after a snapshot restore). Fails loudly instead of writing a manifest
 * the harness would reject: every required canonical handle must resolve.
 */
async function handles(ctx) {
  const config = resolveConfig(ctx);
  const { dataset, datasetHash: hash, source: datasetSource } = resolveDataset(ctx);
  const log = makeLogger(ctx);
  requireConfig(config, ['adminEmail', 'adminPassword'], 'handle regeneration (SALEOR_ADMIN_EMAIL/SALEOR_ADMIN_PASSWORD)');
  const session = await login({ ...ctx, family: 'setup' }, { user: { admin: true } });
  const refs = await collectHandleRefs(config, ctx, session, log, dataset);

  const missing = [];
  if (!refs.products.length) missing.push('product');
  if (!refs.customers.length) missing.push('customer');
  if (!refs.customers[0]?.addresses?.length) missing.push('address');
  if (!refs.shippingMethods.length) missing.push('shippingMethod');
  if (!refs.vouchers.length) missing.push('coupon');
  if (!refs.orders.firstOrder) missing.push('order');
  if (missing.length) {
    throw new PlatformError(
      'HANDLES_INCOMPLETE',
      `restored dataset is missing canonical handles: ${missing.join(', ')}; run the dataset seed or rebuild the snapshot`,
    );
  }

  const manifest = buildHandleManifest(refs, refs.orders);
  const out = writeHandleManifest(
    manifest,
    process.env.BENCH_HANDLES_OUT || path.join(__dirname, 'fixtures', 'handles.json'),
  );
  log.info('handle manifest regenerated', {
    out,
    products: refs.products.length,
    customers: refs.customers.length,
    vouchers: refs.vouchers.length,
  });
  return {
    platform: PLATFORM,
    datasetHash: hash,
    datasetSource,
    out,
    handles: manifest.handles,
    productPool: manifest.productPool.length,
    customerPool: manifest.customerPool.length,
    staffIdentities: manifest.staffIdentities.length,
  };
}

function writeHandleManifest(manifest, destination = process.env.BENCH_HANDLES_OUT) {
  const out = destination;
  if (!out) return null;
  // Compact JSON: the manifest crosses an exec/env boundary with a 128 KiB
  // limit, and indentation only inflates it. Fail loudly instead of writing a
  // manifest the runner cannot pass.
  const text = `${JSON.stringify(manifest)}\n`;
  const bytes = Buffer.byteLength(text, 'utf8');
  if (bytes > MAX_HANDLES_BYTES) {
    throw new PlatformError(
      'HANDLES_TOO_LARGE',
      `handle manifest is ${bytes} bytes, over the ${MAX_HANDLES_BYTES}-byte exec limit; lower SALEOR_CUSTOMER_POOL_SIZE`,
    );
  }
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, text, { mode: 0o600 });
  fs.chmodSync(out, 0o600);
  return out;
}

async function seed(ctx) {
  const config = resolveConfig(ctx);
  const { dataset, datasetHash: hash, source: datasetSource } = resolveDataset(ctx);
  const log = makeLogger(ctx);
  const providedSession = ctx.session && ctx.session.accessToken ? ctx.session : null;
  if (!providedSession) {
    requireConfig(config, ['adminEmail', 'adminPassword'], 'seeding (SALEOR_ADMIN_EMAIL/SALEOR_ADMIN_PASSWORD)');
  }

  const session = providedSession || (await login({ ...ctx, family: 'setup' }, { user: { admin: true } }));
  const refs = { dataset };
  refs.warehouse = await ensureWarehouse(config, ctx, session, log);
  refs.shippingZone = await ensureShippingZone(config, ctx, session, log);
  refs.channel = await ensureChannel(config, ctx, session, log, {
    warehouseId: refs.warehouse.id,
    shippingZoneId: refs.shippingZone.id,
  });
  refs.shippingZone = await ensureShippingZoneWarehouse(config, ctx, session, log, {
    shippingZoneId: refs.shippingZone.id,
    warehouseId: refs.warehouse.id,
  });
  refs.taxClasses = await ensureTaxClasses(config, ctx, session, log, refs.channel);
  refs.shippingMethods = await ensureShippingMethods(config, ctx, session, log, {
    shippingZoneId: refs.shippingZone.id,
    channelId: refs.channel.id,
    taxClassId: refs.taxClasses['Bench Standard'].id,
  });
  refs.attributes = await ensureAttributes(config, ctx, session, log, dataset);
  refs.productType = await ensureProductType(config, ctx, session, log, {
    attributes: refs.attributes,
    taxClassId: refs.taxClasses['Bench Standard'].id,
  });
  refs.categories = await ensureCategories(config, ctx, session, log, dataset);
  refs.products = await ensureProducts(config, ctx, session, log, dataset, refs);
  const availability = await ensureProductAvailability(config, ctx, session, log, refs);
  const media = await ensureMedia(config, ctx, session, log, refs.products);
  refs.customers = await ensureCustomers(config, ctx, session, log, dataset);
  refs.vouchers = await ensureVouchers(config, ctx, session, log, refs.channel.id, dataset);
  let orders = { created: 0, skipped: true };
  if (config.seedOrders) {
    orders = await ensureHistoricalOrders(config, ctx, session, log, dataset, refs);
  }
  const marker = await gql(config, ctx, session, {
    query: Q.UPDATE_METADATA,
    variables: {
      id: refs.channel.id,
      input: [
        { key: 'bench.seed.hash', value: hash },
        { key: 'bench.seed.version', value: config.saleorVersion },
        { key: 'bench.seed.seed', value: String(dataset.seed) },
        { key: 'bench.seed.dataset', value: JSON.stringify(dataset) },
        { key: 'bench.seed.at', value: new Date().toISOString() },
      ],
    },
    tags: tagRequest(ctx, { family: 'setup', operation: 'seed.marker', route: 'graphql:updateMetadata', step: 'write' }),
  });
  mutationPayload(marker, 'updateMetadata');

  log.info('seed complete', { datasetHash: hash, products: dataset.products, customers: dataset.customers });
  const handleManifest = buildHandleManifest(refs, orders);
  writeHandleManifest(handleManifest);
  return {
    platform: PLATFORM,
    dataset,
    datasetHash: hash,
    datasetSource,
    seed: dataset.seed,
    channel: refs.channel.slug,
    warehouse: refs.warehouse.slug,
    shippingMethods: refs.shippingMethods.length,
    products: refs.products.length,
    customers: refs.customers.length,
    staffIdentities: dataset.staffIdentities,
    staffIdentitiesCreatedBy: 'fixtures/seed.sh (Django shell: Admin API has no password field)',
    vouchers: refs.vouchers.length,
    couponAliases: COUPON_ALIASES,
    orders: orders.created,
    ordersSkipped: orders.skipped,
    media,
    availability,
    handles: handleManifest.handles,
    // Passwords for seeded customers/staff are set by fixtures/seed.sh through
    // the Django shell: the Admin GraphQL API has no password field.
    customerPasswordAssignment: 'fixtures/seed.sh',
  };
}

/* ------------------------------------------------------------------------- */
/* Lifecycle                                                                 */
/* ------------------------------------------------------------------------- */

async function runFixtureScript(ctx, script) {
  const name = script.replace(/\.sh$/, '');
  const scriptPath = path.join(__dirname, 'fixtures', script);
  if (!fs.existsSync(scriptPath)) throw new CapabilityGapError(script, 'fixture script is missing');
  if (typeof ctx.runFixture === 'function') {
    return ctx.runFixture(name, { env: { ...(ctx.fixtureEnv || {}), ...(ctx.env || {}) } });
  }
  if (typeof ctx.execFile === 'function') {
    const env = { ...process.env, ...(ctx.env || {}) };
    return ctx.execFile('bash', [scriptPath], { env, timeout: 3600000 });
  }
  const env = { ...process.env, ...(ctx.env || {}) };
  const { stdout, stderr } = await execFileAsync('bash', [scriptPath], { env, timeout: 3600000 });
  return { script, stdout: stdout.trim(), stderr: stderr.trim() };
}

async function reset(ctx) {
  return runFixtureScript(ctx, 'reset.sh');
}

async function snapshot(ctx) {
  return runFixtureScript(ctx, 'snapshot.sh');
}

function loadCapabilities() {
  return JSON.parse(fs.readFileSync(CAPABILITIES_PATH, 'utf8'));
}

async function init(ctx) {
  const config = resolveConfig(ctx);
  // Query.channel is staff/app-only in Saleor 3.23. The harness init probe has
  // no session, so use an admin session when credentials are available; the
  // shop query still works anonymously if they are not.
  let session = ctx.session || null;
  if (!session && config.adminEmail && config.adminPassword) {
    try {
      session = await login(ctx, { user: { admin: true } });
    } catch {
      session = null;
    }
  }
  const data = await gql(config, ctx, session, {
    query: Q.SHOP,
    variables: { slug: config.channel },
    tags: tagRequest(ctx, { family: 'setup', operation: 'init', route: 'graphql:shop', step: 'probe' }),
  });
  const channel = data.channel;
  if (!channel) {
    throw new CapabilityGapError(
      'init',
      `channel "${config.channel}" does not exist; run fixtures/seed.sh first`,
      { channel: config.channel },
    );
  }
  if (!channel.isActive) {
    throw new ExpectedNegativeError('CHANNEL_INACTIVE', `channel "${config.channel}" is inactive`);
  }

  const capabilities = loadCapabilities();
  const required = ctx.requiredOperations || [];
  for (const operation of required) {
    const entry = capabilities.operations[operation];
    if (!entry || entry.status === 'na') {
      throw new CapabilityGapError(
        operation,
        entry?.reason || 'operation is not declared in capabilities.json',
      );
    }
  }

  return {
    platform: PLATFORM,
    adapterVersion: ADAPTER_VERSION,
    saleorVersion: config.saleorVersion,
    apiUrl: config.apiUrl,
    channel: {
      id: channel.id,
      slug: channel.slug,
      currency: channel.currencyCode,
      country: channel.defaultCountry?.code,
    },
    capabilities: Object.fromEntries(
      Object.entries(capabilities.operations).map(([key, value]) => [key, value.status]),
    ),
  };
}

function sleepMs(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function login(ctx, { user } = {}) {
  const config = resolveConfig(ctx);
  const admin = Boolean(user && (user.admin === true || user.role === 'admin' || user.kind === 'admin' || user.role === 'staff' || user.staff === true));
  const email = admin ? (user?.email || user?.username || config.adminEmail) : user?.email;
  const password = admin
    ? (user?.password || (user?.email || user?.username ? (config.staffPassword || config.adminPassword) : config.adminPassword))
    : user?.password ?? config.customerPassword;
  if (!email || !password) {
    throw new ConfigurationError(
      admin
        ? 'Admin login requires SALEOR_ADMIN_EMAIL and SALEOR_ADMIN_PASSWORD (or SALEOR_STAFF_PASSWORD)'
        : 'Customer login requires user.email and a password (user.password or SALEOR_CUSTOMER_PASSWORD)',
    );
  }

  // Measured login is a single attempt (no retry/backoff inside the auth
  // family). Setup traffic keeps the setup-only retry in gql().
  const data = await gql(config, ctx, null, {
    query: Q.TOKEN_CREATE,
    variables: { email, password },
    tags: tagRequest(ctx, { family: 'auth', operation: 'login', route: 'graphql:tokenCreate', step: 'request' }),
  });
  const payload = data.tokenCreate;
  if (!payload || !payload.token || (payload.errors && payload.errors.length)) {
    const first = payload?.errors?.[0];
    throw new AuthError(first?.code || 'INVALID_CREDENTIALS', first?.message || 'Saleor rejected the credentials');
  }
  return newSession({
    kind: admin ? 'admin' : 'customer',
    email,
    userId: payload.user?.id,
    accessToken: payload.token,
    refreshToken: payload.refreshToken,
  });
}

async function logout(ctx, session) {
  // Saleor 3.23 has no per-session JWT revocation. the all-token deactivation mutation revokes
  // every token of the user — all VUs sharing an admin identity would lose
  // their sessions — so logout never calls it. It discards the caller's
  // local tokens and reports `revoked:false` honestly.
  const discarded = Boolean(session && (session.accessToken || session.refreshToken));
  if (session) {
    session.accessToken = null;
    session.refreshToken = null;
    session.accessTokenExpiresAt = null;
  }
  return {
    ok: true,
    revoked: false,
    discarded,
    reason: 'Saleor 3.23 has no per-session JWT revocation; tokens are stateless until expiry. The all-token deactivation mutation is not called because it revokes every session of the user (all VUs).',
  };
}

async function refresh(ctx, session) {
  const config = resolveConfig(ctx);
  if (!session?.refreshToken) throw new AuthError('NO_REFRESH_TOKEN', 'Session has no refresh token');
  const token = await refreshSession(config, ctx, session);
  return { refreshed: true, expiresAt: decodeJwtExpiry(token), mode: 'token_rotation' };
}

async function register(ctx, { email, password, redirectUrl } = {}) {
  const config = resolveConfig(ctx);
  const secret = password || config.customerPassword;
  if (!email || !secret) throw new ConfigurationError('register requires email and password');
  const data = await gql(config, ctx, null, {
    query: Q.ACCOUNT_REGISTER,
    variables: {
      input: {
        email,
        password: secret,
        channel: config.channel,
        redirectUrl: redirectUrl || 'http://localhost:8000/account-confirm',
      },
    },
    tags: tagRequest(ctx, { family: 'auth', operation: 'register', route: 'graphql:accountRegister', step: 'request' }),
  });
  const payload = mutationPayload(data, 'accountRegister');
  return { registered: true, userId: payload.user?.id, email: payload.user?.email };
}

async function forgotPassword(ctx, { email, redirectUrl } = {}) {
  const config = resolveConfig(ctx);
  if (!email) throw new ConfigurationError('forgotPassword requires email');
  const data = await gql(config, ctx, null, {
    query: Q.REQUEST_PASSWORD_RESET,
    variables: {
      email,
      redirectUrl: redirectUrl || 'http://localhost:8000/reset-password',
      channel: config.channel,
    },
    tags: tagRequest(ctx, { family: 'auth', operation: 'forgotPassword', route: 'graphql:requestPasswordReset', step: 'request' }),
  });
  mutationPayload(data, 'requestPasswordReset');
  // Saleor sends the email asynchronously through Celery. EMAIL_URL=console://
  // keeps it out of the real world; the token is not returned in-band.
  return { accepted: true, delivered: false };
}

async function catalogList(ctx, session, { cursor, first = 24 } = {}) {
  const config = resolveConfig(ctx);
  const data = await gql(config, ctx, session, {
    query: Q.PRODUCTS,
    variables: { first, after: cursor || null, channel: config.channel, search: null, slugs: null },
    tags: tagRequest(ctx, { family: 'catalog_reads', operation: 'catalogList', route: 'graphql:products', step: cursor ? 'page' : 'first' }),
  });
  const connection = data.products;
  return {
    items: connection.edges.map((edge) => edge.node),
    totalCount: connection.totalCount,
    nextCursor: connection.pageInfo.endCursor,
    hasNextPage: connection.pageInfo.hasNextPage,
  };
}

async function productDetail(ctx, session, { productId } = {}) {
  const config = resolveConfig(ctx);
  if (!productId) throw new ExpectedNegativeError('PRODUCT_ID_REQUIRED', 'productDetail requires productId');
  const data = await gql(config, ctx, session, {
    query: Q.PRODUCT,
    variables: { id: productId, channel: config.channel },
    tags: tagRequest(ctx, { family: 'catalog_reads', operation: 'productDetail', route: 'graphql:product', step: 'request' }),
  });
  if (!data.product) throw new ExpectedNegativeError('PRODUCT_NOT_FOUND', `product ${productId} not found`);
  return data.product;
}

async function search(ctx, session, { query } = {}) {
  const config = resolveConfig(ctx);
  const term = String(query || '').trim();
  const data = await gql(config, ctx, session, {
    query: Q.PRODUCTS,
    variables: { first: 24, after: null, channel: config.channel, search: term, slugs: null },
    tags: tagRequest(ctx, { family: 'catalog_reads', operation: 'search', route: 'graphql:products.search', step: 'request' }),
  });
  const connection = data.products;
  return {
    query: term,
    items: connection.edges.map((edge) => edge.node),
    totalCount: connection.totalCount,
    nextCursor: connection.pageInfo.endCursor,
  };
}

/* ------------------------------------------------------------------------- */
/* Cart and checkout                                                         */
/* ------------------------------------------------------------------------- */

async function ensureCheckout(ctx, session, config) {
  if (!session) throw new AuthError('SESSION_REQUIRED', 'Cart operations require a session');
  if (session.checkoutId) return session.checkoutId;

  const data = await gql(config, ctx, session, {
    query: Q.CHECKOUT_CREATE,
    variables: {
      input: {
        channel: config.channel,
        email: session.email,
        lines: [],
      },
    },
    tags: tagRequest(ctx, { family: 'cart', operation: 'cartAdd', route: 'graphql:checkoutCreate', step: 'create' }),
  });
  const payload = mutationPayload(data, 'checkoutCreate');
  const checkout = payload.checkout;
  if (!checkout) throw new PlatformError('CHECKOUT_NOT_CREATED', 'Saleor returned no checkout');
  session.checkoutId = checkout.id;
  session.checkoutToken = checkout.token;

  if (session.userId && !checkout.user) {
    const attach = await gql(config, ctx, session, {
      query: Q.CHECKOUT_CUSTOMER_ATTACH,
      variables: { id: checkout.id, customerId: session.userId },
      tags: tagRequest(ctx, { family: 'cart', operation: 'cartAdd', route: 'graphql:checkoutCustomerAttach', step: 'attach' }),
    });
    mutationPayload(attach, 'checkoutCustomerAttach');
  }
  return checkout.id;
}

async function resolveVariant(ctx, session, config, productId, variantIndex) {
  const data = await gql(config, ctx, session, {
    query: Q.PRODUCT,
    variables: { id: productId, channel: config.channel },
    tags: tagRequest(ctx, { family: 'cart', operation: 'cartAdd', route: 'graphql:product.variants', step: 'resolve' }),
  });
  const product = data.product;
  if (!product) throw new ExpectedNegativeError('PRODUCT_NOT_FOUND', `product ${productId} not found`);
  if (!product.variants || product.variants.length === 0) {
    throw new ExpectedNegativeError('NO_VARIANTS', `product ${productId} has no purchasable variants`);
  }
  // Canonical variant rule shared with Medusa: first variant by default, or
  // the explicit index. No per-session round-robin (which would spread hot-SKU
  // contention only on Saleor).
  const index = variantIndex === undefined || variantIndex === null ? 0 : Number(variantIndex);
  if (!Number.isInteger(index) || index < 0 || index >= product.variants.length) {
    throw new ExpectedNegativeError(
      'VARIANT_NOT_FOUND',
      `product ${productId} has no variant at index ${variantIndex} (available: 0..${product.variants.length - 1})`,
    );
  }
  const variant = product.variants[index];
  return { variantId: variant.id, sku: variant.sku, productName: product.name };
}

function checkoutLine(checkout, variantId) {
  return (checkout?.lines || []).find((line) => line.variant?.id === variantId) || null;
}

async function cartAdd(ctx, session, { productId, qty = 1, variantIndex } = {}) {
  const config = resolveConfig(ctx);
  session = sessionFor(ctx, session);
  if (!productId) throw new ExpectedNegativeError('PRODUCT_ID_REQUIRED', 'cartAdd requires productId');
  const quantity = qty === undefined || qty === null ? 1 : Number(qty);
  if (!Number.isInteger(quantity) || quantity < 1) {
    throw new ExpectedNegativeError('QUANTITY_INVALID', `cartAdd requires a positive integer qty, got ${JSON.stringify(qty)}`);
  }
  const checkoutId = await ensureCheckout(ctx, session, config);
  const variant = await resolveVariant(ctx, session, config, productId, variantIndex);

  const data = await gql(config, ctx, session, {
    query: Q.CHECKOUT_LINES_ADD,
    variables: { id: checkoutId, lines: [{ variantId: variant.variantId, quantity }] },
    tags: tagRequest(ctx, { family: 'cart', operation: 'cartAdd', route: 'graphql:checkoutLinesAdd', step: 'request' }),
  });
  const payload = mutationPayload(data, 'checkoutLinesAdd');
  const line = checkoutLine(payload.checkout, variant.variantId);
  if (!line) {
    throw new ExpectedNegativeError(
      'LINE_NOT_ADDED',
      `variant ${variant.variantId} (product ${productId}) was not present in checkout ${checkoutId} after checkoutLinesAdd`,
    );
  }
  return {
    checkoutId,
    lineId: line.id,
    variantId: variant.variantId,
    sku: variant.sku,
    quantity: line.quantity ?? quantity,
    total: payload.checkout?.totalPrice?.gross?.amount,
    currency: payload.checkout?.totalPrice?.gross?.currency,
  };
}

async function cartUpdate(ctx, session, { lineId, qty, quantity: quantityAlias } = {}) {
  const config = resolveConfig(ctx);
  session = sessionFor(ctx, session);
  if (!session?.checkoutId) throw new ExpectedNegativeError('EMPTY_CART', 'cartUpdate requires an active checkout');
  if (!lineId) throw new ExpectedNegativeError('LINE_ID_REQUIRED', 'cartUpdate requires lineId');
  const rawQuantity = qty !== undefined ? qty : quantityAlias;
  const quantity = Number(rawQuantity);
  if (rawQuantity === undefined || rawQuantity === null || !Number.isFinite(quantity)) {
    throw new ExpectedNegativeError('QUANTITY_INVALID', 'cartUpdate requires a numeric qty');
  }

  if (quantity <= 0) {
    const removed = await gql(config, ctx, session, {
      query: Q.CHECKOUT_LINES_DELETE,
      variables: { id: session.checkoutId, linesIds: [lineId] },
      tags: tagRequest(ctx, { family: 'cart', operation: 'cartUpdate', route: 'graphql:checkoutLinesDelete', step: 'remove' }),
    });
    const payload = mutationPayload(removed, 'checkoutLinesDelete');
    if ((payload.checkout?.lines || []).some((line) => line.id === lineId)) {
      throw new ExpectedNegativeError('LINE_NOT_FOUND', `line ${lineId} was not removed from checkout ${session.checkoutId}`);
    }
    return { checkoutId: session.checkoutId, lineId, removed: true };
  }

  const data = await gql(config, ctx, session, {
    query: Q.CHECKOUT_LINES_UPDATE,
    variables: { id: session.checkoutId, lines: [{ lineId, quantity }] },
    tags: tagRequest(ctx, { family: 'cart', operation: 'cartUpdate', route: 'graphql:checkoutLinesUpdate', step: 'request' }),
  });
  const payload = mutationPayload(data, 'checkoutLinesUpdate');
  const line = (payload.checkout?.lines || []).find((item) => item.id === lineId);
  if (!line) {
    throw new ExpectedNegativeError('LINE_NOT_FOUND', `line ${lineId} is not in checkout ${session.checkoutId}`);
  }
  return {
    checkoutId: session.checkoutId,
    lineId,
    quantity: line.quantity ?? quantity,
    total: payload.checkout?.totalPrice?.gross?.amount,
  };
}

async function cartRemove(ctx, session, { lineId } = {}) {
  const config = resolveConfig(ctx);
  session = sessionFor(ctx, session);
  if (!session?.checkoutId) throw new ExpectedNegativeError('EMPTY_CART', 'cartRemove requires an active checkout');
  if (!lineId) throw new ExpectedNegativeError('LINE_ID_REQUIRED', 'cartRemove requires lineId');
  const data = await gql(config, ctx, session, {
    query: Q.CHECKOUT_LINES_DELETE,
    variables: { id: session.checkoutId, linesIds: [lineId] },
    tags: tagRequest(ctx, { family: 'cart', operation: 'cartRemove', route: 'graphql:checkoutLinesDelete', step: 'request' }),
  });
  const payload = mutationPayload(data, 'checkoutLinesDelete');
  if ((payload.checkout?.lines || []).some((line) => line.id === lineId)) {
    throw new ExpectedNegativeError('LINE_NOT_FOUND', `line ${lineId} was not removed from checkout ${session.checkoutId}`);
  }
  return { checkoutId: session.checkoutId, lineId, removed: true };
}

async function couponApply(ctx, session, { code } = {}) {
  const config = resolveConfig(ctx);
  session = sessionFor(ctx, session);
  if (!session?.checkoutId) throw new ExpectedNegativeError('EMPTY_CART', 'couponApply requires an active checkout');
  if (!code) throw new ExpectedNegativeError('COUPON_CODE_REQUIRED', 'couponApply requires code');
  // Legacy handles BENCH-ONCE/BENCH-PCT10/BENCH-FIXED100 are aliases for the
  // first coupon of their group; no duplicate voucher rows exist.
  const promoCode = resolveCouponAlias(code);
  const data = await gql(config, ctx, session, {
    query: Q.CHECKOUT_ADD_PROMO,
    variables: { id: session.checkoutId, promoCode },
    tags: tagRequest(ctx, { family: 'cart', operation: 'couponApply', route: 'graphql:checkoutAddPromoCode', step: 'request' }),
  });
  const payload = mutationPayload(data, 'checkoutAddPromoCode');
  return {
    checkoutId: session.checkoutId,
    voucherCode: payload.checkout?.voucherCode || null,
    discountName: payload.checkout?.discountName || null,
    discountAmount: payload.checkout?.discount?.amount ?? 0,
    total: payload.checkout?.totalPrice?.gross?.amount,
  };
}

function toAddressInput(address) {
  if (!address || typeof address !== 'object') return null;
  const fields = {
    firstName: address.firstName ?? address.first_name,
    lastName: address.lastName ?? address.last_name,
    companyName: address.companyName ?? address.company_name,
    streetAddress1: address.streetAddress1 ?? address.address_1,
    streetAddress2: address.streetAddress2 ?? address.address_2,
    city: address.city,
    cityArea: address.cityArea ?? address.city_area,
    postalCode: address.postalCode ?? address.postal_code,
    countryArea: address.countryArea ?? address.province ?? address.state,
    country: address.country?.code || address.country || address.country_code,
    phone: address.phone,
  };
  return pruneUndefined(fields);
}

/**
 * Address candidates for a checkout, in preference order.
 *
 * The handle manifest is shared across VUs and an address belongs to one
 * customer, so a customer VU never uses the manifest's concrete address book
 * row: it cycles through its own addresses. An explicit addressId that is not
 * one of the session's own addresses is accepted only when it is the
 * canonical manifest address handle (the shared logical address documented in
 * capabilities.json). Any other unknown addressId is a typed expected
 * negative, never a silent substitution.
 *
 * A guest has no address book (`me` requires authentication). It uses the
 * manifest AddressInput when the addressId is the known manifest handle and
 * otherwise the documented synthetic guest AddressInput (or a typed
 * ADDRESS_NOT_FOUND for an unknown addressId).
 */
async function resolveAddressCandidates(ctx, session, config, addressId) {
  if (session.kind === 'guest') {
    if (addressId) {
      const entry = ctx.addresses && typeof ctx.addresses === 'object' ? ctx.addresses[addressId] : undefined;
      const candidate = toAddressInput(entry);
      if (!candidate) {
        throw new ExpectedNegativeError(
          'ADDRESS_NOT_FOUND',
          `guest checkout addressId "${addressId}" is not a known handle-manifest address (rebuild fixtures/handles.json if it is stale)`,
        );
      }
      return [candidate];
    }
    /* A guest has no address book. Inventing a synthetic address would be a
       false success and would differ from every other adapter's unknown-id
       behaviour, so the manifest handle is required. */
    throw new ExpectedNegativeError(
      'ADDRESS_NOT_FOUND',
      'guest checkout requires an explicit addressId from the handle manifest; there is no guest address book and no synthetic address',
      { addressId: null },
    );
  }
  const query = session.kind === 'admin' ? Q.CUSTOMER_ADDRESSES : Q.ME_ADDRESSES;
  const variables = session.kind === 'admin' ? { id: ctx.addressOwnerId } : {};
  if (session.kind === 'admin' && !ctx.addressOwnerId) {
    throw new CapabilityGapError(
      'checkout',
      'admin sessions need ctx.addressOwnerId to resolve an addressId; customer sessions use me.addresses',
    );
  }
  const data = await gql(config, ctx, session, {
    query,
    variables,
    tags: tagRequest(ctx, { family: 'checkout', operation: 'checkout', route: 'graphql:addresses', step: 'resolve' }),
  });
  const addresses = (session.kind === 'admin' ? data.user : data.me)?.addresses || [];
  if (!addresses.length) throw new ExpectedNegativeError('NO_ADDRESS', 'customer has no address; seed addresses first');
  if (addressId) {
    const match = addresses.find((address) => address.id === addressId);
    if (match) return [toAddressInput(match)];
    const manifestKeys = ctx.addresses && typeof ctx.addresses === 'object' ? Object.keys(ctx.addresses) : [];
    if (!manifestKeys.includes(addressId)) {
      throw new ExpectedNegativeError(
        'ADDRESS_NOT_FOUND',
        `address ${addressId} does not belong to this customer and is not the manifest address handle`,
      );
    }
    // Shared manifest address handle: documented logical handle; use this
    // customer's own address book deterministically.
    const start = session.addressCursor++ % addresses.length;
    const ordered = [...addresses.slice(start), ...addresses.slice(0, start)];
    return ordered.map(toAddressInput);
  }
  const start = session.addressCursor++ % addresses.length;
  const ordered = [...addresses.slice(start), ...addresses.slice(0, start)];
  return ordered.map(toAddressInput);
}

function pickShippingMethod(methods, selector) {
  if (!methods || methods.length === 0) {
    throw new ExpectedNegativeError('NO_SHIPPING_METHOD', 'checkout has no shipping methods');
  }
  if (selector === undefined || selector === null || selector === '') {
    throw new ExpectedNegativeError(
      'SHIPPING_METHOD_REQUIRED',
      'checkout requires an explicit shipping method selector; refusing to substitute the first offered method',
    );
  }
  const byId = methods.find((method) => method.id === selector);
  if (byId) return byId;
  const text = String(selector);
  const byName = methods.find((method) => method.name.toLowerCase() === text.toLowerCase());
  if (byName) return byName;
  const index = Number(text);
  if (Number.isInteger(index) && methods[index]) return methods[index];
  throw new ExpectedNegativeError(
    'SHIPPING_METHOD_NOT_FOUND',
    `shipping method "${selector}" is not offered for this checkout (available: ${methods.map((method) => method.name || method.id).join(', ')})`,
  );
}

async function checkout(ctx, session, {
  addressId, shippingMethod, paymentMethod, payment_method: paymentMethodSnake,
} = {}) {
  const config = resolveConfig(ctx);
  session = sessionFor(ctx, session);
  if (!session?.checkoutId) throw new ExpectedNegativeError('EMPTY_CHECKOUT', 'checkout requires an active checkout (cart)');
  // Saleor creates an unpaid order here (the benchmark channel sets
  // orderSettings.allowUnpaidOrders=true). A COD order is exactly that order
  // with no capture step; both methods share the same path and only the two
  // documented values are accepted.
  const requestedMethod = String(paymentMethod ?? paymentMethodSnake ?? 'prepaid').toLowerCase();
  if (!['prepaid', 'cod'].includes(requestedMethod)) {
    throw new CapabilityGapError(
      'checkout',
      `payment method "${requestedMethod}" is not supported; Saleor here supports prepaid (payment pending, capture is a payment-app capability) and cod (order left unpaid, no charge)`,
      { paymentMethod: requestedMethod },
    );
  }
  const checkoutId = session.checkoutId;
  const candidates = await resolveAddressCandidates(ctx, session, config, addressId);

  if (session.email) {
    const emailUpdate = await gql(config, ctx, session, {
      query: Q.CHECKOUT_EMAIL_UPDATE,
      variables: { id: checkoutId, email: session.email },
      tags: tagRequest(ctx, { family: 'checkout', operation: 'checkout', route: 'graphql:checkoutEmailUpdate', step: 'email' }),
    });
    mutationPayload(emailUpdate, 'checkoutEmailUpdate');
  }

  let address = null;
  let addressError = null;
  for (const candidate of candidates.slice(0, 8)) {
    try {
      const shippingAddress = await gql(config, ctx, session, {
        query: Q.CHECKOUT_SHIPPING_ADDRESS,
        variables: { id: checkoutId, address: candidate },
        tags: tagRequest(ctx, { family: 'checkout', operation: 'checkout', route: 'graphql:checkoutShippingAddressUpdate', step: 'shippingAddress' }),
      });
      mutationPayload(shippingAddress, 'checkoutShippingAddressUpdate');
      address = candidate;
      break;
    } catch (error) {
      if (error.code !== 'ADDRESS_NOT_FOUND') throw error;
      addressError = error;
    }
  }
  if (!address) throw addressError || new ExpectedNegativeError('NO_ADDRESS', 'no usable customer address');

  const billingAddress = await gql(config, ctx, session, {
    query: Q.CHECKOUT_BILLING_ADDRESS,
    variables: { id: checkoutId, address },
    tags: tagRequest(ctx, { family: 'checkout', operation: 'checkout', route: 'graphql:checkoutBillingAddressUpdate', step: 'billingAddress' }),
  });
  mutationPayload(billingAddress, 'checkoutBillingAddressUpdate');

  const methodsData = await gql(config, ctx, session, {
    query: Q.CHECKOUT_SHIPPING_METHODS,
    variables: { id: checkoutId },
    tags: tagRequest(ctx, { family: 'checkout', operation: 'checkout', route: 'graphql:checkout.shippingMethods', step: 'shippingMethods' }),
  });
  const method = pickShippingMethod(methodsData.checkout?.shippingMethods, shippingMethod);

  const delivery = await gql(config, ctx, session, {
    query: Q.CHECKOUT_DELIVERY_UPDATE,
    variables: { id: checkoutId, deliveryMethodId: method.id },
    tags: tagRequest(ctx, { family: 'checkout', operation: 'checkout', route: 'graphql:checkoutDeliveryMethodUpdate', step: 'delivery' }),
  });
  mutationPayload(delivery, 'checkoutDeliveryMethodUpdate');

  const completed = await gql(config, ctx, session, {
    query: Q.CHECKOUT_COMPLETE,
    variables: { id: checkoutId },
    tags: tagRequest(ctx, { family: 'checkout', operation: 'checkout', route: 'graphql:checkoutComplete', step: 'complete' }),
  });
  const payload = mutationPayload(completed, 'checkoutComplete');
  if (!payload.order) {
    throw new ExpectedNegativeError('ORDER_NOT_CREATED', 'checkout completed without creating an order');
  }
  const paymentState = requestedMethod === 'cod' ? 'cash_on_delivery_pending' : 'awaiting_payment';
  const chargeStatus = payload.order.chargeStatus ?? 'none';
  session.checkoutId = null;
  session.checkoutToken = null;
  session.paymentMethod = requestedMethod;
  session.paymentState = paymentState;
  session.orderId = payload.order.id;
  session.orderNumber = payload.order.number ?? null;
  if (ctx.state) {
    ctx.state.paymentMethod = requestedMethod;
    ctx.state.paymentState = paymentState;
    ctx.state.orderId = payload.order.id;
  }
  return {
    checkoutId,
    orderId: payload.order.id,
    orderNumber: payload.order.number ?? null,
    orderStatus: payload.order.status ?? null,
    chargeStatus,
    paymentMethod: requestedMethod,
    paymentState,
    paymentCaptured: false,
    payment: {
      method: requestedMethod,
      captured: false,
      // COD is an offline pending payment; prepaid is awaiting the payment-app
      // capture step (which is a capability gap on the customer path).
      state: requestedMethod === 'cod' ? 'cash_on_delivery_pending' : 'awaiting_payment',
      chargeStatus,
      capturedAt: null,
    },
    total: payload.order.total?.gross?.amount,
    currency: payload.order.total?.gross?.currency,
    shippingMethod: method.name,
  };
}

const adminSessionCache = new WeakMap();

/**
 * Resolve an admin/staff session for one VU.
 *
 * When a per-VU staff identity is supplied (staff param or ctx.staffIdentity),
 * the session belongs to that seeded staff user. Otherwise the configured
 * single admin account is used; that shared-admin limitation is declared in
 * capabilities.json, and admin auth is excluded from comparative scoring.
 * Sessions are cached in ctx.state (per VU, across dispatches) and the login
 * itself is tagged as auth work. Admin capture is never used for customer
 * payments.
 */
async function adminSessionFor(ctx, staffIdentity = null) {
  if (ctx.adminSession?.accessToken) return ctx.adminSession;
  const identity = staffIdentity || ctx.staffIdentity || ctx.state?.staffIdentity || null;
  const staffEmail = identity?.email || identity?.username || null;
  const state = ctx.state || ctx;
  if (!state.__adminSessions || typeof state.__adminSessions !== 'object') state.__adminSessions = {};
  const key = staffEmail || '__shared_admin__';
  const cached = state.__adminSessions[key];
  if (cached?.accessToken) {
    const expiresAt = cached.accessTokenExpiresAt || decodeJwtExpiry(cached.accessToken);
    cached.accessTokenExpiresAt = expiresAt;
    if (!expiresAt || expiresAt - Date.now() > 30000) return cached;
  }
  const config = resolveConfig(ctx);
  const email = staffEmail || config.adminEmail;
  const password = staffEmail ? (config.staffPassword || config.adminPassword) : config.adminPassword;
  if (!email || !password) {
    throw new CapabilityGapError(
      'adminRead',
      'admin credentials are not configured (SALEOR_ADMIN_EMAIL/SALEOR_ADMIN_PASSWORD for shared admin, or SALEOR_STAFF_PASSWORD for the seeded per-VU staff pool)',
    );
  }
  const session = await login(ctx, {
    user: { admin: true, email, password, staff: Boolean(staffEmail) },
  });
  session.staff = Boolean(staffEmail);
  state.__adminSessions[key] = session;
  if (state !== ctx) adminSessionCache.set(ctx, state.__adminSessions);
  return session;
}

async function pay(ctx, session, { orderId, paymentMethod, payment_method: paymentMethodSnake } = {}) {
  const config = resolveConfig(ctx);
  if (!orderId) throw new ExpectedNegativeError('ORDER_ID_REQUIRED', 'pay requires orderId');
  session = sessionFor(ctx, session);
  const requested = String(
    paymentMethod ?? paymentMethodSnake ?? session?.paymentMethod ?? ctx?.state?.paymentMethod ?? 'prepaid',
  ).toLowerCase();
  if (!['prepaid', 'cod'].includes(requested)) {
    throw new CapabilityGapError(
      'pay',
      `unsupported payment method "${requested}"; Saleor supports cod (no charge) and prepaid (awaiting a payment-app capture, which is a capability gap on the customer path)`,
      { orderId, paymentMethod: requested },
    );
  }
  const paymentFaultInjection = requested === 'cod'
    ? {
        status: 'N/A',
        reason: 'offline cash on delivery: no charge, so no gateway fault can occur.',
      }
    : {
        status: 'supported',
        gateway: gatewayBaseUrl(config),
        faults: 'deterministic 3% over confirms (http_500, timeout_504, delayed_duplicate); a lost confirm is reconciled by intent read-back, never by retrying the confirm',
      };

  if (requested === 'cod') {
    // COD is an offline payment: no charge, no transaction row, ever.
    let verified = false;
    let order = null;
    if (session && session.kind !== 'guest') {
      const data = await gql(config, ctx, session, {
        query: Q.ORDER,
        variables: { id: orderId },
        tags: tagRequest(ctx, { family: 'checkout', operation: 'pay', route: 'graphql:order', step: 'verify_cod' }),
      });
      order = data.order;
      if (!order) throw new ExpectedNegativeError('ORDER_NOT_FOUND', `order ${orderId} not found`);
      verified = true;
    }
    const chargeStatus = order?.chargeStatus ?? (session?.paymentState === 'cash_on_delivery_pending' ? 'none' : null);
    return {
      orderId,
      orderNumber: order?.number ?? session?.orderNumber ?? null,
      paymentMethod: 'cod',
      intent: true,
      authorized: false,
      captureMode: 'none',
      captured: false,
      verified,
      read: verified,
      replayed: false,
      createdTransaction: false,
      paymentState: chargeStatus === 'none' ? 'cash_on_delivery_pending' : 'unknown',
      chargeStatus,
      naReason: 'offline_cash_on_delivery',
      'n/a': 'offline_cash_on_delivery',
      paymentFaultInjection,
    };
  }

  if (session?.kind === 'admin') {
    throw new CapabilityGapError(
      'pay',
      'pay is the customer/storefront payment path; an admin session is not a customer payment session',
      { orderId },
    );
  }

  // Prepaid: read the order to report an honest state (customer session when
  // present; a guest checkout has no order token, so the benchmark admin
  // session is used read-only), then run the mock-gateway capture.
  const reader = session && session.kind !== 'guest' ? session : await adminSessionFor(ctx);
  const orderData = await gql(config, ctx, reader, {
    query: Q.ORDER,
    variables: { id: orderId },
    tags: tagRequest(ctx, { family: 'checkout', operation: 'pay', route: 'graphql:order', step: 'read_state' }),
  });
  const order = orderData.order;
  if (!order) throw new ExpectedNegativeError('ORDER_NOT_FOUND', `order ${orderId} not found`);
  const chargeStatus = order.chargeStatus;
  // OrderChargeStatus is an uppercase GraphQL enum (FULL, OVERCHARGED, ...).
  const chargeStatusName = String(chargeStatus || '').toLowerCase();
  const totalCharged = Number(order.totalCharged?.amount || 0);
  const capturedByApp = ['full', 'overcharged'].includes(chargeStatusName) || totalCharged > 0;
  if (capturedByApp) {
    return {
      orderId,
      orderNumber: order.number ?? null,
      paymentMethod: requested,
      intent: true,
      authorized: false,
      captureMode: 'external_payment_app',
      captured: true,
      verified: true,
      alreadyCaptured: true,
      replayed: true,
      createdTransaction: false,
      chargeStatus,
      amount: totalCharged,
      currency: order.totalCharged?.currency || order.total?.gross?.currency,
      orderTotal: Number(order.total?.gross?.amount || 0),
      paymentFaultInjection,
    };
  }

  const capture = await gatewayCapture(config, ctx, order);
  if (!capture.captured) {
    return {
      orderId,
      orderNumber: order.number ?? null,
      paymentMethod: requested,
      intent: true,
      authorized: false,
      captureMode: 'mock_gateway',
      captured: false,
      verified: true,
      replayed: false,
      createdTransaction: false,
      chargeStatus,
      gatewayIntentId: capture.gatewayIntentId,
      gatewayFault: capture.gatewayFault,
      paymentState: capture.paymentState,
      orderTotal: Number(order.total?.gross?.amount || 0),
      paymentFaultInjection,
    };
  }
  return {
    orderId,
    orderNumber: order.number ?? null,
    paymentMethod: requested,
    intent: true,
    authorized: true,
    captureMode: 'mock_gateway',
    captured: true,
    verified: true,
    replayed: capture.replayed,
    createdTransaction: !capture.replayed,
    chargeStatus: capture.chargeStatus,
    amount: capture.amount,
    currency: capture.currency,
    gatewayIntentId: capture.gatewayIntentId,
    gatewayPaymentId: capture.gatewayPaymentId,
    transactionId: capture.transactionId,
    paymentState: capture.paymentState,
    orderTotal: Number(order.total?.gross?.amount || 0),
    paymentFaultInjection,
  };
}

async function orderRead(ctx, session, { orderId } = {}) {
  const config = resolveConfig(ctx);
  session = sessionFor(ctx, session);
  if (!orderId) throw new ExpectedNegativeError('ORDER_ID_REQUIRED', 'orderRead requires orderId');
  if (!session || session.kind === 'guest') {
    throw new CapabilityGapError(
      'orderRead',
      'Saleor order(id) requires an authenticated owner or staff; a guest session has no order token to read an order with',
    );
  }
  const data = await gql(config, ctx, session, {
    query: Q.ORDER,
    variables: { id: orderId },
    tags: tagRequest(ctx, { family: 'checkout', operation: 'orderRead', route: 'graphql:order', step: 'request' }),
  });
  if (!data.order) throw new ExpectedNegativeError('ORDER_NOT_FOUND', `order ${orderId} not found`);
  return data.order;
}

/* ------------------------------------------------------------------------- */
/* Admin operations                                                          */
/* ------------------------------------------------------------------------- */

async function fetchConnection(ctx, session, config, { query, key, variables, tags }) {
  const data = await gql(config, ctx, session, { query, variables, tags });
  const connection = data[key];
  if (!connection) throw new PlatformError('EMPTY_CONNECTION', `Saleor returned no ${key} connection`);
  return {
    items: connection.edges.map((edge) => edge.node),
    pageInfo: connection.pageInfo,
    totalCount: connection.totalCount,
  };
}

async function adminRead(ctx, session, { resource, cursor, first = 50, staff } = {}) {
  const config = resolveConfig(ctx);
  if (!resource) throw new ExpectedNegativeError('RESOURCE_REQUIRED', 'adminRead requires a resource');
  // Admin reads are staff-only; the harness session is a customer (or empty).
  // Use the per-VU staff identity when supplied; otherwise the shared admin
  // account (declared limitation).
  session = session?.kind === 'admin' && session.accessToken
    ? session
    : await adminSessionFor(ctx, staff || session?.staff || null);
  const tags = (route, step) =>
    tagRequest(ctx, { family: 'admin', operation: 'adminRead', route, step });
  const after = cursor || null;

  switch (resource) {
    case 'products': {
      const page = await fetchConnection(ctx, session, config, {
        query: Q.PRODUCTS,
        key: 'products',
        variables: { first, after, channel: config.channel, search: null, slugs: null },
        tags: tags('graphql:admin.products', after ? 'page' : 'first'),
      });
      return { resource, ...page, nextCursor: page.pageInfo.endCursor, hasNextPage: page.pageInfo.hasNextPage };
    }
    case 'orders': {
      const page = await fetchConnection(ctx, session, config, {
        query: Q.ORDER_LIST,
        key: 'orders',
        variables: { first, after },
        tags: tags('graphql:admin.orders', after ? 'page' : 'first'),
      });
      return { resource, ...page, nextCursor: page.pageInfo.endCursor, hasNextPage: page.pageInfo.hasNextPage };
    }
    case 'customers': {
      const page = await fetchConnection(ctx, session, config, {
        query: Q.CUSTOMERS,
        key: 'customers',
        variables: { first, after, search: null },
        tags: tags('graphql:admin.customers', after ? 'page' : 'first'),
      });
      return { resource, ...page, nextCursor: page.pageInfo.endCursor, hasNextPage: page.pageInfo.hasNextPage };
    }
    case 'vouchers': {
      const page = await fetchConnection(ctx, session, config, {
        query: Q.VOUCHERS,
        key: 'vouchers',
        variables: { first, after },
        tags: tags('graphql:admin.vouchers', after ? 'page' : 'first'),
      });
      return { resource, ...page, nextCursor: page.pageInfo.endCursor, hasNextPage: page.pageInfo.hasNextPage };
    }
    case 'checkouts': {
      const page = await fetchConnection(ctx, session, config, {
        query: Q.CHECKOUT_LIST,
        key: 'checkouts',
        variables: { first, after },
        tags: tags('graphql:admin.checkouts', after ? 'page' : 'first'),
      });
      return { resource, ...page, nextCursor: page.pageInfo.endCursor, hasNextPage: page.pageInfo.hasNextPage };
    }
    case 'channels': {
      const data = await gql(config, ctx, session, {
        query: Q.CHANNELS,
        tags: tags('graphql:admin.channels', 'request'),
      });
      return { resource, items: data.channels, hasNextPage: false };
    }
    case 'warehouses': {
      const page = await fetchConnection(ctx, session, config, {
        query: Q.WAREHOUSES,
        key: 'warehouses',
        variables: { first },
        tags: tags('graphql:admin.warehouses', 'request'),
      });
      return { resource, ...page, hasNextPage: false };
    }
    case 'shippingZones': {
      const page = await fetchConnection(ctx, session, config, {
        query: Q.SHIPPING_ZONES,
        key: 'shippingZones',
        variables: { first },
        tags: tags('graphql:admin.shippingZones', 'request'),
      });
      return { resource, ...page, hasNextPage: false };
    }
    case 'productTypes': {
      const page = await fetchConnection(ctx, session, config, {
        query: Q.PRODUCT_TYPES,
        key: 'productTypes',
        variables: { first },
        tags: tags('graphql:admin.productTypes', 'request'),
      });
      return { resource, ...page, hasNextPage: false };
    }
    case 'dashboard': {
      const data = await gql(config, ctx, session, {
        query: Q.DASHBOARD,
        variables: { channel: config.channel },
        tags: tags('graphql:admin.dashboard', 'request'),
      });
      return {
        resource,
        shop: data.shop,
        channel: data.channel,
        counts: {
          orders: data.orders?.totalCount ?? null,
          products: data.products?.totalCount ?? null,
          checkouts: data.checkouts?.totalCount ?? null,
        },
        hasNextPage: false,
      };
    }
    case 'auditLog': {
      // Saleor 3.23 has no security audit-log query. homepageEvents is the real
      // order-activity feed the dashboard shows; it is not a staff action log.
      const page = await fetchConnection(ctx, session, config, {
        query: Q.HOMEPAGE_EVENTS,
        key: 'homepageEvents',
        variables: { first, after },
        tags: tags('graphql:admin.homepageEvents', after ? 'page' : 'first'),
      });
      return { resource, ...page, nextCursor: page.pageInfo.endCursor, hasNextPage: page.pageInfo.hasNextPage };
    }
    default:
      throw new CapabilityGapError('adminRead', `unknown admin resource "${resource}"`, { resource });
  }
}

async function adminMutate(ctx, session, { action, targetId, input, staff } = {}) {
  const config = resolveConfig(ctx);
  if (!action) throw new ExpectedNegativeError('ACTION_REQUIRED', 'adminMutate requires an action');
  // Admin mutations are staff-only; the harness session is a customer (or empty).
  session = session?.kind === 'admin' && session.accessToken
    ? session
    : await adminSessionFor(ctx, staff || session?.staff || null);
  const tags = (route, step) =>
    tagRequest(ctx, { family: 'admin', operation: 'adminMutate', route, step });
  const stamp = crypto.randomBytes(4).toString('hex');

  switch (action) {
    case 'product.update': {
      if (!targetId) throw new ExpectedNegativeError('TARGET_REQUIRED', 'product.update requires targetId');
      const data = await gql(config, ctx, session, {
        query: Q.PRODUCT_UPDATE,
        variables: { id: targetId, input: input || { name: `Bench Product ${stamp}` } },
        tags: tags('graphql:productUpdate', 'mutate'),
      });
      const payload = mutationPayload(data, 'productUpdate');
      return { action, product: payload.product };
    }
    case 'product.delete': {
      if (!targetId) throw new ExpectedNegativeError('TARGET_REQUIRED', 'product.delete requires targetId');
      const data = await gql(config, ctx, session, {
        query: Q.PRODUCT_DELETE,
        variables: { id: targetId },
        tags: tags('graphql:productDelete', 'mutate'),
      });
      const payload = mutationPayload(data, 'productDelete');
      return { action, productId: payload.product?.id };
    }
    case 'variant.update': {
      if (!targetId) throw new ExpectedNegativeError('TARGET_REQUIRED', 'variant.update requires targetId');
      const data = await gql(config, ctx, session, {
        query: Q.VARIANT_UPDATE,
        variables: { id: targetId, input: input || { sku: `BENCH-MUT-${stamp}` } },
        tags: tags('graphql:productVariantUpdate', 'mutate'),
      });
      const payload = mutationPayload(data, 'productVariantUpdate');
      return { action, variant: payload.productVariant };
    }
    case 'order.confirm': {
      if (!targetId) throw new ExpectedNegativeError('TARGET_REQUIRED', 'order.confirm requires targetId');
      const data = await gql(config, ctx, session, {
        query: Q.ORDER_CONFIRM,
        variables: { id: targetId },
        tags: tags('graphql:orderConfirm', 'mutate'),
      });
      return { action, order: mutationPayload(data, 'orderConfirm').order };
    }
    case 'order.cancel': {
      if (!targetId) throw new ExpectedNegativeError('TARGET_REQUIRED', 'order.cancel requires targetId');
      const data = await gql(config, ctx, session, {
        query: Q.ORDER_CANCEL,
        variables: { id: targetId },
        tags: tags('graphql:orderCancel', 'mutate'),
      });
      return { action, order: mutationPayload(data, 'orderCancel').order };
    }
    case 'order.markPaid': {
      if (!targetId) throw new ExpectedNegativeError('TARGET_REQUIRED', 'order.markPaid requires targetId');
      const data = await gql(config, ctx, session, {
        query: Q.ORDER_MARK_PAID,
        variables: { id: targetId },
        tags: tags('graphql:orderMarkAsPaid', 'mutate'),
      });
      return { action, order: mutationPayload(data, 'orderMarkAsPaid').order };
    }
    case 'order.fulfill': {
      if (!targetId) throw new ExpectedNegativeError('TARGET_REQUIRED', 'order.fulfill requires targetId');
      const orderData = await gql(config, ctx, session, {
        query: Q.ORDER,
        variables: { id: targetId },
        tags: tags('graphql:order', 'read'),
      });
      const order = orderData.order;
      if (!order) throw new ExpectedNegativeError('ORDER_NOT_FOUND', `order ${targetId} not found`);
      const lines = (order.lines || []).filter((line) => Number(line.quantityToFulfill) > 0);
      if (!lines.length) {
        throw new ExpectedNegativeError('NOTHING_TO_FULFILL', `order ${order.number} has no unfulfilled lines`);
      }
      const warehouseId = input?.warehouseId;
      if (!warehouseId) {
        throw new ExpectedNegativeError(
          'WAREHOUSE_REQUIRED',
          'order.fulfill requires an explicit warehouseId; refusing to substitute the first warehouse',
        );
      }
      const data = await gql(config, ctx, session, {
        query: Q.ORDER_FULFILL,
        variables: {
          order: targetId,
          input: {
            lines: lines.map((line) => ({
              orderLineId: line.id,
              stocks: [{ warehouse: warehouseId, quantity: Number(line.quantityToFulfill) }],
            })),
            notifyCustomer: false,
          },
        },
        tags: tags('graphql:orderFulfill', 'mutate'),
      });
      const payload = mutationPayload(data, 'orderFulfill');
      return { action, order: payload.order, fulfillments: payload.fulfillments || [] };
    }
    case 'order.refund': {
      // Capability gap, not a silent no-op. The fake provider creates a
      // staff-owned TransactionItem with no app to execute a refund;
      // transactionRequestAction only records a request, and the legacy
      // orderRefund mutation operates on Payment rows that the Transactions
      // path never creates.
      throw new CapabilityGapError(
        'adminMutate',
        'order.refund needs a payment app that can execute a refund against the captured TransactionItem; this adapter has no such app',
        { action },
      );
    }
    case 'stock.update': {
      if (!targetId) throw new ExpectedNegativeError('TARGET_REQUIRED', 'stock.update requires targetId (variant id)');
      const warehouseId = input?.warehouseId;
      if (!warehouseId) {
        throw new ExpectedNegativeError(
          'WAREHOUSE_REQUIRED',
          'stock.update requires an explicit warehouseId; refusing to substitute the first warehouse',
        );
      }
      const quantity = Number(input?.quantity ?? 100000);
      const data = await gql(config, ctx, session, {
        query: Q.STOCK_BULK_UPDATE,
        variables: { stocks: [{ variantId: targetId, warehouseId, quantity }] },
        tags: tags('graphql:stockBulkUpdate', 'mutate'),
      });
      const payload = mutationPayload(data, 'stockBulkUpdate');
      return { action, count: payload.count };
    }
    case 'voucher.create': {
      const code = `BENCH-MUT-${stamp.toUpperCase()}`;
      const data = await gql(config, ctx, session, {
        query: Q.VOUCHER_CREATE,
        variables: {
          input: {
            type: 'ENTIRE_ORDER',
            addCodes: [code],
            startDate: new Date(Date.now() - 60000).toISOString(),
            discountValueType: 'FIXED',
            ...(input || {}),
          },
        },
        tags: tags('graphql:voucherCreate', 'mutate'),
      });
      const payload = mutationPayload(data, 'voucherCreate');
      return { action, voucher: payload.voucher, code };
    }
    case 'customer.update': {
      if (!targetId) throw new ExpectedNegativeError('TARGET_REQUIRED', 'customer.update requires targetId');
      const data = await gql(config, ctx, session, {
        query: Q.CUSTOMER_UPDATE,
        variables: { id: targetId, input: input || { firstName: `Bench ${stamp}` } },
        tags: tags('graphql:customerUpdate', 'mutate'),
      });
      const payload = mutationPayload(data, 'customerUpdate');
      return { action, customer: payload.user };
    }
    case 'channel.metadata': {
      if (!targetId) throw new ExpectedNegativeError('TARGET_REQUIRED', 'channel.metadata requires targetId');
      const data = await gql(config, ctx, session, {
        query: Q.UPDATE_METADATA,
        variables: { id: targetId, input: [{ key: 'bench.admin.mutate', value: stamp }] },
        tags: tags('graphql:updateMetadata', 'mutate'),
      });
      mutationPayload(data, 'updateMetadata');
      return { action, channelId: targetId, value: stamp };
    }
    default:
      throw new CapabilityGapError('adminMutate', `unknown admin action "${action}"`, { action });
  }
}

/* ------------------------------------------------------------------------- */
/* Admin bulk/page/export operations                                         */
/* ------------------------------------------------------------------------- */

async function adminBulkPrice(ctx, session, { items, targetIds, input, staff } = {}) {
  const config = resolveConfig(ctx);
  const list = Array.isArray(items)
    ? items
    : (Array.isArray(targetIds) ? targetIds.map((targetId) => ({ targetId })) : []);
  if (!list.length) throw new ExpectedNegativeError('ITEMS_REQUIRED', 'adminBulkPrice requires a non-empty items/targetIds list');
  for (const item of list) {
    if (!(item.targetId || item.id)) throw new ExpectedNegativeError('TARGET_REQUIRED', 'adminBulkPrice item requires targetId');
  }
  session = session?.kind === 'admin' && session.accessToken
    ? session
    : await adminSessionFor(ctx, staff || session?.staff || null);
  const tags = (step) => tagRequest(ctx, { family: 'admin', operation: 'adminBulkPrice', route: 'graphql:productUpdate', step });
  let count = 0;
  for (const item of list) {
    const targetId = item.targetId || item.id;
    const data = await gql(config, ctx, session, {
      query: Q.PRODUCT_UPDATE,
      variables: { id: targetId, input: item.input || input || {} },
      tags: tags('mutate'),
    });
    mutationPayload(data, 'productUpdate');
    count += 1;
  }
  return { operation: 'adminBulkPrice', count, atomic: false };
}

async function adminBulkStock(ctx, session, { items, staff } = {}) {
  const config = resolveConfig(ctx);
  const list = Array.isArray(items) ? items : [];
  if (!list.length) throw new ExpectedNegativeError('ITEMS_REQUIRED', 'adminBulkStock requires a non-empty items list');
  const stocks = list.map((item) => {
    const variantId = item.variantId || item.targetId;
    const quantity = Number(item.quantity);
    if (!variantId) throw new ExpectedNegativeError('TARGET_REQUIRED', 'adminBulkStock item requires variantId');
    if (!item.warehouseId) {
      throw new ExpectedNegativeError('WAREHOUSE_REQUIRED', 'adminBulkStock item requires an explicit warehouseId');
    }
    if (!Number.isInteger(quantity) || quantity < 0) {
      throw new ExpectedNegativeError('QUANTITY_INVALID', 'adminBulkStock quantity must be a non-negative integer');
    }
    return { variantId, warehouseId: item.warehouseId, quantity };
  });
  session = session?.kind === 'admin' && session.accessToken
    ? session
    : await adminSessionFor(ctx, staff || session?.staff || null);
  const data = await gql(config, ctx, session, {
    query: Q.STOCK_BULK_UPDATE,
    variables: { stocks },
    tags: tagRequest(ctx, { family: 'admin', operation: 'adminBulkStock', route: 'graphql:stockBulkUpdate', step: 'mutate' }),
  });
  const payload = mutationPayload(data, 'stockBulkUpdate');
  return { operation: 'adminBulkStock', count: payload.count, requested: stocks.length };
}

async function adminOrdersPage(ctx, session, { cursor, first = 50, staff } = {}) {
  const page = await adminRead(ctx, session, { resource: 'orders', cursor, first, staff });
  return { operation: 'adminOrdersPage', ...page };
}

async function adminExportCsv(ctx, session) {
  throw new CapabilityGapError(
    'adminExportCsv',
    'Saleor 3.23 exposes no order CSV export API in this stack; the dashboard export is client-side only',
    { staff: session?.staff || false },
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
    const [metric, value] = line.split('|');
    if (!metric) continue;
    const text = String(value ?? '').trim();
    const number = Number(text);
    // Keep N/A (and any other sentinel) as text: a check that cannot be
    // expressed must never be coerced into a passing zero.
    result[metric.trim()] = text !== '' && Number.isFinite(number) ? number : text;
  }
  return result;
}

async function invariants(ctx) {
  const config = resolveConfig(ctx);
  requireConfig(config, ['databaseUrl'], 'invariants (SALEOR_DATABASE_URL)');
  const tags = tagRequest(ctx, {
    family: 'setup',
    operation: 'invariants',
    route: 'sql:invariants',
    step: 'query',
  });

  let stdout;
  if (typeof ctx.sql === 'function') {
    const rows = await ctx.sql(fs.readFileSync(INVARIANTS_SQL_PATH, 'utf8'), tags);
    stdout = Array.isArray(rows)
      ? rows.map((row) => (typeof row === 'string' ? row : `${row.metric}|${row.value}`)).join('\n')
      : String(rows);
  } else {
    try {
      ({ stdout } = await execFileAsync(
        'psql',
        ['-X', '-q', '-A', '-t', '-F', '|', '-v', 'ON_ERROR_STOP=1', '-f', INVARIANTS_SQL_PATH],
        { env: { ...process.env, ...psqlEnv(config.databaseUrl) } },
      ));
    } catch (error) {
      throw new PlatformError('SQL_PROBE_FAILED', `invariants SQL failed: ${error.stderr || error.message}`, {
        tags,
        exitCode: error.code,
      });
    }
  }

  const counters = parseInvariantRows(stdout);
  const canonical = ['negative_stock', 'oversold_orders', 'duplicate_captures', 'coupon_reuse', 'deadlocks'];
  const missing = canonical.filter((key) => !Number.isFinite(counters[key]));
  if (missing.length) {
    throw new PlatformError(
      'INVARIANT_RESULT_INCOMPLETE',
      `invariants.sql did not return the canonical counter(s): ${missing.join(', ')}; refusing to report a missing counter as zero`,
      { missing, tags },
    );
  }
  return {
    negative_stock: counters.negative_stock,
    oversold_orders: counters.oversold_orders,
    oversold_units: counters.oversold_units ?? null,
    duplicate_captures: counters.duplicate_captures,
    coupon_reuse: counters.coupon_reuse,
    // METHODOLOGY check 4 alias: coupon over-burn is the same redemptions
    // beyond usage_limit/single_use probe as coupon_reuse.
    coupon_overburn: counters.coupon_reuse,
    orphan_reservations: counters.orphan_reservations ?? null,
    ledger_mismatch: counters.ledger_mismatch ?? null,
    // Check 7 is reported as N/A with a reason when it is not a SQL invariant.
    webhook_recovery: counters.webhook_recovery ?? 'N/A',
    webhook_recovery_reason: counters.webhook_recovery_reason
      ?? 'invariants.sql did not emit a webhook recovery probe; no payment webhook receiver is deployed',
    deadlocks: counters.deadlocks,
    // Payment/order-state probes (Saleor's schema supports them). The verdict
    // schema currently consumes the five counters above; these are reported
    // alongside them and never replace or weaken one.
    paid_without_capture: counters.paid_without_capture ?? null,
    refund_exceeding_capture: counters.refund_exceeding_capture ?? null,
    negative_net_paid: counters.negative_net_paid ?? null,
    payment_reference_reused: counters.payment_reference_reused ?? null,
    pending_payments_older_than_bound: counters.pending_payments_older_than_bound ?? null,
    duplicate_cart_lines: counters.duplicate_cart_lines ?? null,
  };
}


/* ------------------------------------------------------------------------- */
/* CLI                                                                       */
/* ------------------------------------------------------------------------- */

async function main(argv) {
  const command = argv[2] || 'help';
  const ctx = { env: process.env, config: {}, logger: console };
  switch (command) {
    case 'seed': {
      const result = await seed(ctx);
      console.log(JSON.stringify(result, null, 2));
      break;
    }
    case 'invariants': {
      const result = await invariants(ctx);
      console.log(JSON.stringify(result, null, 2));
      break;
    }
    case 'ping': {
      const result = await init(ctx);
      console.log(JSON.stringify(result, null, 2));
      break;
    }
    case 'capabilities': {
      console.log(JSON.stringify(loadCapabilities(), null, 2));
      break;
    }
    case 'dataset': {
      const resolved = resolveDataset(ctx);
      console.log(JSON.stringify({ source: resolved.source, dataset: resolved.dataset, datasetHash: resolved.datasetHash }, null, 2));
      break;
    }
    case 'handles': {
      const result = await handles(ctx);
      console.log(JSON.stringify(result, null, 2));
      break;
    }
    case 'reset': {
      const result = await reset(ctx);
      console.log(JSON.stringify(result, null, 2));
      break;
    }
    case 'snapshot': {
      const result = await snapshot(ctx);
      console.log(JSON.stringify(result, null, 2));
      break;
    }
    case 'help':
    default:
      console.log('usage: node adapter.js <seed|invariants|ping|capabilities|dataset|handles|reset|snapshot>');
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
  adminRead,
  adminMutate,
  adminBulkPrice,
  adminBulkStock,
  adminOrdersPage,
  adminExportCsv,
  invariants,
  refresh,
  register,
  forgotPassword,
};

module.exports = {
  platform: PLATFORM,
  adapterVersion: ADAPTER_VERSION,
  contractVersion: CONTRACT_VERSION,
  saleorVersion: DEFAULT_SALEOR_VERSION,
  operations,
  ...operations,
  register,
  forgotPassword,
  refresh,
  snapshot,
  loadCapabilities,
  resolveConfig,
  parseInvariantRows,
  parseDatasetYaml,
  resolveDataset,
  canonicalDataset,
  datasetHash,
  buildHandleManifest,
  collectHandleRefs,
  handles,
  customerPoolSize,
  DEFAULT_CUSTOMER_POOL_SIZE,
  productPoolSize,
  DEFAULT_PRODUCT_POOL_SIZE,
  DEFAULT_DATASET_SEED,
  CANONICAL_DATASET,
  voucherSpecs,
  bulkOrderStatus,
  couponGroupCounts,
  COUPON_ALIASES,
  resolveCouponAlias,
  MAX_HANDLES_BYTES,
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

