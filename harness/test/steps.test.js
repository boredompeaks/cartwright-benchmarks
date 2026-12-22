import test from 'node:test';
import assert from 'node:assert/strict';
import { parseK6JsonLines, collectSteps, averageScheduledRate } from '../src/steps.js';
import { buildLoadShape } from '../src/schedule.js';
import { loadMatrix } from '../src/matrix.js';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const matrix = loadMatrix(readFileSync(resolve(REPO, 'matrix.yaml'), 'utf8'));

function point(metric, time, value, tags = {}) {
  return JSON.stringify({ type: 'Point', metric, data: { time: new Date(time).toISOString(), value, tags } });
}

test('parses k6 JSON lines and ignores malformed entries', () => {
  const text = [
    '{"type":"Metric","metric":"bench_iteration","data":{}}',
    point('bench_iteration', 1000, 1, { family: 'cart' }),
    'not json',
    '',
    point('bench_op_duration_ms', 1100, 42, { family: 'cart', operation: 'cartAdd' }),
  ].join('\n');
  const samples = parseK6JsonLines(text);
  assert.equal(samples.length, 2);
  assert.equal(samples[1].value, 42);
  assert.equal(samples[1].tags.family, 'cart');
});

test('buckets samples into steps with percentiles and error counts', () => {
  const start = Date.parse('2026-01-01T00:00:00Z');
  const lines = [];
  for (let index = 0; index < 100; index += 1) {
    lines.push(point('bench_op_duration_ms', start + 1000, index + 1, { family: 'checkout' }));
  }
  lines.push(point('bench_iteration', start + 1000, 1, { family: 'checkout' }));
  lines.push(point('bench_iteration', start + 2000, 1, { family: 'checkout' }));
  lines.push(point('bench_op_outcome', start + 1000, 1, { outcome: 'ok' }));
  lines.push(point('bench_op_outcome', start + 41000, 1, { outcome: 'unexpected_error' }));
  lines.push(point('bench_http_status', start + 41000, 1, { status: '503' }));
  lines.push(point('bench_orders_completed', start + 1000, 1, {}));
  lines.push(point('bench_op_duration_ms', start + 41000, 500, { family: 'checkout' }));
  lines.push(point('bench_iteration', start + 41000, 1, { family: 'checkout' }));

  const steps = collectSteps(parseK6JsonLines(lines.join('\n')), {
    bucketSeconds: 30,
    startTime: start,
    shape: buildLoadShape(matrix.profiles.full_ramp, { seed: 1, matrix, families: ['checkout'] }),
  });
  assert.equal(steps.length, 2);
  assert.equal(steps[0].p50_ms, 50.5);
  assert.equal(steps[0].p95_ms, 95.05);
  assert.equal(steps[0].p99_ms, 99.01);
  assert.equal(steps[0].achieved_rps, Math.round((2 / 30) * 1000) / 1000);
  assert.equal(steps[0].errors.ok, 1);
  assert.equal(steps[0].orders_completed, 1);
  assert.equal(steps[1].errors.unexpected_error, 1);
  assert.equal(steps[1].status_counts['503'], 1);
  assert.ok(steps[0].offered_rps > 0);
});

test('average scheduled rate follows the shape envelope', () => {
  const shape = buildLoadShape(matrix.profiles.full_ramp, {
    seed: 3, matrix, families: ['cart'],
    env: { BENCH_BURST_PROB: '0', BENCH_LULL_PROB: '0' },
  });
  const average = averageScheduledRate(shape, 0, 30);
  assert.equal(average, 1, 'full_ramp warm-up holds 1 RPS');
  const soakStart = 120 + 480;
  assert.equal(averageScheduledRate(shape, soakStart, soakStart + 30), Math.round(shape.config.ramp.toRps));
});

test('resource samples are bucketed and averaged', () => {
  const start = Date.parse('2026-01-01T00:00:00Z');
  const lines = [point('bench_iteration', start + 1000, 1, {})].join('\n');
  const steps = collectSteps(parseK6JsonLines(lines), {
    bucketSeconds: 30,
    startTime: start,
    resources: [
      { time: start + 1000, cpu_pct: 20, mem_pct: 40, db: { qps: 5 } },
      { time: start + 2000, cpu_pct: 30, mem_pct: 50 },
    ],
  });
  assert.equal(steps[0].cpu_pct, 25);
  assert.equal(steps[0].mem_pct, 45);
  assert.deepEqual(steps[0].db, { qps: 5 });
});

test('steps carry sorted duration samples and iteration counts', () => {
  const start = Date.parse('2026-01-01T00:00:00Z');
  const lines = [
    point('bench_op_duration_ms', start + 1000, 30, { family: 'cart' }),
    point('bench_op_duration_ms', start + 1000, 10, { family: 'cart' }),
    point('bench_family_duration_ms', start + 1000, 20, { family: 'cart' }),
    point('bench_iteration', start + 1000, 1, { family: 'cart' }),
    point('bench_iteration', start + 2000, 1, { family: 'cart' }),
  ].join('\n');
  const [step] = collectSteps(parseK6JsonLines(lines), { bucketSeconds: 30, startTime: start });
  assert.deepEqual(step.durations_ms, [10, 20, 30]);
  assert.equal(step.iterations, 2);
  assert.equal(step.p95_ms, 29);
  // No shape: the measured window is unknown, so nothing is excluded.
  assert.equal(step.measured, true);
});

test('measured marks only ramp+soak windows when the shape has phases', () => {
  const start = Date.parse('2026-01-01T00:00:00Z');
  const shape = buildLoadShape(matrix.profiles.full_ramp, {
    seed: 1, matrix, families: ['cart'],
  });
  // full_ramp: warmup 120s, ramp 480s, soak 180s, cooldown 60s.
  const lines = [
    point('bench_iteration', start + 1000, 1, {}), // bucket 0: warm-up
    point('bench_iteration', start + 125000, 1, {}), // bucket 4: ramp
    point('bench_iteration', start + 779000, 1, {}), // bucket 25: soak end
    point('bench_iteration', start + 790000, 1, {}), // bucket 26: cool-down
  ].join('\n');
  const steps = collectSteps(parseK6JsonLines(lines), { bucketSeconds: 30, startTime: start, shape });
  const byIndex = Object.fromEntries(steps.map((step) => [step.index, step.measured]));
  assert.equal(byIndex[0], false);
  assert.equal(byIndex[4], true);
  assert.equal(byIndex[25], true);
  assert.equal(byIndex[26], false);

  // Runner shape forwards segments only: phase totals are derived from them.
  const segmentsOnly = { totalSeconds: shape.totalSeconds, segments: shape.segments };
  const derived = collectSteps(parseK6JsonLines(lines), {
    bucketSeconds: 30, startTime: start, shape: segmentsOnly,
  });
  assert.deepEqual(
    derived.map((step) => step.measured),
    steps.map((step) => step.measured),
  );
});
