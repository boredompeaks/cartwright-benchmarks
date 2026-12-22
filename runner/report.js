#!/usr/bin/env node
'use strict';

/**
 * report.js - cross-platform comparison report.
 *
 * Reads verdict.json files (one or more run directories, or every
 * results/<run-id>/verdict.json under --results) and writes Markdown plus a
 * self-contained HTML report with simple SVG bar charts and tables.
 *
 * Repetitions are aggregated as median with min/max, per docs/FAIRNESS.md.
 * Missing or unmeasured values are printed as N/A, never as zero.
 *
 * Usage:
 *   report.js --run-dir DIR [--run-dir DIR...] [--out-dir DIR]
 *   report.js --results results/ [--out-dir DIR]
 *   report.js ... [--dry-run]
 *
 * Sweep helpers (used by sweep-gunicorn.sh):
 *   report.js --cells 2x8,4x4,4x8           print normalized Gunicorn cells
 *   report.js --run-dir DIR --summary-json   one JSON line per run (metrics)
 *   report.js --sweep-summary FILE [--out-dir DIR]
 *                                           JSONL -> summary.md + summary.csv
 *
 * BENCH_SWEEP_CELL labels summary-json rows; BENCH_ORDERS_TABLE (default
 * orders_order) selects the PostgreSQL table used for the DB orders counter.
 */

const fs = require('node:fs');
const path = require('node:path');
const bench = require('./lib/bench');

function usage() {
  const text = fs.readFileSync(__filename, 'utf8');
  const block = /\/\*\*([\s\S]*?)\*\//.exec(text);
  if (block) process.stderr.write(`${block[1].replace(/^ \* ?/gm, '').trim()}\n`);
}

function parseArgs(argv) {
  const opts = { runDirs: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      i += 1;
      if (i >= argv.length) throw new Error(`${arg} needs a value`);
      return argv[i];
    };
    switch (arg) {
      case '--run-dir': opts.runDirs.push(path.resolve(next())); break;
      case '--results': opts.results = path.resolve(next()); break;
      case '--out-dir': opts.outDir = path.resolve(next()); break;
      case '--dry-run': opts.dryRun = true; break;
      case '--cells': opts.cells = next(); break;
      case '--summary-json': opts.summaryJson = true; break;
      case '--sweep-summary': opts.sweepSummary = path.resolve(next()); break;
      case '-h': case '--help': usage(); process.exit(0); break;
      default: throw new Error(`unknown argument: ${arg}`);
    }
  }
  if (opts.cells === undefined && !opts.sweepSummary && !opts.runDirs.length && !opts.results) {
    throw new Error('one of --run-dir, --results, --cells or --sweep-summary is required');
  }
  return opts;
}

function discoverRunDirs(opts) {
  const dirs = new Set(opts.runDirs);
  if (opts.results) {
    if (!bench.dirExists(opts.results)) throw new Error(`results directory not found: ${opts.results}`);
    for (const entry of fs.readdirSync(opts.results, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const dir = path.join(opts.results, entry.name);
      // Include status-only directories so invalid/aborted runs are visible and
      // segregated with a reason, not silently dropped.
      if (bench.fileExists(path.join(dir, 'verdict.json'))
        || bench.fileExists(path.join(dir, 'status.json'))
        || bench.fileExists(path.join(dir, 'verdict.invalid.json'))) {
        dirs.add(dir);
      }
    }
  }
  return [...dirs].sort();
}

/**
 * Load run entries. A directory with status.json but no verdict.json is kept
 * with verdict=null so the report can show its state/reason as excluded.
 */
function loadVerdicts(runDirs) {
  return runDirs.map((dir) => {
    const verdictFile = path.join(dir, 'verdict.json');
    if (!bench.fileExists(verdictFile)) return { dir, verdict: null };
    try {
      return { dir, verdict: bench.readJson(verdictFile) };
    } catch (error) {
      return {
        dir,
        verdict: null,
        load_error: `verdict.json could not be parsed: ${error.message}`,
      };
    }
  });
}

const EXCLUDED_STATES = ['invalid', 'aborted', 'smoke', 'diagnostic'];
const VALID_STATES = ['complete', ...EXCLUDED_STATES];

function readStatusForEntry(entry) {
  if (!entry || !entry.dir) return { status: null, source: 'missing directory' };
  const file = path.join(entry.dir, 'status.json');
  if (bench.fileExists(file)) {
    try {
      return { status: bench.readJson(file), source: 'status.json' };
    } catch (error) {
      return {
        status: null,
        source: 'status.json',
        error: `status.json could not be parsed: ${error.message}`,
      };
    }
  }
  if (entry.verdict && entry.verdict.status && typeof entry.verdict.status === 'object') {
    return { status: entry.verdict.status, source: 'verdict.status' };
  }
  return { status: null, source: 'missing' };
}

/**
 * Classify one run as evidence (complete) or segregated non-evidence. A run
 * without status.json/verdict.status is legacy and treated as invalid: it
 * cannot be assumed to have executed a valid workload. A status claiming
 * complete while a check failed or no_workload is true is downgraded.
 */
function statusDescriptor(status, source) {
  if (!status || typeof status !== 'object') return null;
  const rawState = String(status.state || 'invalid');
  const state = VALID_STATES.includes(rawState) ? rawState : 'invalid';
  const checks = Array.isArray(status.checks) ? status.checks : [];
  const failed = checks.filter((check) => check && check.status === 'fail');
  let reason = status.reason || null;
  let effective = state;
  if (state === 'complete') {
    if (status.no_workload === true) {
      effective = 'invalid';
      reason = 'status claims complete but no_workload=true';
    } else if (failed.length) {
      effective = 'invalid';
      reason = `status claims complete but checks fail: ${failed
        .map((check) => `${check.name || 'unknown'}: ${check.reason || 'failed'}`).join('; ')}`;
    }
  }
  return {
    state: effective,
    reason,
    reasons: Array.isArray(status.reasons) ? status.reasons.map(String) : [],
    checks,
    failed,
    quality_issues: Array.isArray(status.quality_issues) ? status.quality_issues.map(String) : [],
    no_workload: status.no_workload === true || failed.some((check) => check && check.name === 'workload'),
    source,
  };
}

function combineStatusDescriptors(descriptors) {
  const present = descriptors.filter(Boolean);
  if (!present.length) return null;
  const priority = { complete: 0, diagnostic: 1, smoke: 2, invalid: 3, aborted: 4 };
  let strongest = present[0];
  for (const item of present.slice(1)) {
    if ((priority[item.state] ?? 0) > (priority[strongest.state] ?? 0)) strongest = item;
  }
  const reasons = [];
  for (const item of present) {
    for (const text of [item.reason, ...item.reasons]) {
      if (text && !reasons.includes(text)) reasons.push(text);
    }
  }
  const checksByName = new Map();
  for (const item of present) {
    for (const check of item.checks) {
      if (!check || !check.name) continue;
      const previous = checksByName.get(check.name);
      if (!previous || (check.status === 'fail' && previous.status !== 'fail')) {
        checksByName.set(check.name, check);
      }
    }
  }
  const failedChecks = [...checksByName.values()]
    .filter((check) => check.status === 'fail')
    .map((check) => `${check.name}: ${check.reason || 'failed'}`);
  const quality = [...new Set(present.flatMap((item) => item.quality_issues))];
  return {
    state: strongest.state,
    reason: strongest.reason || reasons[0] || null,
    reasons,
    checks: [...checksByName.values()],
    quality_issues: quality,
    no_workload: present.some((item) => item.no_workload),
    source: present.map((item) => item.source).join('+'),
    failed_checks: failedChecks,
  };
}

/**
 * Classify one run as evidence (complete) or segregated non-evidence. Both
 * status.json (bench.sh/manifest.js) and verdict.status (verdict.js) are
 * considered; the stricter state wins so one cannot mark the other's failed
 * run complete. A missing status is a legacy run and never evidence.
 */
function classifyEntry(entry) {
  if (!entry) return { state: 'invalid', reason: 'missing run entry', source: 'missing', checks: [], failed_checks: [] };
  if (!entry.verdict) {
    const loaded = readStatusForEntry({ dir: entry.dir });
    if (loaded.status && typeof loaded.status === 'object') {
      const combined = combineStatusDescriptors([statusDescriptor(loaded.status, loaded.source)]);
      const reason = entry.load_error || combined.reason
        || (bench.fileExists(path.join(entry.dir, 'verdict.invalid.json'))
          ? 'no verdict.json; verdict.invalid.json present'
          : 'no verdict.json in run directory');
      return {
        ...combined,
        // A status-only directory has no verdict evidence even if its status
        // state happens to say complete.
        state: combined.state === 'complete' ? 'invalid' : combined.state,
        reason: combined.state === 'complete' ? (reason || 'no verdict.json in run directory') : reason,
      };
    }
    const reason = entry.load_error
      || (bench.fileExists(path.join(entry.dir, 'verdict.invalid.json'))
        ? 'no verdict.json; verdict.invalid.json present'
        : 'no verdict.json in run directory');
    return { state: 'invalid', reason, source: 'missing verdict', checks: [], failed_checks: [] };
  }
  const loaded = readStatusForEntry(entry);
  if (loaded.error) {
    return { state: 'invalid', reason: loaded.error, source: loaded.source, checks: [], failed_checks: [] };
  }
  const sidecar = loaded.status && typeof loaded.status === 'object' ? loaded.status : null;
  const verdictStatus = entry.verdict.status && typeof entry.verdict.status === 'object'
    ? entry.verdict.status : null;
  const descriptors = [];
  if (sidecar) descriptors.push(statusDescriptor(sidecar, loaded.source));
  if (verdictStatus && verdictStatus !== sidecar) {
    descriptors.push(statusDescriptor(verdictStatus, 'verdict.status'));
  }
  const combined = combineStatusDescriptors(descriptors);
  if (!combined) {
    return {
      state: 'invalid',
      reason: 'missing run lifecycle status (status.json / verdict.status); legacy run is not evidence',
      source: 'missing',
      checks: [],
      failed_checks: [],
    };
  }
  return combined;
}

/* ------------------------------------------------------------------------- */
/* aggregation                                                               */
/* ------------------------------------------------------------------------- */

function stepOf(verdict) {
  return (verdict.steps && verdict.steps[0]) || {};
}

function durationOf(entry) {
  const step = stepOf(entry.verdict);
  if (typeof step.duration_seconds === 'number' && step.duration_seconds > 0) return step.duration_seconds;
  const config = bench.readJson(path.join(entry.dir, 'config.json'), {});
  if (typeof config.duration_seconds === 'number' && config.duration_seconds > 0) return config.duration_seconds;
  return null;
}

function measured(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function ordersPerMinute(entry) {
  const step = stepOf(entry.verdict);
  const orders = step.orders_completed;
  const duration = durationOf(entry);
  if (!measured(orders) || !duration) return null;
  return (orders / duration) * 60;
}

function readJsonIfPresent(file) {
  return bench.fileExists(file) ? bench.readJson(file) : null;
}

/* Table used by the n_tup_ins fallback; BENCH_ORDERS_TABLE also enables the
 * exact order_count in collect.js. */
function ordersTableName() {
  return process.env.BENCH_ORDERS_TABLE || 'orders_order';
}

function dbSnapshotPair(entry) {
  return {
    before: readJsonIfPresent(path.join(entry.dir, 'db-before.json')),
    after: readJsonIfPresent(path.join(entry.dir, 'db-after.json')),
  };
}

/**
 * Exact orders row count recorded by collect.js under data.order_count.
 * Absent in older snapshots; the caller then falls back to n_tup_ins.
 */
function orderCount(snapshot) {
  if (!snapshot || snapshot.status !== 'ok' || !snapshot.data) return null;
  const value = snapshot.data.order_count;
  return measured(value) ? value : null;
}

/**
 * n_tup_ins for one table in a PostgreSQL db-before/db-after snapshot.
 * This is only a fallback: it counts inserted rows, including inserts from
 * transactions that later rolled back.
 */
function ordersInsertCounter(snapshot, table) {
  if (!snapshot || snapshot.status !== 'ok' || !snapshot.data) return null;
  if (snapshot.engine !== 'postgres') return null;
  const tables = Array.isArray(snapshot.data.tables) ? snapshot.data.tables : [];
  const row = tables.find((item) => item && item.relname === table);
  const value = row ? row.n_tup_ins : null;
  return measured(value) ? value : null;
}

function exactOrderDelta(entry) {
  const { before, after } = dbSnapshotPair(entry);
  const first = orderCount(before);
  const last = orderCount(after);
  if (first === null || last === null || last < first) return null;
  return last - first;
}

function dbOrderInserts(entry, table = ordersTableName()) {
  const { before, after } = dbSnapshotPair(entry);
  const first = ordersInsertCounter(before, table);
  const last = ordersInsertCounter(after, table);
  if (first === null || last === null || last < first) return null;
  return last - first;
}

/**
 * Preferred DB order metric for one run: exact order_count delta when both
 * snapshots have it, otherwise the n_tup_ins approximation. A run never
 * reports both, so exact and approximate values are never mixed.
 */
function dbOrderMetrics(entry, table = ordersTableName()) {
  const duration = durationOf(entry);
  const exact = exactOrderDelta(entry);
  if (exact !== null) {
    return {
      count: exact,
      source: 'exact',
      per_minute: duration ? (exact / duration) * 60 : null,
    };
  }
  const approx = dbOrderInserts(entry, table);
  if (approx !== null) {
    return {
      count: approx,
      source: 'approx',
      per_minute: duration ? (approx / duration) * 60 : null,
    };
  }
  return { count: null, source: null, per_minute: null };
}

function dbOrdersPerMinute(entry, table = ordersTableName()) {
  return dbOrderMetrics(entry, table).per_minute;
}

function dbOrdersPerMinuteForSource(entry, source, table = ordersTableName()) {
  const metrics = dbOrderMetrics(entry, table);
  return metrics.source === source ? metrics.per_minute : null;
}

/* ------------------------------------------------------------------------- */
/* Gunicorn sweep helpers                                                    */
/* ------------------------------------------------------------------------- */

function parseCell(text) {
  const match = /^(\d+)x(\d+)$/i.exec(String(text).trim());
  if (!match) throw new Error(`invalid cell "${text}" (expected WxT, e.g. 2x8)`);
  const workers = Number(match[1]);
  const threads = Number(match[2]);
  if (!Number.isInteger(workers) || workers < 1 || !Number.isInteger(threads) || threads < 1) {
    throw new Error(`invalid cell "${text}" (workers and threads must be positive integers)`);
  }
  return { label: `${workers}x${threads}`, workers, threads };
}

function parseSweepCells(text) {
  const seen = new Set();
  const cells = [];
  for (const part of String(text).split(/[,\s]+/).filter(Boolean)) {
    const cell = parseCell(part);
    if (seen.has(cell.label)) continue;
    seen.add(cell.label);
    cells.push(cell);
  }
  return cells;
}

function summaryRow(entry) {
  const step = stepOf(entry.verdict);
  const orders = step.orders_completed;
  const dbOrders = dbOrderMetrics(entry);
  const comparative = comparativeInfo(entry);
  return {
    kind: 'run',
    cell: process.env.BENCH_SWEEP_CELL || null,
    run_id: entry.verdict.run_id || path.basename(entry.dir),
    dir: entry.dir,
    platform: entry.verdict.platform || null,
    profile: entry.verdict.profile || null,
    phase: entry.verdict.family || null,
    seed: entry.verdict.seed ?? null,
    run_profile: entry.verdict.run_profile ?? null,
    comparative: comparative.comparative,
    comparative_reason: comparative.reason,
    admin_families: comparative.admin_families,
    orders_completed: measured(orders) ? orders : null,
    duration_seconds: durationOf(entry),
    orders_per_min: ordersPerMinute(entry),
    db_orders: dbOrders.count,
    db_orders_source: dbOrders.source,
    db_orders_per_min: dbOrders.per_minute,
    db_orders_table: dbOrders.source === 'approx' ? ordersTableName() : null,
    knee_status: entry.verdict.knee?.status ?? step.knee_status ?? null,
    knee_rps: entry.verdict.knee?.rps ?? null,
    knee_reason: entry.verdict.knee?.reason ?? step.knee_reason ?? null,
    slo_status: step.slo_status ?? null,
    retries: measured(step.errors?.retries) ? step.errors.retries : null,
  };
}

function readSweepJsonl(file) {
  const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/).filter((line) => line.trim());
  return lines.map((line, index) => {
    try {
      return JSON.parse(line);
    } catch (error) {
      throw new Error(`${file}:${index + 1}: invalid JSON (${error.message})`);
    }
  });
}

function cellString(value) {
  if (value === null || value === undefined) return 'N/A';
  return String(value);
}

function cellNumber(value, digits = 2) {
  if (!measured(value)) return 'N/A';
  return fmt(value, digits);
}

function csvField(value) {
  const text = value === null || value === undefined ? '' : String(value);
  return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

function renderSweepCsv(entries) {
  const rows = entries.filter((entry) => entry.kind === 'run');
  const header = [
    'cell', 'run_id', 'platform', 'profile', 'phase', 'orders_completed',
    'duration_seconds', 'orders_per_min', 'db_orders', 'db_orders_source',
    'db_orders_per_min', 'db_orders_table',
  ];
  const lines = [header.join(',')];
  for (const row of rows) {
    lines.push(header.map((key) => csvField(row[key])).join(','));
  }
  return `${lines.join('\n')}\n`;
}

function renderSweepSummary(entries) {
  const meta = entries.find((entry) => entry.kind === 'meta') || {};
  const runs = entries.filter((entry) => entry.kind === 'run');
  const errors = entries.filter((entry) => entry.kind === 'cell_error');
  const cells = Array.isArray(meta.cells) && meta.cells.length
    ? meta.cells
    : [...new Set(runs.map((row) => row.cell).filter(Boolean))];
  const lines = [];
  lines.push('# Gunicorn worker x thread sweep');
  lines.push('');
  if (meta.sweep_id) lines.push(`- Sweep: \`${meta.sweep_id}\``);
  if (meta.generated_at) lines.push(`- Generated: ${meta.generated_at}`);
  if (meta.plan) lines.push(`- Plan: \`${meta.plan}\``);
  if (meta.k6_script) lines.push(`- k6 script: \`${meta.k6_script}\``);
  lines.push(`- Profile used when the sweep generated the plan: ${meta.profile || 'N/A'}`);
  lines.push(`- Cells: ${cells.length ? cells.join(', ') : 'N/A'}`);
  lines.push('');
  lines.push('## Metric definitions');
  lines.push('');
  lines.push('- **Orders completed/min** (primary) = `bench_orders_completed` from the k6 summary, divided by the measured step duration and multiplied by 60.');
  lines.push('- **DB-committed orders/min (exact)** = the delta of `data.order_count` between `db-before.json` and `db-after.json`, divided by the same duration and multiplied by 60. This is preferred whenever both snapshots carry the count.');
  lines.push(`- **DB-committed orders/min (approx.)** = the fallback when \`order_count\` is absent: the delta of \`pg_stat_user_tables.n_tup_ins\` for \`${ordersTableName()}\`, divided by the same duration and multiplied by 60.`);
  lines.push('- `n_tup_ins` counts inserted order rows, including inserts from transactions that later rolled back, so the approximate column is an upper bound, **not** a transaction-commit count. Each run contributes to exactly one DB column; exact and approximate values are never combined into one median.');
  lines.push(`- \`BENCH_ORDERS_TABLE\` selects the orders table (default \`orders_order\`); when set, \`collect.js\` also records the exact \`order_count\`.`);
  lines.push('- Missing snapshots, a missing orders table, a stats reset, or a non-PostgreSQL fallback render the affected DB column as `N/A`.');
  lines.push('- `N/A` means not measured. It is never treated as zero and never as a failure.');
  lines.push('');
  lines.push('## Per cell');
  lines.push('');
  const cellRows = cells.map((cell) => {
    const parsed = parseCell(cell);
    const rows = runs.filter((row) => row.cell === cell);
    const orders = bench.summarize(rows.map((row) => row.orders_per_min));
    const exact = bench.summarize(rows.filter((row) => row.db_orders_source === 'exact').map((row) => row.db_orders_per_min));
    const approx = bench.summarize(rows.filter((row) => row.db_orders_source === 'approx').map((row) => row.db_orders_per_min));
    return [
      cell, String(parsed.workers), String(parsed.threads), String(rows.length),
      summaryCell(orders), summaryCell(exact), summaryCell(approx),
    ];
  });
  if (cellRows.length) {
    lines.push(mdTable(
      ['Cell', 'Workers', 'Threads', 'Runs', 'Orders completed/min median (min-max)', 'DB-committed orders/min (exact) median (min-max)', 'DB-committed orders/min (approx.) median (min-max)'],
      cellRows,
    ));
  } else {
    lines.push('No cells were collected.');
  }
  lines.push('');
  lines.push('## Per run');
  lines.push('');
  if (runs.length) {
    lines.push(mdTable(
      ['Cell', 'Run', 'Platform', 'Profile', 'Phase', 'Orders completed', 'Duration (s)', 'Orders completed/min', 'DB orders (exact) / inserts (approx.)', 'DB source', 'DB-committed orders/min'],
      runs.map((row) => [
        cellString(row.cell), cellString(row.run_id), cellString(row.platform),
        cellString(row.profile), cellString(row.phase), cellNumber(row.orders_completed, 0),
        cellNumber(row.duration_seconds, 0), cellNumber(row.orders_per_min),
        cellNumber(row.db_orders, 0), cellString(row.db_orders_source),
        cellNumber(row.db_orders_per_min),
      ]),
    ));
  } else {
    lines.push('No runs were collected.');
  }
  lines.push('');
  if (errors.length) {
    lines.push('## Cell errors');
    lines.push('');
    for (const error of errors) lines.push(`- ${error.cell || 'unknown'}: ${error.error || 'failed'}`);
    lines.push('');
  }
  return `${lines.join('\n')}\n`;
}

function dbCost(entry, key) {
  const db = stepOf(entry.verdict).db;
  if (!db || !db.cost_per_order) return null;
  const value = db.cost_per_order[key];
  return measured(value) ? value : null;
}

/**
 * SLO error rate: bench_unexpected_error_rate only. It never falls back to
 * http_req_failed (different definition); when unexpected is unavailable the
 * value is N/A and the separate http_req_failed column shows what exists.
 */
function errorRate(entry) {
  const errors = stepOf(entry.verdict).errors || {};
  return measured(errors.unexpected_error_rate) ? errors.unexpected_error_rate : null;
}

function httpReqFailedRate(entry) {
  const errors = stepOf(entry.verdict).errors || {};
  return measured(errors.http_req_failed_rate) ? errors.http_req_failed_rate : null;
}

function rateLimited429Rate(entry) {
  const errors = stepOf(entry.verdict).errors || {};
  return measured(errors.rate_limited_429_rate) ? errors.rate_limited_429_rate : null;
}

function correctedP95(entry) {
  const step = stepOf(entry.verdict);
  return measured(step.corrected_p95_ms) ? step.corrected_p95_ms : null;
}

function correctedP95Methods(entries) {
  const methods = [...new Set(entries
    .map((entry) => stepOf(entry.verdict).corrected_p95_method)
    .filter((value) => typeof value === 'string' && value))];
  return methods.length ? methods.join(', ') : null;
}

function upstreamHttpRate(entry) {
  const step = stepOf(entry.verdict);
  if (measured(step.upstream_http_per_s)) return step.upstream_http_per_s;
  const nginx = readJsonIfPresent(path.join(entry.dir || '', 'nginx-summary.json'));
  const duration = durationOf(entry);
  if (nginx && nginx.status === 'ok' && measured(nginx.requests) && duration > 0) {
    return nginx.requests / duration;
  }
  return null;
}

function arrivalCorrectionSamples(entry) {
  const summary = readJsonIfPresent(path.join(entry.dir || '', 'k6-summary.json'));
  const ac = summary && (summary.arrival_correction || summary.arrivalCorrection);
  if (!ac || typeof ac !== 'object') return null;
  return measured(ac.samples) ? ac.samples : null;
}

function entryOrdersReconciliation(entry) {
  const step = stepOf(entry.verdict);
  if (step.orders_reconciliation && typeof step.orders_reconciliation === 'object') {
    return step.orders_reconciliation;
  }
  const summary = readJsonIfPresent(path.join(entry.dir || '', 'k6-summary.json'));
  if (summary && summary.orders_reconciliation && typeof summary.orders_reconciliation === 'object') {
    return summary.orders_reconciliation;
  }
  return null;
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`;
}

function pickDimension(...values) {
  for (const value of values) {
    if (value !== undefined && value !== null && value !== '') return value;
  }
  return 'unknown';
}

function pickOptional(...values) {
  for (const value of values) {
    if (value !== undefined && value !== null && value !== '') return value;
  }
  return undefined;
}

/**
 * Run dimensions beyond family+platform+deployment profile: run profile,
 * seed, journey profile and fault policy. A comparison group distinguishes
 * every one of them so different workloads are never silently pooled.
 */
function runDimensions(entry) {
  if (entry._dimensions) return entry._dimensions;
  const verdict = entry.verdict || {};
  const dir = entry.dir || '';
  const config = readJsonIfPresent(path.join(dir, 'config.json')) || {};
  const manifest = readJsonIfPresent(path.join(dir, 'manifest.json')) || {};
  const manifestConfig = isObject(manifest.config) ? manifest.config : {};
  const seed = pickDimension(
    verdict.seed, verdict.run_seed, manifest.seed, manifestConfig.seed, config.seed,
  );
  const journeyProfile = pickDimension(
    verdict.journey_profile, config.journey_profile, manifest.journey_profile,
    manifestConfig.journey_profile, manifestConfig.journeyProfile,
  );
  const runProfile = pickDimension(
    verdict.run_profile, config.run_profile, manifest.run_profile, manifestConfig.run_profile,
  );
  const fault = pickOptional(
    verdict.fault_profile, config.fault_profile, manifest.fault_profile, manifestConfig.fault_profile,
  );
  let faultSignature = 'unknown';
  if (fault !== undefined) {
    faultSignature = typeof fault === 'string' ? fault : stableStringify(fault);
  } else {
    const rate = pickOptional(
      verdict.payment_fault_rate, config.payment_fault_rate, manifest.payment_fault_rate,
      manifestConfig.payment_fault_rate,
    );
    const windows = pickOptional(
      verdict.fault_windows, config.fault_windows, manifest.fault_windows, manifestConfig.fault_windows,
    );
    if (rate !== undefined || windows !== undefined) {
      faultSignature = stableStringify({
        payment_fault_rate: rate === undefined ? null : rate,
        fault_windows: windows === undefined ? null : windows,
      });
    }
  }
  const dims = {
    seed: String(seed),
    journey_profile: String(journeyProfile),
    run_profile: String(runProfile),
    fault_signature: faultSignature,
  };
  entry._dimensions = dims;
  return dims;
}

function groupKeyOf(verdict, dims) {
  // Seed is a repetition label, not a grouping key: per-rep seeds must pool
  // into one group so the median (min-max) across independent reps is real.
  // Everything that changes the workload (journey, fault policy, run profile,
  // deployment profile) still separates groups.
  return [
    verdict.family || 'unknown',
    verdict.platform || 'unknown',
    verdict.profile || 'unknown',
    dims.run_profile,
    dims.journey_profile,
    dims.fault_signature,
  ].join('\u0000');
}

/**
 * Families measured by one run. verdict.js records the phase, not the family
 * list, so read config/manifest as written by bench.sh; fall back to the phase
 * name only for classification.
 */
function familiesOf(entry) {
  if (entry._families) return entry._families;
  const verdict = entry.verdict || {};
  const dir = entry.dir || '';
  const config = readJsonIfPresent(path.join(dir, 'config.json')) || {};
  const manifest = readJsonIfPresent(path.join(dir, 'manifest.json')) || {};
  const manifestConfig = isObject(manifest.config) ? manifest.config : {};
  const raw = verdict.families ?? config.families ?? manifest.families ?? manifestConfig.families;
  let families = [];
  if (Array.isArray(raw)) families = raw.map(String);
  else if (typeof raw === 'string') families = raw.split(/[,+:\s]+/).filter(Boolean);
  families = [...new Set(families.map((family) => family.trim()).filter(Boolean))].sort();
  entry._families = families;
  return families;
}

/**
 * Admin metrics are recorded for realism but are not comparable: staff/admin
 * identity pools differ per platform (128 on Cartwright, one shared admin on
 * one administrator on Woo, absent on Medusa). A run that measures the
 * admin family, or mixes it into a phase, is non-comparative as a whole because
 * its admin share cannot be separated from the aggregate metrics.
 */
function comparativeInfo(entry) {
  const verdict = entry.verdict || {};
  const family = String(verdict.family || '');
  const families = familiesOf(entry);
  // The recorded family list is authoritative. Only fall back to the phase
  // name when a legacy run has no family list at all.
  const admin = [...new Set(
    families.length
      ? families.filter((name) => /admin/i.test(name))
      : (/admin/i.test(family) ? [family] : []),
  )].sort();
  if (!admin.length) return { comparative: true, reason: null, admin_families: [] };
  const mixed = families.length > 1 || (families.length === 0 && !admin.includes(family));
  return {
    comparative: false,
    admin_families: admin,
    reason: mixed
      ? `measured mix includes ${admin.join(', ')}; the admin share cannot be separated from the aggregate metrics, so this group is excluded from the comparative score`
      : `${admin.join(', ')} family is measured but excluded from the comparative score: staff/admin identity pools are not comparable across platforms`,
  };
}

function summarizeMeasured(values) {
  return bench.summarize(values.map((value) => (measured(value) ? value : null)));
}

const KNEE_RANK = { determined: 0, 'N/A': 1, invalid: 2 };
const SLO_RANK = { pass: 0, 'N/A': 1, fail: 2 };

function worstLabel(labels, rank = {}) {
  const known = labels.filter((label) => typeof label === 'string' && label);
  if (!known.length) return null;
  return [...known].sort((a, b) => (rank[b] ?? -1) - (rank[a] ?? -1))[0];
}

function kneeFields(entries) {
  const kneeDocs = entries.map((entry) => (entry.verdict && entry.verdict.knee) || null);
  const stepKnees = entries.map((entry) => stepOf(entry.verdict));
  const labels = kneeDocs
    .map((doc, index) => doc?.status || stepKnees[index].knee_status)
    .filter(Boolean);
  const slo = stepKnees.map((step) => step.slo_status).filter(Boolean);
  const available = kneeDocs.filter((doc) => doc && doc.available === true);
  const retries = summarizeMeasured(stepKnees.map((step) => step.errors?.retries));
  return {
    knee_status: worstLabel(labels, KNEE_RANK),
    knee_rps: summarizeMeasured(available.map((doc) => doc.rps)),
    knee_failure_rps: summarizeMeasured(available.map((doc) => doc.failure_rps)),
    knee_reason: uniqueReason(entries, (entry) => entry.verdict.knee?.reason),
    slo_status: worstLabel(slo, SLO_RANK),
    slo_reasons: [...new Set(stepKnees.flatMap((step) => step.slo_reasons || []).filter(Boolean))].sort(),
    retries,
    knee_determined: available.length,
    knee_evidence: labels.length > 0 || slo.length > 0 || retries.count > 0,
  };
}

function aggregate(verdicts) {
  const groups = new Map();
  const segregated = [];
  const stateCounts = {};
  let evidenceCount = 0;
  for (const entry of verdicts) {
    const statusInfo = classifyEntry(entry);
    stateCounts[statusInfo.state] = (stateCounts[statusInfo.state] || 0) + 1;
    if (statusInfo.state !== 'complete') {
      const verdict = entry.verdict || {};
      const statusDoc = readStatusForEntry(entry).status || {};
      segregated.push({
        dir: entry.dir || null,
        run_id: verdict.run_id || statusDoc.run_id || path.basename(entry.dir || 'unknown'),
        platform: verdict.platform || statusDoc.platform || 'unknown',
        profile: verdict.profile || statusDoc.profile || 'unknown',
        phase: verdict.family || statusDoc.phase || 'unknown',
        run_profile: verdict.run_profile || statusDoc.run_profile || null,
        state: statusInfo.state,
        reason: statusInfo.reason || 'not complete evidence',
        source: statusInfo.source || null,
        checks: statusInfo.checks || [],
        failed_checks: (statusInfo.checks || [])
          .filter((check) => check && check.status === 'fail')
          .map((check) => `${check.name || 'unknown'}: ${check.reason || 'failed'}`),
      });
      continue;
    }
    evidenceCount += 1;
    const verdict = entry.verdict;
    const dims = runDimensions(entry);
    const key = groupKeyOf(verdict, dims);
    if (!groups.has(key)) {
      groups.set(key, {
        phase: verdict.family || 'unknown',
        platform: verdict.platform,
        profile: verdict.profile,
        ...dims,
        entries: [],
      });
    }
    groups.get(key).entries.push(entry);
  }

  const aggregated = [...groups.values()]
    .sort((a, b) => a.phase.localeCompare(b.phase)
      || a.platform.localeCompare(b.platform)
      || a.profile.localeCompare(b.profile)
      || a.run_profile.localeCompare(b.run_profile)
      || a.seed.localeCompare(b.seed)
      || a.journey_profile.localeCompare(b.journey_profile)
      || a.fault_signature.localeCompare(b.fault_signature))
    .map((group) => {
      const steps = group.entries.map((entry) => stepOf(entry.verdict));
      const seeds = [...new Set(group.entries
        .map((entry) => runDimensions(entry).seed)
        .filter((seed) => seed && seed !== 'undefined'))].sort();
      const units = [...new Set(group.entries
        .map((entry) => stepOf(entry.verdict).achieved_rps_unit)
        .filter((unit) => typeof unit === 'string' && unit && unit !== 'N/A'))];
      const warnings = [];
      if (group.entries.length < 2) {
        warnings.push(`n=${group.entries.length}: single repetition; no variance estimate and no confidence interval`);
      } else if (seeds.length < 2) {
        warnings.push(
          `n=${group.entries.length} but only ${seeds.length} distinct seed(s) (${seeds.join(', ') || 'unknown'}): `
          + 'same-seed replays are correlated, so the min-max spread is not an independent-repetition variance estimate',
        );
      } else if (seeds.length < group.entries.length) {
        warnings.push(
          `n=${group.entries.length} with ${seeds.length} distinct seeds: duplicate seeds are replays, not independent repetitions`,
        );
      }
      const unexpectedAvailable = group.entries.filter((entry) => errorRate(entry) !== null).length;
      const familyNames = [...new Set(group.entries.flatMap(familiesOf))].sort();
      const comparativeReasons = [...new Set(group.entries
        .map((entry) => comparativeInfo(entry).reason)
        .filter(Boolean))];
      const comparative = group.entries.every((entry) => comparativeInfo(entry).comparative);
      return {
        ...group,
        families: familyNames,
        comparative,
        comparative_reason: comparative ? null : comparativeReasons.join('; ') || 'non-comparative family',
        seed: seeds.length ? seeds.join(', ') : 'unknown',
        seeds,
        seed_count: seeds.length,
        independent_repetitions: seeds.length,
        repetitions: group.entries.length,
        ...kneeFields(group.entries),
        achieved_rps: summarizeMeasured(steps.map((s) => s.achieved_rps)),
        achieved_rps_unit: units.length ? units.join(', ') : 'N/A',
        offered_rps: summarizeMeasured(steps.map((s) => s.offered_rps)),
        iterations_per_s: summarizeMeasured(steps.map((s) => s.iterations_per_s)),
        family_ops_per_s: summarizeMeasured(steps.map((s) => s.family_ops_per_s)),
        http_req_rate: summarizeMeasured(steps.map((s) => s.http_req_rate)),
        upstream_http_per_s: summarizeMeasured(group.entries.map(upstreamHttpRate)),
        p50_ms: summarizeMeasured(steps.map((s) => s.p50_ms)),
        p95_ms: summarizeMeasured(steps.map((s) => s.p95_ms)),
        corrected_p95_ms: summarizeMeasured(steps.map((s) => s.corrected_p95_ms)),
        corrected_p95_methods: correctedP95Methods(group.entries),
        corrected_p95_reason: uniqueReason(group.entries, (entry) => entry.verdict.corrected_p95_reason),
        arrival_correction_samples: summarizeMeasured(group.entries.map(arrivalCorrectionSamples)),
        p99_ms: summarizeMeasured(steps.map((s) => s.p99_ms)),
        dropped_iterations: summarizeMeasured(steps.map((s) => s.dropped_iterations)),
        timeout_censored_count: group.entries.filter((entry) => stepOf(entry.verdict).timeout_censored === true).length,
        error_rate: summarizeMeasured(group.entries.map(errorRate)),
        error_rate_availability: unexpectedAvailable,
        http_req_failed_rate: summarizeMeasured(group.entries.map(httpReqFailedRate)),
        rate_limited_429_rate: summarizeMeasured(group.entries.map(rateLimited429Rate)),
        orders_per_min: summarizeMeasured(group.entries.map(ordersPerMinute)),
        db_orders_exact_per_min: summarizeMeasured(group.entries.map((e) => dbOrdersPerMinuteForSource(e, 'exact'))),
        db_orders_approx_per_min: summarizeMeasured(group.entries.map((e) => dbOrdersPerMinuteForSource(e, 'approx'))),
        db_transactions_per_order: summarizeMeasured(group.entries.map((e) => dbCost(e, 'transactions'))),
        db_reads_per_order: summarizeMeasured(group.entries.map((e) => dbCost(e, 'reads'))),
        db_writes_per_order: summarizeMeasured(group.entries.map((e) => dbCost(e, 'writes'))),
        invariants: {
          negative_stock: maxInvariant(group.entries, 'negative_stock'),
          oversold_orders: maxInvariant(group.entries, 'oversold_orders'),
          duplicate_captures: maxInvariant(group.entries, 'duplicate_captures'),
          coupon_reuse: maxInvariant(group.entries, 'coupon_reuse'),
          deadlocks: maxInvariant(group.entries, 'deadlocks'),
        },
        journey_funnel: aggregateJourney(group.entries),
        journey_funnel_reason: uniqueReason(group.entries, (entry) => entry.verdict.journey_funnel_reason),
        payment_states: aggregatePaymentStates(group.entries),
        payment_states_reason: uniqueReason(group.entries, (entry) => entry.verdict.payment_states_reason),
        oracle_results: aggregateOracles(group.entries),
        oracle_status: worstOracleStatus(group.entries),
        oracle_reason: uniqueReason(group.entries, (entry) => entry.verdict.oracles?.reason),
        oracle_classification: aggregateOracleClassification(group.entries),
        chaos: aggregateChaos(group.entries),
        chaos_reason: uniqueReason(group.entries, (entry) => entry.verdict.chaos_reason),
        redis: aggregateRedis(group.entries),
        request_reconciliation: reconcileRequests(group.entries),
        orders_reconciliation: group.entries.map((entry) => {
          const rec = entryOrdersReconciliation(entry);
          if (!rec) return null;
          return {
            ...rec,
            run_id: entry.verdict.run_id || path.basename(entry.dir || 'unknown'),
          };
        }).filter(Boolean),
        faults: aggregateFaults(group.entries),
        pg_statements: aggregatePgStatements(group.entries),
        container_cpu: aggregateContainerCpu(group.entries),
        gaps: [...new Set(group.entries.flatMap((entry) => entry.verdict.capabilities_gaps || []))].sort(),
        limitations: [...new Set(group.entries.flatMap((entry) => entry.verdict.limitations || []))].sort(),
        quality_issues: [...new Set(group.entries.flatMap((entry) => entry.verdict.quality_issues || []))].sort(),
        warnings,
      };
    });
  const comparative = aggregated.filter((group) => group.comparative);
  const nonComparative = aggregated.filter((group) => !group.comparative);
  comparative.nonComparative = nonComparative;
  comparative.segregated = segregated;
  comparative.statusSummary = {
    evidence: evidenceCount,
    excluded: segregated.length,
    total: verdicts.length,
    by_state: stateCounts,
  };
  comparative.headline = headlineRanking(comparative);
  return comparative;
}

/**
 * Cross-platform headline from comparable groups only. Ranks by median p95_ms
 * (lower is better), then median unexpected error rate; equal values share a
 * rank, so a tie is explicit. Admin groups never reach this function.
 */
function headlineRanking(groups) {
  const comparable = groups.filter((group) => group.comparative !== false);
  const platforms = [...new Set(comparable.map((group) => group.platform))].sort();
  const rows = platforms.map((platform) => {
    const platformGroups = comparable.filter((group) => group.platform === platform);
    return {
      platform,
      groups: platformGroups.length,
      p95_ms: bench.median(platformGroups.map((group) => group.p95_ms?.median).filter(measured)),
      error_rate: bench.median(platformGroups.map((group) => group.error_rate?.median).filter(measured)),
      achieved_rps: bench.median(platformGroups.map((group) => group.achieved_rps?.median).filter(measured)),
      rank: null,
    };
  });
  const ranked = rows
    .filter((row) => row.p95_ms !== null)
    .sort((a, b) => a.p95_ms - b.p95_ms
      || ((a.error_rate ?? Infinity) - (b.error_rate ?? Infinity))
      || a.platform.localeCompare(b.platform));
  let previous = null;
  let previousRank = 0;
  ranked.forEach((row, index) => {
    const key = `${row.p95_ms}\u0000${row.error_rate ?? 'N/A'}`;
    if (key !== previous) {
      previousRank = index + 1;
      previous = key;
    }
    row.rank = previousRank;
  });
  const ties = [...new Set(rows.filter((row) => row.rank !== null).map((row) => row.rank))]
    .map((rank) => rows.filter((row) => row.rank === rank))
    .filter((tied) => tied.length > 1)
    .map((tied) => tied.map((row) => row.platform).sort());
  return {
    metric: 'median p95_ms (lower is better), then median unexpected error rate',
    comparative_groups: comparable.length,
    excluded_groups: groups.length - comparable.length,
    rows: rows.sort((a, b) => (a.rank ?? Infinity) - (b.rank ?? Infinity) || a.platform.localeCompare(b.platform)),
    ties,
  };
}

function uniqueReason(entries, getter) {
  const reasons = [...new Set(entries.map(getter).filter((value) => typeof value === 'string' && value.trim()))];
  return reasons.length ? reasons.join('; ') : null;
}

function maxInvariant(entries, key) {
  const values = entries
    .map((entry) => (entry.verdict.invariants || {})[key])
    .filter((value) => typeof value === 'number' && value >= 0);
  return values.length ? Math.max(...values) : null;
}

function aggregateJourney(entries) {
  const names = new Set();
  for (const entry of entries) {
    for (const name of Object.keys(entry.verdict.journey_funnel || {})) names.add(name);
  }
  const out = {};
  for (const name of [...names].sort()) {
    const rows = entries
      .map((entry) => (entry.verdict.journey_funnel || {})[name])
      .filter(Boolean);
    out[name] = {
      entered: bench.summarize(rows.map((row) => row.entered)),
      completed: bench.summarize(rows.map((row) => row.completed)),
      abandoned: bench.summarize(rows.map((row) => row.abandoned)),
    };
  }
  return out;
}

function aggregatePaymentStates(entries) {
  const states = new Set();
  for (const entry of entries) {
    for (const state of Object.keys(entry.verdict.payment_states || {})) states.add(state);
  }
  const out = {};
  for (const state of [...states].sort()) {
    out[state] = bench.summarize(entries.map((entry) => (entry.verdict.payment_states || {})[state]));
  }
  return out;
}

function aggregateOracles(entries) {
  const names = new Set();
  for (const entry of entries) {
    for (const name of Object.keys(entry.verdict.oracles?.values || {})) names.add(name);
  }
  const out = {};
  for (const name of [...names].sort()) {
    const values = entries
      .map((entry) => (entry.verdict.oracles?.values || {})[name])
      .filter((value) => typeof value === 'number' && value >= 0);
    out[name] = values.length ? Math.max(...values) : null;
  }
  return out;
}

/** Worst collection status per group: error beats N/A beats ok. */
function worstOracleStatus(entries) {
  const statuses = entries.map((entry) => entry.verdict.oracles?.status).filter(Boolean);
  if (!statuses.length) return null;
  if (statuses.includes('error')) return 'error';
  if (statuses.includes('N/A')) return 'N/A';
  return 'ok';
}

function percentile95(values) {
  const nums = values.filter((value) => typeof value === 'number' && Number.isFinite(value)).sort((a, b) => a - b);
  if (!nums.length) return null;
  const index = (nums.length - 1) * 0.95;
  const lower = Math.floor(index);
  const upper = Math.ceil(index);
  if (lower === upper) return nums[lower];
  return nums[lower] + (nums[upper] - nums[lower]) * (index - lower);
}

function latencyStats(values) {
  const nums = values.filter((value) => typeof value === 'number' && Number.isFinite(value));
  return {
    count: nums.length,
    median_ms: nums.length ? bench.median(nums) : null,
    p95_ms: percentile95(nums),
  };
}

/**
 * Before/during/after latency around each chaos window, from the k6 JSON
 * sample export when it exists (BENCH_K6_JSON_OUT=1). Windows without
 * per-sample data stay null and render as N/A.
 */
function chaosLatencySegments(entry) {
  const windows = entry.verdict.chaos?.windows || [];
  if (!windows.length) return null;
  const file = path.join(entry.dir, 'k6.json');
  if (!bench.fileExists(file)) return null;
  const benchSamples = [];
  const httpSamples = [];
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    if (!line.trim()) continue;
    let point;
    try { point = JSON.parse(line); } catch { continue; }
    if (point.type !== 'Point' || !point.data) continue;
    const t = Date.parse(point.data.time);
    const value = Number(point.data.value);
    if (!Number.isFinite(t) || !Number.isFinite(value)) continue;
    if (point.metric === 'bench_op_duration_ms') benchSamples.push({ t, value });
    else if (point.metric === 'http_req_duration') httpSamples.push({ t, value });
  }
  const samples = benchSamples.length ? benchSamples : httpSamples;
  const metric = benchSamples.length ? 'bench_op_duration_ms' : httpSamples.length ? 'http_req_duration' : null;
  if (!samples.length) return null;
  return windows.map((window) => {
    const start = Date.parse(window.started_at);
    const durationMs = Number(window.duration_seconds) * 1000;
    if (!Number.isFinite(start) || !(durationMs > 0)) return null;
    const segment = (from, to) => latencyStats(
      samples.filter((sample) => sample.t >= from && sample.t < to).map((sample) => sample.value),
    );
    return {
      metric,
      before: segment(start - durationMs, start),
      during: segment(start, start + durationMs),
      after: segment(start + durationMs, start + 2 * durationMs),
    };
  });
}

function aggregateChaos(entries) {
  const windows = [];
  let runs = 0;
  let errors = 0;
  for (const entry of entries) {
    const chaos = entry.verdict.chaos;
    if (!chaos) continue;
    runs += 1;
    errors += Number(chaos.errors) || 0;
    const latency = chaosLatencySegments(entry);
    (chaos.windows || []).forEach((window, i) => {
      windows.push({
        ...window,
        run_id: entry.verdict.run_id || path.basename(entry.dir),
        latency: latency?.[i] || null,
      });
    });
  }
  return { runs, errors, windows };
}

/* ------------------------------------------------------------------------- */
/* Redis, request reconciliation and fault evidence                          */
/* ------------------------------------------------------------------------- */

const REDIS_METRICS = [
  'used_memory_bytes', 'maxmemory_bytes', 'memory_pct', 'hit_rate',
  'keyspace_hits', 'keyspace_misses', 'evicted_keys', 'expired_keys',
  'instantaneous_ops_per_sec', 'connected_clients', 'blocked_clients',
  'rejected_connections', 'total_commands_processed', 'slowlog_entries',
];

function worstStatus(statuses, order = ['error', 'partial', 'ok', 'N/A']) {
  for (const status of order) if (statuses.includes(status)) return status;
  return null;
}

function aggregateRedis(entries) {
  const docs = entries.map((entry) => readJsonIfPresent(path.join(entry.dir, 'redis.json'))).filter(Boolean);
  if (!docs.length) return null;
  const summaries = docs.map((doc) => doc.summary).filter((summary) => summary && typeof summary === 'object');
  const metrics = {};
  for (const key of REDIS_METRICS) metrics[key] = bench.summarize(summaries.map((summary) => summary[key]));
  return {
    status: worstStatus(docs.map((doc) => doc.status)),
    reason: docs.map((doc) => doc.reason).find(Boolean) || null,
    metrics,
  };
}

function mib(value) {
  if (!measured(value)) return 'N/A';
  return (value / (1024 * 1024)).toFixed(1);
}

function percent(value) {
  if (!measured(value)) return 'N/A';
  return `${value.toFixed(1)}%`;
}

function redisTable(groups) {
  if (!groups.some((g) => g.redis)) return null;
  const na = ['N/A', 'N/A', 'N/A', 'N/A', 'N/A', 'N/A', 'N/A', 'N/A', 'N/A', 'N/A', 'N/A', 'N/A', 'N/A', 'N/A'];
  return {
    headers: [
      'Phase', 'Platform', 'Profile', 'Status', 'Used mem (MiB)', 'Max mem (MiB)', 'Mem %',
      'Hit rate', 'Evicted', 'Expired', 'Ops/s', 'Clients', 'Blocked', 'Rejected conns',
      'Commands', 'Slowlog',
    ],
    rows: groups.map((g) => {
      if (!g.redis) return [g.phase, g.platform, g.profile, 'N/A', ...na];
      const m = g.redis.metrics || {};
      return [
        g.phase, g.platform, g.profile, g.redis.status,
        summaryCell(m.used_memory_bytes, 1, mib),
        summaryCell(m.maxmemory_bytes, 1, mib),
        summaryCell(m.memory_pct, 1, percent),
        summaryCell(m.hit_rate, 4, fmtRate),
        summaryCell(m.evicted_keys, 0),
        summaryCell(m.expired_keys, 0),
        summaryCell(m.instantaneous_ops_per_sec, 1),
        summaryCell(m.connected_clients, 0),
        summaryCell(m.blocked_clients, 0),
        summaryCell(m.rejected_connections, 0),
        summaryCell(m.total_commands_processed, 0),
        summaryCell(m.slowlog_entries, 0),
      ];
    }),
  };
}

function k6DispatchCount(entry) {
  const normalized = readJsonIfPresent(path.join(entry.dir, 'k6-summary.json'));
  if (measured(normalized?.http_reqs_count)) return normalized.http_reqs_count;
  const raw = readJsonIfPresent(path.join(entry.dir, 'k6-summary.raw.json'));
  const count = raw?.metrics?.http_reqs?.count;
  return measured(count) ? count : null;
}

/**
 * Reconcile k6 dispatches (adapter-driver calls) with Nginx upstream requests.
 * The residual is dispatch fan-out (one dispatch -> several upstream calls)
 * plus health/home probes that never come from k6.
 */
function reconcileRequests(entries) {
  const rows = [];
  for (const entry of entries) {
    const k6 = k6DispatchCount(entry);
    const nginx = readJsonIfPresent(path.join(entry.dir, 'nginx-summary.json'));
    const upstream = measured(nginx?.requests) ? nginx.requests : null;
    if (k6 === null && upstream === null) continue;
    const headerPresent = nginx?.dispatch_header_present === true;
    const dispatchLines = headerPresent && measured(nginx?.dispatch_lines) ? nginx.dispatch_lines : null;
    const uniqueDispatchIds = headerPresent && measured(nginx?.unique_dispatch_ids)
      ? nginx.unique_dispatch_ids : null;
    rows.push({
      run_id: entry.verdict.run_id || path.basename(entry.dir),
      k6_dispatches: k6,
      nginx_upstream: upstream,
      dispatch_lines: dispatchLines,
      unique_dispatch_ids: uniqueDispatchIds,
      fanout: dispatchLines !== null && measured(k6) && k6 > 0 && upstream !== null
        ? upstream / k6 : null,
      residual: measured(k6) && upstream !== null ? upstream - k6 : null,
      dispatch_header_present: headerPresent,
    });
  }
  return rows.length ? rows : null;
}

function requestReconciliationTable(groups) {
  const rows = [];
  for (const g of groups) {
    for (const row of g.request_reconciliation || []) {
      rows.push([
        row.run_id, g.phase, g.platform, g.profile,
        fmt(row.k6_dispatches, 0), fmt(row.nginx_upstream, 0),
        row.dispatch_header_present ? fmt(row.dispatch_lines, 0) : 'N/A',
        row.dispatch_header_present ? fmt(row.unique_dispatch_ids, 0) : 'N/A',
        row.dispatch_header_present ? fmt(row.fanout) : 'N/A',
        fmt(row.residual, 0),
      ]);
    }
  }
  if (!rows.length) return null;
  return {
    headers: [
      'Run', 'Phase', 'Platform', 'Profile', 'k6 dispatches', 'Nginx upstream',
      'Nginx lines with did', 'Unique dids', 'Fan-out', 'Residual',
    ],
    rows,
  };
}

function boundedStack(stack) {
  const lines = String(stack || '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean).slice(0, 8);
  const text = lines.join(' | ');
  return text.length > 800 ? `${text.slice(0, 800)}...` : text;
}

function readFaults(entry) {
  const file = path.join(entry.dir, 'faults.jsonl');
  if (!bench.fileExists(file)) return null;
  const records = [];
  let invalid = 0;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      records.push(JSON.parse(line));
    } catch {
      invalid += 1;
    }
  }
  return { records, invalid };
}

function aggregateFaults(entries) {
  let present = false;
  const out = {
    runs: 0,
    injected: 0,
    matches: 0,
    invalid: 0,
    by_classification: {},
    expected_fault: 0,
    mismatch_product_bug: 0,
    mismatch_harness: 0,
    stacks: [],
  };
  for (const entry of entries) {
    const data = readFaults(entry);
    if (!data) continue;
    present = true;
    out.runs += 1;
    out.invalid += data.invalid;
    for (const record of data.records) {
      out.injected += 1;
      const classification = record.classification
        || (record.match === true ? 'expected_fault' : 'mismatch_product_bug');
      out.by_classification[classification] = (out.by_classification[classification] || 0) + 1;
      if (record.match === true) {
        out.matches += 1;
      } else if (classification === 'mismatch_harness') {
        out.mismatch_harness += 1;
      } else if (classification === 'expected_fault') {
        // A mismatch the injected scenario was supposed to explain: visible,
        // but not a product bug.
        out.expected_fault += 1;
      } else {
        out.mismatch_product_bug += 1;
      }
      if (record.match !== true) {
        const observed = record.observed || {};
        out.stacks.push({
          run_id: entry.verdict.run_id || path.basename(entry.dir),
          dispatch_id: record.dispatchId || null,
          order_id: record.orderId || null,
          scenario: record.scenario || null,
          classification,
          error_name: observed.errorName || null,
          sqlstate: observed.sqlstate || null,
          provider_state: observed.providerState || null,
          stack: boundedStack(observed.stack),
        });
      }
    }
  }
  return present ? out : null;
}

function truncateQuery(query, limit = 160) {
  const text = String(query || '').replace(/\s+/g, ' ').trim();
  return text.length > limit ? `${text.slice(0, limit)}...` : text;
}

/**
 * Top-10 pg_stat_statements rows per run, from pg-capacity.json. Percent is
 * of total statement time (the summary total when present, else the rows).
 */
function aggregatePgStatements(entries) {
  const runs = [];
  for (const entry of entries) {
    const doc = readJsonIfPresent(path.join(entry.dir, 'pg-capacity.json'));
    const statements = doc?.sections?.statements;
    if (!Array.isArray(statements)) continue;
    const summary = doc.sections.statements_summary || {};
    const totalMs = measured(summary.total_exec_time_ms)
      ? summary.total_exec_time_ms
      : statements.reduce((sum, row) => sum + (Number(row?.total_exec_time) || 0), 0);
    const rows = statements
      .filter((row) => row && typeof row === 'object')
      .map((row) => ({
        calls: Number(row.calls) || 0,
        mean_ms: Number.isFinite(Number(row.mean_exec_time)) ? Number(row.mean_exec_time) : null,
        total_ms: Number(row.total_exec_time) || 0,
        shared_hit: Number(row.shared_blks_hit) || 0,
        shared_read: Number(row.shared_blks_read) || 0,
        temp_blocks: (Number(row.temp_blks_read) || 0) + (Number(row.temp_blks_written) || 0),
        wal_bytes: Number(row.wal_bytes) || 0,
        query: row.query || '',
      }))
      .sort((a, b) => b.total_ms - a.total_ms)
      .slice(0, 10)
      .map((row, index) => ({
        ...row,
        rank: index + 1,
        total_s: row.total_ms / 1000,
        pct_time: totalMs > 0 ? (row.total_ms / totalMs) * 100 : null,
      }));
    runs.push({
      run_id: entry.verdict.run_id || path.basename(entry.dir),
      status: doc.sections.statements_status || (rows.length ? 'ok' : 'N/A'),
      reason: doc.sections.statements_reason
        || (rows.length ? null : 'no pg_stat_statements rows recorded'),
      rows,
    });
  }
  return runs.length ? runs : null;
}

function pgStatementsTable(groups) {
  const rows = [];
  for (const g of groups) {
    for (const run of g.pg_statements || []) {
      if (!run.rows.length) {
        rows.push([
          g.phase, g.platform, g.profile, 'N/A', 'N/A', 'N/A', 'N/A', 'N/A',
          'N/A', 'N/A', 'N/A', run.reason || 'N/A',
        ]);
        continue;
      }
      for (const row of run.rows) {
        rows.push([
          g.phase, g.platform, g.profile, String(row.rank), fmt(row.calls, 0),
          fmt(row.mean_ms), fmt(row.total_s), fmt(row.pct_time),
          `${fmt(row.shared_hit, 0)}/${fmt(row.shared_read, 0)}`,
          fmt(row.temp_blocks, 0), fmt(row.wal_bytes, 0), truncateQuery(row.query),
        ]);
      }
    }
  }
  if (!rows.length) return null;
  return {
    headers: [
      'Phase', 'Platform', 'Profile', 'Rank', 'Calls', 'Mean ms', 'Total s',
      '% stmt time', 'Shared hit/read', 'Temp blocks', 'WAL bytes', 'Query',
    ],
    rows,
  };
}

const CONTAINER_CPU_GROUPS = ['app', 'db', 'redis', 'nginx', 'other'];

/** Compose service -> CPU group. Unknown services are `other`, never app/db. */
function groupForContainer(name) {
  const text = String(name || '').toLowerCase();
  if (/(^|[-_])(backend|worker|beat|celery)([-_]|$)/.test(text)) return 'app';
  if (/(^|[-_])(db|postgres|postgresql|mysql|mariadb|percona)([-_]|$)/.test(text)) return 'db';
  if (/(^|[-_])redis([-_]|$)/.test(text)) return 'redis';
  if (/(^|[-_])nginx([-_]|$)/.test(text)) return 'nginx';
  return 'other';
}

/**
 * App vs DB CPU from the existing containers.jsonl samples. No new polling:
 * rows are grouped by timestamp, CPU is summed per group, and the group's
 * share is of the SUT-wide CPU observed in the same samples.
 */
function aggregateContainerCpu(entries) {
  const runs = [];
  for (const entry of entries) {
    const file = path.join(entry.dir, 'containers.jsonl');
    if (!bench.fileExists(file)) continue;
    const samples = [];
    for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
      if (!line.trim()) continue;
      try { samples.push(JSON.parse(line)); } catch { /* torn sample */ }
    }
    const byTs = new Map();
    const containers = Object.fromEntries(CONTAINER_CPU_GROUPS.map((group) => [group, new Set()]));
    for (const sample of samples) {
      const cpu = Number(sample.cpu_pct);
      if (!Number.isFinite(cpu)) continue;
      const group = groupForContainer(sample.name);
      containers[group].add(sample.name);
      const ts = sample.ts || `sample-${byTs.size}`;
      const bucket = byTs.get(ts) || Object.fromEntries(CONTAINER_CPU_GROUPS.map((g) => [g, []]));
      bucket[group].push(cpu);
      byTs.set(ts, bucket);
    }
    const stats = {};
    const means = {};
    for (const group of CONTAINER_CPU_GROUPS) {
      const values = [...byTs.values()]
        .map((bucket) => bucket[group])
        .filter((list) => list.length)
        .map((list) => list.reduce((sum, value) => sum + value, 0));
      if (!values.length) {
        stats[group] = null;
        continue;
      }
      const mean = values.reduce((sum, value) => sum + value, 0) / values.length;
      means[group] = mean;
      stats[group] = {
        samples: values.length,
        containers: [...containers[group]].sort(),
        mean_pct: mean,
        median_pct: bench.median(values),
        p95_pct: percentile95(values),
      };
    }
    const totalMean = Object.values(means).reduce((sum, value) => sum + value, 0);
    for (const group of CONTAINER_CPU_GROUPS) {
      if (stats[group]) stats[group].share_pct = totalMean > 0 ? (means[group] / totalMean) * 100 : null;
    }
    runs.push({
      run_id: entry.verdict.run_id || path.basename(entry.dir),
      groups: stats,
    });
  }
  return runs.length ? runs : null;
}

function containerCpuTable(groups) {
  const rows = [];
  for (const g of groups) {
    for (const run of g.container_cpu || []) {
      for (const group of CONTAINER_CPU_GROUPS) {
        const stats = run.groups[group];
        if (!stats) {
          rows.push([
            run.run_id, g.phase, g.platform, g.profile, group, 'N/A',
            'N/A', 'N/A', 'N/A', 'N/A', 'N/A',
          ]);
          continue;
        }
        rows.push([
          run.run_id, g.phase, g.platform, g.profile, group,
          stats.containers.join(', ') || 'N/A', String(stats.samples),
          percent(stats.mean_pct), percent(stats.median_pct), percent(stats.p95_pct),
          percent(stats.share_pct),
        ]);
      }
    }
  }
  if (!rows.length) return null;
  return {
    headers: [
      'Run', 'Phase', 'Platform', 'Profile', 'Group', 'Containers', 'Samples',
      'Mean %', 'Median %', 'P95 %', 'Share of SUT %',
    ],
    rows,
  };
}

function coverageStatus(row) {
  if (!row) return 'N/A';
  if (row.status === 'error') return 'error';
  if (row.status === 'N/A') return 'N/A';
  if (row.status === 'pass' || row.status === 'violation') return 'ok';
  return 'N/A';
}

/**
 * Platform x oracle coverage from the oracles.json files in the run dirs.
 * error wins over ok wins over N/A, so a single failed query is never hidden.
 */
function oracleCoverageTable(groups) {
  const entries = groups.flatMap((group) => group.entries || []);
  const docs = [];
  for (const entry of entries) {
    const doc = readJsonIfPresent(path.join(entry.dir, 'oracles.json'));
    if (doc) docs.push({ platform: entry.verdict.platform, doc });
  }
  if (!docs.length) return null;
  const platforms = [...new Set(docs.map((item) => item.platform))].sort();
  const names = [...new Set(docs.flatMap((item) => Object.keys(item.doc.oracles || {})))].sort();
  const rows = platforms.map((platform) => [
    platform,
    ...names.map((name) => {
      const statuses = docs
        .filter((item) => item.platform === platform)
        .map((item) => coverageStatus(item.doc.oracles?.[name]));
      if (statuses.includes('error')) return 'error';
      if (statuses.includes('ok')) return 'ok';
      return 'N/A';
    }),
  ]);
  return { headers: ['Platform', ...names], rows };
}

function faultsTable(groups) {
  if (!groups.some((g) => g.faults)) return null;
  return {
    headers: [
      'Phase', 'Platform', 'Profile', 'Runs', 'Injected', 'Matches',
      'Mismatch: expected fault', 'Mismatch: product bug', 'Mismatch: harness',
    ],
    rows: groups.map((g) => (g.faults
      ? [
        g.phase, g.platform, g.profile, String(g.faults.runs), fmt(g.faults.injected, 0),
        fmt(g.faults.matches, 0), fmt(g.faults.expected_fault, 0),
        fmt(g.faults.mismatch_product_bug, 0), fmt(g.faults.mismatch_harness, 0),
      ]
      : [g.phase, g.platform, g.profile, 'N/A', 'N/A', 'N/A', 'N/A', 'N/A', 'N/A'])),
  };
}

function faultStackTable(groups) {
  const rows = [];
  for (const g of groups) {
    for (const stack of g.faults?.stacks || []) {
      rows.push([
        g.phase, g.platform, g.profile, stack.run_id, stack.dispatch_id || 'N/A',
        stack.order_id || 'N/A', stack.scenario || 'N/A', stack.classification,
        stack.error_name || 'N/A', stack.sqlstate || 'N/A', stack.provider_state || 'N/A',
        stack.stack || 'N/A',
      ]);
    }
  }
  if (!rows.length) return null;
  return {
    headers: [
      'Phase', 'Platform', 'Profile', 'Run', 'Dispatch', 'Order', 'Scenario',
      'Classification', 'Error', 'SQLSTATE', 'Provider state', 'Bounded stack',
    ],
    rows,
  };
}

function aggregateOracleClassification(entries) {
  let present = false;
  const out = { expected_fault: 0, product_bug: 0, warning: 0, by_scenario: {} };
  for (const entry of entries) {
    const classification = entry.verdict.oracles?.classification;
    if (!classification) continue;
    present = true;
    out.expected_fault += Number(classification.expected_fault) || 0;
    out.product_bug += Number(classification.product_bug) || 0;
    out.warning += Number(classification.warning) || 0;
    for (const [scenario, counts] of Object.entries(classification.by_scenario || {})) {
      const bucket = out.by_scenario[scenario]
        || (out.by_scenario[scenario] = { expected_fault: 0, product_bug: 0, warning: 0 });
      bucket.expected_fault += Number(counts.expected_fault) || 0;
      bucket.product_bug += Number(counts.product_bug) || 0;
      bucket.warning += Number(counts.warning) || 0;
    }
  }
  return present ? out : null;
}

/* Section builders: reused by Markdown and HTML so both stay in sync. A null
 * table means "no data at all" and is rendered as an explicit N/A. */

function journeyTable(groups) {
  if (!groups.some((g) => Object.keys(g.journey_funnel || {}).length)) return null;
  const rows = [];
  for (const g of groups) {
    const names = Object.keys(g.journey_funnel || {});
    if (!names.length) {
      rows.push([g.phase, g.platform, g.profile, 'N/A', 'N/A', 'N/A', 'N/A', 'N/A']);
      continue;
    }
    for (const name of names) {
      const step = g.journey_funnel[name];
      const rate = measured(step.entered.median) && step.entered.median > 0 && measured(step.completed.median)
        ? step.completed.median / step.entered.median
        : null;
      rows.push([
        g.phase, g.platform, g.profile, name,
        summaryCell(step.entered, 0), summaryCell(step.completed, 0),
        summaryCell(step.abandoned, 0), fmtRate(rate),
      ]);
    }
  }
  return {
    headers: ['Phase', 'Platform', 'Profile', 'Step', 'Entered', 'Completed', 'Abandoned', 'Completion rate'],
    rows,
  };
}

function paymentStateTable(groups) {
  const states = [...new Set(groups.flatMap((g) => Object.keys(g.payment_states || {})))].sort();
  if (!states.length) return null;
  return {
    headers: ['Phase', 'Platform', 'Profile', 'Reps', ...states],
    rows: groups.map((g) => [
      g.phase, g.platform, g.profile, String(g.repetitions),
      ...states.map((state) => summaryCell(g.payment_states?.[state])),
    ]),
  };
}

function oracleTable(groups) {
  if (!groups.some((g) => Object.keys(g.oracle_results || {}).length)) return null;
  const rows = [];
  for (const g of groups) {
    const names = Object.keys(g.oracle_results || {});
    const missingValue = g.oracle_status === 'error' ? 'ERROR' : 'N/A';
    if (!names.length) {
      rows.push([g.phase, g.platform, g.profile, g.oracle_status === 'error' ? '(collection error)' : 'N/A', missingValue, missingValue]);
      continue;
    }
    for (const name of names) {
      const value = g.oracle_results[name];
      rows.push([
        g.phase, g.platform, g.profile, name,
        value === null ? missingValue : fmt(value),
        value === null ? missingValue : value === 0 ? 'pass' : 'VIOLATION',
      ]);
    }
  }
  return {
    headers: ['Phase', 'Platform', 'Profile', 'Oracle', 'Worst observed', 'Status'],
    rows,
  };
}

function chaosTable(groups) {
  const totalRuns = groups.reduce((sum, g) => sum + (g.chaos?.runs || 0), 0);
  if (!totalRuns) return null;
  const naRow = (g, last = 'N/A') => [
    g.phase, g.platform, g.profile, 'N/A', 'N/A', 'N/A', 'N/A', 'N/A', 'N/A', 'N/A', last,
  ];
  const rows = [];
  for (const g of groups) {
    if (!g.chaos?.runs) {
      rows.push(naRow(g));
      continue;
    }
    if (!g.chaos.windows.length) {
      rows.push(naRow(g, `${g.chaos.errors} error(s)`));
      continue;
    }
    for (const window of g.chaos.windows) {
      rows.push([
        g.phase, g.platform, g.profile, window.fault, window.target || 'N/A',
        fmt(window.at_seconds, 0), fmt(window.duration_seconds, 0), window.status,
        fmt(window.latency?.before?.p95_ms),
        fmt(window.latency?.during?.p95_ms),
        fmt(window.latency?.after?.p95_ms),
      ]);
    }
  }
  return {
    headers: [
      'Phase', 'Platform', 'Profile', 'Fault', 'Target', 'Start (s)', 'Duration (s)', 'Status',
      'p95 before (ms)', 'p95 during (ms)', 'p95 after (ms)',
    ],
    rows,
  };
}

function oracleClassificationTable(groups) {
  if (!groups.some((g) => g.oracle_classification)) return null;
  const rows = [];
  for (const g of groups) {
    const c = g.oracle_classification;
    if (!c) {
      rows.push([g.phase, g.platform, g.profile, 'N/A', 'N/A', 'N/A', 'N/A', 'N/A']);
      continue;
    }
    const scenarios = Object.keys(c.by_scenario);
    if (!scenarios.length) {
      rows.push([
        g.phase, g.platform, g.profile, '(none)', fmt(c.expected_fault, 0),
        fmt(c.product_bug, 0), fmt(c.warning, 0), 'N/A',
      ]);
      continue;
    }
    for (const scenario of scenarios) {
      const counts = c.by_scenario[scenario];
      const warning = Number(counts.warning) || 0;
      const bug = Number(counts.product_bug) || 0;
      const expected = Number(counts.expected_fault) || 0;
      rows.push([
        g.phase, g.platform, g.profile, scenario,
        fmt(expected, 0), fmt(bug, 0), fmt(warning, 0),
        fmt(expected + bug + warning, 0),
      ]);
    }
  }
  return {
    headers: [
      'Phase', 'Platform', 'Profile', 'Scenario',
      'Expected fault', 'Product bug', 'Warning', 'Total',
    ],
    rows,
  };
}

function oracleClassificationTotals(groups) {
  const totals = { expected_fault: 0, product_bug: 0, warning: 0 };
  for (const g of groups) {
    if (!g.oracle_classification) continue;
    totals.expected_fault += g.oracle_classification.expected_fault;
    totals.product_bug += g.oracle_classification.product_bug;
    totals.warning += g.oracle_classification.warning || 0;
  }
  return totals;
}

/* ------------------------------------------------------------------------- */
/* formatting                                                               */
/* ------------------------------------------------------------------------- */

function fmt(value, digits = 2) {
  if (value === null || value === undefined) return 'N/A';
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value < 0) return 'N/A';
    if (Number.isInteger(value)) return String(value);
    return value.toFixed(digits).replace(/\.0+$/, '');
  }
  if (typeof value === 'object') return Object.keys(value).length ? JSON.stringify(value) : 'N/A';
  return String(value);
}

function fmtRate(value) {
  if (!measured(value)) return 'N/A';
  return `${(value * 100).toFixed(2)}%`;
}

function summaryCell(summary, digits = 2, formatter = fmt) {
  if (!summary || !summary.count) return 'N/A';
  return `${formatter(summary.median, digits)} (${formatter(summary.min, digits)}–${formatter(summary.max, digits)})`;
}

function mdTable(headers, rows) {
  const out = [`| ${headers.join(' | ')} |`, `| ${headers.map(() => '---').join(' | ')} |`];
  for (const row of rows) out.push(`| ${row.join(' | ')} |`);
  return out.join('\n');
}

function pushOptionalTable(lines, title, table, naText) {
  lines.push(`## ${title}`);
  lines.push('');
  if (table && table.rows.length) lines.push(mdTable(table.headers, table.rows));
  else lines.push(naText);
  lines.push('');
}

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function htmlTable(headers, rows) {
  const head = headers.map((h) => `<th>${escapeHtml(h)}</th>`).join('');
  const body = rows.map((r) => `<tr>${r.map((c) => `<td>${escapeHtml(c)}</td>`).join('')}</tr>`).join('\n');
  return `<table><thead><tr>${head}</tr></thead><tbody>\n${body}\n</tbody></table>`;
}

function svgBarChart(title, items, { unit = '', width = 640 } = {}) {
  const measuredItems = items.filter((item) => measured(item.value));
  if (!measuredItems.length) {
    return `<figure class="chart"><figcaption>${escapeHtml(title)}</figcaption><p class="na">N/A - no measured values</p></figure>`;
  }
  const max = Math.max(...measuredItems.map((item) => item.value), 1);
  const barHeight = 22;
  const gap = 8;
  const labelWidth = 220;
  const chartWidth = width - labelWidth - 90;
  const height = 34 + items.length * (barHeight + gap);
  const bars = items.map((item, i) => {
    const y = 30 + i * (barHeight + gap);
    if (!measured(item.value)) {
      return `<text x="8" y="${y + 15}" class="label">${escapeHtml(item.label)}</text>` +
        `<text x="${labelWidth + 8}" y="${y + 15}" class="na">N/A</text>`;
    }
    const w = Math.max(2, (item.value / max) * chartWidth);
    return `<text x="8" y="${y + 15}" class="label">${escapeHtml(item.label)}</text>` +
      `<rect x="${labelWidth}" y="${y + 3}" width="${w.toFixed(1)}" height="${barHeight - 6}" rx="2"></rect>` +
      `<text x="${(labelWidth + w + 6).toFixed(1)}" y="${y + 15}" class="value">${escapeHtml(fmt(item.value))}${escapeHtml(unit)}</text>`;
  }).join('\n');
  return `<figure class="chart"><figcaption>${escapeHtml(title)}</figcaption>` +
    `<svg role="img" aria-label="${escapeHtml(title)}" width="${width}" height="${height}" xmlns="http://www.w3.org/2000/svg">` +
    `<style>.label{font:12px sans-serif;fill:#222}.value{font:12px sans-serif;fill:#333}.na{font:12px sans-serif;fill:#999}rect{fill:#3b6fb6}</style>` +
    `${bars}</svg></figure>`;
}

const DIM_HEADERS = ['Phase', 'Platform', 'Profile', 'Run profile', 'Seed', 'Journey', 'Fault'];

function dimCells(group) {
  return [
    group.phase, group.platform, group.profile,
    group.run_profile || 'unknown', group.seed || 'unknown',
    group.journey_profile || 'unknown', group.fault_signature || 'unknown',
  ];
}

function achievedCell(group) {
  if (!group.achieved_rps || !group.achieved_rps.count) return 'N/A';
  return `${summaryCell(group.achieved_rps)} ${group.achieved_rps_unit || 'N/A'}`;
}

function unexpectedCell(group) {
  const available = `${group.error_rate_availability}/${group.repetitions}`;
  if (!group.error_rate || !group.error_rate.count) return `N/A (${available})`;
  return `${summaryCell(group.error_rate, 4, fmtRate)} (${available})`;
}

function safeCell(value) {
  if (value === null || value === undefined) return 'N/A';
  return String(value).replace(/\|/g, '/').replace(/\r?\n/g, ' ');
}

function correctedP95Table(groups) {
  if (!groups.some((group) => group.corrected_p95_ms && group.corrected_p95_ms.count)) return null;
  return {
    headers: [
      ...DIM_HEADERS, 'Reps', 'Raw p95 (ms)', 'Corrected p95 (ms)', 'Method',
      'Dropped iterations', 'Arrival-correction samples', 'Timeout-censored runs',
    ],
    rows: groups.map((group) => [
      ...dimCells(group), String(group.repetitions),
      summaryCell(group.p95_ms), summaryCell(group.corrected_p95_ms),
      group.corrected_p95_methods || 'N/A',
      summaryCell(group.dropped_iterations),
      summaryCell(group.arrival_correction_samples),
      `${group.timeout_censored_count}/${group.repetitions}`,
    ]),
  };
}

function kneeTable(groups) {
  const rows = groups.filter((group) => group.knee_evidence);
  if (!rows.length) return null;
  return {
    headers: [
      ...DIM_HEADERS, 'Reps', 'Distinct seeds', 'Knee status', 'Knee RPS', 'Failure RPS',
      'SLO status', 'SLO reasons', 'Retries',
    ],
    rows: rows.map((group) => [
      ...dimCells(group), String(group.repetitions), String(group.seed_count),
      group.knee_status || 'N/A',
      summaryCell(group.knee_rps),
      summaryCell(group.knee_failure_rps),
      group.slo_status || 'N/A',
      safeCell(group.slo_reasons.join('; ') || group.knee_reason || 'N/A'),
      summaryCell(group.retries, 0),
    ]),
  };
}

function nonComparativeTable(groups) {
  const rows = Array.isArray(groups.nonComparative) ? groups.nonComparative : [];
  if (!rows.length) return null;
  return {
    headers: [
      ...DIM_HEADERS, 'Reps', 'Scheduled arrivals/s', 'Achieved', 'p95 (ms)',
      'Unexpected error rate', 'Orders/min', 'Reason',
    ],
    rows: rows.map((group) => [
      ...dimCells(group), String(group.repetitions),
      summaryCell(group.offered_rps),
      achievedCell(group),
      summaryCell(group.p95_ms),
      summaryCell(group.error_rate, 4, fmtRate),
      summaryCell(group.orders_per_min),
      safeCell(group.comparative_reason || 'non-comparative'),
    ]),
  };
}

function headlineMarkdownTable(headline) {
  if (!headline || !headline.rows.length) return null;
  return {
    headers: ['Platform', 'Rank', 'Comparable groups', 'p95 median (ms)', 'Unexpected error median', 'Achieved RPS median'],
    rows: headline.rows.map((row) => [
      row.platform,
      row.rank === null ? 'N/A' : String(row.rank),
      String(row.groups),
      fmt(row.p95_ms),
      fmtRate(row.error_rate),
      fmt(row.achieved_rps),
    ]),
  };
}

function ordersReconciliationTable(groups) {
  const rows = [];
  for (const group of groups) {
    for (const rec of group.orders_reconciliation || []) {
      rows.push([
        ...dimCells(group), rec.run_id || 'N/A',
        fmt(rec.k6_orders, 0), fmt(rec.db_exact_orders, 0), fmt(rec.delta, 0),
        rec.discrepancy === null || rec.discrepancy === undefined
          ? 'N/A'
          : (rec.discrepancy ? 'DISCREPANCY' : 'ok'),
        safeCell(rec.reason || 'N/A'),
      ]);
    }
  }
  if (!rows.length) return null;
  return {
    headers: [...DIM_HEADERS, 'Run', 'k6 orders', 'DB exact orders', 'Delta (k6-DB)', 'Discrepancy', 'Reason'],
    rows,
  };
}

function excludedRunsTable(groups) {
  const segregated = Array.isArray(groups.segregated) ? groups.segregated : [];
  if (!segregated.length) return null;
  return {
    headers: ['Run ID', 'Phase', 'Platform', 'Profile', 'Run profile', 'State', 'Reason', 'Failed checks'],
    rows: segregated.map((run) => [
      safeCell(run.run_id), safeCell(run.phase), safeCell(run.platform), safeCell(run.profile),
      safeCell(run.run_profile || 'N/A'), run.state, safeCell(run.reason),
      safeCell((run.failed_checks || []).join('; ') || 'N/A'),
    ]),
  };
}

function statusSummaryOf(groups) {
  if (groups.statusSummary) return groups.statusSummary;
  const segregated = Array.isArray(groups.segregated) ? groups.segregated : [];
  const byState = {};
  for (const run of segregated) byState[run.state] = (byState[run.state] || 0) + 1;
  return {
    evidence: groups.length,
    excluded: segregated.length,
    total: groups.length + segregated.length,
    by_state: byState,
  };
}

function statusText(groups) {
  const summary = statusSummaryOf(groups);
  const states = Object.entries(summary.by_state || {})
    .map(([state, count]) => `${state}=${count}`)
    .sort()
    .join(', ');
  return `Included complete evidence runs: ${summary.evidence}. Excluded non-evidence runs: ${summary.excluded}${states ? ` (${states})` : ''}. Only runs with lifecycle state \`complete\` and no failing checks are rendered as evidence.`;
}

function withReasons(text, groups, field) {
  const reasons = [...new Set(groups.map((group) => group[field]).filter((value) => typeof value === 'string' && value.trim()))];
  return reasons.length ? `${text} Reasons: ${reasons.join('; ')}` : text;
}

function statisticalWarnings(groups) {
  const warnings = [];
  for (const group of groups) {
    for (const warning of group.warnings || []) {
      warnings.push(`${group.phase}/${group.platform}/${group.profile} (run=${group.run_profile}, seed=${group.seed}, journey=${group.journey_profile}, fault=${group.fault_signature}): ${warning}`);
    }
  }
  warnings.push('No confidence intervals are computed in this report; repetition summaries are median (min-max) only. Groups with n<2 have no variance estimate and must not be treated as precise.');
  return warnings;
}

const COMPARABILITY_METRICS = [
  ['achieved_rps', 'Achieved RPS'],
  ['offered_rps', 'Scheduled arrivals/s (offered_rps)'],
  ['p95_ms', 'Raw p95'],
  ['corrected_p95_ms', 'Corrected p95'],
  ['error_rate', 'Unexpected error rate'],
  ['http_req_failed_rate', 'HTTP request failed rate'],
  ['orders_per_min', 'Orders per minute'],
  ['db_orders_exact_per_min', 'DB-committed orders/min (exact)'],
  ['db_transactions_per_order', 'DB transactions per order'],
];

function comparabilityWarnings(groups) {
  const warnings = [];
  const platforms = [...new Set(groups.map((group) => group.platform))].sort();
  if (platforms.length < 2) return warnings;
  for (const [key, label] of COMPARABILITY_METRICS) {
    const missing = [];
    const present = [];
    for (const platform of platforms) {
      const platformGroups = groups.filter((group) => group.platform === platform);
      const isMeasured = platformGroups.some((group) => group[key] && group[key].count > 0);
      const isUnmeasured = platformGroups.some((group) => !group[key] || group[key].count === 0);
      if (isMeasured) present.push(platform);
      if (isUnmeasured) missing.push(platform);
    }
    if (missing.length && present.length) {
      warnings.push(`${label}: N/A for ${missing.sort().join(', ')} and measured for ${present.sort().join(', ')}. Do not rank platforms on this metric; N/A is never zero and never a failure.`);
    }
  }
  return warnings;
}

/* ------------------------------------------------------------------------- */
/* markdown                                                                  */
/* ------------------------------------------------------------------------- */

function renderMarkdown(groups, meta) {
  const lines = [];
  lines.push('# commerce-bench report');
  lines.push('');
  lines.push(`Generated: ${meta.generated_at}${meta.dry_run ? ' (dry run)' : ''}`);
  lines.push('');
  lines.push(`Runs: ${meta.run_count} verdict(s) from ${meta.platforms.join(', ') || 'no platforms'}.`);
  lines.push('');
  lines.push('Legend: `median (min-max)` across repetitions; `N/A` means not measured or not supported, and is never zero and never treated as a failure. Negative sentinel values are rendered as N/A.');
  lines.push('');

  lines.push('## Run status');
  lines.push('');
  lines.push(statusText(groups));
  lines.push('');
  const excluded = excludedRunsTable(groups);
  if (excluded) {
    lines.push(mdTable(excluded.headers, excluded.rows));
  } else {
    lines.push('All included runs have lifecycle state `complete`.');
  }
  lines.push('');
  lines.push('## Headline ranking (comparable families only; admin excluded)');
  lines.push('');
  const headlineTable = headlineMarkdownTable(groups.headline);
  if (headlineTable) {
    lines.push(mdTable(headlineTable.headers, headlineTable.rows));
    lines.push('');
    lines.push(`Ranking metric: ${groups.headline.metric}. Equal values share a rank (ties are never broken by admin metrics).`);
    if (groups.headline.ties.length) {
      for (const tied of groups.headline.ties) lines.push(`- Tie: ${tied.join(', ')}`);
    }
  } else {
    lines.push('N/A - no comparative groups; every evidence group measures the admin family or mixes it in, so there is no headline.');
  }
  lines.push('');
  pushOptionalTable(
    lines, 'Non-comparative families (raw data; excluded from the score)',
    nonComparativeTable(groups),
    'None - no evidence group measured the admin family or mixed it into its phase.',
  );

  lines.push('## Throughput (scheduled arrivals/s vs achieved work)');
  lines.push('');
  lines.push(mdTable(
    [...DIM_HEADERS, 'Reps', 'Scheduled arrivals/s (offered)', 'Achieved (unit)', 'Family ops/s', 'Iterations/s', 'k6 HTTP req/s', 'Upstream HTTP/s'],
    groups.map((g) => [
      ...dimCells(g), String(g.repetitions),
      summaryCell(g.offered_rps),
      achievedCell(g),
      summaryCell(g.family_ops_per_s),
      summaryCell(g.iterations_per_s),
      summaryCell(g.http_req_rate),
      summaryCell(g.upstream_http_per_s),
    ]),
  ));
  lines.push('');
  lines.push('Scheduled arrivals/s is the offered arrival rate from the schedule (k6 executor arrivals, `offered_rps`). Achieved RPS is `bench_family_outcome` rate when present, otherwise k6 iterations/s, otherwise k6 HTTP requests/s; the unit is shown with the value. Upstream HTTP/s is Nginx upstream requests divided by measured duration. These are distinct units and are never substituted for each other.');
  lines.push('');

  lines.push('## Latency p50 / p95 / corrected p95 / p99 (ms)');
  lines.push('');
  lines.push(mdTable(
    [...DIM_HEADERS, 'Reps', 'p50 median (min-max)', 'Raw p95 median (min-max)', 'Corrected p95 median (min-max)', 'p99 median (min-max)', 'Timeout-censored runs'],
    groups.map((g) => [
      ...dimCells(g), String(g.repetitions),
      summaryCell(g.p50_ms), summaryCell(g.p95_ms), summaryCell(g.corrected_p95_ms), summaryCell(g.p99_ms),
      `${g.timeout_censored_count}/${g.repetitions}`,
    ]),
  ));
  lines.push('');
  const correctedTable = correctedP95Table(groups);
  pushOptionalTable(
    lines, 'Corrected p95 / arrival correction', correctedTable,
    withReasons('N/A - no corrected p95 or dropped-arrival evidence in these verdicts; raw p95 is not silently substituted.', groups, 'corrected_p95_reason'),
  );

  lines.push('## Errors');
  lines.push('');
  lines.push(mdTable(
    [...DIM_HEADERS, 'Reps', 'Unexpected error rate (SLO) [measured/reps]', 'HTTP request failed rate', '429 rate', 'Dropped iterations'],
    groups.map((g) => [
      ...dimCells(g), String(g.repetitions),
      unexpectedCell(g),
      summaryCell(g.http_req_failed_rate, 4, fmtRate),
      summaryCell(g.rate_limited_429_rate, 4, fmtRate),
      summaryCell(g.dropped_iterations, 0),
    ]),
  ));
  lines.push('');
  lines.push('Unexpected error rate is `bench_unexpected_error_rate`, the SLO metric (`< 1%`). It is never silently filled from `http_req_failed`; when unexpected is unavailable the cell is N/A and `[measured/reps]` shows availability. HTTP request failed rate (`http_req_failed`) is shown separately. 429 rate is rate-limited responses over total status responses; dropped iterations are scheduled arrivals that never started.');
  lines.push('');
  pushOptionalTable(
    lines, 'Knee / SLO / retries', kneeTable(groups),
    'N/A - no knee, SLO or retry fields in these verdicts (per-step raw k6 buckets are required for a capacity knee).',
  );

  lines.push('## Orders per minute');
  lines.push('');
  lines.push(mdTable(
    [...DIM_HEADERS, 'Reps', 'Orders completed/min median (min-max)', 'DB-committed orders/min (exact) median (min-max)', 'DB-committed orders/min (approx.) median (min-max)'],
    groups.map((g) => [
      ...dimCells(g), String(g.repetitions),
      summaryCell(g.orders_per_min), summaryCell(g.db_orders_exact_per_min),
      summaryCell(g.db_orders_approx_per_min),
    ]),
  ));
  lines.push('');
  lines.push('Orders completed/min is `bench_orders_completed` per measured minute. The exact DB column is the `data.order_count` delta between `db-before.json` and `db-after.json`; it is preferred when both snapshots carry the count.');
  lines.push(`The approximate DB column is the fallback: the \`pg_stat_user_tables.n_tup_ins\` delta for \`${ordersTableName()}\` per minute. It counts inserted order rows (including inserts from transactions that later rolled back), so it is an upper bound, not a commit count. Exact and approximate values are summarized separately and never mixed.`);
  lines.push('');
  pushOptionalTable(
    lines, 'Order count reconciliation',
    ordersReconciliationTable(groups),
    'N/A - no k6 vs DB-exact order_count reconciliation available in these verdicts.',
  );

  lines.push('## DB cost per completed order');
  lines.push('');
  lines.push(mdTable(
    [...DIM_HEADERS, 'Reps', 'Transactions/order', 'Reads/order', 'Writes/order'],
    groups.map((g) => [
      ...dimCells(g), String(g.repetitions),
      summaryCell(g.db_transactions_per_order), summaryCell(g.db_reads_per_order), summaryCell(g.db_writes_per_order),
    ]),
  ));
  lines.push('');

  lines.push('## Invariants (worst observed across repetitions; N/A is never zero)');
  lines.push('');
  lines.push(mdTable(
    [...DIM_HEADERS, 'negative_stock', 'oversold_orders', 'duplicate_captures', 'coupon_reuse', 'deadlocks'],
    groups.map((g) => [
      ...dimCells(g),
      fmt(g.invariants.negative_stock), fmt(g.invariants.oversold_orders),
      fmt(g.invariants.duplicate_captures), fmt(g.invariants.coupon_reuse),
      fmt(g.invariants.deadlocks),
    ]),
  ));
  lines.push('');

  const comparability = comparabilityWarnings(groups);
  lines.push('## Comparability warnings');
  lines.push('');
  if (comparability.length) {
    for (const warning of comparability) lines.push(`- ${warning}`);
  } else {
    lines.push('No cross-platform N/A metric gaps detected in these groups.');
  }
  lines.push('');

  lines.push('## Statistical warnings');
  lines.push('');
  for (const warning of statisticalWarnings(groups)) lines.push(`- ${warning}`);
  lines.push('');

  pushOptionalTable(
    lines, 'Journey funnel', journeyTable(groups),
    withReasons('N/A - no journey funnel data (`journey-funnel.json`, harness funnel section, bench_funnel_stage or bench_session_* counters) in these verdicts.', groups, 'journey_funnel_reason'),
  );
  pushOptionalTable(
    lines, 'Payment states', paymentStateTable(groups),
    withReasons('N/A - no payment-state census in these verdicts (run `collect.js oracles`).', groups, 'payment_states_reason'),
  );
  pushOptionalTable(
    lines, 'Correctness oracles', oracleTable(groups),
    withReasons('N/A - no oracle results in these verdicts (run `collect.js oracles`). An absent oracle is never zero.', groups, 'oracle_reason'),
  );
  pushOptionalTable(
    lines, 'Oracle coverage (platform x oracle)', oracleCoverageTable(groups),
    'N/A - no `oracles.json` evidence in these verdicts.',
  );
  const classificationTable = oracleClassificationTable(groups);
  pushOptionalTable(
    lines, 'Payment fault classification', classificationTable,
    'N/A - no fault-token classification in these verdicts (token or mapping absent).',
  );
  if (classificationTable) {
    const totals = oracleClassificationTotals(groups);
    lines.push(`Expected injected faults: ${totals.expected_fault}; product bugs: ${totals.product_bug}; operational warnings: ${totals.warning}. A violation with no token, or one the scenario cannot explain, is a product bug; warnings (e.g. abandoned pending checkouts) are not correctness failures.`);
    lines.push('');
  }
  pushOptionalTable(
    lines, 'Chaos windows', chaosTable(groups),
    withReasons('N/A - no chaos timeline (`chaos.jsonl`) in these verdicts.', groups, 'chaos_reason'),
  );
  pushOptionalTable(
    lines, 'Redis', redisTable(groups),
    'N/A - no `redis.json` in these verdicts (no Redis container, or `collect.js redis` not run).',
  );
  pushOptionalTable(
    lines, 'Top pg_stat_statements', pgStatementsTable(groups),
    'N/A - no `pg-capacity.json` statement evidence in these verdicts.',
  );
  const cpuTable = containerCpuTable(groups);
  pushOptionalTable(
    lines, 'CPU split (app vs DB)', cpuTable,
    'N/A - no `containers.jsonl` samples in these verdicts.',
  );
  if (cpuTable) {
    lines.push('Groups: `app` = backend/worker/beat, `db`, `redis`, `nginx`, `other`. Share is each group\'s mean CPU divided by the summed group means from the same samples. A missing service is `N/A`, never zero.');
    lines.push('');
  }
  const reconciliation = requestReconciliationTable(groups);
  pushOptionalTable(
    lines, 'Request reconciliation', reconciliation,
    'N/A - no k6 or Nginx evidence in these verdicts.',
  );
  if (reconciliation) {
    lines.push('k6 dispatches are adapter-driver calls; Nginx upstream requests are proxied calls. The residual is dispatch fan-out (one dispatch can make several upstream calls) plus health/home probes that never come from k6. `N/A` in the dispatch columns means the `X-Bench-Dispatch-Id` header was absent from the Nginx log.');
    lines.push('');
  }
  pushOptionalTable(
    lines, 'Fault evidence', faultsTable(groups),
    'N/A - no `faults.jsonl` in these verdicts.',
  );
  const faultStacks = faultStackTable(groups);
  if (faultStacks) {
    lines.push('### Fault mismatches (bounded stacks)');
    lines.push('');
    lines.push(mdTable(faultStacks.headers, faultStacks.rows));
    lines.push('');
  }

  lines.push('## Capability gaps');
  lines.push('');
  const gapRows = groups.filter((g) => g.gaps.length).map((g) => [g.platform, g.gaps.join('<br>')]);
  if (gapRows.length) {
    lines.push(mdTable(['Platform', 'Declared gaps (N/A, not failures)'], gapRows));
  } else {
    lines.push('No capability gaps declared in these verdicts.');
  }
  lines.push('');

  lines.push('## Limitations');
  lines.push('');
  const allLimitations = [...new Set(groups.flatMap((g) => g.limitations))].sort();
  if (allLimitations.length) {
    for (const limitation of allLimitations) lines.push(`- ${limitation}`);
  } else {
    lines.push('None recorded.');
  }
  lines.push('');
  const allQuality = [...new Set(groups.flatMap((g) => g.quality_issues || []))].sort();
  if (allQuality.length) {
    lines.push('## Quality issues');
    lines.push('');
    for (const issue of allQuality) lines.push(`- ${issue}`);
    lines.push('');
  }
  return `${lines.join('\n')}\n`;
}

/* ------------------------------------------------------------------------- */
/* html                                                                      */
/* ------------------------------------------------------------------------- */

function renderHtml(groups, meta) {
  const label = (g) => `${g.platform} ${g.profile} ${g.phase} (run=${g.run_profile}, seed=${g.seed}, journey=${g.journey_profile}, fault=${g.fault_signature})`;
  const throughputItems = groups.map((g) => ({ label: label(g), value: g.offered_rps.median }));
  const p95Items = groups.map((g) => ({ label: label(g), value: g.p95_ms.median }));
  const p99Items = groups.map((g) => ({ label: label(g), value: g.p99_ms.median }));

  const dimHeaders = DIM_HEADERS;
  const tables = [
    ['Throughput (scheduled arrivals/s vs achieved work)',
      [...dimHeaders, 'Reps', 'Scheduled arrivals/s (offered)', 'Achieved (unit)', 'Family ops/s', 'Iterations/s', 'k6 HTTP req/s', 'Upstream HTTP/s'],
      groups.map((g) => [
        ...dimCells(g), String(g.repetitions), summaryCell(g.offered_rps), achievedCell(g),
        summaryCell(g.family_ops_per_s), summaryCell(g.iterations_per_s),
        summaryCell(g.http_req_rate), summaryCell(g.upstream_http_per_s),
      ])],
    ['Latency p50 / p95 / corrected p95 / p99 (ms)',
      [...dimHeaders, 'Reps', 'p50 median', 'Raw p95 median', 'Corrected p95 median', 'p99 median', 'Timeout-censored runs'],
      groups.map((g) => [
        ...dimCells(g), String(g.repetitions),
        summaryCell(g.p50_ms), summaryCell(g.p95_ms), summaryCell(g.corrected_p95_ms), summaryCell(g.p99_ms),
        `${g.timeout_censored_count}/${g.repetitions}`,
      ])],
    ['Errors',
      [...dimHeaders, 'Reps', 'Unexpected error rate (SLO) [measured/reps]', 'HTTP request failed rate', '429 rate', 'Dropped iterations'],
      groups.map((g) => [
        ...dimCells(g), String(g.repetitions), unexpectedCell(g),
        summaryCell(g.http_req_failed_rate, 4, fmtRate),
        summaryCell(g.rate_limited_429_rate, 4, fmtRate),
        summaryCell(g.dropped_iterations, 0),
      ])],
    ['Orders per minute',
      [...dimHeaders, 'Reps', 'Orders completed/min median', 'DB-committed orders/min (exact)', 'DB-committed orders/min (approx.)'],
      groups.map((g) => [
        ...dimCells(g), String(g.repetitions), summaryCell(g.orders_per_min),
        summaryCell(g.db_orders_exact_per_min), summaryCell(g.db_orders_approx_per_min),
      ])],
    ['DB cost per completed order',
      [...dimHeaders, 'Reps', 'Transactions/order', 'Reads/order', 'Writes/order'],
      groups.map((g) => [
        ...dimCells(g), String(g.repetitions),
        summaryCell(g.db_transactions_per_order), summaryCell(g.db_reads_per_order), summaryCell(g.db_writes_per_order),
      ])],
    ['Invariants (worst observed)',
      [...dimHeaders, 'negative_stock', 'oversold_orders', 'duplicate_captures', 'coupon_reuse', 'deadlocks'],
      groups.map((g) => [
        ...dimCells(g), fmt(g.invariants.negative_stock), fmt(g.invariants.oversold_orders),
        fmt(g.invariants.duplicate_captures), fmt(g.invariants.coupon_reuse), fmt(g.invariants.deadlocks),
      ])],
  ];

  const optional = [
    ['Knee / SLO / retries', kneeTable(groups), 'N/A - no knee, SLO or retry fields in these verdicts.'],
    ['Corrected p95 / arrival correction', correctedP95Table(groups), 'N/A - no corrected p95 or dropped-arrival evidence in these verdicts.'],
    ['Order count reconciliation', ordersReconciliationTable(groups), 'N/A - no k6 vs DB-exact order_count reconciliation available in these verdicts.'],
    ['Journey funnel', journeyTable(groups), withReasons('N/A - no journey funnel data in these verdicts.', groups, 'journey_funnel_reason')],
    ['Payment states', paymentStateTable(groups), withReasons('N/A - no payment-state census in these verdicts.', groups, 'payment_states_reason')],
    ['Correctness oracles', oracleTable(groups), withReasons('N/A - no oracle results in these verdicts. An absent oracle is never zero.', groups, 'oracle_reason')],
    ['Oracle coverage (platform x oracle)', oracleCoverageTable(groups), 'N/A - no oracles.json evidence in these verdicts.'],
    ['Payment fault classification', oracleClassificationTable(groups), 'N/A - no fault-token classification in these verdicts (token or mapping absent).'],
    ['Chaos windows', chaosTable(groups), withReasons('N/A - no chaos timeline in these verdicts.', groups, 'chaos_reason')],
    ['Redis', redisTable(groups), 'N/A - no redis.json in these verdicts.'],
    ['Top pg_stat_statements', pgStatementsTable(groups), 'N/A - no pg-capacity.json statement evidence in these verdicts.'],
    ['CPU split (app vs DB)', containerCpuTable(groups), 'N/A - no containers.jsonl samples in these verdicts.'],
    ['Request reconciliation', requestReconciliationTable(groups), 'N/A - no k6 or Nginx evidence in these verdicts.'],
    ['Fault evidence', faultsTable(groups), 'N/A - no faults.jsonl in these verdicts.'],
    ['Fault mismatches (bounded stacks)', faultStackTable(groups), 'N/A - no fault mismatches in these verdicts.'],
  ];
  const statusTable = excludedRunsTable(groups);
  const comparability = comparabilityWarnings(groups);
  const statsWarnings = statisticalWarnings(groups);
  const headlineTable = headlineMarkdownTable(groups.headline);
  const nonComparative = nonComparativeTable(groups);
  const sections = [
    `<h2>Run status</h2>\n<p>${escapeHtml(statusText(groups))}</p>\n${statusTable ? htmlTable(statusTable.headers, statusTable.rows) : '<p>All included runs have lifecycle state <code>complete</code>.</p>'}`,
    `<h2>Headline ranking (comparable families only; admin excluded)</h2>\n${headlineTable ? htmlTable(headlineTable.headers, headlineTable.rows) : '<p class="na">N/A - no comparative groups.</p>'}\n${groups.headline?.ties?.length ? `<p>Ties: ${escapeHtml(groups.headline.ties.map((tied) => tied.join(', ')).join('; '))}</p>` : ''}`,
    `<h2>Non-comparative families (raw data; excluded from the score)</h2>\n${nonComparative ? htmlTable(nonComparative.headers, nonComparative.rows) : '<p class="na">None - no admin-mixed evidence group.</p>'}`,
    ...tables.map(([title, headers, rows]) => `<h2>${escapeHtml(title)}</h2>\n${htmlTable(headers, rows)}`),
    `<h2>Comparability warnings</h2>\n${comparability.length ? `<ul>${comparability.map((warning) => `<li>${escapeHtml(warning)}</li>`).join('')}</ul>` : '<p>No cross-platform N/A metric gaps detected.</p>'}`,
    `<h2>Statistical warnings</h2>\n<ul>${statsWarnings.map((warning) => `<li>${escapeHtml(warning)}</li>`).join('')}</ul>`,
    ...optional.map(([title, table, naText]) => table && table.rows.length
      ? `<h2>${escapeHtml(title)}</h2>\n${htmlTable(table.headers, table.rows)}`
      : `<h2>${escapeHtml(title)}</h2>\n<p class="na">${escapeHtml(naText)}</p>`),
  ].join('\n');
  const gaps = [...new Set(groups.flatMap((g) => g.gaps))].sort();
  const limitations = [...new Set(groups.flatMap((g) => g.limitations))].sort();
  const quality = [...new Set(groups.flatMap((g) => g.quality_issues || []))].sort();

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>commerce-bench report</title>
<style>
body{font:14px/1.5 system-ui,sans-serif;color:#222;max-width:1200px;margin:2rem auto;padding:0 1rem}
h1{margin-bottom:.25rem} h2{margin-top:2rem;border-bottom:1px solid #ddd;padding-bottom:.25rem}
table{border-collapse:collapse;width:100%;margin:.5rem 0 1rem}
th,td{border:1px solid #ddd;padding:6px 8px;text-align:left;vertical-align:top}
th{background:#f4f6f8} .meta{color:#666} .na{color:#999}
.chart{margin:1rem 0;padding:1rem;border:1px solid #eee;border-radius:6px}
figcaption{font-weight:600;margin-bottom:.5rem}
</style>
</head>
<body>
<h1>commerce-bench report</h1>
<p class="meta">Generated ${escapeHtml(meta.generated_at)}${meta.dry_run ? ' (dry run)' : ''} &middot; ${meta.run_count} verdict(s) &middot; platforms: ${escapeHtml(meta.platforms.join(', ') || 'none')}</p>
<p>Repetitions are aggregated as <strong>median (min-max)</strong>. <strong>N/A</strong> means not measured or not supported; it is never zero and never a failure. Negative sentinel values render as N/A. Only runs with lifecycle state <code>complete</code> are rendered as evidence.</p>
<h2>Throughput</h2>
${svgBarChart('Scheduled arrivals/s (offered, median)', throughputItems, { unit: ' arrivals/s' })}
${svgBarChart('Raw p95 latency (median, ms)', p95Items, { unit: ' ms' })}
${svgBarChart('Raw p99 latency (median, ms)', p99Items, { unit: ' ms' })}
${sections}
<h2>Capability gaps</h2>
${gaps.length ? `<ul>${gaps.map((gap) => `<li>${escapeHtml(gap)}</li>`).join('')}</ul>` : '<p>None declared.</p>'}
<h2>Limitations</h2>
${limitations.length ? `<ul>${limitations.map((item) => `<li>${escapeHtml(item)}</li>`).join('')}</ul>` : '<p>None recorded.</p>'}
${quality.length ? `<h2>Quality issues</h2><ul>${quality.map((item) => `<li>${escapeHtml(item)}</li>`).join('')}</ul>` : ''}
</body>
</html>
`;
}

/* ------------------------------------------------------------------------- */
/* main                                                                      */
/* ------------------------------------------------------------------------- */

function main(argv) {
  const opts = parseArgs(argv);
  if (opts.cells !== undefined) {
    for (const cell of parseSweepCells(opts.cells)) process.stdout.write(`${cell.label}\n`);
    return;
  }
  if (opts.sweepSummary) {
    const entries = readSweepJsonl(opts.sweepSummary);
    const outDir = opts.outDir || path.dirname(opts.sweepSummary);
    bench.ensureDir(outDir);
    fs.writeFileSync(path.join(outDir, 'summary.md'), renderSweepSummary(entries));
    fs.writeFileSync(path.join(outDir, 'summary.csv'), renderSweepCsv(entries));
    process.stderr.write(`[bench] sweep summary -> ${path.join(outDir, 'summary.md')} and summary.csv\n`);
    return;
  }
  const runDirs = discoverRunDirs(opts);
  if (!runDirs.length) throw new Error('no run directory with verdict.json or status.json found');
  const verdicts = loadVerdicts(runDirs);
  const groups = aggregate(verdicts);
  if (opts.summaryJson) {
    if (groups.segregated.length) {
      process.stderr.write(`[bench] summary-json excludes ${groups.segregated.length} non-evidence run(s) without complete status\n`);
    }
    for (const entry of verdicts) {
      if (classifyEntry(entry).state !== 'complete') continue;
      process.stdout.write(`${JSON.stringify(summaryRow(entry))}\n`);
    }
    return;
  }
  const meta = {
    generated_at: new Date().toISOString(),
    run_count: verdicts.length,
    platforms: [...new Set(verdicts
      .map((entry) => entry.verdict && entry.verdict.platform)
      .filter(Boolean))].sort(),
    dry_run: !!opts.dryRun,
  };
  const markdown = renderMarkdown(groups, meta);
  const html = renderHtml(groups, meta);
  const outDir = opts.outDir || (runDirs.length === 1 ? runDirs[0] : path.join(bench.REPO_ROOT, 'results'));

  if (opts.dryRun) {
    process.stdout.write(`[dry-run] would write:\n  ${path.join(outDir, 'report.md')}\n  ${path.join(outDir, 'report.html')}\n`);
    process.stdout.write(`[dry-run] ${groups.length} complete group(s), ${groups.segregated.length} excluded run(s) from ${verdicts.length} directory/directories\n`);
    return;
  }
  bench.ensureDir(outDir);
  fs.writeFileSync(path.join(outDir, 'report.md'), markdown);
  fs.writeFileSync(path.join(outDir, 'report.html'), html);
  process.stderr.write(`[bench] report -> ${path.join(outDir, 'report.md')} and report.html (${groups.length} evidence group(s), ${groups.segregated.length} excluded)\n`);
}

if (require.main === module) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`[bench] report error: ${error.message}\n${error.stack || ''}\n`);
    process.exit(2);
  }
}

module.exports = {
  aggregate, renderMarkdown, renderHtml, fmt, fmtRate, svgBarChart, mdTable, summaryCell,
  ordersPerMinute, dbOrderInserts, dbOrdersPerMinute, dbOrderMetrics,
  dbOrdersPerMinuteForSource, exactOrderDelta, ordersTableName,
  parseCell, parseSweepCells, summaryRow, renderSweepSummary, renderSweepCsv, readSweepJsonl,
  aggregateJourney, aggregatePaymentStates, aggregateOracles, aggregateChaos,
  aggregateOracleClassification, journeyTable, paymentStateTable, oracleTable,
  oracleClassificationTable, oracleClassificationTotals, chaosTable,
  chaosLatencySegments, latencyStats, percentile95,
  aggregateRedis, redisTable, reconcileRequests, requestReconciliationTable,
  aggregateFaults, faultsTable, faultStackTable, boundedStack,
  aggregatePgStatements, pgStatementsTable, groupForContainer,
  aggregateContainerCpu, containerCpuTable, oracleCoverageTable, coverageStatus,
  classifyEntry, readStatusForEntry, errorRate, httpReqFailedRate, rateLimited429Rate,
  correctedP95, correctedP95Table, ordersReconciliationTable, comparabilityWarnings,
  statisticalWarnings, excludedRunsTable, statusSummaryOf, statusText, withReasons,
  kneeTable, kneeFields, worstLabel,
  comparativeInfo, familiesOf, headlineRanking, nonComparativeTable, headlineMarkdownTable,
  runDimensions, DIM_HEADERS, dimCells, achievedCell, unexpectedCell, upstreamHttpRate,
};
