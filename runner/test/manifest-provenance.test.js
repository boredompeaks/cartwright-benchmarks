'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const manifest = require('../manifest');
const bench = require('../lib/bench');

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bench-manifest-'));
  if (t && typeof t.after === 'function') {
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  }
  return dir;
}

function fakeSnapshot(overrides = {}) {
  return {
    platform: 'cartwright',
    selected: '/tmp/fake-snapshot',
    exists: true,
    hash: 'a'.repeat(64),
    files: [],
    bytes: 1,
    checksums: { file: 'SHA256SUMS', ok: true, checked: 1, mismatches: [] },
    metadata: { profile: 'tuned', seed: 'bench-v1', profile_source: 'bench_profile', seed_source: 'seed_id' },
    profile: 'tuned',
    profile_source: 'bench_profile',
    seed: 'bench-v1',
    seed_source: 'seed_id',
    dataset_hash: 'a'.repeat(64),
    dataset_hash_source: 'dataset_hash',
    run_seed: 20261219,
    row_counts: { source: 'db-before.json', status: 'ok', order_count: 5000, tables: [] },
    candidates: [],
    ...overrides,
  };
}

function fakeCgroup(overrides = {}) {
  return {
    verified: true,
    source: 'manifest --cgroup-verify',
    artifact: '/tmp/cgroup-verify.json',
    schema: 'commerce-bench/cgroup-verify/1',
    layout: 'slice',
    root: '/sys/fs/cgroup',
    slices: [
      { name: 'sut', label: 'sut:cartwright', path: '/sys/fs/cgroup/bench.slice', ok: true, actual: { cpu_max: '400000 100000', memory_max: '4294967296', memory_swap_max: '0', subtree_control: 'cpu memory pids' }, expected: {}, live_matches_verify: true },
      { name: 'generator', label: 'generator', path: '/sys/fs/cgroup/benchgen.slice', ok: true, actual: { cpu_max: '200000 100000', memory_max: '2147483648', memory_swap_max: 'max', subtree_control: 'cpu memory pids' }, expected: {}, live_matches_verify: true },
    ],
    warnings: [],
    mismatch: [],
    reasons: [],
    ...overrides,
  };
}

function fakeInputs(overrides = {}) {
  return {
    inputs: {
      'harness/k6/lib/harness.js': 'b'.repeat(64),
      'runner/bench.sh': 'c'.repeat(64),
    },
    required: ['harness/k6/lib/harness.js', 'runner/bench.sh'],
    missingRequired: [],
    ...overrides,
  };
}

function fakeBuildContexts() {
  return [{
    service: 'backend',
    context: '/tmp/cartwright/backend',
    context_relative: '/tmp/cartwright/backend',
    exists: true,
    dockerfile: '/tmp/cartwright/backend/Dockerfile',
    dockerfile_sha256: 'd'.repeat(64),
    metadata_sha256: {},
    git: { available: true, sha: 'e'.repeat(40), dirty: false, status_sha256: 'f'.repeat(64) },
    derived_image: 'cartwright-backend:bench',
  }];
}

function baseManifestOpts(runDir, overrides = {}) {
  return {
    runDir,
    platform: 'cartwright',
    profile: 'tuned',
    phase: 'combined_full',
    families: ['catalog_reads'],
    seed: '20261219',
    dryRun: true,
    env: {},
    git: {
      available: true, sha: '0'.repeat(40), short_sha: '0000000', branch: 'bench/test',
      dirty: false, status_sha256: '1'.repeat(64), status_entries: 0,
    },
    snapshot: fakeSnapshot(),
    cgroup: fakeCgroup(),
    inputFiles: fakeInputs(),
    buildContexts: fakeBuildContexts(),
    ...overrides,
  };
}

test('compose image parsing ignores YAML anchors, bind mounts and URLs; build contexts stay separate', () => {
  const cw = manifest.composeImageInfo('cartwright');
  const refs = manifest.imageReferences('cartwright');
  assert.ok(refs.includes('cartwright-backend:bench'));
  assert.ok(refs.some((ref) => ref.startsWith('nginx:1.27.4-alpine@sha256:')));
  assert.ok(refs.some((ref) => ref.startsWith('postgres:17-alpine@sha256:')));
  for (const ref of refs) {
    assert.ok(!ref.startsWith('postgres://'), `bogus URL image: ${ref}`);
    assert.ok(!ref.includes('bench_fake_payment.py'), `bind mount emitted as image: ${ref}`);
    assert.ok(!ref.includes('/opt/bench'), `bind mount emitted as image: ${ref}`);
    assert.ok(!ref.startsWith('./'), `relative path emitted as image: ${ref}`);
  }
  assert.equal(cw.unresolved.length, 0);
  assert.ok(cw.build_contexts.some((ctx) => ctx.service === 'backend' && ctx.context.endsWith('/cartwright/backend')));
  assert.ok(!cw.images.some((img) => img.reference.includes('fixtures/')));
  const medusa = manifest.composeImageInfo('medusa');
  assert.ok(medusa.images.some((img) => img.reference === 'bench-medusa-medusa-api:latest' && img.kind === 'built'));
  assert.ok(medusa.build_contexts.some((ctx) => ctx.service === 'medusa-api' && ctx.context.endsWith('fixtures/medusa-app')));
  const woo = manifest.composeImageInfo('woocommerce');
  assert.ok(woo.build_contexts.some((ctx) => ctx.service === 'web' && ctx.derived_image === 'bench-woocommerce-web:latest'));
});

test('compose interpolation resolves defaults and records env overrides', () => {
  assert.equal(manifest.interpolateCompose('${FOO:-bar}', {}), 'bar');
  assert.equal(manifest.interpolateCompose('${FOO:-bar}', { FOO: 'baz' }), 'baz');
  assert.equal(manifest.interpolateCompose('${FOO:-bar}', { FOO: '' }), 'bar');
  assert.equal(manifest.interpolateCompose('$FOO/x', { FOO: 'abc' }), 'abc/x');
  const pinned = 'example/image@sha256:' + 'a'.repeat(64);
  const info = manifest.composeImageInfo('cartwright', { env: { BENCH_NGINX_IMAGE: pinned } });
  const nginx = info.images.find((image) => image.services.includes('nginx'));
  assert.equal(nginx.reference, pinned);
  assert.equal(nginx.digest_pinned, true);
});

test('input hashes cover harness, runner, matrix/journeys/dataset, nginx and compose overlays', () => {
  const result = manifest.inputFilesFor('cartwright', path.join(bench.REPO_ROOT, 'harness', 'k6', 'combined-full.js'));
  const keys = Object.keys(result.inputs);
  for (const required of [
    'harness/k6/lib/harness.js',
    'matrix.yaml',
    'journeys.yaml',
    'dataset.yaml',
    'nginx/nginx.conf',
    'runner/bench.sh',
    'runner/manifest.js',
    'runner/compose/nginx.compose.yml',
    'adapters/cartwright/compose.yml',
  ]) {
    assert.ok(required in result.inputs, `missing hash for ${required}`);
    assert.match(result.inputs[required], /^[0-9a-f]{64}$/);
  }
  assert.ok(keys.some((key) => key.startsWith('harness/src/')), 'harness/src files hashed');
  assert.ok(keys.some((key) => key.startsWith('runner/lib/')), 'runner lib files hashed');
  assert.ok(keys.some((key) => key.startsWith('adapters/cartwright/compose.')), 'compose overlays hashed');
  assert.deepEqual(result.missingRequired, []);
});

test('buildManifest records git provenance, effective env, images and snapshot without tokens', () => {
  const dir = tmpDir();
  const manifestDoc = manifest.buildManifest(baseManifestOpts(dir, {
    env: {
      BENCH_RUN_PROFILE: 'combined',
      BENCH_SEED: '20261219',
      BENCH_CUSTOMER_PASSWORD: 'do-not-print',
      BENCH_STAFF_TOTP_SECRET: 'also-secret',
      BENCH_HANDLES_JSON: '{"huge":"' + 'x'.repeat(600) + '"}',
    },
  }));
  assert.equal(manifestDoc.schema, 'commerce-bench/manifest/1');
  assert.equal(manifestDoc.git.sha, '0'.repeat(40));
  assert.equal(manifestDoc.git.dirty, false);
  assert.equal(manifestDoc.environment.bench_env.BENCH_RUN_PROFILE, 'combined');
  assert.equal(manifestDoc.environment.bench_env.BENCH_SEED, '20261219');
  assert.ok(!JSON.stringify(manifestDoc.environment.bench_env).includes('do-not-print'));
  const redactedNames = manifestDoc.environment.redacted_env.map((entry) => entry.name);
  assert.ok(redactedNames.includes('BENCH_CUSTOMER_PASSWORD'));
  assert.ok(redactedNames.includes('BENCH_STAFF_TOTP_SECRET'));
  assert.ok(redactedNames.includes('BENCH_HANDLES_JSON'));
  assert.equal(manifestDoc.environment.secret_values_recorded, false);
  assert.ok(!JSON.stringify(manifestDoc).includes('do-not-print'));
  assert.ok(!JSON.stringify(manifestDoc).includes('also-secret'));
  assert.ok(manifestDoc.images.some((image) => image.kind === 'generator' && image.reference.includes('grafana/k6@sha256:')));
  assert.ok(manifestDoc.images.some((image) => image.kind === 'driver' && image.reference.includes('node:22-alpine@sha256:')));
  assert.ok(manifestDoc.build_contexts[0].git.sha);
  assert.equal(manifestDoc.snapshot.profile, 'tuned');
  assert.equal(manifestDoc.snapshot.row_counts.order_count, 5000);
  assert.equal(manifestDoc.config.cgroup.verified, true);
  assert.ok(!('cpu_max' in manifestDoc.config.cgroup), 'cgroup numbers are read from verification, not hardcoded');
  assert.equal(manifestDoc.config.cgroup.slices[0].actual.cpu_max, '400000 100000');
});

test('buildManifest marks provenance incomplete when snapshot/dirty/cgroup provenance is missing', () => {
  const dir = tmpDir();
  const missingSnapshot = manifest.buildManifest(baseManifestOpts(dir, {
    snapshot: fakeSnapshot({ exists: false, hash: null, profile: null, seed: null, row_counts: { status: 'missing' } }),
  }));
  assert.equal(missingSnapshot.provenance.complete, false);
  for (const expected of ['snapshot:path', 'snapshot:profile', 'snapshot:seed', 'snapshot:row_counts']) {
    assert.ok(missingSnapshot.provenance.missing.some((item) => item.startsWith(expected)), `expected ${expected}`);
  }
  const dirty = manifest.buildManifest(baseManifestOpts(dir, {
    git: { available: true, sha: '0'.repeat(40), dirty: true, status_sha256: '2'.repeat(64), status_entries: 4 },
  }));
  assert.equal(dirty.git.dirty, true);
  const badCgroup = manifest.buildManifest(baseManifestOpts(dir, {
    cgroup: fakeCgroup({ verified: false, reasons: ['stack_cgroup.sh verify reported ok=false'] }),
  }));
  assert.equal(badCgroup.provenance.complete, false);
  assert.ok(badCgroup.provenance.missing.some((item) => item.startsWith('cgroup:verify')));
  const profileMismatch = manifest.buildManifest(baseManifestOpts(dir, {
    profile: 'tuned',
    snapshot: fakeSnapshot({ profile: 'oob' }),
  }));
  assert.ok(profileMismatch.provenance.missing.includes('snapshot:profile_mismatch'));
});

test('snapshotInfo hashes files, verifies SHA256SUMS and records metadata + db row counts', () => {
  const adapterDir = tmpDir();
  const snapshotDir = path.join(adapterDir, 'fixtures', '.snapshot');
  fs.mkdirSync(snapshotDir, { recursive: true });
  const dump = path.join(snapshotDir, 'cartwright.dump');
  fs.writeFileSync(dump, 'dump-bytes');
  const digest = bench.sha256File(dump);
  fs.writeFileSync(path.join(snapshotDir, 'SHA256SUMS'), `${digest}  cartwright.dump\n`);
  fs.writeFileSync(path.join(snapshotDir, 'MANIFEST'), 'bench_profile=tuned\nseed=20261217\ncreated_at=2026-12-20T00:00:00Z\n');
  const dbBefore = path.join(tmpDir(), 'db-before.json');
  fs.writeFileSync(dbBefore, JSON.stringify({
    status: 'ok', engine: 'postgres', captured_at: '2026-12-20T00:00:01Z',
    data: { order_count: 5000, tables: [{ relname: 'orders_order', n_live_tup: 5000 }] },
  }));
  const info = manifest.snapshotInfo('cartwright', {
    adapterDir, env: {}, seed: '20261219', dbBefore,
  });
  assert.equal(info.exists, true);
  assert.match(info.hash, /^[0-9a-f]{64}$/);
  assert.equal(info.checksums.ok, true);
  assert.equal(info.profile, 'tuned');
  assert.equal(info.seed, 20261217);
  assert.equal(info.run_seed, 20261219);
  assert.equal(info.row_counts.order_count, 5000);
  assert.equal(info.row_counts.tables[0].table, 'orders_order');
  // Corrupt the dump: checksum mismatch must be reported, never silently ok.
  fs.writeFileSync(dump, 'tampered');
  const bad = manifest.snapshotInfo('cartwright', { adapterDir, env: {}, seed: '20261219', dbBefore });
  assert.equal(bad.checksums.ok, false);
  assert.equal(bad.checksums.mismatches[0].reason, 'sha256 mismatch');
});

test('cgroupInfo validates the verify artifact against live cgroup files and fails on mismatch', () => {
  const root = tmpDir();
  const sut = path.join(root, 'bench.slice');
  const gen = path.join(root, 'benchgen.slice');
  fs.mkdirSync(sut, { recursive: true });
  fs.mkdirSync(gen, { recursive: true });
  fs.writeFileSync(path.join(sut, 'cpu.max'), '400000 100000\n');
  fs.writeFileSync(path.join(sut, 'memory.max'), '4294967296\n');
  fs.writeFileSync(path.join(sut, 'memory.swap.max'), '0\n');
  fs.writeFileSync(path.join(sut, 'cgroup.subtree_control'), 'cpu memory pids\n');
  fs.writeFileSync(path.join(gen, 'cpu.max'), '200000 100000\n');
  fs.writeFileSync(path.join(gen, 'memory.max'), '2147483648\n');
  fs.writeFileSync(path.join(gen, 'memory.swap.max'), 'max\n');
  fs.writeFileSync(path.join(gen, 'cgroup.subtree_control'), 'cpu memory pids\n');
  const verify = {
    schema: 'commerce-bench/cgroup-verify/1',
    command: 'verify',
    layout: 'slice',
    root,
    platform: 'cartwright',
    ok: true,
    warnings: [],
    containers: { checked: true, ok: true, expected_slice: '/bench.slice', items: [], failures: [] },
    slices: [
      { name: 'sut', label: 'sut:cartwright', path: sut, ok: true, expected: {}, actual: { cpu_max: '400000 100000', memory_max: '4294967296', memory_swap_max: '0', subtree_control: 'cpu memory pids' }, checks: [] },
      { name: 'generator', label: 'generator', path: gen, ok: true, expected: {}, actual: { cpu_max: '200000 100000', memory_max: '2147483648', memory_swap_max: 'max', subtree_control: 'cpu memory pids' }, checks: [] },
    ],
  };
  const verifyFile = path.join(root, 'cgroup-verify.json');
  fs.writeFileSync(verifyFile, JSON.stringify(verify));
  const ok = manifest.cgroupInfo('cartwright', { cgroupVerify: verifyFile });
  assert.equal(ok.verified, true);
  assert.equal(ok.slices.length, 2);
  assert.equal(ok.slices[0].live_matches_verify, true);
  // Container placement must actually be checked; ok:true alone is not enough.
  fs.writeFileSync(verifyFile, JSON.stringify({ ...verify, containers: { checked: false, ok: true, items: [], failures: [] } }));
  const unchecked = manifest.cgroupInfo('cartwright', { cgroupVerify: verifyFile });
  assert.equal(unchecked.verified, false);
  assert.ok(unchecked.reasons.some((reason) => reason.includes('containers.checked')));
  fs.writeFileSync(verifyFile, JSON.stringify(verify));
  // ok:true with no slices proves nothing.
  fs.writeFileSync(verifyFile, JSON.stringify({ ...verify, slices: [] }));
  const noSlices = manifest.cgroupInfo('cartwright', { cgroupVerify: verifyFile });
  assert.equal(noSlices.verified, false);
  assert.ok(noSlices.reasons.some((reason) => reason.includes('contains no slices')));
  // A missing root record means live cgroup values were never compared.
  const { root: _root, ...noRootVerify } = verify;
  fs.writeFileSync(verifyFile, JSON.stringify(noRootVerify));
  const noRoot = manifest.cgroupInfo('cartwright', { cgroupVerify: verifyFile });
  assert.equal(noRoot.verified, false);
  assert.ok(noRoot.reasons.some((reason) => reason.includes('root record')));
  fs.writeFileSync(verifyFile, JSON.stringify(verify));
  // Live value drifted from the verified artifact: must not report verified.
  fs.writeFileSync(path.join(sut, 'memory.swap.max'), '1024\n');
  const drifted = manifest.cgroupInfo('cartwright', { cgroupVerify: verifyFile });
  assert.equal(drifted.verified, false);
  assert.ok(drifted.mismatch.some((entry) => entry.field === 'memory.swap.max'));
  assert.ok(drifted.reasons.some((reason) => reason.includes('differs from verified value')));
  // ok=false artifact is never accepted even if live files match.
  fs.writeFileSync(path.join(sut, 'memory.swap.max'), '0\n');
  fs.writeFileSync(verifyFile, JSON.stringify({ ...verify, ok: false, slices: [{ ...verify.slices[0], ok: false, checks: [{ field: 'memory.swap.max', ok: false, actual: '0', expected: '0' }] }, verify.slices[1]] }));
  const failed = manifest.cgroupInfo('cartwright', { cgroupVerify: verifyFile });
  assert.equal(failed.verified, false);
  assert.ok(failed.reasons.some((reason) => reason.includes('ok=false')));
});

test('run status lifecycle writes schema-shaped status with pass/fail checks and no_workload', () => {
  const dir = tmpDir();
  const run = {
    platform: 'cartwright', deployment_profile: 'tuned', phase: 'combined_full',
    run_profile: 'combined', run_kind: 'complete', seed: 20261219, seed_source: 'plan',
  };
  const placeholder = manifest.writeRunStatus(dir, {
    state: 'invalid',
    reasons: ['run initialized: bench.sh has not completed yet'],
    checks: {},
    run,
  }, { reset: true });
  assert.equal(placeholder.schema, 'commerce-bench/status/1');
  assert.equal(placeholder.state, 'invalid');
  assert.ok(Array.isArray(placeholder.checks));
  assert.equal(placeholder.platform, 'cartwright');
  assert.equal(placeholder.profile, 'tuned');
  assert.equal(placeholder.phase, 'combined_full');
  assert.equal(placeholder.run_profile, 'combined');
  assert.ok(placeholder.generated_at);

  const complete = manifest.writeRunStatus(dir, {
    state: 'complete',
    reasons: [],
    checks: { provenance: { ok: true, detail: 'ok' }, workload: { ok: true, detail: 'iterations=120' } },
    errors: [],
  }, { reset: true });
  assert.equal(complete.state, 'complete');
  assert.deepEqual(complete.checks.map((check) => [check.name, check.status]), [['provenance', 'pass'], ['workload', 'pass']]);
  assert.equal(complete.no_workload, false);

  const invalid = manifest.writeRunStatus(dir, {
    state: 'invalid',
    reasons: ['load delivery failure: dropped arrivals'],
    checks: { provenance: { ok: true, detail: 'ok' }, workload: { ok: false, detail: 'no workload executed' }, load_delivery: { ok: false, detail: 'dropped=5' } },
    errors: [{ code: 'load_delivery', message: 'dropped', stack: 'at x' }],
  }, { reset: true });
  assert.equal(invalid.state, 'invalid');
  assert.equal(invalid.reason, 'load delivery failure: dropped arrivals');
  assert.equal(invalid.no_workload, true);
  const failedCheck = invalid.checks.find((check) => check.name === 'load_delivery');
  assert.equal(failedCheck.status, 'fail');
  assert.equal(failedCheck.reason, 'dropped=5');
  assert.equal(invalid.errors[0].stack, 'at x');

  // Merging without reset preserves checks and appends reasons.
  const aborted = manifest.writeRunStatus(dir, {
    state: 'aborted', reasons: ['run aborted by signal 130'], checks: { abort: { ok: false, detail: 'signal' } },
  });
  assert.equal(aborted.state, 'aborted');
  assert.ok(aborted.reasons.includes('run aborted by signal 130'));
  assert.ok(aborted.checks.some((check) => check.name === 'provenance'));

  assert.throws(() => manifest.writeRunStatus(dir, { state: 'bogus' }, { reset: true }), /invalid run status state/);
  const statusFile = path.join(dir, 'status.json');
  assert.equal(fs.existsSync(statusFile), true);

  const schema = JSON.parse(fs.readFileSync(path.join(bench.REPO_ROOT, 'schemas', 'status.schema.json'), 'utf8'));
  assert.equal(complete.schema, schema.properties.schema.enum[0]);
  for (const check of complete.checks) {
    assert.ok(schema.properties.checks.items.properties.status.enum.includes(check.status));
  }
});

test('bench.sh run --dry-run prints commands and creates no run directory or status', (t) => {
  const dir = tmpDir(t);
  const results = path.join(dir, 'results');
  const planPath = path.join(dir, 'plan.json');
  fs.writeFileSync(planPath, JSON.stringify({
    cooldown_seconds: 0,
    warmup_seconds: 0,
    seed: 20261219,
    steps: [{
      index: 1, phase: 'combined_full', platform: 'cartwright', profile: 'tuned',
      repetition: 1, status: 'ready', duration_seconds: 840,
      families: ['catalog_reads'], run_profile: 'combined',
      ramp_profile: 'full_ramp', abort_on_slo: false,
      journey_profile: 'realistic', journey_abandon_scale: 1,
      payment_fault_rate: 0.05, payment_fault_seed: 20261219,
      flash: { probability: 0, multiplier: [], duration: [] }, fault_windows: [],
    }],
  }));
  const res = spawnSync('bash', [path.join(bench.RUNNER_DIR, 'bench.sh'), 'run', '--plan', planPath, '--dry-run'], {
    encoding: 'utf8', timeout: 20000,
    env: { ...process.env, BENCH_RESULTS_DIR: results },
  });
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /\[dry-run\] .*manifest\.js/);
  assert.match(res.stdout, /\[dry-run\] .*collect\.js init/);
  assert.match(res.stdout, /k6-anchor\.epoch/);
  assert.match(res.stdout, /adapter-driver/);
  assert.equal(fs.existsSync(results) && fs.readdirSync(results).length > 0, false);
});

function writeSnapshotFiles(adapterDir, files) {
  const snapshotDir = path.join(adapterDir, 'fixtures', '.snapshot');
  fs.mkdirSync(snapshotDir, { recursive: true });
  for (const [name, content] of Object.entries(files)) {
    fs.writeFileSync(
      path.join(snapshotDir, name),
      typeof content === 'string' ? content : `${JSON.stringify(content, null, 2)}\n`,
    );
  }
  return snapshotDir;
}

test('snapshotInfo reads the real snapshot.json format (Saleor/Medusa) and counts only row-count keys', () => {
  const adapterDir = tmpDir();
  writeSnapshotFiles(adapterDir, {
    'snapshot.json': {
      schema: 'commerce-bench/snapshot/1',
      platform: 'saleor',
      profile: 'shared',
      seed: 20261217,
      dataset_hash: '9e1b4d3e5eaf2f09d37b9315032abd81600433a5ac7f6fdfc8be6c901fb5f536',
      dataset_spec_hash: '4498d659bbde67f60f802aea0254dd0bf599873d786df8ac16acf5bd91ea8247',
      dataset: { products: 10000, customers: 5000, historicalOrders: 5000, hotProducts: 100, seed: 20261217 },
      files: { 'saleor.dump': 'a'.repeat(64) },
      created_at: '2026-12-20T08:36:42.254Z',
    },
  });
  const info = manifest.snapshotInfo('saleor', { adapterDir, env: {} });
  assert.equal(info.profile, 'shared');
  assert.equal(info.profile_source, 'profile');
  assert.equal(info.seed, 20261217);
  assert.equal(info.seed_source, 'seed');
  assert.equal(info.dataset_hash, '9e1b4d3e5eaf2f09d37b9315032abd81600433a5ac7f6fdfc8be6c901fb5f536');
  assert.equal(info.dataset_spec_hash, '4498d659bbde67f60f802aea0254dd0bf599873d786df8ac16acf5bd91ea8247');
  assert.equal(info.created_at, '2026-12-20T08:36:42.254Z');
  assert.equal(info.metadata_row_counts.products, 10000);
  assert.equal(info.metadata_row_counts.historical_orders, 5000);
  assert.equal(info.metadata_row_counts.seed, undefined, 'dataset seed is not a row count');
});

test('snapshotInfo reads the real Cartwright metadata.json format', () => {
  const adapterDir = tmpDir();
  const datasetSha = 'c'.repeat(64);
  writeSnapshotFiles(adapterDir, {
    'metadata.json': {
      schema: 'commerce-bench/dataset-snapshot/1',
      platform: 'cartwright',
      dataset: {
        platform: 'cartwright', seed: 20261217, profile: 'tuned', dataset_sha256: datasetSha,
        counts: { products: 10000, customers: 5000, historical_orders: 5000, staff_pool_size: 128 },
      },
      snapshot: {
        profile: 'tuned', seed: 20261217, dataset_sha256: datasetSha,
        counts: { products: 10000, customers: 5000, historical_orders: 5000, staff_pool_size: 128 },
        snapshot_hash: 'd'.repeat(64), checksums_file: 'SHA256SUMS',
      },
    },
  });
  const info = manifest.snapshotInfo('cartwright', { adapterDir, env: {} });
  assert.equal(info.profile, 'tuned');
  assert.equal(info.seed, 20261217);
  assert.equal(info.dataset_hash, datasetSha);
  assert.equal(info.dataset_hash_source, 'dataset_sha256');
  assert.equal(info.metadata_row_counts.products, 10000);
  assert.equal(info.metadata_row_counts.staff_pool_size, 128);
});

test('snapshotInfo reads profile-neutral key=value manifests and never counts versions, bytes or the seed', () => {
  const adapterDir = tmpDir();
  writeSnapshotFiles(adapterDir, {
    'manifest.txt': [
      'snapshot_at=2026-12-18T15:16:24Z',
      'woocommerce_version=11.4.1',
      'bench_profile=profile-neutral',
      'bench_seed=20261217',
      `dataset_hash=${'e'.repeat(64)}`,
      'db_archive_bytes=10718068',
      'products=10000',
      'customers=5000',
      'orders_hpos=5000',
      '',
    ].join('\n'),
  });
  const info = manifest.snapshotInfo('cartwright', { adapterDir, env: {} });
  assert.equal(info.profile, 'shared', 'profile-neutral is compatible with every deployment profile');
  assert.equal(info.seed, 20261217);
  assert.equal(info.dataset_hash, 'e'.repeat(64));
  assert.deepEqual(info.metadata_row_counts, { products: 10000, customers: 5000, orders_hpos: 5000 });
  assert.equal(info.metadata_row_counts.seed, undefined);
  assert.equal(info.metadata_row_counts.woocommerce_version, undefined);
  assert.equal(info.metadata_row_counts.db_archive_bytes, undefined);
});

test('buildManifest accepts shared/profile-neutral snapshots for any profile but rejects contradictory ones', () => {
  const dir = tmpDir();
  for (const runProfile of ['oob', 'tuned', 'capacity']) {
    const doc = manifest.buildManifest(baseManifestOpts(dir, {
      profile: runProfile,
      snapshot: fakeSnapshot({ profile: 'shared' }),
    }));
    assert.ok(!doc.provenance.missing.includes('snapshot:profile_mismatch'), `${runProfile} accepts shared`);
  }
  const tunedSnapshotForOob = manifest.buildManifest(baseManifestOpts(dir, {
    profile: 'oob', snapshot: fakeSnapshot({ profile: 'tuned' }),
  }));
  assert.ok(tunedSnapshotForOob.provenance.missing.includes('snapshot:profile_mismatch'));
  const oobSnapshotForTuned = manifest.buildManifest(baseManifestOpts(dir, {
    profile: 'tuned', snapshot: fakeSnapshot({ profile: 'oob' }),
  }));
  assert.ok(oobSnapshotForTuned.provenance.missing.includes('snapshot:profile_mismatch'));
  const exact = manifest.buildManifest(baseManifestOpts(dir, {
    profile: 'tuned', snapshot: fakeSnapshot({ profile: 'tuned' }),
  }));
  assert.ok(!exact.provenance.missing.includes('snapshot:profile_mismatch'));
});

test('buildManifest requires snapshot seed and dataset hash with an actionable regenerate message', () => {
  const dir = tmpDir();
  const doc = manifest.buildManifest(baseManifestOpts(dir, {
    snapshot: fakeSnapshot({ seed: null, dataset_hash: null }),
  }));
  const seed = doc.provenance.missing.find((item) => item.startsWith('snapshot:seed'));
  const datasetHash = doc.provenance.missing.find((item) => item.startsWith('snapshot:dataset_hash'));
  assert.ok(seed && /regenerate the snapshot/.test(seed), `got ${seed}`);
  assert.ok(datasetHash && /regenerate the snapshot/.test(datasetHash), `got ${datasetHash}`);
});

test('benchEnvSummary always redacts handle/identity material, even when short', () => {
  const summary = manifest.benchEnvSummary({
    BENCH_HANDLES_JSON: '{"customer":{"email":"a@b.test","totp":"JBSWY3DPEHPK3PXP"}}',
    BENCH_IDENTITY_POOL: 'bench-staff-0001',
    BENCH_SEED: '20261219',
  });
  assert.equal(summary.bench_env.BENCH_HANDLES_JSON, undefined);
  assert.equal(summary.bench_env.BENCH_IDENTITY_POOL, undefined);
  assert.equal(summary.bench_env.BENCH_SEED, '20261219');
  const redactedNames = summary.redacted_env.map((entry) => entry.name);
  assert.ok(redactedNames.includes('BENCH_HANDLES_JSON'));
  assert.ok(redactedNames.includes('BENCH_IDENTITY_POOL'));
  assert.ok(!JSON.stringify(summary).includes('JBSWY3DPEHPK3PXP'));
  assert.ok(!JSON.stringify(summary).includes('bench-staff-0001'));
});

test('buildManifest records the effective Nginx memory limit instead of a hardcoded value', () => {
  const dir = tmpDir();
  const custom = manifest.buildManifest(baseManifestOpts(dir, { env: { BENCH_NGINX_MEM_LIMIT: '512m' } }));
  assert.equal(custom.config.nginx.memory_limit, '512m');
  assert.equal(custom.config.nginx.memory_limit_bytes, 512 * 1024 * 1024);
  const fallback = manifest.buildManifest(baseManifestOpts(dir, { env: {} }));
  assert.equal(fallback.config.nginx.memory_limit_bytes, 256 * 1024 * 1024);
});

test('compose image discovery respects compose profiles', () => {
  const noProfile = manifest.composeImageInfo('woocommerce', { env: {} });
  assert.ok(!noProfile.services.includes('cli'), 'tools service is inactive by default');
  assert.ok(!noProfile.services.includes('cron'), 'tuned service is inactive by default');
  assert.ok(!noProfile.images.some((image) => image.services.includes('cron')));

  const tuned = manifest.composeImageInfo('woocommerce', { env: {}, profile: 'tuned' });
  assert.ok(tuned.services.includes('cron'));

  const tools = manifest.composeImageInfo('woocommerce', { env: { COMPOSE_PROFILES: 'tools' } });
  assert.ok(tools.services.includes('cli'));
  assert.ok(!tools.services.includes('cron'));
});

test('conflicting snapshot metadata across files is rejected instead of merged last-wins', () => {
  const adapterDir = tmpDir();
  writeSnapshotFiles(adapterDir, {
    'snapshot.json': {
      schema: 'commerce-bench/snapshot/1',
      platform: 'cartwright',
      profile: 'tuned',
      seed: 20261217,
      dataset_hash: 'a'.repeat(64),
    },
    'metadata.json': {
      schema: 'commerce-bench/dataset-snapshot/1',
      platform: 'cartwright',
      dataset: { seed: 20261217, profile: 'shared' },
      snapshot: { profile: 'shared', seed: 20261217, dataset_sha256: 'b'.repeat(64) },
    },
  });
  const info = manifest.snapshotInfo('cartwright', { adapterDir, env: {} });
  const conflict = info.conflicts.find((entry) => entry.field === 'profile');
  assert.ok(conflict, 'tuned vs shared must be reported as a profile conflict');
  assert.deepEqual(
    [...new Set(conflict.values.map((entry) => entry.file))].sort(),
    ['metadata.json', 'snapshot.json'],
  );
  const doc = manifest.buildManifest(baseManifestOpts(adapterDir, { profile: 'oob', snapshot: info }));
  assert.ok(doc.provenance.missing.some((item) => item.startsWith('snapshot:metadata_conflict:profile')));

  const kvDir = tmpDir();
  writeSnapshotFiles(kvDir, {
    MANIFEST: 'platform=cartwright\nprofile=tuned\nseed=20261217\n',
    'metadata.json': {
      platform: 'cartwright',
      snapshot: { profile: 'shared', seed: 20261217, dataset_sha256: 'c'.repeat(64) },
    },
  });
  const kvInfo = manifest.snapshotInfo('cartwright', { adapterDir: kvDir, env: {} });
  assert.ok(kvInfo.conflicts.some((entry) => entry.field === 'profile'));
  const kvDoc = manifest.buildManifest(baseManifestOpts(kvDir, { profile: 'oob', snapshot: kvInfo }));
  assert.ok(kvDoc.provenance.missing.some((item) => item.startsWith('snapshot:metadata_conflict:profile')));
});

test('conflicting profile scopes inside one metadata file are rejected', () => {
  const adapterDir = tmpDir();
  writeSnapshotFiles(adapterDir, {
    'metadata.json': {
      schema: 'commerce-bench/dataset-snapshot/1',
      platform: 'cartwright',
      dataset: { seed: 20261217, profile: 'tuned', dataset_sha256: 'a'.repeat(64) },
      snapshot: { profile: 'shared', seed: 20261217, dataset_sha256: 'a'.repeat(64) },
    },
  });
  const info = manifest.snapshotInfo('cartwright', { adapterDir, env: {} });
  const conflict = info.conflicts.find((entry) => entry.field === 'profile');
  assert.ok(conflict, 'dataset.profile=tuned vs snapshot.profile=shared must conflict');
  assert.deepEqual(
    conflict.values.map((entry) => entry.scope).sort(),
    ['dataset', 'snapshot'],
  );
  assert.deepEqual([...info.profiles].sort(), ['shared', 'tuned']);
  const doc = manifest.buildManifest(baseManifestOpts(adapterDir, { profile: 'oob', snapshot: info }));
  assert.ok(doc.provenance.missing.some((item) => item.startsWith('snapshot:metadata_conflict:profile')));
});

test('seed_id is a snapshot identifier and never satisfies the seed requirement', () => {
  const adapterDir = tmpDir();
  writeSnapshotFiles(adapterDir, {
    'manifest.env': `profile=shared\ndataset_hash=${'e'.repeat(64)}\nseed_id=bench-v1\n`,
  });
  const info = manifest.snapshotInfo('cartwright', { adapterDir, env: {} });
  assert.equal(info.seed, null);
  assert.equal(info.seed_source, null);
  const doc = manifest.buildManifest(baseManifestOpts(adapterDir, { snapshot: info }));
  assert.ok(doc.provenance.missing.some((item) => item.startsWith('snapshot:seed')));
});

const SNAPSHOT_ENV_CASES = [
  ['cartwright', 'CARTWRIGHT_SNAPSHOT_DIR'],
  ['evershop', 'SNAPSHOT_DIR'],
  ['medusa', 'MEDUSA_SNAPSHOT_DIR'],
  ['saleor', 'SALEOR_SNAPSHOT_DIR'],
  ['vendure', 'VENDURE_SNAPSHOT_DIR'],
  ['woocommerce', 'SNAPSHOT_DIR'],
];

test('snapshotInfo honours every engine snapshot-dir env var', () => {
  for (const [platform, key] of SNAPSHOT_ENV_CASES) {
    const adapterDir = tmpDir();
    const info = manifest.snapshotInfo(platform, {
      adapterDir, env: { [key]: 'fixtures/custom-snapshot' },
    });
    assert.equal(info.selected, path.join(adapterDir, 'fixtures', 'custom-snapshot'), platform);
    assert.equal(info.selected_source, `env:${key}`, platform);
  }
  // A generic SNAPSHOT_DIR alias is also honoured for engines that read it.
  const adapterDir = tmpDir();
  const medusa = manifest.snapshotInfo('medusa', { adapterDir, env: { SNAPSHOT_DIR: 'fixtures/alias' } });
  assert.equal(medusa.selected, path.join(adapterDir, 'fixtures', 'alias'));
  assert.equal(medusa.selected_source, 'env:SNAPSHOT_DIR');
});

test('snapshotInfo falls back to .snapshot-ci for every engine when the default is absent', () => {
  for (const [platform] of SNAPSHOT_ENV_CASES) {
    const adapterDir = tmpDir();
    fs.mkdirSync(path.join(adapterDir, 'fixtures', '.snapshot-ci'), { recursive: true });
    const info = manifest.snapshotInfo(platform, { adapterDir, env: {} });
    assert.equal(info.selected, path.join(adapterDir, 'fixtures', '.snapshot-ci'), platform);
    assert.match(info.selected_source, /\.snapshot-ci/, platform);
  }
  // An existing platform default still wins over the CI snapshot.
  const adapterDir = tmpDir();
  fs.mkdirSync(path.join(adapterDir, 'fixtures', '.snapshot'), { recursive: true });
  fs.mkdirSync(path.join(adapterDir, 'fixtures', '.snapshot-ci'), { recursive: true });
  const info = manifest.snapshotInfo('evershop', { adapterDir, env: {} });
  assert.equal(info.selected, path.join(adapterDir, 'fixtures', '.snapshot'));
  assert.equal(info.selected_source, 'default:fixtures/.snapshot');
});

test('snapshotInfo honours explicit --snapshot-metadata and plan seeded metadata', () => {
  const adapterDir = tmpDir();
  const metadataFile = path.join(adapterDir, 'fixtures', '.snapshot-ci', 'manifest.txt');
  fs.mkdirSync(path.dirname(metadataFile), { recursive: true });
  fs.writeFileSync(metadataFile, 'bench_profile=profile-neutral\n');
  const explicit = manifest.snapshotInfo('evershop', {
    adapterDir, env: {}, snapshotMetadata: { evershop: metadataFile },
  });
  assert.equal(explicit.selected, path.dirname(metadataFile));
  assert.equal(explicit.selected_source, 'cli:--snapshot-metadata');

  const planFile = path.join(adapterDir, 'plan.json');
  fs.writeFileSync(planFile, JSON.stringify({
    inputs: {
      dataset_seeded: {
        evershop: {
          available: true,
          source: `snapshot:${path.relative(bench.REPO_ROOT, metadataFile)}:dataset_spec_sha256`,
        },
      },
    },
  }));
  const fromPlan = manifest.snapshotInfo('evershop', { adapterDir, env: {}, plan: planFile });
  assert.equal(fromPlan.selected, path.dirname(metadataFile));
  assert.equal(fromPlan.selected_source, 'plan:inputs.dataset_seeded');

  // The env var describes what the fixture scripts actually restored, so it
  // wins over plan metadata; an explicit CLI value wins over both.
  const fromEnv = manifest.snapshotInfo('evershop', {
    adapterDir, env: { SNAPSHOT_DIR: 'fixtures/.snapshot-restored' }, plan: planFile,
  });
  assert.equal(fromEnv.selected, path.join(adapterDir, 'fixtures', '.snapshot-restored'));
  const cliWins = manifest.snapshotInfo('evershop', {
    adapterDir, env: { SNAPSHOT_DIR: 'fixtures/.snapshot-restored' }, plan: planFile,
    snapshotMetadata: { evershop: metadataFile },
  });
  assert.equal(cliWins.selected, path.dirname(metadataFile));
});

test('manifest CLI accepts --snapshot-metadata and records the selected snapshot', () => {
  const dir = tmpDir();
  const metadataFile = path.join(dir, 'snap', 'manifest.txt');
  fs.mkdirSync(path.dirname(metadataFile), { recursive: true });
  fs.writeFileSync(metadataFile, 'bench_profile=profile-neutral\n');
  const cgroupFile = path.join(dir, 'cgroup.json');
  fs.writeFileSync(cgroupFile, JSON.stringify({
    schema: 'commerce-bench/cgroup-verify/1', ok: true, root: '/sys/fs/cgroup',
    slices: [], containers: { checked: true, ok: true, items: [], failures: [] },
  }));
  const res = spawnSync('node', [
    path.join(bench.RUNNER_DIR, 'manifest.js'),
    '--run-dir', path.join(dir, 'run'),
    '--platform', 'evershop', '--profile', 'oob', '--phase', 'combined_full',
    '--seed', '42', '--cgroup-verify', cgroupFile,
    '--snapshot-metadata', `evershop=${metadataFile}`,
    '--dry-run', '--no-digests',
  ], { encoding: 'utf8', timeout: 60000, env: process.env });
  assert.equal(res.status, 0, res.stderr);
  const doc = JSON.parse(res.stdout);
  assert.equal(doc.snapshot.selected, path.dirname(metadataFile));
  assert.equal(doc.snapshot.selected_source, 'cli:--snapshot-metadata');
});

test('snapshot metadata from another adapter platform is refused', () => {
  const adapterDir = tmpDir();
  writeSnapshotFiles(adapterDir, {
    'snapshot.json': {
      schema: 'commerce-bench/snapshot/1',
      platform: 'saleor',
      profile: 'shared',
      seed: 20261217,
      dataset_hash: 'd'.repeat(64),
    },
  });
  const info = manifest.snapshotInfo('cartwright', { adapterDir, env: {} });
  assert.deepEqual(info.platform_mismatch, ['saleor']);
  const doc = manifest.buildManifest(baseManifestOpts(adapterDir, { profile: 'tuned', snapshot: info }));
  assert.ok(doc.provenance.missing.some((item) => item.startsWith('snapshot:platform_foreign')));

  const matching = manifest.snapshotInfo('saleor', { adapterDir, env: {} });
  assert.deepEqual(matching.platform_mismatch, []);
});


