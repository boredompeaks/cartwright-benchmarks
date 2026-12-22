/**
 * Workload matrix normalization.
 *
 * matrix.yaml is the single source of truth for families, mixes, SLOs and the
 * seeded load-shape profiles. This module turns the tolerant YAML parse into a
 * validated, immutable-ish plain object. No platform names appear here.
 */

import { parseLooseYaml } from './yaml.js';

export function parseDuration(value) {
  if (typeof value === 'number') return value; // seconds
  if (value === null || value === undefined) return null;
  const text = String(value).trim();
  const match = text.match(/^(\d+(?:\.\d+)?)\s*(ms|s|m|h)?$/);
  if (!match) return null;
  const amount = Number(match[1]);
  const unit = match[2] || 's';
  if (unit === 'ms') return amount / 1000;
  if (unit === 'm') return amount * 60;
  if (unit === 'h') return amount * 3600;
  return amount;
}

export function parseRate(value) {
  if (typeof value === 'number') return value;
  const match = String(value ?? '').match(/(\d+(?:\.\d+)?)/);
  return match ? Number(match[1]) : null;
}

/**
 * Numeric config value: absent or empty uses the fallback, while a malformed
 * value stays NaN so validateMatrix reports it instead of silently defaulting.
 */
function numberOr(value, fallback) {
  if (value === null || value === undefined || value === '') return fallback;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : NaN;
}

function toPairs(value) {
  return Array.isArray(value) ? value.map((entry) => String(entry).trim()).filter(Boolean) : [];
}

/** Ramp curve modes. `step` and `linear` are the historical behaviour. */
export const RAMP_MODES = Object.freeze(['step', 'linear', 'exponential']);

/**
 * Normalize a ramp mode from matrix.yaml. Unknown values are kept (lowercased)
 * so validateMatrix can name them instead of silently falling back to step.
 */
export function normalizeRampMode(value, fallback = 'step') {
  if (value === undefined || value === null || value === '') return fallback;
  return String(value).trim().toLowerCase();
}

function normalizeRandomization(raw = {}) {
  const weights = raw.family_weights || raw.familyWeights || {};
  const burst = raw.burst || {};
  const lull = raw.lull || {};
  const think = raw.think_time_ms || raw.thinkTimeMs || [0, 0];
  const thinkRange = Array.isArray(think) ? think : [think.min ?? 0, think.max ?? 0];
  return {
    seed: Number(raw.seed ?? 20261217),
    familyWeights: {
      reshuffleSeconds: parseDuration(weights.reshuffle_every ?? weights.reshuffleEvery ?? '30s') ?? 30,
      minWeight: Number(weights.min_weight ?? weights.minWeight ?? 0.02),
      maxWeight: Number(weights.max_weight ?? weights.maxWeight ?? 0.4),
    },
    burst: {
      probability: Number(burst.probability ?? 0),
      multiplier: [
        Number((burst.multiplier || [1, 1])[0]),
        Number((burst.multiplier || [1, 1])[1]),
      ],
      duration: [
        parseDuration((burst.duration || ['0s', '0s'])[0]) ?? 0,
        parseDuration((burst.duration || ['0s', '0s'])[1]) ?? 0,
      ],
    },
    lull: {
      probability: Number(lull.probability ?? 0),
      multiplier: [
        Number((lull.multiplier || [1, 1])[0]),
        Number((lull.multiplier || [1, 1])[1]),
      ],
      duration: [
        parseDuration((lull.duration || ['0s', '0s'])[0]) ?? 0,
        parseDuration((lull.duration || ['0s', '0s'])[1]) ?? 0,
      ],
    },
    thinkTimeMs: { min: Number(thinkRange[0] ?? 0), max: Number(thinkRange[1] ?? 0) },
  };
}

export function normalizeProfile(name, raw = {}) {
  const warmup = raw.warmup || {};
  const ramp = raw.ramp || {};
  const soak = raw.soak || {};
  const cooldown = raw.cooldown || {};
  const fromRps = Number(warmup.from_rps ?? ramp.from_rps ?? 1);
  const midRps = Number(warmup.to_rps ?? ramp.from_rps ?? fromRps);
  const toRps = Number(ramp.to_rps ?? midRps);
  // `mode` is the canonical key; `curve`/`ramp_mode` are accepted aliases so
  // older documents keep working. It is normalized onto the profile (not into
  // `ramp`) so a profile that never sets it hashes exactly as before.
  const rampMode = normalizeRampMode(
    ramp.mode ?? ramp.curve ?? ramp.ramp_mode ?? raw.ramp_mode ?? raw.rampMode ?? raw.curve,
  );
  return {
    name,
    rampMode,
    warmup: { durationSeconds: parseDuration(warmup.duration) ?? 0, fromRps, toRps: midRps },
    ramp: {
      durationSeconds: parseDuration(ramp.duration) ?? 0,
      fromRps: Number(ramp.from_rps ?? midRps),
      toRps,
      stepSeconds: parseDuration(ramp.step) ?? 30,
    },
    soak: { durationSeconds: parseDuration(soak.duration) ?? 0, rps: toRps },
    cooldown: {
      durationSeconds: parseDuration(cooldown.duration) ?? 0,
      fromRps: toRps,
      toRps: Number(cooldown.to_rps ?? 0),
    },
    randomization: normalizeRandomization(raw.randomization),
  };
}

export function normalizeFamilies(raw = {}) {
  const families = {};
  for (const [name, spec = {}] of Object.entries(raw)) {
    const baseName = spec.same_as || spec.sameAs || name;
    const base = raw[baseName] || {};
    const operations = toPairs(spec.operations ?? base.operations);
    const mix = (spec.mix ?? base.mix ?? []).map(Number);
    families[name] = {
      name,
      operations,
      mix,
      weights: mix.length === operations.length ? mix : operations.map(() => 1),
      productPool: spec.product_pool || spec.productPool || base.product_pool || 'cold',
      sameAs: spec.same_as || spec.sameAs || null,
    };
  }
  return families;
}

/**
 * Derive a run profile's schedule durations from its ramp profile.
 *
 * The k6 schedule window is warm-up + ramp + soak + cool-down (this is what
 * k6 actually runs and what elapsed time must match). The measured window is
 * ramp + soak (warm-up and cool-down are not part of the measured step).
 * `duration` is never duplicated in the file: if an explicit `duration` is
 * present it must equal the derived schedule window or it is an error.
 */
export function runProfileDurations(rawProfile = {}) {
  const warmup = parseDuration(rawProfile?.warmup?.duration, 0);
  const ramp = parseDuration(rawProfile?.ramp?.duration, null);
  const soak = parseDuration(rawProfile?.soak?.duration, 0);
  const cooldown = parseDuration(rawProfile?.cooldown?.duration, 0);
  const issues = [];
  if (ramp === null || !(ramp > 0)) issues.push('ramp.duration must be a positive duration');
  if (warmup === null || warmup < 0) issues.push('warmup.duration must be a non-negative duration');
  if (soak === null || soak < 0) issues.push('soak.duration must be a non-negative duration');
  if (cooldown === null || cooldown < 0) issues.push('cooldown.duration must be a non-negative duration');
  const rampSeconds = ramp ?? 0;
  const warmupSeconds = warmup ?? 0;
  const soakSeconds = soak ?? 0;
  const cooldownSeconds = cooldown ?? 0;
  return {
    issues,
    warmupSeconds,
    rampSeconds,
    soakSeconds,
    cooldownSeconds,
    measuredSeconds: rampSeconds + soakSeconds,
    totalSeconds: warmupSeconds + rampSeconds + soakSeconds + cooldownSeconds,
  };
}

/**
 * Normalize and validate matrix.yaml `run_profiles`.
 * Returns { profiles, errors, warnings } rather than throwing so
 * validateMatrix can report every issue at once.
 */
export function normalizeRunProfiles(rawRunProfiles = {}, rawProfiles = {}, familyNames = null) {
  const profiles = {};
  const errors = [];
  const warnings = [];
  if (rawRunProfiles === null || rawRunProfiles === undefined) {
    return { profiles, errors, warnings };
  }
  if (typeof rawRunProfiles !== 'object' || Array.isArray(rawRunProfiles)) {
    errors.push('run_profiles must be a mapping');
    return { profiles, errors, warnings };
  }
  const knownFamilies = Array.isArray(familyNames) ? new Set(familyNames) : null;
  for (const [name, def] of Object.entries(rawRunProfiles)) {
    if (!def || typeof def !== 'object' || Array.isArray(def)) {
      errors.push(`run_profiles.${name} must be a mapping`);
      continue;
    }
    const rampProfile = def.ramp_profile ? String(def.ramp_profile) : null;
    if (!rampProfile) {
      errors.push(`run_profiles.${name} needs a ramp_profile (durations are derived from it)`);
    }
    const rawProfile = rampProfile ? rawProfiles[rampProfile] : null;
    let durations = {
      issues: [], warmupSeconds: 0, rampSeconds: 0, soakSeconds: 0, cooldownSeconds: 0,
      measuredSeconds: 0, totalSeconds: 0,
    };
    if (rampProfile && !rawProfile) {
      errors.push(`run_profiles.${name}.ramp_profile "${rampProfile}" is not in matrix.yaml profiles`);
    } else if (rawProfile) {
      durations = runProfileDurations(rawProfile);
      for (const issue of durations.issues) errors.push(`profiles.${rampProfile} ${issue}`);
    }
    if (def.duration !== undefined && def.duration !== null && def.duration !== '') {
      const explicit = parseDuration(def.duration, null);
      if (explicit === null || explicit !== durations.totalSeconds) {
        errors.push(
          `run_profiles.${name}.duration ${JSON.stringify(def.duration)} disagrees with ramp_profile ` +
            `"${rampProfile}" (${durations.totalSeconds}s total); duration is derived - remove the field`,
        );
      }
    }
    const repetitions = Number(def.repetitions ?? 1);
    if (!Number.isInteger(repetitions) || repetitions < 1) {
      errors.push(`run_profiles.${name}.repetitions must be a positive integer`);
    }
    let families = 'all';
    if (def.families !== undefined && def.families !== 'all') {
      if (!Array.isArray(def.families)) {
        errors.push(`run_profiles.${name}.families must be a list or "all"`);
        families = [];
      } else {
        families = [...def.families];
        if (knownFamilies) {
          for (const family of families) {
            if (!knownFamilies.has(family)) {
              errors.push(`run_profiles.${name}.families references unknown family ${family}`);
            }
          }
        }
      }
    }
    const journeyProfile = def.journey_profile === undefined || def.journey_profile === null
      ? null : String(def.journey_profile).trim();
    if (!journeyProfile) {
      errors.push(`run_profiles.${name}.journey_profile is required (must name a profile in journeys.yaml)`);
    }
    if (def.abort_on_slo !== undefined && typeof def.abort_on_slo !== 'boolean') {
      errors.push(`run_profiles.${name}.abort_on_slo must be a boolean`);
    }
    if (def.fault_windows !== undefined && !Array.isArray(def.fault_windows)) {
      errors.push(`run_profiles.${name}.fault_windows must be a list`);
    }
    profiles[name] = {
      name,
      durationSeconds: durations.totalSeconds,
      measuredSeconds: durations.measuredSeconds,
      warmupSeconds: durations.warmupSeconds,
      rampSeconds: durations.rampSeconds,
      soakSeconds: durations.soakSeconds,
      cooldownSeconds: durations.cooldownSeconds,
      repetitions,
      abort_on_slo: def.abort_on_slo === true,
      ramp_profile: rampProfile,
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
  return { profiles, errors, warnings };
}

export function normalizeRunOrder(raw = []) {
  return (Array.isArray(raw) ? raw : []).map((entry, index) => ({
    index,
    phase: entry.phase || `phase_${index}`,
    families: toPairs(entry.families),
    profile: entry.profile || null,
    note: entry.note || null,
  }));
}

/** Normalize a parsed matrix document. */
export function normalizeMatrix(raw, options = {}) {
  const rawProfiles = raw.profiles && typeof raw.profiles === 'object' && !Array.isArray(raw.profiles)
    ? raw.profiles : {};
  const profiles = {};
  for (const [name, spec] of Object.entries(rawProfiles)) profiles[name] = normalizeProfile(name, spec);
  const families = normalizeFamilies(raw.families);
  const runProfileResult = normalizeRunProfiles(
    raw.run_profiles ?? raw.runProfiles,
    rawProfiles,
    Object.keys(families),
  );
  const slo = raw.slo && typeof raw.slo === 'object' && !Array.isArray(raw.slo) ? raw.slo : {};
  const rawPlan = raw.plan && typeof raw.plan === 'object' && !Array.isArray(raw.plan) ? raw.plan : {};
  const rawRamp = raw.ramp && typeof raw.ramp === 'object' && !Array.isArray(raw.ramp) ? raw.ramp : {};
  const planSeed = rawPlan.seed ?? raw.seed ?? null;
  return {
    runOrder: normalizeRunOrder(raw.run_order ?? raw.runOrder),
    profiles,
    families,
    runProfiles: runProfileResult.profiles,
    runProfileIssues: { errors: runProfileResult.errors, warnings: runProfileResult.warnings },
    // Both spellings are accepted: matrix.yaml uses snake_case, while callers
    // and the harness SLO analysis use camelCase. The plateau limits are the
    // locked methodology defaults (docs/METHODOLOGY.md), so an absent key
    // normalizes to the same value analyzePlateaus would use.
    slo: {
      p95Ms: numberOr(slo.p95_ms ?? slo.p95Ms, 500),
      p99Ms: numberOr(slo.p99_ms ?? slo.p99Ms, 1500),
      fiveXxTimeoutRate: numberOr(slo.five_xx_timeout_rate ?? slo.fiveXxTimeoutRate, 0.005),
      maxDroppedIterationsFraction: numberOr(
        slo.max_dropped_iterations_fraction ?? slo.maxDroppedIterationsFraction, 0.01,
      ),
      unexpectedErrorRate: numberOr(slo.unexpected_error_rate ?? slo.unexpectedErrorRate, 0.01),
      sustained5xx: numberOr(slo.sustained_5xx ?? slo.sustained5xx, 0),
    },
    // Planner defaults. Legacy `ramp.repeats`/`ramp.randomize_order` are read
    // only as a fallback for old documents; `ramp.step_seconds` is dead and
    // not honored (ramp steps live per profile).
    plan: {
      seed: planSeed === null || planSeed === undefined || planSeed === '' ? null : Number(planSeed),
      repetitions: Number(rawPlan.repetitions ?? rawRamp.repeats ?? 3),
      randomizeOrder: rawPlan.randomize_order !== undefined
        ? Boolean(rawPlan.randomize_order)
        : rawRamp.randomize_order !== false,
      // Resource and limiter dimensions. Defaults keep a document without the
      // fields at one tier/one mode; cartwright-benchmarks sets both lists.
      tiers: toPairs(rawPlan.tiers ?? rawPlan.tier ?? ['A']),
      modes: toPairs(rawPlan.modes ?? rawPlan.mode ?? ['defense']),
    },
    profilesEnabled: toPairs(raw.profiles_enabled ?? raw.profilesEnabled ?? ['oob', 'tuned']),
    raw,
    datasetConfig: options.dataset || null,
  };
}

/** Parse and normalize matrix.yaml text. */
export function loadMatrix(text, options = {}) {
  return normalizeMatrix(parseLooseYaml(text) || {}, options);
}

export function familyOperations(matrix, familyName) {
  const family = matrix.families[familyName];
  if (!family) return [];
  return family.operations;
}

/** Weighted pick; `uniform` must be in [0, 1). */
export function weightedPick(items, weights, uniform) {
  if (!items.length) return null;
  const total = weights.reduce((sum, weight) => sum + (Number(weight) > 0 ? Number(weight) : 0), 0);
  if (total <= 0) return items[Math.min(items.length - 1, Math.floor(uniform * items.length))];
  let threshold = uniform * total;
  for (let index = 0; index < items.length; index += 1) {
    const weight = Number(weights[index]) > 0 ? Number(weights[index]) : 0;
    threshold -= weight;
    if (threshold < 0) return items[index];
  }
  return items[items.length - 1];
}

/** Structural validation. Returns {errors, warnings}. */
export function validateMatrix(matrix) {
  const errors = [];
  const warnings = [];
  for (const issue of matrix.runProfileIssues?.errors || []) errors.push(issue);
  for (const issue of matrix.runProfileIssues?.warnings || []) warnings.push(issue);
  if (matrix.plan) {
    if (matrix.plan.seed === null) {
      warnings.push('matrix.yaml plan.seed is missing; the planner requires an explicit seed (--seed)');
    } else if (!Number.isFinite(matrix.plan.seed)) {
      errors.push('matrix.yaml plan.seed must be numeric');
    }
    if (!Number.isInteger(matrix.plan.repetitions) || matrix.plan.repetitions < 1) {
      errors.push('matrix.yaml plan.repetitions must be a positive integer');
    }
    const tiers = Array.isArray(matrix.plan.tiers) ? matrix.plan.tiers : [];
    const modes = Array.isArray(matrix.plan.modes) ? matrix.plan.modes : [];
    if (!tiers.length) errors.push('matrix.yaml plan.tiers must name at least one tier');
    for (const tier of tiers) {
      if (!['A', 'B'].includes(tier)) errors.push(`matrix.yaml plan.tiers has unknown tier ${tier} (expected A or B)`);
    }
    if (!modes.length) errors.push('matrix.yaml plan.modes must name at least one mode');
    for (const mode of modes) {
      if (!['knee', 'defense'].includes(mode)) {
        errors.push(`matrix.yaml plan.modes has unknown mode ${mode} (expected knee or defense)`);
      }
    }
  }
  // The capacity-knee limits are normalized to numbers; reject unusable
  // values instead of silently analyzing against them.
  const slo = matrix.slo && typeof matrix.slo === 'object' ? matrix.slo : {};
  for (const key of ['p95Ms', 'p99Ms']) {
    if (!Number.isFinite(slo[key]) || slo[key] <= 0) {
      errors.push(`matrix.yaml slo.${key} must be a positive number`);
    }
  }
  for (const key of ['fiveXxTimeoutRate', 'maxDroppedIterationsFraction']) {
    if (!Number.isFinite(slo[key]) || slo[key] < 0 || slo[key] > 1) {
      errors.push(`matrix.yaml slo.${key} must be a rate in [0,1]`);
    }
  }
  for (const [name, family] of Object.entries(matrix.families)) {
    if (!family.operations.length) errors.push(`family ${name} has no operations`);
    if (family.mix.length && family.mix.length !== family.operations.length) {
      errors.push(`family ${name} mix length ${family.mix.length} != operations ${family.operations.length}`);
    }
    if (family.mix.some((weight) => !Number.isFinite(weight) || weight < 0)) {
      errors.push(`family ${name} has a negative or non-numeric mix weight`);
    }
    const sum = family.mix.reduce((total, weight) => total + weight, 0);
    if (family.mix.length && Math.abs(sum - 100) > 0.01 && Math.abs(sum - 1) > 0.001) {
      warnings.push(`family ${name} mix sums to ${sum}, expected 100 or 1`);
    }
  }
  for (const entry of matrix.runOrder) {
    for (const family of entry.families) {
      if (!matrix.families[family]) errors.push(`run_order ${entry.phase} references unknown family ${family}`);
    }
    if (entry.profile && !matrix.profiles[entry.profile]) {
      errors.push(`run_order ${entry.phase} references unknown profile ${entry.profile}`);
    }
  }
  for (const [name, profile] of Object.entries(matrix.profiles)) {
    const { warmup, ramp, soak, cooldown, randomization } = profile;
    if (warmup.durationSeconds < 0 || ramp.durationSeconds <= 0 || soak.durationSeconds < 0 || cooldown.durationSeconds < 0) {
      errors.push(`profile ${name} has a negative duration`);
    }
    if (ramp.stepSeconds <= 0) errors.push(`profile ${name} ramp step must be positive`);
    if (ramp.fromRps < 0 || ramp.toRps <= 0) errors.push(`profile ${name} ramp rates must be positive`);
    if (!RAMP_MODES.includes(profile.rampMode)) {
      errors.push(`profile ${name} ramp mode ${JSON.stringify(profile.rampMode)} must be one of ${RAMP_MODES.join(', ')}`);
    }
    if (profile.rampMode === 'exponential' && ramp.fromRps <= 0) {
      errors.push(`profile ${name} exponential ramp needs a positive from_rps`);
    }
    const weights = randomization.familyWeights;
    if (weights.minWeight < 0 || weights.maxWeight <= 0 || weights.minWeight > weights.maxWeight) {
      errors.push(`profile ${name} family weight range is invalid`);
    }
    if (weights.reshuffleSeconds <= 0) errors.push(`profile ${name} reshuffle interval must be positive`);
    for (const kind of ['burst', 'lull']) {
      const spec = randomization[kind];
      if (spec.probability < 0 || spec.probability > 1) errors.push(`profile ${name} ${kind} probability must be in [0,1]`);
      if (spec.multiplier[0] <= 0 || spec.multiplier[1] < spec.multiplier[0]) errors.push(`profile ${name} ${kind} multiplier range is invalid`);
      if (spec.duration[0] < 0 || spec.duration[1] < spec.duration[0]) errors.push(`profile ${name} ${kind} duration range is invalid`);
    }
    if (randomization.thinkTimeMs.min < 0 || randomization.thinkTimeMs.max < randomization.thinkTimeMs.min) {
      errors.push(`profile ${name} think time range is invalid`);
    }
  }
  if (!matrix.profilesEnabled.length) warnings.push('no deployment profiles enabled');
  return { errors, warnings };
}

/** Deterministic weighted mix used by the dispatcher. */
export function pickOperation(matrix, familyName, uniform) {
  const family = matrix.families[familyName];
  if (!family) return { family: familyName, operation: null };
  return {
    family: familyName,
    operation: weightedPick(family.operations, family.weights, uniform),
    productPool: family.productPool,
  };
}
