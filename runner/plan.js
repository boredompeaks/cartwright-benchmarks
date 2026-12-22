#!/usr/bin/env node
'use strict';

/**
 * plan.js - sequential run planner for matrix.yaml.
 *
 * Implements matrix.yaml run_order in order (the `tbd` phase is skipped until
 * decided), for the selected platforms, enabled deployment profiles and
 * repetitions. Repetitions are emitted as balanced waves: each wave runs every
 * platform once per selected (deployment profile, run profile) in a balanced
 * platform order (rep 1 honors matrix.yaml platform_order; later reps use
 * ABBA/rotation balancing), with deterministic per-repetition seeds recorded
 * on every step.
 *
 * The seed has no hidden default: pass --seed or rely on matrix.yaml plan.seed.
 * Duration is derived from the ramp profile (k6 schedule window =
 * warm-up + ramp + soak + cool-down; measured window = ramp + soak) and every
 * step records the schedule hash computed with the harness schedule code, a
 * shared-inputs hash, and a deterministic plan fingerprint. A preflight parity
 * check fails the plan if platforms disagree on schedule, journey, families,
 * dataset/nginx hashes, cgroup limits or fault policy inputs.
 *
 * Usage:
 *   plan.js [--plan] [--json] [--dry-run] [--out FILE]
 *           [--seed N] [--repeats N] [--warmup S] [--cooldown S]
 *           [--phase NAME] [--platform NAME]... [--profile oob|tuned|capacity]...
 *           [--run-profile NAME]... [--cgroup-verify FILE]...
 *           [--snapshot-metadata PLATFORM=FILE]...
 *   plan.js index --results DIR [--out INDEX.json|INDEX.md]
 *
 * Warm-up and cool-down are derived from the selected ramp profile(s); the
 * --warmup/--cooldown flags override them explicitly. --cgroup-verify reads a
 * real `stack_cgroup.sh verify` artifact and --snapshot-metadata overrides the
 * seeded snapshot metadata used for dataset identity. Without them parity
 * falls back to the declared envelope / dataset.yaml spec hash and says so.
 *
 * --profile selects the deployment profile (oob/tuned/capacity, layered by
 * compose). --run-profile selects a first-class run profile from
 * matrix.yaml run_profiles (correctness, simulation, saturation, chaos,
 * combined, scaled, ...). They are independent dimensions; omitting
 * --run-profile keeps the historical plan shape.
 *
 * Exit codes: 0 ok, 2 usage/configuration error.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const bench = require('./lib/bench');

function usage() {
  const text = fs.readFileSync(__filename, 'utf8');
  const block = /\/\*\*([\s\S]*?)\*\//.exec(text);
  if (block) process.stderr.write(`${block[1].replace(/^ \* ?/gm, '').trim()}\n`);
}

function parseArgs(argv) {
  const opts = {
    mode: 'plan',
    seed: null,
    repeats: null,
    // null means "derive from the selected ramp profile"; an explicit value
    // is a CLI override recorded in the plan.
    warmup: null,
    cooldown: null,
    phases: [],
    platforms: [],
    profiles: [],
    runProfiles: [],
    cgroupVerify: [],
    snapshotMetadata: [],
    results: null,
    out: null,
    noRandomize: false,
    matrix: path.join(bench.REPO_ROOT, 'matrix.yaml'),
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      i += 1;
      if (i >= argv.length) throw new Error(`${arg} needs a value`);
      return argv[i];
    };
    switch (arg) {
      case '--plan': opts.mode = 'plan'; break;
      case '--json': opts.mode = 'json'; break;
      case '--dry-run': opts.mode = 'dry-run'; break;
      case '--out': opts.out = next(); break;
      case '--seed': opts.seed = Number(next()); break;
      case '--repeats': opts.repeats = Number(next()); break;
      case '--warmup': opts.warmup = Number(next()); break;
      case '--cooldown': opts.cooldown = Number(next()); break;
      case '--phase': opts.phases.push(next()); break;
      case '--platform': opts.platforms.push(next()); break;
      case '--profile': opts.profiles.push(next()); break;
      case '--run-profile': opts.runProfiles.push(next()); break;
      case '--cgroup-verify': opts.cgroupVerify.push(path.resolve(next())); break;
      case '--snapshot-metadata': opts.snapshotMetadata.push(next()); break;
      case '--results': opts.results = path.resolve(next()); break;
      case '--index': opts.mode = 'index'; break;
      case 'index': opts.mode = 'index'; break;
      case '--no-randomize': opts.noRandomize = true; break;
      case '--matrix': opts.matrix = path.resolve(next()); break;
      case '-h': case '--help': usage(); process.exit(0); break;
      default: throw new Error(`unknown argument: ${arg}`);
    }
  }
  return opts;
}

// Deterministic PRNG so a plan can be reproduced from its recorded seed.
function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function sha256Hex(text) {
  return crypto.createHash('sha256').update(String(text)).digest('hex');
}

// Backward-compatible 32-bit identity now derived from truncated SHA-256
// (the old FNV-1a hash collided across plausible plan inputs).
function hashString(text) {
  return parseInt(sha256Hex(text).slice(0, 8), 16) >>> 0;
}

function stableStringify(value) {
  if (Array.isArray(value)) return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`;
  }
  if (value === undefined) return 'null';
  return JSON.stringify(value);
}

function shuffle(items, random) {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.floor(random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

/**
 * Summarize a set of repetition orders: how often every platform lands in
 * every position, plus whether that is as even as the slot count allows.
 */
function summarizePlatformOrders(baseOrder, orders, method) {
  const base = [...baseOrder];
  const n = base.length;
  const reps = orders.length;
  const positionCounts = Object.fromEntries(base.map((platform) => [platform, Array(n).fill(0)]));
  orders.forEach((order) => {
    order.forEach((platform, position) => {
      if (positionCounts[platform]) positionCounts[platform][position] += 1;
    });
  });
  const cells = Object.values(positionCounts).flat();
  const min = cells.length ? Math.min(...cells) : 0;
  const max = cells.length ? Math.max(...cells) : 0;
  const positionTotals = Array.from({ length: n }, (_, position) => (
    orders.reduce((sum, order) => sum + (order[position] === undefined ? 0 : 1), 0)
  ));
  return {
    schema: 'commerce-bench/platform-order-design/1',
    method,
    platforms: base,
    repetitions: reps,
    orders: Object.fromEntries(orders.map((order, index) => [String(index + 1), order])),
    order_list: orders,
    position_counts: positionCounts,
    position_totals: positionTotals,
    ideal_per_cell: n ? reps / n : 0,
    cell_min: min,
    cell_max: max,
    imbalance: max - min,
    balanced_within_one: max - min <= 1,
    exact_cell_balance: n > 0 && reps % n === 0,
    exact_position_balance: positionTotals.every((total) => total === reps),
    note: reps % n === 0
      ? 'each platform occupies every position exactly repetitions/platforms times'
      : `exact per-cell balance is impossible (${reps} repetitions / ${n} platforms); counts differ by at most one and the imbalance is recorded`,
  };
}

/**
 * Deterministically balance platform order across repetitions.
 *
 * Build an n x n matrix whose row/column sums are the repetition count and
 * whose cells are floor/ceil(reps/n), then decompose it into `reps` perfect
 * matchings (one permutation per repetition). Platform rows are always visited
 * in matrix order and columns in ascending position order, so the result is
 * reproducible. Every order is a permutation of the matrix platform_order.
 */
function balancedPlatformOrders(baseOrder, repetitions) {
  const base = [...baseOrder];
  const n = base.length;
  const reps = Math.max(1, Math.floor(Number(repetitions) || 1));
  if (n <= 1) {
    const orders = Array.from({ length: reps }, () => [...base]);
    return summarizePlatformOrders(base, orders, 'single platform');
  }
  const quotient = Math.floor(reps / n);
  const remainder = reps - quotient * n;
  const remaining = Array.from({ length: n }, () => Array(n).fill(quotient));
  for (let row = 0; row < n; row += 1) {
    for (let offset = 0; offset < remainder; offset += 1) remaining[row][(row + offset) % n] += 1;
  }
  const orders = [];
  for (let repetition = 0; repetition < reps; repetition += 1) {
    const platformForPosition = Array(n).fill(-1);
    const positionForPlatform = Array(n).fill(-1);
    const assign = (row, seen) => {
      // Prefer the platform's own matrix position so repetition 1 is exactly
      // matrix platform_order; the remaining positions are tried in order.
      const tryColumn = (column) => {
        if (!remaining[row][column] || seen[column]) return false;
        seen[column] = true;
        if (platformForPosition[column] === -1 || assign(platformForPosition[column], seen)) {
          platformForPosition[column] = row;
          positionForPlatform[row] = column;
          return true;
        }
        return false;
      };
      if (tryColumn(row)) return true;
      for (let column = 0; column < n; column += 1) {
        if (column !== row && tryColumn(column)) return true;
      }
      return false;
    };
    for (let row = 0; row < n; row += 1) {
      if (!assign(row, Array(n).fill(false))) {
        throw new Error(`could not construct a balanced platform order (rep ${repetition + 1}, platform ${base[row]})`);
      }
    }
    orders.push(platformForPosition.map((row) => base[row]));
    for (let row = 0; row < n; row += 1) remaining[row][positionForPlatform[row]] -= 1;
  }
  return summarizePlatformOrders(base, orders, 'bipartite degree rounding + deterministic perfect matchings');
}

/** Backward-compatible single-repetition view. */
function balancedPlatformOrder(baseOrder, repetition) {
  const rep = Math.max(1, Math.floor(Number(repetition) || 1));
  return balancedPlatformOrders(baseOrder, rep).order_list[rep - 1];
}

function resolveSeed(opts, matrix) {
  const raw = opts.seed !== null && opts.seed !== undefined ? opts.seed : (matrix.plan?.seed ?? matrix.seed ?? null);
  if (raw === null || raw === undefined || raw === '') {
    throw new Error('plan seed is not set: pass --seed or set matrix.plan.seed (there is no hidden default)');
  }
  const seed = Number(raw);
  if (!Number.isFinite(seed) || !Number.isInteger(seed) || seed < 0) {
    throw new Error(`plan seed must be a non-negative integer, got ${JSON.stringify(raw)}`);
  }
  return { seed, source: opts.seed !== null && opts.seed !== undefined ? 'cli' : 'matrix' };
}

/** Deterministic per-repetition seed shared across platforms. */
function repetitionSeed(seed, phase, profile, runProfileName, repetition) {
  const tuple = [seed, phase, profile, runProfileName || 'base', repetition];
  return parseInt(sha256Hex(JSON.stringify(tuple)).slice(0, 8), 16) >>> 0;
}

/**
 * Normalize a plan dimension (tiers/modes) from matrix.yaml. Absent -> the
 * fallback (one entry, so old documents keep their step count); explicit
 * values are validated against the known set and de-duplicated in order.
 */
function normalizePlanDimension(raw, fallback, label, allowed) {
  const list = raw === undefined || raw === null
    ? [...fallback]
    : (Array.isArray(raw) ? raw : [raw]).map((value) => String(value).trim()).filter(Boolean);
  if (!list.length) throw new Error(`matrix.yaml plan.${label}s must name at least one ${label}`);
  for (const value of list) {
    if (!allowed.includes(value)) {
      throw new Error(`matrix.yaml plan.${label}s has unknown ${label} "${value}" (expected ${allowed.join(', ')})`);
    }
  }
  return [...new Set(list)];
}

function parseProfileDurations(rawProfile, name) {
  if (!rawProfile || typeof rawProfile !== 'object') {
    throw new Error(`profile "${name}" is not a mapping in matrix.yaml`);
  }
  const parse = (value, label, { required = false } = {}) => {
    const seconds = bench.parseDuration(value, required ? null : 0);
    if (seconds === null || seconds < 0 || (required && !(seconds > 0))) {
      throw new Error(`profile "${name}" ${label} must be a ${required ? 'positive' : 'non-negative'} duration`);
    }
    return seconds;
  };
  const warmupSeconds = parse(rawProfile.warmup?.duration, 'warmup.duration');
  const rampSeconds = parse(rawProfile.ramp?.duration, 'ramp.duration', { required: true });
  const soakSeconds = parse(rawProfile.soak?.duration, 'soak.duration');
  const cooldownSeconds = parse(rawProfile.cooldown?.duration, 'cooldown.duration');
  return {
    warmupSeconds,
    rampSeconds,
    soakSeconds,
    cooldownSeconds,
    measuredSeconds: rampSeconds + soakSeconds,
    totalSeconds: warmupSeconds + rampSeconds + soakSeconds + cooldownSeconds,
  };
}

/**
 * Normalize matrix.yaml run_profiles into validated definitions.
 *
 * A run profile is independent of the deployment profile: it chooses the
 * matrix ramp profile (which derives the measured window and total schedule
 * duration), the family/journey mix, its own repetition count and whether SLO
 * thresholds may abort the run. Unknown fields are preserved so a later
 * harness phase can consume new knobs without editing the planner.
 */
function parseRunProfiles(matrix = {}) {
  const raw = matrix.run_profiles;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const rampProfiles = matrix.profiles && !Array.isArray(matrix.profiles) ? matrix.profiles : {};
  const out = {};
  for (const [name, def] of Object.entries(raw)) {
    if (!def || typeof def !== 'object' || Array.isArray(def)) {
      throw new Error(`run_profiles.${name} must be a mapping`);
    }
    const rampProfileName = def.ramp_profile ? String(def.ramp_profile) : null;
    if (!rampProfileName) {
      throw new Error(`run_profiles.${name} needs a ramp_profile (durations are derived from it)`);
    }
    if (Object.keys(rampProfiles).length && !rampProfiles[rampProfileName]) {
      throw new Error(`run_profiles.${name}.ramp_profile "${rampProfileName}" is not in matrix.yaml profiles`);
    }
    const durations = Object.keys(rampProfiles).length
      ? parseProfileDurations(rampProfiles[rampProfileName], rampProfileName)
      : { warmupSeconds: 0, rampSeconds: 0, soakSeconds: 0, cooldownSeconds: 0, measuredSeconds: 0, totalSeconds: 0 };
    if (def.duration !== undefined && def.duration !== null && def.duration !== '') {
      const explicit = bench.parseDuration(def.duration, null);
      if (explicit === null || explicit !== durations.totalSeconds) {
        throw new Error(
          `run_profiles.${name}.duration ${JSON.stringify(def.duration)} disagrees with ramp_profile ` +
            `"${rampProfileName}" (${durations.totalSeconds}s total); duration is derived - remove the field`,
        );
      }
    }
    const repetitions = Number(def.repetitions ?? 1);
    if (!Number.isInteger(repetitions) || repetitions < 1) {
      throw new Error(`run_profiles.${name}.repetitions must be a positive integer`);
    }
    const families = def.families === 'all' || def.families === undefined
      ? 'all'
      : Array.isArray(def.families) ? [...def.families] : null;
    if (!families) throw new Error(`run_profiles.${name}.families must be a list or "all"`);
    if (def.fault_windows !== undefined && !Array.isArray(def.fault_windows)) {
      throw new Error(`run_profiles.${name}.fault_windows must be a list`);
    }
    const journeyProfile = def.journey_profile === undefined || def.journey_profile === null
      ? null : String(def.journey_profile).trim();
    if (!journeyProfile) {
      throw new Error(`run_profiles.${name}.journey_profile is required (must name a profile in journeys.yaml)`);
    }
    if (def.abort_on_slo !== undefined && typeof def.abort_on_slo !== 'boolean') {
      throw new Error(`run_profiles.${name}.abort_on_slo must be a boolean`);
    }
    out[name] = {
      name,
      duration: durations.totalSeconds,
      duration_seconds: durations.totalSeconds,
      measured_seconds: durations.measuredSeconds,
      warmup_seconds: durations.warmupSeconds,
      ramp_seconds: durations.rampSeconds,
      soak_seconds: durations.soakSeconds,
      cooldown_seconds: durations.cooldownSeconds,
      repetitions,
      abort_on_slo: def.abort_on_slo === true,
      ramp_profile: rampProfileName,
      ramp_shape: def.ramp_shape || null,
      families,
      journey_profile: journeyProfile,
      journey_abandon_scale: def.journey_abandon_scale ?? null,
      payment_fault_rate: def.payment_fault_rate ?? null,
      invariant_focus: def.invariant_focus === true,
      flash: def.flash || null,
      fault_windows: def.fault_windows || [],
      extra: Object.fromEntries(
        Object.entries(def).filter(([key]) => ![
          'duration', 'repetitions', 'abort_on_slo', 'ramp_profile', 'ramp_shape',
          'families', 'journey_profile', 'journey_abandon_scale',
          'payment_fault_rate', 'invariant_focus', 'flash', 'fault_windows',
        ].includes(key)),
      ),
    };
  }
  return out;
}

function runProfileDuration(matrix, name) {
  const profiles = parseRunProfiles(matrix);
  if (!profiles[name]) throw new Error(`unknown run profile: ${name}`);
  return profiles[name].duration_seconds;
}

function knownJourneyProfiles() {
  const file = path.join(bench.REPO_ROOT, 'journeys.yaml');
  if (!bench.fileExists(file)) return null;
  const loaded = bench.loadYamlTolerant(file);
  const profiles = loaded.data?.profiles;
  return profiles && typeof profiles === 'object' ? new Set(Object.keys(profiles)) : null;
}

function harnessModules() {
  try {
    // Node >= 22 can require the ESM harness modules synchronously; this keeps
    // plan schedule hashes identical to the harness that will execute the run.
    const matrixMod = require('../harness/src/matrix.js');
    const scheduleMod = require('../harness/src/schedule.js');
    return { ...matrixMod, ...scheduleMod };
  } catch (error) {
    throw new Error(
      `plan cannot load the harness schedule module (${error.message}); Node >= 22 is required to compute shared schedule hashes`,
    );
  }
}

function normalizeListValue(value) {
  if (Array.isArray(value)) return value.map((entry) => String(entry).trim()).join(':');
  if (value === undefined || value === null || value === '') return '';
  return String(value);
}

function flashPolicy(runProfile) {
  const flash = runProfile?.flash;
  if (!flash) return null;
  return {
    probability: Number(flash.probability ?? 0),
    multiplier: flash.multiplier ?? null,
    duration: flash.duration ?? null,
  };
}

function paritiesEqual(a, b) {
  return stableStringify(a) === stableStringify(b);
}

/**
 * Preflight parity check: every platform must share the same schedule hash,
 * journey profile, family set, dataset/nginx hashes, cgroup limits and fault
 * policy inputs for a given (phase, deployment profile, run profile,
 * repetition). Returns {ok, checks, groups, mismatches}.
 */
function verifyPlanParity(plan = {}) {
  const checks = [
    'schedule_hash', 'journey_profile', 'families', 'dataset_sha256', 'nginx_sha256',
    'cgroup_limits', 'fault_policy', 'seed',
  ];
  const mismatches = [];
  const warnings = [];
  let cgroupGroups = 0;
  let cgroupVerifiedGroups = 0;
  let datasetGroups = 0;
  let datasetVerifiedGroups = 0;
  const platforms = (plan.platforms || []).map((entry) => (typeof entry === 'string' ? entry : entry.platform));
  const groups = new Map();
  for (const step of plan.steps || []) {
    const key = [step.phase, step.profile, step.run_profile || '', step.tier || '', step.mode || '', step.repetition].join('|');
    if (!groups.has(key)) groups.set(key, new Map());
    groups.get(key).set(step.platform, step);
  }
  const inputs = plan.inputs || {};
  for (const [key, byPlatform] of groups.entries()) {
    for (const platform of platforms) {
      if (!byPlatform.has(platform)) {
        mismatches.push({ group: key, platform, field: 'presence', expected: 'step', actual: null });
      }
    }
    const entries = [...byPlatform.entries()];
    if (!entries.length) continue;
    const [, reference] = entries[0];
    for (const [platform, step] of entries.slice(1)) {
      for (const field of ['schedule_hash', 'journey_profile', 'seed', 'payment_fault_rate', 'payment_fault_seed', 'inputs_hash']) {
        if (!paritiesEqual(reference[field], step[field])) {
          mismatches.push({
            group: key, platform, field, expected: reference[field], actual: step[field],
          });
        }
      }
      const referenceFamilies = [...(reference.families || [])].sort();
      const actualFamilies = [...(step.families || [])].sort();
      if (!paritiesEqual(referenceFamilies, actualFamilies)) {
        mismatches.push({
          group: key, platform, field: 'families', expected: referenceFamilies, actual: actualFamilies,
        });
      }
      const referencePolicy = faultPolicyFor(reference);
      const actualPolicy = faultPolicyFor(step);
      if (!paritiesEqual(referencePolicy, actualPolicy)) {
        mismatches.push({
          group: key, platform, field: 'fault_policy', expected: referencePolicy, actual: actualPolicy,
        });
      }
    }
    // Shared inputs must also match the plan-level dataset/nginx/cgroup inputs.
    for (const [platform, step] of entries) {
      if (inputs.dataset_sha256 !== undefined && step.dataset_sha256 !== inputs.dataset_sha256) {
        mismatches.push({
          group: key, platform, field: 'dataset_sha256', expected: inputs.dataset_sha256, actual: step.dataset_sha256,
        });
      }
      if (inputs.nginx_sha256 !== undefined && step.nginx_sha256 !== inputs.nginx_sha256) {
        mismatches.push({
          group: key, platform, field: 'nginx_sha256', expected: inputs.nginx_sha256, actual: step.nginx_sha256,
        });
      }
      const expectedCgroup = inputs.cgroup_limits_by_tier?.[step.tier] ?? inputs.cgroup_limits;
      if (!paritiesEqual(step.cgroup_limits, expectedCgroup || step.cgroup_limits)) {
        mismatches.push({
          group: key, platform, field: 'cgroup_limits', expected: expectedCgroup, actual: step.cgroup_limits,
        });
      }
    }

    // Actual cgroup limits come from the per-run `stack_cgroup.sh verify`
    // artifact. Only claim parity when every platform in the group has one.
    cgroupGroups += 1;
    const cgroupActuals = entries
      .map(([platform, step]) => [platform, step.cgroup_actual])
      .filter(([, actual]) => actual && actual.available === true);
    if (entries.length && cgroupActuals.length === entries.length) {
      cgroupVerifiedGroups += 1;
      const [referencePlatform, reference] = cgroupActuals[0];
      for (const [platform, actual] of cgroupActuals.slice(1)) {
        for (const field of [
          'cpu_max', 'memory_max_bytes', 'memory_swap_max_bytes',
          'generator_cpu_max', 'generator_memory_max_bytes', 'generator_memory_swap_max',
        ]) {
          if (!paritiesEqual(reference[field], actual[field])) {
            mismatches.push({
              group: key,
              platform,
              field: `cgroup_actual.${field}`,
              expected: reference[field],
              reference_platform: referencePlatform,
              actual: actual[field],
            });
          }
        }
      }
    } else {
      warnings.push(
        `cgroup_limits: only ${cgroupActuals.length}/${entries.length} platforms in ${key} have a cgroup verify artifact; actual parity is unverified and not claimed`,
      );
    }

    // Seeded snapshot dataset identity. A mixture of available/unavailable
    // metadata is reported as unverified instead of being papered over with
    // the dataset.yaml spec hash.
    datasetGroups += 1;
    const datasetActuals = entries
      .map(([platform, step]) => [platform, step.dataset_seeded_sha256, step.dataset_seeded_source])
      .filter(([, hash]) => typeof hash === 'string' && hash);
    if (entries.length && datasetActuals.length === entries.length) {
      datasetVerifiedGroups += 1;
      const [referencePlatform, reference] = datasetActuals[0];
      for (const [platform, hash] of datasetActuals.slice(1)) {
        if (hash !== reference) {
          mismatches.push({
            group: key,
            platform,
            field: 'dataset_seeded_sha256',
            expected: reference,
            reference_platform: referencePlatform,
            actual: hash,
          });
        }
      }
    } else {
      warnings.push(
        `dataset_sha256: only ${datasetActuals.length}/${entries.length} platforms in ${key} have seeded snapshot metadata; parity falls back to the dataset.yaml spec hash and is unverified`,
      );
    }
  }
  const verified = {
    cgroup_limits: cgroupGroups > 0 && cgroupVerifiedGroups === cgroupGroups,
    dataset_sha256: datasetGroups > 0 && datasetVerifiedGroups === datasetGroups,
  };
  return {
    ok: mismatches.length === 0,
    checks,
    groups: groups.size,
    mismatches,
    warnings: [...new Set(warnings)],
    verified,
  };
}

function faultPolicyFor(step) {
  return {
    payment_fault_rate: step.payment_fault_rate ?? null,
    payment_fault_seed: step.payment_fault_seed ?? null,
    flash: step.flash ? {
      probability: Number(step.flash.probability ?? 0),
      multiplier: step.flash.multiplier ?? null,
      duration: step.flash.duration ?? null,
    } : null,
    fault_windows: step.fault_windows || [],
    abort_on_slo: Boolean(step.abort_on_slo),
  };
}

/* ------------------------------------------------------------------------- */
/* actual-input parity (cgroup verify artifacts + seeded snapshot metadata)  */
/* ------------------------------------------------------------------------- */

function isObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function readMetadataDocument(file) {
  try {
    if (/\.json$/i.test(file)) return bench.readJson(file);
    const values = {};
    for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const match = /^([A-Za-z0-9_.-]+)\s*[:=]\s*(.*)$/.exec(trimmed);
      if (match) values[match[1]] = match[2];
    }
    return values;
  } catch {
    return null;
  }
}

function datasetHashFromMetadata(values) {
  if (!isObject(values)) return null;
  const objects = [values, values.dataset, values.snapshot].filter(isObject);
  // Spec hashes are comparable across platforms; a logical dataset hash is the
  // next best thing. Never accept an arbitrary short value as a hash.
  for (const key of ['dataset_spec_hash', 'dataset_sha256', 'dataset_hash']) {
    for (const object of objects) {
      const value = object[key];
      if (typeof value === 'string' && /^[0-9a-f]{64}$/i.test(value)) {
        return { sha256: value.toLowerCase(), key };
      }
    }
  }
  return null;
}

const SNAPSHOT_METADATA_FILES = ['metadata.json', 'snapshot.json', 'MANIFEST', 'manifest.txt', 'manifest.env'];

function snapshotMetadataDirs(platform) {
  const fixtures = path.join(bench.adapterDir(platform), 'fixtures');
  const dirs = [fixtures];
  for (const name of ['snapshot', '.snapshot', '.snapshot-ci']) {
    const dir = path.join(fixtures, name);
    if (bench.dirExists(dir)) dirs.push(dir);
  }
  const snapshots = path.join(fixtures, '.snapshots');
  if (bench.dirExists(snapshots)) {
    for (const entry of fs.readdirSync(snapshots).sort()) {
      const dir = path.join(snapshots, entry);
      if (bench.dirExists(dir)) dirs.push(dir);
    }
  }
  return dirs;
}

/**
 * Dataset identity recorded by the seeded snapshot, not dataset.yaml itself.
 * Prefers a spec hash recorded at seed time (comparable across platforms),
 * then a logical dataset hash. Falls back honestly when no metadata exists.
 */
function seededDatasetIdentity(platform, opts = {}) {
  const reasons = [];
  const files = [];
  if (opts.metadataFile) {
    files.push(path.resolve(opts.metadataFile));
  } else {
    for (const dir of snapshotMetadataDirs(platform)) {
      for (const name of SNAPSHOT_METADATA_FILES) {
        const file = path.join(dir, name);
        if (bench.fileExists(file)) files.push(file);
      }
    }
  }
  for (const file of files) {
    const values = readMetadataDocument(file);
    if (!values) {
      reasons.push(`${path.relative(bench.REPO_ROOT, file)} is unreadable`);
      continue;
    }
    const found = datasetHashFromMetadata(values);
    if (found) {
      return {
        available: true,
        platform,
        sha256: found.sha256,
        source: `snapshot:${path.relative(bench.REPO_ROOT, file)}:${found.key}`,
        profile: values.profile ?? values.bench_profile ?? values.dataset?.profile ?? null,
        seed: values.seed ?? values.seed_id ?? values.dataset?.seed ?? null,
        reasons,
      };
    }
    reasons.push(`${path.relative(bench.REPO_ROOT, file)} has no dataset hash`);
  }
  if (!files.length) reasons.push('no seeded snapshot metadata found');
  return {
    available: false, platform, sha256: null, source: 'unavailable', profile: null, seed: null, reasons,
  };
}

function cgroupArtifactsFor(entries = []) {
  const map = {};
  const reasons = [];
  const list = Array.isArray(entries) ? entries : Object.entries(entries).map(([platform, file]) => ({ platform, file }));
  for (const item of list) {
    const file = typeof item === 'string' ? item : item.file;
    let verify;
    try {
      verify = bench.readJson(file);
    } catch (error) {
      reasons.push(`cgroup verify artifact unreadable (${file}): ${error.message}`);
      continue;
    }
    const parsed = bench.cgroupLimitsFromVerify(verify, { source: `cgroup-verify:${path.relative(bench.REPO_ROOT, file)}` });
    const platform = (typeof item === 'object' && item.platform) || parsed.platform;
    if (!platform) {
      reasons.push(`cgroup verify artifact ${file} does not name a platform`);
      continue;
    }
    map[platform] = parsed;
  }
  return { map, reasons };
}

function snapshotOverridesFor(entries = []) {
  const map = {};
  for (const raw of Array.isArray(entries) ? entries : []) {
    const match = /^([^=]+)=(.+)$/.exec(String(raw));
    if (!match) throw new Error(`--snapshot-metadata must be platform=FILE, got ${JSON.stringify(raw)}`);
    map[match[1]] = path.resolve(match[2]);
  }
  return map;
}

function buildPlan(opts) {
  const loaded = bench.loadYamlTolerant(opts.matrix);
  const matrix = loaded.data || {};
  const phases = (matrix.run_order || []).filter((entry) => Array.isArray(entry.families));
  if (!phases.length) throw new Error('matrix.yaml has no runnable run_order phases');
  const phaseNames = phases.map((p) => p.phase);
  // run_order is authoritative: expand it in file order (the tbd phase has no
  // families and is skipped). checkout_admin_focus must remain the second
  // runnable phase per the stated priority.
  if (phaseNames[1] && phaseNames[1] !== 'checkout_admin_focus') {
    process.stderr.write(
      `[bench] WARN: second runnable phase is "${phaseNames[1]}", expected checkout_admin_focus\n`,
    );
  }
  if (phaseNames[0] && !['combined_survey', 'combined_full'].includes(phaseNames[0])) {
    process.stderr.write(
      `[bench] WARN: first runnable phase is "${phaseNames[0]}", expected combined_survey/combined_full\n`,
    );
  }

  const { seed, source: seedSource } = resolveSeed(opts, matrix);
  const repeats = opts.repeats ?? Number(matrix.plan?.repetitions ?? matrix.ramp?.repeats ?? 3);
  if (!Number.isInteger(repeats) || repeats < 1) throw new Error('repeats must be a positive integer');
  const tierList = normalizePlanDimension(matrix.plan?.tiers, ['A'], 'tier', ['A', 'B']);
  const modeList = normalizePlanDimension(matrix.plan?.modes, ['defense'], 'mode', ['knee', 'defense']);
  const enabledProfiles = Array.isArray(matrix.profiles_enabled)
    ? matrix.profiles_enabled
    : Array.isArray(matrix.profiles) ? matrix.profiles : ['oob', 'tuned'];
  const profiles = opts.profiles.length ? [...new Set(opts.profiles)] : [...enabledProfiles];
  for (const profile of profiles) {
    if (!['oob', 'tuned', 'capacity'].includes(profile)) throw new Error(`unknown profile: ${profile}`);
  }
  // platform_order is authoritative; requested platforms filter it without
  // losing the recorded order.
  const platformOrder = bench.platformOrder(matrix, opts.platforms || []);
  if (!platformOrder.length) throw new Error('no platforms selected');
  const selectedPhases = opts.phases.length
    ? phases.filter((p) => opts.phases.includes(p.phase))
    : phases;
  if (!selectedPhases.length) throw new Error(`no phases matched: ${opts.phases.join(', ')}`);

  const rampProfiles = matrix.profiles && !Array.isArray(matrix.profiles) ? matrix.profiles : {};
  const runProfileDefs = parseRunProfiles(matrix);
  const journeyProfiles = knownJourneyProfiles();
  if (journeyProfiles) {
    for (const def of Object.values(runProfileDefs)) {
      if (!journeyProfiles.has(def.journey_profile)) {
        throw new Error(
          `run_profiles.${def.name}.journey_profile "${def.journey_profile}" is not defined in journeys.yaml ` +
            `(known: ${[...journeyProfiles].sort().join(', ')})`,
        );
      }
    }
  }
  const requestedRunProfiles = opts.runProfiles || [];
  const selectedRunProfiles = requestedRunProfiles.length ? [...new Set(requestedRunProfiles)] : [];
  for (const name of selectedRunProfiles) {
    if (!runProfileDefs[name]) {
      const available = Object.keys(runProfileDefs);
      throw new Error(`unknown run profile: ${name}${available.length ? ` (available: ${available.join(', ')})` : ''}`);
    }
  }
  const runProfileNames = selectedRunProfiles.length ? selectedRunProfiles : [null];
  const randomizeOrder = !opts.noRandomize
    && (matrix.plan?.randomize_order ?? matrix.ramp?.randomize_order ?? true) !== false;

  // Validate the matrix with the harness parser (single source of runtime
  // truth) and use its normalized profiles to build real schedule hashes.
  const harness = harnessModules();
  const normalizedMatrix = harness.loadMatrix(loaded.text);
  const validation = harness.validateMatrix(normalizedMatrix);
  if (validation.errors.length) {
    throw new Error(`matrix.yaml invalid: ${validation.errors.join('; ')}`);
  }

  // Shared, platform-independent inputs every step must carry.
  const datasetPath = path.join(bench.REPO_ROOT, 'dataset.yaml');
  const nginxPath = path.join(bench.REPO_ROOT, 'nginx', 'nginx.conf');
  if (!bench.fileExists(datasetPath)) throw new Error(`dataset.yaml not found at ${datasetPath}`);
  if (!bench.fileExists(nginxPath)) throw new Error(`shared nginx config not found at ${nginxPath}`);
  const datasetSpecSha256 = bench.sha256File(datasetPath);
  const snapshotOverrides = snapshotOverridesFor(opts.snapshotMetadata || []);
  const cgroupArtifacts = cgroupArtifactsFor(opts.cgroupVerify || []);
  const datasetSeeded = {};
  const cgroupActual = {};
  for (const platform of platformOrder) {
    datasetSeeded[platform] = seededDatasetIdentity(platform, {
      metadataFile: snapshotOverrides[platform],
    });
    const artifact = cgroupArtifacts.map[platform];
    cgroupActual[platform] = artifact || {
      available: false,
      source: 'unavailable',
      reasons: ['no cgroup verify artifact was provided for this platform'],
    };
  }
  const inputs = {
    // Always the dataset.yaml spec hash: comparable across platforms and
    // clearly labelled as a fallback, never presented as snapshot proof.
    dataset_sha256: datasetSpecSha256,
    dataset_source: 'dataset.yaml',
    dataset_seeded: datasetSeeded,
    nginx_sha256: bench.sha256File(nginxPath),
    host_mode: bench.hostMode(),
    cgroup_limits: bench.cgroupLimitsForTier(tierList[0]),
    cgroup_limits_by_tier: Object.fromEntries(tierList.map((tier) => [tier, bench.cgroupLimitsForTier(tier)])),
    cgroup_actual: cgroupActual,
    cgroup_source: 'declared-envelope (actual values only from --cgroup-verify artifacts)',
    artifact_warnings: cgroupArtifacts.reasons,
  };

  // Repetition waves: compute the max repetition across selected profiles and
  // run profiles, then balance platform order across all waves at once. The
  // design (position counts, imbalance) is recorded in the plan.
  const runProfileReps = runProfileNames
    .filter(Boolean)
    .map((name) => runProfileDefs[name].repetitions);
  const maxReps = Math.max(repeats, ...runProfileReps);
  const platformOrderDesign = randomizeOrder
    ? balancedPlatformOrders(platformOrder, maxReps)
    : summarizePlatformOrders(
      platformOrder,
      Array.from({ length: maxReps }, () => [...platformOrder]),
      'fixed matrix order (--no-randomize)',
    );
  const platformOrders = platformOrderDesign.orders;

  const scheduleCache = new Map();
  const scheduleFor = ({ rampProfileName, stepSeed, families, flash }) => {
    const flashKey = flashPolicy({ flash });
    const key = stableStringify({
      rampProfileName, stepSeed, families: [...families].sort(), flash: flashKey,
    });
    if (scheduleCache.has(key)) return scheduleCache.get(key);
    const profile = normalizedMatrix.profiles[rampProfileName];
    if (!profile) throw new Error(`ramp profile "${rampProfileName}" is not in matrix.yaml profiles`);
    const env = { BENCH_SEED: String(stepSeed) };
    if (flash) {
      env.BENCH_FLASH_PROB = String(flash.probability ?? 0);
      env.BENCH_FLASH_MULTIPLIER = normalizeListValue(flash.multiplier);
      env.BENCH_FLASH_DURATION = normalizeListValue(flash.duration);
    }
    const shape = harness.buildLoadShape(profile, {
      seed: stepSeed, env, matrix: normalizedMatrix, families,
    });
    const meta = harness.shapeMetadata(shape, {
      maxSegments: 0, maxWindows: 0, maxEvents: 0, maxFlashEvents: 0,
    });
    const entry = {
      schedule_hash: meta.scheduleHash,
      config_hash: meta.configHash,
      schedule_seconds: shape.totalSeconds,
      measured_seconds: Number(shape.phaseSeconds?.ramp || 0) + Number(shape.phaseSeconds?.soak || 0),
    };
    scheduleCache.set(key, entry);
    return entry;
  };

  const steps = [];
  let index = 0;
  for (const phase of selectedPhases) {
    for (let repetition = 1; repetition <= maxReps; repetition += 1) {
      const waveRng = mulberry32((seed ^ hashString(`wave:${phase.phase}:${repetition}`)) >>> 0);
      const profileList = randomizeOrder ? shuffle(profiles, waveRng) : [...profiles];
      const runProfileList = runProfileNames.length > 1 && randomizeOrder
        ? shuffle(runProfileNames, waveRng)
        : [...runProfileNames];
      const tierModeCombos = [];
      for (const tier of tierList) for (const mode of modeList) tierModeCombos.push({ tier, mode });
      const waveCombos = randomizeOrder ? shuffle(tierModeCombos, waveRng) : tierModeCombos;
      const orderedPlatforms = platformOrders[String(repetition)];
      for (const platform of orderedPlatforms) {
        const present = bench.adapterPresent(platform);
        for (const profile of profileList) {
          for (const runProfileName of runProfileList) {
            const runProfile = runProfileName ? runProfileDefs[runProfileName] : null;
            const profileRepeats = runProfile?.repetitions ?? repeats;
            if (repetition > profileRepeats) continue;
            for (const { tier, mode } of waveCombos) {
            index += 1;
            const rampProfileName = runProfile?.ramp_profile || phase.profile;
            const rawRampProfile = typeof rampProfileName === 'string' ? rampProfiles[rampProfileName] : null;
            if (typeof rampProfileName === 'string' && !rawRampProfile) {
              throw new Error(`ramp profile "${rampProfileName}" is not in matrix.yaml profiles`);
            }
            const durations = rawRampProfile
              ? parseProfileDurations(rawRampProfile, rampProfileName)
              : { warmupSeconds: opts.warmup ?? 0, rampSeconds: 0, soakSeconds: 0, cooldownSeconds: opts.cooldown ?? 0, measuredSeconds: 0, totalSeconds: (opts.warmup ?? 0) + (opts.cooldown ?? 0) };
            const warmupSeconds = durations.warmupSeconds;
            const cooldownSeconds = durations.cooldownSeconds;
            // `duration_seconds` is the full k6 schedule window (warm-up + ramp
            // + soak + cool-down) so plan -> collect -> verdict -> report all
            // use the elapsed k6 window; `measured_duration_seconds` is
            // ramp + soak.
            const scheduleSeconds = durations.totalSeconds;
            const measuredSeconds = durations.measuredSeconds;
            const rateLabel = phase.rate
              || (rawRampProfile?.ramp
                ? `${rawRampProfile.ramp.from_rps}-${rawRampProfile.ramp.to_rps} RPS (step ${rawRampProfile.ramp.step || '?'})`
                : null);
            const families = runProfile
              ? (runProfile.families === 'all' ? [...phase.families] : [...runProfile.families])
              : [...phase.families];
            const adminFamilies = [...new Set(families.filter((name) => /admin/i.test(name)))].sort();
            const comparative = adminFamilies.length === 0;
            const comparativeReason = comparative
              ? null
              : `measured mix includes ${adminFamilies.join(', ')}; admin metrics are not comparable across platforms and are excluded from the score (raw data is kept)`;
            const stepSeed = repetitionSeed(
              seed, phase.phase, profile, runProfileName || 'base', repetition,
            );
            const flash = runProfile?.flash || null;
            const schedule = scheduleFor({ rampProfileName, stepSeed, families, flash });
            const cgroupLimits = bench.cgroupLimitsForTier(tier);
            const throttleOff = mode === 'knee';
            if (schedule.schedule_seconds !== scheduleSeconds) {
              throw new Error(
                `plan schedule window mismatch for ${rampProfileName}: ramp profile says ${scheduleSeconds}s, ` +
                  `schedule built ${schedule.schedule_seconds}s`,
              );
            }
            const parityInputs = {
              schedule_hash: schedule.schedule_hash,
              schedule_seed: stepSeed,
              ramp_profile: rampProfileName,
              journey_profile: runProfile?.journey_profile || null,
              families: [...families].sort(),
              dataset_sha256: inputs.dataset_sha256,
              nginx_sha256: inputs.nginx_sha256,
              cgroup_limits: cgroupLimits,
              fault_policy: {
                payment_fault_rate: runProfile?.payment_fault_rate ?? null,
                payment_fault_seed: runProfile?.payment_fault_rate !== null
                  && runProfile?.payment_fault_rate !== undefined ? stepSeed : null,
                flash: flashPolicy(runProfile),
                fault_windows: runProfile?.fault_windows || [],
                abort_on_slo: runProfile ? runProfile.abort_on_slo : Boolean(phase.abort_on_slo),
              },
            };
            const inputsHash = sha256Hex(stableStringify(parityInputs));
            const runProfilePart = runProfileName ? `${runProfileName}.` : '';
            const id = `${phase.phase}.${platform}.${profile}.${runProfilePart}t${tier}.${mode}.r${repetition}`;
            steps.push({
              index,
              id,
              phase: phase.phase,
              tier,
              mode,
              throttle_off: throttleOff,
              families,
              comparative,
              comparative_reason: comparativeReason,
              admin_families: adminFamilies,
              rate: rateLabel,
              run_profile: runProfileName,
              abort_on_slo: runProfile ? runProfile.abort_on_slo : Boolean(phase.abort_on_slo),
              journey_profile: runProfile?.journey_profile || null,
              journey_abandon_scale: runProfile?.journey_abandon_scale ?? null,
              payment_fault_rate: runProfile?.payment_fault_rate ?? null,
              // A seeded fault rate is reproducible from this step's seed.
              payment_fault_seed: parityInputs.fault_policy.payment_fault_seed,
              flash,
              fault_windows: runProfile?.fault_windows || [],
              ramp_profile: rampProfileName || null,
              ramp: rawRampProfile || null,
              duration: `${scheduleSeconds}s`,
              duration_seconds: scheduleSeconds,
              measured_duration_seconds: measuredSeconds,
              ramp_seconds: durations.rampSeconds,
              soak_seconds: durations.soakSeconds,
              schedule_hash: schedule.schedule_hash,
              config_hash: schedule.config_hash,
              inputs_hash: inputsHash,
              seed: stepSeed,
              dataset_sha256: inputs.dataset_sha256,
              dataset_source: inputs.dataset_source,
              dataset_seeded_sha256: datasetSeeded[platform].sha256,
              dataset_seeded_source: datasetSeeded[platform].source,
              nginx_sha256: inputs.nginx_sha256,
              cgroup_limits: cgroupLimits,
              cgroup_actual: cgroupActual[platform],
              platform,
              profile,
              repetition,
              adapter_present: present,
              status: present ? 'ready' : 'blocked',
              blocker: present
                ? null
                : `adapters/${platform} is absent; platform is N/A for this runner (never counted as a failure)`,
              warmup_seconds: warmupSeconds,
              cooldown_seconds: cooldownSeconds,
              commands: {
                deploy: `BENCH_TIER=${tier} runner/bench.sh up ${platform} --profile ${profile}`,
                reset: `runner/bench.sh dataset ${platform} reset`,
                workload: throttleOff
                  ? `BENCH_MODE=${mode} BENCH_THROTTLES=off BENCH_ALLOW_THROTTLE_OFF=1 k6 run --summary-export <run-dir>/k6-summary.raw.json <harness k6 script>`
                  : `BENCH_MODE=${mode} k6 run --summary-export <run-dir>/k6-summary.raw.json <harness k6 script>`,
                teardown: `runner/bench.sh down ${platform}`,
              },
            });
            }
          }
        }
      }
    }
  }

  // The plan-level settle/cooldown is what bench.sh sleeps around k6. Derive
  // it from the selected ramp profiles (never a stale 60s default); when
  // phases use different ramps, take the longest and record every value.
  const warmups = [...new Set(steps.map((step) => step.warmup_seconds))].sort((a, b) => a - b);
  const cooldowns = [...new Set(steps.map((step) => step.cooldown_seconds))].sort((a, b) => a - b);
  const byRamp = {};
  for (const step of steps) {
    const name = step.ramp_profile || 'none';
    byRamp[name] = byRamp[name] || { warmup_seconds: step.warmup_seconds, cooldown_seconds: step.cooldown_seconds };
  }
  const warmupSeconds = opts.warmup !== null && opts.warmup !== undefined
    ? opts.warmup : (warmups.length ? Math.max(...warmups) : 0);
  const cooldownSeconds = opts.cooldown !== null && opts.cooldown !== undefined
    ? opts.cooldown : (cooldowns.length ? Math.max(...cooldowns) : 0);
  const plan = {
    schema: 'commerce-bench/plan/1',
    generated_at: new Date().toISOString(),
    matrix: {
      file: path.relative(bench.REPO_ROOT, opts.matrix),
      sha256: bench.sha256File(opts.matrix),
      repaired_prose: loaded.repaired,
    },
    seed,
    seed_source: seedSource,
    repeats,
    trials: repeats,
    tiers: tierList,
    modes: modeList,
    randomize_order: randomizeOrder,
    warmup_seconds: warmupSeconds,
    cooldown_seconds: cooldownSeconds,
    warmup_seconds_by_ramp_profile: Object.fromEntries(
      Object.entries(byRamp).map(([name, value]) => [name, value.warmup_seconds]),
    ),
    cooldown_seconds_by_ramp_profile: Object.fromEntries(
      Object.entries(byRamp).map(([name, value]) => [name, value.cooldown_seconds]),
    ),
    warmup_cooldown_source: opts.warmup !== null && opts.warmup !== undefined
      || opts.cooldown !== null && opts.cooldown !== undefined
      ? 'cli-override'
      : 'ramp-profile',
    profiles,
    selected_run_profiles: selectedRunProfiles,
    run_profiles: runProfileDefs,
    ramp_profiles: Object.keys(rampProfiles),
    platform_order: [...platformOrder],
    platform_orders: platformOrders,
    platform_order_design: platformOrderDesign,
    inputs,
    platforms: platformOrder.map((platform) => ({
      platform,
      adapter_present: bench.adapterPresent(platform),
    })),
    phases: phases.map((p) => ({
      phase: p.phase,
      families: p.families,
      rate: p.rate || null,
      duration: p.duration || null,
      note: p.note || null,
      runnable: selectedPhases.some((s) => s.phase === p.phase),
    })),
    slo: matrix.slo || { p95_ms: 1000, unexpected_error_rate: 0.01, sustained_5xx: 0 },
    counts: {
      total: steps.length,
      ready: steps.filter((s) => s.status === 'ready').length,
      blocked: steps.filter((s) => s.status === 'blocked').length,
      by_phase: Object.fromEntries(
        selectedPhases.map((p) => [p.phase, steps.filter((s) => s.phase === p.phase).length]),
      ),
      by_platform: Object.fromEntries(
        platformOrder.map((p) => [p, steps.filter((s) => s.platform === p).length]),
      ),
      by_tier: Object.fromEntries(
        tierList.map((t) => [t, steps.filter((s) => s.tier === t).length]),
      ),
      by_mode: Object.fromEntries(
        modeList.map((m) => [m, steps.filter((s) => s.mode === m).length]),
      ),
      by_comparative: {
        true: steps.filter((s) => s.comparative).length,
        false: steps.filter((s) => !s.comparative).length,
      },
    },
    scoring: {
      excluded_families: ['admin'],
      reason: 'admin identity pools differ by platform; admin metrics are recorded for realism but never enter the comparative score or headline',
      comparative_steps: steps.filter((s) => s.comparative).length,
      non_comparative_steps: steps.filter((s) => !s.comparative).length,
    },
    steps,
  };

  const parity = verifyPlanParity(plan);
  if (!parity.ok) {
    const summary = parity.mismatches.slice(0, 8)
      .map((entry) => `${entry.group} ${entry.platform} ${entry.field}`).join('; ');
    throw new Error(`plan parity preflight failed (${parity.mismatches.length} mismatch(es)): ${summary}`);
  }
  plan.parity = {
    ok: true,
    checks: parity.checks,
    groups: parity.groups,
    verified: parity.verified,
    warnings: parity.warnings,
  };
  plan.fingerprint = sha256Hex(stableStringify({
    schema: plan.schema,
    matrix: plan.matrix,
    seed: plan.seed,
    seed_source: plan.seed_source,
    repeats: plan.repeats,
    tiers: plan.tiers,
    modes: plan.modes,
    randomize_order: plan.randomize_order,
    warmup_seconds: plan.warmup_seconds,
    cooldown_seconds: plan.cooldown_seconds,
    profiles: plan.profiles,
    selected_run_profiles: plan.selected_run_profiles,
    run_profiles: plan.run_profiles,
    ramp_profiles: plan.ramp_profiles,
    platform_order: plan.platform_order,
    platform_orders: plan.platform_orders,
    platform_order_design: plan.platform_order_design,
    inputs: plan.inputs,
    platforms: plan.platforms,
    phases: plan.phases,
    slo: plan.slo,
    counts: plan.counts,
    scoring: plan.scoring,
    steps: plan.steps,
  }));
  return plan;
}

function printPlan(plan) {
  const out = [];
  out.push(`commerce-bench plan  matrix=${plan.matrix.file} (sha256 ${plan.matrix.sha256.slice(0, 12)}...)`);
  if (plan.matrix.repaired_prose) out.push('note: matrix.yaml needed prose-comment repair; see plan.matrix.repaired_prose');
  out.push(`fingerprint=${plan.fingerprint}`);
  out.push(`seed=${plan.seed} (${plan.seed_source}) repeats=${plan.repeats} warmup=${plan.warmup_seconds}s cooldown=${plan.cooldown_seconds}s (${plan.warmup_cooldown_source})`);
  out.push(`platform_order: rep1=${plan.platform_order.join(',')} (balanced across reps)`);
  if (plan.platform_order_design) {
    const design = plan.platform_order_design;
    out.push(
      `platform order design: ${design.method}; reps=${design.repetitions} `
      + `cell=${design.cell_min}-${design.cell_max} imbalance=${design.imbalance} exact=${design.exact_cell_balance}`,
    );
  }
  out.push('');
  let phase = null;
  for (const step of plan.steps) {
    if (step.phase !== phase) {
      phase = step.phase;
      out.push(`## ${phase}  (${plan.counts.by_phase[phase]} steps)`);
    }
    const status = step.status === 'ready' ? '' : `  [BLOCKED: ${step.blocker}]`;
    const runProfile = step.run_profile ? ` run=${step.run_profile}` : '';
    const score = step.comparative ? '' : ' [NON-COMPARATIVE]';
    out.push(
      `  ${String(step.index).padStart(2, '0')} ${step.platform.padEnd(12)} ${step.profile.padEnd(5)}${runProfile} ` +
        `tier=${step.tier || '-'} mode=${step.mode || '-'} rep ${step.repetition}  ${step.families.join(',')}  ` +
        `${step.duration}${score}${status}`,
    );
  }
  out.push('');
  out.push(`totals: ${plan.counts.total} steps, ${plan.counts.ready} ready, ${plan.counts.blocked} blocked`);
  for (const p of plan.phases) {
    if (!p.runnable) out.push(`skipped phase ${p.phase}: ${p.note || 'not selected'}`);
  }
  process.stdout.write(`${out.join('\n')}\n`);
}

function printDryRun(plan) {
  for (const step of plan.steps) {
    process.stdout.write(`# step ${step.index} ${step.id} seed=${step.seed}\n`);
    if (step.status !== 'ready') {
      process.stdout.write(`# SKIP (N/A): ${step.blocker}\n`);
      continue;
    }
    process.stdout.write(`${step.commands.deploy}\n`);
    process.stdout.write(`${step.commands.reset}\n`);
    if (step.run_profile) {
      process.stdout.write(
        `BENCH_SEED=${step.seed} BENCH_RUN_PROFILE=${step.run_profile} BENCH_ABORT_ON_SLO=${step.abort_on_slo ? 1 : 0} ` +
          `BENCH_JOURNEY_PROFILE=${step.journey_profile || 'mixed'} ${step.commands.workload}\n`,
      );
    } else {
      process.stdout.write(`BENCH_SEED=${step.seed} ${step.commands.workload}\n`);
    }
    process.stdout.write(`# families=${step.families.join('+')} duration=${step.duration} measured=${step.measured_duration_seconds}s\n`);
    process.stdout.write(`sleep ${step.cooldown_seconds}   # cooldown\n`);
    process.stdout.write(`${step.commands.teardown}\n`);
  }
}

/* ------------------------------------------------------------------------- */
/* results index                                                             */
/* ------------------------------------------------------------------------- */

const INDEX_ARTIFACTS = [
  'verdict.json', 'status.json', 'manifest.json', 'config.json',
  'harness-summary.json', 'k6-summary.json', 'k6-summary.raw.json',
  'cgroup-verify.json', 'plan.json',
];

function readJsonSafe(file) {
  if (!bench.fileExists(file)) return null;
  try {
    return bench.readJson(file);
  } catch {
    return null;
  }
}

function firstDefined(...values) {
  for (const value of values) {
    if (value !== undefined && value !== null && value !== '') return value;
  }
  return null;
}

function artifactChecksums(dir) {
  const artifacts = {};
  for (const name of INDEX_ARTIFACTS) {
    const file = path.join(dir, name);
    if (!bench.fileExists(file)) continue;
    artifacts[name] = {
      bytes: fs.statSync(file).size,
      sha256: bench.sha256File(file),
    };
  }
  return artifacts;
}

function classifyIndexedRun({ verdict, status }) {
  if (!verdict) return { state: 'invalid', reason: 'no verdict.json', evidence: false };
  const candidates = [status, verdict.status]
    .filter((item) => item && typeof item === 'object')
    // bench.sh writes a placeholder invalid status before a run starts; it is
    // not evidence about the finished workload and must not poison a verdict.
    .filter((item) => !/placeholder/i.test(String(item.reason || '')));
  if (!candidates.length) {
    return { state: 'invalid', reason: 'no status.json or verdict.status (legacy run is not evidence)', evidence: false };
  }
  const priority = { complete: 0, diagnostic: 1, smoke: 2, invalid: 3, aborted: 4 };
  const known = ['complete', 'invalid', 'aborted', 'smoke', 'diagnostic'];
  let chosen = candidates[0];
  for (const item of candidates.slice(1)) {
    const state = known.includes(item.state) ? item.state : 'invalid';
    const chosenState = known.includes(chosen.state) ? chosen.state : 'invalid';
    if ((priority[state] ?? 0) > (priority[chosenState] ?? 0)) chosen = item;
  }
  let state = known.includes(chosen.state) ? chosen.state : 'invalid';
  let reason = chosen.reason || null;
  const checks = Array.isArray(chosen.checks) ? chosen.checks : [];
  const failed = checks.filter((check) => check && check.status === 'fail');
  if (state === 'complete' && chosen.no_workload === true) {
    state = 'invalid';
    reason = 'status claims complete but no_workload=true';
  } else if (state === 'complete' && failed.length) {
    state = 'invalid';
    reason = `status claims complete but checks fail: ${failed.map((check) => `${check.name || 'unknown'}: ${check.reason || 'failed'}`).join('; ')}`;
  }
  return { state, reason, evidence: state === 'complete' };
}

function scheduleHashOf(dir, manifest, config, verdict) {
  const direct = firstDefined(
    manifest?.schedule_hash, manifest?.plan?.schedule_hash,
    config?.schedule_hash, verdict?.schedule_hash,
  );
  if (direct) return { value: String(direct), source: 'artifact' };
  const plan = readJsonSafe(path.join(dir, 'plan.json'));
  if (plan && Array.isArray(plan.steps)) {
    const match = plan.steps.find((step) => (
      (verdict?.seed === undefined || step.seed === verdict.seed)
      && (!verdict?.platform || step.platform === verdict.platform)
      && (!verdict?.run_profile || step.run_profile === verdict.run_profile)
      && (!verdict?.family || step.phase === verdict.family)
    ));
    if (match?.schedule_hash) return { value: match.schedule_hash, source: 'plan.json' };
  }
  return { value: null, source: 'unavailable' };
}

function snapshotHashOf(manifest, verdict) {
  const value = firstDefined(
    manifest?.snapshot?.hash, manifest?.snapshot?.snapshot_hash,
    manifest?.dataset?.snapshot_hash, manifest?.dataset?.snapshot?.snapshot_hash,
    verdict?.snapshot_hash, verdict?.dataset_snapshot_sha256,
  );
  return value ? String(value) : null;
}

/**
 * Build a generated index of run directories. Evidence and non-evidence runs
 * are kept in separate lists; a run is evidence only when its lifecycle state
 * is `complete` and no check failed. Never hand-maintained.
 */
function buildResultsIndex(resultsDir) {
  const root = path.resolve(resultsDir);
  if (!bench.dirExists(root)) throw new Error(`results directory not found: ${root}`);
  const runs = [];
  for (const entry of fs.readdirSync(root, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isDirectory()) continue;
    const dir = path.join(root, entry.name);
    const verdict = readJsonSafe(path.join(dir, 'verdict.json'));
    const statusDoc = readJsonSafe(path.join(dir, 'status.json'));
    const status = statusDoc || (verdict && verdict.status && typeof verdict.status === 'object' ? verdict.status : null);
    const manifest = readJsonSafe(path.join(dir, 'manifest.json'));
    const config = readJsonSafe(path.join(dir, 'config.json'));
    const harnessSummary = readJsonSafe(path.join(dir, 'harness-summary.json'));
    if (!verdict && !status && !manifest && !config && !harnessSummary) continue;
    const { state, reason, evidence } = classifyIndexedRun({ verdict, status });
    const schedule = scheduleHashOf(dir, manifest, config, verdict);
    const runId = String(firstDefined(
      verdict?.run_id, status?.run_id, manifest?.run_id, entry.name,
    ));
    runs.push({
      run_id: runId,
      dir: path.relative(root, dir),
      evidence,
      state,
      reason,
      git_sha: firstDefined(manifest?.git?.sha, config?.git_sha),
      dirty: manifest?.git?.dirty === undefined ? null : Boolean(manifest.git.dirty),
      platform: firstDefined(verdict?.platform, status?.platform, manifest?.platform, config?.platform),
      profile: firstDefined(verdict?.profile, status?.profile, manifest?.profile, config?.profile),
      phase: firstDefined(verdict?.family, status?.phase, manifest?.phase, config?.phase),
      run_profile: firstDefined(verdict?.run_profile, status?.run_profile, manifest?.run_profile, config?.run_profile),
      seed: firstDefined(verdict?.seed, status?.seed, manifest?.seed, config?.seed),
      schedule_hash: schedule.value,
      schedule_hash_source: schedule.source,
      snapshot_hash: snapshotHashOf(manifest, verdict),
      verdict_status: firstDefined(status?.state, verdict ? 'invalid' : null),
      artifacts: artifactChecksums(dir),
    });
  }
  const byState = {};
  for (const run of runs) byState[run.state] = (byState[run.state] || 0) + 1;
  const evidence = runs.filter((run) => run.evidence).sort((a, b) => a.run_id.localeCompare(b.run_id));
  const excluded = runs.filter((run) => !run.evidence).sort((a, b) => a.run_id.localeCompare(b.run_id));
  return {
    schema: 'commerce-bench/results-index/1',
    generated_at: new Date().toISOString(),
    generator: 'runner/plan.js index --results DIR',
    results_dir: root,
    counts: { total: runs.length, evidence: evidence.length, excluded: excluded.length, by_state: byState },
    by_id: Object.fromEntries(runs.map((run) => [run.run_id, run])),
    evidence: evidence.map((run) => run.run_id),
    excluded: excluded.map((run) => ({ run_id: run.run_id, state: run.state, reason: run.reason })),
    runs,
  };
}

function renderResultsIndexMarkdown(index) {
  const lines = [
    '# Results index',
    '',
    `Generated: ${index.generated_at} by \`${index.generator}\`.`,
    `Total runs: ${index.counts.total}; evidence: ${index.counts.evidence}; excluded: ${index.counts.excluded}.`,
    '',
    'A run is evidence only when its lifecycle state is `complete` and no check failed. Excluded runs are listed separately and are never evidence.',
    '',
    '## Evidence',
    '',
    '| Run ID | Platform/profile | Phase | Run profile | Seed | Schedule | Snapshot | Git | Dirty |',
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- |',
  ];
  for (const run of index.runs.filter((row) => row.evidence)) {
    lines.push(`| ${run.run_id} | ${run.platform || 'N/A'}/${run.profile || 'N/A'} | ${run.phase || 'N/A'} | ${run.run_profile || 'N/A'} | ${run.seed ?? 'N/A'} | ${run.schedule_hash || 'N/A'} | ${run.snapshot_hash || 'N/A'} | ${run.git_sha || 'N/A'} | ${run.dirty === null ? 'N/A' : run.dirty} |`);
  }
  lines.push('', '## Excluded (non-evidence)', '');
  lines.push('| Run ID | State | Reason |', '| --- | --- | --- |');
  for (const run of index.excluded) {
    lines.push(`| ${run.run_id} | ${run.state} | ${String(run.reason || 'N/A').replace(/\|/g, '/')} |`);
  }
  return `${lines.join('\n')}\n`;
}


function main(argv) {
  const opts = parseArgs(argv);
  if (opts.mode === 'index') {
    if (!opts.results) throw new Error('index requires --results DIR');
    const index = buildResultsIndex(opts.results);
    const json = `${JSON.stringify(index, null, 2)}\n`;
    const markdown = renderResultsIndexMarkdown(index);
    if (opts.out) {
      const out = path.resolve(opts.out);
      bench.ensureDir(path.dirname(out));
      if (/\.md$/i.test(out)) fs.writeFileSync(out, markdown);
      else fs.writeFileSync(out, json);
      process.stderr.write(`[bench] results index -> ${out}\n`);
    } else {
      process.stdout.write(json);
    }
    return;
  }
  const plan = buildPlan(opts);
  if (opts.mode === 'json') {
    const text = `${JSON.stringify(plan, null, 2)}\n`;
    if (opts.out) {
      bench.ensureDir(path.dirname(path.resolve(opts.out)));
      fs.writeFileSync(opts.out, text);
      process.stderr.write(`[bench] wrote ${opts.out}\n`);
    } else {
      process.stdout.write(text);
    }
    return;
  }
  if (opts.mode === 'dry-run') printDryRun(plan);
  else printPlan(plan);
}

if (require.main === module) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`[bench] plan error: ${error.message}\n`);
    process.exit(2);
  }
}

module.exports = {
  buildPlan, parseArgs, mulberry32, hashString, sha256Hex, stableStringify, shuffle,
  balancedPlatformOrder, balancedPlatformOrders, summarizePlatformOrders, repetitionSeed, parseRunProfiles, runProfileDuration,
  verifyPlanParity, faultPolicyFor, parseProfileDurations,
  seededDatasetIdentity, datasetHashFromMetadata, cgroupArtifactsFor, snapshotOverridesFor,
  buildResultsIndex, renderResultsIndexMarkdown,
};
