/**
 * Adapter conformance checker.
 *
 * Validates the adapter contract without deploying a stack:
 *   - the module loads and exports the required operations (or declares N/A);
 *   - capabilities.json is consistent with the implementation;
 *   - every attempted HTTP request is tagged with the five contract tags;
 *   - capability gaps are declared, not silent skips;
 *   - no obvious secret literal or external-effect shortcut is present.
 *
 * Mock mode swaps HTTP/SQL/fixture bridges for deterministic fakes. It never
 * opens a real connection. Adapters that bypass the ctx transport (direct
 * node:http, for example) are reported as `direct-transport` and only their
 * static checks run, because a mock cannot intercept their socket.
 */

import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { EventEmitter } from 'node:events';
import {
  CONTRACT_OPERATIONS, OPTIONAL_OPERATIONS, capabilityFor, normalizeCapability, capabilitySummary,
} from './dispatch.js';
import { taggingReport } from './tags.js';
import { buildCtx } from './ctx.js';
import { classifyError } from './classify.js';
import { createMockAdapter } from './mock-adapter.js';
import { CANONICAL_DATASET } from './dataset.js';
import { parseLooseYaml } from './yaml.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '../..');
const requireFromHarness = createRequire(import.meta.url);

export const VALID_STATUSES = new Set(['supported', 'partial', 'unsupported', 'n/a', 'na', 'gap', 'undeclared']);

function normalizeManifest(manifest) {
  if (!manifest) return null;
  if (manifest.operations) return manifest;
  return { operations: manifest };
}

/** Normalize any adapter module shape (CJS object, ESM namespace, default export). */
export function normalizeAdapterModule(mod, platformHint = 'unknown') {
  const root = mod?.default && (mod.default.operations || typeof mod.default.init === 'function')
    ? mod.default
    : mod;
  const operations = {};
  for (const source of [root, mod, root?.operations]) {
    for (const [name, value] of Object.entries(source || {})) {
      if (typeof value === 'function') operations[name] = value;
    }
  }
  const capabilities = mod?.capabilities || root?.capabilities || null;
  const platform = mod?.PLATFORM || root?.PLATFORM || mod?.platform || root?.platform || platformHint;
  const version = mod?.ADAPTER_VERSION || root?.ADAPTER_VERSION || mod?.adapterVersion || root?.adapterVersion || '0.0.0';
  const errorTypes = [];
  for (const source of [root, mod, mod?.errors, root?.errors]) {
    for (const [name, value] of Object.entries(source || {})) {
      if (typeof value === 'function' && /Error$/.test(name) && !errorTypes.includes(name)) errorTypes.push(name);
    }
  }
  return { platform, version, operations, capabilities, errorTypes, root };
}

function check(id, status, detail, extra = {}) {
  return { id, status, detail, ...extra };
}

function checkCapabilities({ platform, normalized, manifest }) {
  const checks = [];
  const source = normalizeManifest(manifest) || normalizeManifest(normalized.capabilities);
  if (!source) {
    checks.push(check('capabilities-manifest', 'warn', 'no capabilities manifest supplied or exported'));
    return checks;
  }
  const declaredPlatform = source.platform;
  if (declaredPlatform && platform !== 'mock' && declaredPlatform !== platform) {
    checks.push(check('capabilities-platform', 'fail', `manifest platform ${declaredPlatform} != adapter platform ${platform}`));
  } else {
    checks.push(check('capabilities-platform', 'pass', `platform ${declaredPlatform || platform}`));
  }
  const operations = source.operations || {};
  const invalid = Object.entries(operations).filter(([, entry]) => {
    const status = normalizeCapability(entry).status;
    return !VALID_STATUSES.has(status);
  });
  checks.push(invalid.length
    ? check('capabilities-status', 'fail', `invalid status for ${invalid.map(([name]) => name).join(', ')}`)
    : check('capabilities-status', 'pass', `${Object.keys(operations).length} operations declared`));
  return checks;
}

function checkRequiredOperations({ normalized, manifest }) {
  const checks = [];
  const manifestOperations = normalizeManifest(manifest)?.operations || normalizeManifest(normalized.capabilities)?.operations || {};
  const missing = [];
  const gaps = [];
  for (const operation of CONTRACT_OPERATIONS) {
    if (typeof normalized.operations[operation] === 'function') continue;
    const declared = normalizeCapability(manifestOperations[operation]);
    if (['unsupported', 'n/a', 'na', 'gap'].includes(declared.status)) gaps.push(operation);
    else missing.push(operation);
  }
  checks.push(missing.length
    ? check('required-operations', 'fail', `missing and not declared N/A: ${missing.join(', ')}`)
    : check('required-operations', 'pass', gaps.length ? `all present or declared N/A (${gaps.join(', ')})` : 'all present'));
  const optionalMissing = OPTIONAL_OPERATIONS.filter((operation) => typeof normalized.operations[operation] !== 'function');
  if (optionalMissing.length) {
    checks.push(check('optional-operations', 'warn', `not implemented: ${optionalMissing.join(', ')} (matrix may dispatch them as N/A)`));
  } else {
    checks.push(check('optional-operations', 'pass', 'refresh/register/forgotPassword present'));
  }
  return checks;
}

const SECRET_PATTERNS = [
  ['private-key', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ['stripe-live', /\bsk_live_[A-Za-z0-9]+/],
  ['aws-key', /\bAKIA[0-9A-Z]{16}\b/],
  ['bearer-literal', /Bearer\s+[A-Za-z0-9._~+/=-]{30,}/],
  ['password-literal', /password\s*[:=]\s*['"][^'"\s]{4,}['"]/i],
];

function checkSource({ source = '', normalized }) {
  const checks = [];
  if (!source) {
    checks.push(check('source-hygiene', 'skip', 'source text not provided'));
  } else {
    const hits = SECRET_PATTERNS.filter(([, pattern]) => pattern.test(source)).map(([name]) => name);
    checks.push(hits.length
      ? check('source-hygiene', 'fail', `possible secret literal: ${hits.join(', ')}`)
      : check('source-hygiene', 'pass', 'no obvious secret literal'));

    const tags = /(ctx\.(?:tag|tags|onRequest|recordRequest)|tags\s*:)/.test(source);
    checks.push(tags
      ? check('tagging-hooks', 'pass', 'adapter references a tagging hook')
      : check('tagging-hooks', 'fail', 'adapter never references ctx.tag/tags/onRequest/recordRequest'));

    if (/node:https?|require\(['"]https?['"]\)|from ['"]https?['"]/.test(source)) {
      checks.push(check('transport', 'warn', 'direct node HTTP transport: k6 load must go through the runner adapter driver'));
    } else if (/ctx\.(?:http|fetch)/.test(source)) {
      checks.push(check('transport', 'pass', 'uses the injected HTTP client'));
    } else if (/(^|[^.\w])fetch\s*\(/.test(source)) {
      checks.push(check('transport', 'warn', 'global fetch transport: a mock cannot intercept it, so it is not exercised'));
    } else {
      checks.push(check('transport', 'skip', 'no transport reference found'));
    }

    if (/(stripe|paypal|braintree|shippo|sendgrid|mailgun|twilio)\.(com|net)|api\.(stripe|paypal)\.com/i.test(source)) {
      checks.push(check('external-effects', 'warn', 'references a real external service host; confirm it is disabled/faked'));
    } else {
      checks.push(check('external-effects', 'pass', 'no real external service host referenced'));
    }
  }

  checks.push(normalized.errorTypes.length
    ? check('error-taxonomy', 'pass', `typed errors: ${normalized.errorTypes.join(', ')}`)
    : check('error-taxonomy', 'warn', 'no *Error exports found; classification relies on duck-typed markers'));
  return checks;
}

/* ------------------------------------------------------------------------- */
/* Shared contract checks (COD, fallbacks, refresh, logout, hooks, oracles)  */
/* ------------------------------------------------------------------------- */

function sourceCheck(id, status, detail) {
  return check(id, status, detail);
}

function readIfPresent(file) {
  return existsSync(file) ? readFileSync(file, 'utf8') : null;
}

function stripShellComments(text) {
  return String(text || '')
    .split(/\r?\n/)
    .filter((line) => !/^\s*#/.test(line))
    .join('\n');
}

function loadRunnerCollect() {
  try {
    return requireFromHarness(join(REPO_ROOT, 'runner', 'collect.js'));
  } catch {
    return null;
  }
}

/**
 * Bare-numeric productDetail is a behavioural contract, not a source pattern:
 * the old check only looked for `/^\d+$/` anywhere in adapter.js and passed
 * an adapter even when its product path threw a structural capability gap for
 * a numeric id. Run the real operation against the mock transport instead.
 * A capability gap fails; a resolved product or a typed expected negative
 * (unknown id) passes; an unrelated transport/config outcome is a warning.
 */
async function probeBareNumericProductDetail({ platform, normalized, source }) {
  const id = 'contract-bare-numeric-productDetail';
  const impl = normalized.operations.productDetail;
  if (typeof impl !== 'function') return sourceCheck(id, 'skip', 'productDetail is not implemented');
  const text = String(source || '');
  if (!transportIsInterceptable(text)) {
    return sourceCheck(id, 'skip', 'transport is not fetch/node:http(s) and cannot be intercepted');
  }
  const handle = {
    platform,
    version: normalized.version,
    operations: normalized.operations,
    capabilities: normalized.capabilities,
    invoke: async (operation, ctx, ...args) => normalized.operations[operation](ctx, ...args),
  };
  const ctx = createMockCtx({ platform, adapter: handle, family: 'catalog_reads' });
  try {
    const product = await withTransportInterceptor(
      (request) => genericTransportAnswer(request),
      () => impl(ctx, null, { productId: '40001' }),
    );
    const resolved = product && (product.id ?? product.productId ?? product.sku);
    return sourceCheck(id, 'pass',
      `numeric productId resolved through a real read${resolved !== undefined ? ` (${resolved})` : ''}`);
  } catch (error) {
    const classified = classifyError(error, { operation: 'productDetail' });
    if (classified.outcome === 'capability_gap') {
      return sourceCheck(id, 'fail',
        `numeric productId is a structural capability gap: ${classified.message}`);
    }
    if (classified.outcome === 'expected_negative') {
      return sourceCheck(id, 'pass',
        'numeric productId attempted a real read and returned a typed expected negative');
    }
    return sourceCheck(id, 'warn',
      `numeric productId probe ended as ${classified.outcome}: ${classified.message}`);
  }
}

function transportIsInterceptable(source) {
  const text = String(source || '');
  // fetch, global fetch and node:http(s) are all intercepted by the probe.
  // Only a transport we know we cannot intercept keeps the static fallback.
  return !/node:net|node:dgram|node:tls|require\(['"](?:ws|undici)['"]\)|from ['"](?:ws|undici)['"]/.test(text);
}

function fetchResponse(answer) {
  const headerMap = new Map(
    Object.entries(answer.headers || { 'content-type': 'application/json' })
      .map(([key, value]) => [String(key).toLowerCase(), value]),
  );
  return {
    status: answer.status,
    ok: answer.status >= 200 && answer.status < 300,
    headers: { get: (name) => headerMap.get(String(name).toLowerCase()) ?? null },
    text: async () => answer.body ?? '',
    json: async () => JSON.parse(answer.body || '{}'),
  };
}

/**
 * Install a scoped interceptor for global fetch and node:http(s).request/get,
 * run `fn`, then restore exactly the original functions. Adapters that use a
 * module-scope `http` object still resolve `transport.request` at call time, so
 * patching the module export is effective; Medusa's global `fetch` is patched
 * directly. Nothing outside the callback sees the interceptor.
 */
async function withTransportInterceptor(respond, fn) {
  const http = requireFromHarness('node:http');
  const https = requireFromHarness('node:https');
  const originals = {
    fetch: globalThis.fetch,
    httpRequest: http.request,
    httpGet: http.get,
    httpsRequest: https.request,
    httpsGet: https.get,
  };
  const makeRequest = (options, callback) => {
    const request = new EventEmitter();
    const chunks = [];
    let url;
    let method;
    if (typeof options === 'string' || options instanceof URL) {
      url = String(options);
      method = 'GET';
    } else {
      const opts = options || {};
      method = opts.method || 'GET';
      const protocol = opts.protocol || 'http:';
      const host = opts.hostname || opts.host || '127.0.0.1';
      const port = opts.port ? `:${opts.port}` : '';
      url = `${protocol}//${host}${port}${opts.path || '/'}`;
    }
    request.setHeader = () => {};
    request.getHeader = () => undefined;
    request.setTimeout = () => request;
    request.write = (chunk) => {
      if (chunk) chunks.push(Buffer.from(chunk));
      return true;
    };
    request.end = (chunk) => {
      if (chunk) chunks.push(Buffer.from(chunk));
      const answer = respond({ url, method, body: Buffer.concat(chunks).toString('utf8') });
      const response = new EventEmitter();
      response.statusCode = answer.status;
      response.headers = answer.headers || { 'content-type': 'application/json' };
      response.setEncoding = () => {};
      process.nextTick(() => {
        if (callback) callback(response);
        response.emit('data', Buffer.from(answer.body ?? ''));
        response.emit('end');
      });
    };
    request.destroy = (error) => {
      if (error) request.emit('error', error);
    };
    return request;
  };
  http.request = makeRequest;
  http.get = (options, callback) => {
    const request = makeRequest(options, callback);
    request.end();
    return request;
  };
  https.request = makeRequest;
  https.get = http.get;
  globalThis.fetch = async (input, init = {}) => {
    const url = typeof input === 'string' ? input : (input && input.url) || String(input);
    const method = init.method || (input && input.method) || 'GET';
    return fetchResponse(respond({ url, method, body: init.body ? String(init.body) : '' }));
  };
  try {
    return await fn();
  } finally {
    globalThis.fetch = originals.fetch;
    http.request = originals.httpRequest;
    http.get = originals.httpGet;
    https.request = originals.httpsRequest;
    https.get = originals.httpsGet;
  }
}

/** Generic transport answer: 404 for the missing id, otherwise plausible data. */
function genericTransportAnswer({ url, method, body }, missingId = null) {
  const haystack = `${url} ${body || ''}`;
  if (missingId && haystack.includes(missingId)) {
    return {
      status: 404,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        message: 'not found',
        errors: [{ message: 'not found', extensions: { code: 'NOT_FOUND' } }],
      }),
    };
  }
  let parsed = null;
  try {
    parsed = body ? JSON.parse(body) : null;
  } catch {
    parsed = null;
  }
  const gql = parsed && (parsed.query || parsed.mutation);
  if (gql) {
    const fields = topLevelGraphqlFields(gql);
    return {
      status: 200,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ data: Object.fromEntries(fields.map((field) => [field, genericEntity(field)])) }),
    };
  }
  let path = url;
  try {
    path = new URL(url).pathname;
  } catch {
    path = url;
  }
  return {
    status: 200,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(restMock(method, path)),
  };
}

function conformanceHandle(platform, normalized) {
  return {
    platform,
    version: normalized.version,
    operations: normalized.operations,
    capabilities: normalized.capabilities,
    invoke: async (operation, ctx, ...args) => normalized.operations[operation](ctx, ...args),
  };
}

/** Mock transport that answers 404 for requests mentioning `missing`. */
function missingIdFetch(missing) {
  return createMockFetch({
    respond: ({ url, init }) => {
      const haystack = `${url} ${init && init.body ? String(init.body) : ''}`;
      if (!haystack.includes(missing)) return null;
      return mockResponse({
        message: 'not found',
        errors: [{ message: 'not found', extensions: { code: 'NOT_FOUND' } }],
      }, { status: 404 });
    },
  });
}

function probeOutcome(error) {
  const classified = classifyError(error, { operation: 'conformance' });
  return { outcome: classified.outcome, detail: classified.message || classified.outcome };
}

/**
 * Unknown product/address ids must be typed rejections, not successes. This is
 * behavioural: the operation is invoked against the mock transport and the
 * result is classified, instead of trusting a source regex.
 */
async function probeUnknownIds({ platform, normalized, source }) {
  const id = 'contract-unknown-id';
  const markers = [];
  if (/1 Synthetic Way|function\s+syntheticAddress|syntheticAddress\s*\(|bench-customer-00000@example\.test|bench-guest-\$\{[^}]*\}@example/i.test(String(source || ''))) {
    markers.push('synthetic address/email fallback');
  }
  if (/\bcart\.items\s*\[\s*0\s*\]|lines\s*\[\s*lines\.length\s*-\s*1\s*\]/.test(String(source || ''))) {
    markers.push('default/last cart-line fallback');
  }
  if (markers.length) {
    return sourceCheck(id, 'fail', `silent fallback marker(s) present: ${markers.join(', ')}`);
  }
  if (!transportIsInterceptable(source)) {
    return sourceCheck(id, 'pass', 'transport is not fetch/node:http(s); static fallback scan found no silent fallback marker');
  }

  const handle = conformanceHandle(platform, normalized);
  const missingProduct = 'conformance-missing-product-9f3a';
  const missingAddress = 'conformance-missing-address-9f3a';
  const findings = [];

  if (typeof normalized.operations.productDetail === 'function') {
    const ctx = createMockCtx({
      platform, adapter: handle, family: 'catalog_reads', fetchImpl: missingIdFetch(missingProduct),
    });
    try {
      const product = await withTransportInterceptor(
        (request) => genericTransportAnswer(request, missingProduct),
        () => normalized.operations.productDetail(ctx, null, { productId: missingProduct }),
      );
      findings.push({ kind: 'product', outcome: 'success', detail: `returned ${JSON.stringify(product).slice(0, 120)}` });
    } catch (error) {
      findings.push({ kind: 'product', ...probeOutcome(error) });
    }
  }

  if (typeof normalized.operations.checkout === 'function') {
    const ctx = createMockCtx({
      platform, adapter: handle, family: 'checkout', fetchImpl: missingIdFetch(missingAddress),
    });
    const session = typeof normalized.operations.createSession === 'function'
      ? normalized.operations.createSession('customer')
      : null;
    try {
      const result = await withTransportInterceptor(
        (request) => genericTransportAnswer(request, missingAddress),
        () => normalized.operations.checkout(ctx, session, {
          addressId: missingAddress, shippingMethod: 'conformance-shipping', paymentMethod: 'cod',
        }),
      );
      findings.push({ kind: 'address', outcome: 'success', detail: `returned ${JSON.stringify(result).slice(0, 120)}` });
    } catch (error) {
      findings.push({ kind: 'address', ...probeOutcome(error) });
    }
  }

  if (!findings.length) return sourceCheck(id, 'skip', 'no productDetail/checkout operation to probe');
  const succeeded = findings.filter((entry) => entry.outcome === 'success');
  if (succeeded.length) {
    return sourceCheck(id, 'fail',
      `unknown id returned a success: ${succeeded.map((entry) => `${entry.kind} (${entry.detail})`).join('; ')}`);
  }
  const typed = findings.every((entry) => ['expected_negative', 'capability_gap'].includes(entry.outcome));
  return sourceCheck(id, typed ? 'pass' : 'warn',
    `${findings.map((entry) => `${entry.kind}=${entry.outcome}`).join(', ')}`);
}

/**
 * COD pay must never claim a capture. Behavioural probe: invoke pay with a COD
 * order against the mock transport; a `captured:true` result fails.
 */
async function probeCodPay({ platform, normalized, source }) {
  const id = 'contract-cod-pay';
  if (typeof normalized.operations.pay !== 'function') return sourceCheck(id, 'skip', 'pay is not implemented');
  if (!transportIsInterceptable(source)) {
    const hasCod = /\bcod\b|cash_on_delivery|cashondelivery/i.test(String(source || ''));
    const hasFalseCapture = /captured\s*:\s*false/.test(String(source || ''));
    return sourceCheck(id, hasCod && hasFalseCapture ? 'pass' : 'warn',
      'transport is not fetch/node:http(s); static fallback scan found the COD captured:false contract');
  }
  const handle = conformanceHandle(platform, normalized);
  const ctx = createMockCtx({
    platform,
    adapter: handle,
    family: 'checkout',
    state: { orderId: 'conformance-order', paymentMethod: 'cod', payment_method: 'cod' },
  });
  try {
    const result = await withTransportInterceptor(
      (request) => genericTransportAnswer(request),
      () => normalized.operations.pay(ctx, null, { orderId: 'conformance-order', paymentMethod: 'cod' }),
    );
    if (result && result.captured === true) {
      return sourceCheck(id, 'fail', 'COD pay reported captured:true; cash on delivery must never capture');
    }
    if (result && result.captured === false) {
      const reason = result.naReason ?? result['n/a'] ?? null;
      return sourceCheck(id, reason ? 'pass' : 'warn',
        reason ? `COD pay reported captured:false (${reason})` : 'COD pay reported captured:false without an N/A reason');
    }
    return sourceCheck(id, 'warn', `COD pay returned no captured field (${JSON.stringify(result).slice(0, 120)})`);
  } catch (error) {
    const outcome = probeOutcome(error);
    return sourceCheck(id, ['expected_negative', 'capability_gap'].includes(outcome.outcome) ? 'pass' : 'warn',
      `COD pay did not capture (${outcome.outcome}): ${outcome.detail}`);
  }
}

async function checkSharedContract({ platform, normalized, manifest, source, adapterDir }) {
  const checks = [];
  const hasSource = typeof source === 'string' && source.length > 0;

  // COD pay contract: a COD checkout/pay must not claim a capture, and the
  // adapter must express the honest captured:false result.
  if (hasSource) {
    checks.push(await probeCodPay({ platform, normalized, source }));
    checks.push(await probeUnknownIds({ platform, normalized, source }));

    checks.push(await probeBareNumericProductDetail({ platform, normalized, source }));

    const autoRefresh = /status\s*===?\s*401[\s\S]{0,240}(refresh|replay)|allowRefresh\s*=\s*true|ensureFreshAccessToken\s*\(/i.test(source);
    const explicitRefreshTagged = /operation\s*:\s*['"]refresh['"][\s\S]{0,160}family\s*:\s*['"]auth['"]|family\s*:\s*['"]auth['"][\s\S]{0,160}operation\s*:\s*['"]refresh['"]/i.test(source)
      || /['"]refresh['"][\s\S]{0,80}['"]auth['"]/i.test(source);
    if (autoRefresh) {
      checks.push(sourceCheck('contract-refresh-replay', 'fail',
        'possible transparent 401 refresh/replay inside an arbitrary operation; use the explicit refresh operation only'));
    } else {
      checks.push(sourceCheck('contract-refresh-replay', 'pass',
        'no transparent 401 refresh/replay pattern found'));
    }
    checks.push(
      explicitRefreshTagged
        ? sourceCheck('contract-refresh-tag', 'pass', 'refresh operation is present/tagged')
        : sourceCheck('contract-refresh-tag', 'warn', 'refresh operation tag not found in adapter source'),
    );

    if (/tokensDeactivateAll|revokeAllSessions|deactivateAll\s*\(/i.test(source)) {
      checks.push(sourceCheck('contract-shared-admin-logout', 'fail',
        'logout revokes every session/token of the user (shared-admin logout side effect)'));
    } else {
      checks.push(sourceCheck('contract-shared-admin-logout', 'pass',
        'no all-session/admin-wide logout marker found'));
    }
  } else {
    for (const id of [
      'contract-cod-pay', 'contract-unknown-id', 'contract-bare-numeric-productDetail',
      'contract-refresh-replay', 'contract-refresh-tag', 'contract-shared-admin-logout',
    ]) {
      checks.push(sourceCheck(id, 'skip', 'source text not provided'));
    }
  }

  // Seed/reset hooks and their fail-fast/reseed semantics.
  if (adapterDir) {
    const seedScript = readIfPresent(join(adapterDir, 'fixtures', 'seed.sh'));
    const resetScript = readIfPresent(join(adapterDir, 'fixtures', 'reset.sh'));
    const manifestOps = normalizeManifest(manifest || normalized.capabilities)?.operations || {};
    const resetStatus = normalizeCapability(manifestOps.reset).status;
    if (!resetScript) {
      checks.push(sourceCheck('contract-reset-seed-hooks',
        ['unsupported', 'n/a', 'na', 'gap'].includes(resetStatus) ? 'skip' : 'warn',
        'fixtures/reset.sh not present (adapter may use runner hooks); verify reset hook live'));
    } else {
      const activeReset = stripShellComments(resetScript);
      const invokesSeed = /\b(seed\.sh|seed\.py)\b/.test(activeReset);
      const verifies = /SHA256SUMS|metadata\.js\s+verify|checksum|snapshot_hash/i.test(resetScript);
      if (invokesSeed) {
        checks.push(sourceCheck('contract-reset-seed-hooks', 'fail',
          'fixtures/reset.sh appears to reseed instead of restoring a snapshot'));
      } else if (!verifies) {
        checks.push(sourceCheck('contract-reset-seed-hooks', 'warn',
          'fixtures/reset.sh has no checksum/metadata verification; snapshot mismatch may go unnoticed'));
      } else {
        checks.push(sourceCheck('contract-reset-seed-hooks', 'pass',
          `reset.sh verifies the snapshot and never invokes seed${seedScript ? '' : ' (seed.sh absent)'}`));
      }
    }

    // Oracle SQL render from the adapter's oracles.json (or matrix fallback).
    const collect = loadRunnerCollect();
    if (collect && typeof collect.parseOracleSqlFile === 'function') {
      try {
        const matrixFile = join(REPO_ROOT, 'matrix.yaml');
        const matrix = existsSync(matrixFile)
          ? (parseLooseYaml(readFileSync(matrixFile, 'utf8')) || {})
          : {};
        const config = collect.loadOracleConfig(matrix, platform, adapterDir);
        const sqlFile = join(REPO_ROOT, 'runner', 'sql', 'commerce-oracles.sql');
        if (!config) {
          checks.push(sourceCheck('contract-oracle-sql-render', 'warn',
            'no adapter oracles.json and no matrix.yaml mapping; all oracles are N/A'));
        } else if (!existsSync(sqlFile)) {
          checks.push(sourceCheck('contract-oracle-sql-render', 'skip', 'runner/sql/commerce-oracles.sql absent'));
        } else {
          const defs = collect.parseOracleSqlFile(readFileSync(sqlFile, 'utf8'));
          const mapping = { ...config.mapping, run_started_at: '2026-01-01T00:00:00Z' };
          const errors = [];
          let okCount = 0;
          let naCount = 0;
          for (const def of defs) {
            const rendered = collect.renderOracleBlock(def, {
              dialect: config.dialect, mapping, unsupported: config.unsupported,
            });
            if (rendered.status === 'error') errors.push(`${def.name}: ${rendered.reason}`);
            else if (rendered.status === 'N/A') naCount += 1;
            else {
              okCount += 1;
              if (/\{\{[A-Za-z_]/.test(rendered.sql || '')) errors.push(`${def.name}: unresolved placeholder`);
            }
          }
          try {
            collect.renderOracleViews(config.views || [], {
              dialect: config.dialect, mapping, unsupported: config.unsupported,
            });
          } catch (error) {
            errors.push(`views: ${error.message}`);
          }
          checks.push(errors.length
            ? sourceCheck('contract-oracle-sql-render', 'fail', errors.slice(0, 4).join('; '))
            : sourceCheck('contract-oracle-sql-render', 'pass',
              `${okCount} oracle block(s) render${naCount ? `, ${naCount} N/A` : ''} (${config.source})`));

          const scenariosJson = config.mapping && config.mapping.payment_fault_scenarios_json;
          if (scenariosJson) {
            try {
              const scenarios = JSON.parse(String(scenariosJson));
              const known = new Set(defs.map((def) => def.name));
              const unknown = [];
              for (const names of Object.values(scenarios)) {
                for (const name of names) if (!known.has(name)) unknown.push(name);
              }
              checks.push(unknown.length
                ? sourceCheck('contract-oracle-fault-scenarios', 'fail',
                  `payment_fault_scenarios_json references unknown oracle(s): ${unknown.join(', ')}`)
                : sourceCheck('contract-oracle-fault-scenarios', 'pass',
                  `${Object.keys(scenarios).length} fault scenarios map to known oracle names`));
            } catch (error) {
              checks.push(sourceCheck('contract-oracle-fault-scenarios', 'fail',
                `payment_fault_scenarios_json is not valid JSON: ${error.message}`));
            }
          }
        }
      } catch (error) {
        checks.push(sourceCheck('contract-oracle-sql-render', 'fail', `oracle render failed: ${error.message}`));
      }
    } else {
      checks.push(sourceCheck('contract-oracle-sql-render', 'skip', 'runner collect.js oracle renderer unavailable'));
    }

    // Invariants SQL: named canonical counters, never positional-only.
    const invariantsFile = join(adapterDir, 'invariants.sql');
    if (!existsSync(invariantsFile)) {
      checks.push(sourceCheck('contract-invariants', 'warn', 'adapters/<platform>/invariants.sql is missing'));
    } else {
      const sql = readFileSync(invariantsFile, 'utf8');
      const names = ['negative_stock', 'oversold_orders', 'duplicate_captures', 'coupon_reuse', 'deadlocks'];
      const missing = names.filter((name) => !sql.includes(name));
      const namedShape = /metric\s*\|\s*value|\|\s*value|AS\s+metric|@invariant/i.test(sql);
      checks.push(missing.length
        ? sourceCheck('contract-invariants', 'fail', `invariants.sql lacks canonical metric(s): ${missing.join(', ')}`)
        : sourceCheck('contract-invariants', 'pass',
          namedShape ? 'invariants.sql declares the canonical named metrics' : 'canonical metric names present (check row shape live)'));
    }
  } else {
    for (const id of ['contract-reset-seed-hooks', 'contract-oracle-sql-render', 'contract-invariants']) {
      checks.push(sourceCheck(id, 'skip', 'adapter directory not provided'));
    }
  }
  return checks;
}

/* ------------------------------------------------------------------------- */
/* Mock transport                                                            */
/* ------------------------------------------------------------------------- */

function mockHeaders(extra = {}) {
  const map = {
    'content-type': 'application/json',
    nonce: 'mock-nonce',
    'cart-token': 'mock-cart-token',
    ...Object.fromEntries(Object.entries(extra).map(([key, value]) => [key.toLowerCase(), value])),
  };
  return {
    ...map,
    get: (name) => map[String(name).toLowerCase()] ?? null,
    getSetCookie: () => [],
  };
}

export function mockResponse(body, { status = 200, headers = {} } = {}) {
  const text = typeof body === 'string' ? body : JSON.stringify(body ?? {});
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: mockHeaders(headers),
    text: async () => text,
    json: async () => JSON.parse(text),
    url: '',
  };
}

function topLevelGraphqlFields(queryText) {
  const text = String(queryText || '');
  const start = text.indexOf('{');
  if (start === -1) return [];
  const fields = [];
  let depth = 0;
  let index = start;
  while (index < text.length) {
    const char = text[index];
    if (char === '"') {
      index += 1;
      while (index < text.length && text[index] !== '"') index += text[index] === '\\' ? 2 : 1;
    } else if (char === '{') {
      depth += 1;
    } else if (char === '}') {
      depth -= 1;
      if (depth === 0) break;
    } else if (depth === 1 && /[A-Za-z_]/.test(char)) {
      let end = index;
      while (end < text.length && /[A-Za-z0-9_]/.test(text[end])) end += 1;
      const name = text.slice(index, end);
      const rest = text.slice(end).trimStart();
      if (!rest.startsWith(':')) fields.push(name);
      index = end - 1;
    }
    index += 1;
  }
  return [...new Set(fields)];
}

function genericEntity(field) {
  const errors = [];
  const checkout = { id: 'mock-checkout', token: 'mock-checkout-token', email: 'mock@example.invalid', lines: [], shippingMethods: [], totalPrice: { gross: { amount: 0, currency: 'USD' } }, discount: null, voucherCode: null };
  const entity = {
    id: `mock-${field}-1`,
    pk: 1,
    name: `Mock ${field}`,
    slug: `mock-${field}`,
    number: '1',
    errors,
    count: 0,
    totalCount: 0,
    edges: [],
    nodes: [],
    results: [],
    items: [],
    pageInfo: { hasNextPage: false, endCursor: null, startCursor: null },
    token: 'mock-token',
    refreshToken: 'mock-refresh',
    csrfToken: null,
    tokenCreate: { token: 'mock-token', refreshToken: 'mock-refresh', csrfToken: null, user: { id: 'mock-user', email: 'mock@example.invalid', isStaff: true }, errors },
    tokenRefresh: { token: 'mock-token' },
    user: { id: 'mock-user', email: 'mock@example.invalid', isStaff: true, addresses: [], firstName: 'Mock', lastName: 'User' },
    me: { id: 'mock-user', email: 'mock@example.invalid', addresses: [] },
    checkout,
    order: { id: 'mock-order-1', number: '1', status: 'processing', chargeStatus: 'CAPTURED', total: { gross: { amount: 0, currency: 'USD' } }, lines: [], transactions: [], user: { id: 'mock-user' } },
    channel: { id: 'mock-channel', slug: 'bench', isActive: true, warehouses: [], taxConfiguration: { id: 'mock-tax' }, paymentSettings: {}, orderSettings: {} },
    shop: { name: 'Mock', channelCurrencies: ['USD'], channel: { id: 'mock-channel', slug: 'bench', isActive: true, warehouses: [], taxConfiguration: { id: 'mock-tax' }, paymentSettings: {}, orderSettings: {} } },
    warehouse: { id: 'mock-warehouse', slug: 'bench-warehouse', name: 'Mock' },
    shippingZone: { id: 'mock-zone', shippingMethods: [] },
    shippingMethod: { id: 'mock-shipping', name: 'Mock', price: { amount: 0, currency: 'USD' } },
    taxClass: { id: 'mock-tax-class', name: 'Mock' },
    product: { id: 'mock-product-1', name: 'Mock Product', slug: 'mock-product', category: null, defaultVariant: { id: 'mock-variant-1', sku: 'MOCK' }, variants: [], media: [], pricing: { priceRange: { start: { gross: { amount: 0, currency: 'USD' } }, stop: { gross: { amount: 0, currency: 'USD' } } } }, isAvailable: true },
    products: { totalCount: 0, pageInfo: { hasNextPage: false, endCursor: null }, edges: [] },
    customers: { totalCount: 0, pageInfo: { hasNextPage: false, endCursor: null }, edges: [] },
    orders: { totalCount: 0, pageInfo: { hasNextPage: false, endCursor: null }, edges: [] },
    checkouts: { pageInfo: { hasNextPage: false, endCursor: null }, edges: [] },
    vouchers: { totalCount: 0, pageInfo: { hasNextPage: false, endCursor: null }, edges: [] },
    channels: [],
    warehouses: { edges: [] },
    shippingZones: { edges: [] },
    taxClasses: { edges: [] },
    productTypes: { edges: [] },
    categories: { edges: [] },
    attributes: { edges: [] },
  };
  const mutationFields = [
    'checkoutCreate', 'checkoutCustomerAttach', 'checkoutLinesAdd', 'checkoutLinesUpdate', 'checkoutLinesDelete',
    'checkoutAddPromoCode', 'checkoutEmailUpdate', 'checkoutShippingAddress', 'checkoutBillingAddress',
    'checkoutDeliveryMethodUpdate', 'checkoutComplete', 'addressCreate', 'customerCreate', 'attributeCreate',
    'productTypeCreate', 'categoryCreate', 'createWarehouse', 'shippingZoneCreate', 'shippingPriceCreate',
    'shippingMethodChannelListingUpdate', 'taxClassCreate', 'taxConfigurationUpdate', 'taxCountryConfigurationUpdate',
    'channelCreate', 'channelUpdate', 'channelActivate', 'productBulkCreate', 'productMediaCreate', 'voucherCreate',
    'voucherChannelListingUpdate', 'orderBulkCreate', 'productUpdate', 'productDelete', 'productVariantUpdate',
    'orderConfirm', 'orderCancel', 'orderMarkAsPaid', 'stockBulkUpdate', 'updateMetadata', 'customerUpdate',
    'transactionCreate', 'accountRegister', 'requestPasswordReset', 'tokensDeactivateAll',
  ];
  for (const name of mutationFields) {
    entity[name] = {
      errors,
      id: 'mock-id',
      count: 0,
      results: [],
      order: { id: 'mock-order-1', number: '1' },
      product: { id: 'mock-product-1' },
      productVariant: { id: 'mock-variant-1' },
      checkout,
      user: { id: 'mock-user', email: 'mock@example.invalid' },
      media: { id: 'mock-media' },
      attribute: { id: 'mock-attribute' },
      productType: { id: 'mock-type' },
      category: { id: 'mock-category' },
      warehouse: { id: 'mock-warehouse' },
      shippingZone: { id: 'mock-zone' },
      shippingMethod: { id: 'mock-shipping' },
      taxClass: { id: 'mock-tax-class' },
      channel: { id: 'mock-channel', isActive: true },
      voucher: { id: 'mock-voucher' },
      transaction: { id: 'mock-tx' },
    };
  }
  return entity;
}

function restMock(method, path) {
  if (path === '/wp-json/' || path === '/wp-json') return { namespaces: ['wc/store', 'wc/store/v1', 'wc/v3'] };
  if (/login|emailpass/.test(path)) return { token: 'mock-token' };
  if (/customers\/me/.test(path)) return { customer: { id: 'mock-customer', addresses: [] } };
  if (/\/health/.test(path)) return {};
  if (/payment-collections/.test(path)) return { payment_collection: { id: 'mock-payment-collection' } };
  if (/\/complete/.test(path)) return { type: 'order', order: { id: 'mock-order-1' } };
  if (/carts/.test(path)) {
    return {
      cart: {
        id: 'mock-cart',
        items: [{ id: 'mock-line', variant_id: 'mock-variant', quantity: 1 }],
        shipping_rates: [{ package_id: 1, shipping_rates: [{ rate_id: 'mock-rate', name: 'Mock' }] }],
      },
    };
  }
  if (/products/.test(path)) return { products: [{ id: 'mock-product', variations: [], prices: {} }], data: [{ id: 'mock-product' }], meta: { current_page: 1, last_page: 1 } };
  if (/orders/.test(path)) {
    return {
      order: { id: 'mock-order-1', payment_collection: { payments: [{ id: 'mock-payment', provider_id: 'mock' }] } },
      data: [],
      records: [],
    };
  }
  if (/checkout/.test(path)) {
    return { order_id: 'mock-order-1', order_key: 'mock-key', status: 'processing', payment_result: { payment_status: 'success' }, redirect_url: '/checkout/order-received/1' };
  }
  return { data: [], message: 'ok', id: 'mock-id' };
}

/** Fetch-compatible mock transport. Never opens a socket. */
export function createMockFetch({ respond = null, calls = [] } = {}) {
  return async function mockFetch(url, init = {}) {
    const method = String(init.method || 'GET').toUpperCase();
    const path = (() => {
      try {
        return new URL(url).pathname;
      } catch {
        return String(url);
      }
    })();
    calls.push({ method, path, url: String(url), tags: init.tags || null });
    if (typeof respond === 'function') {
      const custom = await respond({ method, path, url, init });
      if (custom) return custom;
    }
    let payload;
    let body = init.body;
    if (typeof body === 'string') {
      try {
        body = JSON.parse(body);
      } catch {
        body = null;
      }
    }
    const gql = body && (body.query || body.mutation);
    if (gql) {
      const fields = topLevelGraphqlFields(gql);
      payload = { data: Object.fromEntries(fields.map((field) => [field, genericEntity(field)])) };
    } else {
      payload = restMock(method, path);
    }
    return mockResponse(payload);
  };
}

/** Build a ctx wired for mock mode. All bridges are deterministic fakes. */
export function createMockCtx({ platform = 'mock', adapter, fetchImpl = null, family = 'catalog_reads', state = {} } = {}) {
  const calls = [];
  const fetch = fetchImpl || createMockFetch({ calls });
  return buildCtx({
    env: {},
    target: { baseUrl: 'http://127.0.0.1:8080', nginx: true },
    dataset: CANONICAL_DATASET,
    adapter,
    run: { runId: 'conformance', platform, profile: 'oob', family, phase: 'conformance' },
    http: fetch,
    fetch,
    fixtures: {
      fixturesDir: 'fixtures',
      runFixture: async (name) => ({ mock: true, fixture: name }),
      execFile: async () => ({ stdout: '', stderr: '', exitCode: 0 }),
      exec: async () => ({ stdout: '', stderr: '', exitCode: 0 }),
    },
    db: {
      query: async () => [{ metric: 'negative_stock', value: 0 }],
      runSql: async () => [],
      sql: async () => [{ n: 0 }],
      readFile: async () => '',
      invariantsSql: 'SELECT 1',
      invariantsSqlPath: 'invariants.sql',
    },
    state: {
      publishableKey: 'mock-publishable-key',
      adminEmail: 'admin@example.invalid',
      adminPassword: 'mock-admin-password',
      regionId: 'mock-region',
      salesChannelId: 'mock-channel',
      cartId: 'mock-cart',
      customerEmail: 'mock@example.invalid',
      addresses: {},
      address: {
        first_name: 'Mock', last_name: 'Customer', address_1: '1 Mock Way', city: 'Mock', state: 'NY', postcode: '10001', country: 'US', email: 'mock@example.invalid', phone: '5555550100',
      },
      guestSession: {},
      adminSession: { token: 'mock-admin-token', type: 'admin' },
      productIds: ['mock-product-1'],
      hotProductIds: ['mock-hot-1'],
      customerIds: ['mock-customer-1'],
      orderIds: ['mock-order-1'],
      shippingMethodId: 'mock-shipping',
      addressId: 'mock-address',
      ...state,
    },
    logger: { debug() {}, info() {}, warn() {}, error() {}, log() {} },
  });
}

/* ------------------------------------------------------------------------- */
/* Checker                                                                   */
/* ------------------------------------------------------------------------- */

const EXERCISE_ARGS = {
  init: [],
  invariants: [],
  login: [{ user: { email: 'mock@example.invalid', password: 'mock' } }],
  catalogList: [null, {}],
  productDetail: [null, { productId: 'mock-product-1' }],
  search: [null, { query: 'mock' }],
};

/**
 * Run conformance checks.
 * @param {{platform:string, module:object, manifest?:object, source?:string,
 *          exercise?:boolean, mockAdapter?:object}} options
 */
export async function checkAdapter({
  platform, module: adapterModule = null, manifest = null, source = '', exercise = false, adapterDir = null,
}) {
  const normalized = adapterModule
    ? normalizeAdapterModule(adapterModule, platform)
    : normalizeAdapterModule(createMockAdapter({ platform: platform || 'mock' }), platform || 'mock');
  const resolvedPlatform = platform || normalized.platform;
  const sharedChecks = await checkSharedContract({
    platform: resolvedPlatform, normalized, manifest, source, adapterDir,
  });
  const checks = [
    ...checkCapabilities({ platform: resolvedPlatform, normalized, manifest }),
    ...checkRequiredOperations({ normalized, manifest }),
    ...checkSource({ source, normalized }),
    ...sharedChecks,
  ];

  const report = {
    platform: resolvedPlatform,
    adapter_version: normalized.version,
    mock: true,
    checks,
    operations: capabilitySummary({
      operations: normalized.operations,
      capabilities: normalizeManifest(manifest) || normalizeManifest(normalized.capabilities) || {},
    }),
    tagging: { total: 0, complete: true, missing: [] },
    exercised: [],
  };

  const directTransport = checks.some((entry) => entry.id === 'transport' && /^direct/.test(entry.detail));
  const globalFetch = checks.some((entry) => entry.id === 'transport' && /^global fetch/.test(entry.detail));
  const shouldExercise = exercise && !directTransport && !globalFetch;
  if (shouldExercise) {
    const handle = {
      platform: resolvedPlatform,
      version: normalized.version,
      operations: normalized.operations,
      capabilities: normalized.capabilities,
      invoke: async (operation, ctx, ...args) => normalized.operations[operation](ctx, ...args),
    };
    const ctx = createMockCtx({ platform: resolvedPlatform, adapter: handle });
    for (const [operation, args] of Object.entries(EXERCISE_ARGS)) {
      const impl = normalized.operations[operation];
      if (typeof impl !== 'function') continue;
      let error = null;
      try {
        await impl(ctx, ...args);
      } catch (caught) {
        error = caught;
      }
      const classified = classifyError(error, { operation });
      report.exercised.push({
        operation,
        outcome: classified.outcome,
        expected: classified.expected,
        message: classified.message,
      });
    }
    report.tagging = taggingReport(ctx.requests);
    if (report.tagging.total > 0 && !report.tagging.complete) {
      checks.push(check('http-tagging', 'fail', `untagged requests: ${report.tagging.missing.length}`));
    } else if (report.tagging.total > 0) {
      checks.push(check('http-tagging', 'pass', `${report.tagging.total} requests tagged`));
    } else {
      checks.push(check('http-tagging', 'skip', 'adapter made no HTTP requests during the safe exercise'));
    }
  } else {
    checks.push(check('mock-exercise', 'skip', exercise ? 'transport cannot be mocked' : 'mock exercise not requested'));
  }

  const counts = checks.reduce((acc, entry) => {
    acc[entry.status] = (acc[entry.status] || 0) + 1;
    return acc;
  }, {});
  report.summary = counts;
  report.ok = !checks.some((entry) => entry.status === 'fail');
  return report;
}
