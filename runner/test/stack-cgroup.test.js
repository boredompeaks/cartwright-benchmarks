'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const bench = require('../lib/bench');
const yaml = require('js-yaml');
const SCRIPT = path.join(bench.RUNNER_DIR, 'stack_cgroup.sh');

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bench-cgroup-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeSlice(root, name, { cpu, mem, swap, controllers, subtree, exists = true }) {
  const dir = path.join(root, name);
  if (!exists) return dir;
  fs.mkdirSync(dir, { recursive: true });
  if (cpu !== undefined) fs.writeFileSync(path.join(dir, 'cpu.max'), `${cpu}\n`);
  if (mem !== undefined) fs.writeFileSync(path.join(dir, 'memory.max'), `${mem}\n`);
  if (swap !== undefined) fs.writeFileSync(path.join(dir, 'memory.swap.max'), `${swap}\n`);
  if (controllers !== undefined) fs.writeFileSync(path.join(dir, 'cgroup.controllers'), `${controllers}\n`);
  if (subtree !== undefined) fs.writeFileSync(path.join(dir, 'cgroup.subtree_control'), `${subtree}\n`);
  return dir;
}

function makeRoot(t, { sut = {}, gen = {} } = {}) {
  const root = tmpDir(t);
  // Real cgroup.subtree_control files list enabled controllers as "+cpu".
  fs.writeFileSync(path.join(root, 'cgroup.controllers'), 'cpu memory pids io\n');
  fs.writeFileSync(path.join(root, 'cgroup.subtree_control'), '+cpu +memory +pids +io\n');
  writeSlice(root, 'bench.slice', {
    cpu: '200000 100000', mem: '4294967296', swap: '0',
    controllers: 'cpu memory pids io', subtree: '+cpu +memory +pids +io', ...sut,
  });
  writeSlice(root, 'benchgen.slice', {
    cpu: '200000 100000', mem: '2147483648', swap: 'max',
    controllers: 'cpu memory pids io', subtree: '+cpu +memory +pids', ...gen,
  });
  return root;
}

function runCgroup(args, env = {}) {
  const cleanEnv = { ...process.env, ...env };
  for (const key of ['BENCH_CGROUP_LAYOUT', 'BENCH_SUT_CGROUP', 'BENCH_CGROUP_PARENT', 'BENCH_GENERATOR_CGROUP', 'BENCH_CGROUP_ROOT']) {
    if (!(key in env)) delete cleanEnv[key];
  }
  return spawnSync('bash', [SCRIPT, ...args], { encoding: 'utf8', timeout: 20000, env: cleanEnv });
}

test('verify emits machine-readable JSON from actual cgroup files, including subtree_control', (t) => {
  const root = makeRoot(t);
  const outFile = path.join(root, 'verify.json');
  const res = runCgroup(['verify', 'cartwright', '--root', root, '--layout', 'slice', '--no-containers', '--json', '--json-out', outFile]);
  assert.equal(res.status, 0, res.stderr);
  const data = JSON.parse(res.stdout);
  assert.equal(data.schema, 'commerce-bench/cgroup-verify/1');
  assert.equal(data.ok, true);
  assert.equal(data.slices.length, 2);
  const sut = data.slices.find((slice) => slice.name === 'sut');
  assert.equal(sut.actual.cpu_max, '200000 100000');
  assert.equal(data.tier, 'A');
  assert.equal(sut.actual.memory_max, '4294967296');
  assert.equal(sut.actual.memory_swap_max, '0');
  assert.deepEqual(sut.subtree_control.enabled, ['cpu', 'memory', 'pids', 'io']);
  assert.deepEqual(sut.subtree_control.missing, []);
  assert.equal(sut.checks.every((check) => check.ok), true);
  const gen = data.slices.find((slice) => slice.name === 'generator');
  assert.equal(gen.actual.cpu_max, '200000 100000');
  assert.equal(gen.actual.memory_max, '2147483648');
  assert.equal(gen.actual.memory_swap_max, 'max');
  assert.equal(data.systemd.sut.description_mismatch !== undefined, true);
  assert.deepEqual(JSON.parse(fs.readFileSync(outFile, 'utf8')), data);
});

test('verify fails loudly on wrong limits and on missing subtree controllers', (t) => {
  const root = makeRoot(t, {
    sut: { cpu: '100000 100000', subtree: 'hugetlb rdma' },
  });
  const outFile = path.join(root, 'verify-fail.json');
  const res = runCgroup(['verify', 'cartwright', '--root', root, '--layout', 'slice', '--no-containers', '--json', '--json-out', outFile]);
  assert.notEqual(res.status, 0);
  const data = JSON.parse(res.stdout);
  assert.equal(data.ok, false);
  const sut = data.slices.find((slice) => slice.name === 'sut');
  assert.equal(sut.ok, false);
  const failedFields = sut.checks.filter((check) => !check.ok).map((check) => check.field);
  assert.ok(failedFields.includes('cpu.max'));
  assert.ok(failedFields.includes('cgroup.subtree_control'));
  assert.deepEqual(sut.subtree_control.missing, ['cpu', 'memory', 'pids']);
  // The human output is on stderr for failures; JSON is still valid on stdout.
  assert.ok(data.slices.find((slice) => slice.name === 'generator').ok);
});

test('verify rejects missing slices without pretending they passed', (t) => {
  const root = tmpDir(t);
  fs.writeFileSync(path.join(root, 'cgroup.controllers'), 'cpu memory pids\n');
  writeSlice(root, 'bench.slice', { exists: false });
  fs.mkdirSync(path.join(root, 'bench.slice'));
  const res = runCgroup(['verify', 'cartwright', '--root', root, '--layout', 'slice', '--no-containers', '--json']);
  assert.notEqual(res.status, 0);
  const data = JSON.parse(res.stdout);
  assert.equal(data.ok, false);
  const sut = data.slices.find((slice) => slice.name === 'sut');
  assert.equal(sut.exists, true);
  assert.equal(sut.actual.cpu_max, '<missing>');
  assert.ok(sut.checks.some((check) => check.field === 'cpu.max' && check.ok === false));
});

test('ensure configures writable cgroups idempotently and re-verifies the actual values', (t) => {
  const root = makeRoot(t, {
    sut: { cpu: '100000 100000', subtree: 'hugetlb rdma' },
    gen: { mem: '1024' },
  });
  const first = runCgroup(['ensure', 'cartwright', '--root', root, '--layout', 'slice', '--json']);
  assert.equal(first.status, 0, first.stderr);
  const firstJson = JSON.parse(first.stdout);
  assert.equal(firstJson.ok, true);
  assert.equal(firstJson.action, 'configure');
  assert.equal(firstJson.changed, true);
  assert.equal(fs.readFileSync(path.join(root, 'bench.slice', 'cpu.max'), 'utf8').trim(), '200000 100000');
  assert.equal(fs.readFileSync(path.join(root, 'benchgen.slice', 'memory.max'), 'utf8').trim(), '2147483648');
  const subtree = fs.readFileSync(path.join(root, 'bench.slice', 'cgroup.subtree_control'), 'utf8');
  // The kernel only accepts controller names with a '+' prefix; writing
  // "cpu memory pids" fails with EINVAL/rc=1.
  assert.deepEqual(subtree.trim().split(/\s+/).sort(), ['+cpu', '+memory', '+pids']);
  const second = runCgroup(['ensure', 'cartwright', '--root', root, '--layout', 'slice', '--json']);
  assert.equal(second.status, 0, second.stderr);
  const secondJson = JSON.parse(second.stdout);
  assert.equal(secondJson.ok, true);
  assert.equal(secondJson.action, 'noop');
  assert.equal(secondJson.changed, false);
});

test('verify --containers proves actual SUT container placement from /proc and fails any container outside the slice', (t) => {
  const root = makeRoot(t);
  const bin = path.join(root, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  const proc = path.join(root, 'proc');
  fs.mkdirSync(path.join(proc, '111'), { recursive: true });
  fs.mkdirSync(path.join(proc, '222'), { recursive: true });
  fs.writeFileSync(path.join(proc, '111', 'cgroup'), '0::/bench.slice/docker-db.scope\n');
  fs.writeFileSync(path.join(proc, '222', 'cgroup'), '0::/bench.slice/docker-web.scope\n');
  const docker = path.join(bin, 'docker');
  fs.writeFileSync(docker, `#!/usr/bin/env bash
cmd="$1"; shift || true
case "$cmd" in
  ps) printf '%s\\n' bench-cartwright-db-1 bench-cartwright-web-1 ;;
  inspect)
    name="\${!#}"
    case "$name" in
      *db*) echo 111 ;;
      *web*) echo 222 ;;
      *) exit 1 ;;
    esac ;;
  *) exit 0 ;;
esac
`, { mode: 0o755 });

  const env = { PATH: `${bin}:${process.env.PATH}` };
  // No --containers: container placement checking is the verify default.
  const ok = runCgroup(['verify', 'cartwright', '--root', root, '--layout', 'slice', '--proc-root', proc, '--json'], env);
  assert.equal(ok.status, 0, ok.stderr);
  const data = JSON.parse(ok.stdout);
  assert.equal(data.containers.checked, true);
  assert.equal(data.containers.ok, true);
  assert.equal(data.containers.expected_slice, 'bench.slice');
  assert.deepEqual(data.containers.items.map((item) => [item.name, item.in_slice]), [
    ['bench-cartwright-db-1', true],
    ['bench-cartwright-web-1', true],
  ]);
  assert.equal(data.ok, true);

  // Explicit opt-out is honoured and clearly recorded as unchecked.
  const optedOut = runCgroup(['verify', 'cartwright', '--root', root, '--layout', 'slice', '--no-containers', '--json'], env);
  assert.equal(optedOut.status, 0, optedOut.stderr);
  const optedOutData = JSON.parse(optedOut.stdout);
  assert.equal(optedOutData.containers.checked, false);
  assert.equal(optedOutData.containers.ok, true);

  // One container outside the SUT slice must fail verification even though the
  // slice limits themselves are correct.
  fs.writeFileSync(path.join(proc, '222', 'cgroup'), '0::/system.slice/docker-web.scope\n');
  const bad = runCgroup(['verify', 'cartwright', '--root', root, '--layout', 'slice', '--proc-root', proc, '--json'], env);
  assert.notEqual(bad.status, 0);
  const badData = JSON.parse(bad.stdout);
  assert.equal(badData.containers.ok, false);
  assert.equal(badData.ok, false);
  assert.equal(badData.slices.find((slice) => slice.name === 'sut').ok, true);
  assert.ok(badData.containers.failures.some((failure) => /bench-cartwright-web-1.*outside bench\.slice/.test(failure)));
});

test('tier B switches the SUT slice to 4 vCPU / 8 GiB while the generator stays outside', (t) => {
  const root = makeRoot(t);
  const res = runCgroup(['verify', 'cartwright', '--root', root, '--layout', 'slice', '--tier', 'B', '--no-containers', '--json']);
  assert.notEqual(res.status, 0, 'tier B does not accept tier A limits');
  const data = JSON.parse(res.stdout);
  assert.equal(data.tier, 'B');
  const sut = data.slices.find((slice) => slice.name === 'sut');
  assert.equal(sut.expected.cpu_max, '400000 100000');
  assert.equal(sut.expected.memory_max, '8589934592');
  assert.equal(sut.expected.memory_swap_max, '0');
  const gen = data.slices.find((slice) => slice.name === 'generator');
  assert.equal(gen.actual.cpu_max, '200000 100000', 'generator is not inside the SUT tier');
  assert.equal(gen.actual.memory_max, '2147483648');

  const ensured = runCgroup(['ensure', 'cartwright', '--root', root, '--layout', 'slice', '--tier', 'B', '--json']);
  assert.equal(ensured.status, 0, ensured.stderr);
  assert.equal(fs.readFileSync(path.join(root, 'bench.slice', 'cpu.max'), 'utf8').trim(), '400000 100000');
  assert.equal(fs.readFileSync(path.join(root, 'bench.slice', 'memory.max'), 'utf8').trim(), '8589934592');
});

test('ensure --dry-run prints the privileged-helper command and changes nothing', (t) => {
  const root = makeRoot(t, { sut: { cpu: '100000 100000' } });
  const before = fs.readFileSync(path.join(root, 'bench.slice', 'cpu.max'), 'utf8');
  const res = runCgroup(['ensure', 'cartwright', '--root', root, '--layout', 'slice', '--dry-run', '--json']);
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stderr, /--privileged/);
  assert.match(res.stderr, /\/sys\/fs\/cgroup|\S+:\S+:rw/);
  assert.equal(fs.readFileSync(path.join(root, 'bench.slice', 'cpu.max'), 'utf8'), before);
  const data = JSON.parse(res.stdout);
  assert.equal(data.action, 'configure');
  assert.equal(data.helper.dry_run, true);
  // dry-run must not claim the mismatch was fixed.
  assert.equal(data.ok, false);
});

function runBenchSnippet(script, env = {}) {
  const cleanEnv = { ...process.env, ...env };
  for (const key of [
    'BENCH_RAMP_FROM', 'BENCH_RAMP_TO', 'BENCH_RAMP_DURATION', 'BENCH_RAMP_STEP', 'BENCH_RAMP_MODE',
    'BENCH_WEIGHT_MIN', 'BENCH_WEIGHT_MAX', 'BENCH_RESHUFFLE', 'BENCH_MAX_VUS', 'BENCH_FUZZ_SEED',
    'BENCH_PRE_VUS', 'BENCH_RATE_TIME_UNIT', 'BENCH_THINK_MIN', 'BENCH_THINK_MAX',
    'BENCH_BURST_PROB', 'BENCH_LULL_PROB', 'BENCH_WARMUP_DURATION', 'BENCH_WARMUP_FROM',
    'BENCH_WARMUP_TO', 'BENCH_SOAK_DURATION', 'BENCH_COOLDOWN_DURATION',
    'BENCH_ALLOW_SCHEDULE_OVERRIDE', 'BENCH_ALLOW_NO_THRESHOLDS', 'BENCH_K6_NO_THRESHOLDS',
    'BENCH_ABORT_ON_SLO',
    'BENCH_K6_JSON_OUT', 'BENCH_THROTTLES', 'BENCH_ALLOW_THROTTLE_OFF',
    'BENCH_THROTTLE_OFF_ALLOWED', 'BENCH_THROTTLE_OFF_POLICY',
  ]) {
    if (!(key in env)) delete cleanEnv[key];
  }
  return spawnSync('bash', ['-c', `source "${path.join(bench.RUNNER_DIR, 'bench.sh')}"; ${script}`], {
    encoding: 'utf8', timeout: 20000, env: cleanEnv,
  });
}

test('load delivery treats an absent drops metric as unverifiable and zero drops as ok', () => {
  const cases = [
    ['0', '0', 'ok'],
    ['0', 'null', 'ok'],
    ['null', 'null', 'unverifiable'],
    ['-1', '0', 'unverifiable'],
    ['5', '0', 'dropped'],
    ['0', '5', 'dropped'],
    ['nope', '0', 'non_numeric'],
  ];
  for (const [dropped, harness, expected] of cases) {
    const res = runBenchSnippet(`classify_load_delivery '${dropped}' '${harness}'`);
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.stdout.trim(), expected, `dropped=${dropped} harness=${harness}`);
  }
});

test('only comparative plateau modes tolerate numeric drops', () => {
  const cases = [
    ['knee', '0', 'complete', true],
    ['defense', '0', 'complete', true],
    ['knee', '1', 'complete', false],
    ['defense', '1', 'complete', false],
    ['knee', '0', 'smoke', false],
    ['knee', '0', 'diagnostic', false],
    ['', '0', 'complete', false],
    ['other', '0', 'complete', false],
  ];
  for (const [mode, abort, runKind, expected] of cases) {
    const res = runBenchSnippet(`is_plateau_comparative_mode '${mode}' '${abort}' '${runKind}'`);
    assert.equal(res.status, expected ? 0 : 1, `mode=${mode} abort=${abort} kind=${runKind}: ${res.stderr}`);
  }
});

test('schedule-affecting shell overrides are refused unless explicitly allowed, then recorded', () => {
  const refused = runBenchSnippet('guard_schedule_overrides', {
    BENCH_RAMP_TO: '99', BENCH_PRE_VUS: '50', BENCH_WARMUP_DURATION: '30',
    BENCH_RATE_TIME_UNIT: '10ms', BENCH_THINK_MIN: '5',
  });
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /refusing schedule-affecting shell overrides/);
  for (const key of ['BENCH_RAMP_TO=99', 'BENCH_PRE_VUS=50', 'BENCH_WARMUP_DURATION=30',
    'BENCH_RATE_TIME_UNIT=10ms', 'BENCH_THINK_MIN=5']) {
    assert.match(refused.stderr, new RegExp(key));
  }

  const allowed = runBenchSnippet('guard_schedule_overrides; printf "%s" "$SCHEDULE_OVERRIDES"', {
    BENCH_RAMP_TO: '99', BENCH_ALLOW_SCHEDULE_OVERRIDE: '1',
  });
  assert.equal(allowed.status, 0, allowed.stderr);
  assert.match(allowed.stdout, /BENCH_RAMP_TO=99/);

  // Empty list must not trip `set -e` (the earlier pipeline-status bug).
  const none = runBenchSnippet('guard_schedule_overrides; printf "<%s>" "$SCHEDULE_OVERRIDES"');
  assert.equal(none.status, 0, none.stderr);
  assert.equal(none.stdout, '<>');
});

test('abort_on_slo with thresholds disabled is refused unless explicitly overridden', () => {
  const refused = runBenchSnippet('check_abort_on_slo_thresholds 1 3', { BENCH_K6_NO_THRESHOLDS: '1' });
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /abort_on_slo=true/);
  assert.match(refused.stderr, /BENCH_K6_NO_THRESHOLDS=1/);

  const allowed = runBenchSnippet(
    'check_abort_on_slo_thresholds 1 3; printf "%s" "$ABORT_NO_THRESHOLDS_EXPLICIT"',
    { BENCH_K6_NO_THRESHOLDS: '1', BENCH_ALLOW_NO_THRESHOLDS: '1' },
  );
  assert.equal(allowed.status, 0, allowed.stderr);
  assert.equal(allowed.stdout, '1');

  const unaffected = runBenchSnippet(
    'check_abort_on_slo_thresholds 0 3; printf "%s" "$ABORT_NO_THRESHOLDS_EXPLICIT"',
    { BENCH_K6_NO_THRESHOLDS: '1' },
  );
  assert.equal(unaffected.status, 0, unaffected.stderr);
  assert.equal(unaffected.stdout, '0');
});

test('bench run starts the sampler exactly at the k6 window and enforces the plan schedule hash', () => {
  const source = fs.readFileSync(path.join(bench.RUNNER_DIR, 'bench.sh'), 'utf8');
  const k6Start = source.indexOf('k6_start_epoch="$(date +%s)"');
  const samplerStart = source.indexOf('start_sampler "$run_dir" "$platform" "$((duration + warmup + 3600))" "$k6_start_epoch"');
  assert.ok(k6Start >= 0, 'k6 start timestamp is recorded');
  assert.ok(samplerStart > k6Start, 'the sampler starts after (not before) the k6 start timestamp');
  const k6Stop = source.indexOf('k6_stop_epoch="$(date +%s)"');
  const samplerStop = source.indexOf('stop_sampler "$k6_stop_epoch"');
  assert.ok(k6Stop >= 0, 'k6 stop timestamp is recorded');
  assert.ok(samplerStop > k6Stop, 'the sampler stops with the k6 stop timestamp');
  assert.match(source, /\.run\.schedule\.scheduleHash/);
  assert.match(source, /plan_schedule_hash/);
  assert.match(source, /BENCH_ALLOW_SCHEDULE_OVERRIDE/);
});

test('raw k6 JSON export defaults on, is recorded, and stays overridable', () => {
  const on = runBenchSnippet('ensure_k6_json_out_env; printf "%s" "$BENCH_K6_JSON_OUT"');
  assert.equal(on.status, 0, on.stderr);
  assert.equal(on.stdout, '1');

  const off = runBenchSnippet('ensure_k6_json_out_env; printf "%s" "$BENCH_K6_JSON_OUT"', {
    BENCH_K6_JSON_OUT: '0',
  });
  assert.equal(off.status, 0, off.stderr);
  assert.equal(off.stdout, '0');

  const dryRun = 'RUN_DRY_RUN=1; PLATFORM=cartwright; ensure_k6_json_out_env; ' +
    'run_k6_container /tmp/bench-run/k6-summary.raw.json /tmp/bench-run/script.js';
  const defaultOut = runBenchSnippet(dryRun);
  assert.equal(defaultOut.status, 0, defaultOut.stderr);
  assert.match(defaultOut.stdout, /--out json=\/tmp\/bench-run\/k6\.json/);

  const optedOut = runBenchSnippet(dryRun, { BENCH_K6_JSON_OUT: '0' });
  assert.equal(optedOut.status, 0, optedOut.stderr);
  assert.doesNotMatch(optedOut.stdout, /--out json=/);
});

test('k6 thresholds only abort the process when abort_on_slo is enabled', () => {
  const dryRun = 'RUN_DRY_RUN=1; PLATFORM=cartwright; ' +
    'run_k6_container /tmp/bench-run/k6-summary.raw.json /tmp/bench-run/script.js';

  // abort_on_slo=false (the default) keeps thresholds for post-hoc evaluation
  // without letting a crossed threshold fail a completed ramp.
  const postHoc = runBenchSnippet(dryRun, { BENCH_K6_JSON_OUT: '0' });
  assert.equal(postHoc.status, 0, postHoc.stderr);
  assert.match(postHoc.stdout, /--no-thresholds/);

  const aborting = runBenchSnippet(dryRun, { BENCH_K6_JSON_OUT: '0', BENCH_ABORT_ON_SLO: '1' });
  assert.equal(aborting.status, 0, aborting.stderr);
  assert.doesNotMatch(aborting.stdout, /--no-thresholds/);

  // The smoke/validation switch still forces thresholds off.
  const forcedOff = runBenchSnippet(dryRun, {
    BENCH_K6_JSON_OUT: '0', BENCH_ABORT_ON_SLO: '1', BENCH_K6_NO_THRESHOLDS: '1',
  });
  assert.equal(forcedOff.status, 0, forcedOff.stderr);
  assert.match(forcedOff.stdout, /--no-thresholds/);
});

function runComposeAudit(services) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bench-compose-audit-'));
  try {
    const fake = path.join(dir, 'docker-compose-fake');
    fs.writeFileSync(fake, `#!/usr/bin/env bash
cat <<'JSON'
${JSON.stringify({ services })}
JSON
`, { mode: 0o755 });
    const script = `
      set -e
      . "${path.join(bench.RUNNER_DIR, 'lib', 'compose.sh')}"
      COMPOSE_CMD=("${fake}")
      COMPOSE_PROFILE_ARGS=()
      STATE_DIR="${path.join(dir, 'state')}"
      BENCH_SUT_CGROUP=bench.slice
      audit_compose_isolation cartwright tuned
    `;
    return spawnSync('bash', ['-c', script], { encoding: 'utf8', timeout: 20000, env: process.env });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('compose audit fails an implicit-root Nginx unless it is documented as a tool', () => {
  const nginx = {
    image: 'nginx@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    mem_limit: 268435456, memswap_limit: 268435456, cgroup_parent: 'bench.slice',
    ports: [{ target: 8080, host_ip: '0.0.0.0', published: '8080' }],
  };
  const undocumented = runComposeAudit({ nginx });
  assert.notEqual(undocumented.status, 0);
  assert.match(undocumented.stderr, /nginx runs as implicit root/);

  const documented = runComposeAudit({
    nginx: { ...nginx, labels: { 'commerce-bench.root-tool': 'nginx-edge-proxy' } },
  });
  assert.equal(documented.status, 0, documented.stderr);
  assert.match(documented.stderr, /root tool nginx is documented/);
});

test('the runner refuses a non-slice SUT cgroup parent before deploying', () => {
  const compose = path.join(bench.RUNNER_DIR, 'lib', 'compose.sh');
  const res = spawnSync('bash', ['-c', `
    set -e
    . "${compose}"
    BENCH_CGROUP_PARENT=bench-cartwright prepare_stack_env cartwright tuned
  `], { encoding: 'utf8', timeout: 20000, env: { ...process.env, BENCH_CGROUP_LAYOUT: 'slice' } });
  assert.notEqual(res.status, 0);
  assert.match(res.stderr, /not a systemd slice/);
});

test('app_upstream names a real compose service and its container port for every adapter', () => {
  const compose = path.join(bench.RUNNER_DIR, 'lib', 'compose.sh');
  const baseEnv = { ...process.env };
  delete baseEnv.BENCH_APP_UPSTREAM;
  let checked = 0;
  for (const platform of bench.PLATFORMS) {
    const file = path.join(bench.adapterDir(platform), 'compose.yml');
    if (!fs.existsSync(file)) continue;
    const res = spawnSync('bash', ['-c', `. "${compose}"; app_upstream ${platform}`], {
      encoding: 'utf8', timeout: 20000, env: baseEnv,
    });
    assert.equal(res.status, 0, `${platform}: ${res.stderr}`);
    const upstream = res.stdout.trim();
    const [service, port] = upstream.split(':');
    const doc = yaml.load(fs.readFileSync(file, 'utf8'));
    assert.ok(doc.services?.[service], `${platform}: upstream service '${service}' exists in compose.yml (got ${upstream})`);
    const ports = (doc.services[service].ports || []).map(String);
    assert.ok(
      ports.some((entry) => entry.split(':').pop() === port),
      `${platform}: '${service}' exposes container port ${port} (ports: ${ports.join(', ') || 'none'})`,
    );
    checked += 1;
  }
  assert.ok(checked >= 2, 'checked the adapters that are present');
});

test('throttle-off is refused for comparative runs unless explicitly allowed and recorded', () => {
  const refused = runBenchSnippet('guard_throttle_off tuned complete; echo unreachable', {
    BENCH_THROTTLES: 'off',
  });
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /refusing BENCH_THROTTLES=off for a comparative run/);
  assert.doesNotMatch(refused.stdout, /unreachable/);

  const allowed = runBenchSnippet(
    'guard_throttle_off tuned complete; printf "%s|%s|%s" "$THROTTLE_OFF_EXPLICIT" "$BENCH_THROTTLE_OFF_ALLOWED" "$BENCH_THROTTLE_OFF_POLICY"',
    { BENCH_THROTTLES: 'off', BENCH_ALLOW_THROTTLE_OFF: '1' },
  );
  assert.equal(allowed.status, 0, allowed.stderr);
  assert.equal(allowed.stdout, '1|1|explicit_override');

  for (const [profile, kind] of [['tuned', 'diagnostic'], ['tuned', 'smoke'], ['capacity', 'complete']]) {
    const res = runBenchSnippet(
      `guard_throttle_off ${profile} ${kind}; printf "%s|%s|%s" "$THROTTLE_OFF_EXPLICIT" "$BENCH_THROTTLE_OFF_ALLOWED" "$BENCH_THROTTLE_OFF_POLICY"`,
      { BENCH_THROTTLES: 'off' },
    );
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.stdout, '0|1|non_comparative_run', `${profile}/${kind}`);
    // Even a diagnostic/smoke/capacity run must surface that throttle-off was
    // active without an explicit override.
    const warned = runBenchSnippet(
      `guard_throttle_off ${profile} ${kind}; if throttle_off_active_without_override; then echo warn; else echo nowarn; fi`,
      { BENCH_THROTTLES: 'off' },
    );
    assert.equal(warned.status, 0, warned.stderr);
    assert.equal(warned.stdout.trim(), 'warn', `${profile}/${kind}`);
  }

  const explicitlyOverridden = runBenchSnippet(
    'guard_throttle_off tuned complete; if throttle_off_active_without_override; then echo warn; else echo nowarn; fi',
    { BENCH_THROTTLES: 'off', BENCH_ALLOW_THROTTLE_OFF: '1' },
  );
  assert.equal(explicitlyOverridden.status, 0, explicitlyOverridden.stderr);
  assert.equal(explicitlyOverridden.stdout.trim(), 'nowarn');

  // A knee-mode plan step is the comparative protocol, not an override: it is
  // allowed, recorded as plan_mode_knee, and does not warn.
  const plannedKnee = runBenchSnippet(
    'guard_throttle_off tuned complete knee; printf "%s|%s|%s" "$THROTTLE_OFF_EXPLICIT" "$BENCH_THROTTLE_OFF_ALLOWED" "$BENCH_THROTTLE_OFF_POLICY"',
    { BENCH_THROTTLES: 'off' },
  );
  assert.equal(plannedKnee.status, 0, plannedKnee.stderr);
  assert.equal(plannedKnee.stdout, '0|1|plan_mode_knee');

  const plannedKneeWarned = runBenchSnippet(
    'guard_throttle_off tuned complete knee; if throttle_off_active_without_override; then echo warn; else echo nowarn; fi',
    { BENCH_THROTTLES: 'off' },
  );
  assert.equal(plannedKneeWarned.status, 0, plannedKneeWarned.stderr);
  assert.equal(plannedKneeWarned.stdout.trim(), 'nowarn');

  const notOff = runBenchSnippet(
    'guard_throttle_off tuned complete; printf "%s|%s|%s" "$THROTTLE_OFF_EXPLICIT" "$BENCH_THROTTLE_OFF_ALLOWED" "$BENCH_THROTTLE_OFF_POLICY"',
  );
  assert.equal(notOff.status, 0, notOff.stderr);
  assert.equal(notOff.stdout, '0|0|none');
});

test('the throttle-off compose overlay is only layered when explicitly allowed', () => {
  const compose = path.join(bench.RUNNER_DIR, 'lib', 'compose.sh');
  const script = (allowed) => `
    set -e
    . "${compose}"
    BENCH_THROTTLES=off
    BENCH_THROTTLE_OFF_ALLOWED=${allowed}
    prepare_stack_env cartwright tuned
    build_compose_cmd cartwright tuned
    printf '%s\\n' "\${COMPOSE_CMD[@]}"
  `;
  const refused = spawnSync('bash', ['-c', script('0')], { encoding: 'utf8', timeout: 20000, env: process.env });
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /refusing to layer/);

  const allowed = spawnSync('bash', ['-c', script('1')], { encoding: 'utf8', timeout: 20000, env: process.env });
  assert.equal(allowed.status, 0, allowed.stderr);
  assert.match(allowed.stdout, /compose\.throttle-off\.yml/);
});


