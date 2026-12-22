/**
 * k6 glue: metrics, tagged HTTP bridge, adapter handle and iteration runtime.
 *
 * All workload logic lives in harness/src (pure, testable in Node). This file
 * only adapts it to k6 APIs. No platform-specific code.
 */

import http from 'k6/http';
import { sleep } from 'k6';
import * as execution from 'k6/execution';
import { Trend, Counter, Rate, Gauge } from 'k6/metrics';

import { loadMatrix, validateMatrix } from '../../src/matrix.js';
import { buildLoadShape, selectIteration, shapeMetadata, rateAt, flashEventAt } from '../../src/schedule.js';
import {
  buildOptions, buildCombinedScenario, buildFocusedScenario, buildRampScenario, buildJourneyScenario,
  resolveAbortOnSlo,
} from '../../src/scenarios.js';
import { createDispatcher } from '../../src/dispatch.js';
import {
  METRIC_NAMES, recordOperation, recordHttpStatus, recordHttpScalarRates, recordThinkTime, recordScheduleRps,
  recordOrderCompletedOnce,
  recordAdapterHttpStatuses, recordAdapterRetry, isSetupFamily,
  recordSessionStarted, recordSessionCompleted, recordSessionAbandoned, recordFunnelStage,
  recordJourneyStep, recordJourneyConcurrency,
  buildArrivalIndex, intendedArrivalMs, arrivalLagMs, recordArrivalLag, recordCorrectedDuration,
  recordScheduleDeficit, funnelStageForOperation,
} from '../../src/metrics.js';
import {
  collectMetricSummary, arrivalCorrectionFromMetrics, summarizeJourneyFunnel, summarizeOrders,
  resolveRunWindow, assertRunWindowMatches, summarizeHeadline,
} from '../../src/summary.js';
import {
  loadJourneys, pickJourney, startSession, nextStep, applyStepResult, isComplete,
  estimateSessionDurationMs, resolveGuestCheckoutSupport, dispatchIdFor,
} from '../../src/journeys.js';
import { hashUnit } from '../../src/rng.js';
import { buildPopularityIndex, buildSessionPopularity } from '../../src/popularity.js';
import { classifyHttpStatus, OUTCOMES } from '../../src/classify.js';
import { encodeTags, normalizeTags, TAG_HEADER } from '../../src/tags.js';
import { buildCtx } from '../../src/ctx.js';
import { createMockAdapter } from '../../src/mock-adapter.js';
import { buildFuzzPlan, materializeFuzzCase, caseForOperation } from '../../src/fuzz.js';
import { buildVerdict, boundedJson, validateVerdict, emptyInvariants } from '../../src/verdict.js';
import { CANONICAL_DATASET } from '../../src/dataset.js';
import { createVuStateStore, createSessionState, argsForOperation, absorbRecord } from '../../src/session.js';
import { prerequisiteOperations, noteFailedOperation } from '../../src/prerequisites.js';
import {
  parseHandleManifest, defaultHandleManifest, validateHandleManifest, stateFromHandleManifest,
} from '../../src/handles.js';
import { normalizePaymentResult } from '../../src/payment.js';
import { normalizeAdminResult } from '../../src/admin.js';
import { argsForOperationPool } from '../../src/operation-args.js';
import { DEFAULT_PAGE_SIZE } from '../../src/pagination.js';
import {
  loadClientIpSimulation, applySimulatedClientIp, assertClientIpCapacity, clientIpMetadata,
} from '../../src/client-ip.js';

const VALID_PLATFORMS = new Set(['cartwright', 'saleor', 'medusa', 'vendure', 'evershop', 'woocommerce']);

// Benchmark-only per-VU client-IP simulation (default off). The same
// deterministic pool is used in direct k6 mode and forwarded to the adapter
// driver, so every platform sees identical addresses.
const CLIENT_IP_SIMULATION = loadClientIpSimulation(
  (name) => (typeof __ENV === 'object' ? __ENV[name] : undefined),
);

// k6 < 2 exposed the scenario through `exec.scenario`; k6 2.x exports it
// directly as `scenario`. Reading it outside a VU context throws, so resolve
// lazily from the VU code path only.
function iterationInTest() {
  try {
    const scenario = execution.scenario || execution.exec?.scenario;
    return scenario?.iterationInTest;
  } catch {
    return undefined;
  }
}

// One state object per VU. k6 gives every VU its own JS runtime, and the key
// keeps the store isolated even when a runtime is reused in tests.
const vuStates = createVuStateStore();

function currentVuId() {
  try {
    const vu = execution.vu || execution.exec?.vu;
    return vu?.idInTest ?? vu?.idInInstance ?? 0;
  } catch {
    return 0;
  }
}

function nonSecretEnv(env = {}) {
  const secret = /(password|passwd|secret|token|authorization|api[-_]?key|consumer[-_]?key|credential|cookie)/i;
  return Object.fromEntries(
    Object.entries(env).filter(([key]) => /^(BENCH_|PLATFORM$|ADAPTER_DRIVER_URL$)/.test(key) || !secret.test(key)),
  );
}

/** Parse the repository matrix. The caller (a k6 entrypoint) is responsible for
 * reading matrix.yaml with open(), because open() paths are resolved relative
 * to the entrypoint file.
 */
export function matrixFromText(text) {
  return loadMatrix(text);
}

function createK6Registry() {
  const trends = {};
  const counters = {};
  const rates = {};
  const gauges = {};
  const get = (map, name, Ctor) => {
    if (!map[name]) map[name] = new Ctor(name);
    return map[name];
  };
  const registry = {
    trend: (name, value, tags) => get(trends, name, Trend).add(value, tags),
    counter: (name, value, tags) => get(counters, name, Counter).add(value, tags),
    rate: (name, value, tags) => get(rates, name, Rate).add(value, tags),
    gauge: (name, value, tags) => get(gauges, name, Gauge).add(value, tags),
  };
  // Metrics referenced by thresholds must exist in the init context.
  get(trends, METRIC_NAMES.OP_DURATION, Trend);
  get(trends, METRIC_NAMES.FAMILY_DURATION, Trend);
  get(trends, METRIC_NAMES.THINK_TIME, Trend);
  get(counters, METRIC_NAMES.OP_OUTCOME, Counter);
  get(counters, METRIC_NAMES.FAMILY_OUTCOME, Counter);
  get(counters, METRIC_NAMES.ITERATION, Counter);
  get(counters, METRIC_NAMES.HTTP_STATUS, Counter);
  get(counters, METRIC_NAMES.ORDERS_COMPLETED, Counter);
  // The driver reports its auth-retry policy on every dispatch; k6 only allows
  // metrics to be created in the init context, so this must exist up front.
  get(counters, METRIC_NAMES.ADAPTER_RETRY, Counter);
  get(rates, METRIC_NAMES.UNEXPECTED_ERROR_RATE, Rate);
  get(rates, METRIC_NAMES.HTTP_5XX_RATE, Rate);
  // Scalar (untagged) summary rates: created here because k6 only allows
  // metric creation in the init context.
  get(rates, METRIC_NAMES.HTTP_UNEXPECTED_RATE, Rate);
  get(rates, METRIC_NAMES.RATE_LIMITED_429_RATE, Rate);
  get(gauges, METRIC_NAMES.SCHEDULE_RPS, Gauge);
  // Journey metrics are created here because k6 only allows metric creation
  // in the init context, never from VU code.
  get(counters, METRIC_NAMES.SESSION_STARTED, Counter);
  get(counters, METRIC_NAMES.SESSION_COMPLETED, Counter);
  get(counters, METRIC_NAMES.SESSION_ABANDONED, Counter);
  get(counters, METRIC_NAMES.JOURNEY_OUTCOME, Counter);
  get(counters, METRIC_NAMES.FUNNEL_STAGE, Counter);
  get(trends, METRIC_NAMES.STEP_DURATION, Trend);
  get(counters, METRIC_NAMES.STEP_OUTCOME, Counter);
  get(gauges, METRIC_NAMES.JOURNEY_CONCURRENCY, Gauge);
  get(trends, METRIC_NAMES.ARRIVAL_LAG, Trend);
  get(trends, METRIC_NAMES.CORRECTED_DURATION, Trend);
  get(counters, METRIC_NAMES.CORRECTED_SAMPLES, Counter);
  get(gauges, METRIC_NAMES.SCHEDULE_DEFICIT, Gauge);
  return registry;
}

function averageRps(shape) {
  if (!shape?.segments?.length) return 0;
  const arrivals = shape.segments.reduce((sum, segment) => sum + segment.rps * (segment.endSecond - segment.startSecond), 0);
  return arrivals / Math.max(1, shape.totalSeconds);
}

function headerGetter(headers = {}) {
  return (name) => {
    const wanted = String(name).toLowerCase();
    for (const [key, value] of Object.entries(headers)) {
      if (key.toLowerCase() === wanted) return value;
    }
    return null;
  };
}

/**
 * k6 HTTP bridge with uniform tags. Returns a fetch-compatible object so
 * adapters written against fetch and adapters written against k6 both work.
 */
export function createTaggedHttp({ platform, phase, family, operation, route, step, dispatchId = null, onTags, registry }) {
  return function taggedHttp(url, init = {}) {
    const tags = normalizeTags({
      platform,
      phase,
      family,
      operation,
      route,
      step,
      ...(init.tags || {}),
    });
    if (typeof onTags === 'function') onTags(tags);
    const headers = applySimulatedClientIp(
      { ...(init.headers || {}) }, currentVuId(), CLIENT_IP_SIMULATION,
    );
    headers[TAG_HEADER] = encodeTags(tags);
    // Header only: the dispatch id is deliberately not a metric tag.
    if (dispatchId) headers['X-Bench-Dispatch-Id'] = String(dispatchId);
    const params = {
      headers,
      tags,
      timeout: init.timeout || '60s',
      redirects: init.redirects ?? 0,
    };
    const method = String(init.method || 'GET').toUpperCase();
    const body = init.body === undefined || init.body === null ? null : init.body;
    const res = method === 'GET' || method === 'HEAD'
      ? http.request(method, url, null, params)
      : http.request(method, url, body, params);
    // Setup/meta/lifecycle/platform probes are excluded from the status and
    // 5xx metrics that feed the SLO.
    const effectiveFamily = tags.family || family;
    if (!isSetupFamily(effectiveFamily)) {
      registry.counter(METRIC_NAMES.HTTP_STATUS, 1, { ...tags, status: String(res.status) });
      registry.rate(METRIC_NAMES.HTTP_5XX_RATE, Number(res.status) >= 500 ? 1 : 0, { platform, phase, family: effectiveFamily });
      recordHttpScalarRates(registry, res.status);
    }
    const get = headerGetter(res.headers);
    return {
      status: res.status,
      ok: res.status >= 200 && res.status < 300,
      headers: { get, getSetCookie: () => (get('set-cookie') ? [get('set-cookie')] : []) },
      text: async () => res.body ?? '',
      json: async () => {
        try {
          return JSON.parse(res.body ?? '{}');
        } catch {
          return null;
        }
      },
      url: res.url,
      timings: res.timings,
      k6: res,
    };
  };
}

/**
 * Driver-mode bridge: the adapter's HTTP statuses and retry policy travel in
 * the driver response body, so replay them into the shared metrics.
 */
function recordDriverResultMetrics(registry, body, tags) {
  if (!body || typeof body !== 'object') return;
  recordAdapterHttpStatuses(registry, { ...tags, statuses: body.httpStatuses });
  if (body.retry) recordAdapterRetry(registry, { ...tags, retry: body.retry });
}

function reviveError(payload) {
  const error = new Error(payload?.message || 'adapter driver error');
  error.name = payload?.name || 'AdapterDriverError';
  error.code = payload?.code;
  error.status = payload?.status;
  error.expected = payload?.expected;
  return error;
}

/**
 * Adapter handle.
 *   mock  (default) in-process mock adapter, no network
 *   driver          generic HTTP adapter driver supplied by the runner
 */
export function createAdapterHandle({ platform, phase, family, operation, httpImpl, onDriverResult = null }) {
  if (!platform || platform === 'mock') {
    return createMockAdapter({ platform: 'mock' });
  }
  const driverUrl = __ENV.ADAPTER_DRIVER_URL;
  if (!driverUrl) {
    throw new Error(
      `no adapter for platform "${platform}" inside k6: set ADAPTER_DRIVER_URL (runner adapter driver) or PLATFORM=mock`,
    );
  }
  return {
    platform,
    version: __ENV.ADAPTER_VERSION || 'driver',
    // The driver owns the real capability manifest. Advertise every operation
    // as present so the dispatcher forwards it; the adapter still raises a
    // typed capability gap for operations it does not support.
    operations: new Proxy({}, { get: () => () => {} }),
    capabilities: {},
    invoke: async (name, ctxArg, ...args) => {
      const dispatchFamily = name === 'init' ? 'setup' : family;
      const tags = normalizeTags({ platform, phase, family: dispatchFamily, operation: name, route: 'adapter-driver', step: 'invoke' });
      const vuId = currentVuId();
      // The driver forwards this header onto every adapter request it makes,
      // so the origin sees the same per-VU address as a direct k6 request.
      const headers = applySimulatedClientIp(
        { 'content-type': 'application/json' }, vuId, CLIENT_IP_SIMULATION,
      );
      const response = http.post(driverUrl, JSON.stringify({
        platform,
        operation: name,
        args,
        phase,
        family: dispatchFamily,
        pageSize: DEFAULT_PAGE_SIZE,
        vuId,
        sessionId: String(vuId),
        iteration: iterationInTest(),
      }), {
        headers,
        tags,
        timeout: '60s',
      });
      if (response.status >= 400) throw reviveError({ status: response.status, message: `driver HTTP ${response.status}` });
      const body = response.json() || {};
      if (typeof onDriverResult === 'function') {
        onDriverResult(body, {
          platform,
          phase,
          family: dispatchFamily,
          operation: name,
          route: 'adapter-driver',
        });
      }
      if (body.error) throw reviveError(body.error);
      return body.result;
    },
  };
}

function genericArgs(operation, state, productPool = 'cold') {
  if (operation === 'login' && __ENV.BENCH_CUSTOMER_PASSWORD) {
    state.customerPassword = __ENV.BENCH_CUSTOMER_PASSWORD;
  }
  return argsForOperationPool(operation, state, { productPool });
}

/** Apply the shared logical result envelope after a successful dispatch. */
function normalizeDispatchResult(record, operationArgs = []) {
  if (!record || !record.ok) return record;
  if (record.operation === 'pay') {
    record.result = normalizePaymentResult(record.result || {});
  } else if (record.operation === 'adminRead' || record.operation === 'adminMutate') {
    const params = operationArgs[1] || {};
    record.result = normalizeAdminResult(record.operation, record.result || {}, {
      resource: params.resource ?? 'orders',
      action: params.action ?? 'order.cancel',
      targetId: params.targetId ?? null,
    });
  }
  return record;
}

/**
 * Resolve canonical handles for the active platform. A real platform run must
 * supply the seed manifest (BENCH_HANDLES_JSON or the runtime option); mock
 * runs fall back to the canonical logical vocabulary.
 */
function resolveRunHandleManifest({ platform, handles = null, handlesText = null }) {
  const input = handles ?? handlesText ?? (typeof __ENV === 'object' ? __ENV.BENCH_HANDLES_JSON : null) ?? null;
  let manifest = parseHandleManifest(input, { platform });
  if (!manifest) {
    if (platform !== 'mock') {
      throw new Error(`no handle manifest for platform ${platform}: run the dataset seed or set BENCH_HANDLES_JSON`);
    }
    manifest = defaultHandleManifest(platform);
  }
  const validation = validateHandleManifest(manifest, { platform: platform === 'mock' ? null : platform });
  if (!validation.valid) {
    throw new Error(`invalid handle manifest for ${platform}: ${validation.errors.join('; ')}`);
  }
  return manifest;
}

function baseStateFromHandles({ platform, handles = null, handlesText = null }) {
  const manifest = resolveRunHandleManifest({ platform, handles, handlesText });
  return stateFromHandleManifest(manifest, {
    customerEmail: (typeof __ENV === 'object' && __ENV.BENCH_CUSTOMER_EMAIL) || 'bench-customer-00001@example.invalid',
    ...(typeof __ENV === 'object' && __ENV.BENCH_CUSTOMER_USERNAME ? { customerUsername: __ENV.BENCH_CUSTOMER_USERNAME } : {}),
    ...(typeof __ENV === 'object' && __ENV.BENCH_CUSTOMER_LOGIN ? { customerLogin: __ENV.BENCH_CUSTOMER_LOGIN } : {}),
    // The shared fixture password belongs to the per-VU identity, so it must
    // be in the base state: prerequisite logins (cart/checkout) do not pass
    // through genericArgs(), which is where a direct login gets it.
    ...(typeof __ENV === 'object' && __ENV.BENCH_CUSTOMER_PASSWORD ? { customerPassword: __ENV.BENCH_CUSTOMER_PASSWORD } : {}),
  });
}

function numOrNa(value) {
  if (value === null || value === undefined || value === '') return -1;
  const number = Number(value);
  return Number.isFinite(number) ? number : -1;
}

function buildVerdictFromMetrics(data, { platform, version, profile, family, shape }) {
  const metrics = data.metrics || {};
  const aggregate = metrics['bench_family_duration_ms'];
  if (!aggregate) return null;
  const values = aggregate.values || {};
  const unexpectedRate = metrics['bench_unexpected_error_rate']?.values?.rate;
  const fiveXxRate = metrics['bench_http_5xx_rate']?.values?.rate;
  const iterations = Number(metrics['bench_iteration']?.values?.count || 0);
  const dropped = metrics.dropped_iterations?.values?.count;
  const runSeconds = Math.max(1, Number(data.state?.testRunDurationMs || 0) / 1000);
  // -1 is the shared N/A sentinel: a missing percentile must never read as 0
  // (a 0 ms p95 would pass the SLO and feed a false knee).
  const step = {
    offered_rps: Math.round(averageRps(shape) * 1000) / 1000,
    achieved_rps: Math.round((iterations / runSeconds) * 1000) / 1000,
    p50_ms: numOrNa(values.med ?? values['p(50)']),
    p95_ms: numOrNa(values['p(95)']),
    p99_ms: numOrNa(values['p(99)']),
    errors: {
      ...(unexpectedRate !== undefined ? { unexpected_error_rate: numOrNa(unexpectedRate) } : {}),
      ...(fiveXxRate !== undefined ? { http_5xx_rate: numOrNa(fiveXxRate) } : {}),
    },
    status_counts: {},
    ...(dropped !== undefined ? { dropped_iterations: numOrNa(dropped) } : {}),
    // The k6 schedule window, not a duplicated plan field.
    duration_seconds: shape?.totalSeconds ?? -1,
  };
  const verdict = buildVerdict({
    runId: __ENV.BENCH_RUN_ID || `${platform}-${Date.now()}`,
    platform,
    version: version || 'unknown',
    profile: profile === 'tuned' ? 'tuned' : 'oob',
    family,
    steps: [step],
    invariants: emptyInvariants(),
    capabilitiesGaps: [],
    limitations: ['Single aggregate step in the k6 summary; run harness/cli/analyze.js on the k6 JSON output for per-window steps, knee and failure.'],
  });
  return validateVerdict(verdict).valid ? verdict : null;
}

function summaryDuration(data, shape) {
  const elapsedMs = data?.state?.testRunDurationMs;
  return resolveRunWindow({
    shape,
    env: typeof __ENV === 'object' ? __ENV : {},
    elapsedMs: Number.isFinite(Number(elapsedMs)) ? Number(elapsedMs) : null,
  });
}

function headlineFor(data, shape, { duration, correction, funnel, orders }) {
  return summarizeHeadline({
    metrics: data?.metrics || {}, shape, duration, correction, funnel, orders,
  });
}

function textSummary(data, platform, phase) {
  const lines = [`commerce-bench k6 summary platform=${platform} phase=${phase}`];
  for (const [name, metric] of Object.entries(data.metrics || {})) {
    if (!name.startsWith('bench_')) continue;
    const values = metric.values || {};
    const parts = [];
    if (values['p(95)'] !== undefined) parts.push(`p95=${values['p(95)']}`);
    if (values.rate !== undefined) parts.push(`rate=${values.rate}`);
    if (values.count !== undefined) parts.push(`count=${values.count}`);
    lines.push(`  ${name}${parts.length ? ` ${parts.join(' ')}` : ''}`);
  }
  return `${lines.join('\n')}\n`;
}

function metricNames() {
  return Object.values(METRIC_NAMES);
}

/**
 * Run the adapter's init probe exactly once, before the arrival window.
 * Init traffic is setup traffic: it is tagged `family: setup` and therefore
 * excluded from HTTP status/5xx and family SLO samples. A capability gap or a
 * platform error here must not abort the whole run.
 */
async function runSetupInit({ platform, phase, matrix, registry, baseState, metadata }) {
  const family = 'setup';
  const operation = 'init';
  const requestTags = [];
  const httpImpl = createTaggedHttp({
    platform, phase, family, operation, route: 'init', step: 'preflight', registry,
    dispatchId: dispatchIdFor({ runId: metadata.runId, vuId: 0, iteration: 0, stepOrdinal: 0 }),
    onTags: (tags) => requestTags.push(tags),
  });
  const adapter = createAdapterHandle({
    platform, phase, family, operation, httpImpl,
    onDriverResult: (body, tags) => recordDriverResultMetrics(registry, body, tags),
  });
  const state = createSessionState(baseState);
  const ctx = buildCtx({
    env: nonSecretEnv(__ENV),
    target: { baseUrl: __ENV.BENCH_BASE_URL || 'http://127.0.0.1:8080', nginx: true },
    dataset: CANONICAL_DATASET,
    adapter,
    run: { runId: metadata.runId, platform, profile: __ENV.BENCH_DEPLOY_PROFILE || 'oob', family, phase, seed: metadata.seed, schedule: metadata.schedule },
    http: httpImpl,
    fetch: httpImpl,
    state,
    pageSize: DEFAULT_PAGE_SIZE,
  });
  const dispatcher = createDispatcher({ adapter, ctx, matrix });
  const record = await dispatcher.dispatchCall({ operation, family, args: [] });
  return { ok: record.ok, outcome: record.outcome, skipped: record.skipped };
}

/**
 * Combined/focused open-loop runtime.
 * One scenario; family chosen per iteration from the seeded weight window.
 */
export function createCombinedRuntime({
  phase = 'combined_full', profileName = 'full_ramp', matrixText = null, handles = null, handlesText = null,
} = {}) {
  if (!matrixText) throw new Error('createCombinedRuntime requires matrixText (read matrix.yaml in the entrypoint with open())');
  const matrix = matrixFromText(matrixText);
  const validation = validateMatrix(matrix);
  if (validation.errors.length) throw new Error(`matrix.yaml invalid: ${validation.errors.join('; ')}`);
  const platform = __ENV.PLATFORM || 'mock';
  const profile = matrix.profiles[profileName];
  if (!profile) throw new Error(`unknown matrix profile ${profileName}`);
  const phaseEntry = matrix.runOrder.find((entry) => entry.phase === phase) || { families: Object.keys(matrix.families) };
  const families = phaseEntry.families.filter((name) => matrix.families[name]);
  const shape = buildLoadShape(profile, {
    seed: Number(__ENV.BENCH_SEED || profile.randomization.seed),
    env: __ENV,
    matrix,
    families,
  });
  const registry = createK6Registry();
  const arrivalIndex = buildArrivalIndex(shape.shapedRates);
  const scenario = phase === 'checkout_admin_focus'
    ? buildFocusedScenario({ shape, phase, profile: profileName, platform })
    : buildCombinedScenario({ shape, phase, profile: profileName, platform });
  const abortOnSlo = resolveAbortOnSlo(__ENV);
  const options = buildOptions({
    scenarios: { [phase]: scenario }, slo: matrix.slo, families, abortOnFail: abortOnSlo,
  });
  // BENCH_STEP_DURATION is the plan's derived schedule window; fail loudly at
  // init when it disagrees with the actual k6 stages.
  const window = assertRunWindowMatches({ shape, env: __ENV });
  // Fail at init, before any traffic, when the configured pool cannot cover
  // the scenario's VU ceiling.
  assertClientIpCapacity(CLIENT_IP_SIMULATION, options, `${phase} runtime`);
  // Fuzz needs a real platform route. Without one it hits "/", which many
  // front controllers answer with 200 and every case becomes a false
  // unexpected error. The runner supplies a safe (unauthenticated, no
  // side-effect) API path; adapters without one keep the generic default.
  const fuzzRoutes = String(__ENV.BENCH_FUZZ_ROUTES || '')
    .split(',')
    .map((path) => path.trim())
    .filter(Boolean)
    .map((path) => ({ method: 'GET', path, safe: true }));
  const fuzzPlan = buildFuzzPlan({
    seed: Number(__ENV.BENCH_FUZZ_SEED || shape.seed),
    routes: fuzzRoutes,
    maxBodyBytes: Number(__ENV.BENCH_FUZZ_MAX_BODY || 8192),
    limits: { perOperation: Number(__ENV.BENCH_FUZZ_PER_OP || 60) },
  });
  const state = baseStateFromHandles({ platform, handles, handlesText });
  const metadata = {
    runId: __ENV.BENCH_RUN_ID || `${platform}-${phase}-${shape.seed}`,
    platform,
    phase,
    profile: profileName,
    run_profile: __ENV.BENCH_RUN_PROFILE || null,
    journey_profile: __ENV.BENCH_JOURNEY_PROFILE || null,
    seed: shape.seed,
    seed_source: __ENV.BENCH_SEED ? 'BENCH_SEED' : 'profile',
    schedule: shapeMetadata(shape),
    duration: window,
    abort_on_slo: abortOnSlo,
    clientIpSimulation: clientIpMetadata(CLIENT_IP_SIMULATION),
  };

  return {
    options,
    shape,
    matrix,
    metadata,
    async setup() {
      const init = await runSetupInit({
        platform, phase, matrix, registry, baseState: state, metadata,
      });
      // The arrival window starts when setup returns, never during init.
      return { startedAt: Date.now(), init };
    },
    async runIteration(data) {
      const startedAt = data?.startedAt || Date.now();
      const second = Math.max(0, (Date.now() - startedAt) / 1000);
      const iteration = iterationInTest() ?? 0;
      const selection = selectIteration(shape, { second, iteration });
      const family = selection.family;
      const operation = selection.operation || 'catalogList';
      // Intended arrival vs actual start: the difference is queueing lag for
      // a VU, which the raw operation duration does not contain.
      const actualStartMs = Date.now();
      const intendedStartMs = intendedArrivalMs(arrivalIndex, iteration, { startMs: startedAt });
      const arrivalLag = arrivalLagMs({ actualStartMs, intendedStartMs });
      recordArrivalLag(registry, { platform, phase, lagMs: arrivalLag });
      recordScheduleDeficit(registry, {
        platform, phase, second: Math.floor(second),
        offeredRps: rateAt(shape, second),
        startedRps: (iteration + 1) / Math.max(1e-6, (actualStartMs - startedAt) / 1000),
      });
      const requestTags = [];
      const baseTags = { platform, phase, family, operation, route: operation, step: 'dispatch' };
      // Per-VU state: sessions and ids survive this VU's iterations and are
      // never visible to another VU.
      const vuState = vuStates.get(currentVuId(), state);

      const httpImpl = createTaggedHttp({
        ...baseTags,
        registry,
        dispatchId: dispatchIdFor({
          runId: metadata.runId, vuId: currentVuId(), iteration, stepOrdinal: 0,
        }),
        onTags: (tags) => requestTags.push(tags),
      });
      const adapter = createAdapterHandle({
        platform, phase, family, operation, httpImpl,
        onDriverResult: (body, tags) => recordDriverResultMetrics(registry, body, tags),
      });
      const ctx = buildCtx({
        env: nonSecretEnv(__ENV),
        target: { baseUrl: __ENV.BENCH_BASE_URL || 'http://127.0.0.1:8080', nginx: true },
        dataset: CANONICAL_DATASET,
        adapter,
        run: { runId: metadata.runId, platform, profile: __ENV.BENCH_DEPLOY_PROFILE || 'oob', family, phase, seed: shape.seed, schedule: metadata.schedule },
        http: httpImpl,
        fetch: httpImpl,
        state: vuState,
        pageSize: DEFAULT_PAGE_SIZE,
        hooks: { onTag: (tags) => requestTags.push(tags) },
      });

      recordScheduleRps(registry, { platform, phase, second: Math.floor(second), rps: rateAt(shape, second) });

      if (family === 'fuzz') {
        const entry = caseForOperation(fuzzPlan, operation, iteration);
        const request = materializeFuzzCase(entry, { baseUrl: ctx.baseUrl });
        const started = Date.now();
        let outcome = OUTCOMES.OK;
        let status = 0;
        if (request) {
          const response = httpImpl(request.url, {
            method: request.method,
            headers: request.headers,
            body: request.body,
            tags: { family: 'fuzz', operation: request.operation, route: request.path, step: request.class },
          });
          status = response.status;
          // 429 is rate limiting (unexpected), never a negative, matching
          // classify.js; 408/504 are timeouts. 401/403 remain deliberate
          // bad-credential negatives for fuzz probes.
          outcome = classifyHttpStatus(status, { expected: [], negative: [400, 401, 403, 404, 405, 406, 409, 413, 415, 422] });
          if (status >= 200 && status < 300) outcome = OUTCOMES.UNEXPECTED_ERROR;
        }
        recordOperation(registry, {
          platform, phase, family: 'fuzz', operation, route: request?.path || operation, step: request?.class || 'fuzz',
          durationMs: Date.now() - started, outcome,
        });
        recordCorrectedDuration(registry, {
          platform, phase, family: 'fuzz', operation,
          lagMs: arrivalLag, durationMs: Date.now() - started,
        });
      } else {
        const dispatcher = createDispatcher({
          adapter,
          ctx,
          matrix,
          onRecord: (record) => {
            recordOperation(registry, {
              platform,
              phase,
              family: record.family,
              operation: record.operation,
              route: record.tags?.route || record.operation,
              step: record.tags?.step || 'dispatch',
              durationMs: record.durationMs,
              outcome: record.outcome,
              httpRequests: record.httpRequests,
              skipped: record.skipped,
            });
            if (record.ok && ['checkout', 'pay'].includes(record.operation)) {
              // One order can be visible on both checkout and pay; count it once.
              recordOrderCompletedOnce(registry, vuState, record, {
                platform, phase, family: record.family,
              });
            }
          },
        });
        // Dependent operations prime their prerequisites inside this VU with
        // real dispatches (never cached or faked): a cart line before
        // cartUpdate/cartRemove/checkout, and an owned order before
        // pay/orderRead. Checkout also addresses the selected product pool, so
        // checkout_hot contends on hot SKUs instead of duplicating checkout.
        let primed = true;
        for (const prerequisite of prerequisiteOperations(operation, vuState)) {
          const primeArgs = argsForOperationPool(prerequisite.operation, vuState, {
            productPool: selection.productPool,
          });
          const prime = await dispatcher.dispatchCall({
            operation: prerequisite.operation,
            family,
            args: primeArgs,
          });
          absorbRecord(vuState, prime);
          if (!prime.ok) {
            // The prerequisite failure is already measured. Dispatching the
            // dependent operation without its session/line/order would only
            // add a meaningless second failure.
            primed = false;
            break;
          }
        }
        if (primed) {
          const operationArgs = genericArgs(operation, vuState, selection.productPool);
          const record = normalizeDispatchResult(
            await dispatcher.dispatchCall({ operation, family, args: operationArgs }),
            operationArgs,
          );
          absorbRecord(vuState, record);
          recordCorrectedDuration(registry, {
            platform, phase, family: record.family, operation: record.operation,
            lagMs: arrivalLag, durationMs: record.durationMs,
          });
          if (!record.ok) noteFailedOperation(vuState, operation);
        } else {
          noteFailedOperation(vuState, operation);
        }
      }

      recordThinkTime(registry, { platform, phase, thinkTimeMs: selection.thinkTimeMs });
      if (selection.thinkTimeMs > 0) sleep(selection.thinkTimeMs / 1000);
    },
    handleSummary(data) {
      const verdict = VALID_PLATFORMS.has(platform)
        ? buildVerdictFromMetrics(data, { platform, version: __ENV.ADAPTER_VERSION || 'unknown', profile: __ENV.BENCH_DEPLOY_PROFILE || 'oob', family: phase, shape })
        : null;
      const duration = summaryDuration(data, shape);
      const metrics = data.metrics || {};
      const correction = arrivalCorrectionFromMetrics(metrics);
      const funnel = summarizeJourneyFunnel(metrics);
      const orders = summarizeOrders(metrics);
      const headline = headlineFor(data, shape, { duration, correction, funnel, orders });
      const payload = {
        schema: 'commerce-bench/harness-summary/2',
        run: metadata,
        ...headline,
        seed: metadata.seed,
        seed_source: metadata.seed_source,
        run_profile: metadata.run_profile,
        journey_profile: metadata.journey_profile,
        abort_on_slo: metadata.abort_on_slo,
        duration,
        duration_seconds: duration.schedule_seconds,
        metrics: collectMetricSummary(metrics, metricNames()),
        arrivalCorrection: correction,
        journey_funnel: funnel,
        journey_sessions: headline.journey_sessions,
        orders,
        verdict,
        notes: verdict ? [] : ['platform is not one of the verdict schema platforms (mock/preflight run); no verdict.json written'],
      };
      return {
        stdout: textSummary(data, platform, phase),
        [__ENV.BENCH_SUMMARY_PATH || 'harness-summary.json']: boundedJson(payload),
      };
    },
  };
}

/** Generic ramp runtime for the `ramp` phase (one family at a time). */
export function createRampRuntime({
  family = __ENV.BENCH_FAMILY || 'catalog_reads',
  fromRps = Number(__ENV.BENCH_RAMP_FROM || 1),
  toRps = Number(__ENV.BENCH_RAMP_TO || 10),
  durationSeconds = Number(__ENV.BENCH_RAMP_DURATION || 300),
  stepSeconds = Number(__ENV.BENCH_RAMP_STEP || 60),
  mode = __ENV.BENCH_RAMP_MODE || 'step',
  matrixText = null,
  handles = null,
  handlesText = null,
} = {}) {
  if (!matrixText) throw new Error('createRampRuntime requires matrixText (read matrix.yaml in the entrypoint with open())');
  const matrix = matrixFromText(matrixText);
  const platform = __ENV.PLATFORM || 'mock';
  const phase = 'ramp';
  const scenario = buildRampScenario({
    family, fromRps, toRps, durationSeconds, stepSeconds, mode, phase, platform,
    preAllocatedVUs: Number(__ENV.BENCH_PRE_VUS || 10),
    maxVUs: Number(__ENV.BENCH_MAX_VUS || 50),
  });
  const abortOnSlo = resolveAbortOnSlo(__ENV);
  const options = buildOptions({
    scenarios: { ramp: scenario }, slo: matrix.slo, families: [family], abortOnFail: abortOnSlo,
  });
  const rampSeconds = scenario.stages.reduce(
    (total, stage) => total + Math.max(0, Number.parseInt(stage.duration, 10) || 0), 0,
  );
  // Generic ramp has explicit BENCH_RAMP_* knobs rather than a matrix run
  // profile; its window is derived from the built stages. A plan-forwarded
  // BENCH_STEP_DURATION must match it (asserted below) so a ramp script cannot
  // silently run a different window than the plan recorded.
  const rampShape = {
    profile: 'ramp',
    totalSeconds: rampSeconds,
    phaseSeconds: { ramp: rampSeconds },
  };
  // If the runner forwarded a plan duration (BENCH_STEP_DURATION), the ramp
  // stages must match it; otherwise the ramps would silently measure a
  // different window than the plan recorded.
  const window = assertRunWindowMatches({ shape: rampShape, env: __ENV });
  assertClientIpCapacity(CLIENT_IP_SIMULATION, options, 'ramp runtime');
  const registry = createK6Registry();
  const rampRates = [];
  for (const stage of scenario.stages) {
    const seconds = Math.max(0, Number.parseInt(stage.duration, 10) || 0);
    for (let index = 0; index < seconds; index += 1) rampRates.push(stage.target);
  }
  const arrivalIndex = buildArrivalIndex(rampRates);
  const baseState = baseStateFromHandles({ platform, handles, handlesText });
  const metadata = {
    runId: __ENV.BENCH_RUN_ID || `${platform}-ramp`,
    platform,
    phase,
    seed: Number(__ENV.BENCH_SEED || 0),
    seed_source: __ENV.BENCH_SEED ? 'BENCH_SEED' : 'default_zero',
    run_profile: __ENV.BENCH_RUN_PROFILE || null,
    schedule: null,
    duration: window,
    abort_on_slo: abortOnSlo,
  };
  return {
    options,
    matrix,
    scenario,
    async setup() {
      const init = await runSetupInit({ platform, phase, matrix, registry, baseState, metadata });
      return { startedAt: Date.now(), init };
    },
    async runIteration(data = {}) {
      const startedAt = data?.startedAt || Date.now();
      const iteration = iterationInTest() ?? 0;
      const second = Math.max(0, (Date.now() - startedAt) / 1000);
      const actualStartMs = Date.now();
      const intendedStartMs = intendedArrivalMs(arrivalIndex, iteration, { startMs: startedAt });
      const arrivalLag = arrivalLagMs({ actualStartMs, intendedStartMs });
      recordArrivalLag(registry, { platform, phase, lagMs: arrivalLag });
      recordScheduleDeficit(registry, {
        platform, phase, second: Math.floor(second),
        offeredRps: arrivalIndex.rates[Math.min(arrivalIndex.rates.length - 1, Math.floor(second))] || 0,
        startedRps: (iteration + 1) / Math.max(1e-6, (actualStartMs - startedAt) / 1000),
      });
      const vuState = vuStates.get(currentVuId(), baseState);
      const httpImpl = createTaggedHttp({
        platform, phase, family, operation: 'catalogList', route: 'ramp', step: 'dispatch', registry,
        dispatchId: dispatchIdFor({
          runId: metadata.runId, vuId: currentVuId(), iteration: iterationInTest() ?? 0, stepOrdinal: 0,
        }),
      });
      const adapter = createAdapterHandle({
        platform, phase, family, operation: 'catalogList', httpImpl,
        onDriverResult: (body, tags) => recordDriverResultMetrics(registry, body, tags),
      });
      const ctx = buildCtx({
        target: { baseUrl: __ENV.BENCH_BASE_URL || 'http://127.0.0.1:8080' },
        dataset: CANONICAL_DATASET,
        adapter,
        run: { runId: metadata.runId, platform, family, phase },
        http: httpImpl,
        fetch: httpImpl,
        state: vuState,
        pageSize: DEFAULT_PAGE_SIZE,
      });
      const dispatcher = createDispatcher({
        adapter,
        ctx,
        matrix,
        onRecord: (record) => recordOperation(registry, {
          platform, phase, family: record.family, operation: record.operation,
          route: record.tags?.route || record.operation, step: record.tags?.step || 'dispatch',
          durationMs: record.durationMs, outcome: record.outcome,
          httpRequests: record.httpRequests, skipped: record.skipped,
        }),
      });
      const record = await dispatcher.dispatchCall({ operation: 'catalogList', family, args: argsForOperation('catalogList', vuState) });
      absorbRecord(vuState, record);
      recordCorrectedDuration(registry, {
        platform, phase, family, operation: 'catalogList',
        lagMs: arrivalLag, durationMs: record.durationMs,
      });
    },
    handleSummary(data) {
      const duration = summaryDuration(data, rampShape);
      const metrics = data.metrics || {};
      const correction = arrivalCorrectionFromMetrics(metrics);
      const funnel = summarizeJourneyFunnel(metrics);
      const orders = summarizeOrders(metrics);
      const headline = headlineFor(data, rampShape, { duration, correction, funnel, orders });
      return {
        stdout: textSummary(data, platform, phase),
        [__ENV.BENCH_SUMMARY_PATH || 'harness-ramp-summary.json']: boundedJson({
          schema: 'commerce-bench/harness-summary/2',
          run: metadata,
          ...headline,
          seed: metadata.seed,
          seed_source: metadata.seed_source,
          run_profile: metadata.run_profile,
          abort_on_slo: metadata.abort_on_slo,
          duration,
          duration_seconds: duration.schedule_seconds,
          metrics: collectMetricSummary(metrics, metricNames()),
          arrivalCorrection: correction,
          journey_funnel: funnel,
          journey_sessions: headline.journey_sessions,
          orders,
        }),
      };
    },
  };
}

/** Family that owns an operation in the matrix (bounded tag value). */
function matrixFamilyForOperation(matrix, operation) {
  for (const [name, family] of Object.entries(matrix?.families || {})) {
    if ((family.operations || []).includes(operation)) return name;
  }
  return 'unspecified';
}

// Active VUs if k6 exposes it; 1 is a safe lower bound inside a VU iteration.
function vusActive() {
  try {
    const instance = execution.instance || execution.exec?.instance;
    const value = Number(instance?.vusActive);
    return Number.isFinite(value) && value > 0 ? value : 1;
  } catch {
    return 1;
  }
}

/**
 * Adapter arguments for one journey step. Session arguments stay in
 * session.js; this only layers the journey's declarative hints on top
 * (staff login identity, admin action/resource, product pool).
 */
function journeyArgsForStep(step, vuState, {
  productPool = 'cold', popularity = null, uniform = 0,
} = {}) {
  const pool = step.product_pool || productPool;
  if (step.op === 'login' && step.as === 'staff' && vuState.staffIdentity?.username) {
    const identity = vuState.staffIdentity;
    const password = vuState.customerPassword;
    const user = { username: identity.username, ...(password ? { password } : {}) };
    return [{ user, username: identity.username, ...(password ? { password } : {}) }];
  }
  const args = argsForOperationPool(step.op, vuState, {
    productPool: pool, params: step.params, popularity, uniform,
  });
  if (args[1] && typeof args[1] === 'object') {
    if (step.op === 'adminMutate') {
      args[1] = {
        ...args[1],
        ...(step.action ? { action: step.action } : {}),
        ...(step.resource ? { resource: step.resource } : {}),
      };
    } else if (step.op === 'adminRead' && step.resource) {
      args[1] = { ...args[1], resource: step.resource };
    }
  }
  return args;
}

/**
 * Journey runtime.
 *
 * Keeps the open-loop ramping-arrival-rate envelope: k6 owns the arrival rate,
 * and every VU iteration executes exactly one shopper journey, stepping
 * sequentially with think time. VU bounds come from Little's law
 * (maxRps * expected session seconds * safety factor), capped by
 * BENCH_MAX_VUS.
 *
 * journeys.yaml is read by the entrypoint with open() and passed in as text,
 * because open() paths are relative to the entrypoint file.
 */
export function createJourneyRuntime({
  phase = 'journey', profileName = 'full_ramp', matrixText = null, journeysText = null,
  handles = null, handlesText = null,
} = {}) {
  if (!matrixText) throw new Error('createJourneyRuntime requires matrixText (read matrix.yaml in the entrypoint with open())');
  if (!journeysText) throw new Error('createJourneyRuntime requires journeysText (read journeys.yaml in the entrypoint with open())');
  const matrix = matrixFromText(matrixText);
  const validation = validateMatrix(matrix);
  if (validation.errors.length) throw new Error(`matrix.yaml invalid: ${validation.errors.join('; ')}`);
  const platform = __ENV.PLATFORM || 'mock';
  const profile = matrix.profiles[profileName];
  if (!profile) throw new Error(`unknown matrix profile ${profileName}`);
  const families = Object.keys(matrix.families);
  const shape = buildLoadShape(profile, {
    seed: Number(__ENV.BENCH_SEED || profile.randomization.seed),
    env: __ENV,
    matrix,
    families,
  });
  const model = loadJourneys(journeysText, { env: __ENV });
  const expectedSessionMs = estimateSessionDurationMs(model, { env: __ENV });
  const scenario = buildJourneyScenario({
    shape,
    phase,
    profile: profileName,
    platform,
    expectedSessionSeconds: Math.max(0.001, expectedSessionMs / 1000),
    env: __ENV,
  });
  const abortOnSlo = resolveAbortOnSlo(__ENV);
  const options = buildOptions({
    scenarios: { [phase]: scenario }, slo: matrix.slo, families, abortOnFail: abortOnSlo,
  });
  const window = assertRunWindowMatches({ shape, env: __ENV });
  assertClientIpCapacity(CLIENT_IP_SIMULATION, options, `${phase} journey runtime`);

  const registry = createK6Registry();
  const arrivalIndex = buildArrivalIndex(shape.shapedRates);
  const state = baseStateFromHandles({ platform, handles, handlesText });
  // Explicit env override > adapter capability (when the runner forwards one)
  // > documented default. The source is recorded so metadata never claims a
  // capability was inferred when it was not.
  const guestCheckout = resolveGuestCheckoutSupport({
    env: __ENV,
    capability: __ENV.BENCH_GUEST_CHECKOUT_CAPABILITY ?? null,
  });
  const guestCheckoutSupported = guestCheckout.supported;
  const signedInShare = Math.min(1, Math.max(0, Number(
    __ENV.BENCH_SIGNED_IN_SHARE ?? model.profile.signedInShare ?? 0.5,
  )));
  const metadata = {
    runId: __ENV.BENCH_RUN_ID || `${platform}-${phase}-${shape.seed}`,
    platform,
    phase,
    profile: profileName,
    run_profile: __ENV.BENCH_RUN_PROFILE || null,
    seed: shape.seed,
    seed_source: __ENV.BENCH_SEED ? 'BENCH_SEED' : 'profile',
    schedule: shapeMetadata(shape),
    journeyProfile: model.profileName,
    journeyAbandonScale: model.abandonScale,
    journeyWeights: model.weights,
    expectedSessionMs: Math.round(expectedSessionMs),
    guestCheckout,
    sizing: { preAllocatedVUs: scenario.preAllocatedVUs, maxVUs: scenario.maxVUs },
    duration: window,
    abort_on_slo: abortOnSlo,
    clientIpSimulation: clientIpMetadata(CLIENT_IP_SIMULATION),
  };

  return {
    options,
    shape,
    matrix,
    model,
    metadata,
    scenario,
    async setup() {
      const init = await runSetupInit({
        platform, phase, matrix, registry, baseState: state, metadata,
      });
      return { startedAt: Date.now(), init };
    },
    async runIteration(data) {
      const startedAt = data?.startedAt || Date.now();
      const second = Math.max(0, (Date.now() - startedAt) / 1000);
      const iteration = iterationInTest() ?? 0;
      // Queueing lag belongs to the session arrival, not to each step: record
      // it once and attribute it to the first executed step below.
      const actualStartMs = Date.now();
      const intendedStartMs = intendedArrivalMs(arrivalIndex, iteration, { startMs: startedAt });
      const arrivalLag = arrivalLagMs({ actualStartMs, intendedStartMs });
      recordArrivalLag(registry, { platform, phase, lagMs: arrivalLag });
      recordScheduleDeficit(registry, {
        platform, phase, second: Math.floor(second),
        offeredRps: rateAt(shape, second),
        startedRps: (iteration + 1) / Math.max(1e-6, (actualStartMs - startedAt) / 1000),
      });
      const vuState = vuStates.get(currentVuId(), state);
      const journeyName = pickJourney(shape.seed, iteration, model.weights);
      const journeySpec = model.journeys[journeyName];
      const identity = hashUnit(shape.seed, 'identity', iteration) < signedInShare ? 'customer' : 'guest';
      // A guest journey gets a fresh, isolated session view: it must never
      // inherit the VU's signed-in token, cart or order-ready flag from an
      // earlier iteration. Seeded handles (products, address, order) stay.
      const startsGuest = journeySpec.audience === 'guest'
        || journeySpec.audience === 'staff'
        || identity !== 'customer'
        || !vuState.session;
      const workingState = startsGuest
        ? { ...vuState, session: null, cartId: null, lineId: null, orderReady: false }
        : vuState;
      const session = startSession({
        model,
        journey: journeyName,
        seed: shape.seed,
        index: iteration,
        identity: startsGuest ? 'guest' : 'customer',
        guestCheckoutSupported,
        hasCart: Boolean(workingState.cartId),
        orderExists: Boolean(workingState.orderId || workingState.orderReady),
        env: __ENV,
      });
      recordSessionStarted(registry, {
        platform, phase, journey: journeyName, audience: session.spec.audience,
      });
      recordJourneyConcurrency(registry, {
        platform, phase, journey: journeyName, value: vusActive(),
      });
      recordScheduleRps(registry, { platform, phase, second: Math.floor(second), rps: rateAt(shape, second) });

      // One popularity index per session, seeded by the run seed and session
      // index. The hot pool stays authoritative, so this only shapes cold
      // product choices. Product rank is never tagged onto a metric.
      const catalogueSize = Array.isArray(workingState.productIds) ? workingState.productIds.length : 0;
      const popularityIndex = catalogueSize > 0
        ? buildPopularityIndex({ size: catalogueSize })
        : null;
      const sessionPopularity = popularityIndex
        ? buildSessionPopularity(popularityIndex, {
          seed: shape.seed, sessionIndex: iteration, affinitySize: 3, affinityStrength: 0.5,
        })
        : null;
      let productDraw = 0;
      let appliedArrivalLag = false;

      let guard = 0;
      while (!isComplete(session) && guard < 1000) {
        guard += 1;
        const next = nextStep(session);
        if (next.done) break;
        const step = next.step;
        const family = matrixFamilyForOperation(matrix, step.op);
        const requestTags = [];
        const httpImpl = createTaggedHttp({
          platform, phase, family, operation: step.op, route: step.op, step: 'journey', registry,
          dispatchId: dispatchIdFor({
            runId: metadata.runId, vuId: currentVuId(), iteration, stepOrdinal: next.stepOrdinal,
          }),
          onTags: (tags) => requestTags.push(tags),
        });
        const adapter = createAdapterHandle({
          platform, phase, family, operation: step.op, httpImpl,
          onDriverResult: (body, tags) => recordDriverResultMetrics(registry, body, tags),
        });
        const ctx = buildCtx({
          env: nonSecretEnv(__ENV),
          target: { baseUrl: __ENV.BENCH_BASE_URL || 'http://127.0.0.1:8080', nginx: true },
          dataset: CANONICAL_DATASET,
          adapter,
          run: {
            runId: metadata.runId, platform, profile: __ENV.BENCH_DEPLOY_PROFILE || 'oob',
            family, phase, seed: shape.seed, schedule: metadata.schedule,
          },
          http: httpImpl,
          fetch: httpImpl,
          state: workingState,
          pageSize: DEFAULT_PAGE_SIZE,
          hooks: { onTag: (tags) => requestTags.push(tags) },
        });
        const dispatcher = createDispatcher({
          adapter,
          ctx,
          matrix,
          onRecord: (record) => recordOperation(registry, {
            platform,
            phase,
            family: record.family,
            operation: record.operation,
            route: record.tags?.route || record.operation,
            step: record.tags?.step || 'journey',
            durationMs: record.durationMs,
            outcome: record.outcome,
            httpRequests: record.httpRequests,
            skipped: record.skipped,
          }),
        });
        const stepSecond = Math.max(0, (Date.now() - startedAt) / 1000);
        const flash = flashEventAt(shape, stepSecond);
        // `product_pool: hot` and flash windows win over popularity: hot SKUs
        // must still contend.
        const stepPool = step.product_pool || (family === 'checkout_hot' || flash ? 'hot' : 'cold');
        const productUniform = hashUnit(shape.seed, 'product', iteration, productDraw);
        productDraw += 1;
        const record = await dispatcher.dispatchCall({
          operation: step.op,
          family,
          args: journeyArgsForStep(step, workingState, {
            productPool: stepPool, popularity: sessionPopularity, uniform: productUniform,
          }),
        });
        absorbRecord(workingState, record);
        recordFunnelStage(registry, {
          platform, phase, journey: journeyName, stage: funnelStageForOperation(step.op),
        });
        recordJourneyStep(registry, {
          platform, phase, journey: journeyName, operation: step.op,
          durationMs: record.durationMs, outcome: record.outcome,
        });
        recordCorrectedDuration(registry, {
          platform, phase, family, operation: step.op,
          lagMs: appliedArrivalLag ? 0 : arrivalLag,
          durationMs: record.durationMs,
        });
        appliedArrivalLag = true;
        // Same success rule as the family runtime, deduplicated per order.
        recordOrderCompletedOnce(registry, workingState, record, {
          platform, phase, family,
        });
        applyStepResult(session, record);
        if (!isComplete(session) && next.thinkMs > 0) {
          recordThinkTime(registry, { platform, phase, thinkTimeMs: next.thinkMs });
          sleep(next.thinkMs / 1000);
        }
      }

      const atOperation = session.history.length ? session.history[session.history.length - 1].op : 'none';
      if (session.abandoned) {
        recordSessionAbandoned(registry, {
          platform, phase, journey: journeyName, reason: session.abandonReason, atOperation,
        });
      } else {
        recordSessionCompleted(registry, {
          platform, phase, journey: journeyName, outcome: 'completed',
        });
      }
    },
    handleSummary(data) {
      const duration = summaryDuration(data, shape);
      const metrics = data.metrics || {};
      const correction = arrivalCorrectionFromMetrics(metrics);
      const funnel = summarizeJourneyFunnel(metrics);
      const orders = summarizeOrders(metrics);
      const headline = headlineFor(data, shape, { duration, correction, funnel, orders });
      const payload = {
        schema: 'commerce-bench/harness-summary/2',
        run: metadata,
        ...headline,
        seed: metadata.seed,
        seed_source: metadata.seed_source,
        run_profile: metadata.run_profile,
        journey_profile: metadata.journeyProfile,
        abort_on_slo: metadata.abort_on_slo,
        duration,
        duration_seconds: duration.schedule_seconds,
        journeys: {
          profile: model.profileName,
          abandonScale: model.abandonScale,
          weights: model.weights,
          expectedSessionMs: Math.round(expectedSessionMs),
        },
        sizing: {
          expectedSessionSeconds: Math.round((expectedSessionMs / 1000) * 1000) / 1000,
          preAllocatedVUs: scenario.preAllocatedVUs,
          maxVUs: scenario.maxVUs,
          safetyFactor: Number(__ENV.BENCH_JOURNEY_SAFETY_FACTOR || 1.5),
        },
        metrics: collectMetricSummary(metrics, metricNames()),
        arrivalCorrection: correction,
        journey_funnel: funnel,
        journey_sessions: headline.journey_sessions,
        orders,
      };
      return {
        stdout: textSummary(data, platform, phase),
        [__ENV.BENCH_SUMMARY_PATH || 'harness-journey-summary.json']: boundedJson(payload),
      };
    },
  };
}
