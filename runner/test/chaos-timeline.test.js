'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync, spawn } = require('node:child_process');

const bench = require('../lib/bench');
const SCRIPT = path.join(bench.RUNNER_DIR, 'chaos.sh');

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bench-chaos-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeTimeline(dir, events) {
  const file = path.join(dir, 'timeline.json');
  fs.writeFileSync(file, JSON.stringify({ version: 1, events }));
  return file;
}

function runChaos(args, env = {}) {
  return spawnSync('bash', [SCRIPT, ...args], { encoding: 'utf8', timeout: 20000, env: { ...process.env, ...env } });
}

function fakeDocker(t) {
  const dir = tmpDir(t);
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  const qdisc = path.join(dir, 'qdisc.txt');
  fs.writeFileSync(qdisc, 'qdisc fq_codel 0: root refcnt 2\n');
  const calls = path.join(dir, 'calls.log');
  const script = `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "${calls}"
cmd="$1"; shift || true
case "$cmd" in
  ps)
    service=""
    for arg in "$@"; do
      case "$arg" in
        *com.docker.compose.service=*) service="\${arg##*com.docker.compose.service=}" ;;
      esac
    done
    echo "bench-cartwright-\${service:-unknown}-1"
    ;;
  exec)
    joined=" $* "
    case "$joined" in
      *"tc qdisc add dev lo"*) exit 0 ;;
      *"tc qdisc show dev"*) awk '{print $2}' "${qdisc}"; exit 0 ;;
      *"tc qdisc add dev"*) printf 'qdisc netem 8001: root refcnt 2 delay 100ms 10ms\\n' > "${qdisc}"; exit 0 ;;
      *"tc qdisc del dev"*) printf 'qdisc fq_codel 0: root refcnt 2\\n' > "${qdisc}"; exit 0 ;;
      *"command -v tc"*) exit 0 ;;
      *"command -v ip"*) exit 0 ;;
      *"ip -o route show default"*) echo "eth0"; exit 0 ;;
      *"pg_terminate_backend"*) exit 0 ;;
      *) exit 0 ;;
    esac
    ;;
  inspect) echo "true" ;;
  kill|restart|start) exit 0 ;;
  *) exit 0 ;;
esac
`;
  const docker = path.join(bin, 'docker');
  fs.writeFileSync(docker, script, { mode: 0o755 });
  return { bin, qdisc, calls, dir };
}

test('validate-only normalizes a timeline with anchor and validates fault/target rules', (t) => {
  const dir = tmpDir(t);
  const timeline = writeTimeline(dir, [
    { fault: 'db_latency', at: '3m', duration: '2m', target: 'db', latency_ms: 100, jitter_ms: 10 },
    { fault: 'kill_worker', at: '6m', duration: '1m', target: 'worker' },
    { fault: 'terminate_db_backends', at: '12m', target: 'db' },
  ]);
  const res = runChaos(['--run-dir', dir, '--timeline', timeline, '--platform', 'cartwright', '--anchor-epoch', '1700000000', '--validate-only']);
  assert.equal(res.status, 0, res.stderr);
  const data = JSON.parse(res.stdout);
  assert.equal(data.valid, true);
  assert.equal(data.anchor_epoch, 1700000000);
  const actions = data.schedule.map((row) => [row.action, row.at, row.fault, row.target]);
  assert.deepEqual(actions, [
    ['START', 180, 'db_latency', 'db'],
    ['RESTORE', 300, 'db_latency', 'db'],
    ['START', 360, 'kill_worker', 'worker'],
    ['RESTORE', 420, 'kill_worker', 'worker'],
    ['START', 720, 'terminate_db_backends', 'db'],
  ]);
  const latency = data.schedule[0];
  assert.equal(latency.latency_ms, 100);
  assert.equal(latency.jitter_ms, 10);

  const unknown = writeTimeline(path.join(tmpDir(t)), [{ fault: 'nope', at: 1, duration: 1, target: 'db' }]);
  const unknownRes = runChaos(['--run-dir', dir, '--timeline', unknown, '--platform', 'cartwright', '--validate-only']);
  assert.notEqual(unknownRes.status, 0);
  assert.match(unknownRes.stderr, /unknown fault/);

  const overlap = writeTimeline(path.join(tmpDir(t)), [
    { fault: 'kill_worker', at: 0, duration: 10, target: 'worker' },
    { fault: 'kill_worker', at: 5, duration: 10, target: 'worker' },
  ]);
  const overlapRes = runChaos(['--run-dir', dir, '--timeline', overlap, '--platform', 'cartwright', '--validate-only']);
  assert.notEqual(overlapRes.status, 0);
  assert.match(overlapRes.stderr, /overlapping windows/);

  const badAnchor = runChaos(['--run-dir', dir, '--timeline', timeline, '--platform', 'cartwright', '--anchor-epoch', 'abc', '--validate-only']);
  assert.notEqual(badAnchor.status, 0);
  assert.match(badAnchor.stderr, /--anchor-epoch must be integer/);
});

test('dry-run prints netem-specific commands and never touches docker', (t) => {
  const dir = tmpDir(t);
  const timeline = writeTimeline(dir, [
    { fault: 'db_latency', at: 0, duration: 2, target: 'db', latency_ms: 100, jitter_ms: 10 },
  ]);
  const res = runChaos(['--run-dir', dir, '--timeline', timeline, '--platform', 'cartwright', '--anchor-epoch', '1700000000', '--dry-run']);
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /tc qdisc add dev <default-iface> root netem delay 100ms 10ms/);
  assert.match(res.stdout, /tc qdisc del dev <iface> root/);
  assert.match(res.stdout, /refuse if root qdisc is netem/);
  assert.equal(fs.existsSync(path.join(dir, 'chaos.status.json')), false, 'dry-run records no execution status');
  // The source must inspect the qdisc kind, not merely any root qdisc.
  const source = fs.readFileSync(SCRIPT, 'utf8');
  assert.match(source, /kind.*netem/);
  assert.match(source, /container_is_default_qdisc/);
  assert.match(source, /NET_ADMIN/);
});

test('chaos compose overlay grants NET_ADMIN only when a chaos step is active', (t) => {
  // The overlay files exist for every platform and grant exactly NET_ADMIN on
  // the database service.
  const composeDir = path.join(bench.RUNNER_DIR, 'compose');
  const expected = {
    cartwright: 'db', saleor: 'db', woocommerce: 'db', medusa: 'postgres',
  };
  for (const [platform, service] of Object.entries(expected)) {
    const file = path.join(composeDir, `chaos.${platform}.compose.yml`);
    assert.equal(fs.existsSync(file), true, `${platform} chaos overlay`);
    const text = fs.readFileSync(file, 'utf8');
    assert.match(text, new RegExp(`^  ${service}:`, 'm'), `${platform} targets ${service}`);
    assert.match(text, /cap_add:\s*\n\s*- NET_ADMIN/);
  }

  const compose = path.join(bench.RUNNER_DIR, 'lib', 'compose.sh');
  const run = (env) => spawnSync('bash', ['-c', `
    set -e
    . "${compose}"
    prepare_stack_env cartwright tuned
    build_compose_cmd cartwright tuned
    printf '%s\\n' "\${COMPOSE_CMD[@]}"
  `], { encoding: 'utf8', env: { ...process.env, ...env } });

  const normal = run({ BENCH_CHAOS_COMPOSE: '0' });
  assert.equal(normal.status, 0, normal.stderr);
  assert.doesNotMatch(normal.stdout, /chaos\.cartwright\.compose\.yml/);

  const chaos = run({ BENCH_CHAOS_COMPOSE: '1' });
  assert.equal(chaos.status, 0, chaos.stderr);
  assert.match(chaos.stdout, /chaos\.cartwright\.compose\.yml/);
});

test('client-IP policy defaults to per-VU XFF for every platform and records an explicit opt-out', () => {
  const compose = path.join(bench.RUNNER_DIR, 'lib', 'compose.sh');
  const run = (env) => spawnSync('bash', ['-c', `
    set -e
    . "${compose}"
    ensure_client_ip_env tuned
    printf '%s|%s|%s|%s|%s\\n' "$BENCH_SIMULATE_CLIENT_IPS" "$BENCH_TRUST_CLIENT_XFF" "$BENCH_CLIENT_IP_POLICY" "$BENCH_CLIENT_IP_SIMULATION" "$BENCH_CLIENT_IP_XFF_TRUST"
  `], { encoding: 'utf8', env: { ...process.env, ...env } });

  const byDefault = run({});
  assert.equal(byDefault.status, 0, byDefault.stderr);
  assert.equal(byDefault.stdout.trim(), '1|1|per_vu_xff|1|1');

  const explicitOff = run({ BENCH_SIMULATE_CLIENT_IPS: '0', BENCH_TRUST_CLIENT_XFF: '' });
  assert.equal(explicitOff.status, 0, explicitOff.stderr);
  assert.equal(explicitOff.stdout.trim(), '0|0|shared_gateway|0|0');

  // Simulation off but XFF trust forced on by throttle-off: the label must
  // not claim per-VU addresses that are never generated.
  const throttleOff = run({ BENCH_SIMULATE_CLIENT_IPS: '0', BENCH_THROTTLES: 'off' });
  assert.equal(throttleOff.status, 0, throttleOff.stderr);
  assert.equal(throttleOff.stdout.trim(), '0|1|shared_gateway_trusted_xff|0|1');

  const untrusted = run({ BENCH_SIMULATE_CLIENT_IPS: '1', BENCH_TRUST_CLIENT_XFF: '0' });
  assert.equal(untrusted.status, 0, untrusted.stderr);
  assert.equal(untrusted.stdout.trim(), '1|0|per_vu_xff_untrusted|1|0');
});

test('db_latency resolves a differently named database service and still refuses a non-default qdisc', (t) => {
  const dir = tmpDir(t);
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  const qdisc = path.join(dir, 'qdisc.txt');
  fs.writeFileSync(qdisc, 'qdisc fq_codel 0: root refcnt 2\n');
  const calls = path.join(dir, 'calls.log');
  fs.writeFileSync(path.join(bin, 'docker'), `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "${calls}"
cmd="$1"; shift || true
case "$cmd" in
  ps)
    service=""
    for arg in "$@"; do
      case "$arg" in *com.docker.compose.service=*) service="\${arg##*com.docker.compose.service=}" ;; esac
    done
    # No service literally named "db"; the database is "postgres".
    [[ "$service" == "db" ]] && exit 0
    echo "bench-medusa-\${service}-1"
    ;;
  exec)
    joined=" $* "
    case "$joined" in
      *"tc qdisc add dev lo"*) exit 0 ;;
      *"tc qdisc show dev"*) awk '{print $2}' "${qdisc}"; exit 0 ;;
      *"tc qdisc add dev"*) printf 'qdisc netem 8001: root refcnt 2 delay 100ms 0ms\\n' > "${qdisc}"; exit 0 ;;
      *"tc qdisc del dev"*) printf 'qdisc fq_codel 0: root refcnt 2\\n' > "${qdisc}"; exit 0 ;;
      *"command -v tc"*) exit 0 ;;
      *"command -v ip"*) exit 0 ;;
      *"ip -o route show default"*) echo "eth0"; exit 0 ;;
      *) exit 0 ;;
    esac
    ;;
  inspect) echo "true" ;;
  kill|restart|start) exit 0 ;;
  *) exit 0 ;;
esac
`, { mode: 0o755 });
  const timeline = writeTimeline(dir, [
    { fault: 'db_latency', at: 0, duration: 1, target: 'db', latency_ms: 100, jitter_ms: 0 },
  ]);
  const res = runChaos([
    '--run-dir', dir, '--timeline', timeline, '--platform', 'medusa',
    '--anchor-epoch', String(Math.floor(Date.now() / 1000)),
  ], { PATH: `${bin}:${process.env.PATH}` });
  assert.equal(res.status, 0, res.stderr);
  const status = JSON.parse(fs.readFileSync(path.join(dir, 'chaos.status.json'), 'utf8'));
  assert.equal(status.status, 'ok');
  assert.equal(status.applied, 1);
  assert.equal(status.restored, 1);
  assert.match(fs.readFileSync(calls, 'utf8'), /tc qdisc add dev '?eth0'? root netem delay 100ms 0ms/);
});

test('all five fault windows apply and restore with chaos.status=ok', (t) => {
  const dir = tmpDir(t);
  const fake = fakeDocker(t);
  const timeline = writeTimeline(dir, [
    { fault: 'db_latency', at: 0, duration: 2, target: 'db', latency_ms: 100, jitter_ms: 0 },
    { fault: 'kill_worker', at: 3, duration: 1, target: 'worker' },
    { fault: 'kill_redis', at: 5, duration: 1, target: 'redis' },
    { fault: 'terminate_db_backends', at: 7, target: 'db' },
    { fault: 'restart_backend', at: 8, target: 'backend' },
  ]);
  // Anchor in the past so no window actually sleeps.
  const res = runChaos([
    '--run-dir', dir, '--timeline', timeline, '--platform', 'cartwright',
    '--anchor-epoch', String(Math.floor(Date.now() / 1000) - 100),
  ], { PATH: `${fake.bin}:${process.env.PATH}` });
  assert.equal(res.status, 0, res.stderr);
  const status = JSON.parse(fs.readFileSync(path.join(dir, 'chaos.status.json'), 'utf8'));
  assert.equal(status.status, 'ok');
  assert.equal(status.applied, 5);
  assert.equal(status.restored, 3);
  assert.equal(status.errors, 0);
  const calls = fs.readFileSync(fake.calls, 'utf8');
  assert.match(calls, /tc qdisc add dev '?eth0'? root netem delay 100ms 0ms/);
  assert.match(calls, /kill --signal TERM bench-cartwright-worker-1/);
  assert.match(calls, /kill --signal TERM bench-cartwright-redis-1/);
  assert.match(calls, /restart bench-cartwright-backend-1/);
});

test('db_latency applies netem when the root qdisc is a default qdisc, anchors to k6 start and writes chaos.status=ok', (t) => {
  const dir = tmpDir(t);
  const fake = fakeDocker(t);
  const timeline = writeTimeline(dir, [
    { fault: 'db_latency', at: 0, duration: 1, target: 'db', latency_ms: 100, jitter_ms: 10 },
  ]);
  const anchor = String(Math.floor(Date.now() / 1000));
  const res = runChaos([
    '--run-dir', dir, '--timeline', timeline, '--platform', 'cartwright',
    '--anchor-epoch', anchor,
  ], { PATH: `${fake.bin}:${process.env.PATH}` });
  assert.equal(res.status, 0, res.stderr);
  const status = JSON.parse(fs.readFileSync(path.join(dir, 'chaos.status.json'), 'utf8'));
  assert.equal(status.schema, 'commerce-bench/chaos-status/1');
  assert.equal(status.status, 'ok');
  assert.equal(status.applied, 1);
  assert.equal(status.restored, 1);
  assert.equal(status.errors, 0);
  assert.equal(status.anchor_epoch, Number(anchor));
  assert.equal(status.anchor_source, '--anchor-epoch');
  const rows = fs.readFileSync(path.join(dir, 'chaos.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  assert.ok(rows.some((row) => row.action === 'apply' && row.status === 'ok' && row.fault === 'db_latency'));
  assert.ok(rows.some((row) => row.action === 'restore' && row.status === 'ok' && row.fault === 'db_latency'));
  assert.ok(rows.every((row) => row.anchor_source === '--anchor-epoch' && row.anchor_epoch === Number(anchor)));
  assert.match(fs.readFileSync(fake.calls, 'utf8'), /tc qdisc add dev '?eth0'? root netem delay 100ms 10ms/);
});

test('db_latency refuses an existing netem root qdisc and reports chaos.status=error with the reason', (t) => {
  const dir = tmpDir(t);
  const fake = fakeDocker(t);
  fs.writeFileSync(fake.qdisc, 'qdisc netem 8001: root refcnt 2 delay 50ms\n');
  const timeline = writeTimeline(dir, [
    { fault: 'db_latency', at: 0, duration: 1, target: 'db', latency_ms: 100, jitter_ms: 0 },
  ]);
  const res = runChaos([
    '--run-dir', dir, '--timeline', timeline, '--platform', 'cartwright',
    '--anchor-epoch', String(Math.floor(Date.now() / 1000)),
  ], { PATH: `${fake.bin}:${process.env.PATH}` });
  assert.notEqual(res.status, 0);
  const status = JSON.parse(fs.readFileSync(path.join(dir, 'chaos.status.json'), 'utf8'));
  assert.equal(status.status, 'error');
  assert.equal(status.applied, 0);
  assert.equal(status.restored, 0);
  assert.equal(status.errors, 1);
  assert.ok(status.reasons.some((reason) => /already netem/.test(reason)));
  // It must never issue an add that would clobber the existing netem.
  const calls = fs.readFileSync(fake.calls, 'utf8');
  assert.ok(!/tc qdisc add dev '?eth0'? root netem/.test(calls));
});

test('preflight failure writes chaos.status=error with the reason and executes no fault action', (t) => {
  const dir = tmpDir(t);
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  const callsLog = path.join(dir, 'calls.log');
  const docker = path.join(bin, 'docker');
  fs.writeFileSync(docker, `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "${callsLog}"
exit 0
`, { mode: 0o755 });
  const timeline = writeTimeline(dir, [
    { fault: 'kill_worker', at: 0, duration: 1, target: 'worker' },
  ]);
  const res = runChaos([
    '--run-dir', dir, '--timeline', timeline, '--platform', 'cartwright',
    '--anchor-epoch', String(Math.floor(Date.now() / 1000)),
  ], { PATH: `${bin}:${process.env.PATH}` });
  assert.notEqual(res.status, 0);
  const status = JSON.parse(fs.readFileSync(path.join(dir, 'chaos.status.json'), 'utf8'));
  assert.equal(status.status, 'error');
  assert.ok(status.reasons.some((reason) => /no running 'worker' container/.test(reason)));
  assert.equal(status.applied, 0);
  const calls = fs.readFileSync(callsLog, 'utf8');
  assert.ok(!/\bkill\b/.test(calls), 'no container action may run after a preflight failure');
  const rows = fs.readFileSync(path.join(dir, 'chaos.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  assert.ok(rows.some((row) => row.action === 'preflight' && row.status === 'error'));
});

test('anchor-file waits for the k6 start epoch and records it as the anchor source', async (t) => {
  const dir = tmpDir(t);
  const fake = fakeDocker(t);
  const timeline = writeTimeline(dir, [
    { fault: 'db_latency', at: 0, duration: 1, target: 'db', latency_ms: 50, jitter_ms: 0 },
  ]);
  const anchorFile = path.join(dir, 'k6-anchor.epoch');
  const anchor = String(Math.floor(Date.now() / 1000) + 1);
  const child = spawn('bash', [
    SCRIPT, '--run-dir', dir, '--timeline', timeline, '--platform', 'cartwright',
    '--anchor-file', anchorFile,
  ], { env: { ...process.env, PATH: `${fake.bin}:${process.env.PATH}` } });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  const timer = setTimeout(() => fs.writeFileSync(anchorFile, `${anchor}\n`), 250);
  t.after(() => clearTimeout(timer));
  const result = await new Promise((resolve) => {
    child.on('close', (status, signal) => resolve({ status, signal }));
  });
  assert.equal(result.status, 0, `${stderr}\n${stdout}`);
  const status = JSON.parse(fs.readFileSync(path.join(dir, 'chaos.status.json'), 'utf8'));
  assert.equal(status.status, 'ok');
  assert.equal(status.anchor_epoch, Number(anchor));
  assert.match(status.anchor_source, /^anchor-file:/);
});
