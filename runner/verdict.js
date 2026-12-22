#!/usr/bin/env node
'use strict';

/**
 * verdict.js - build and validate results/<run-id>/verdict.json + status.json.
 *
 * The verdict matches schemas/verdict.schema.json. Numeric N/A values are -1
 * (the schema only allows numbers); the report renders negative values as N/A.
 * Every build writes a run lifecycle status (schemas/status.schema.json) with
 * state complete|invalid|aborted|smoke|diagnostic. Only complete runs are
 * evidence; invalid/aborted/smoke/diagnostic runs never emit clean-looking
 * invariants, oracles, nginx 5xx, orders or CPU numbers.
 *
 * Usage:
 *   verdict.js build    --run-dir DIR [--orders N] [--knee-p95-ms N]
 *   verdict.js validate FILE
 *   verdict.js show     FILE
 */

const fs = require('node:fs');
const path = require('node:path');
const bench = require('./lib/bench');
// The canonical SLO/knee implementation is harness/src/slo.js (ESM). Node's
// require(esm) loads it synchronously, the same bridge runner/plan.js uses for
// harness/src/matrix.js, so there is exactly one set of rules.
const sloImpl = require('../harness/src/slo.js');
const harnessMetrics = require('../harness/src/metrics.js');

const REQUIRED_INVARIANTS = ['negative_stock', 'oversold_orders', 'duplicate_captures', 'coupon_reuse'];
const STATUS_STATES = ['complete', 'invalid', 'aborted', 'smoke', 'diagnostic'];
const CHECK_STATUSES = ['pass', 'fail', 'warn', 'N/A'];

function usage() {
  const text = fs.readFileSync(__filename, 'utf8');
  const block = /\/\*\*([\s\S]*?)\*\//.exec(text);
  if (block) process.stderr.write(`${block[1].replace(/^ \* ?/gm, '').trim()}\n`);
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function typeMatches(value, type) {
  switch (type) {
    case 'object': return isObject(value);
    case 'array': return Array.isArray(value);
    case 'string': return typeof value === 'string';
    case 'number': return typeof value === 'number' && Number.isFinite(value);
    case 'integer': return Number.isInteger(value);
    case 'boolean': return typeof value === 'boolean';
    case 'null': return value === null;
    default: return true;
  }
}

/**
 * Minimal JSON-schema validator covering the subset used by
 * schemas/*.schema.json: type, required, properties, enum, items,
 * additionalProperties (schema), minimum. additionalProperties is true by
 * default, as in the schemas.
 */
function validateSchema(value, schema, at = '$') {
  const errors = [];
  if (!schema || typeof schema !== 'object') return errors;
  if (schema.type) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.some((type) => typeMatches(value, type))) {
      errors.push(`${at}: expected ${types.join('|')}, got ${Array.isArray(value) ? 'array' : value === null ? 'null' : typeof value}`);
      return errors;
    }
  }
  if (Array.isArray(schema.enum) && !schema.enum.some((item) => JSON.stringify(item) === JSON.stringify(value))) {
    errors.push(`${at}: ${JSON.stringify(value)} is not one of ${JSON.stringify(schema.enum)}`);
  }
  if (typeof schema.minimum === 'number' && typeof value === 'number' && value < schema.minimum) {
    errors.push(`${at}: ${value} is less than minimum ${schema.minimum}`);
  }
  if (isObject(value) && Array.isArray(schema.required)) {
    for (const key of schema.required) {
      if (!(key in value)) errors.push(`${at}: missing required property "${key}"`);
    }
  }
  if (isObject(value) && schema.properties) {
    for (const [key, childSchema] of Object.entries(schema.properties)) {
      if (key in value) errors.push(...validateSchema(value[key], childSchema, `${at}.${key}`));
    }
  }
  if (isObject(value) && isObject(schema.additionalProperties)) {
    const known = new Set(Object.keys(schema.properties || {}));
    for (const [key, child] of Object.entries(value)) {
      if (known.has(key)) continue;
      errors.push(...validateSchema(child, schema.additionalProperties, `${at}.${key}`));
    }
  }
  if (Array.isArray(value) && schema.items) {
    value.forEach((item, i) => errors.push(...validateSchema(item, schema.items, `${at}[${i}]`)));
  }
  return errors;
}

function loadSchema() {
  return bench.readJson(path.join(bench.REPO_ROOT, 'schemas', 'verdict.schema.json'));
}

function loadStatusSchema() {
  return bench.readJson(path.join(bench.REPO_ROOT, 'schemas', 'status.schema.json'));
}

function validateStatus(status, schema = loadStatusSchema()) {
  const errors = validateSchema(status, schema);
  if (isObject(status) && Array.isArray(status.checks) && schema?.properties?.checks?.items) {
    // validateSchema already checked the structure; keep this hook for callers.
  }
  return errors;
}

function evidenceStatusErrors(verdict) {
  const errors = [];
  if (!isObject(verdict) || !isObject(verdict.status)) {
    errors.push('$.status: missing run lifecycle status (status.json / verdict.status)');
    return errors;
  }
  const status = verdict.status;
  if (status.state !== 'complete') {
    errors.push(`$.status.state: run state is ${JSON.stringify(status.state)}, not complete evidence${status.reason ? ` (${status.reason})` : ''}`);
  }
  if (status.no_workload === true) {
    errors.push('$.status.no_workload: run recorded no workload');
  }
  for (const check of Array.isArray(status.checks) ? status.checks : []) {
    if (check && check.status === 'fail') {
      errors.push(`$.status.checks.${check.name || 'unknown'}: ${check.reason || 'failed'}`);
    }
  }
  return errors;
}

/** Schema + lifecycle validation for evidence use. */
function validateVerdictEvidence(verdict, schema = loadSchema()) {
  const errors = validateVerdict(verdict, schema);
  for (const error of evidenceStatusErrors(verdict)) {
    if (!errors.includes(error)) errors.push(error);
  }
  return [...new Set(errors)];
}

/**
 * Validate against schemas/verdict.schema.json. A verdict carrying a status
 * object must also satisfy schemas/status.schema.json. This is schema
 * validation only: a schema-valid verdict may still have state invalid /
 * aborted / smoke / diagnostic. Use validateVerdictEvidence (and the CLI
 * `validate` command) to reject non-complete runs as evidence.
 */
function validateVerdict(verdict, schema = loadSchema()) {
  const errors = validateSchema(verdict, schema);
  if (isObject(verdict) && isObject(verdict.status)) {
    for (const error of validateSchema(verdict.status, loadStatusSchema(), '$.status')) {
      if (!errors.includes(error)) errors.push(error);
    }
    // A run that carries a non-complete lifecycle status or failing checks is
    // schema-valid but must never validate as clean evidence. Legacy verdicts
    // without any status object remain schema-tolerated (the CLI validate
    // command additionally rejects missing status via validateVerdictEvidence).
    for (const error of evidenceStatusErrors(verdict)) {
      if (!errors.includes(error)) errors.push(error);
    }
  }
  return errors;
}

/* ------------------------------------------------------------------------- */
/* build helpers                                                             */
/* ------------------------------------------------------------------------- */

function readIfPresent(file, fallback = null) {
  return bench.fileExists(file) ? bench.readJson(file) : fallback;
}

function safeRead(file) {
  if (!bench.fileExists(file)) return { present: false, value: null, error: null };
  try {
    return { present: true, value: bench.readJson(file), error: null };
  } catch (error) {
    return { present: true, value: null, error };
  }
}

function numberOrNa(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : bench.NA;
}

function numberOrNull(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function firstDefined(...values) {
  for (const value of values) {
    if (value !== undefined && value !== null && value !== '') return value;
  }
  return null;
}

function dbDelta(before, after) {
  if (!before || !after || before.status !== 'ok' || after.status !== 'ok' || !before.data || !after.data) {
    return null;
  }
  const deltaFrom = (b, a, key) => {
    const rawB = b ? b[key] : undefined;
    const rawA = a ? a[key] : undefined;
    if (rawB === null || rawB === undefined || rawB === '' || rawA === null || rawA === undefined || rawA === '') return null;
    const bValue = Number(rawB);
    const aValue = Number(rawA);
    if (!Number.isFinite(bValue) || !Number.isFinite(aValue)) return null;
    return aValue - bValue;
  };
  if (before.engine === 'postgres') {
    const b = before.data.db || {};
    const a = after.data.db || {};
    const transactions = deltaFrom(b, a, 'xact_commit') === null && deltaFrom(b, a, 'xact_rollback') === null
      ? null
      : (deltaFrom(b, a, 'xact_commit') || 0) + (deltaFrom(b, a, 'xact_rollback') || 0);
    return {
      engine: 'postgres',
      transactions,
      commits: deltaFrom(b, a, 'xact_commit'),
      rollbacks: deltaFrom(b, a, 'xact_rollback'),
      reads: deltaFrom(b, a, 'tup_returned') === null && deltaFrom(b, a, 'tup_fetched') === null
        ? null : (deltaFrom(b, a, 'tup_returned') || 0) + (deltaFrom(b, a, 'tup_fetched') || 0),
      writes: deltaFrom(b, a, 'tup_inserted') === null && deltaFrom(b, a, 'tup_updated') === null && deltaFrom(b, a, 'tup_deleted') === null
        ? null
        : (deltaFrom(b, a, 'tup_inserted') || 0) + (deltaFrom(b, a, 'tup_updated') || 0) + (deltaFrom(b, a, 'tup_deleted') || 0),
      blks_read: deltaFrom(b, a, 'blks_read'),
      blks_hit: deltaFrom(b, a, 'blks_hit'),
      deadlocks: deltaFrom(b, a, 'deadlocks'),
      temp_bytes: deltaFrom(b, a, 'temp_bytes'),
      order_count: deltaFrom(before.data, after.data, 'order_count'),
    };
  }
  if (before.engine === 'mysql') {
    const b = before.data.status || {};
    const a = after.data.status || {};
    return {
      engine: 'mysql',
      transactions: deltaFrom(b, a, 'Com_commit') === null && deltaFrom(b, a, 'Com_rollback') === null
        ? null : (deltaFrom(b, a, 'Com_commit') || 0) + (deltaFrom(b, a, 'Com_rollback') || 0),
      queries: deltaFrom(b, a, 'Questions'),
      reads: deltaFrom(b, a, 'Innodb_rows_read') === null && deltaFrom(b, a, 'Com_select') === null
        ? null : (deltaFrom(b, a, 'Innodb_rows_read') || 0) + (deltaFrom(b, a, 'Com_select') || 0),
      writes: deltaFrom(b, a, 'Innodb_rows_inserted') === null && deltaFrom(b, a, 'Innodb_rows_updated') === null && deltaFrom(b, a, 'Innodb_rows_deleted') === null
        ? null
        : (deltaFrom(b, a, 'Innodb_rows_inserted') || 0) + (deltaFrom(b, a, 'Innodb_rows_updated') || 0) + (deltaFrom(b, a, 'Innodb_rows_deleted') || 0),
      buffer_pool_reads: deltaFrom(b, a, 'Innodb_buffer_pool_reads'),
      buffer_pool_read_requests: deltaFrom(b, a, 'Innodb_buffer_pool_read_requests'),
      deadlocks: deltaFrom(b, a, 'Innodb_deadlocks'),
      slow_queries: deltaFrom(b, a, 'Slow_queries'),
      order_count: deltaFrom(before.data, after.data, 'order_count'),
    };
  }
  return null;
}

function perOrder(value, orders) {
  if (!(orders > 0) || typeof value !== 'number' || !Number.isFinite(value)) return null;
  return value / orders;
}

function snapshotOrderCount(snapshot) {
  if (!snapshot || snapshot.status !== 'ok' || !snapshot.data) return null;
  const raw = snapshot.data.order_count;
  if (raw === null || raw === undefined || raw === '') return null;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : null;
}

function reconcileOrderCounts(k6 = {}, before = null, after = null) {
  const orders = numberOrNa(k6.orders_completed);
  const k6Orders = orders >= 0 ? orders : null;
  const beforeCount = snapshotOrderCount(before);
  const afterCount = snapshotOrderCount(after);
  let dbExact = null;
  let dbReason = null;
  if (beforeCount !== null && afterCount !== null) {
    if (afterCount >= beforeCount) dbExact = afterCount - beforeCount;
    else dbReason = `order_count went backwards (${beforeCount} -> ${afterCount})`;
  } else {
    dbReason = 'db-before/db-after order_count not available';
  }
  const comparable = k6Orders !== null && dbExact !== null;
  const delta = comparable ? k6Orders - dbExact : null;
  const discrepancy = comparable ? Math.abs(delta) > 0 : null;
  const status = comparable ? (discrepancy ? 'discrepancy' : 'ok') : 'N/A';
  const reason = comparable
    ? (discrepancy
      ? `k6 orders_completed (${k6Orders}) disagrees with DB exact order_count delta (${dbExact}) by ${delta}`
      : null)
    : `reconciliation N/A: ${k6Orders === null ? 'k6 orders_completed unavailable' : dbReason}`;
  return { k6_orders: k6Orders, db_exact_orders: dbExact, delta, discrepancy, status, reason };
}

/* ------------------------------------------------------------------------- */
/* optional evidence: journey funnel, payment states, oracles, chaos         */
/* ------------------------------------------------------------------------- */

function readJsonlIfPresent(file) {
  if (!bench.fileExists(file)) return [];
  const rows = [];
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      rows.push(JSON.parse(line));
    } catch { /* a torn last line is ignored; the rest is still evidence */ }
  }
  return rows;
}

/**
 * Normalize a journey funnel from an array of steps or a stage->counts map.
 * Unknown/missing counts stay null (N/A), never 0.
 */
function normalizeJourneyFunnel(value) {
  if (!value || typeof value !== 'object') return null;
  let steps = [];
  if (Array.isArray(value)) {
    steps = value;
  } else if (Array.isArray(value.steps)) {
    steps = value.steps;
  } else if (Array.isArray(value.stages)) {
    steps = value.stages;
  } else if (value.stages && typeof value.stages === 'object' && !Array.isArray(value.stages)) {
    steps = Object.entries(value.stages).map(([name, counts]) => (
      counts && typeof counts === 'object' && !Array.isArray(counts)
        ? { name, ...counts }
        : { name, entered: counts }
    ));
  } else {
    steps = Object.entries(value)
      .filter(([name, counts]) => name !== 'sessions' && name !== 'session'
        && (typeof counts === 'number' || (counts !== null && typeof counts === 'object' && !Array.isArray(counts))))
      .map(([name, counts]) => (typeof counts === 'number'
        ? { name, entered: counts }
        : { name, ...counts }));
  }
  const out = {};
  for (const step of steps) {
    if (!step || typeof step !== 'object') continue;
    const name = step.name || step.step || step.id || step.stage;
    if (!name) continue;
    out[name] = {
      entered: numberOrNull(step.entered ?? step.started ?? step.reached ?? step.count),
      completed: numberOrNull(step.completed ?? step.succeeded),
      abandoned: numberOrNull(step.abandoned ?? step.failed),
    };
  }
  return Object.keys(out).length ? out : null;
}

function normalizePaymentStates(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const out = {};
  for (const [state, count] of Object.entries(value)) {
    const n = numberOrNull(count);
    if (n !== null) out[state] = n;
  }
  return Object.keys(out).length ? out : null;
}

function normalizeJourneySessions(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const started = numberOrNull(value.started ?? value.entered ?? value.total);
  const completed = numberOrNull(value.completed);
  const abandoned = numberOrNull(value.abandoned);
  if (started === null && completed === null && abandoned === null) return null;
  return { started, completed, abandoned };
}

function journeyFunnelFromRun(runDir) {
  const direct = readIfPresent(path.join(runDir, 'journey-funnel.json'));
  const normalizedDirect = normalizeJourneyFunnel(direct);
  if (normalizedDirect) return normalizedDirect;
  const k6 = readIfPresent(path.join(runDir, 'k6-summary.json'), {});
  const normalizedK6 = normalizeJourneyFunnel(k6.journey_funnel);
  if (normalizedK6) return normalizedK6;
  const harness = readIfPresent(path.join(runDir, 'harness-summary.json'), {});
  return normalizeJourneyFunnel(
    harness.journey_funnel || harness.funnel || harness.journeyFunnel
      || harness.run?.journey_funnel || null,
  );
}

function journeySessionsFromRun(runDir) {
  const k6 = readIfPresent(path.join(runDir, 'k6-summary.json'), {});
  const fromK6 = normalizeJourneySessions(k6.journey_sessions);
  if (fromK6) return fromK6;
  const harness = readIfPresent(path.join(runDir, 'harness-summary.json'), {});
  return normalizeJourneySessions(
    harness.journey_sessions || harness.sessions || harness.run?.journey_sessions || null,
  );
}

/**
 * Summarize chaos.jsonl: applied windows, restores and errors. Returns null
 * when nothing was recorded, so the report can render N/A instead of zero.
 */
function summarizeChaos(rows) {
  if (!Array.isArray(rows) || !rows.length) return null;
  const faults = {};
  const windows = [];
  const restores = [];
  let errors = 0;
  for (const row of rows) {
    const fault = row.fault || 'unknown';
    const bucket = faults[fault] || (faults[fault] = { applied: 0, restored: 0, errors: 0 });
    if (row.status === 'error') { errors += 1; bucket.errors += 1; }
    if (row.action === 'apply') {
      bucket.applied += 1;
      windows.push({
        fault,
        target: row.target || null,
        at_seconds: numberOrNull(row.at_seconds),
        duration_seconds: numberOrNull(row.duration_seconds),
        started_at: row.ts || null,
        status: row.status || 'unknown',
        reason: row.reason || null,
      });
    } else if (row.action === 'restore') {
      bucket.restored += 1;
      restores.push({
        fault,
        target: row.target || null,
        status: row.status || 'unknown',
        reason: row.reason || null,
      });
    }
  }
  return {
    status: errors ? 'error' : 'ok',
    events: rows.length,
    errors,
    faults,
    windows,
    restores,
  };
}

function oracleEvidence(oraclesFile) {
  if (!oraclesFile || typeof oraclesFile !== 'object') return null;
  const values = {};
  for (const [name, row] of Object.entries(oraclesFile.oracles || {})) {
    values[name] = numberOrNa(row?.value);
  }
  return {
    status: oraclesFile.status || 'N/A',
    reason: oraclesFile.reason || null,
    violations: Array.isArray(oraclesFile.violations) ? oraclesFile.violations : [],
    values,
    payment_states: oraclesFile.payment_states
      && Object.keys(oraclesFile.payment_states).length ? oraclesFile.payment_states : null,
    classification: oraclesFile.oracle_classification || null,
  };
}

function capabilityGaps(platform) {
  const caps = readIfPresent(path.join(bench.adapterDir(platform), 'capabilities.json'), {});
  const gaps = [];
  for (const [name, entry] of Object.entries(caps.operations || {})) {
    if (entry && (entry.status === 'unsupported' || entry.status === 'partial')) {
      const reason = entry.reason || entry.notes || entry.status;
      gaps.push(`${name}: ${String(reason).replace(/\s+/g, ' ').slice(0, 240)}`);
    }
  }
  for (const gap of caps.semantic_gaps || []) gaps.push(`semantic: ${gap}`);
  return gaps;
}

/* ------------------------------------------------------------------------- */
/* SLO / knee evaluation                                                     */
/* ------------------------------------------------------------------------- */

/**
 * Runner-facing wrapper around the canonical harness/src/slo.js rules.
 * Nothing here re-implements a threshold: it only maps the runner step shape
 * (numeric rates, -1 N/A sentinels) onto the shared evaluator and back.
 */
function evaluateStepGate(step, { thresholds, invariants, oracles, unavailableReason = null } = {}) {
  if (unavailableReason) {
    return { status: 'N/A', missing: ['run'], violations: [], reasons: [unavailableReason] };
  }
  const slo = {
    p95Ms: thresholds.p95_ms,
    unexpectedErrorRate: thresholds.unexpected_error_rate,
    sustained5xx: thresholds.sustained_5xx,
  };
  const result = sloImpl.evaluateStep(step, slo, { invariants, oracles });
  const status = result.status === 'pass' ? 'pass' : (result.status === 'violation' ? 'fail' : 'N/A');
  const reasons = [];
  if (result.missing.length) reasons.push(`missing mandatory signal(s): ${result.missing.join(', ')}`);
  const inclusive = new Set(['unexpected_error_rate', 'http_req_failed_rate']);
  for (const violation of result.violations) {
    const comparator = inclusive.has(violation.metric) ? '>=' : '>';
    reasons.push(`${violation.metric} ${violation.observed} ${comparator} ${violation.threshold}`);
  }
  return { status, missing: result.missing, violations: reasons, reasons };
}

const PLATEAU_SECONDS = 300;

/**
 * Locked capacity-knee SLO from matrix.yaml (or its absence). Both names stay
 * as the harness expects: p95Ms, p99Ms, five_xx_timeout_rate,
 * maxDroppedIterationsFraction.
 */
function sloFromMatrix(matrixSlo = {}) {
  const source = isObject(matrixSlo) ? matrixSlo : {};
  const numeric = (value) => {
    if (value === undefined || value === null || value === '') return null;
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  };
  return {
    p95Ms: numeric(source.p95_ms ?? source.p95Ms) ?? 500,
    p99Ms: numeric(source.p99_ms ?? source.p99Ms) ?? 1500,
    five_xx_timeout_rate: numeric(
      source.five_xx_timeout_rate ?? source.fiveXxTimeoutRate,
    ) ?? 0.005,
    maxDroppedIterationsFraction: numeric(
      source.max_dropped_iterations_fraction ?? source.maxDroppedIterationsFraction,
    ) ?? 0.01,
  };
}

/**
 * Map harness/src/slo.js analyzePlateaus() onto the verdict knee document.
 * The harness owns the rules; this only shapes its result and never invents a
 * knee from a partial analysis.
 */
function kneeSummaryFromPlateau(plateau, stepsLength, failureRps) {
  const knee = isObject(plateau) && isObject(plateau.knee) ? plateau.knee : null;
  const missing = isObject(plateau) && Array.isArray(plateau.missing_signals)
    ? plateau.missing_signals : [];
  const numberOrNull = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : null);
  let status = 'N/A';
  let reason = null;
  if (knee) {
    status = 'determined';
  } else if (missing.includes('steps')) {
    status = 'invalid';
    reason = 'no measured steps: plateau analysis needs per-step windows from raw k6 samples';
  } else if (missing.length) {
    reason = `no knee: one or more measured steps have missing signal(s) (${missing.join(', ')})`;
  } else {
    reason = `no sustained ${PLATEAU_SECONDS}s plateau met every mandatory SLO gate`;
  }
  return {
    available: Boolean(knee),
    status,
    rps: knee ? numberOrNull(knee.offered_rps) : null,
    failure_rps: numberOrNull(failureRps),
    plateau_seconds: PLATEAU_SECONDS,
    p95_ms: knee ? numberOrNull(knee.p95_ms) : null,
    p99_ms: knee ? numberOrNull(knee.p99_ms) : null,
    five_xx_timeout_rate: knee ? numberOrNull(knee.five_xx_timeout_rate) : null,
    dropped_fraction: knee ? numberOrNull(knee.dropped_fraction) : null,
    steps: stepsLength,
    reason,
    missing_signals: missing,
  };
}

function normalizeStepErrors(rawErrors, rawStep = {}) {
  const errors = isObject(rawErrors) ? rawErrors : {};
  const statusCounts = isObject(rawStep.status_counts) ? rawStep.status_counts : {};
  const statusTotal = Object.values(statusCounts).reduce((sum, value) => sum + Number(value || 0), 0);
  const status429 = statusCounts['429'] !== undefined ? Number(statusCounts['429']) : bench.NA;
  const status5xx = Object.entries(statusCounts)
    .filter(([code]) => code.startsWith('5'))
    .reduce((sum, [, count]) => sum + Number(count || 0), 0);
  const deriveRate = (count) => (statusTotal > 0 && Number.isFinite(count) ? count / statusTotal : bench.NA);
  const unexpected = numberOrNa(
    errors.unexpected_error_rate ?? rawStep.unexpected_error_rate,
  );
  const httpStatus = harnessMetrics.summarizeHttpStatuses(statusCounts);
  const failed = numberOrNa(
    errors.http_req_failed_rate ?? rawStep.http_req_failed_rate ?? httpStatus.unexpected_rate ?? undefined,
  );
  const failedRaw = numberOrNa(errors.http_req_failed_rate_raw ?? rawStep.http_req_failed_rate_raw);
  const fiveXxRate = numberOrNa(errors.http_5xx_rate ?? rawStep.http_5xx_rate
    ?? (statusTotal > 0 ? status5xx / statusTotal : undefined));
  const rate429 = numberOrNa(errors.rate_limited_429_rate ?? rawStep.rate_limited_429_rate
    ?? (statusTotal > 0 ? deriveRate(Number(status429)) : undefined));
  const count429 = numberOrNa(errors.rate_limited_429_count ?? rawStep.rate_limited_429_count
    ?? (status429 >= 0 ? status429 : undefined));
  const nginx5xx = numberOrNa(
    errors.nginx_5xx ?? errors.sustained_5xx ?? rawStep.nginx_5xx ?? rawStep.sustained_5xx,
  );
  return {
    ...errors,
    unexpected_error_rate: unexpected,
    unexpected_error_rate_source: errors.unexpected_error_rate_source || (unexpected >= 0 ? 'step' : 'N/A'),
    http_req_failed_rate: failed,
    http_req_failed_rate_source: errors.http_req_failed_rate_source
      || (failed >= 0 ? (httpStatus.unexpected_rate !== null ? 'platform_status' : 'step') : 'N/A'),
    http_req_failed_rate_raw: failedRaw,
    http_status: httpStatus,
    http_5xx_rate: fiveXxRate,
    http_5xx_source: errors.http_5xx_source || (fiveXxRate >= 0 ? 'step' : 'N/A'),
    rate_limited_429_rate: rate429,
    rate_limited_429_count: count429,
    rate_limited_429_source: errors.rate_limited_429_source || (rate429 >= 0 ? 'step' : 'N/A'),
    expected_negative_rate: numberOrNa(errors.expected_negative_rate),
    retries: numberOrNa(errors.retries),
    checks_failed_rate: numberOrNa(errors.checks_failed_rate),
    nginx_5xx: nginx5xx,
  };
}

function normalizePerStep(rawStep, index, context) {
  const step = isObject(rawStep) ? rawStep : {};
  const errors = normalizeStepErrors(step.errors, step);
  const statusCounts = isObject(step.status_counts) ? step.status_counts : {};
  const invariants = isObject(step.invariants) ? step.invariants : context.invariant;
  const oracles = isObject(step.oracles) ? step.oracles : context.oracles;
  const p50 = numberOrNa(step.p50_ms);
  const p95 = numberOrNa(step.p95_ms);
  const p99 = numberOrNa(step.p99_ms);
  // Never present raw p95 as corrected. When no correction exists the
  // corrected field stays N/A (-1) and the raw value is surfaced separately.
  const correctedP95 = numberOrNa(step.corrected_p95_ms);
  const correctedMethod = correctedP95 >= 0 ? (step.corrected_p95_method || null) : null;
  const correctedSource = correctedP95 >= 0 ? (step.corrected_p95_source || null) : null;
  const correctedRawFallback = correctedP95 < 0 && p95 >= 0 ? p95 : null;
  // Keep the source window index when steps.json has one: analyzePlateaus uses
  // it to detect gaps between windows. The array position is only a fallback.
  const sourceIndex = numberOrNa(step.index);
  return {
    index: sourceIndex >= 0 ? sourceIndex : index,
    offered_rps: numberOrNa(step.offered_rps),
    scheduled_arrivals_per_s: numberOrNa(step.scheduled_arrivals_per_s ?? step.offered_rps),
    achieved_rps: numberOrNa(step.achieved_rps),
    achieved_rps_unit: step.achieved_rps_unit || 'N/A',
    family_ops_per_s: numberOrNa(step.family_ops_per_s),
    iterations_per_s: numberOrNa(step.iterations_per_s),
    http_req_rate: numberOrNa(step.http_req_rate),
    upstream_http_per_s: numberOrNa(step.upstream_http_per_s),
    p50_ms: p50,
    p95_ms: p95,
    corrected_p95_ms: correctedP95,
    corrected_p95_method: correctedMethod,
    corrected_p95_source: correctedSource,
    corrected_p95_raw_fallback: correctedRawFallback,
    corrected_p95_sample_unit: step.corrected_p95_sample_unit || null,
    p99_ms: p99,
    errors,
    status_counts: statusCounts,
    vus_max: numberOrNa(step.vus_max),
    dropped_iterations: numberOrNa(step.dropped_iterations),
    timeout_censored: Boolean(step.timeout_censored),
    timeout_censored_fields: Array.isArray(step.timeout_censored_fields) ? step.timeout_censored_fields : [],
    orders_reconciliation: isObject(step.orders_reconciliation) ? step.orders_reconciliation : context.ordersReconciliation,
    cpu_pct: numberOrNa(step.cpu_pct),
    mem_pct: numberOrNa(step.mem_pct),
    db: step.db || { status: 'N/A', reason: 'per-step db cost unavailable', cost_per_order: null },
    orders_completed: numberOrNa(step.orders_completed),
    iterations: numberOrNa(step.iterations),
    requests: numberOrNa(step.requests),
    window_seconds: numberOrNa(step.window_seconds),
    // Plateau analysis needs the exact latency samples and the measured flag;
    // warm-up/cooldown steps stay in the list but are excluded by slo.js.
    durations_ms: Array.isArray(step.durations_ms) ? step.durations_ms : [],
    ...(typeof step.measured === 'boolean' ? { measured: step.measured } : {}),
    duration_seconds: numberOrNa(step.duration_seconds ?? context.durationSeconds),
    _invariants: invariants,
    _oracles: oracles,
  };
}

function readPerStep(runDir, k6, harness) {
  const direct = readIfPresent(path.join(runDir, 'steps.json'));
  const candidates = [
    direct,
    k6.steps,
    harness.steps,
    harness.analysis && harness.analysis.steps,
    harness.verdict && harness.verdict.steps,
    harness.verdict && harness.verdict.analysis && harness.verdict.analysis.steps,
  ];
  for (const candidate of candidates) {
    if (Array.isArray(candidate) && candidate.length > 1) return candidate;
  }
  return null;
}

/* ------------------------------------------------------------------------- */
/* build                                                                     */
/* ------------------------------------------------------------------------- */

const STATE_PRIORITY = { complete: 0, diagnostic: 1, smoke: 2, invalid: 3, aborted: 4 };
const CHECK_PRIORITY = { pass: 1, 'N/A': 2, warn: 3, fail: 4 };

/**
 * bench.sh writes an initial placeholder status.json (state=invalid with no
 * checks) before the run starts so a crashed driver never looks complete. A
 * verdict build must not treat that placeholder as a completed failure, while
 * a real non-complete status (checks, failures, smoke/diagnostic/aborted) must
 * be respected.
 */
function isPlaceholderStatus(status) {
  if (!isObject(status) || status.state !== 'invalid') return false;
  const reasons = [status.reason, ...(Array.isArray(status.reasons) ? status.reasons : [])]
    .filter(Boolean).map((value) => String(value));
  const checks = Array.isArray(status.checks) ? status.checks : [];
  if (reasons.some((reason) => /placeholder|run initialized|has not completed yet/i.test(reason))) return true;
  if (!checks.length && !reasons.length) return true;
  return false;
}

function normalizeStatusCheck(check) {
  if (!isObject(check) || typeof check.name !== 'string' || !check.name.trim()) return null;
  const status = CHECK_STATUSES.includes(check.status) ? check.status : 'fail';
  return {
    name: check.name.trim(),
    status,
    detail: check.detail === undefined ? null : check.detail,
    reason: check.reason === undefined ? null : check.reason,
  };
}

function mergeStatusChecks(existingChecks = [], ownChecks = []) {
  const byName = new Map();
  for (const raw of [...existingChecks, ...ownChecks]) {
    const check = normalizeStatusCheck(raw);
    if (!check) continue;
    const previous = byName.get(check.name);
    if (!previous) { byName.set(check.name, check); continue; }
    const nextRank = CHECK_PRIORITY[check.status] || 0;
    const prevRank = CHECK_PRIORITY[previous.status] || 0;
    if (nextRank > prevRank) {
      byName.set(check.name, { ...check, reason: check.reason || previous.reason || null });
    } else if (nextRank === prevRank && check.reason && !previous.reason) {
      byName.set(check.name, { ...previous, detail: check.detail ?? previous.detail, reason: check.reason });
    }
  }
  return [...byName.values()];
}

function strongerState(a, b) {
  if (!a) return b || null;
  if (!b) return a;
  return (STATE_PRIORITY[b] || 0) > (STATE_PRIORITY[a] || 0) ? b : a;
}

function statusEffective(status) {
  if (!isObject(status)) return null;
  const state = STATUS_STATES.includes(status.state) ? status.state : 'invalid';
  const checks = Array.isArray(status.checks) ? status.checks : [];
  const failed = checks.filter((check) => check && check.status === 'fail');
  const noWorkload = status.no_workload === true || failed.some((check) => check.name === 'workload');
  if (state === 'complete' && (failed.length || noWorkload)) return 'invalid';
  return state;
}

function buildStatusDoc({
  runId, platform, profile, runProfile, phase, state, reason, reasons, checks, qualityIssues, noWorkload, errors = [],
}) {
  return {
    schema: 'commerce-bench/status/1',
    run_id: runId,
    state,
    reason: reason || null,
    reasons: reasons || [],
    platform: platform || 'unknown',
    profile,
    run_profile: runProfile ?? null,
    phase,
    generated_at: new Date().toISOString(),
    no_workload: Boolean(noWorkload),
    quality_issues: qualityIssues || [],
    checks: checks || [],
    ...(Array.isArray(errors) && errors.length ? { errors } : {}),
  };
}

function buildVerdict(opts) {
  const runDir = path.resolve(opts['run-dir']);
  const config = readIfPresent(path.join(runDir, 'config.json'), {});
  const manifest = readIfPresent(path.join(runDir, 'manifest.json'), {});
  const k6Info = safeRead(path.join(runDir, 'k6-summary.json'));
  const k6 = k6Info.value && isObject(k6Info.value) ? k6Info.value : {};
  const harnessInfo = safeRead(path.join(runDir, 'harness-summary.json'));
  const harness = harnessInfo.value && isObject(harnessInfo.value) ? harnessInfo.value : {};
  const resourceSummary = readIfPresent(path.join(runDir, 'resources-summary.json'), {});
  const invariantsInfo = safeRead(path.join(runDir, 'invariants.json'));
  const invariantsFile = invariantsInfo.value && isObject(invariantsInfo.value) ? invariantsInfo.value : {};
  const beforeInfo = safeRead(path.join(runDir, 'db-before.json'));
  const afterInfo = safeRead(path.join(runDir, 'db-after.json'));
  const before = beforeInfo.value;
  const after = afterInfo.value;
  const nginxInfo = safeRead(path.join(runDir, 'nginx-summary.json'));
  const nginx = nginxInfo.value && isObject(nginxInfo.value) ? nginxInfo.value : {};
  const oracleInfo = safeRead(path.join(runDir, 'oracles.json'));
  const oracleFile = oracleInfo.value;
  const existingStatusInfo = safeRead(path.join(runDir, 'status.json'));
  const existingStatusRaw = existingStatusInfo.value;
  // An unparseable sidecar is not "no sidecar": it is a hard invalid status.
  const existingStatusUnreadable = existingStatusInfo.present && Boolean(existingStatusInfo.error);
  const existingStatusPlaceholder = isPlaceholderStatus(existingStatusRaw);
  const existingStatus = isObject(existingStatusRaw) && !existingStatusPlaceholder && !existingStatusInfo.error
    ? existingStatusRaw : null;
  const existingRun = isObject(existingStatusRaw?.run) ? existingStatusRaw.run : {};

  const platform = config.platform;
  if (!platform) throw new Error('config.json is missing platform; run collect.js init first');
  const profile = config.profile || manifest.profile || existingRun.deployment_profile || existingRun.profile || existingStatusRaw?.profile || 'oob';
  const phase = config.phase || manifest.phase || existingRun.phase || existingStatusRaw?.phase || 'unknown';
  const runProfile = firstDefined(
    opts['run-profile'],
    config.run_profile,
    manifest.run_profile,
    manifest.config && manifest.config.run_profile,
    harness.run_profile,
    harness.runProfile,
    harness.run && harness.run.run_profile,
    existingStatusRaw?.run_profile,
    existingRun.run_profile,
  );
  const seed = firstDefined(
    opts.seed,
    config.seed,
    manifest.seed,
    manifest.config && manifest.config.seed,
    harness.seed,
    harness.run && harness.run.seed,
    existingStatusRaw?.seed,
    existingRun.seed,
  );
  const journeyProfile = firstDefined(
    config.journey_profile,
    manifest.journey_profile,
    manifest.config && manifest.config.journey_profile,
    harness.journey_profile,
    harness.journeyProfile,
    harness.run && harness.run.journeyProfile,
    harness.run && harness.run.journey_profile,
    existingStatusRaw?.journey_profile,
    existingRun.journey_profile,
  );
  const faultSource = firstDefined(
    config.fault_profile,
    manifest.fault_profile,
    harness.run && harness.run.fault_profile,
    config.fault_windows,
    manifest.fault_windows,
    harness.run && harness.run.fault_windows,
  );
  const paysFaultRate = firstDefined(
    config.payment_fault_rate,
    manifest.payment_fault_rate,
    harness.run && harness.run.payment_fault_rate,
  );
  const faultProfile = faultSource !== null
    ? faultSource
    : (paysFaultRate !== null ? { payment_fault_rate: paysFaultRate } : null);

  const runId = manifest.run_id || path.basename(runDir);
  const version = manifest.platform_version || 'unknown';

  /* lifecycle detection */
  const k6Present = k6Info.present && !k6Info.error;
  const k6SourceMissing = k6.source === 'missing';
  const k6Failed = [k6.k6_failed, config.k6_failed, manifest.k6_failed, harness.k6_failed, harness.run && harness.run.k6_failed]
    .some((value) => value === true);
  const abortMarker = [
    config.aborted, manifest.aborted, harness.aborted,
    config.state, manifest.state, config.status, manifest.status, harness.status,
  ].some((value) => ['aborted', 'interrupted', 'killed', 'oom', 'oomkill', 'crashed', 'crash'].includes(String(value || '').toLowerCase()));

  const markerText = [
    runProfile, config.phase, manifest.phase, config.kind, manifest.kind,
    config.run_label, path.basename(runDir),
  ].filter(Boolean).join(' ').toLowerCase();
  const isSmoke = /\bsmoke\b/.test(markerText)
    || ['smoke', 'smoke_test'].includes(String(runProfile || config.kind || manifest.kind || '').toLowerCase());
  const isDiagnostic = /\b(diag|diagnostic|mock)\b/.test(markerText)
    || ['diagnostic', 'diag', 'mock'].includes(String(runProfile || config.kind || manifest.kind || '').toLowerCase());

  const iterations = numberOrNa(k6.iterations);
  const httpReqs = numberOrNa(k6.http_reqs_count);
  const familyOps = numberOrNa(k6.family_ops_count);
  const workloadCounts = [iterations, httpReqs, familyOps]
    .filter((value) => typeof value === 'number' && Number.isFinite(value) && value >= 0);
  const workloadEvidence = workloadCounts.length > 0;
  const existingChecks = existingStatus && Array.isArray(existingStatus.checks) ? existingStatus.checks : [];
  const existingFailed = existingChecks.filter((check) => check && check.status === 'fail');
  const existingNoWorkload = Boolean(
    existingStatus && (existingStatus.no_workload === true
      || existingFailed.some((check) => check.name === 'workload')),
  );
  const existingState = existingStatus ? statusEffective(existingStatus) : null;
  const hasWorkload = !k6Failed && !existingNoWorkload && workloadCounts.some((value) => value > 0);
  const noWorkload = !hasWorkload;

  const checks = [];
  const qualityIssues = [];
  const failureReasons = [];
  const addCheck = (name, status, detail = null, reason = null, { quality = false } = {}) => {
    if (!CHECK_STATUSES.includes(status)) throw new Error(`invalid check status ${status}`);
    checks.push({ name, status, detail, reason });
    if (status === 'fail' && reason) failureReasons.push(`${name}: ${reason}`);
    if ((quality || status === 'N/A') && reason) qualityIssues.push(`${name}: ${reason}`);
  };

  addCheck('config', platform && profile ? 'pass' : 'fail', `${platform}/${profile}`,
    platform ? null : 'config.json is missing platform');
  if (existingStatusUnreadable) {
    addCheck('status', 'fail', 'unparseable status.json',
      `cannot parse status.json: ${existingStatusInfo.error.message}; the run lifecycle state is unknown and cannot be complete`);
  }
  if (!k6Info.present) {
    addCheck('k6_summary', 'fail', null, 'missing k6-summary.json');
  } else if (k6Info.error) {
    addCheck('k6_summary', 'fail', null,
      `cannot parse k6-summary.json: ${k6Info.error.message}; stack: ${k6Info.error.stack || ''}`.slice(0, 2000));
  } else if (k6SourceMissing) {
    addCheck('k6_summary', 'fail', 'source=missing', k6.reason || 'k6-summary.json has source=missing');
  } else {
    addCheck('k6_summary', 'pass', k6.source || 'unknown', null);
  }
  if (k6Failed) {
    addCheck('k6_exit', 'fail', 'k6_failed=true', k6.reason || 'k6 failed before or during the workload');
  } else {
    addCheck('k6_exit', 'pass', null, null);
  }
  if (!workloadEvidence) {
    addCheck('workload', 'fail', 'no iteration/request counts',
      'workload cannot be verified: k6-summary.json has no iteration or HTTP-request counts');
  } else if (!hasWorkload) {
    addCheck('workload', 'fail',
      `iterations=${iterations}, http_reqs=${httpReqs}, family_ops=${familyOps}`,
      'zero workload: no iterations or HTTP requests were recorded');
  } else {
    addCheck('workload', 'pass',
      `iterations=${iterations}, http_reqs=${httpReqs}, family_ops=${familyOps}`, null);
  }

  let state = 'complete';
  // k6_failed/abort markers mean the workload was interrupted, not merely that
  // the evidence is malformed: `aborted` is the documented lifecycle state for
  // that (an unparseable sidecar is `invalid`). Both are non-evidence; the
  // distinction preserves why the run stopped.
  if (k6Failed || abortMarker) state = 'aborted';
  else if (!k6Present || k6SourceMissing || !workloadEvidence || !hasWorkload) state = 'invalid';
  else if (isSmoke) state = 'smoke';
  else if (isDiagnostic) state = 'diagnostic';
  if (existingStatusUnreadable) state = 'invalid';
  if (existingState) state = strongerState(state, existingState);

  const maskMeasurements = !k6Present || k6SourceMissing || k6Failed || !workloadEvidence || !hasWorkload;

  /* k6 signals */
  const p50 = numberOrNa(k6.p50_ms);
  const p95 = numberOrNa(k6.p95_ms);
  const p99 = numberOrNa(k6.p99_ms);
  // Raw p95 is never relabelled as corrected: the fallback is explicit.
  const correctedP95 = numberOrNa(k6.corrected_p95_ms);
  const correctedMethod = correctedP95 >= 0 ? (k6.corrected_p95_method || null) : null;
  const correctedSource = correctedP95 >= 0 ? (k6.corrected_p95_source || null) : null;
  const correctedRawFallback = correctedP95 < 0 && p95 >= 0 ? p95 : null;
  const rawErrors = isObject(k6.errors) ? k6.errors : {};
  const errors = normalizeStepErrors(rawErrors, {});
  if (rawErrors.unexpected_error_rate_source) errors.unexpected_error_rate_source = rawErrors.unexpected_error_rate_source;
  if (rawErrors.http_req_failed_rate_source) errors.http_req_failed_rate_source = rawErrors.http_req_failed_rate_source;
  if (rawErrors.rate_limited_429_source) errors.rate_limited_429_source = rawErrors.rate_limited_429_source;
  if (rawErrors.http_5xx_source) errors.http_5xx_source = rawErrors.http_5xx_source;
  if (rawErrors.rate_limited_429_rate !== undefined) errors.rate_limited_429_rate = numberOrNa(rawErrors.rate_limited_429_rate);
  if (rawErrors.rate_limited_429_count !== undefined) errors.rate_limited_429_count = numberOrNa(rawErrors.rate_limited_429_count);
  const nginxFiveXx = !maskMeasurements && isObject(nginx) && nginx.status === 'ok'
    && typeof nginx.five_xx === 'number' && Number.isFinite(nginx.five_xx) && nginx.five_xx >= 0
    ? nginx.five_xx
    : bench.NA;
  errors.nginx_5xx = nginxFiveXx;

  const signalCheck = (name, value, label, { quality = true } = {}) => {
    if (maskMeasurements) {
      addCheck(name, 'N/A', null, `${label} is N/A: run has no valid workload (${state})`, { quality: false });
    } else if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
      addCheck(name, 'pass', value, null);
    } else {
      addCheck(name, 'N/A', null, `${label} is missing/unknown; it is N/A, never 0 and cannot pass an SLO`, { quality });
    }
  };
  signalCheck('p95_ms', p95, 'p95_ms');
  signalCheck('unexpected_error_rate', errors.unexpected_error_rate, 'unexpected_error_rate');
  signalCheck('http_req_failed_rate', errors.http_req_failed_rate, 'http_req_failed_rate');
  signalCheck('http_5xx_rate', errors.http_5xx_rate, 'http_5xx_rate');
  signalCheck('nginx_5xx', nginxFiveXx, 'nginx_5xx');
  signalCheck('rate_limited_429_rate', errors.rate_limited_429_rate, 'rate_limited_429_rate');
  // k6 only emits the dropped_iterations counter when it is > 0. A complete
  // export with real workload and no counter therefore means zero drops (the
  // same contract collect.js and summary.js use); without workload it is N/A.
  const droppedFromK6 = numberOrNa(k6.dropped_iterations);
  const droppedIterations = droppedFromK6 >= 0
    ? droppedFromK6
    : (!maskMeasurements && hasWorkload ? 0 : bench.NA);
  const droppedSource = droppedFromK6 >= 0 ? 'k6' : (droppedIterations >= 0 ? 'absent_zero' : 'N/A');
  if (maskMeasurements) {
    addCheck('dropped_iterations', 'N/A', null, `dropped_iterations is N/A: run has no valid workload (${state})`, { quality: false });
  } else if (droppedIterations >= 0) {
    addCheck('dropped_iterations', droppedIterations > 0 ? 'warn' : 'pass',
      droppedIterations,
      droppedIterations > 0 ? `${droppedIterations} scheduled arrivals were dropped` : null);
  } else {
    addCheck('dropped_iterations', 'N/A', null,
      'dropped_iterations is missing/unknown; open-loop capacity cannot be claimed', { quality: true });
  }

  /* invariants */
  const counters = isObject(invariantsFile.counters) ? invariantsFile.counters : {};
  const invariantsReason = invariantsFile.reason || null;
  const invariant = {};
  for (const key of ['negative_stock', 'oversold_orders', 'duplicate_captures', 'coupon_reuse', 'deadlocks']) {
    if (maskMeasurements || invariantsFile.status === 'error' || invariantsFile.status === 'N/A') {
      invariant[key] = bench.NA;
    } else {
      invariant[key] = numberOrNa(counters[key]);
    }
  }
  const requiredInvariantMissing = REQUIRED_INVARIANTS.filter((key) => !(invariant[key] >= 0));
  const invariantViolations = Object.entries(invariant).filter(([, value]) => value > 0).map(([key, value]) => `${key}:${value}`);
  if (maskMeasurements) {
    addCheck('invariants', 'N/A', null, `invariants are N/A: run has no valid workload (${state})`, { quality: false });
  } else if (!invariantsInfo.present) {
    addCheck('invariants', 'N/A', null, 'invariants.json missing; invariant counts are N/A (never 0)', { quality: true });
  } else if (invariantsInfo.error) {
    addCheck('invariants', 'N/A', null,
      `cannot parse invariants.json: ${invariantsInfo.error.message}`, { quality: true });
  } else if (invariantsFile.status === 'error') {
    addCheck('invariants', 'warn', invariantsFile.status,
      `invariant collection error: ${invariantsReason || 'unknown'}`, { quality: true });
  } else if (invariantsFile.status === 'N/A') {
    addCheck('invariants', 'N/A', invariantsFile.status, invariantsReason || 'invariants not available for this platform', { quality: true });
  } else if (requiredInvariantMissing.length) {
    addCheck('invariants', 'warn', `N/A required: ${requiredInvariantMissing.join(', ')}`,
      `required invariant counters are N/A (-1): ${requiredInvariantMissing.join(', ')}`, { quality: true });
  } else {
    addCheck('invariants', 'pass',
      invariantViolations.length ? `violations: ${invariantViolations.join(', ')}` : '0 violations', null);
  }

  /* oracles */
  let oracles = oracleEvidence(oracleFile);
  if (maskMeasurements) {
    oracles = {
      status: 'N/A',
      reason: `run ${state}: oracle/payment evidence is not from a valid workload`,
      violations: [],
      values: {},
      payment_states: null,
      classification: null,
    };
  }
  if (maskMeasurements) {
    addCheck('oracles', 'N/A', null, `oracles are N/A: run has no valid workload (${state})`, { quality: false });
  } else if (!oracles) {
    addCheck('oracles', 'N/A', null, 'oracles.json missing; oracle correctness is N/A (never zero)', { quality: true });
  } else if (oracles.status === 'error') {
    addCheck('oracles', 'warn', oracles.status, oracles.reason || 'oracle collection error', { quality: true });
  } else if (oracles.status === 'N/A') {
    addCheck('oracles', 'N/A', oracles.status, oracles.reason || 'oracles not mapped for this platform', { quality: true });
  } else {
    addCheck('oracles', 'pass', Object.keys(oracles.values || {}).length, null);
  }
  const oracleViolations = Object.entries(oracles?.values || {}).filter(([, value]) => value > 0).map(([name]) => name);

  let paymentStates = oracles?.payment_states
    || normalizePaymentStates(readIfPresent(path.join(runDir, 'payment-states.json')));
  const paymentStatesReason = paymentStates
    ? null
    : (maskMeasurements ? `run ${state}: payment states are not valid workload evidence`
      : 'no payment-state census (oracles.json payment_states or payment-states.json missing)');
  if (maskMeasurements) paymentStates = null;

  let journeyFunnel = journeyFunnelFromRun(runDir);
  const journeySessions = journeySessionsFromRun(runDir);
  let journeyFunnelReason = k6.journey_funnel_reason
    || harness.journey_funnel_reason
    || (journeyFunnel ? null : 'no journey funnel (journey-funnel.json, harness journey_funnel, bench_funnel_stage or bench_session_* counters)');
  if (maskMeasurements) {
    journeyFunnel = null;
    journeyFunnelReason = `run ${state}: journey funnel is not valid workload evidence`;
  }

  const chaos = summarizeChaos(readJsonlIfPresent(path.join(runDir, 'chaos.jsonl')));
  const chaosReason = chaos ? null : 'no chaos timeline (chaos.jsonl) in this run';

  /* DB / resources / orders */
  const db = dbDelta(before, after);
  const ordersOverride = opts.orders !== undefined && opts.orders !== null && Number.isFinite(Number(opts.orders))
    ? Number(opts.orders)
    : null;
  const k6Orders = ordersOverride !== null ? ordersOverride : numberOrNa(k6.orders_completed);
  const ordersReconciliation = maskMeasurements
    ? {
      k6_orders: null,
      db_exact_orders: null,
      delta: null,
      discrepancy: null,
      status: 'N/A',
      reason: `run ${state}: order reconciliation is not valid workload evidence`,
    }
    : (isObject(k6.orders_reconciliation)
      ? k6.orders_reconciliation
      : reconcileOrderCounts({ ...k6, orders_completed: k6Orders }, before, after));
  // DB-exact order count is primary where available; k6 is the secondary
  // estimate. A disagreement is preserved in orders_reconciliation and also
  // surfaced as a limitation, never averaged away.
  const dbExactOrders = !maskMeasurements
    && typeof ordersReconciliation?.db_exact_orders === 'number'
    && Number.isFinite(ordersReconciliation.db_exact_orders)
    && ordersReconciliation.db_exact_orders >= 0
    ? ordersReconciliation.db_exact_orders : null;
  const k6OrdersValid = !maskMeasurements && k6Orders >= 0 ? k6Orders : null;
  const ordersCompleted = dbExactOrders !== null
    ? dbExactOrders
    : (k6OrdersValid !== null ? k6OrdersValid : bench.NA);
  const ordersCompletedSource = dbExactOrders !== null
    ? 'db_exact'
    : (k6OrdersValid !== null ? 'k6' : 'N/A');
  const dbStep = maskMeasurements
    ? { status: 'N/A', reason: `run ${state}: DB cost per order is not valid workload evidence`, cost_per_order: null }
    : (db
      ? {
        ...db,
        orders: ordersCompleted > 0 ? ordersCompleted : bench.NA,
        orders_source: ordersCompletedSource,
        cost_per_order: ordersCompleted > 0 ? {
          transactions: perOrder(db.transactions, ordersCompleted),
          reads: perOrder(db.reads, ordersCompleted),
          writes: perOrder(db.writes, ordersCompleted),
          queries: perOrder(db.queries, ordersCompleted),
        } : null,
      }
      : { status: 'N/A', reason: 'no before/after database snapshot', cost_per_order: null });

  // Actual k6 elapsed/schedule time only. Plan config is not evidence of how
  // long the run actually took, so it is never substituted.
  const durationSeconds = (() => {
    const k6Duration = numberOrNa(k6.duration_seconds);
    return k6Duration > 0 ? k6Duration : bench.NA;
  })();
  const cpuPct = !maskMeasurements
    ? numberOrNa(resourceSummary.sut_cpu_pct_of_limit?.median)
    : bench.NA;
  const memPct = !maskMeasurements
    ? numberOrNa(resourceSummary.sut_memory_pct_of_limit?.median)
    : bench.NA;
  const upstreamHttpPerS = !maskMeasurements && isObject(nginx)
    && nginx.status === 'ok' && typeof nginx.requests === 'number' && nginx.requests >= 0
    && durationSeconds > 0
    ? nginx.requests / durationSeconds
    : bench.NA;

  const aggregateStep = {
    offered_rps: numberOrNa(k6.offered_rps),
    scheduled_arrivals_per_s: numberOrNa(k6.scheduled_arrivals_per_s ?? k6.offered_rps),
    achieved_rps: numberOrNa(k6.achieved_rps),
    achieved_rps_unit: k6.achieved_rps_unit || 'N/A',
    family_ops_per_s: numberOrNa(k6.family_ops_per_s),
    iterations_per_s: numberOrNa(k6.iterations_per_s),
    http_req_rate: numberOrNa(k6.http_req_rate),
    upstream_http_per_s: upstreamHttpPerS,
    p50_ms: p50,
    p95_ms: p95,
    corrected_p95_ms: correctedP95,
    corrected_p95_method: correctedMethod,
    corrected_p95_source: correctedSource,
    corrected_p95_raw_fallback: correctedRawFallback,
    corrected_p95_sample_unit: isObject(k6.arrival_correction) ? (k6.arrival_correction.samples_unit || null) : null,
    p99_ms: p99,
    errors,
    status_counts: maskMeasurements ? {} : (isObject(k6.status_counts) ? k6.status_counts : {}),
    vus_max: numberOrNa(k6.vus_max),
    dropped_iterations: droppedIterations,
    dropped_iterations_source: droppedSource,
    timeout_censored: Boolean(k6.timeout_censored),
    timeout_censored_fields: Array.isArray(k6.timeout_censored_fields) ? k6.timeout_censored_fields : [],
    orders_reconciliation: ordersReconciliation,
    cpu_pct: cpuPct,
    mem_pct: memPct,
    db: dbStep,
    orders_completed: ordersCompleted,
    orders_completed_source: ordersCompletedSource,
    orders_k6: k6OrdersValid,
    orders_db_exact: dbExactOrders,
    duration_seconds: durationSeconds,
  };

  const matrix = bench.loadYamlTolerant(path.join(bench.REPO_ROOT, 'matrix.yaml')).data || {};
  // Locked capacity-knee thresholds from matrix.yaml. Missing keys use the
  // locked defaults; there is no legacy 1000ms p95 fallback.
  const slo = sloFromMatrix(matrix.slo);
  if (opts['knee-p95-ms'] !== undefined) {
    const override = Number(opts['knee-p95-ms']);
    if (Number.isFinite(override) && override >= 0) slo.p95Ms = override;
  }
  const thresholds = {
    p95_ms: slo.p95Ms,
    unexpected_error_rate: Number(matrix.slo?.unexpected_error_rate ?? 0.01),
    sustained_5xx: Number(matrix.slo?.sustained_5xx ?? 0),
  };
  const context = { invariant, oracles, durationSeconds, ordersReconciliation };
  const perStepRaw = maskMeasurements ? null : readPerStep(runDir, k6, harness);
  let steps;
  let hasPerStep = false;
  if (perStepRaw) {
    hasPerStep = true;
    steps = perStepRaw.map((raw, index) => normalizePerStep(raw, index, context));
  } else {
    steps = [{ ...aggregateStep, _invariants: invariant, _oracles: oracles }];
  }

  /* SLO/knee evaluation */
  let kneeSummary;
  if (state !== 'complete' || maskMeasurements) {
    const reason = state !== 'complete'
      ? `run status is ${state}${failureReasons.length ? `: ${failureReasons.join('; ')}` : ''}; knee is not valid evidence`
      : 'run has no valid workload';
    for (const step of steps) {
      step.knee = false;
      step.knee_status = 'N/A';
      step.knee_reason = reason;
      step.slo_status = 'N/A';
      step.slo_reasons = [reason];
    }
    kneeSummary = {
      available: false,
      status: 'invalid',
      rps: null,
      failure_rps: null,
      plateau_seconds: PLATEAU_SECONDS,
      p95_ms: null,
      p99_ms: null,
      five_xx_timeout_rate: null,
      dropped_fraction: null,
      steps: steps.length,
      reason,
      missing_signals: ['run'],
    };
  } else if (!hasPerStep) {
    const evaluation = evaluateStepGate(steps[0], { thresholds, invariants: invariant, oracles });
    const reason = 'single aggregate step: per-step latency buckets from raw k6 samples are required for a capacity knee';
    steps[0].slo_status = evaluation.status;
    steps[0].slo_reasons = evaluation.reasons;
    steps[0].knee = false;
    steps[0].knee_status = 'N/A';
    steps[0].knee_reason = reason;
    kneeSummary = {
      available: false,
      status: 'N/A',
      rps: null,
      failure_rps: null,
      plateau_seconds: PLATEAU_SECONDS,
      p95_ms: null,
      p99_ms: null,
      five_xx_timeout_rate: null,
      dropped_fraction: null,
      steps: steps.length,
      reason,
      missing_signals: evaluation.missing,
    };
  } else {
    const gateSteps = steps.map((step) => ({
      ...step,
      invariants: step._invariants || invariant,
      oracles: step._oracles || oracles,
    }));
    // Step-level status is informational only: the canonical per-step
    // evaluator over every step, including warm-up/cooldown.
    const stepSlo = {
      p95Ms: slo.p95Ms,
      unexpectedErrorRate: thresholds.unexpected_error_rate,
      sustained5xx: thresholds.sustained_5xx,
    };
    // sustainedSteps=1 keeps the runner's first-failure reporting.
    const analysis = sloImpl.analyzeSteps(gateSteps, stepSlo, { sustainedSteps: 1 });
    const inclusive = new Set(['unexpected_error_rate', 'http_req_failed_rate']);
    const reasonsFor = (entry) => {
      const out = [];
      if (entry.missing.length) out.push(`missing mandatory signal(s): ${entry.missing.join(', ')}`);
      for (const violation of entry.violations) {
        const comparator = inclusive.has(violation.metric) ? '>=' : '>';
        out.push(`${violation.metric} ${violation.observed} ${comparator} ${violation.threshold}`);
      }
      return out;
    };
    steps.forEach((step, index) => {
      const entry = analysis.steps[index];
      const status = entry.status === 'pass' ? 'pass' : (entry.status === 'violation' ? 'fail' : 'N/A');
      const reasons = reasonsFor(entry);
      step.knee = Boolean(entry.knee);
      step.knee_status = status;
      step.knee_reason = entry.knee ? null : (reasons.length ? reasons.join('; ') : null);
      step.slo_status = status;
      step.slo_reasons = reasons;
    });
    // Failure point for capacity reporting: measured steps only, so a
    // warm-up/cooldown miss never becomes the reported failure RPS.
    const measuredSteps = gateSteps.filter((step) => step.measured !== false);
    const failureAnalysis = measuredSteps.length === gateSteps.length
      ? analysis
      : sloImpl.analyzeSteps(measuredSteps, stepSlo, { sustainedSteps: 1 });
    const failureRps = failureAnalysis.failure && failureAnalysis.failure.offered_rps >= 0
      ? failureAnalysis.failure.offered_rps : null;
    // Capacity knee: harness/src/slo.js plateau analysis over measured steps
    // only. Warm-up/cooldown steps (measured === false) are excluded there, so
    // a warm-up miss never blocks the knee.
    let plateau;
    try {
      plateau = sloImpl.analyzePlateaus(gateSteps, slo, { plateauSeconds: PLATEAU_SECONDS });
    } catch (error) {
      plateau = { complete: false, incomplete: true, knee: null, missing_signals: [], error };
    }
    kneeSummary = kneeSummaryFromPlateau(plateau, steps.length, failureRps);
    if (plateau.error) {
      kneeSummary.status = 'invalid';
      kneeSummary.reason = `plateau analysis failed: ${plateau.error.message}`;
    }
  }
  // durations_ms is analysis input only: keeping every latency sample in
  // verdict.json would bloat it enormously. measured stays as compact evidence.
  steps = steps.map(({ _invariants, _oracles, durations_ms, ...step }) => step);

  /* merge any pre-existing non-placeholder lifecycle status checks */
  if (existingStatus) {
    const existingReasons = [
      existingStatus.reason,
      ...(Array.isArray(existingStatus.reasons) ? existingStatus.reasons : []),
    ].filter(Boolean).map((value) => String(value));
    if (existingState && existingState !== 'complete') {
      state = strongerState(state, existingState);
      for (const reasonText of existingReasons) {
        if (!failureReasons.includes(reasonText)) failureReasons.push(reasonText);
      }
      for (const check of existingFailed) {
        const text = `${check.name || 'existing_check'}: ${check.reason || 'failed'}`;
        if (!failureReasons.some((item) => item.includes(check.name || '__none__'))) {
          failureReasons.push(text);
        }
      }
      if (!existingFailed.length && !existingReasons.length) {
        addCheck('existing_status', 'fail', existingState, `existing status.json is ${existingState}`);
      }
    }
  }
  const mergedChecks = mergeStatusChecks(existingChecks, checks);
  checks.length = 0;
  checks.push(...mergedChecks);
  const existingQuality = Array.isArray(existingStatus?.quality_issues) ? existingStatus.quality_issues : [];
  for (const issue of existingQuality) {
    if (!qualityIssues.includes(issue)) qualityIssues.push(issue);
  }
  const existingErrors = Array.isArray(existingStatus?.errors) ? existingStatus.errors : [];
  const statusErrors = [...existingErrors];
  for (const [code, error] of [
    ['status_parse', existingStatusInfo.error],
    ['k6_summary_parse', k6Info.error],
    ['invariants_parse', invariantsInfo.error],
    ['oracles_parse', oracleInfo.error],
    ['db_before_parse', beforeInfo.error],
    ['db_after_parse', afterInfo.error],
    ['nginx_parse', nginxInfo.error],
  ]) {
    if (!error) continue;
    if (statusErrors.some((entry) => entry && entry.code === code)) continue;
    statusErrors.push({ code, message: String(error.message || error), stack: error.stack || null });
  }

  /* limitations */
  const limitations = [];
  if (oracleViolations.length) limitations.push(`correctness oracle violations observed: ${oracleViolations.join(', ')}`);
  if (maskMeasurements) {
    limitations.push(`run status is ${state}: measurements, invariants, oracles and 5xx counts are N/A, not clean zeros${failureReasons.length ? ` (${failureReasons.join('; ')})` : ''}.`);
  }
  if (p99 < 0) limitations.push('p99 is N/A: the k6 summary export did not contain p(99); use a raw summary or configure a p99 threshold.');
  if (!Object.keys(maskMeasurements ? {} : (k6.status_counts || {})).length) limitations.push('HTTP status counts are N/A: the k6 summary export did not retain per-status submetrics; nginx-summary.json has proxy-side counts.');
  if (!db || maskMeasurements) limitations.push('DB cost per order is N/A: before/after database snapshots are missing, failed or not valid workload evidence.');
  if (!(ordersCompleted > 0)) limitations.push('orders_completed is N/A: no positive orders_completed metric was recorded.');
  if (invariantsFile.status && invariantsFile.status !== 'ok') limitations.push(`invariants: ${invariantsFile.status}${invariantsReason ? ` (${invariantsReason})` : ''}`);
  if (requiredInvariantMissing.length && !maskMeasurements) limitations.push(`required invariants N/A (-1): ${requiredInvariantMissing.join(', ')}`);
  if (!bench.adapterPresent(platform)) limitations.push(`adapters/${platform} is absent; all capabilities are N/A and this is never counted as a failure.`);
  if (k6.timeout_censored) limitations.push(`timeout-censored percentiles: ${(k6.timeout_censored_fields || []).join(', ')} pin at an adapter timeout and are artefacts.`);
  const correctedP95Reason = correctedP95 < 0
    ? (correctedRawFallback !== null
      ? `corrected p95 is N/A: no arrival correction or corrected-duration metric; raw p95 ${correctedRawFallback} is reported only as corrected_p95_raw_fallback`
      : 'corrected p95 is N/A: p95 and arrival-correction/corrected-duration evidence are missing')
    : null;
  if (correctedP95Reason && limitations.every((line) => !/corrected p95/i.test(line))) limitations.push(`corrected p95: ${correctedP95Reason}`);
  if (isObject(k6.arrival_correction) && k6.arrival_correction.samples_unit === 'corrected_samples') {
    limitations.push('arrival correction used corrected-duration operation samples, not arrivals: the dropped fraction mixes units and the corrected p95 is a lower-confidence upper bound');
  }
  if (!journeyFunnel) limitations.push(`journey funnel is N/A: ${journeyFunnelReason}`);
  if (k6.offered_rps_disagreement) {
    const d = k6.offered_rps_disagreement;
    limitations.push(`offered_rps sources disagree: schedule ${d.schedule} vs k6 executor options ${d.k6_options} (delta ${d.delta}); the k6 executor value is reported`);
  }
  if (ordersReconciliation && ordersReconciliation.discrepancy === true) limitations.push(`order count discrepancy: ${ordersReconciliation.reason}`);
  if (ordersReconciliation && ordersReconciliation.status === 'N/A' && !maskMeasurements) limitations.push(`order reconciliation: ${ordersReconciliation.reason}`);
  if (kneeSummary.status !== 'determined') limitations.push(`knee is ${kneeSummary.status === 'invalid' ? 'invalid' : 'N/A'}: ${kneeSummary.reason}`);
  for (const issue of qualityIssues) if (!limitations.some((line) => line.includes(issue))) limitations.push(`quality issue: ${issue}`);

  const stateReason = state === 'complete'
    ? null
    : (failureReasons.length
      ? failureReasons.join('; ')
      : `run is marked ${state}${runProfile ? ` (run_profile=${runProfile})` : ''}; it is not complete evidence`);
  if (state === 'complete' && qualityIssues.length) {
    // Complete evidence may still carry quality notes; they are explicit, not hidden.
  }
  const statusDoc = buildStatusDoc({
    runId,
    platform,
    profile,
    runProfile,
    phase,
    state,
    reason: stateReason,
    reasons: failureReasons,
    checks,
    qualityIssues,
    noWorkload,
    errors: statusErrors,
  });

  const verdict = {
    run_id: runId,
    platform,
    version,
    profile,
    family: phase,
    run_profile: runProfile,
    seed: seed === undefined ? null : seed,
    journey_profile: journeyProfile,
    fault_profile: faultProfile,
    status: statusDoc,
    steps,
    knee: kneeSummary,
    invariants: invariant,
    corrected_p95_reason: correctedP95Reason,
    journey_funnel: journeyFunnel,
    journey_funnel_reason: journeyFunnelReason,
    journey_sessions: journeySessions,
    payment_states: paymentStates,
    payment_states_reason: paymentStatesReason,
    oracles,
    chaos,
    chaos_reason: chaosReason,
    capabilities_gaps: capabilityGaps(platform),
    limitations,
    quality_issues: qualityIssues,
  };
  return verdict;
}

/* ------------------------------------------------------------------------- */
/* CLI                                                                       */
/* ------------------------------------------------------------------------- */

function parseArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith('--')) { opts._ = opts._ || []; opts._.push(arg); continue; }
    i += 1;
    if (i >= argv.length) throw new Error(`${arg} needs a value`);
    opts[arg.slice(2)] = argv[i];
  }
  return opts;
}

function main(argv) {
  const sub = argv[0];
  const opts = parseArgs(argv.slice(1));
  if (sub === 'build') {
    const verdict = buildVerdict(opts);
    const errors = validateVerdict(verdict);
    const runDir = path.resolve(opts['run-dir']);
    const statusPath = path.join(runDir, 'status.json');
    const previousStatus = safeRead(statusPath);
    const previousDoc = isObject(previousStatus.value) ? previousStatus.value : {};
    // Preserve run/artifacts/errors written by bench.sh or manifest.js while
    // replacing the lifecycle state/checks with the verdict's evaluated ones.
    const mergedStatus = { ...previousDoc, ...verdict.status };
    if (Array.isArray(previousDoc.errors) && previousDoc.errors.length && !Array.isArray(mergedStatus.errors)) {
      mergedStatus.errors = previousDoc.errors;
    }
    verdict.status = mergedStatus;
    const statusFile = bench.writeJson(statusPath, mergedStatus);
    if (errors.length) {
      // Never leave a stale clean-looking verdict.json next to an invalid run.
      fs.rmSync(path.join(runDir, 'verdict.json'), { force: true });
      bench.writeJson(path.join(runDir, 'verdict.invalid.json'), { verdict, errors });
      process.stderr.write(`[bench] verdict INVALID:\n  ${errors.join('\n  ')}\n`);
      process.exitCode = 1;
      return;
    }
    const file = bench.writeJson(path.join(runDir, 'verdict.json'), verdict);
    fs.rmSync(path.join(runDir, 'verdict.invalid.json'), { force: true });
    const state = verdict.status?.state || 'complete';
    if (state !== 'complete') {
      process.stderr.write(`[bench] verdict written but run is ${state}: ${verdict.status?.reason || 'not complete evidence'} (status=${statusFile}) -> ${file}\n`);
      process.exitCode = ['invalid', 'aborted'].includes(state) ? 1 : 0;
      return;
    }
    process.stderr.write(`[bench] verdict valid -> ${file} (status=${statusFile})\n`);
    return;
  }
  if (sub === 'validate') {
    const file = opts._?.[0];
    if (!file) throw new Error('usage: verdict.js validate FILE');
    const verdict = bench.readJson(file);
    const errors = validateVerdictEvidence(verdict);
    if (errors.length) {
      process.stderr.write(`INVALID ${file}\n  ${errors.join('\n  ')}\n`);
      process.exitCode = 1;
      return;
    }
    process.stderr.write(`OK ${file}\n`);
    return;
  }
  if (sub === 'show') {
    const file = opts._?.[0];
    if (!file) throw new Error('usage: verdict.js show FILE');
    process.stdout.write(`${JSON.stringify(bench.readJson(file), null, 2)}\n`);
    return;
  }
  usage();
  if (sub) throw new Error(`unknown subcommand: ${sub}`);
}

if (require.main === module) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`[bench] verdict error: ${error.message}\n${error.stack || ''}\n`);
    process.exit(2);
  }
}

module.exports = {
  validateSchema, validateVerdict, validateVerdictEvidence, validateStatus,
  loadSchema, loadStatusSchema, buildVerdict, buildStatusDoc, dbDelta, capabilityGaps,
  normalizeJourneyFunnel, journeyFunnelFromRun, journeySessionsFromRun,
  summarizeChaos, oracleEvidence, normalizePaymentStates, readJsonlIfPresent,
  reconcileOrderCounts, evaluateStepGate, sloFromMatrix, kneeSummaryFromPlateau,
  REQUIRED_INVARIANTS, STATUS_STATES,
};
