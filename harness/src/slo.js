/**
 * SLO, knee and failure detection (post hoc) - the single SLO implementation.
 *
 * The canonical SLO comes from matrix.yaml: p95 <= p95_ms, unexpected error
 * rate < unexpected_error_rate, zero sustained 5xx. Every step also needs a
 * complete set of mandatory signals before it can pass or be called a knee:
 *
 *   p95_ms              known non-negative latency percentile
 *   unexpected_error_rate  explicit, or computable from classified outcomes
 *   sustained_5xx       explicit, or from HTTP status counts (or nginx_5xx)
 *   dropped_iterations  known non-negative count (open-loop arrival integrity)
 *
 * When `step.invariants` / `step.oracles` are present they are mandatory too:
 * a counter above zero is a violation and an N/A/negative sentinel is an
 * unknown signal. Optional invariant/oracle gates may also be supplied to
 * `analyzeSteps` as run-level inputs.
 *
 * Missing signals are UNKNOWN, never zero: a step with any missing mandatory
 * signal is `status: 'unknown'`, never `meetsSlo: true`. A run with any
 * unknown step has `incomplete: true` and cannot claim a knee, and any step
 * with dropped iterations above `maxDroppedIterations` (default 0) violates
 * open-loop integrity. `runner/verdict.js` delegates to this module, so the
 * rules cannot drift: missing p95/error/5xx/dropped => N/A and no knee; no
 * median/average p95 fallback; a knee requires a passing prefix and no unknown
 * step anywhere in the run; invariant/oracle gates are mandatory when present
 * and a negative/N/A sentinel is MISSING, never a pass.
 *
 * 429/rate limiting counts as an unexpected outcome per classify.js and is
 * also reported separately as `rate_limited_rate`; expected negatives never
 * count against the SLO.
 *
 * `http_req_failed_rate` is NOT k6's raw http_req_failed rate. It is the share
 * of platform HTTP responses whose status classifies as an unexpected outcome
 * under classify.js (auth, 429, timeout and 5xx are unexpected; plain 4xx
 * client rejections are expected negatives and are excluded). Deriving it from
 * platform status counts makes driver mode (where k6 only sees the driver POST)
 * and direct mode measure the same thing. Raw k6 http_req_failed is retained by
 * the collector as `http_req_failed_rate_raw` and is never gated.
 */

import { round } from './stats.js';
import { ALL_OUTCOMES, OUTCOMES, isUnexpected, classifyHttpStatus } from './classify.js';

export const DEFAULT_SUSTAINED_STEPS = 2;
const RECOGNIZED_OUTCOMES = new Set(ALL_OUTCOMES);

function isKnownNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

/**
 * Resolve the unexpected error rate from explicit input or classified outcome
 * counts. Returns { known, rate, rateLimitedRate, expectedNegativeRate }.
 */
function resolveErrorSignal(step) {
  const explicit = isKnownNumber(step.unexpected_error_rate)
    ? step.unexpected_error_rate
    : (step.errors && isKnownNumber(step.errors.unexpected_error_rate)
      ? step.errors.unexpected_error_rate : null);
  if (explicit !== null) {
    return { known: true, rate: explicit, rateLimitedRate: null, expectedNegativeRate: null };
  }
  const errors = step.errors && typeof step.errors === 'object' ? step.errors : null;
  if (!errors) return { known: false };
  const counts = {};
  let recognizedTotal = 0;
  for (const [key, value] of Object.entries(errors)) {
    if (!RECOGNIZED_OUTCOMES.has(key)) continue;
    const count = Number(value);
    if (!Number.isFinite(count) || count < 0) continue;
    counts[key] = (counts[key] || 0) + count;
    recognizedTotal += count;
  }
  // No classified outcome samples means the error rate is unknown, even if a
  // caller supplied a request count.
  if (recognizedTotal <= 0) return { known: false };
  const total = isKnownNumber(step.requests) && step.requests > 0 ? step.requests : recognizedTotal;
  if (!(total > 0)) return { known: false };
  let unexpected = 0;
  let rateLimited = 0;
  let expectedNegative = 0;
  for (const [key, count] of Object.entries(counts)) {
    if (isUnexpected(key)) unexpected += count;
    if (key === OUTCOMES.RATE_LIMITED) rateLimited += count;
    if (key === OUTCOMES.EXPECTED_NEGATIVE) expectedNegative += count;
  }
  return {
    known: true,
    rate: unexpected / total,
    rateLimitedRate: rateLimited / total,
    expectedNegativeRate: expectedNegative / total,
  };
}

function resolveFiveXx(step) {
  const errors = step.errors && typeof step.errors === 'object' ? step.errors : {};
  for (const [metric, value] of [
    ['sustained_5xx', step.sustained_5xx],
    ['nginx_5xx', step.nginx_5xx],
    ['sustained_5xx', errors.sustained_5xx],
    ['nginx_5xx', errors.nginx_5xx],
  ]) {
    if (isKnownNumber(value)) return { known: true, count: value, metric };
  }
  const statuses = step.status_counts;
  if (!statuses || typeof statuses !== 'object' || Array.isArray(statuses)) return { known: false };
  const entries = Object.entries(statuses);
  if (!entries.length) return { known: false };
  let count = 0;
  for (const [status, value] of entries) {
    const numeric = Number(status);
    const amount = Number(value);
    if (!Number.isFinite(numeric) || !Number.isFinite(amount)) continue;
    if (numeric >= 500) count += amount;
  }
  return { known: true, count, metric: 'sustained_5xx' };
}

/**
 * Platform-status based HTTP failure signal. See the module header: plain 4xx
 * expected negatives are excluded, auth/429/timeout/5xx count as unexpected.
 * k6's raw http_req_failed is a separate field and is never gated.
 */
function resolveHttpFailed(step) {
  const errors = step.errors && typeof step.errors === 'object' ? step.errors : {};
  for (const value of [step.http_req_failed_rate, errors.http_req_failed_rate]) {
    if (isKnownNumber(value)) return { known: true, rate: value, source: 'explicit' };
  }
  const statuses = step.status_counts;
  if (!statuses || typeof statuses !== 'object' || Array.isArray(statuses)) return { known: false };
  const entries = Object.entries(statuses);
  if (!entries.length) return { known: false };
  let total = 0;
  let unexpected = 0;
  for (const [status, value] of entries) {
    const amount = Number(value);
    if (!Number.isFinite(amount) || amount < 0) continue;
    total += amount;
    if (isUnexpected(classifyHttpStatus(status))) unexpected += amount;
  }
  if (!(total > 0)) return { known: false };
  return { known: true, rate: unexpected / total, source: 'platform_status' };
}

function resolve429(step) {
  const errors = step.errors && typeof step.errors === 'object' ? step.errors : {};
  let rate = null;
  let count = null;
  for (const value of [step.rate_limited_429_rate, errors.rate_limited_429_rate]) {
    if (isKnownNumber(value)) { rate = value; break; }
  }
  for (const value of [step.rate_limited_429_count, errors.rate_limited_429_count]) {
    if (isKnownNumber(value)) { count = value; break; }
  }
  const statuses = step.status_counts;
  if (statuses && typeof statuses === 'object' && !Array.isArray(statuses)) {
    const entries = Object.entries(statuses)
      .map(([status, value]) => [Number(status), Number(value)])
      .filter(([status, value]) => Number.isFinite(status) && Number.isFinite(value) && value >= 0);
    const total = entries.reduce((sum, [, value]) => sum + value, 0);
    const limited = entries.filter(([status]) => status === 429).reduce((sum, [, value]) => sum + value, 0);
    if (rate === null && total > 0) rate = limited / total;
    if (count === null && entries.length) count = limited;
  }
  return {
    rateKnown: rate !== null,
    rate,
    countKnown: count !== null,
    count,
  };
}

function counterValues(source) {
  if (!source || typeof source !== 'object' || Array.isArray(source)) return null;
  const candidate = source.values && typeof source.values === 'object' && !Array.isArray(source.values)
    ? source.values : source;
  const entries = Object.entries(candidate).filter(([, value]) => typeof value === 'number');
  if (entries.length) {
    return { entries, hadKeys: Object.keys(candidate).length > 0 };
  }
  return { entries: [], hadKeys: Object.keys(candidate).length > 0 };
}

/**
 * Optional invariant/oracle gate. A present gate is mandatory: negative/N/A
 * sentinels are unknown, a positive count is a violation, zero passes.
 */
function resolveGate(rawSource, prefix) {
  if (rawSource === undefined || rawSource === null) return { present: false, missing: [], violations: [] };
  let source = rawSource;
  let gateStatus = null;
  if (typeof rawSource === 'object' && !Array.isArray(rawSource)) {
    if (rawSource.values && typeof rawSource.values === 'object' && !Array.isArray(rawSource.values)) {
      source = rawSource.values;
      gateStatus = rawSource.status ?? null;
    } else if ('status' in rawSource) {
      gateStatus = rawSource.status;
      source = {};
    }
  }
  // A gate that explicitly reports N/A or error is MISSING, never a pass.
  if (gateStatus !== null && gateStatus !== 'ok') {
    return { present: true, missing: [prefix], violations: [] };
  }
  const parsed = counterValues(source);
  if (!parsed) {
    return { present: true, missing: [prefix], violations: [] };
  }
  // An empty object is treated as "not supplied" rather than a missing gate.
  if (!parsed.hadKeys) return { present: false, missing: [], violations: [] };
  if (!parsed.entries.length) {
    return { present: true, missing: [prefix], violations: [] };
  }
  const missing = [];
  const violations = [];
  for (const [key, value] of parsed.entries) {
    if (!Number.isFinite(value) || value < 0) {
      missing.push(`${prefix}.${key}`);
    } else if (value > 0) {
      violations.push({ metric: `${prefix}.${key}`, observed: value, threshold: 0 });
    }
  }
  return { present: true, missing, violations };
}

/** Evaluate one step against an SLO object. */
export function evaluateStep(step = {}, slo = {}, gates = {}) {
  const violations = [];
  const missing = [];

  const p95Known = isKnownNumber(step.p95_ms);
  const p95 = p95Known ? step.p95_ms : null;
  if (!p95Known) missing.push('p95_ms');
  else if (p95 > slo.p95Ms) violations.push({ metric: 'p95_ms', observed: p95, threshold: slo.p95Ms });
  // A real corrected p95 (never a raw fallback) is an additional upper-bound
  // gate when present; absence is not a missing mandatory signal.
  if (isKnownNumber(step.corrected_p95_ms) && step.corrected_p95_ms > slo.p95Ms) {
    violations.push({ metric: 'corrected_p95_ms', observed: step.corrected_p95_ms, threshold: slo.p95Ms });
  }

  const errorSignal = resolveErrorSignal(step);
  if (!errorSignal.known) missing.push('unexpected_error_rate');
  else if (errorSignal.rate >= slo.unexpectedErrorRate) {
    violations.push({
      metric: 'unexpected_error_rate',
      observed: round(errorSignal.rate, 6),
      threshold: slo.unexpectedErrorRate,
    });
  }

  const fiveXx = resolveFiveXx(step);
  if (!fiveXx.known) missing.push('sustained_5xx');
  else if (fiveXx.count > slo.sustained5xx) {
    violations.push({ metric: fiveXx.metric || 'sustained_5xx', observed: fiveXx.count, threshold: slo.sustained5xx });
  }

  const httpFailed = resolveHttpFailed(step);
  if (!httpFailed.known) missing.push('http_req_failed_rate');
  else if (httpFailed.rate >= slo.unexpectedErrorRate) {
    violations.push({
      metric: 'http_req_failed_rate',
      observed: round(httpFailed.rate, 6),
      threshold: slo.unexpectedErrorRate,
    });
  }

  const throttled = resolve429(step);
  if (!throttled.rateKnown && !throttled.countKnown) missing.push('rate_limited_429_rate');
  if (throttled.rateKnown && throttled.rate > 0) {
    violations.push({ metric: 'rate_limited_429_rate', observed: round(throttled.rate, 6), threshold: 0 });
  }
  if (throttled.countKnown && throttled.count > 0) {
    violations.push({ metric: 'rate_limited_429_count', observed: throttled.count, threshold: 0 });
  }

  const droppedKnown = isKnownNumber(step.dropped_iterations);
  const dropped = droppedKnown ? step.dropped_iterations : null;
  const maxDropped = Number.isFinite(gates.maxDroppedIterations)
    ? gates.maxDroppedIterations
    : (Number.isFinite(slo.maxDroppedIterations) ? slo.maxDroppedIterations : 0);
  if (!droppedKnown) missing.push('dropped_iterations');
  else if (dropped > maxDropped) {
    violations.push({ metric: 'dropped_iterations', observed: dropped, threshold: maxDropped });
  }

  const invariantGate = resolveGate(
    step.invariants !== undefined ? step.invariants : gates.invariants, 'invariants',
  );
  const oracleGate = resolveGate(
    step.oracles !== undefined ? step.oracles : gates.oracles, 'oracles',
  );
  missing.push(...invariantGate.missing, ...oracleGate.missing);
  violations.push(...invariantGate.violations, ...oracleGate.violations);

  const complete = missing.length === 0;
  const status = !complete ? 'unknown' : (violations.length ? 'violation' : 'pass');
  return {
    complete,
    status,
    meetsSlo: status === 'pass',
    missing,
    violations,
    observed: {
      p95_ms: p95,
      unexpected_error_rate: errorSignal.known ? round(errorSignal.rate, 6) : null,
      sustained_5xx: fiveXx.known ? fiveXx.count : null,
      http_req_failed_rate: httpFailed.known ? round(httpFailed.rate, 6) : null,
      http_req_failed_rate_source: httpFailed.known ? httpFailed.source : null,
      rate_limited_429_rate: throttled.rateKnown ? round(throttled.rate, 6) : null,
      rate_limited_429_count: throttled.countKnown ? throttled.count : null,
      dropped_iterations: dropped,
      rate_limited_rate: errorSignal.known && errorSignal.rateLimitedRate !== null
        ? round(errorSignal.rateLimitedRate, 6) : null,
      expected_negative_rate: errorSignal.known && errorSignal.expectedNegativeRate !== null
        ? round(errorSignal.expectedNegativeRate, 6) : null,
    },
  };
}

/**
 * Annotate every step with status/slo_ok/knee, and find the failure point.
 * `sustainedSteps` consecutive complete violations constitute a failure.
 * Unknown steps are neither pass nor violation; they reset the failure streak.
 *
 * The knee is the last step of the passing PREFIX (the contiguous run from the
 * first step). It is never taken from a passing step after a violation. If any
 * step anywhere in the run is unknown, the analysis is incomplete and the knee
 * is null even when an earlier prefix passed.
 */
export function analyzeSteps(steps, slo, {
  sustainedSteps = DEFAULT_SUSTAINED_STEPS,
  invariants,
  oracles,
  maxDroppedIterations,
} = {}) {
  const evaluated = steps.map((step, index) => {
    const result = evaluateStep(step, slo, {
      invariants: step?.invariants !== undefined ? step.invariants : invariants,
      oracles: step?.oracles !== undefined ? step.oracles : oracles,
      maxDroppedIterations,
    });
    return {
      ...step,
      index,
      ...result,
      slo_ok: result.meetsSlo,
      knee: false,
    };
  });

  const incomplete = evaluated.some((step) => step.status === 'unknown');

  let failureIndex = -1;
  let streak = 0;
  for (let index = 0; index < evaluated.length; index += 1) {
    if (evaluated[index].status === 'violation') {
      streak += 1;
      if (streak >= Math.max(1, sustainedSteps)) {
        failureIndex = index - streak + 1;
        break;
      }
      continue;
    }
    streak = 0;
  }

  // Passing prefix: stop at the first non-pass step. A later pass never
  // extends the knee past an earlier violation or unknown.
  const prefix = [];
  for (const step of evaluated) {
    if (step.status !== 'pass') break;
    prefix.push(step);
  }
  // A capacity/knee claim needs complete mandatory signals for every step.
  // An unknown step anywhere in the run blocks the claim (knee = null).
  const knee = !incomplete && prefix.length ? prefix[prefix.length - 1] : null;
  if (knee) {
    const target = evaluated.find((step) => step.index === knee.index);
    if (target) target.knee = true;
  }

  return {
    slo,
    sustainedSteps,
    complete: !incomplete,
    incomplete,
    steps: evaluated,
    knee: knee ? {
      index: knee.index,
      offered_rps: knee.offered_rps,
      achieved_rps: knee.achieved_rps,
      p95_ms: knee.p95_ms,
    } : null,
    failure: failureIndex === -1 ? null : {
      index: failureIndex,
      offered_rps: evaluated[failureIndex].offered_rps,
      violations: evaluated[failureIndex].violations,
    },
  };
}

/** Compact at-a-glance result for logs and verdict limitations. */
export function summarizeAnalysis(analysis) {
  return {
    knee_rps: analysis.knee ? analysis.knee.offered_rps : null,
    failure_rps: analysis.failure ? analysis.failure.offered_rps : null,
    steps: analysis.steps.length,
    violations: analysis.steps.filter((step) => step.status === 'violation').length,
    unknown_steps: analysis.steps.filter((step) => step.status === 'unknown').length,
    incomplete: Boolean(analysis.incomplete),
  };
}
