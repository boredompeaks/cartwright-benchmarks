'use strict';

const http = require('node:http');
const { loadConfig, mergeConfig } = require('./config');
const { GatewayState, nowIso } = require('./store');
const {
  hashHex,
  sampleLatencyMs,
  faultFor,
  timeoutDelayMs,
  duplicateDelayMs,
} = require('./determinism');

const JSON_BODY_LIMIT = 1024 * 1024;

class HttpError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function sleep(ms) {
  if (!(ms > 0)) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function cloneResult(result) {
  return { status: result.status, body: structuredClone(result.body) };
}

function intentView(intent) {
  return {
    id: intent.id,
    status: intent.status,
    amount_minor: intent.amount_minor,
    currency: intent.currency,
    order_ref: intent.order_ref,
    idempotency_key: intent.idempotency_key,
    payment_id: intent.payment_id,
    payment_ref: intent.payment_ref,
    captured_amount_minor: intent.captured_amount_minor,
    refunded_amount_minor: intent.refunded_amount_minor,
    created_at: intent.created_at,
    updated_at: intent.updated_at,
  };
}

function routeKeyFor(pathname) {
  return pathname.replace(/^\/v1\/intents\/[^/]+/, '/v1/intents/:id');
}

function sendJson(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    'cache-control': 'no-store',
  });
  res.end(payload);
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > JSON_BODY_LIMIT) {
        reject(new HttpError(413, 'payload_too_large', 'request body exceeds 1 MiB'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new HttpError(400, 'invalid_json', 'request body is not valid JSON'));
      }
    });
    req.on('error', reject);
  });
}

function assertObject(body) {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    throw new HttpError(400, 'invalid_body', 'request body must be a JSON object');
  }
}

function idempotencyKey(req, body) {
  const header = req.headers['idempotency-key'];
  const fromHeader = Array.isArray(header) ? header[0] : header;
  if (typeof fromHeader === 'string' && fromHeader.trim()) return fromHeader.trim();
  if (body && typeof body.idempotency_key === 'string' && body.idempotency_key.trim()) {
    return body.idempotency_key.trim();
  }
  return null;
}

function requireIdempotencyKey(req, body) {
  const key = idempotencyKey(req, body);
  if (!key) {
    throw new HttpError(
      400,
      'missing_idempotency_key',
      'idempotency_key is required (body field or Idempotency-Key header)',
    );
  }
  return key;
}

function positiveInteger(value, field) {
  if (!Number.isInteger(value) || value <= 0) {
    throw new HttpError(400, `invalid_${field}`, `${field} must be a positive integer`);
  }
  return value;
}

function nonEmptyString(value, field) {
  if (typeof value !== 'string' || !value.trim()) {
    throw new HttpError(400, `invalid_${field}`, `${field} must be a non-empty string`);
  }
  return value.trim();
}

function createGateway(options = {}) {
  const env = options.env || process.env;
  let config = loadConfig(env);
  if (options.config) config = mergeConfig(config, options.config);
  const state = new GatewayState(config);

  async function applyLatency(orderRef, idemKey) {
    const key = `${orderRef || ''}|${idemKey || ''}`;
    await sleep(sampleLatencyMs(key, config.latency, config.latency.seed));
  }

  async function createIntent(req) {
    const body = await readJson(req);
    assertObject(body);
    const amount = positiveInteger(body.amount_minor, 'amount_minor');
    const currency = nonEmptyString(body.currency, 'currency').toUpperCase();
    const orderRef = nonEmptyString(body.order_ref, 'order_ref');
    const idem = requireIdempotencyKey(req, body);

    await applyLatency(orderRef, idem);

    const cacheKey = `create:${idem}`;
    const cached = state.idempotency.get(cacheKey);
    if (cached) {
      state.stats.idempotency_hits += 1;
      return cloneResult(cached);
    }

    const id = `pi_${hashHex('intent', orderRef, idem).slice(0, 24)}`;
    let intent = state.intents.get(id);
    if (!intent) {
      const timestamp = nowIso();
      intent = {
        id,
        status: 'requires_payment',
        amount_minor: amount,
        currency,
        order_ref: orderRef,
        idempotency_key: idem,
        payment_id: null,
        payment_ref: null,
        captured_amount_minor: 0,
        refunded_amount_minor: 0,
        confirm_attempts: 0,
        created_at: timestamp,
        updated_at: timestamp,
      };
      state.intents.set(id, intent);
      state.emit('intent.created', intent);
    }

    const result = { status: 201, body: intentView(intent) };
    state.idempotency.set(cacheKey, cloneResult(result));
    return result;
  }

  async function confirmIntent(req, id) {
    const intent = state.intents.get(id);
    if (!intent) throw new HttpError(404, 'intent_not_found', `unknown intent ${id}`);
    const body = await readJson(req);
    assertObject(body);
    const idem = requireIdempotencyKey(req, body);
    const paymentRef =
      typeof body.payment_ref === 'string' && body.payment_ref.trim()
        ? body.payment_ref.trim()
        : null;

    await applyLatency(intent.order_ref, idem);

    const cacheKey = `confirm:${id}:${idem}`;
    const cached = state.idempotency.get(cacheKey);
    if (cached) {
      state.stats.idempotency_hits += 1;
      return cloneResult(cached);
    }

    // Already captured (by another key): never create a second capture.
    if (intent.captured_amount_minor > 0) {
      const result = {
        status: 200,
        body: {
          id: intent.id,
          status: 'succeeded',
          payment_id: intent.payment_id,
          duplicate: true,
        },
      };
      state.idempotency.set(cacheKey, cloneResult(result));
      state.stats.idempotency_hits += 1;
      return result;
    }

    intent.confirm_attempts += 1;
    state.stats.confirm_attempts += 1;
    const fault = faultFor(intent.order_ref, intent.confirm_attempts, config.fault);

    if (fault) {
      state.stats.faults.scheduled += 1;
      state.stats.faults.by_class[fault] += 1;

      if (fault === 'http_500') {
        return {
          status: 500,
          body: {
            error: { code: 'injected_http_500', message: 'injected fault: http_500' },
          },
        };
      }
      if (fault === 'timeout_504') {
        await sleep(
          timeoutDelayMs(intent.order_ref, intent.confirm_attempts, config.timeout, config.fault.seed),
        );
        return {
          status: 504,
          body: {
            error: { code: 'injected_timeout_504', message: 'injected fault: timeout_504' },
          },
        };
      }
      // delayed_duplicate: the confirm itself succeeds, the duplicate arrives later.
    }

    intent.status = 'succeeded';
    intent.payment_id = `pay_${hashHex('payment', intent.order_ref, idem).slice(0, 24)}`;
    if (paymentRef) intent.payment_ref = paymentRef;
    intent.captured_amount_minor = intent.amount_minor;
    intent.updated_at = nowIso();
    state.stats.captures += 1;

    const captured = state.emit('payment.captured', intent, {
      amount_minor: intent.amount_minor,
    });

    const result = {
      status: 200,
      body: {
        id: intent.id,
        status: 'succeeded',
        payment_id: intent.payment_id,
        duplicate: false,
      },
    };
    state.idempotency.set(cacheKey, cloneResult(result));

    if (fault === 'delayed_duplicate') {
      const delay = duplicateDelayMs(
        intent.order_ref,
        intent.confirm_attempts,
        config.duplicate,
        config.fault.seed,
      );
      const timer = setTimeout(() => {
        state.timers.delete(timer);
        if (!state.intents.has(intent.id)) return;
        state.emit('payment.captured', intent, {
          duplicate_of: captured.event_id,
          delivery: 'duplicate',
        });
      }, delay);
      if (typeof timer.unref === 'function') timer.unref();
      state.timers.add(timer);
    }

    return result;
  }

  async function refundIntent(req, id) {
    const intent = state.intents.get(id);
    if (!intent) throw new HttpError(404, 'intent_not_found', `unknown intent ${id}`);
    const body = await readJson(req);
    assertObject(body);
    const amount = positiveInteger(body.amount_minor, 'amount_minor');
    const idem = requireIdempotencyKey(req, body);

    await applyLatency(intent.order_ref, idem);

    const cacheKey = `refund:${id}:${idem}`;
    const cached = state.idempotency.get(cacheKey);
    if (cached) {
      state.stats.idempotency_hits += 1;
      return cloneResult(cached);
    }

    if (intent.captured_amount_minor <= 0) {
      throw new HttpError(409, 'intent_not_captured', 'intent has no captured payment to refund');
    }
    const remaining = intent.captured_amount_minor - intent.refunded_amount_minor;
    if (amount > remaining) {
      throw new HttpError(
        400,
        'refund_exceeds_captured',
        `refund amount ${amount} exceeds refundable ${remaining}`,
      );
    }

    intent.refunded_amount_minor += amount;
    intent.status =
      intent.refunded_amount_minor >= intent.captured_amount_minor
        ? 'refunded'
        : 'partially_refunded';
    intent.updated_at = nowIso();

    const refundId = `re_${hashHex('refund', id, idem).slice(0, 24)}`;
    state.stats.refunds += 1;
    state.emit('payment.refunded', intent, {
      amount_minor: amount,
      refund_id: refundId,
    });

    const result = {
      status: 200,
      body: {
        id: intent.id,
        status: intent.status,
        refund_id: refundId,
        amount_minor: amount,
        duplicate: false,
      },
    };
    state.idempotency.set(cacheKey, cloneResult(result));
    return result;
  }

  async function getIntent(id) {
    const intent = state.intents.get(id);
    if (!intent) throw new HttpError(404, 'intent_not_found', `unknown intent ${id}`);
    await applyLatency(intent.order_ref, '');
    return { status: 200, body: intentView(intent) };
  }

  function listEvents(url) {
    const sinceRaw = url.searchParams.get('since');
    let since = 0;
    if (sinceRaw !== null) {
      const parsed = Number(sinceRaw);
      if (!Number.isInteger(parsed) || parsed < 0) {
        throw new HttpError(400, 'invalid_since', 'since must be a non-negative integer');
      }
      since = parsed;
    }
    return {
      status: 200,
      body: {
        events: state.events.filter((event) => event.seq > since),
        next_cursor: state.seq,
      },
    };
  }

  async function route(method, url, req) {
    const pathname = url.pathname;

    if (method === 'GET' && pathname === '/health') {
      return { status: 200, body: { status: 'ok' } };
    }
    if (method === 'POST' && pathname === '/v1/admin/reset') {
      state.reset();
      return { status: 200, body: { status: 'ok', reset_at: nowIso() } };
    }
    if (method === 'GET' && pathname === '/v1/stats') {
      return { status: 200, body: state.statsSummary() };
    }
    if (method === 'GET' && pathname === '/v1/events') {
      return listEvents(url);
    }
    if (method === 'POST' && pathname === '/v1/intents') {
      return createIntent(req);
    }

    const match = pathname.match(/^\/v1\/intents\/([^/]+)(?:\/(confirm|refund))?$/);
    if (match) {
      const id = decodeURIComponent(match[1]);
      const action = match[2];
      if (!action && method === 'GET') return getIntent(id);
      if (action === 'confirm' && method === 'POST') return confirmIntent(req, id);
      if (action === 'refund' && method === 'POST') return refundIntent(req, id);
    }

    throw new HttpError(404, 'not_found', `no route for ${method} ${pathname}`);
  }

  async function handleRequest(req, res) {
    const started = process.hrtime.bigint();
    const method = req.method || 'GET';
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    let result;
    try {
      result = await route(method, url, req);
    } catch (err) {
      if (err instanceof HttpError) {
        result = {
          status: err.status,
          body: { error: { code: err.code, message: err.message } },
        };
      } else {
        console.error('[mock-gateway]', err);
        result = {
          status: 500,
          body: { error: { code: 'internal_error', message: 'internal error' } },
        };
      }
    }

    const durationMs = Number(process.hrtime.bigint() - started) / 1e6;
    if (!(method === 'POST' && url.pathname === '/v1/admin/reset')) {
      state.recordRequest(method, routeKeyFor(url.pathname), result.status, durationMs);
    }
    sendJson(res, result.status, result.body);
  }

  const server = http.createServer((req, res) => {
    handleRequest(req, res).catch((err) => {
      console.error('[mock-gateway] unhandled', err);
      if (!res.headersSent) sendJson(res, 500, { error: { code: 'internal_error', message: 'internal error' } });
      else res.destroy();
    });
  });

  function close() {
    state.clearTimers();
    return new Promise((resolve) => {
      server.close(() => resolve());
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    });
  }

  return { server, state, config, close };
}

module.exports = { createGateway, HttpError };
