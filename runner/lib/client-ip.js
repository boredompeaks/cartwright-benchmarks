'use strict';

/**
 * Benchmark-only per-VU client-IP forwarding for the adapter driver.
 *
 * The k6 harness assigns a deterministic, non-routable address to every VU and
 * sends it as X-Forwarded-For on the driver POST. The driver then makes the real
 * adapter HTTP requests, so without this module the origin would see only the
 * driver's one address. While a dispatch runs, this module adds the same
 * X-Forwarded-For (and optional X-Real-IP) to outgoing node:http(s) and fetch
 * calls, unless the adapter already set that header.
 *
 * It is opt-in (`BENCH_SIMULATE_CLIENT_IPS=1`), never installed for normal runs,
 * and must never be used for UAT or production: it deliberately trusts a
 * caller-supplied forwarding header.
 */

const http = require('node:http');
const https = require('node:https');
const { AsyncLocalStorage } = require('node:async_hooks');

const PATCH_MARK = Symbol.for('commerce-bench.client-ip.patched');
const storage = new AsyncLocalStorage();

function enabledFromEnv(env = process.env) {
  return /^(1|true|yes|on)$/i.test(String(env.BENCH_SIMULATE_CLIENT_IPS || '').trim());
}

function headersToObject(headers) {
  if (!headers) return {};
  if (Array.isArray(headers)) {
    const out = {};
    if (headers.length && headers.every((value) => typeof value === 'string')) {
      for (let i = 0; i + 1 < headers.length; i += 2) out[headers[i]] = headers[i + 1];
    } else {
      for (const pair of headers) {
        if (Array.isArray(pair) && pair.length >= 2) out[pair[0]] = pair[1];
      }
    }
    return out;
  }
  if (typeof headers.entries === 'function' && typeof headers.get === 'function') {
    const out = {};
    for (const [key, value] of headers.entries()) out[key] = value;
    return out;
  }
  return { ...headers };
}

function hasHeader(headers, name) {
  const lower = name.toLowerCase();
  return Object.keys(headers).some((key) => key.toLowerCase() === lower);
}

/** Merge forwarding headers into a header bag without overwriting the caller's. */
function withForwardedHeaders(headers, context) {
  const next = headersToObject(headers);
  if (!context) return next;
  if (context.xff && !hasHeader(next, 'x-forwarded-for')) next['X-Forwarded-For'] = context.xff;
  if (context.realIp && !hasHeader(next, 'x-real-ip')) next['X-Real-IP'] = context.realIp;
  return next;
}

function patchRequestMethod(mod, methodName) {
  const original = mod[methodName];
  if (typeof original !== 'function' || original[PATCH_MARK]) return original;
  function patched(...args) {
    const context = storage.getStore();
    if (context && (context.xff || context.realIp)) {
      const first = args[0];
      if (typeof first === 'string' || first instanceof URL) {
        const second = args[1];
        if (second && typeof second === 'object' && typeof second !== 'function') {
          args[1] = { ...second, headers: withForwardedHeaders(second.headers, context) };
        } else {
          args.splice(1, 0, { headers: withForwardedHeaders({}, context) });
        }
      } else if (first && typeof first === 'object') {
        args[0] = { ...first, headers: withForwardedHeaders(first.headers, context) };
      }
    }
    return original.apply(this, args);
  }
  patched[PATCH_MARK] = true;
  patched.__original = original;
  mod[methodName] = patched;
  return patched;
}

function patchFetch(scope) {
  if (!scope || typeof scope.fetch !== 'function' || scope.fetch[PATCH_MARK]) return;
  const original = scope.fetch;
  function patched(input, init) {
    const context = storage.getStore();
    if (!context || (!context.xff && !context.realIp)) return original(input, init);
    const requestInit = init ? { ...init } : {};
    let baseHeaders;
    if (requestInit.headers !== undefined) baseHeaders = requestInit.headers;
    else if (input && typeof input === 'object' && input.headers) baseHeaders = input.headers;
    requestInit.headers = withForwardedHeaders(baseHeaders, context);
    return original(input, requestInit);
  }
  patched[PATCH_MARK] = true;
  patched.__original = original;
  scope.fetch = patched;
}

let installed = null;

/**
 * Install the forwarding patches once. Returns { enabled, uninstall() }.
 * With the flag off nothing is patched and outgoing traffic is unchanged.
 */
function installClientIpForwarding({ env = process.env, scope = globalThis } = {}) {
  if (!enabledFromEnv(env)) return { enabled: false, uninstall() {} };
  if (!installed) {
    const patched = [];
    for (const [mod, name] of [[http, 'request'], [http, 'get'], [https, 'request'], [https, 'get']]) {
      const fn = patchRequestMethod(mod, name);
      if (fn && fn[PATCH_MARK]) patched.push({ mod, name });
    }
    patchFetch(scope);
    installed = {
      patched,
      fetchScope: scope,
      fetchPatched: Boolean(scope && scope.fetch && scope.fetch[PATCH_MARK]),
    };
  }
  return {
    enabled: true,
    storage,
    uninstall() {
      if (!installed) return;
      for (const { mod, name } of installed.patched) {
        if (mod[name] && mod[name][PATCH_MARK]) mod[name] = mod[name].__original;
      }
      if (installed.fetchPatched && installed.fetchScope.fetch && installed.fetchScope.fetch[PATCH_MARK]) {
        installed.fetchScope.fetch = installed.fetchScope.fetch.__original;
      }
      installed = null;
    },
  };
}

/** Run one dispatch with the forwarding context its VU supplied. */
function runWithClientIp(context, fn) {
  if (!context || (!context.xff && !context.realIp)) return fn();
  return storage.run(context, fn);
}

/** Read the forwarding headers the k6 harness attached to the driver POST. */
function clientIpContextFromRequest(req) {
  const headers = req && req.headers ? req.headers : {};
  const xff = headers['x-forwarded-for'];
  const realIp = headers['x-real-ip'];
  if (!xff && !realIp) return null;
  return {
    xff: xff === undefined ? '' : String(xff),
    realIp: realIp === undefined ? '' : String(realIp),
  };
}

module.exports = {
  enabledFromEnv,
  headersToObject,
  withForwardedHeaders,
  installClientIpForwarding,
  runWithClientIp,
  clientIpContextFromRequest,
  clientIpStorage: storage,
};
