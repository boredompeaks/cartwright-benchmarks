import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadMatrix, validateMatrix } from '../src/matrix.js';
import {
  buildLoadShape, selectIteration, buildK6Stages, buildRampStages, shapeMetadata, rateAt, weightWindowAt,
  flashEventAt, FLASH_MAX_MULTIPLIER, FLASH_MAX_DURATION_SECONDS, FLASH_MAX_FAMILY_BIAS,
} from '../src/schedule.js';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const matrix = loadMatrix(readFileSync(resolve(REPO, 'matrix.yaml'), 'utf8'));
const profile = matrix.profiles.full_ramp;

function build(overrides = {}, env = {}) {
  return buildLoadShape(profile, { seed: 20261217, matrix, families: Object.keys(matrix.families), env, ...overrides });
}

test('full_ramp shape has warm-up, ramp, soak and cool-down durations', () => {
  const shape = build();
  assert.equal(shape.totalSeconds, 120 + 480 + 180 + 60);
  assert.deepEqual(shape.phaseSeconds, { warmup: 120, ramp: 480, soak: 180, cooldown: 60 });
  assert.ok(shape.maxRps >= 32);
  assert.ok(shape.maxRps <= 32 * 3);
});

test('full_ramp warm-up holds 1 RPS and the ramp starts at 1 RPS', () => {
  // No burst/lull noise: assert the base envelope, not a seeded event.
  const shape = build({}, { BENCH_BURST_PROB: '0', BENCH_LULL_PROB: '0' });
  const warmup = shape.segments.filter((segment) => segment.phase === 'warmup');
  assert.ok(warmup.length > 0);
  assert.ok(warmup.every((segment) => segment.rps === 1 && segment.idealRps === 1));
  assert.equal(buildK6Stages(shape).startRate, 1);
  const ramp = shape.segments.filter((segment) => segment.phase === 'ramp');
  assert.equal(ramp[ramp.length - 1].rps, 32);
});

const QUIET = { BENCH_BURST_PROB: '0', BENCH_LULL_PROB: '0' };

test('exponential full_ramp is geometric, monotonic and ends at to_rps', () => {
  const shape = build({}, QUIET);
  assert.equal(shape.rampMode, 'exponential');
  const rampRates = shape.baseRates.slice(120, 120 + 480);
  assert.equal(rampRates.length, 480);
  let previous = 0;
  for (const rate of rampRates) {
    assert.ok(rate >= previous - 1e-9, `ramp went backwards: ${rate} after ${previous}`);
    previous = rate;
  }
  // 16 stages of 30s: stage i targets 32^((i+1)/16).
  for (const stage of [0, 7, 10, 15]) {
    const expected = Math.pow(32, (stage + 1) / 16);
    assert.ok(Math.abs(rampRates[stage * 30] - expected) < 0.01, `stage ${stage}: ${rampRates[stage * 30]} vs ${expected}`);
  }
  assert.equal(rampRates[479], 32, 'the final ramp stage lands exactly on to_rps');
});

test('exponential ramp is materially slower than linear at 5 minutes', () => {
  const exponential = build({}, QUIET);
  const linear = buildLoadShape(
    { ...profile, rampMode: 'linear' },
    { seed: 20261217, matrix, families: Object.keys(matrix.families), env: QUIET },
  );
  const at5m = rateAt(exponential, 120 + 300);
  const linearAt5m = rateAt(linear, 120 + 300);
  assert.ok(at5m <= 12, `exponential at 5m is ${at5m} RPS`);
  assert.ok(linearAt5m >= 19, `linear at 5m is ${linearAt5m} RPS`);
  assert.ok(at5m < linearAt5m * 0.7);
  // The whole first 5-minute window averages below capacity too, which is why
  // a rolling 5-minute plateau can now fit before saturation.
  const firstFiveMinutes = exponential.baseRates.slice(120, 120 + 300);
  const mean = firstFiveMinutes.reduce((sum, rate) => sum + rate, 0) / firstFiveMinutes.length;
  assert.ok(mean <= 12, `first 5m mean is ${mean} RPS`);
});

test('exponential ramp keeps the 2m+8m+3m+1m envelope and soak', () => {
  const shape = build({}, QUIET);
  assert.equal(shape.totalSeconds, 840);
  assert.deepEqual(shape.phaseSeconds, { warmup: 120, ramp: 480, soak: 180, cooldown: 60 });
  const { stages } = buildK6Stages(shape);
  assert.equal(stages.reduce((total, stage) => total + Number.parseInt(stage.duration, 10), 0), 840);
  assert.ok(shape.baseRates.slice(600, 780).every((rate) => rate === 32), 'soak holds 32 RPS');
});

test('ramp mode normalizes from YAML and unknown modes are validation errors', () => {
  for (const key of ['mode', 'curve', 'ramp_mode']) {
    const parsed = loadMatrix(
      `profiles:\n  p:\n    ramp: {duration: 1m, from_rps: 1, to_rps: 10, step: 30s, ${key}: exponential}\n`,
    );
    assert.equal(parsed.profiles.p.rampMode, 'exponential', key);
  }
  const absent = loadMatrix('profiles:\n  p:\n    ramp: {duration: 1m, from_rps: 1, to_rps: 10}\n');
  assert.equal(absent.profiles.p.rampMode, 'step');
  const bad = loadMatrix('profiles:\n  p:\n    ramp: {duration: 1m, from_rps: 1, to_rps: 10, mode: zigzag}\n');
  assert.equal(bad.profiles.p.rampMode, 'zigzag');
  assert.ok(validateMatrix(bad).errors.some((error) => /ramp mode/.test(error)));
  assert.equal(matrix.profiles.full_ramp.rampMode, 'exponential');
  assert.equal(matrix.profiles.scaled.rampMode, 'step', 'profiles without a mode keep the historical step ramp');
});

test('BENCH_RAMP_MODE overrides the YAML mode in both directions', () => {
  const yamlExponential = build({}, QUIET);
  const overriddenLinear = build({}, { ...QUIET, BENCH_RAMP_MODE: 'linear' });
  assert.equal(overriddenLinear.rampMode, 'linear');
  assert.notEqual(overriddenLinear.scheduleHash, yamlExponential.scheduleHash);
  const stepProfile = { ...profile, rampMode: 'step' };
  const overriddenExponential = buildLoadShape(stepProfile, {
    seed: 20261217,
    matrix,
    families: Object.keys(matrix.families),
    env: { ...QUIET, BENCH_RAMP_MODE: 'exponential' },
  });
  assert.equal(overriddenExponential.rampMode, 'exponential');
  assert.equal(overriddenExponential.scheduleHash, yamlExponential.scheduleHash);
});

test('segments are contiguous, integral and cover the whole run', () => {
  const shape = build();
  assert.equal(shape.segments[0].startSecond, 0);
  assert.equal(shape.segments[shape.segments.length - 1].endSecond, shape.totalSeconds);
  for (let index = 1; index < shape.segments.length; index += 1) {
    assert.equal(shape.segments[index].startSecond, shape.segments[index - 1].endSecond);
  }
  for (const segment of shape.segments) {
    assert.ok(Number.isInteger(segment.rps), `rps ${segment.rps} is not integral (k6 requires int targets)`);
    assert.ok(segment.rps >= 0);
  }
});

test('the same seed reproduces the exact schedule', () => {
  const first = build();
  const second = build();
  assert.equal(JSON.stringify(first.segments), JSON.stringify(second.segments));
  assert.equal(JSON.stringify(first.weightWindows), JSON.stringify(second.weightWindows));
  assert.equal(JSON.stringify(first.events), JSON.stringify(second.events));
  assert.equal(first.scheduleHash, second.scheduleHash);
});

test('a different seed changes the randomized parts', () => {
  const first = build();
  const second = build({}, { BENCH_SEED: '99' });
  assert.notEqual(first.seed, second.seed);
  assert.notEqual(JSON.stringify(first.weightWindows), JSON.stringify(second.weightWindows));
});

test('family weights are normalized and inside the configured range', () => {
  const shape = build();
  const { minWeight, maxWeight } = profile.randomization.familyWeights;
  assert.equal(shape.weightWindows.length, Math.ceil(shape.totalSeconds / 30));
  for (const window of shape.weightWindows) {
    const values = Object.values(window.weights);
    const sum = values.reduce((total, value) => total + value, 0);
    assert.ok(Math.abs(sum - 1) < 0.001, `weights sum ${sum}`);
    for (const [name, raw] of Object.entries(window.raw)) {
      assert.ok(raw >= minWeight - 1e-9 && raw <= maxWeight + 1e-9, `${name} raw ${raw}`);
    }
    assert.equal(Object.keys(window.weights).length, 7);
  }
});

test('bursts and lulls respect multiplier and duration bounds', () => {
  const shape = build();
  assert.ok(shape.events.length > 0, 'expected at least one seeded event');
  for (const event of shape.events) {
    assert.ok(event.durationSeconds >= 5 && event.durationSeconds <= 15);
    if (event.kind === 'burst') assert.ok(event.multiplier >= 1.5 && event.multiplier <= 3);
    if (event.kind === 'lull') assert.ok(event.multiplier >= 0.1 && event.multiplier <= 0.4);
  }
  // Events never overlap.
  for (let index = 1; index < shape.events.length; index += 1) {
    assert.ok(shape.events[index].startSecond >= shape.events[index - 1].endSecond);
  }
});

test('iteration selection is deterministic and stateless', () => {
  const shape = build();
  const args = { second: 400, iteration: 1234 };
  const first = selectIteration(shape, args);
  const second = selectIteration(shape, args);
  assert.deepEqual(first, second);
  assert.ok(Object.keys(shape.familySpecs).includes(first.family));
  assert.ok(first.thinkTimeMs >= 0 && first.thinkTimeMs <= 300);
  const other = selectIteration(shape, { second: 400, iteration: 1235 });
  assert.ok(other.family !== first.family || other.operation !== first.operation || other.thinkTimeMs !== first.thinkTimeMs);
});

test('selection follows the weight window for the second', () => {
  const shape = build();
  const window = weightWindowAt(shape, 400);
  const picks = Array.from({ length: 200 }, (_, iteration) => selectIteration(shape, { second: 400, iteration }));
  for (const pick of picks) assert.equal(pick.windowIndex, window.index);
});

test('environment overrides change durations, rates, seed and think time', () => {
  const shape = build({}, {
    BENCH_SEED: '7',
    BENCH_WARMUP_DURATION: '10',
    BENCH_RAMP_DURATION: '20',
    BENCH_SOAK_DURATION: '5',
    BENCH_COOLDOWN_DURATION: '5',
    BENCH_RAMP_TO: '50',
    BENCH_THINK_MIN: '10',
    BENCH_THINK_MAX: '20',
  });
  assert.equal(shape.seed, 7);
  assert.equal(shape.totalSeconds, 40);
  assert.deepEqual(shape.phaseSeconds, { warmup: 10, ramp: 20, soak: 5, cooldown: 5 });
  assert.deepEqual(shape.thinkTimeMs, { min: 10, max: 20 });
  assert.ok(shape.maxRps >= 50);
});

test('k6 stages cover the schedule and stay integral', () => {
  const shape = build();
  const { startRate, stages, preAllocatedVUs, maxVUs } = buildK6Stages(shape);
  assert.ok(Number.isInteger(startRate));
  assert.ok(startRate >= 1);
  assert.equal(stages.reduce((total, stage) => total + Number.parseInt(stage.duration, 10), 0), shape.totalSeconds);
  for (const stage of stages) {
    assert.ok(Number.isInteger(stage.target));
    assert.match(stage.duration, /^\d+s$/);
  }
  assert.ok(preAllocatedVUs >= 10);
  assert.ok(maxVUs >= preAllocatedVUs);
});

test('rateAt and metadata are bounded', () => {
  const shape = build();
  assert.equal(rateAt(shape, 0), shape.segments[0].rps);
  assert.equal(rateAt(shape, shape.totalSeconds + 100), shape.segments[shape.segments.length - 1].rps);
  const metadata = shapeMetadata(shape, { maxSegments: 2, maxWindows: 1, maxEvents: 1 });
  assert.equal(metadata.segments.length, 2);
  assert.equal(metadata.segmentsTruncated, true);
  assert.equal(metadata.weightWindows.length, 1);
  assert.equal(metadata.events.length, 1);
  assert.equal(metadata.durationSeconds, shape.totalSeconds);
});

test('a coarser rate time unit expresses sub-1 RPS exactly', () => {
  for (const rps of [0.2, 0.4, 0.6, 0.8, 1.0]) {
    const shape = build({}, {
      BENCH_RATE_TIME_UNIT: '5',
      BENCH_WARMUP_DURATION: '0',
      BENCH_RAMP_FROM: String(rps),
      BENCH_RAMP_TO: String(rps),
      BENCH_RAMP_DURATION: '60',
      BENCH_RAMP_STEP: '60',
      BENCH_SOAK_DURATION: '0',
      BENCH_COOLDOWN_DURATION: '0',
      BENCH_BURST_PROB: '0',
      BENCH_LULL_PROB: '0',
    });
    assert.equal(rateAt(shape, 0), rps);
    const { timeUnit, stages, startRate } = buildK6Stages(shape);
    assert.equal(timeUnit, '5s');
    assert.equal(stages.length, 1);
    assert.equal(stages[0].target, Math.round(rps * 5));
    assert.equal(startRate, Math.max(1, Math.round(rps * 5)));
  }
});

test('generic ramp stages', () => {
  const stages = buildRampStages({ fromRps: 1, toRps: 10, durationSeconds: 300, stepSeconds: 60 });
  assert.equal(stages.length, 5);
  assert.equal(stages[stages.length - 1].target, 10);
  const linear = buildRampStages({ fromRps: 1, toRps: 10, durationSeconds: 300, mode: 'linear' });
  assert.equal(linear.length, 2);
  const exponential = buildRampStages({
    fromRps: 1, toRps: 16, durationSeconds: 240, stepSeconds: 60, mode: 'exponential',
  });
  assert.deepEqual(exponential.map((stage) => stage.target), [2, 4, 8, 16]);
  assert.deepEqual(exponential.map((stage) => stage.duration), ['60s', '60s', '60s', '60s']);
});

// --- Flash-sale events ---------------------------------------------------

test('flash windows are deterministic from the seed', () => {
  const env = { BENCH_FLASH_PROB: '1' };
  const first = build({}, env);
  const second = build({}, env);
  assert.deepEqual(first.flashEvents, second.flashEvents);
  assert.ok(first.flashEvents.length > 0);
  const other = build({}, { ...env, BENCH_SEED: '99' });
  assert.notDeepEqual(first.flashEvents, other.flashEvents);
  for (const event of first.flashEvents) {
    assert.ok(event.startSecond >= 0);
    assert.ok(event.endSecond <= first.totalSeconds);
    assert.ok(event.endSecond > event.startSecond);
  }
});

test('flash multiplies rates without going negative and clamps the multiplier', () => {
  const shape = build({}, { BENCH_FLASH_PROB: '1', BENCH_FLASH_MULTIPLIER: '100' });
  const base = build({}, { BENCH_FLASH_PROB: '0' });
  assert.ok(shape.flashEvents.length > 0);
  for (const event of shape.flashEvents) {
    assert.equal(event.multiplier, FLASH_MAX_MULTIPLIER);
    for (let second = event.startSecond; second < event.endSecond; second += 1) {
      assert.ok(rateAt(shape, second) >= 0);
    }
  }
  for (const segment of shape.segments) assert.ok(segment.rps >= 0);
  const event = shape.flashEvents[0];
  assert.ok(rateAt(shape, event.startSecond) >= rateAt(base, event.startSecond));
  assert.ok(shape.maxRps >= base.maxRps);
});

test('flash duration is clamped and ranges accept scalar or min:max forms', () => {
  const clamped = build({}, { BENCH_FLASH_PROB: '1', BENCH_FLASH_DURATION: '9999' });
  for (const event of clamped.flashEvents) {
    assert.ok(event.durationSeconds <= FLASH_MAX_DURATION_SECONDS);
  }
  const scalar = build({}, { BENCH_FLASH_PROB: '1', BENCH_FLASH_MULTIPLIER: '3', BENCH_FLASH_DURATION: '12' });
  for (const event of scalar.flashEvents) {
    assert.equal(event.multiplier, 3);
    if (event.endSecond < scalar.totalSeconds) assert.equal(event.durationSeconds, 12);
  }
  const range = build({}, {
    BENCH_FLASH_PROB: '1', BENCH_FLASH_MULTIPLIER: '2:3', BENCH_FLASH_DURATION: '5s:10s',
  });
  for (const event of range.flashEvents) {
    assert.ok(event.multiplier >= 2 && event.multiplier <= 3);
    assert.ok(event.durationSeconds >= 1 && event.durationSeconds <= 10);
    if (event.endSecond < range.totalSeconds) assert.ok(event.durationSeconds >= 5);
  }
});

test('family bias applies only inside a flash window', () => {
  const biased = build({}, { BENCH_FLASH_PROB: '1', BENCH_FLASH_FAMILY_BIAS: '3' });
  const unbiased = build({}, { BENCH_FLASH_PROB: '1', BENCH_FLASH_FAMILY_BIAS: '0' });
  const event = biased.flashEvents[0];
  assert.ok(event);
  const countHot = (shape, second) => {
    let hot = 0;
    for (let iteration = 0; iteration < 400; iteration += 1) {
      const pick = selectIteration(shape, { second, iteration });
      if (shape.flash.hotFamilies.includes(pick.family)) hot += 1;
    }
    return hot;
  };
  assert.ok(countHot(biased, event.startSecond) > countHot(unbiased, event.startSecond));
  assert.equal(selectIteration(biased, { second: event.startSecond, iteration: 0 }).flashActive, true);
  assert.equal(selectIteration(biased, { second: event.startSecond, iteration: 0 }).flashFamilyBias, 3);

  let outside = null;
  for (let second = 0; second < biased.totalSeconds; second += 1) {
    if (!flashEventAt(biased, second)) {
      outside = second;
      break;
    }
  }
  assert.ok(outside !== null);
  for (let iteration = 0; iteration < 50; iteration += 1) {
    assert.deepEqual(
      selectIteration(biased, { second: outside, iteration }),
      selectIteration(unbiased, { second: outside, iteration }),
    );
  }
});

test('flash probability 0 is a strict no-op', () => {
  const implicit = build();
  const explicit = build({}, { BENCH_FLASH_PROB: '0' });
  assert.deepEqual(implicit.flashEvents, []);
  assert.equal(JSON.stringify(implicit.segments), JSON.stringify(explicit.segments));
  assert.equal(JSON.stringify(implicit.events), JSON.stringify(explicit.events));
  assert.equal(JSON.stringify(implicit.weightWindows), JSON.stringify(explicit.weightWindows));
  assert.equal(implicit.scheduleHash, explicit.scheduleHash);
  assert.equal(shapeMetadata(explicit).flash, undefined);
});

test('flash metadata is bounded', () => {
  const shape = build({}, { BENCH_FLASH_PROB: '1', BENCH_FLASH_FAMILY_BIAS: '99' });
  const metadata = shapeMetadata(shape, { maxFlashEvents: 1 });
  assert.equal(metadata.flash.eventCount, shape.flashEvents.length);
  assert.equal(metadata.flashEvents.length, 1);
  assert.equal(metadata.flashEventsTruncated, true);
  assert.equal(metadata.flash.maxMultiplier, FLASH_MAX_MULTIPLIER);
  assert.ok(metadata.flash.familyBias <= FLASH_MAX_FAMILY_BIAS);
  assert.equal(metadata.flashEvents[0].hotFamilies, undefined);
  assert.ok(metadata.flash.hotFamilies.includes('checkout_hot'));
});

test('capacity and saturation profiles have no flash unless configured', () => {
  for (const name of ['capacity_ramp', 'saturation_ramp']) {
    const shape = buildLoadShape(matrix.profiles[name], {
      seed: 20261217, matrix, families: Object.keys(matrix.families),
    });
    assert.deepEqual(shape.flashEvents, []);
    assert.equal(shape.flash.probability, 0);
    const explicitZero = buildLoadShape(matrix.profiles[name], {
      seed: 20261217, matrix, families: Object.keys(matrix.families), env: { BENCH_FLASH_PROB: '0' },
    });
    assert.equal(shape.scheduleHash, explicitZero.scheduleHash);
    assert.equal(JSON.stringify(shape.segments), JSON.stringify(explicitZero.segments));
  }
});
