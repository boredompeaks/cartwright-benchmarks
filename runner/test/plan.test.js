'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const {
  buildPlan, mulberry32, hashString, shuffle, parseRunProfiles, runProfileDuration,
  balancedPlatformOrders, repetitionSeed, verifyPlanParity, parseProfileDurations,
  buildResultsIndex, renderResultsIndexMarkdown, seededDatasetIdentity, datasetHashFromMetadata,
} = require('../plan');
const bench = require('../lib/bench');

function matrixData() {
  return bench.loadYamlTolerant(path.join(bench.REPO_ROOT, 'matrix.yaml')).data;
}

function plan(overrides = {}) {
  return buildPlan({
    matrix: path.join(bench.REPO_ROOT, 'matrix.yaml'),
    seed: null,
    repeats: null,
    warmup: null,
    cooldown: null,
    phases: [],
    platforms: [],
    profiles: [],
    runProfiles: [],
    ...overrides,
  });
}

test('run_order is expanded in matrix.yaml order', () => {
  const runnable = matrixData().run_order.filter((entry) => Array.isArray(entry.families));
  const result = plan();
  assert.equal(runnable.length, 1);
  assert.equal(result.phases[0].phase, runnable[0].phase);
  assert.equal(result.phases[0].phase, 'combined_full');
});

test('matrix.yaml needs no prose repair now that its prose is commented', () => {
  const result = plan();
  assert.equal(result.matrix.repaired_prose, false);
});

test('leading prose repair is reported, not hidden', () => {
  const file = path.join(os.tmpdir(), `matrix-prose-${process.pid}.yaml`);
  fs.writeFileSync(file, 'two prose lines\nbefore the first key\nrun_order:\n  - phase: x\n    families: [a]\n');
  try {
    const loaded = bench.loadYamlTolerant(file);
    assert.equal(loaded.repaired, true);
    assert.equal(loaded.data.run_order[0].phase, 'x');
  } finally {
    fs.rmSync(file, { force: true });
  }
});

test('the default plan is the 72-stage matrix: 6 engines x 2 tiers x 2 modes x 3 trials', () => {
  const result = plan();
  const matrix = matrixData();
  const phases = matrix.run_order.filter((entry) => Array.isArray(entry.families)).map((entry) => entry.phase);
  const repeats = Number(matrix.plan?.repetitions ?? 3);
  assert.deepEqual(matrix.profiles_enabled, ['tuned']);
  assert.deepEqual(result.tiers, ['A', 'B']);
  assert.deepEqual(result.modes, ['knee', 'defense']);
  const perPhase = bench.PLATFORMS.length * 1 * repeats * 2 * 2;
  assert.equal(result.counts.total, perPhase * phases.length);
  assert.equal(result.counts.total, 72);
  assert.deepEqual(result.counts.by_tier, { A: 36, B: 36 });
  assert.deepEqual(result.counts.by_mode, { knee: 36, defense: 36 });
  assert.ok(result.steps.every((step) => step.profile === 'tuned'));
  assert.ok(!result.steps.some((step) => step.profile === 'oob'));
  for (const phase of phases) {
    assert.equal(result.counts.by_phase[phase], perPhase, phase);
  }
  for (const platform of bench.PLATFORMS) {
    assert.equal(result.counts.by_platform[platform], 1 * repeats * 2 * 2 * phases.length, platform);
  }
  // Every stage keeps the 14m envelope (2m warm-up + 8m ramp + 3m soak + 1m cool-down).
  assert.ok(result.steps.every((step) => step.duration_seconds === 840));
  assert.ok(result.steps.some((step) => step.mode === 'knee' && step.throttle_off === true));
  assert.ok(result.steps.some((step) => step.mode === 'defense' && step.throttle_off === false));
});

test('each platform step is ready when its adapter exists, otherwise blocked as N/A', () => {
  const result = plan();
  const stepsPerPlatform = result.counts.total / bench.PLATFORMS.length;
  for (const platform of bench.PLATFORMS) {
    const steps = result.steps.filter((step) => step.platform === platform);
    const present = bench.adapterPresent(platform);
    assert.equal(steps.length, stepsPerPlatform);
    assert.ok(steps.every((step) => step.status === (present ? 'ready' : 'blocked')), platform);
    if (!present) assert.ok(steps.every((step) => /N\/A/.test(step.blocker)), platform);
  }
});

test('tbd phase is not expanded into steps', () => {
  const result = plan();
  assert.ok(!result.steps.some((step) => step.phase === 'tbd'));
});

test('the seed is explicit from matrix.plan.seed (never 20260101) and --seed overrides', () => {
  const matrix = matrixData();
  const defaulted = plan();
  assert.equal(defaulted.seed, Number(matrix.plan.seed));
  assert.notEqual(defaulted.seed, 20260101);
  assert.equal(defaulted.seed_source, 'matrix');

  const explicit = plan({ seed: 7 });
  assert.equal(explicit.seed, 7);
  assert.equal(explicit.seed_source, 'cli');
  assert.ok(explicit.steps.every((step) => step.seed === repetitionSeed(7, step.phase, step.profile, step.run_profile || 'base', step.repetition)));
});

test('a matrix with no plan seed is a configuration error, not a hidden default', () => {
  const file = path.join(os.tmpdir(), `matrix-noseed-${process.pid}.yaml`);
  fs.writeFileSync(file, [
    'run_order:',
    '  - phase: p',
    '    families: [cart]',
    'families:',
    '  cart:',
    '    operations: [cartAdd]',
    '    mix: [100]',
    '',
  ].join('\n'));
  try {
    assert.throws(() => plan({ matrix: file }), /plan seed is not set/);
  } finally {
    fs.rmSync(file, { force: true });
  }
});

test('plan is deterministic for a seed and changes with another seed', () => {
  const a = plan({ seed: 7 });
  const b = plan({ seed: 7 });
  const c = plan({ seed: 8 });
  assert.deepEqual(a.steps.map((s) => s.id), b.steps.map((s) => s.id));
  assert.equal(a.fingerprint, b.fingerprint);
  assert.notEqual(a.fingerprint, c.fingerprint);
  assert.notDeepEqual(a.steps.map((s) => s.seed), c.steps.map((s) => s.seed));
});

test('per-repetition seeds are independent, reproducible and shared across platforms', () => {
  const result = plan({ seed: 11 });
  const firstPhase = result.phases.find((phase) => phase.runnable).phase;
  const tunedRep1 = result.steps.filter((step) => step.phase === firstPhase && step.repetition === 1);
  const rep2 = result.steps.filter((step) => step.phase === firstPhase && step.repetition === 2);
  assert.equal(new Set(tunedRep1.map((step) => step.seed)).size, 1, 'same rep seed across platforms');
  assert.equal(new Set(rep2.map((step) => step.seed)).size, 1);
  assert.notEqual(tunedRep1[0].seed, rep2[0].seed, 'repetitions are independent');
  assert.equal(
    repetitionSeed(11, firstPhase, 'tuned', 'base', 1),
    repetitionSeed(11, firstPhase, 'tuned', 'base', 1),
  );
  // Per-step seed is recorded and payment_fault_seed follows it when faults are on.
  const correctness = plan({ platforms: ['saleor'], profiles: ['tuned'], runProfiles: ['correctness'], phases: ['combined_full'] });
  assert.ok(correctness.steps.length > 0);
  for (const step of correctness.steps) {
    assert.equal(step.payment_fault_rate, 0.15);
    assert.equal(step.payment_fault_seed, step.seed);
    assert.ok(Number.isInteger(step.seed));
  }
});

test('platform_order is honored for rep 1 and balanced for any repetition count', () => {
  const matrix = matrixData();
  const base = matrix.platform_order;
  for (const reps of [1, 2, 3, 4]) {
    const design = balancedPlatformOrders(base, reps);
    assert.equal(design.repetitions, reps);
    assert.deepEqual(design.orders['1'], base, `rep 1 keeps matrix order (reps=${reps})`);
    assert.equal(design.exact_position_balance, true, `every position is used ${reps} times (reps=${reps})`);
    assert.equal(design.balanced_within_one, true, `cell counts differ by at most one (reps=${reps})`);
    assert.equal(design.imbalance, reps % base.length === 0 ? 0 : 1, `recorded imbalance (reps=${reps})`);
    assert.deepEqual(design.position_totals, Array(base.length).fill(reps));
    for (const order of design.order_list) {
      assert.deepEqual([...order].sort(), [...base].sort(), 'every repetition is a permutation');
    }
    for (const platform of base) {
      assert.equal(design.position_counts[platform].reduce((a, b) => a + b, 0), reps, platform);
    }
    for (let position = 0; position < base.length; position += 1) {
      assert.equal(base.reduce((sum, platform) => sum + design.position_counts[platform][position], 0), reps);
    }
    if (reps === 3) {
      // 6 platforms x 3 reps = 18 slots: each position is occupied 3 times and
      // every platform-position cell is 0 or 1.
      assert.deepEqual(design.position_totals, [3, 3, 3, 3, 3, 3]);
      assert.equal(design.cell_min, 0);
      assert.equal(design.cell_max, 1);
    }
  }

  const result = plan();
  assert.deepEqual(result.platform_order, base);
  assert.deepEqual(result.platform_orders, result.platform_order_design.orders);
  assert.equal(result.platform_order_design.repetitions, result.repeats);
  for (const phase of result.phases.filter((entry) => entry.runnable)) {
    for (let repetition = 1; repetition <= result.repeats; repetition += 1) {
      const ordered = result.steps
        .filter((step) => step.phase === phase.phase && step.repetition === repetition)
        .map((step) => step.platform)
        .filter((platform, index, list) => list.indexOf(platform) === index);
      assert.deepEqual(ordered, result.platform_orders[String(repetition)], `${phase.phase} rep ${repetition}`);
    }
  }
  // --no-randomize keeps the matrix order for every repetition and records the
  // resulting (deliberate) imbalance instead of pretending it is balanced.
  const fixed = plan({ noRandomize: true, repeats: 2 });
  assert.deepEqual(fixed.platform_orders['1'], base);
  assert.deepEqual(fixed.platform_orders['2'], base);
  assert.match(fixed.platform_order_design.method, /fixed matrix order/);
  assert.equal(fixed.platform_order_design.imbalance, 2);
  assert.equal(fixed.platform_order_design.balanced_within_one, false);
});

test('requested platforms follow platform_order and unknown platforms are rejected', () => {
  const result = plan({ platforms: ['cartwright', 'saleor'] });
  assert.deepEqual(result.platforms.map((entry) => entry.platform), ['saleor', 'cartwright']);
  assert.throws(() => plan({ platforms: ['shopify'] }), /unknown platform/);
  assert.throws(() => bench.platformOrder({ platform_order: ['saleor'] }), /exactly once/);
});

test('obsolete rate_rps_per_family is gone and step fields keep their historical shape', () => {
  const result = plan({ platforms: ['saleor'], profiles: ['tuned'], runProfiles: ['scaled'], phases: ['combined_full'] });
  const [step] = result.steps;
  assert.equal(Object.prototype.hasOwnProperty.call(step, 'rate_rps_per_family'), false);
  for (const key of [
    'index', 'id', 'phase', 'families', 'rate', 'run_profile', 'abort_on_slo', 'journey_profile',
    'journey_abandon_scale', 'payment_fault_rate', 'payment_fault_seed', 'flash', 'fault_windows',
    'ramp_profile', 'ramp', 'duration', 'duration_seconds', 'platform', 'profile', 'repetition',
    'adapter_present', 'status', 'blocker', 'warmup_seconds', 'cooldown_seconds', 'commands',
  ]) {
    assert.ok(key in step, `missing step.${key}`);
  }
  assert.equal(step.duration, '240s');
  assert.equal(step.duration_seconds, 240);
  assert.equal(step.measured_duration_seconds, 180);
  assert.equal(step.ramp_seconds, 120);
  assert.equal(step.soak_seconds, 60);
});

test('plan emits shared inputs, per-step schedule hashes, parity check and fingerprint', () => {
  const result = plan({ seed: 5 });
  assert.equal(result.parity.ok, true);
  for (const check of [
    'schedule_hash', 'journey_profile', 'families', 'dataset_sha256', 'nginx_sha256',
    'cgroup_limits', 'fault_policy', 'seed',
  ]) assert.ok(result.parity.checks.includes(check), check);
  assert.match(result.fingerprint, /^[0-9a-f]{64}$/);
  assert.match(result.inputs.dataset_sha256, /^[0-9a-f]{64}$/);
  assert.match(result.inputs.nginx_sha256, /^[0-9a-f]{64}$/);
  assert.equal(result.inputs.cgroup_limits.cpus, 2, 'tier A is the default envelope');
  assert.equal(result.inputs.cgroup_limits_by_tier.B.cpus, 4);
  assert.equal(result.inputs.cgroup_limits_by_tier.B.memory_max_bytes, 8 * 1024 * 1024 * 1024);
  assert.equal(result.inputs.cgroup_limits.memory_max_bytes, 4 * 1024 * 1024 * 1024);
  for (const step of result.steps) {
    assert.match(step.schedule_hash, /^[0-9a-f]{16}$/);
    assert.match(step.inputs_hash, /^[0-9a-f]{64}$/);
    assert.equal(step.dataset_sha256, result.inputs.dataset_sha256);
    assert.equal(step.nginx_sha256, result.inputs.nginx_sha256);
  }
  // The schedule hash matches the harness schedule identity for the same inputs.
  const first = result.steps[0];
  const shape = require('../../harness/src/schedule.js').buildLoadShape(
    require('../../harness/src/matrix.js').loadMatrix(fs.readFileSync(path.join(bench.REPO_ROOT, 'matrix.yaml'), 'utf8')).profiles[first.ramp_profile],
    {
      seed: first.seed,
      env: { BENCH_SEED: String(first.seed) },
      matrix: require('../../harness/src/matrix.js').loadMatrix(fs.readFileSync(path.join(bench.REPO_ROOT, 'matrix.yaml'), 'utf8')),
      families: first.families,
    },
  );
  assert.equal(first.schedule_hash, shape.scheduleHash);

  // A tampered plan fails the parity preflight and names the offending fields.
  const tampered = JSON.parse(JSON.stringify(result));
  tampered.steps[1].schedule_hash = '0000000000000000';
  tampered.steps[1].journey_profile = 'not-a-profile';
  tampered.steps[1].dataset_sha256 = 'f'.repeat(64);
  const check = verifyPlanParity(tampered);
  assert.equal(check.ok, false);
  assert.ok(check.mismatches.some((entry) => entry.field === 'schedule_hash'));
  assert.ok(check.mismatches.some((entry) => entry.field === 'journey_profile'));
  assert.ok(check.mismatches.some((entry) => entry.field === 'dataset_sha256'));
});

test('warm-up and cool-down derive from the selected ramp profile, not a 60s default', () => {
  const full = plan({
    platforms: ['saleor'], profiles: ['tuned'], runProfiles: ['tuned'], phases: ['combined_full'],
  });
  assert.equal(full.warmup_seconds, 120, 'full_ramp warm-up is 2m');
  assert.equal(full.cooldown_seconds, 60);
  assert.equal(full.warmup_seconds_by_ramp_profile.full_ramp, 120);
  assert.equal(full.warmup_cooldown_source, 'ramp-profile');
  assert.equal(full.steps[0].ramp.ramp.mode, 'exponential', 'full_ramp uses the geometric curve');
  assert.ok(full.steps.every((step) => step.warmup_seconds === 120 && step.cooldown_seconds === 60));

  const correctness = plan({
    platforms: ['saleor'], profiles: ['tuned'], runProfiles: ['correctness'], phases: ['combined_full'],
  });
  assert.equal(correctness.warmup_seconds, 60, 'correctness_ramp warm-up is 1m');
  assert.equal(correctness.warmup_seconds_by_ramp_profile.correctness_ramp, 60);

  const overridden = plan({
    platforms: ['saleor'], profiles: ['tuned'], runProfiles: ['tuned'], phases: ['combined_full'],
    warmup: 5, cooldown: 7,
  });
  assert.equal(overridden.warmup_seconds, 5);
  assert.equal(overridden.cooldown_seconds, 7);
  assert.equal(overridden.warmup_cooldown_source, 'cli-override');
});

test('plan marks admin-mixed steps non-comparative and keeps them out of the score', () => {
  // The default matrix has no admin phase (the 72-stage matrix stays
  // comparative). Append an admin-focused run_order to a copy of matrix.yaml
  // so the non-comparative machinery is still exercised.
  const file = path.join(os.tmpdir(), `matrix-admin-${process.pid}.yaml`);
  const text = fs.readFileSync(path.join(bench.REPO_ROOT, 'matrix.yaml'), 'utf8');
  const adminRunOrder = 'run_order:\n  - phase: checkout_admin_focus\n    families: [checkout, checkout_hot, admin]\n    profile: focused_ramp\n';
  fs.writeFileSync(file, text.replace(/run_order:[\s\S]*?(?=\nprofiles:)/, adminRunOrder));
  try {
    const result = plan({ matrix: file, platforms: ['saleor'], profiles: ['tuned'] });
    const adminFocus = result.steps.filter((step) => step.phase === 'checkout_admin_focus');
    assert.ok(adminFocus.length);
    assert.ok(adminFocus.every((step) => step.comparative === false));
    assert.ok(adminFocus.every((step) => step.admin_families.includes('admin')));
    assert.match(adminFocus[0].comparative_reason, /excluded from the score/);
    assert.deepEqual(result.scoring.excluded_families, ['admin']);
    assert.equal(result.counts.by_comparative.false, adminFocus.length);
    assert.equal(result.counts.by_comparative.true, 0);

    // The recorded family list is authoritative: a correctness run in the
    // admin-focused phase does not measure admin and stays comparative.
    const correctness = plan({
      matrix: file, platforms: ['saleor'], profiles: ['tuned'], runProfiles: ['correctness'],
      phases: ['checkout_admin_focus'],
    });
    assert.ok(correctness.steps.length);
    assert.ok(correctness.steps.every((step) => step.comparative === true));
  } finally {
    fs.rmSync(file, { force: true });
  }
});

function cgroupVerifyFile(platform, actual = {}) {
  const sut = {
    cpu_max: '400000 100000', memory_max: '4294967296', memory_swap_max: '0', subtree_control: 'cpu memory pids',
    ...(actual.sut || {}),
  };
  const generator = {
    cpu_max: '200000 100000', memory_max: '2147483648', memory_swap_max: 'max', subtree_control: 'cpu memory pids',
    ...(actual.generator || {}),
  };
  const containers = {
    checked: true, expected_slice: 'bench.slice', items: [], failures: [], ok: true,
    ...(actual.containers || {}),
  };
  const file = path.join(os.tmpdir(), `cgroup-verify-${platform}-${process.pid}-${Math.random().toString(16).slice(2)}.json`);
  fs.writeFileSync(file, JSON.stringify({
    schema: 'commerce-bench/cgroup-verify/1',
    command: 'verify',
    layout: 'slice',
    root: '/sys/fs/cgroup',
    platform,
    ok: true,
    warnings: [],
    containers,
    slices: [
      { name: 'sut', label: `sut:${platform}`, path: '/sys/fs/cgroup/bench.slice', ok: true, expected: {}, actual: sut, checks: [] },
      { name: 'generator', label: 'generator', path: '/sys/fs/cgroup/benchgen.slice', ok: true, expected: {}, actual: generator, checks: [] },
    ],
  }));
  return file;
}

test('cgroup actual values are available only when containers.checked is true', () => {
  const checked = cgroupVerifyFile('saleor');
  const unchecked = cgroupVerifyFile('saleor', { containers: { checked: false, ok: true } });
  try {
    const ok = plan({ platforms: ['saleor'], cgroupVerify: [checked] });
    assert.equal(ok.steps[0].cgroup_actual.available, true);
    assert.equal(ok.steps[0].cgroup_actual.containers.checked, true);

    const no = plan({ platforms: ['saleor'], cgroupVerify: [unchecked] });
    assert.equal(no.steps[0].cgroup_actual.available, false);
    assert.match(no.steps[0].cgroup_actual.reasons.join(' '), /containers\.checked is not true/);
  } finally {
    fs.rmSync(checked, { force: true });
    fs.rmSync(unchecked, { force: true });
  }
});

test('parity compares actual cgroup values from verify artifacts and never claims them when absent', () => {
  // Hermetic seeded metadata: buildPlan otherwise scans gitignored local
  // adapter snapshot dirs, whose dataset spec may legitimately differ from
  // this checkout and would fail dataset parity for unrelated reasons.
  const spec = 'e'.repeat(64);
  const metadata = bench.PLATFORMS.map((platform) => {
    const file = path.join(os.tmpdir(), `cgroup-snapshot-meta-${platform}-${process.pid}.json`);
    fs.writeFileSync(file, JSON.stringify({ dataset_spec_hash: spec, profile: 'tuned', seed: 20261217 }));
    return `${platform}=${file}`;
  });
  try {
    const fallback = plan({ platforms: ['saleor', 'medusa'], snapshotMetadata: metadata });
    assert.equal(fallback.parity.verified.cgroup_limits, false);
    assert.ok(fallback.parity.warnings.some((warning) => /cgroup_limits: only 0\/2/.test(warning)));
    assert.equal(fallback.steps[0].cgroup_actual.available, false);
    assert.equal(fallback.steps[0].cgroup_limits.cpu_max, '400000 100000', 'declared envelope is still recorded');

    const files = bench.PLATFORMS.map((platform) => cgroupVerifyFile(platform));
    try {
      const verified = plan({ cgroupVerify: files, snapshotMetadata: metadata });
      assert.equal(verified.parity.verified.cgroup_limits, true);
      assert.equal(verified.parity.warnings.filter((warning) => /cgroup_limits/.test(warning)).length, 0);
      assert.equal(verified.steps[0].cgroup_actual.available, true);
      assert.equal(verified.steps[0].cgroup_actual.memory_max_bytes, 4294967296);
      assert.match(verified.steps[0].cgroup_actual.source, /cgroup-verify:/);

      const drifted = cgroupVerifyFile('cartwright', { sut: { memory_max: '2147483648' } });
      assert.throws(
        () => plan({
          cgroupVerify: [...files.filter((file) => !file.includes('cartwright')), drifted],
          snapshotMetadata: metadata,
        }),
        /plan parity preflight failed.*cgroup_actual\.memory_max_bytes/s,
      );
    } finally {
      for (const file of files) fs.rmSync(file, { force: true });
    }
  } finally {
    for (const entry of metadata) fs.rmSync(entry.split('=')[1], { force: true });
  }
});

test('parity uses seeded snapshot dataset metadata when available and falls back honestly', () => {
  const spec = 'a'.repeat(64);
  const metadata = bench.PLATFORMS.map((platform) => {
    const file = path.join(os.tmpdir(), `snapshot-meta-${platform}-${process.pid}.json`);
    fs.writeFileSync(file, JSON.stringify({ dataset_spec_hash: spec, profile: 'tuned', seed: 20261217 }));
    return `${platform}=${file}`;
  });
  try {
    const verified = plan({ snapshotMetadata: metadata });
    assert.equal(verified.parity.verified.dataset_sha256, true);
    for (const step of verified.steps) {
      assert.equal(step.dataset_seeded_sha256, spec);
      assert.match(step.dataset_seeded_source, /snapshot:.*dataset_spec_hash/);
      assert.equal(step.dataset_sha256, verified.inputs.dataset_sha256, 'spec hash stays the labelled fallback');
    }

    const tampered = path.join(os.tmpdir(), `snapshot-meta-tampered-${process.pid}.json`);
    fs.writeFileSync(tampered, JSON.stringify({ dataset_spec_hash: 'b'.repeat(64) }));
    const list = metadata.map((entry) => (entry.startsWith('saleor=') ? `saleor=${tampered}` : entry));
    assert.throws(() => plan({ snapshotMetadata: list }), /dataset_seeded_sha256/);
  } finally {
    for (const entry of metadata) fs.rmSync(entry.split('=')[1], { force: true });
    fs.rmSync(path.join(os.tmpdir(), `snapshot-meta-tampered-${process.pid}.json`), { force: true });
  }
});

test('dataset metadata extraction prefers a recorded spec hash and rejects non-hashes', () => {
  assert.deepEqual(
    datasetHashFromMetadata({ snapshot: { dataset_sha256: 'c'.repeat(64) }, dataset_hash: 'd'.repeat(64) }),
    { sha256: 'c'.repeat(64), key: 'dataset_sha256' },
  );
  assert.equal(datasetHashFromMetadata({ dataset_hash: 'short' }), null);
  const missing = seededDatasetIdentity('saleor', { metadataFile: path.join(os.tmpdir(), 'does-not-exist.json') });
  assert.equal(missing.available, false);
  assert.equal(missing.source, 'unavailable');
  assert.ok(missing.reasons.length);
});

test('results index is generated, records provenance/checksums and segregates non-evidence runs', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bench-index-'));
  const writeRun = (name, { verdict, status, manifest = {}, config = {}, files = {} }) => {
    const dir = path.join(root, name);
    fs.mkdirSync(dir, { recursive: true });
    if (verdict) fs.writeFileSync(path.join(dir, 'verdict.json'), JSON.stringify(verdict));
    if (status) fs.writeFileSync(path.join(dir, 'status.json'), JSON.stringify(status));
    if (manifest) fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest));
    if (config) fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(config));
    for (const [file, content] of Object.entries(files)) fs.writeFileSync(path.join(dir, file), content);
  };
  const baseVerdict = (id, platform = 'saleor') => ({
    run_id: id, platform, profile: 'tuned', family: 'combined_full', run_profile: 'tuned', seed: 123,
  });
  const completeStatus = (id) => ({ state: 'complete', run_id: id, checks: [{ name: 'workload', status: 'pass' }] });
  try {
    writeRun('a-complete', {
      verdict: baseVerdict('complete-run'),
      status: completeStatus('complete-run'),
      manifest: {
        git: { sha: 'f'.repeat(40), dirty: false },
        snapshot: { hash: 'e'.repeat(64) },
      },
      config: { schedule_hash: 'abc123' },
      files: { 'k6-summary.json': '{"ok":true}\n' },
    });
    writeRun('b-invalid', {
      verdict: baseVerdict('invalid-run', 'medusa'),
      status: { state: 'invalid', run_id: 'invalid-run', reason: 'zero workload' },
    });
    writeRun('c-smoke', {
      verdict: baseVerdict('smoke-run', 'vendure'),
      status: { state: 'smoke', run_id: 'smoke-run', reason: 'preflight only' },
    });
    writeRun('d-legacy', { verdict: baseVerdict('legacy-run', 'woocommerce') });
    writeRun('e-manifest-only', { verdict: null, status: null, manifest: { run_id: 'manifest-run' } });
    fs.mkdirSync(path.join(root, 'f-empty'), { recursive: true });

    const index = buildResultsIndex(root);
    assert.equal(index.schema, 'commerce-bench/results-index/1');
    assert.equal(index.counts.total, 5, 'empty dir is not a run');
    assert.equal(index.counts.evidence, 1);
    assert.equal(index.counts.excluded, 4);
    assert.deepEqual(index.evidence, ['complete-run']);
    assert.deepEqual(index.excluded.map((run) => run.run_id).sort(), ['invalid-run', 'legacy-run', 'manifest-run', 'smoke-run']);

    const complete = index.by_id['complete-run'];
    assert.equal(complete.evidence, true);
    assert.equal(complete.git_sha, 'f'.repeat(40));
    assert.equal(complete.dirty, false);
    assert.equal(complete.profile, 'tuned');
    assert.equal(complete.phase, 'combined_full');
    assert.equal(complete.run_profile, 'tuned');
    assert.equal(complete.seed, 123);
    assert.equal(complete.schedule_hash, 'abc123');
    assert.equal(complete.snapshot_hash, 'e'.repeat(64));
    assert.equal(complete.verdict_status, 'complete');
    assert.match(complete.artifacts['verdict.json'].sha256, /^[0-9a-f]{64}$/);
    assert.ok(complete.artifacts['k6-summary.json'].bytes > 0);

    assert.equal(index.by_id['invalid-run'].evidence, false);
    assert.equal(index.by_id['legacy-run'].reason.includes('legacy'), true);
    assert.equal(index.by_id['manifest-run'].state, 'invalid');

    const markdown = renderResultsIndexMarkdown(index);
    assert.match(markdown, /## Evidence/);
    assert.match(markdown, /complete-run/);
    assert.match(markdown, /## Excluded \(non-evidence\)/);
    assert.match(markdown, /zero workload/);
    assert.doesNotMatch(markdown.split('## Excluded')[0], /invalid-run/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('balanced repetition order contains each repetition once when shuffled', () => {
  const random = mulberry32(hashString('x'));
  const order = shuffle([1, 2, 3], random);
  assert.deepEqual([...order].sort(), [1, 2, 3]);
});

test('sweep default plan scope is Cartwright-only at the tuned profile', () => {
  const result = plan({ platforms: ['cartwright'], profiles: ['tuned'] });
  assert.ok(result.steps.length > 0);
  assert.ok(result.steps.every((step) => step.platform === 'cartwright' && step.profile === 'tuned'));
});

test('run profiles derive durations from ramp totals and include scaled', () => {
  const profiles = parseRunProfiles(matrixData());
  const expected = {
    oob: [840, 660], tuned: [840, 660], capacity: [840, 720], correctness: [960, 840],
    simulation: [960, 840], saturation: [1320, 1200], chaos: [1200, 1080],
    combined: [1260, 1140], scaled: [240, 180],
  };
  for (const [name, [total, measured]] of Object.entries(expected)) {
    const profile = profiles[name];
    assert.ok(profile, `missing run profile ${name}`);
    assert.equal(profile.duration_seconds, total, `${name} total schedule`);
    assert.equal(profile.duration, total, `${name} duration alias`);
    assert.equal(profile.measured_seconds, measured, `${name} measured window`);
    assert.ok(profile.ramp_profile, `${name} has a ramp profile`);
    assert.ok(profile.journey_profile, `${name} has a journey profile`);
    assert.ok(Number.isInteger(profile.repetitions) && profile.repetitions >= 1, name);
    assert.equal(typeof profile.abort_on_slo, 'boolean', name);
  }
  assert.equal(runProfileDuration(matrixData(), 'correctness'), 960);
  assert.equal(runProfileDuration(matrixData(), 'saturation'), 1320);
  assert.equal(runProfileDuration(matrixData(), 'scaled'), 240);
  assert.throws(() => runProfileDuration(matrixData(), 'nope'), /unknown run profile/);
});

test('run profiles describe the intended shapes without platform-specific behaviour', () => {
  const profiles = parseRunProfiles(matrixData());
  assert.equal(profiles.correctness.payment_fault_rate, 0.15);
  assert.equal(profiles.correctness.invariant_focus, true);
  assert.equal(profiles.correctness.journey_profile, 'checkout_focus');
  assert.equal(profiles.saturation.ramp_shape, 'step_to_knee');
  assert.equal(profiles.saturation.abort_on_slo, false);
  assert.equal(profiles.chaos.ramp_shape, 'steady');
  assert.equal(profiles.chaos.journey_profile, 'steady');
  assert.ok(profiles.chaos.fault_windows.length >= 5);
  assert.equal(profiles.combined.flash.probability, 0.20);
  assert.equal(profiles.simulation.journey_profile, 'realistic');
  assert.equal(profiles.tuned.journey_profile, 'mixed');
  assert.equal(profiles.scaled.journey_profile, 'realistic');
  assert.equal(profiles.scaled.abort_on_slo, false);
});

test('a stale explicit duration or unknown ramp/journey is rejected (derived single source)', () => {
  const profile = {
    warmup: { duration: '30s' },
    ramp: { duration: '2m' },
    soak: { duration: '1m' },
    cooldown: { duration: '30s' },
  };
  const base = { repetitions: 1, ramp_profile: 'ramp_a', families: 'all', journey_profile: 'mixed' };
  const derived = parseRunProfiles({
    profiles: { ramp_a: profile },
    run_profiles: { short: base },
  });
  assert.equal(derived.short.duration_seconds, 240);
  assert.equal(derived.short.measured_seconds, 180);

  assert.throws(
    () => parseRunProfiles({
      profiles: { ramp_a: profile },
      run_profiles: { bad: { ...base, duration: '14m' } },
    }),
    /disagrees with ramp_profile/,
  );
  assert.throws(
    () => parseRunProfiles({
      profiles: { ramp_a: profile },
      run_profiles: { bad: { ...base, ramp_profile: 'nope' } },
    }),
    /ramp_profile/,
  );
  assert.throws(
    () => parseRunProfiles({
      profiles: { ramp_a: profile },
      run_profiles: { bad: { ...base, journey_profile: '' } },
    }),
    /journey_profile is required/,
  );
  assert.throws(
    () => parseRunProfiles({
      profiles: { ramp_a: profile },
      run_profiles: { bad: { ...base, ramp_profile: 'ramp_a', families: 'nope' } },
    }),
    /families must be a list/,
  );
  assert.deepEqual(parseProfileDurations(profile, 'ramp_a'), {
    warmupSeconds: 30, rampSeconds: 120, soakSeconds: 60, cooldownSeconds: 30,
    measuredSeconds: 180, totalSeconds: 240,
  });
});

test('a selected run profile sets derived duration, families and ramp on each step', () => {
  const result = plan({
    platforms: ['cartwright'], profiles: ['tuned'], runProfiles: ['correctness'], repeats: 1,
  });
  assert.ok(result.steps.length > 0);
  for (const step of result.steps) {
    assert.equal(step.run_profile, 'correctness');
    assert.equal(step.duration_seconds, 960);
    assert.equal(step.measured_duration_seconds, 840);
    assert.equal(step.ramp_seconds, 360);
    assert.equal(step.soak_seconds, 480);
    assert.equal(step.ramp_profile, 'correctness_ramp');
    assert.deepEqual(step.families, ['auth', 'cart', 'checkout', 'checkout_hot']);
    assert.equal(step.payment_fault_rate, 0.15);
    assert.equal(step.abort_on_slo, true);
    assert.equal(step.journey_profile, 'checkout_focus');
  }
  // Per-run-profile repetitions, not the global default.
  assert.equal(result.steps.length, 3 * 2 * 2 * result.phases.filter((p) => p.runnable).length);
});

test('without --run-profile the historical plan shape and fields are kept', () => {
  const result = plan({ platforms: ['cartwright'], profiles: ['tuned'], repeats: 1 });
  assert.ok(result.steps.every((step) => step.run_profile === null));
  assert.ok(result.steps.every((step) => step.journey_profile === null));
  assert.deepEqual(result.selected_run_profiles, []);
  assert.equal(result.steps[0].duration_seconds, 840);
});

test('an unknown run profile or journey profile is a configuration error', () => {
  assert.throws(() => plan({ runProfiles: ['does-not-exist'] }), /unknown run profile/);
  const file = path.join(os.tmpdir(), `matrix-badjourney-${process.pid}.yaml`);
  const text = fs.readFileSync(path.join(bench.REPO_ROOT, 'matrix.yaml'), 'utf8')
    .replace('journey_profile: realistic\n    payment_fault_rate: 0.05', 'journey_profile: not_real\n    payment_fault_rate: 0.05');
  fs.writeFileSync(file, text);
  try {
    assert.throws(() => plan({ matrix: file }), /journey_profile "not_real" is not defined in journeys.yaml/);
  } finally {
    fs.rmSync(file, { force: true });
  }
});

function benchChaosDryRun({ runProfile = 'chaos', env = {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bench-plan-'));
  try {
    const planFile = path.join(dir, 'plan.json');
    const generated = spawnSync('node', [
      path.join(bench.REPO_ROOT, 'runner', 'plan.js'), '--json',
      // A small handles fixture: the Cartwright handles.json is large enough
      // to hit the kernel's single-string env limit in unrelated processes.
      '--platform', 'saleor', '--profile', 'tuned',
      '--run-profile', runProfile, '--phase', 'combined_full',
      '--no-randomize', '--out', planFile,
    ], { encoding: 'utf8' });
    assert.equal(generated.status, 0, generated.stderr);
    return spawnSync('bash', [
      path.join(bench.REPO_ROOT, 'runner', 'bench.sh'), 'run',
      '--plan', planFile, '--dry-run', '--k6-script', 'harness/k6/combined-full.js',
    ], { encoding: 'utf8', env: {
      ...process.env,
      // bench.sh's schedule-override guard currently exits under `set -e`
      // when no BENCH_* override is present (schedule_override_list returns 1).
      // That is unrelated to chaos; use the guard's explicit allow path so the
      // chaos dry-run itself is exercised. bench.sh is owned elsewhere.
      BENCH_ALLOW_SCHEDULE_OVERRIDE: '1',
      BENCH_FUZZ_SEED: '1',
      ...env,
    } });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('bench run starts and waits for chaos when a step carries fault_windows', () => {
  const res = benchChaosDryRun();
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /jq -n --argjson events/);
  assert.match(res.stdout, /db_latency/, 'the run-profile fault windows are the timeline payload');
  assert.match(res.stdout, /chaos-timeline\.json/);
  assert.match(res.stdout, /runner\/chaos\.sh.*--run-dir.*--timeline.*chaos-timeline\.json.*&/);
  assert.match(res.stdout, /wait for chaos/);
});

test('BENCH_CHAOS=0 disables the timeline and no chaos process is started', () => {
  const res = benchChaosDryRun({ env: { BENCH_CHAOS: '0' } });
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stderr, /chaos disabled by BENCH_CHAOS=0/);
  assert.doesNotMatch(res.stdout, /runner\/chaos\.sh.*&/);
  assert.doesNotMatch(res.stdout, /wait for chaos/);
});

test('a run profile without fault_windows never starts chaos', () => {
  const res = benchChaosDryRun({ runProfile: 'simulation' });
  assert.equal(res.status, 0, res.stderr);
  assert.doesNotMatch(res.stdout, /runner\/chaos\.sh/);
  assert.doesNotMatch(res.stdout, /wait for chaos/);
});

function runChaos(timelineText, { withRunDir = true, ext = 'json' } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bench-chaos-'));
  try {
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ platform: 'cartwright' }));
    const timeline = path.join(dir, `timeline.${ext}`);
    fs.writeFileSync(timeline, timelineText);
    const args = [path.join(bench.REPO_ROOT, 'runner', 'chaos.sh'), '--validate-only'];
    if (withRunDir) args.push('--run-dir', dir);
    args.push('--timeline', timeline);
    return spawnSync('bash', args, { encoding: 'utf8' });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('chaos timeline parses JSON and YAML into a start/restore schedule', () => {
  const json = runChaos(JSON.stringify({
    events: [{ fault: 'db_latency', at: '3m', duration: '2m', target: 'db', latency_ms: 100 }],
  }));
  assert.equal(json.status, 0, json.stderr);
  const parsed = JSON.parse(json.stdout);
  assert.equal(parsed.valid, true);
  assert.deepEqual(parsed.schedule.map((row) => [row.action, row.at]), [['START', 180], ['RESTORE', 300]]);

  const yaml = runChaos('events:\n  - fault: kill_redis\n    at: 9m\n    duration: 1m\n    target: redis\n', { ext: 'yaml' });
  assert.equal(yaml.status, 0, yaml.stderr);
  assert.equal(JSON.parse(yaml.stdout).schedule[0].at, 540);
});

test('chaos timeline safety rules are enforced before any action', () => {
  const noRunDir = runChaos(JSON.stringify({ events: [{ fault: 'kill_worker', at: 0, duration: '1m' }] }), { withRunDir: false });
  assert.notEqual(noRunDir.status, 0);
  assert.match(noRunDir.stderr, /--run-dir/);

  const unknown = runChaos(JSON.stringify({ events: [{ fault: 'delete_volume', at: 0 }] }));
  assert.notEqual(unknown.status, 0);
  assert.match(unknown.stderr, /unknown fault/);

  const tooMuchLatency = runChaos(JSON.stringify({
    events: [{ fault: 'db_latency', at: 0, duration: '1m', latency_ms: 99999 }],
  }));
  assert.notEqual(tooMuchLatency.status, 0);
  assert.match(tooMuchLatency.stderr, /latency_ms/);

  const overlap = runChaos(JSON.stringify({
    events: [
      { fault: 'kill_worker', at: 0, duration: '2m' },
      { fault: 'kill_worker', at: '1m', duration: '2m' },
    ],
  }));
  assert.notEqual(overlap.status, 0);
  assert.match(overlap.stderr, /overlapping windows/);

  const badTarget = runChaos(JSON.stringify({
    events: [{ fault: 'kill_worker', at: 0, duration: '1m', target: 'backend' }],
  }));
  assert.notEqual(badTarget.status, 0);
  assert.match(badTarget.stderr, /targets 'worker'/);
});
