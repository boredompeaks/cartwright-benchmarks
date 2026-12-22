/**
 * Metric contract.
 *
 * The registry interface is deliberately tiny so the same recording code runs
 * under k6 (k6/metrics objects) and under Node tests (in-memory aggregation):
 *
 *   registry.trend(name, value, tags)
 *   registry.counter(name, value, tags)
 *   registry.rate(name, value, tags)   // value 0 or 1
 *   registry.gauge(name, value, tags)
 *
 * Names are stable; the operation/family/outcome dimensions live in tags.
 */

import { summarize } from './stats.js';
import { OUTCOMES, isUnexpected, classifyHttpStatus } from './classify.js';

/**
 * Aggregate platform HTTP status counts with the same classification rules
 * used for errors (classify.js). `unexpected_rate` is the topology-independent
 * failure signal: driver mode replays platform statuses into the same counts
 * that direct mode records, and plain 4xx expected negatives never count as a
 * failure. Raw k6 http_req_failed is a different metric and is not this value.
 */
export function summarizeHttpStatuses(statusCounts = {}) {
  const out = {
    total: 0,
    ok: 0,
    expected_negative: 0,
    rate_limited: 0,
    auth_error: 0,
    timeout: 0,
    server_error: 0,
    unexpected: 0,
    unexpected_rate: null,
  };
  for (const [status, rawCount] of Object.entries(statusCounts || {})) {
    const count = Number(rawCount);
    if (!Number.isFinite(count) || count < 0) continue;
    out.total += count;
    const outcome = classifyHttpStatus(status);
    if (outcome === OUTCOMES.OK) out.ok += count;
    else if (outcome === OUTCOMES.EXPECTED_NEGATIVE) out.expected_negative += count;
    else {
      if (outcome === OUTCOMES.RATE_LIMITED) out.rate_limited += count;
      else if (outcome === OUTCOMES.AUTH_ERROR) out.auth_error += count;
      else if (outcome === OUTCOMES.TIMEOUT) out.timeout += count;
      if (Number(status) >= 500) out.server_error += count;
      if (isUnexpected(outcome)) out.unexpected += count;
    }
  }
  if (out.total > 0) out.unexpected_rate = out.unexpected / out.total;
  return out;
}

export const METRIC_NAMES = Object.freeze({
  OP_DURATION: 'bench_op_duration_ms',
  OP_OUTCOME: 'bench_op_outcome',
  FAMILY_DURATION: 'bench_family_duration_ms',
  FAMILY_OUTCOME: 'bench_family_outcome',
  ITERATION: 'bench_iteration',
  HTTP_STATUS: 'bench_http_status',
  // Untagged (scalar) quality rates so the k6 summary export has top-level
  // values, not only per-family submetrics:
  //   bench_http_unexpected_rate = share of bench_http_status whose
  //     classifyHttpStatus outcome is unexpected (expected-negative 4xx
  //     excluded; auth/429/timeout/5xx included)
  //   bench_rate_limited_429_rate = share of bench_http_status that is 429
  HTTP_UNEXPECTED_RATE: 'bench_http_unexpected_rate',
  RATE_LIMITED_429_RATE: 'bench_rate_limited_429_rate',
  UNEXPECTED_ERROR_RATE: 'bench_unexpected_error_rate',
  HTTP_5XX_RATE: 'bench_http_5xx_rate',
  ORDERS_COMPLETED: 'bench_orders_completed',
  THINK_TIME: 'bench_think_time_ms',
  SCHEDULE_RPS: 'bench_schedule_rps',
  ADAPTER_RETRY: 'bench_adapter_retry',
  // Journey/session model. Every dimension is a bounded enum or a canonical
  // operation name: never an order id, product id or other unbounded value.
  SESSION_STARTED: 'bench_session_started',
  SESSION_COMPLETED: 'bench_session_completed',
  SESSION_ABANDONED: 'bench_session_abandoned',
  JOURNEY_OUTCOME: 'bench_journey_outcome',
  FUNNEL_STAGE: 'bench_funnel_stage',
  STEP_DURATION: 'bench_step_duration_ms',
  STEP_OUTCOME: 'bench_step_outcome',
  JOURNEY_CONCURRENCY: 'bench_journey_concurrency',
  ARRIVAL_LAG: 'bench_arrival_lag_ms',
  CORRECTED_DURATION: 'bench_corrected_duration_ms',
  // Dedicated sample counter for the corrected-duration Trend. k6 Trend
  // summaries do not carry a `count`, so arrival correction reads the sample
  // count from this counter (or bench_iteration as a fallback).
  CORRECTED_SAMPLES: 'bench_corrected_samples',
  SCHEDULE_DEFICIT: 'bench_schedule_deficit',
});

/** Bounded funnel stages, in shopper order. */
export const FUNNEL_STAGES = Object.freeze([
  'browse', 'product', 'cart', 'auth', 'checkout', 'payment', 'order', 'admin', 'other',
]);

/**
 * Canonical funnel stage for a canonical operation (bounded tag value).
 * Shared by the harness journey runtime and session-abandon accounting so the
 * funnel summary can attribute abandons to the stage where they happened.
 */
export function funnelStageForOperation(operation) {
  switch (operation) {
    case 'catalogList':
    case 'search':
      return 'browse';
    case 'productDetail':
      return 'product';
    case 'cartAdd':
    case 'cartUpdate':
    case 'cartRemove':
    case 'couponApply':
      return 'cart';
    case 'login':
    case 'logout':
    case 'refresh':
    case 'register':
    case 'forgotPassword':
      return 'auth';
    case 'checkout':
      return 'checkout';
    case 'pay':
      return 'payment';
    case 'orderRead':
      return 'order';
    case 'adminRead':
    case 'adminMutate':
      return 'admin';
    default:
      return 'other';
  }
}

export const JOURNEY_OUTCOMES = Object.freeze({
  COMPLETED: 'completed',
  ABANDONED: 'abandoned',
  FAILED: 'failed',
  GUEST_CHECKOUT_UNSUPPORTED: 'guest_checkout_unsupported',
});

const KNOWN_ABANDON_REASONS = new Set([
  'abandoned', 'step_failed', 'capability_gap', 'guest_checkout_unsupported',
  'max_steps', 'cart_abandoned', 'checkout_abandoned', 'payment_failed',
]);

function bounded(value, allowed, fallback = 'other') {
  const text = String(value ?? '');
  return allowed.has(text) ? text : fallback;
}

function journeyTags({ platform, phase, journey }) {
  return { platform: platform || 'unknown', phase: phase || 'unknown', journey: journey || 'unspecified' };
}

/** One session entered the model. */
export function recordSessionStarted(registry, { platform, phase, journey, audience = 'any' }) {
  registry.counter(METRIC_NAMES.SESSION_STARTED, 1, {
    ...journeyTags({ platform, phase, journey }),
    audience: bounded(audience, new Set(['any', 'guest', 'customer', 'staff'])),
  });
}

/** One session reached the end of its journey. */
export function recordSessionCompleted(registry, { platform, phase, journey, outcome = JOURNEY_OUTCOMES.COMPLETED }) {
  const tags = journeyTags({ platform, phase, journey });
  registry.counter(METRIC_NAMES.SESSION_COMPLETED, 1, { ...tags, outcome });
  registry.counter(METRIC_NAMES.JOURNEY_OUTCOME, 1, { ...tags, outcome });
}

/** One session stopped early. `atOperation` is a canonical operation name. */
export function recordSessionAbandoned(registry, {
  platform, phase, journey, reason = 'abandoned', atOperation = 'none', stage = null,
}) {
  const tags = journeyTags({ platform, phase, journey });
  const boundedReason = bounded(reason, KNOWN_ABANDON_REASONS);
  const boundedStage = bounded(
    stage || funnelStageForOperation(atOperation),
    new Set(FUNNEL_STAGES),
  );
  registry.counter(METRIC_NAMES.SESSION_ABANDONED, 1, { ...tags, reason: boundedReason });
  registry.counter(METRIC_NAMES.JOURNEY_OUTCOME, 1, {
    ...tags, outcome: JOURNEY_OUTCOMES.ABANDONED, reason: boundedReason,
  });
  // `kind: abandoned` distinguishes the abandon event from a reached-stage
  // event in the same FUNNEL_STAGE metric name.
  registry.counter(METRIC_NAMES.FUNNEL_STAGE, 1, {
    ...tags, stage: boundedStage, kind: 'abandoned', abandoned_at: atOperation || 'none',
  });
}

/** A shopper reached one funnel stage. */
export function recordFunnelStage(registry, { platform, phase, journey, stage }) {
  registry.counter(METRIC_NAMES.FUNNEL_STAGE, 1, {
    ...journeyTags({ platform, phase, journey }),
    stage: bounded(stage, new Set(FUNNEL_STAGES)),
    kind: 'reached',
  });
}

/** One journey step: its duration and classified outcome. */
export function recordJourneyStep(registry, {
  platform, phase, journey, operation, durationMs, outcome,
}) {
  const tags = journeyTags({ platform, phase, journey });
  const operationTag = operation || 'unspecified';
  registry.trend(METRIC_NAMES.STEP_DURATION, Math.max(0, Number(durationMs) || 0), { ...tags, operation: operationTag });
  registry.counter(METRIC_NAMES.STEP_OUTCOME, 1, { ...tags, operation: operationTag, outcome: outcome || 'unknown' });
}

/** Instantaneous number of active sessions for one journey. */
export function recordJourneyConcurrency(registry, { platform, phase, journey, value }) {
  registry.gauge(METRIC_NAMES.JOURNEY_CONCURRENCY, Math.max(0, Number(value) || 0), journeyTags({ platform, phase, journey }));
}

/**
 * Families that describe setup/meta/lifecycle/platform initialization rather
 * than measured workload. Adapters have historically used every one of these
 * names for their `init` probes, so all of them are treated as setup traffic.
 */
export const SETUP_FAMILIES = Object.freeze(['setup', 'meta', 'lifecycle', 'platform']);

export function isSetupFamily(family) {
  return SETUP_FAMILIES.includes(String(family));
}

/**
 * A dispatch is skipped (N/A) when it did no measurable workload: a capability
 * gap, or an expected negative that failed before issuing any HTTP request.
 */
export function isSkippedOutcome(outcome, { httpRequests, preHttp = false } = {}) {
  if (outcome === OUTCOMES.CAPABILITY_GAP) return true;
  if (outcome === OUTCOMES.EXPECTED_NEGATIVE && (preHttp || httpRequests === 0)) return true;
  return false;
}

function keyOf(name, tags) {
  return `${name}${JSON.stringify(Object.entries(tags || {}).sort())}`;
}

/** In-memory registry used by Node tests, the collector and the conformance CLI. */
export function createMemoryRegistry({ maxSamplesPerKey = 100000 } = {}) {
  const trends = new Map();
  const counters = new Map();
  const rates = new Map();
  const gauges = new Map();
  const bump = (map, name, tags, value, merge) => {
    const key = keyOf(name, tags);
    const entry = map.get(key) || { name, tags: { ...tags }, values: [], count: 0, sum: 0, last: 0 };
    merge(entry, value);
    map.set(key, entry);
  };
  const registry = {
    trend(name, value, tags = {}) {
      bump(trends, name, tags, value, (entry, sample) => {
        if (entry.values.length < maxSamplesPerKey) entry.values.push(sample);
        entry.count += 1;
        entry.sum += sample;
      });
    },
    counter(name, value = 1, tags = {}) {
      bump(counters, name, tags, value, (entry, sample) => {
        entry.count += sample;
      });
    },
    rate(name, value, tags = {}) {
      bump(rates, name, tags, value ? 1 : 0, (entry, sample) => {
        entry.count += 1;
        entry.sum += sample;
      });
    },
    gauge(name, value, tags = {}) {
      bump(gauges, name, tags, value, (entry, sample) => {
        entry.last = sample;
      });
    },
    snapshot() {
      const serialize = (map, transform) => Object.fromEntries(
        [...map.entries()].map(([key, entry]) => [key, transform(entry)]),
      );
      return {
        trends: serialize(trends, (entry) => ({ name: entry.name, tags: entry.tags, ...summarize(entry.values), samples: entry.values.length })),
        counters: serialize(counters, (entry) => ({ name: entry.name, tags: entry.tags, count: entry.count })),
        rates: serialize(rates, (entry) => ({ name: entry.name, tags: entry.tags, count: entry.count, ones: entry.sum, rate: entry.count ? entry.sum / entry.count : 0 })),
        gauges: serialize(gauges, (entry) => ({ name: entry.name, tags: entry.tags, value: entry.last })),
      };
    },
  };
  return registry;
}

/**
 * Record one dispatched operation into any registry.
 *
 * Capability gaps and pre-HTTP expected negatives are recorded only in the
 * operation-level outcome (tagged `skipped=true`), never in the family
 * duration/outcome/iteration trends. Otherwise a platform that does no work
 * would contribute near-zero durations and improve its family p95.
 */
export function recordOperation(registry, {
  platform, phase = 'combined', family, operation, route = '', step = 'request', durationMs, outcome,
  httpRequests, preHttp, skipped,
}) {
  const setup = isSetupFamily(family);
  const isSkipped = setup || (skipped === undefined
    ? isSkippedOutcome(outcome, { httpRequests, preHttp })
    : Boolean(skipped));
  const tags = { platform, phase, family: family || 'unspecified', operation: operation || 'unspecified', route: route || '', step: step || 'request' };
  registry.trend(METRIC_NAMES.OP_DURATION, Math.max(0, Number(durationMs) || 0), tags);
  registry.counter(METRIC_NAMES.OP_OUTCOME, 1, {
    ...tags,
    outcome,
    ...(isSkipped ? { skipped: 'true', status: 'N/A' } : {}),
  });
  if (isSkipped) return tags;
  registry.trend(METRIC_NAMES.FAMILY_DURATION, Math.max(0, Number(durationMs) || 0), {
    platform, phase, family: tags.family,
  });
  registry.counter(METRIC_NAMES.FAMILY_OUTCOME, 1, { platform, phase, family: tags.family, outcome });
  registry.rate(METRIC_NAMES.UNEXPECTED_ERROR_RATE, isUnexpected(outcome) ? 1 : 0, {
    platform, phase, family: tags.family,
  });
  registry.counter(METRIC_NAMES.ITERATION, 1, { platform, phase, family: tags.family });
  return tags;
}

/**
 * Scalar HTTP quality rates, emitted with no tags so the k6 summary export
 * carries one top-level value per run (tagged per-family values stay on the
 * existing metrics). Called for every recorded platform status, so both the
 * direct k6 bridge and driver-replayed adapter statuses contribute.
 */
export function recordHttpScalarRates(registry, status) {
  const outcome = classifyHttpStatus(status);
  registry.rate(METRIC_NAMES.HTTP_UNEXPECTED_RATE, isUnexpected(outcome) ? 1 : 0);
  registry.rate(METRIC_NAMES.RATE_LIMITED_429_RATE, Number(status) === 429 ? 1 : 0);
}

export function recordHttpStatus(registry, { platform, phase, family, operation, route, status }) {
  // Setup/meta/lifecycle/platform init traffic is not workload and must not
  // feed the status counts used by the 5xx SLO.
  if (isSetupFamily(family)) return;
  registry.counter(METRIC_NAMES.HTTP_STATUS, 1, {
    platform, phase, family, operation, route, status: String(status),
  });
  registry.rate(METRIC_NAMES.HTTP_5XX_RATE, Number(status) >= 500 ? 1 : 0, { platform, phase, family });
  recordHttpScalarRates(registry, status);
}

/**
 * Feed adapter HTTP statuses observed behind the runner driver into the same
 * status/5xx metrics the k6 HTTP bridge uses. In driver mode the driver POST is
 * the only request k6 sees, so without this the platform's own 5xx responses
 * would be invisible to the SLO.
 */
export function recordAdapterHttpStatuses(registry, { platform, phase, family, operation, route, statuses = [] }) {
  for (const status of Array.isArray(statuses) ? statuses : []) {
    const number = Number(status);
    if (!Number.isFinite(number)) continue;
    recordHttpStatus(registry, { platform, phase, family, operation, route, status: number });
  }
}

/** Record the uniform auth retry policy the driver applied to a dispatch. */
export function recordAdapterRetry(registry, { platform, phase, family, operation, retry = {} }) {
  registry.counter(METRIC_NAMES.ADAPTER_RETRY, 1, {
    platform,
    phase,
    family: family || 'unspecified',
    operation: operation || 'unspecified',
    policy: retry.policy || 'none',
    attempts: String(retry.attempts ?? 1),
    refreshed: String(Boolean(retry.refreshed)),
  });
}

export function recordThinkTime(registry, { platform, phase, thinkTimeMs }) {
  registry.trend(METRIC_NAMES.THINK_TIME, thinkTimeMs, { platform, phase });
}

export function recordOrderCompleted(registry, { platform, phase, family, idSource = 'unspecified' }) {
  registry.counter(METRIC_NAMES.ORDERS_COMPLETED, 1, {
    platform, phase, family, id_source: idSource || 'unspecified',
  });
}

/** Order handle carried by a dispatch record (checkout creates one, pay may echo it). */
export function orderIdFromRecord(record) {
  const result = record?.result;
  if (!result || typeof result !== 'object') return null;
  const has = (value) => value !== undefined && value !== null && value !== '';
  if (has(result.orderId)) return result.orderId;
  if (has(result.order_id)) return result.order_id;
  if (result.order && has(result.order.id)) return result.order.id;
  // session.js treats a checkout result's top-level id as the created order.
  if (record?.operation === 'checkout' && has(result.id)) return result.id;
  return null;
}

// Recent order ids are only a retry guard for a replayed record. Pairing of
// checkout -> pay uses `pendingOrder` on VU state, so the ring size never
// bounds how many distinct orders can be counted in a soak.
const MAX_RECENT_ORDER_KEYS = 128;

function normalizeOrderKey(value) {
  if (value === undefined || value === null || value === '') return null;
  return String(value);
}

function rememberOrderId(state, id) {
  if (id === null) return;
  if (!Array.isArray(state.completedOrderKeys)) state.completedOrderKeys = [];
  if (!state.completedOrderKeys.includes(id)) {
    state.completedOrderKeys.push(id);
    if (state.completedOrderKeys.length > MAX_RECENT_ORDER_KEYS) state.completedOrderKeys.shift();
  }
}

/**
 * Count one completed order at most once per checkout -> pay chain.
 *
 * - A successful checkout always represents a new order event. If it returns
 *   an order id that id is remembered, so the following pay for the same order
 *   is not counted again. If no id is available the checkout is still counted
 *   once, tagged `id_source: 'missing'` so the summary can report how many
 *   completions are unverifiable rather than collapsing them or dropping them.
 * - A successful pay counts only when it is not the pay of an already-counted
 *   checkout. A pay with no preceding checkout is counted once (honestly
 *   tagged `missing` when it has no id).
 * - Distinct order ids always count separately; a long soak cannot evict the
 *   active order from dedupe state, because eviction only applies to the
 *   small retry-guard ring of historical ids.
 */
export function recordOrderCompletedOnce(registry, vuState, record, { platform, phase, family } = {}) {
  if (!record?.ok) return { counted: false, key: null, reason: 'not_ok', id_source: null };
  if (!['checkout', 'pay'].includes(record.operation)) {
    return { counted: false, key: null, reason: 'not_order_operation', id_source: null };
  }
  const state = vuState || {};
  const returnedId = normalizeOrderKey(orderIdFromRecord(record));
  const sessionId = normalizeOrderKey(state.orderId);
  const id = returnedId ?? sessionId ?? null;
  const idSource = returnedId ? 'result' : (sessionId ? 'session' : 'missing');

  if (record.operation === 'checkout') {
    // A new checkout starts a new order chain and supersedes any older one.
    if (id !== null && Array.isArray(state.completedOrderKeys) && state.completedOrderKeys.includes(id)) {
      state.pendingOrder = { id, counted: true, source: idSource };
      return { counted: false, key: id, reason: 'duplicate_order_id', id_source: idSource };
    }
    rememberOrderId(state, id);
    state.pendingOrder = { id, counted: true, source: idSource };
    recordOrderCompleted(registry, { platform, phase, family, idSource });
    return { counted: true, key: id, id_source: idSource };
  }

  // pay: belongs to the pending checkout when one was counted in this chain.
  const pending = state.pendingOrder;
  if (pending && pending.counted) {
    const sameOrder = (id !== null && pending.id === id)
      // Checkout had no id and pay supplies one: same order chain.
      || (pending.id === null && id !== null)
      // Neither side has an id: the pay follows the counted checkout.
      || (pending.id === null && id === null && pending.source === 'missing');
    if (sameOrder) {
      if (id !== null && pending.id === null) {
        // Adopt the id now known and guard against a later replay.
        pending.id = id;
        pending.source = idSource;
        if (Array.isArray(state.completedOrderKeys) && state.completedOrderKeys.includes(id)) {
          return { counted: false, key: id, reason: 'duplicate_order_id', id_source: idSource };
        }
        rememberOrderId(state, id);
      }
      return { counted: false, key: id ?? pending.id, reason: 'already_counted', id_source: pending.source };
    }
  }
  if (id !== null && Array.isArray(state.completedOrderKeys) && state.completedOrderKeys.includes(id)) {
    state.pendingOrder = { id, counted: true, source: idSource };
    return { counted: false, key: id, reason: 'duplicate_order_id', id_source: idSource };
  }
  rememberOrderId(state, id);
  state.pendingOrder = { id, counted: true, source: idSource };
  recordOrderCompleted(registry, { platform, phase, family, idSource });
  return { counted: true, key: id, id_source: idSource };
}

export function recordScheduleRps(registry, { platform, phase, second, rps }) {
  registry.gauge(METRIC_NAMES.SCHEDULE_RPS, rps, { platform, phase, second: String(second) });
}

/* ------------------------------------------------------------------------- */
/* Intended-arrival tracking and dropped-arrival correction                   */
/* ------------------------------------------------------------------------- */

/**
 * Per-second arrival index over the offered schedule. `rates` are arrivals
 * per second (the shaped envelope, including bursts/flash).
 */
export function buildArrivalIndex(rates = []) {
  const list = (Array.isArray(rates) ? rates : []).map((rate) => Math.max(0, Number(rate) || 0));
  const cumulative = new Array(list.length);
  let total = 0;
  for (let second = 0; second < list.length; second += 1) {
    total += list[second];
    cumulative[second] = total;
  }
  return { rates: list, cumulative, total };
}

/**
 * Intended start (ms, relative to `startMs`) of a 0-based arrival index.
 * Arrivals are spread uniformly inside each second, so the k-th arrival in a
 * second is intended at (k + 0.5) / rate.
 */
export function intendedArrivalMs(index, iteration, { startMs = 0 } = {}) {
  const rates = index?.rates || [];
  const cumulative = index?.cumulative || [];
  if (!rates.length || !(cumulative[cumulative.length - 1] > 0)) return startMs;
  const target = Math.max(1, Math.floor(Number(iteration) || 0) + 1);
  let low = 0;
  let high = cumulative.length - 1;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (cumulative[mid] < target) low = mid + 1;
    else high = mid;
  }
  const previous = low > 0 ? cumulative[low - 1] : 0;
  const rate = rates[low];
  if (!(rate > 0)) return startMs + low * 1000;
  const within = Math.min(rate, Math.max(0, target - previous));
  const offset = Math.max(0, Math.min(999.999, ((within - 0.5) / rate) * 1000));
  return startMs + low * 1000 + offset;
}

/** Queueing lag between the intended and the actual arrival (never negative). */
export function arrivalLagMs({ actualStartMs = 0, intendedStartMs = 0 } = {}) {
  return Math.max(0, (Number(actualStartMs) || 0) - (Number(intendedStartMs) || 0));
}

/** Client-observed latency from intended arrival to response. */
export function correctedDurationMs({ arrivalLagMs: lagMs = 0, durationMs = 0 } = {}) {
  return Math.max(0, Number(lagMs) || 0) + Math.max(0, Number(durationMs) || 0);
}

/** Offered minus started rate for one second, as a non-negative backlog. */
export function scheduleDeficit({ offeredRps = 0, startedRps = 0 } = {}) {
  return Math.max(0, (Number(offeredRps) || 0) - (Number(startedRps) || 0));
}

export function recordArrivalLag(registry, { platform, phase, lagMs }) {
  registry.trend(METRIC_NAMES.ARRIVAL_LAG, Math.max(0, Number(lagMs) || 0), { platform, phase });
}

export function recordCorrectedDuration(registry, {
  platform, phase, family, operation, lagMs, durationMs,
}) {
  registry.trend(METRIC_NAMES.CORRECTED_DURATION, correctedDurationMs({ arrivalLagMs: lagMs, durationMs }), {
    platform,
    phase,
    family: family || 'unspecified',
    operation: operation || 'unspecified',
  });
  // k6 Trend summaries expose percentiles/min/max/avg but no sample count;
  // this counter is the authoritative sample count for arrival correction.
  registry.counter(METRIC_NAMES.CORRECTED_SAMPLES, 1, {
    platform, phase, family: family || 'unspecified',
  });
}

export function recordScheduleDeficit(registry, { platform, phase, second, offeredRps, startedRps }) {
  registry.gauge(METRIC_NAMES.SCHEDULE_DEFICIT, scheduleDeficit({ offeredRps, startedRps }), {
    platform, phase, second: String(second),
  });
}

/**
 * Conservative dropped-arrival correction from an aggregated Trend summary.
 *
 * A dropped arrival produced no latency sample, so it cannot be ignored. With
 * N samples and D drops (T = N + D), appending D copies of the largest
 * observed corrected latency yields an upper bound:
 *
 *   corrected p = raw quantile at rank fraction p * T / N, capped by max
 *
 * Only the summary quantiles are available after the run, so the raw quantile
 * is itself bounded by the smallest known quantile at or above that fraction
 * (the quantile function is monotonic). Two labels are reported:
 *
 *   correctedMax        each drop imputed with the max observed latency
 *                       (the pessimistic upper bound)
 *   correctedWindowP95  each drop imputed with the window's raw p95/p99
 *                       (less pessimistic; still an upper bound)
 *
 * The raw numbers are always preserved, never replaced.
 */
export function correctDroppedArrivals({ raw = {}, dropped = 0 } = {}) {
  const count = Math.max(0, Number(raw.count) || 0);
  const drops = Math.max(0, Number(dropped) || 0);
  const total = count + drops;
  const fraction = total > 0 ? drops / total : 0;
  const finiteOrNull = (value) => {
    if (value === null || value === undefined || value === '') return null;
    const number = Number(value);
    return Number.isFinite(number) ? number : null;
  };
  const p95 = finiteOrNull(raw.p95);
  const p99 = finiteOrNull(raw.p99);
  const max = finiteOrNull(raw.max);
  const median = finiteOrNull(raw.p50 ?? raw.med);
  if (drops === 0) {
    return {
      available: true,
      dropped: drops,
      samples: count,
      total,
      fraction,
      raw: { p95, p99 },
      correctedMax: { p95, p99, method: 'identity' },
      correctedWindowP95: { p95, p99, method: 'identity' },
    };
  }
  if (count === 0) {
    // Arrivals were dropped but there are no latency samples to impute from.
    // Do not pretend the raw summary is a corrected identity: the corrected
    // p95 is unknown (null), not a passing value.
    return {
      available: false,
      dropped: drops,
      samples: 0,
      total,
      fraction,
      raw: { p95, p99 },
      correctedMax: { p95: null, p99: null, method: 'unavailable' },
      correctedWindowP95: { p95: null, p99: null, method: 'unavailable' },
    };
  }
  const known = [[0.5, median], [0.95, p95], [0.99, p99], [1, max]]
    .filter(([, value]) => Number.isFinite(value))
    .sort((a, b) => a[0] - b[0]);
  const upperBoundAt = (rankFraction) => {
    for (const [quantile, value] of known) {
      if (quantile >= rankFraction - 1e-12) return value;
    }
    return max;
  };
  const maxImputed = (p) => {
    const rawFraction = (p * total) / count;
    return rawFraction > 1 ? max : upperBoundAt(rawFraction);
  };
  const windowImputed = (p, rawPercentile) => {
    const rawFraction = (p * total) / count;
    return rawFraction > 1 ? rawPercentile : Math.min(rawPercentile, upperBoundAt(rawFraction));
  };
  return {
    available: true,
    dropped: drops,
    samples: count,
    total,
    fraction,
    raw: { p95, p99 },
    correctedMax: {
      p95: maxImputed(0.95),
      p99: maxImputed(0.99),
      method: 'max_observed_upper_bound',
    },
    correctedWindowP95: {
      p95: windowImputed(0.95, p95),
      p99: windowImputed(0.99, p99),
      method: 'window_p95_upper_bound',
    },
  };
}

export { OUTCOMES };
