/**
 * Pure summary builders over k6 `data.metrics` shapes.
 *
 * Kept free of k6 imports so the same code runs in the k6 handleSummary hook
 * and in Node unit tests. k6 exports tagged submetrics under keys like
 * `metric{tag:value,tag:value}` and does NOT put a `count` on Trend values, so
 * every helper here reads an explicit Counter count where a sample count is
 * needed.
 */

import {
  METRIC_NAMES, FUNNEL_STAGES, correctDroppedArrivals,
} from './metrics.js';

/** Split a k6 metric key into { name, tags }. */
export function parseMetricKey(key) {
  const text = String(key ?? '');
  const brace = text.indexOf('{');
  if (brace < 0) return { name: text, tags: {} };
  const name = text.slice(0, brace);
  const end = text.lastIndexOf('}');
  const inner = end > brace ? text.slice(brace + 1, end) : text.slice(brace + 1);
  const tags = {};
  const pattern = /([A-Za-z0-9_.-]+):([^,}]+)/g;
  let match;
  while ((match = pattern.exec(inner)) !== null) {
    const tagName = match[1];
    let value = match[2].trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    tags[tagName] = value;
  }
  return { name, tags };
}

/** Count-like value of a k6 summary metric entry (Counter/Rate/Gauge/Trend). */
export function metricCount(entry) {
  if (!entry || typeof entry !== 'object') return null;
  const values = entry.values && typeof entry.values === 'object' ? entry.values : entry;
  for (const candidate of [values.count, values.value, entry.count, entry.value]) {
    const number = Number(candidate);
    if (candidate !== undefined && candidate !== null && Number.isFinite(number)) return number;
  }
  return null;
}

/** Include both base metrics and their tagged submetric keys. */
export function collectMetricSummary(metrics, names) {
  const allowed = new Set(names);
  const out = {};
  for (const [key, metric] of Object.entries(metrics || {})) {
    const { name } = parseMetricKey(key);
    if (!allowed.has(name)) continue;
    out[key] = { type: metric?.type, values: metric?.values };
  }
  return out;
}

/**
 * Scalar HTTP quality rates from a k6 summary.
 *
 * `bench_http_unexpected_rate` is the share of recorded platform HTTP
 * statuses whose classifyHttpStatus outcome is unexpected (auth, 429,
 * timeout, 5xx); expected-negative 4xx are excluded. `bench_rate_limited_429_rate`
 * is the share of recorded statuses that are 429. metrics.js
 * recordHttpScalarRates emits both without tags, so they appear as top-level
 * (non-submetric) keys in the k6 summary export and in
 * `collectMetricSummary(metrics, Object.values(METRIC_NAMES))`.
 */
export function summarizeHttpRates(metrics) {
  const read = (name) => {
    const entry = metrics?.[name];
    if (!entry || typeof entry !== 'object') return null;
    const values = entry.values && typeof entry.values === 'object' ? entry.values : entry;
    const rate = Number(values.rate ?? values.value);
    return Number.isFinite(rate) ? rate : null;
  };
  return {
    http_unexpected_rate: read(METRIC_NAMES.HTTP_UNEXPECTED_RATE),
    rate_limited_429_rate: read(METRIC_NAMES.RATE_LIMITED_429_RATE),
  };
}

function addCount(map, key, count) {
  if (!key) return;
  map[key] = (map[key] || 0) + count;
}

/**
 * Build the journey funnel summary from tagged counters.
 *
 * Returns null when no journey/funnel metric exists. Otherwise:
 *   {
 *     schema: 'commerce-bench/journey-funnel/1',
 *     steps: [{ name, entered, completed, abandoned }],   // normalized by
 *                                                         // runner/verdict.js
 *     stages: { <stage>: { entered, completed, abandoned } },
 *     sessions: { started, completed, abandoned, outcomes, journeys },
 *     step_outcomes: { <outcome>: count } | null,
 *   }
 *
 * A stage's `entered` count is the number of reached events (or abandons when
 * the session abandoned before any dispatch at that stage); `completed` is
 * `entered - abandoned` (never negative), so the report's completion rate is
 * meaningful instead of assuming every entrant finished.
 */
export function summarizeJourneyFunnel(metrics) {
  if (!metrics || typeof metrics !== 'object') return null;
  const reached = {};
  const abandonedAtStage = {};
  const startedByJourney = {};
  const completedByJourney = {};
  const abandonedByJourney = {};
  const outcomes = {};
  const stepOutcomes = {};
  let started = 0;
  let completed = 0;
  let abandoned = 0;
  let sessionsSeen = false;
  let stepsSeen = false;
  let funnelSeen = false;

  for (const [key, entry] of Object.entries(metrics)) {
    const { name, tags } = parseMetricKey(key);
    const count = metricCount(entry);
    if (count === null || count <= 0) continue;
    const journey = tags.journey || 'unspecified';
    if (name === METRIC_NAMES.FUNNEL_STAGE) {
      funnelSeen = true;
      const stage = FUNNEL_STAGES.includes(tags.stage) ? tags.stage : 'other';
      if (tags.kind === 'abandoned') addCount(abandonedAtStage, stage, count);
      else addCount(reached, stage, count);
    } else if (name === METRIC_NAMES.SESSION_STARTED) {
      sessionsSeen = true;
      started += count;
      addCount(startedByJourney, journey, count);
    } else if (name === METRIC_NAMES.SESSION_COMPLETED) {
      sessionsSeen = true;
      completed += count;
      addCount(completedByJourney, journey, count);
    } else if (name === METRIC_NAMES.SESSION_ABANDONED) {
      sessionsSeen = true;
      abandoned += count;
      addCount(abandonedByJourney, journey, count);
    } else if (name === METRIC_NAMES.JOURNEY_OUTCOME) {
      sessionsSeen = true;
      addCount(outcomes, tags.outcome || 'unspecified', count);
    } else if (name === METRIC_NAMES.STEP_OUTCOME) {
      stepsSeen = true;
      addCount(stepOutcomes, tags.outcome || 'unspecified', count);
    }
  }

  if (!funnelSeen && !sessionsSeen && !stepsSeen) return null;

  const stageNames = [
    ...FUNNEL_STAGES.filter((stage) => (reached[stage] || 0) > 0 || (abandonedAtStage[stage] || 0) > 0),
    ...Object.keys({ ...reached, ...abandonedAtStage })
      .filter((stage) => !FUNNEL_STAGES.includes(stage))
      .sort(),
  ];
  const steps = stageNames.map((stage) => {
    const entered = Math.max(reached[stage] || 0, abandonedAtStage[stage] || 0);
    const abandonedCount = abandonedAtStage[stage] || 0;
    return {
      name: stage,
      entered,
      completed: Math.max(0, entered - abandonedCount),
      abandoned: abandonedCount,
    };
  });
  const stages = Object.fromEntries(steps.map((step) => [
    step.name,
    { entered: step.entered, completed: step.completed, abandoned: step.abandoned },
  ]));
  const journeyNames = new Set([
    ...Object.keys(startedByJourney),
    ...Object.keys(completedByJourney),
    ...Object.keys(abandonedByJourney),
  ]);
  const journeys = journeyNames.size
    ? Object.fromEntries([...journeyNames].sort().map((journey) => [journey, {
      started: startedByJourney[journey] || 0,
      completed: completedByJourney[journey] || 0,
      abandoned: abandonedByJourney[journey] || 0,
    }]))
    : null;

  return {
    schema: 'commerce-bench/journey-funnel/1',
    steps,
    stages,
    sessions: sessionsSeen ? {
      started,
      completed,
      abandoned,
      outcomes,
      journeys,
    } : null,
    step_outcomes: stepsSeen ? stepOutcomes : null,
  };
}

/**
 * Order-completion breakdown from tagged bench_orders_completed counters.
 * `missing_id` are completions where no order id was returned or retained;
 * they are counted once each but flagged as unverifiable so a runner can
 * reconcile them against DB-exact order counts.
 */
export function summarizeOrders(metrics) {
  if (!metrics || typeof metrics !== 'object') return null;
  const bySource = {};
  const byFamily = {};
  let total = 0;
  let seen = false;
  for (const [key, entry] of Object.entries(metrics)) {
    const { name, tags } = parseMetricKey(key);
    if (name !== METRIC_NAMES.ORDERS_COMPLETED) continue;
    const count = metricCount(entry);
    if (count === null || count <= 0) continue;
    seen = true;
    total += count;
    addCount(bySource, tags.id_source || 'unspecified', count);
    addCount(byFamily, tags.family || 'unspecified', count);
  }
  if (!seen) return null;
  return {
    schema: 'commerce-bench/orders/1',
    total,
    by_id_source: bySource,
    missing_id: bySource.missing || 0,
    by_family: byFamily,
    // The DB-exact reconciliation happens in the runner collector; the harness
    // never claims it.
    exact: null,
  };
}

/**
 * Reconcile the harness order-completion counter with a DB-exact order count
 * (provided by the runner collector when it can read the orders table).
 *
 * Returns status 'N/A' when either side is absent, 'ok' when they agree, and
 * 'mismatch' otherwise. `within_missing_id` records whether a positive k6
 * over-count is explained by orders that had no returned/retained id (each of
 * which is counted once but is unverifiable without the DB).
 */
export function reconcileOrderCounts({ orders = null, dbExact = null } = {}) {
  const k6Total = orders && Number.isFinite(Number(orders.total)) ? Number(orders.total) : null;
  const exact = dbExact !== null && dbExact !== undefined && Number.isFinite(Number(dbExact)) && Number(dbExact) >= 0
    ? Number(dbExact) : null;
  if (k6Total === null || exact === null) {
    return {
      status: 'N/A',
      k6_total: k6Total,
      db_exact: exact,
      delta: null,
      missing_id: orders && Number.isFinite(Number(orders.missing_id)) ? Number(orders.missing_id) : null,
      within_missing_id: null,
      reason: k6Total === null ? 'no harness order counter' : 'no DB-exact order count',
    };
  }
  const missingId = orders && Number.isFinite(Number(orders.missing_id)) ? Number(orders.missing_id) : 0;
  const delta = exact - k6Total;
  return {
    status: delta === 0 ? 'ok' : 'mismatch',
    k6_total: k6Total,
    db_exact: exact,
    delta,
    missing_id: missingId,
    within_missing_id: delta <= 0 && Math.abs(delta) <= missingId,
    reason: delta === 0 ? null : `${Math.abs(delta)} order(s) differ between k6 and DB`,
  };
}

function droppedCount(metrics) {
  const dropped = metrics?.dropped_iterations;
  if (!dropped) return 0;
  const values = dropped.values || {};
  for (const candidate of [values.count, values.value, dropped.count, dropped.value]) {
    const number = Number(candidate);
    if (candidate !== undefined && candidate !== null && Number.isFinite(number)) return Math.max(0, number);
  }
  return 0;
}

/**
 * Conservative dropped-arrival correction from a real k6 summary.
 *
 * k6 Trend values have no `count`, and `bench_corrected_duration_ms` is
 * recorded per dispatched operation, not per arrival: using its sample counter
 * as the denominator would mix operation samples with dropped arrivals on
 * journey runs. The count therefore comes from an arrival/iteration counter
 * first (k6 `iterations`, then `bench_iteration`). The corrected-duration
 * sample counter is only a last resort, and `samples_unit` then says
 * `corrected_samples` so the mixed unit is visible instead of silent. The
 * summary surfaces the raw and corrected p95/p99 values plus the sample
 * source, never replacing the raw numbers.
 */
export function arrivalCorrectionFromMetrics(metrics) {
  const corrected = metrics?.[METRIC_NAMES.CORRECTED_DURATION]?.values || {};
  const dropped = droppedCount(metrics);
  const candidates = [
    ['iterations', metricCount(metrics?.iterations), 'arrivals'],
    ['bench_iteration', metricCount(metrics?.[METRIC_NAMES.ITERATION]), 'dispatches'],
    ['bench_corrected_samples', metricCount(metrics?.[METRIC_NAMES.CORRECTED_SAMPLES]), 'corrected_samples'],
    ['trend.count', corrected.count, 'corrected_samples'],
  ];
  let samples = 0;
  let samplesSource = 'unavailable';
  let samplesUnit = 'unavailable';
  for (const [source, value, unit] of candidates) {
    const number = Number(value);
    if (value !== undefined && value !== null && Number.isFinite(number) && number >= 0) {
      samples = number;
      samplesSource = source;
      samplesUnit = unit;
      break;
    }
  }
  const correction = correctDroppedArrivals({
    raw: {
      count: samples,
      p50: corrected['p(50)'] ?? corrected.med,
      p95: corrected['p(95)'],
      p99: corrected['p(99)'],
      max: corrected.max,
    },
    dropped,
  });
  return {
    ...correction,
    samples_source: samplesSource,
    samples_unit: samplesUnit,
    dropped_iterations: dropped,
    // k6 emits dropped_iterations only when drops occurred; absence in a
    // complete summary is a measured zero, not an unknown.
    dropped_source: metrics?.dropped_iterations ? 'k6' : 'absent_zero',
    raw_p95_ms: correction.raw.p95,
    raw_p99_ms: correction.raw.p99,
    corrected_p95_ms: correction.correctedWindowP95.p95,
    corrected_p99_ms: correction.correctedWindowP95.p99,
    corrected_max_p95_ms: correction.correctedMax.p95,
    corrected_window_p95_ms: correction.correctedWindowP95.p95,
  };
}

/**
 * Top-level headline fields consumed by the runner collector: offered arrival
 * rate (scheduled average, never achieved throughput), iterations, order total,
 * journey session counts and corrected p95. Missing values stay null, never 0.
 */
export function summarizeHeadline({
  metrics = {}, shape = null, duration = {}, correction = null, funnel = null, orders = null,
} = {}) {
  const iterations = metricCount(metrics[METRIC_NAMES.ITERATION])
    ?? metricCount(metrics.iterations);
  const segments = Array.isArray(shape?.segments) ? shape.segments : [];
  let offered = null;
  if (segments.length) {
    const arrivals = segments.reduce(
      (sum, segment) => sum + segment.rps * (segment.endSecond - segment.startSecond), 0,
    );
    offered = Math.round((arrivals / Math.max(1, shape.totalSeconds)) * 1000) / 1000;
  }
  const scheduleSeconds = Number(duration?.schedule_seconds);
  const achieved = iterations !== null && Number.isFinite(scheduleSeconds) && scheduleSeconds > 0
    ? Math.round((iterations / scheduleSeconds) * 1000) / 1000
    : null;
  const httpRates = summarizeHttpRates(metrics);
  return {
    offered_rps: offered,
    scheduled_arrivals_per_s: offered,
    achieved_rps: achieved,
    iterations,
    // Untagged scalar rates (see summarizeHttpRates): null when not emitted,
    // never a fabricated zero.
    http_unexpected_rate: httpRates.http_unexpected_rate,
    rate_limited_429_rate: httpRates.rate_limited_429_rate,
    orders_completed: orders && Number.isFinite(Number(orders.total)) ? Number(orders.total) : null,
    journey_sessions: funnel && funnel.sessions ? {
      started: funnel.sessions.started,
      completed: funnel.sessions.completed,
      abandoned: funnel.sessions.abandoned,
    } : null,
    corrected_p95_ms: correction ? correction.corrected_p95_ms : null,
    corrected_p99_ms: correction ? correction.corrected_p99_ms : null,
    corrected_p95_method: correction ? correction.correctedWindowP95.method : null,
    corrected_p95_sample_unit: correction ? correction.samples_unit : null,
    corrected_max_p95_ms: correction ? correction.corrected_max_p95_ms : null,
  };
}

/** Parse a BENCH_STEP_DURATION style value (seconds, `30s`, `14m`, `1h`). */
export function parseDurationSeconds(value) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value === 'number') return Number.isFinite(value) && value >= 0 ? value : null;
  const match = /^(\d+(?:\.\d+)?)\s*(ms|s|m|h)?$/.exec(String(value).trim());
  if (!match) return null;
  const amount = Number(match[1]);
  const unit = match[2] || 's';
  if (unit === 'ms') return amount / 1000;
  if (unit === 'm') return amount * 60;
  if (unit === 'h') return amount * 3600;
  return amount;
}

/**
 * Derive the run window from the actual k6 schedule (shape) and compare it to
 * the duration the runner asked for via BENCH_STEP_DURATION.
 *
 * The k6 schedule window (warm-up + ramp + soak + cool-down) is authoritative
 * for duration/elapsed reporting; the measured window is ramp + soak.
 */
export function resolveRunWindow({ shape, env = {}, elapsedMs = null } = {}) {
  const phases = shape?.phaseSeconds || {};
  const warmup = Number(phases.warmup || 0);
  const ramp = Number(phases.ramp || 0);
  const soak = Number(phases.soak || 0);
  const cooldown = Number(phases.cooldown || 0);
  const scheduleSeconds = Number.isFinite(Number(shape?.totalSeconds))
    ? Number(shape.totalSeconds)
    : warmup + ramp + soak + cooldown;
  const requestedSeconds = parseDurationSeconds(env?.BENCH_STEP_DURATION);
  const elapsedSeconds = Number.isFinite(Number(elapsedMs)) && Number(elapsedMs) >= 0
    ? Math.round((Number(elapsedMs) / 1000) * 1000) / 1000
    : null;
  return {
    schedule_seconds: scheduleSeconds,
    measured_seconds: ramp + soak,
    warmup_seconds: warmup,
    ramp_seconds: ramp,
    soak_seconds: soak,
    cooldown_seconds: cooldown,
    requested_seconds: requestedSeconds,
    mismatch: requestedSeconds !== null && Math.abs(requestedSeconds - scheduleSeconds) > 1e-9,
    elapsed_seconds: elapsedSeconds,
  };
}

/** Fail at init when the plan's requested duration disagrees with the schedule. */
export function assertRunWindowMatches({ shape, env = {} } = {}) {
  const window = resolveRunWindow({ shape, env });
  if (window.mismatch) {
    throw new Error(
      `BENCH_STEP_DURATION=${env.BENCH_STEP_DURATION} disagrees with the k6 schedule window ` +
        `${window.schedule_seconds}s for profile ${shape?.profile || 'unknown'}; regenerate the plan ` +
        '(duration is derived from the ramp profile)',
    );
  }
  return window;
}
