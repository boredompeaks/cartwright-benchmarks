import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  loadMatrix, validateMatrix, parseDuration, parseRate, weightedPick, pickOperation,
} from '../src/matrix.js';
import { loadDatasetConfig, productPool } from '../src/dataset.js';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const matrixText = readFileSync(resolve(REPO, 'matrix.yaml'), 'utf8');
const datasetText = readFileSync(resolve(REPO, 'dataset.yaml'), 'utf8');

test('duration and rate parsing', () => {
  assert.equal(parseDuration('2m'), 120);
  assert.equal(parseDuration('30s'), 30);
  assert.equal(parseDuration('1h'), 3600);
  assert.equal(parseDuration('500ms'), 0.5);
  assert.equal(parseDuration(7), 7);
  assert.equal(parseDuration('nonsense'), null);
  assert.equal(parseRate('1 RPS per family'), 1);
  assert.equal(parseRate(12.5), 12.5);
});

test('normalizes the real matrix and validates it', () => {
  const matrix = loadMatrix(matrixText, { dataset: loadDatasetConfig(datasetText) });
  const validation = validateMatrix(matrix);
  assert.deepEqual(validation.errors, []);
  assert.equal(matrix.profiles.full_ramp.warmup.durationSeconds, 120);
  assert.equal(matrix.profiles.full_ramp.warmup.fromRps, 1);
  assert.equal(matrix.profiles.full_ramp.warmup.toRps, 1);
  assert.equal(matrix.profiles.full_ramp.ramp.durationSeconds, 480);
  assert.equal(matrix.profiles.full_ramp.ramp.fromRps, 1);
  assert.equal(matrix.profiles.full_ramp.ramp.toRps, 32);
  assert.equal(matrix.profiles.full_ramp.soak.durationSeconds, 180);
  assert.equal(matrix.profiles.full_ramp.cooldown.durationSeconds, 60);
  assert.equal(matrix.profiles.full_ramp.ramp.stepSeconds, 30);
  assert.equal(matrix.profiles.full_ramp.rampMode, 'exponential');
  assert.equal(matrix.profiles.focused_ramp.rampMode, 'step');
  assert.equal(matrix.profiles.focused_ramp.ramp.toRps, 8);
  // The locked capacity-knee SLO survives normalization under the names
  // harness/src/slo.js analyzePlateaus reads.
  assert.equal(matrix.slo.p95Ms, 500);
  assert.equal(matrix.slo.p99Ms, 1500);
  assert.equal(matrix.slo.fiveXxTimeoutRate, 0.005);
  assert.equal(matrix.slo.maxDroppedIterationsFraction, 0.01);
  assert.equal(matrix.runOrder[0].profile, 'full_ramp');
});

test('SLO normalization accepts both spellings, locked defaults and rejects bad values', () => {
  const snake = loadMatrix('slo:\n  p95_ms: 250\n  p99_ms: 900\n  five_xx_timeout_rate: 0.002\n  max_dropped_iterations_fraction: 0.02\n');
  assert.deepEqual(
    [snake.slo.p95Ms, snake.slo.p99Ms, snake.slo.fiveXxTimeoutRate, snake.slo.maxDroppedIterationsFraction],
    [250, 900, 0.002, 0.02],
  );
  const camel = loadMatrix('slo:\n  p95Ms: 300\n  p99Ms: 1000\n  fiveXxTimeoutRate: 0.004\n  maxDroppedIterationsFraction: 0.03\n');
  assert.deepEqual(
    [camel.slo.p95Ms, camel.slo.p99Ms, camel.slo.fiveXxTimeoutRate, camel.slo.maxDroppedIterationsFraction],
    [300, 1000, 0.004, 0.03],
  );
  // Absent document: the locked methodology values, not the legacy 1000ms p95.
  const empty = loadMatrix('');
  assert.deepEqual(
    [empty.slo.p95Ms, empty.slo.p99Ms, empty.slo.fiveXxTimeoutRate, empty.slo.maxDroppedIterationsFraction],
    [500, 1500, 0.005, 0.01],
  );
  const invalid = loadMatrix('slo:\n  p95_ms: 0\n  p99_ms: -1\n  five_xx_timeout_rate: 2\n');
  const { errors } = validateMatrix(invalid);
  assert.ok(errors.some((error) => error.includes('slo.p95Ms')));
  assert.ok(errors.some((error) => error.includes('slo.p99Ms')));
  assert.ok(errors.some((error) => error.includes('slo.fiveXxTimeoutRate')));
});

test('run_profiles derive durations from their ramp profile and validate', () => {
  const matrix = loadMatrix(matrixText);
  const validation = validateMatrix(matrix);
  assert.deepEqual(validation.errors, []);
  // Derived schedule windows (warm-up + ramp + soak + cool-down) match the
  // ramp profiles instead of duplicating stale duration fields.
  const expected = {
    oob: [840, 660], tuned: [840, 660], capacity: [840, 720], correctness: [960, 840],
    simulation: [960, 840], saturation: [1320, 1200], chaos: [1200, 1080],
    combined: [1260, 1140], scaled: [240, 180],
  };
  for (const [name, [total, measured]] of Object.entries(expected)) {
    assert.equal(matrix.runProfiles[name].durationSeconds, total, `${name} total`);
    assert.equal(matrix.runProfiles[name].measuredSeconds, measured, `${name} measured`);
    assert.ok(matrix.runProfiles[name].ramp_profile, name);
    assert.ok(matrix.runProfiles[name].journey_profile, name);
  }
  assert.equal(matrix.runProfiles.scaled.ramp_profile, 'scaled');
  assert.equal(matrix.runProfiles.scaled.repetitions, 1);
  // The downscaled profile stays low-rate and short.
  assert.equal(matrix.profiles.scaled.ramp.toRps, 6);
  assert.equal(matrix.profiles.scaled.warmup.fromRps, 1);
  assert.equal(matrix.profiles.scaled.ramp.stepSeconds, 15);
});

test('run_profiles reject a stale duration, unknown ramp, unknown family and missing journey', () => {
  const base = `
run_order:
  - phase: p
    families: [cart]
families:
  cart:
    operations: [cartAdd]
    mix: [100]
profiles:
  ramp_a:
    warmup: {duration: 30s, from_rps: 1, to_rps: 2}
    ramp: {duration: 2m, from_rps: 2, to_rps: 6, step: 15s}
    soak: {duration: 1m}
    cooldown: {duration: 30s}
    randomization:
      seed: 1
      family_weights: {reshuffle_every: 30s, min_weight: 0.1, max_weight: 0.2}
      burst: {probability: 0, multiplier: [1, 1], duration: [1s, 1s]}
      lull: {probability: 0, multiplier: [1, 1], duration: [1s, 1s]}
      think_time_ms: [0, 10]
run_profiles:
  bad_duration:
    duration: 14m
    repetitions: 1
    ramp_profile: ramp_a
    families: all
    journey_profile: mixed
`;
  const stale = validateMatrix(loadMatrix(base));
  assert.ok(stale.errors.some((error) => /duration "14m" disagrees/.test(error)), JSON.stringify(stale.errors));

  const unknownRamp = validateMatrix(loadMatrix(base
    .replace('bad_duration:\n    duration: 14m', 'bad_duration:\n    duration: 4m')
    .replace('ramp_profile: ramp_a', 'ramp_profile: nope')));
  assert.ok(unknownRamp.errors.some((error) => /ramp_profile "nope"/.test(error)));

  const unknownFamily = validateMatrix(loadMatrix(base
    .replace('bad_duration:\n    duration: 14m', 'bad_duration:\n    duration: 4m')
    .replace('families: all', 'families: [ghost]')));
  assert.ok(unknownFamily.errors.some((error) => /unknown family ghost/.test(error)));

  const missingJourney = validateMatrix(loadMatrix(base
    .replace('bad_duration:\n    duration: 14m', 'bad_duration:\n    duration: 4m')
    .replace('    journey_profile: mixed\n', '')));
  assert.ok(missingJourney.errors.some((error) => /journey_profile is required/.test(error)));

  // A matching derived duration is accepted (for old documents).
  const matching = validateMatrix(loadMatrix(base.replace('duration: 14m', 'duration: 4m')));
  assert.deepEqual(matching.errors, []);
});

test('matrix plan defaults are explicit (seed, repetitions, randomize) and no dead ramp block remains', () => {
  const matrix = loadMatrix(matrixText);
  assert.equal(matrix.raw.ramp, undefined, 'legacy global ramp block removed');
  assert.equal(Number.isInteger(matrix.plan.seed), true);
  assert.notEqual(matrix.plan.seed, 20260101);
  assert.equal(matrix.plan.repetitions, 3);
  assert.equal(matrix.plan.randomizeOrder, true);
  assert.deepEqual(matrix.profilesEnabled, ['tuned'], 'profiles_enabled is tuned-only for the headline plan');
});

test('checkout_hot inherits checkout operations', () => {
  const matrix = loadMatrix(matrixText);
  assert.deepEqual(matrix.families.checkout_hot.operations, matrix.families.checkout.operations);
  assert.equal(matrix.families.checkout_hot.productPool, 'hot');
  assert.equal(matrix.families.checkout.productPool, 'cold');
});

test('weighted pick is deterministic and respects zero weights', () => {
  assert.equal(weightedPick(['a', 'b'], [1, 0], 0.99), 'a');
  assert.equal(weightedPick(['a', 'b'], [1, 1], 0.1), 'a');
  assert.equal(weightedPick(['a', 'b'], [1, 1], 0.9), 'b');
  assert.equal(weightedPick([], [], 0.5), null);
  const first = pickOperation(loadMatrix(matrixText), 'catalog_reads', 0.8);
  const second = pickOperation(loadMatrix(matrixText), 'catalog_reads', 0.8);
  assert.deepEqual(first, second);
  assert.equal(first.family, 'catalog_reads');
  assert.ok(['catalogList', 'productDetail', 'search'].includes(first.operation));
});

test('validation reports broken mixes and unknown families', () => {
  const matrix = loadMatrix(`
run_order:
  - phase: p
    families: [missing]
families:
  cart:
    operations: [cartAdd, cartRemove]
    mix: [1]
slo: {p95_ms: 10, unexpected_error_rate: 0.1, sustained_5xx: 0}
ramp: {step_seconds: 10}
profiles:
  good:
    warmup: {duration: 1m, from_rps: 1, to_rps: 2}
    ramp: {duration: 2m, from_rps: 2, to_rps: 4, step: 30s}
    soak: {duration: 1m}
    cooldown: {duration: 1m}
    randomization:
      seed: 1
      family_weights: {reshuffle_every: 30s, min_weight: 0.1, max_weight: 0.2}
      burst: {probability: 0.1, multiplier: [1, 2], duration: [1s, 2s]}
      lull: {probability: 0.1, multiplier: [0.5, 1], duration: [1s, 2s]}
      think_time_ms: [0, 10]
`);
  const validation = validateMatrix(matrix);
  assert.ok(validation.errors.some((error) => error.includes('unknown family missing')));
  assert.ok(validation.errors.some((error) => error.includes('mix length')));
});

test('dataset declares the canonical staff identity pool', () => {
  const dataset = loadDatasetConfig(datasetText);
  assert.equal(dataset.staffIdentities, 64);
});

test('product pools follow the dataset', () => {
  const dataset = loadDatasetConfig(datasetText);
  assert.equal(productPool(dataset, 'hot').size, 200);
  assert.equal(productPool(dataset, 'cold').size, 1800);
  assert.equal(productPool(dataset, 'hot').stockPerVariant, 100000);
});
