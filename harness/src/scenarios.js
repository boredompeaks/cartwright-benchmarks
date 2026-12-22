/**
 * k6 option builders.
 *
 * One open-loop scenario per phase. The arrival envelope comes from the
 * seeded shape (schedule.js); the dispatcher chooses the family per iteration
 * from the weight window, so the arrival rate never depends on responses.
 */

import { buildK6Stages, buildRampStages } from './schedule.js';

const DEFAULT_GRACEFUL_STOP = '30s';
export const DEFAULT_JOURNEY_SAFETY_FACTOR = 1.5;
export const DEFAULT_ABORT_DELAY = '30s';

/**
 * Resolve `BENCH_ABORT_ON_SLO` from the harness environment.
 *
 * Matrix run_profiles carry `abort_on_slo`; the runner exports it as
 * BENCH_ABORT_ON_SLO (1 = SLO thresholds abort the run, 0/absent = thresholds
 * are evaluated after the run and never abort). Anything else is a
 * configuration error rather than a silent default.
 *
 * Note: k6 thresholds must exist for abortOnFail to have any effect. The
 * runner's BENCH_K6_NO_THRESHOLDS=1 passes `k6 run --no-thresholds`, which
 * deliberately disables them for smoke/diagnostic runs; a benchmark run with
 * abort_on_slo=true must not set that workaround.
 */
export function resolveAbortOnSlo(env = {}) {
  const raw = env?.BENCH_ABORT_ON_SLO;
  if (raw === undefined || raw === null || raw === '') return false;
  const text = String(raw).trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(text)) return true;
  if (['0', 'false', 'no', 'off'].includes(text)) return false;
  throw new Error(`BENCH_ABORT_ON_SLO must be 0/1 or true/false, got ${JSON.stringify(raw)}`);
}

function positiveNumber(value, fallback) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

/**
 * Journey-aware VU sizing from Little's law.
 *
 * A ramping-arrival-rate executor starts one iteration per arrival. When an
 * iteration is a whole shopper session, the expected number of concurrent
 * sessions is L = lambda * W (arrival rate times mean session duration).
 *
 *   requiredVUs     = ceil(maxRps * expectedSessionSeconds * safetyFactor)
 *   preAllocatedVUs = ceil(maxRps * expectedSessionSeconds)   (capped)
 *   maxVUs          = BENCH_MAX_VUS override, else requiredVUs
 *
 * The safety factor (default 1.5, `BENCH_JOURNEY_SAFETY_FACTOR`) covers the
 * variance around the mean duration so arrivals are not dropped at peak.
 */
export function estimateJourneyVus({
  maxRps = 0, expectedSessionSeconds = 0, safetyFactor = DEFAULT_JOURNEY_SAFETY_FACTOR,
  preAllocatedFraction = 1, maxVUs = null,
} = {}) {
  const rate = Math.max(0, Number(maxRps) || 0);
  const duration = Math.max(0, Number(expectedSessionSeconds) || 0);
  const concurrency = rate * duration;
  const safety = Math.max(1, positiveNumber(safetyFactor, DEFAULT_JOURNEY_SAFETY_FACTOR));
  const requiredVUs = Math.max(1, Math.ceil(concurrency * safety));
  const override = Number(maxVUs);
  const hasOverride = maxVUs !== null && maxVUs !== undefined && maxVUs !== '' && Number.isFinite(override) && override > 0;
  const ceiling = hasOverride ? Math.max(1, Math.floor(override)) : requiredVUs;
  const preAllocatedVUs = Math.min(
    ceiling,
    Math.max(1, Math.ceil(concurrency * Math.min(1, Math.max(0, Number(preAllocatedFraction) || 0)))),
  );
  return {
    concurrency: Math.round(concurrency * 1000) / 1000,
    requiredVUs,
    preAllocatedVUs,
    maxVUs: ceiling,
    safetyFactor: safety,
  };
}

/**
 * Open-loop arrival envelope (unchanged) with journey-aware VU bounds.
 * `shape` comes from schedule.js; `expectedSessionSeconds` from the journey
 * model; BENCH_MAX_VUS overrides the executor ceiling.
 */
export function buildJourneyScenario({
  shape, phase = 'journey', profile = 'full_ramp', platform = 'mock',
  expectedSessionSeconds = 5, safetyFactor = DEFAULT_JOURNEY_SAFETY_FACTOR, env = {},
} = {}) {
  const { startRate, timeUnit, stages } = buildK6Stages(shape);
  const timeUnitSeconds = Math.max(1, Math.round(shape.config?.rateTimeUnitSeconds || 1));
  const maxRps = Math.max(startRate / timeUnitSeconds, shape.maxRps || 0);
  const sizing = estimateJourneyVus({
    maxRps,
    expectedSessionSeconds,
    safetyFactor: env.BENCH_JOURNEY_SAFETY_FACTOR ?? safetyFactor,
    maxVUs: env.BENCH_MAX_VUS ?? null,
  });
  return {
    executor: 'ramping-arrival-rate',
    startRate,
    timeUnit,
    stages,
    preAllocatedVUs: sizing.preAllocatedVUs,
    maxVUs: sizing.maxVUs,
    gracefulStop: DEFAULT_GRACEFUL_STOP,
    tags: { phase, profile, platform, workload: 'journey' },
  };
}

export function buildCombinedScenario({ shape, phase = 'combined_full', profile = 'full_ramp', platform = 'mock' } = {}) {
  const { startRate, timeUnit, stages, preAllocatedVUs, maxVUs } = buildK6Stages(shape);
  return {
    executor: 'ramping-arrival-rate',
    startRate,
    timeUnit,
    stages,
    preAllocatedVUs,
    maxVUs,
    gracefulStop: DEFAULT_GRACEFUL_STOP,
    tags: { phase, profile, platform },
  };
}

export function buildFocusedScenario({ shape, phase = 'checkout_admin_focus', profile = 'focused_ramp', platform = 'mock' } = {}) {
  return {
    ...buildCombinedScenario({ shape, phase, profile, platform }),
    tags: { phase, profile, platform },
  };
}

/** Generic ramp support: one family, explicit stages. */
export function buildRampScenario({
  family, fromRps = 1, toRps = 10, durationSeconds = 300, stepSeconds = 60, mode = 'step',
  preAllocatedVUs = 10, maxVUs = 50, phase = 'ramp', platform = 'mock',
} = {}) {
  return {
    executor: 'ramping-arrival-rate',
    startRate: Math.max(0.1, fromRps),
    timeUnit: '1s',
    stages: buildRampStages({ fromRps, toRps, durationSeconds, stepSeconds, mode }),
    preAllocatedVUs,
    maxVUs,
    gracefulStop: DEFAULT_GRACEFUL_STOP,
    tags: { phase, family, platform },
  };
}

/**
 * Thresholds for the SLO. Only reference metric names the k6 script defines.
 * Per-family latency is a Trend; error and 5xx rates are Rate metrics.
 *
 * With `abortOnFail: true` each threshold is emitted as a k6 threshold object
 * `{ threshold, abortOnFail: true, delayAbortEval }` so a sustained SLO
 * violation actually aborts the run (the matrix `abort_on_slo` contract).
 * Without it the historical string-threshold shape is kept and thresholds are
 * evaluated only post hoc.
 */
export function buildThresholds({
  slo, families = [], abortOnFail = false, abortDelay = DEFAULT_ABORT_DELAY,
} = {}) {
  const entry = (threshold) => (abortOnFail
    ? [{ threshold, abortOnFail: true, delayAbortEval: abortDelay }]
    : [threshold]);
  const thresholds = {
    'bench_unexpected_error_rate': entry(`rate<${slo.unexpectedErrorRate}`),
    'bench_http_5xx_rate': entry(`rate<=${slo.sustained5xx}`),
  };
  for (const family of families) {
    thresholds[`bench_family_duration_ms{family:${family}}`] = entry(`p(95)<${slo.p95Ms}`);
  }
  return thresholds;
}

/** Complete k6 options object. */
export function buildOptions({
  scenarios, slo, families = [], extra = {}, abortOnFail = false, abortDelay = DEFAULT_ABORT_DELAY,
} = {}) {
  return {
    scenarios,
    thresholds: buildThresholds({ slo, families, abortOnFail, abortDelay }),
    summaryTrendStats: ['avg', 'min', 'med', 'max', 'p(50)', 'p(95)', 'p(99)'],
    ...extra,
  };
}

/** Family names used by a scenario set (for thresholds). */
export function familiesForScenarioSet(scenarioSet = {}) {
  const families = new Set();
  for (const scenario of Object.values(scenarioSet)) {
    if (scenario.tags?.family) families.add(scenario.tags.family);
  }
  return [...families];
}
