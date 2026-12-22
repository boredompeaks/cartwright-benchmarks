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

import { round, quantileSorted, sortNumeric } from './stats.js';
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

/**
 * Locked capacity-knee thresholds (docs/METHODOLOGY.md). A caller's `slo`
 * wins; both the camelCase (normalized matrix) and snake_case (raw
 * matrix.yaml) spellings are accepted.
 */
const PLATEAU_DEFAULTS = Object.freeze({
  p95Ms: 500,
  p99Ms: 1500,
  fiveXxTimeoutRate: 0.005,
  maxDroppedIterationsFraction: 0.01,
});

function finiteNonNegative(...values) {
  for (const value of values) {
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value;
  }
  return null;
}

function plateauThresholds(slo) {
  const source = slo && typeof slo === 'object' ? slo : {};
  return {
    p95Ms: finiteNonNegative(source.p95Ms, source.p95_ms) ?? PLATEAU_DEFAULTS.p95Ms,
    p99Ms: finiteNonNegative(source.p99Ms, source.p99_ms) ?? PLATEAU_DEFAULTS.p99Ms,
    fiveXxTimeoutRate: finiteNonNegative(
      source.fiveXxTimeoutRate, source.five_xx_timeout_rate,
    ) ?? PLATEAU_DEFAULTS.fiveXxTimeoutRate,
    maxDroppedIterationsFraction: finiteNonNegative(
      source.maxDroppedIterationsFraction, source.max_dropped_iterations_fraction,
    ) ?? PLATEAU_DEFAULTS.maxDroppedIterationsFraction,
  };
}

function numericObjectEntries(source) {
  if (!source || typeof source !== 'object' || Array.isArray(source)) return null;
  const entries = [];
  for (const [key, value] of Object.entries(source)) {
    const count = Number(value);
    if (!Number.isFinite(count) || count < 0) continue;
    entries.push([key, count]);
  }
  return entries.length ? entries : null;
}

/** HTTP status evidence: total responses and 5xx/408/504 responses. */
function statusEvidence(step) {
  const entries = numericObjectEntries(step.status_counts);
  if (!entries) return null;
  let total = 0;
  let bad = 0;
  let timeoutStatuses = 0;
  for (const [status, count] of entries) {
    const code = Number(status);
    if (!Number.isFinite(code)) continue;
    total += count;
    if (code >= 500 || code === 408 || code === 504) bad += count;
    if (code === 408 || code === 504) timeoutStatuses += count;
  }
  return total > 0 ? { total, bad, timeoutStatuses } : null;
}

/** Classified-outcome evidence: total outcomes and timeout outcomes. */
function outcomeEvidence(step) {
  const entries = numericObjectEntries(step.errors);
  if (!entries) return null;
  let total = 0;
  let timeouts = 0;
  for (const [outcome, count] of entries) {
    if (!RECOGNIZED_OUTCOMES.has(outcome)) continue;
    total += count;
    if (outcome === OUTCOMES.TIMEOUT) timeouts += count;
  }
  return total > 0 ? { total, timeouts } : null;
}

/**
 * Counts behind the true 5xx-or-timeout rate for one step.
 *
 * Numerator: status >= 500 or 408/504, plus timeout outcomes that the status
 * counts do not already cover (a 504 is one request, never counted twice).
 * Denominator: classified outcome total when available, else status total.
 *
 * Status counts (or an explicit rate with a request count) are required: an
 * outcome-only step can prove timeouts but not the 5xx half, so its rate is
 * unknown rather than understated.
 */
function fiveXxTimeoutEvidence(step) {
  const status = statusEvidence(step);
  const outcomes = outcomeEvidence(step);
  const explicit = finiteNonNegative(
    step.five_xx_timeout_rate,
    step.errors && step.errors.five_xx_timeout_rate,
  );
  const requests = isKnownNumber(step.requests) && step.requests > 0 ? step.requests : null;
  if (status) {
    const total = outcomes ? outcomes.total : (requests ?? status.total);
    if (!(total > 0)) return { known: false };
    const bad = status.bad
      + (outcomes ? Math.max(0, outcomes.timeouts - status.timeoutStatuses) : 0);
    return { known: true, bad, total };
  }
  if (explicit !== null && requests) return { known: true, bad: explicit * requests, total: requests };
  return { known: false };
}

/** Mandatory signals for one measured step in the plateau analysis. */
function stepMissingSignals(step) {
  const missing = [];
  const samples = Array.isArray(step.durations_ms) ? step.durations_ms : [];
  if (!samples.some((value) => Number.isFinite(Number(value)) && Number(value) >= 0)) missing.push('durations_ms');
  if (!fiveXxTimeoutEvidence(step).known) missing.push('five_xx_timeout_rate');
  if (!isKnownNumber(step.dropped_iterations)) missing.push('dropped_iterations');
  if (!isKnownNumber(step.iterations)) missing.push('iterations');
  if (!isKnownNumber(step.offered_rps)) missing.push('offered_rps');
  if (!(Number(step.window_seconds) > 0)) missing.push('window_seconds');
  return missing;
}

/** One rolling plateau window (entries are measured {step, index} pairs). */
function buildPlateau(entries, index, thresholds) {
  const missing = new Set();
  const durations = [];
  let latencyKnown = true;
  let fiveXxBad = 0;
  let fiveXxTotal = 0;
  let fiveXxKnown = true;
  let dropped = 0;
  let iterations = 0;
  let droppedKnown = true;
  let offeredWeighted = 0;
  let offeredKnown = true;
  let achievedWeighted = 0;
  let achievedKnown = true;
  let seconds = 0;

  for (const { step } of entries) {
    const windowSeconds = Number(step.window_seconds);
    seconds += windowSeconds;

    const samples = Array.isArray(step.durations_ms) ? step.durations_ms : null;
    let added = 0;
    for (const value of samples || []) {
      const number = Number(value);
      if (!Number.isFinite(number) || number < 0) continue;
      durations.push(number);
      added += 1;
    }
    if (!samples || added === 0) {
      missing.add('durations_ms');
      latencyKnown = false;
    }

    const fiveXx = fiveXxTimeoutEvidence(step);
    if (!fiveXx.known) {
      missing.add('five_xx_timeout_rate');
      fiveXxKnown = false;
    } else {
      fiveXxBad += fiveXx.bad;
      fiveXxTotal += fiveXx.total;
    }

    if (!isKnownNumber(step.dropped_iterations)) {
      missing.add('dropped_iterations');
      droppedKnown = false;
    } else {
      dropped += step.dropped_iterations;
    }
    if (!isKnownNumber(step.iterations)) {
      missing.add('iterations');
      droppedKnown = false;
    } else {
      iterations += step.iterations;
    }

    if (!isKnownNumber(step.offered_rps)) {
      missing.add('offered_rps');
      offeredKnown = false;
    } else {
      offeredWeighted += step.offered_rps * windowSeconds;
    }
    if (!isKnownNumber(step.achieved_rps)) {
      achievedKnown = false;
    } else {
      achievedWeighted += step.achieved_rps * windowSeconds;
    }
  }

  if (fiveXxKnown && !(fiveXxTotal > 0)) {
    missing.add('five_xx_timeout_rate');
    fiveXxKnown = false;
  }
  const sorted = sortNumeric(durations);
  latencyKnown = latencyKnown && sorted.length > 0;
  // Raw values drive the pass/fail comparison; rounded values are reporting.
  const p95 = latencyKnown ? quantileSorted(sorted, 0.95) : null;
  const p99 = latencyKnown ? quantileSorted(sorted, 0.99) : null;
  const fiveXxRate = fiveXxKnown ? fiveXxBad / fiveXxTotal : null;
  // An empty arrival window has no dropped fraction (0/0 is not a pass).
  const hasArrivals = dropped + iterations > 0;
  const droppedFraction = droppedKnown && hasArrivals
    ? dropped / (dropped + iterations)
    : null;
  if (droppedKnown && !hasArrivals) missing.add('dropped_fraction');
  const offeredRps = offeredKnown && seconds > 0 ? offeredWeighted / seconds : null;
  const achievedRps = achievedKnown && seconds > 0 ? achievedWeighted / seconds : null;
  const known = missing.size === 0;
  const passes = known
    && p95 <= thresholds.p95Ms
    && p99 <= thresholds.p99Ms
    && fiveXxRate < thresholds.fiveXxTimeoutRate
    && droppedFraction < thresholds.maxDroppedIterationsFraction;

  const first = entries[0];
  const last = entries[entries.length - 1];
  const windowStart = typeof first.step.window_start === 'string' ? first.step.window_start : null;
  const startMs = windowStart ? Date.parse(windowStart) : NaN;
  const windowEnd = Number.isFinite(startMs) ? new Date(startMs + seconds * 1000).toISOString() : null;

  return {
    index,
    passes,
    known,
    missing: [...missing].sort(),
    offered_rps: offeredRps === null ? null : round(offeredRps),
    achieved_rps: achievedRps === null ? null : round(achievedRps),
    p95_ms: p95 === null ? null : round(p95),
    p99_ms: p99 === null ? null : round(p99),
    five_xx_timeout_rate: fiveXxRate === null ? null : round(fiveXxRate, 6),
    dropped_fraction: droppedFraction === null ? null : round(droppedFraction, 6),
    window_start_index: first.index,
    window_end_index: last.index,
    window_seconds: seconds,
    window_start: windowStart,
    window_end: windowEnd,
  };
}

/**
 * Plateau-based capacity knee (the locked methodology).
 *
 * Slides a rolling window of consecutive measured 30s steps covering at least
 * `plateauSeconds` (10 steps = 300s, no gaps) and evaluates the exact merged
 * p95/p99, true 5xx-or-timeout rate and dropped-iteration fraction over the
 * whole window. Warm-up/cooldown steps (`measured === false`) are excluded;
 * steps without the field count as measured for backward compatibility.
 *
 * A plateau passes iff all of:
 *   p95_ms <= slo.p95Ms (default 500)
 *   p99_ms <= slo.p99Ms (default 1500)
 *   five_xx_timeout_rate < slo.five_xx_timeout_rate (default 0.005, strict)
 *   dropped_fraction < slo.max_dropped_iterations_fraction (default 0.01, strict)
 *
 * Returns { complete, incomplete, plateaus, knee, missing_signals }.
 * `knee` is the passing plateau with the highest offered_rps (later window on
 * ties) or null. Its `index` is the plateau's position in `plateaus`;
 * `window_start_index`/`window_end_index` index the input `steps`. If any
 * measured step lacks a mandatory signal the analysis is incomplete and the
 * knee is null - never a false knee.
 */
export function analyzePlateaus(steps, slo = {}, { plateauSeconds = 300 } = {}) {
  const targetSeconds = Number(plateauSeconds);
  if (!Number.isFinite(targetSeconds) || targetSeconds <= 0) {
    throw new RangeError('plateauSeconds must be a positive number');
  }
  const list = Array.isArray(steps) ? steps : [];
  const thresholds = plateauThresholds(slo);
  const missingSignals = new Set();
  const measured = [];
  list.forEach((step, position) => {
    if (!step || typeof step !== 'object' || step.measured === false) return;
    // The step's own window index is what makes a gap detectable; the array
    // position is only a fallback for legacy steps without one.
    measured.push({ step, index: isKnownNumber(step.index) ? step.index : position });
    for (const signal of stepMissingSignals(step)) missingSignals.add(signal);
  });
  if (!measured.length) {
    return { complete: false, incomplete: true, plateaus: [], knee: null, missing_signals: ['steps'] };
  }

  // Contiguous runs of equal-width windows. A gap (index jump) or a width
  // change starts a new run, so a plateau never spans missing steps.
  const runs = [];
  let current = [];
  for (const entry of measured) {
    const windowSeconds = Number(entry.step.window_seconds);
    if (!(windowSeconds > 0)) {
      if (current.length) runs.push(current);
      current = [];
      continue;
    }
    const previous = current[current.length - 1];
    if (previous && (entry.index !== previous.index + 1
      || Number(previous.step.window_seconds) !== windowSeconds)) {
      runs.push(current);
      current = [];
    }
    current.push(entry);
  }
  if (current.length) runs.push(current);

  const plateaus = [];
  for (const run of runs) {
    const windowSeconds = Number(run[0].step.window_seconds);
    const stepsPerPlateau = Math.max(1, Math.ceil(targetSeconds / windowSeconds));
    for (let start = 0; start + stepsPerPlateau <= run.length; start += 1) {
      plateaus.push(buildPlateau(
        run.slice(start, start + stepsPerPlateau),
        plateaus.length,
        thresholds,
      ));
    }
  }
  for (const plateau of plateaus) {
    for (const signal of plateau.missing) missingSignals.add(signal);
  }

  const missing_signals = [...missingSignals].sort();
  const complete = missing_signals.length === 0;
  let best = null;
  if (complete) {
    for (const plateau of plateaus) {
      if (!plateau.passes) continue;
      // Highest sustained arrival rate; a later window wins a tie.
      if (!best || plateau.offered_rps >= best.offered_rps) best = plateau;
    }
  }
  const knee = best ? {
    index: best.index,
    offered_rps: best.offered_rps,
    achieved_rps: best.achieved_rps,
    p95_ms: best.p95_ms,
    p99_ms: best.p99_ms,
    five_xx_timeout_rate: best.five_xx_timeout_rate,
    dropped_fraction: best.dropped_fraction,
    window_start_index: best.window_start_index,
    window_end_index: best.window_end_index,
    window_seconds: best.window_seconds,
    window_start: best.window_start,
    window_end: best.window_end,
  } : null;
  return { complete, incomplete: !complete, plateaus, knee, missing_signals };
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
