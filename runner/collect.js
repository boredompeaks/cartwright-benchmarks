#!/usr/bin/env node
'use strict';

/**
 * collect.js - observability collectors for commerce-bench runs.
 *
 * Every collector writes under results/<run-id>/ and never prints secrets.
 * Credentials stay inside the database container environment; SQL is sent on
 * stdin, never on a command line.
 *
 * Subcommands:
 *   init        --run-dir DIR --platform P --profile X --phase NAME [--families a,b]
 *   resources   --run-dir DIR --platform P [--duration S] [--interval S] [--once]
 *   containers  --run-dir DIR --platform P [--once] [--samples N] [--interval S]
 *   redis       --run-dir DIR --platform P
 *               (INFO all, MEMORY STATS, SLOWLOG, CLIENT LIST, LATENCY -> redis.json)
 *   db          --run-dir DIR --platform P --label before|after
 *   nginx       --run-dir DIR --platform P [--tail N|all] [--max-bytes N] [--since RFC3339]
 *               (--tail all --max-bytes 0 keeps the complete run-window log)
 *   logs        --run-dir DIR --platform P [--services a,b] [--since RFC3339]
 *               [--max-bytes N]   (docker logs per service, bounded per file)
 *   pg-stat     --run-dir DIR --platform P [--force]
 *               (opt-in: BENCH_PG_STAT_STATEMENTS=1; PostgreSQL only)
 *   k6          --run-dir DIR --summary FILE [--dry-run]
 *               (also buckets a raw k6 --out json export into steps.json when present)
 *   steps       --run-dir DIR [--bucket-seconds N] [--raw-file FILE]
 *               (per-step windows from the raw k6 --out json export)
 *   oracles     --run-dir DIR --platform P [--sql-file FILE]
 *               (runner/sql/commerce-oracles.sql + matrix.yaml oracle mapping)
 *   invariants  --run-dir DIR --platform P [--table-prefix wp_]
 *   all         --run-dir DIR --platform P --summary FILE
 *
 * Every subcommand accepts --dry-run (prints the commands, changes nothing).
 * Numeric N/A sentinel is -1, matching the verdict schema's number fields.
 */

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const bench = require('./lib/bench');
// Shared classification/metric helpers (ESM; Node require(esm), as plan.js does).
const harnessMetrics = require('../harness/src/metrics.js');
const harnessSteps = require('../harness/src/steps.js');

const PG_CAPACITY_SQL_FILE = path.join(__dirname, 'sql', 'pg-capacity.sql');
const COMMERCE_ORACLES_SQL_FILE = path.join(__dirname, 'sql', 'commerce-oracles.sql');
// Default services for the container-log capture. Missing services are N/A.
const DEFAULT_LOG_SERVICES = ['backend', 'worker', 'beat', 'db', 'redis'];

const CGROUP_ROOT = process.env.BENCH_CGROUP_ROOT || '/sys/fs/cgroup';
const CGROUP_LAYOUT = process.env.BENCH_CGROUP_LAYOUT || 'slice';
const SUT_CGROUP = process.env.BENCH_SUT_CGROUP || process.env.BENCH_CGROUP_PARENT || 'bench.slice';
const GENERATOR_CGROUP = process.env.BENCH_GENERATOR_CGROUP || 'benchgen.slice';
const NA = bench.NA;

// Flat cgroupfs layout (legacy) keeps per-platform names; the systemd slice
// layout has one SUT slice for whichever platform is running.
function sutCgroupPath(platform) {
  return path.join(CGROUP_ROOT, CGROUP_LAYOUT === 'slice' ? SUT_CGROUP : `bench-${platform}`);
}

function generatorCgroupPath() {
  return path.join(CGROUP_ROOT, CGROUP_LAYOUT === 'slice' ? GENERATOR_CGROUP : 'bench-generator');
}

function usage() {
  const text = fs.readFileSync(__filename, 'utf8');
  const block = /\/\*\*([\s\S]*?)\*\//.exec(text);
  if (block) process.stderr.write(`${block[1].replace(/^ \* ?/gm, '').trim()}\n`);
}

function parseOptions(argv, spec) {
  const opts = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith('--')) throw new Error(`unexpected argument: ${arg}`);
    const key = arg.slice(2);
    if (spec.flags?.has(key)) {
      opts[key] = true;
    } else if (spec.values?.has(key)) {
      i += 1;
      if (i >= argv.length) throw new Error(`${arg} needs a value`);
      opts[key] = argv[i];
    } else {
      throw new Error(`unknown option: ${arg}`);
    }
  }
  if (spec.required) {
    for (const key of spec.required) {
      if (opts[key] === undefined) throw new Error(`--${key} is required`);
    }
  }
  return opts;
}

function flag(opts, name) {
  return opts[name] === true;
}

function val(opts, name, fallback) {
  return opts[name] === undefined ? fallback : opts[name];
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function appendJsonl(file, value) {
  fs.appendFileSync(file, `${JSON.stringify(value)}\n`);
}

function readFileIfExists(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

function parseKeyValue(text) {
  const out = {};
  for (const line of String(text || '').split(/\r?\n/)) {
    const match = /^([A-Za-z0-9_.:-]+)\s+(\S+)$/.exec(line.trim());
    if (match) out[match[1]] = Number.isFinite(Number(match[2])) ? Number(match[2]) : match[2];
  }
  return out;
}

function parseCgroupStat(text) {
  return parseKeyValue(text);
}

function parseIoStat(text) {
  const totals = { rbytes: 0, wbytes: 0, rios: 0, wios: 0, dbytes: 0, dios: 0 };
  for (const line of String(text || '').split(/\r?\n/)) {
    for (const field of line.trim().split(/\s+/).slice(1)) {
      const match = /^(rbytes|wbytes|rios|wios|dbytes|dios)=(\d+)$/.exec(field);
      if (match) totals[match[1]] += Number(match[2]);
    }
  }
  return totals;
}

function parsePressure(text) {
  const out = {};
  for (const line of String(text || '').split(/\r?\n/)) {
    const match = /^(some|full)\s+(.*)$/.exec(line.trim());
    if (!match) continue;
    const values = {};
    for (const pair of match[2].split(/\s+/)) {
      const [key, value] = pair.split('=');
      if (key) values[key] = Number(value);
    }
    out[match[1]] = values;
  }
  return out;
}

function readHostCpu() {
  const line = (readFileIfExists('/proc/stat') || '').split(/\r?\n/)[0] || '';
  const fields = line.trim().split(/\s+/).slice(1).map(Number);
  const total = fields.reduce((a, b) => a + (Number.isFinite(b) ? b : 0), 0);
  const idle = (fields[3] || 0) + (fields[4] || 0);
  return { total, idle };
}

function readHostMemory() {
  const info = {};
  for (const line of (readFileIfExists('/proc/meminfo') || '').split(/\r?\n/)) {
    const match = /^(\w+):\s+(\d+)/.exec(line);
    if (match) info[match[1]] = Number(match[2]) * 1024;
  }
  const total = info.MemTotal || 0;
  const available = info.MemAvailable ?? info.MemFree ?? 0;
  return { total, available, used: total - available, pct: total ? ((total - available) / total) * 100 : null };
}

function readDiskCounters() {
  const counters = { read_bytes: 0, write_bytes: 0 };
  for (const line of (readFileIfExists('/proc/diskstats') || '').split(/\r?\n/)) {
    const fields = line.trim().split(/\s+/);
    if (fields.length < 14) continue;
    const name = fields[2];
    if (/^(loop|ram|dm-|sr)/.test(name)) continue;
    counters.read_bytes += Number(fields[5]) * 512;
    counters.write_bytes += Number(fields[9]) * 512;
  }
  return counters;
}

function readNumberFile(file) {
  const value = Number(readFileIfExists(file));
  return Number.isFinite(value) ? value : 0;
}

function readCgroupSnapshot(cgroupPath) {
  const cpu = parseCgroupStat(readFileIfExists(path.join(cgroupPath, 'cpu.stat')));
  const memoryEvents = parseCgroupStat(readFileIfExists(path.join(cgroupPath, 'memory.events')));
  const memory = {
    current: readNumberFile(path.join(cgroupPath, 'memory.current')),
    peak: readNumberFile(path.join(cgroupPath, 'memory.peak')),
    max: readNumberFile(path.join(cgroupPath, 'memory.max')),
    swap_current: readNumberFile(path.join(cgroupPath, 'memory.swap.current')),
    oom: memoryEvents.oom || 0,
    oom_kill: memoryEvents.oom_kill || 0,
    high: memoryEvents.high || 0,
    max_events: memoryEvents.max || 0,
  };
  const io = parseIoStat(readFileIfExists(path.join(cgroupPath, 'io.stat')));
  return {
    exists: fs.existsSync(cgroupPath),
    path: cgroupPath,
    cpu_usage_usec: cpu.usage_usec || 0,
    cpu_user_usec: cpu.user_usec || 0,
    cpu_system_usec: cpu.system_usec || 0,
    nr_periods: cpu.nr_periods || 0,
    nr_throttled: cpu.nr_throttled || 0,
    throttled_usec: cpu.throttled_usec || 0,
    memory,
    io,
    pids_current: readNumberFile(path.join(cgroupPath, 'pids.current')),
    pressure: {
      cpu: parsePressure(readFileIfExists(path.join(cgroupPath, 'cpu.pressure'))),
      memory: parsePressure(readFileIfExists(path.join(cgroupPath, 'memory.pressure'))),
      io: parsePressure(readFileIfExists(path.join(cgroupPath, 'io.pressure'))),
    },
  };
}

/* ------------------------------------------------------------------------- */
/* resources                                                                 */
/* ------------------------------------------------------------------------- */

function takeResourceSample({ platform, elapsed, previous }) {
  const hostCpu = readHostCpu();
  const memory = readHostMemory();
  const disk = readDiskCounters();
  let hostCpuPct = null;
  let diskDelta = { read_bytes: 0, write_bytes: 0 };
  if (previous) {
    const dTotal = hostCpu.total - previous.hostCpu.total;
    const dIdle = hostCpu.idle - previous.hostCpu.idle;
    if (dTotal > 0) hostCpuPct = 100 * (1 - dIdle / dTotal);
    diskDelta = {
      read_bytes: disk.read_bytes - previous.disk.read_bytes,
      write_bytes: disk.write_bytes - previous.disk.write_bytes,
    };
  }
  return {
    sample: {
      ts: new Date().toISOString(),
      elapsed_s: elapsed,
      host: {
        cpu_pct: hostCpuPct,
        memory_used_bytes: memory.used,
        memory_pct: memory.pct,
        disk_read_bytes_delta: diskDelta.read_bytes,
        disk_write_bytes_delta: diskDelta.write_bytes,
        pressure: {
          cpu: parsePressure(readFileIfExists('/proc/pressure/cpu')),
          memory: parsePressure(readFileIfExists('/proc/pressure/memory')),
          io: parsePressure(readFileIfExists('/proc/pressure/io')),
        },
      },
      sut: readCgroupSnapshot(sutCgroupPath(platform)),
      generator: readCgroupSnapshot(generatorCgroupPath()),
    },
    counters: { hostCpu, disk },
  };
}

function summarizeResources(samples) {
  const sutCpuPct = [];
  const genCpuPct = [];
  const memBytes = [];
  const memPct = [];
  const throttledPct = [];
  let oomKills = 0;
  let ioRead = 0;
  let ioWrite = 0;

  for (let i = 1; i < samples.length; i += 1) {
    const prev = samples[i - 1];
    const cur = samples[i];
    const dt = (Date.parse(cur.ts) - Date.parse(prev.ts)) / 1000;
    if (!(dt > 0)) continue;
    const sutUsage = cur.sut.cpu_usage_usec - prev.sut.cpu_usage_usec;
    const genUsage = cur.generator.cpu_usage_usec - prev.generator.cpu_usage_usec;
    // Normalize against the configured quota, never a hardcoded core count.
    const sutCpus = Number(process.env.BENCH_SUT_CPUS || 4);
    const genCpus = Number(process.env.BENCH_GENERATOR_CPUS || 2);
    sutCpuPct.push((sutUsage / 1e6 / dt / sutCpus) * 100);
    genCpuPct.push((genUsage / 1e6 / dt / genCpus) * 100);
    const dPeriods = cur.sut.nr_periods - prev.sut.nr_periods;
    const dThrottled = cur.sut.nr_throttled - prev.sut.nr_throttled;
    if (dPeriods > 0) throttledPct.push((dThrottled / dPeriods) * 100);
    ioRead += cur.sut.io.rbytes - prev.sut.io.rbytes;
    ioWrite += cur.sut.io.wbytes - prev.sut.io.wbytes;
  }
  for (const sample of samples) {
    if (sample.sut.memory.current) {
      memBytes.push(sample.sut.memory.current);
      if (sample.sut.memory.max > 0) memPct.push((sample.sut.memory.current / sample.sut.memory.max) * 100);
    }
    oomKills = Math.max(oomKills, sample.sut.memory.oom_kill || 0);
  }
  return {
    samples: samples.length,
    duration_s: samples.length > 1 ? samples[samples.length - 1].elapsed_s : 0,
    sut_cpu_pct_of_limit: bench.summarize(sutCpuPct),
    generator_cpu_pct_of_limit: bench.summarize(genCpuPct),
    sut_memory_bytes: bench.summarize(memBytes),
    sut_memory_pct_of_limit: bench.summarize(memPct),
    sut_throttled_period_pct: bench.summarize(throttledPct),
    sut_oom_kills: oomKills,
    sut_io_read_bytes: ioRead,
    sut_io_write_bytes: ioWrite,
    host_cpu_pct: bench.summarize(samples.map((s) => s.host.cpu_pct).filter((v) => v !== null)),
    host_memory_pct: bench.summarize(samples.map((s) => s.host.memory_pct).filter((v) => v !== null)),
  };
}

async function cmdResources(opts) {
  const runDir = path.resolve(opts['run-dir']);
  const platform = opts.platform;
  if (!platform) throw new Error('--platform is required');
  const interval = Number(val(opts, 'interval', 1));
  const once = flag(opts, 'once');
  const duration = Number(val(opts, 'duration', once ? 0 : 300));
  const outFile = path.join(runDir, 'resources.jsonl');

  if (flag(opts, 'dry-run')) {
    process.stdout.write(
      `[dry-run] sample ${once ? 'once' : `every ${interval}s for ${duration}s`} from ` +
        `${sutCgroupPath(platform)} and ${generatorCgroupPath()} ` +
        `-> ${outFile}\n`,
    );
    return;
  }
  bench.ensureDir(runDir);
  const samples = [];
  let previous = null;
  let stop = false;
  process.on('SIGINT', () => { stop = true; });
  process.on('SIGTERM', () => { stop = true; });
  const startedAt = Date.now();
  do {
    const elapsed = Math.round((Date.now() - startedAt) / 1000);
    const { sample, counters } = takeResourceSample({ platform, elapsed, previous });
    previous = counters;
    samples.push(sample);
    appendJsonl(outFile, sample);
    if (once || elapsed >= duration || stop) break;
    await sleep(interval * 1000);
  } while (!stop);
  const summary = summarizeResources(samples);
  bench.writeJson(path.join(runDir, 'resources-summary.json'), summary);
  process.stderr.write(`[bench] resources: ${samples.length} sample(s) -> ${outFile}\n`);
}

/* ------------------------------------------------------------------------- */
/* containers                                                                */
/* ------------------------------------------------------------------------- */

function projectContainers(platform) {
  const res = spawnSync(
    'docker',
    ['ps', '--filter', `label=com.docker.compose.project=bench-${platform}`, '--format', '{{.Names}}'],
    { encoding: 'utf8', timeout: 20000 },
  );
  if (res.status !== 0) return [];
  return res.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
}

function parseStatsLine(line) {
  const [name, cpu, memUsage, memPct, netIo, blockIo, pids] = line.split('\t');
  const memMatch = /^([\d.]+)\s*([KMG]i?B)\s*\/\s*([\d.]+)\s*([KMG]i?B)/.exec(memUsage || '');
  const units = { B: 1, KB: 1e3, KiB: 1024, MB: 1e6, MiB: 1024 ** 2, GB: 1e9, GiB: 1024 ** 3 };
  return {
    name,
    cpu_pct: Number.parseFloat(cpu) || 0,
    mem_used_bytes: memMatch ? Number(memMatch[1]) * (units[memMatch[2]] || 1) : null,
    mem_limit_bytes: memMatch ? Number(memMatch[3]) * (units[memMatch[4]] || 1) : null,
    mem_pct: Number.parseFloat(memPct) || 0,
    net_io: netIo || null,
    block_io: blockIo || null,
    pids: Number.parseInt(pids, 10) || 0,
  };
}

async function cmdContainers(opts) {
  const runDir = path.resolve(opts['run-dir']);
  const platform = opts.platform;
  if (!platform) throw new Error('--platform is required');
  const names = projectContainers(platform);
  const samples = flag(opts, 'once') ? 1 : Number(val(opts, 'samples', 1));
  const interval = Number(val(opts, 'interval', 5));
  const outFile = path.join(runDir, 'containers.jsonl');

  if (flag(opts, 'dry-run')) {
    process.stdout.write(
      `[dry-run] docker stats --no-stream --format '<template>' ${names.join(' ') || `<containers of bench-${platform}>`} -> ${outFile}\n`,
    );
    return;
  }
  bench.ensureDir(runDir);
  if (!names.length) {
    process.stderr.write(`[bench] containers: no running containers for bench-${platform}\n`);
    return;
  }
  for (let i = 0; i < samples; i += 1) {
    if (i) await sleep(interval * 1000);
    const res = spawnSync(
      'docker',
      ['stats', '--no-stream', '--format',
        '{{.Name}}\t{{.CPUPerc}}\t{{.MemUsage}}\t{{.MemPerc}}\t{{.NetIO}}\t{{.BlockIO}}\t{{.PIDs}}',
        ...names],
      { encoding: 'utf8', timeout: 30000 },
    );
    if (res.status !== 0) {
      process.stderr.write(`[bench] containers: docker stats failed (${String(res.stderr).trim()})\n`);
      return;
    }
    const ts = new Date().toISOString();
    for (const line of res.stdout.split(/\r?\n/).filter(Boolean)) {
      appendJsonl(outFile, { ts, ...parseStatsLine(line) });
    }
  }
  process.stderr.write(`[bench] containers: wrote ${outFile}\n`);
}

/* ------------------------------------------------------------------------- */
/* redis                                                                     */
/* ------------------------------------------------------------------------- */

/** `redis-cli INFO all` -> flat field map, values numeric when possible. */
function parseRedisInfo(text) {
  const info = {};
  for (const raw of String(text || '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const split = line.indexOf(':');
    if (split < 0) continue;
    const key = line.slice(0, split).trim();
    const rawValue = line.slice(split + 1).trim();
    if (!key) continue;
    const value = Number(rawValue);
    info[key] = rawValue !== '' && Number.isFinite(value) ? value : rawValue;
  }
  return info;
}

/** `redis-cli MEMORY STATS` -> key/value pairs, one key per two lines. */
function parseRedisMemoryStats(text) {
  const lines = String(text || '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const stats = {};
  for (let i = 0; i + 1 < lines.length; i += 2) {
    const value = Number(lines[i + 1]);
    stats[lines[i]] = Number.isFinite(value) ? value : lines[i + 1];
  }
  return stats;
}

/**
 * `redis-cli --raw SLOWLOG GET N` -> entries. Raw output is: id, timestamp,
 * duration, argc, then argc argument lines per entry.
 */
function parseRedisSlowlog(text) {
  const lines = String(text || '').split(/\r?\n/);
  const entries = [];
  let i = 0;
  while (i + 3 < lines.length) {
    while (i < lines.length && lines[i].trim() === '') i += 1;
    if (i + 3 >= lines.length) break;
    const id = Number(lines[i]);
    const timestamp = Number(lines[i + 1]);
    const durationUs = Number(lines[i + 2]);
    const argc = Number(lines[i + 3]);
    if (![id, timestamp, durationUs, argc].every(Number.isFinite) || argc < 0) break;
    const args = lines.slice(i + 4, i + 4 + argc);
    entries.push({ id, timestamp, duration_us: durationUs, argc, args });
    i += 4 + argc;
  }
  return entries;
}

/** `redis-cli CLIENT LIST` -> one object per client line. */
function parseRedisClientList(text) {
  return String(text || '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean).map((line) => {
    const client = {};
    for (const token of line.split(/\s+/)) {
      const split = token.indexOf('=');
      if (split > 0) client[token.slice(0, split)] = token.slice(split + 1);
    }
    return client;
  });
}

/** `redis-cli LATENCY LATEST` -> event rows (event, timestamp, latency, max). */
function parseRedisLatency(text) {
  const events = [];
  for (const line of String(text || '').split(/\r?\n/)) {
    const fields = line.trim().split(/\s+/);
    if (fields.length < 4) continue;
    const [event, timestamp, latency, max] = fields;
    if (![timestamp, latency, max].every((value) => Number.isFinite(Number(value)))) continue;
    events.push({
      event,
      timestamp: Number(timestamp),
      latency_ms: Number(latency),
      max_ms: Number(max),
    });
  }
  return events;
}

function redisSummary(info, memoryStats, slowlog, clients, latency) {
  const num = (value) => {
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  };
  const hits = num(info.keyspace_hits);
  const misses = num(info.keyspace_misses);
  const used = num(info.used_memory);
  const maxmemory = num(info.maxmemory);
  return {
    used_memory_bytes: used,
    used_memory_human: info.used_memory_human || null,
    maxmemory_bytes: maxmemory,
    maxmemory_human: info.maxmemory_human || null,
    memory_pct: used !== null && maxmemory ? (used / maxmemory) * 100 : null,
    keyspace_hits: hits,
    keyspace_misses: misses,
    hit_rate: hits !== null && misses !== null && hits + misses > 0 ? hits / (hits + misses) : null,
    evicted_keys: num(info.evicted_keys),
    expired_keys: num(info.expired_keys),
    instantaneous_ops_per_sec: num(info.instantaneous_ops_per_sec),
    connected_clients: num(info.connected_clients),
    blocked_clients: num(info.blocked_clients),
    rejected_connections: num(info.rejected_connections),
    total_commands_processed: num(info.total_commands_processed),
    slowlog_entries: slowlog.length,
    client_list_entries: clients.length,
    latency_events: latency.length,
    memory_stats_keys: Object.keys(memoryStats).length,
  };
}

async function cmdRedis(opts) {
  const runDir = path.resolve(opts['run-dir']);
  const platform = opts.platform;
  const outFile = path.join(runDir, 'redis.json');
  const container = findContainerByService(platform, 'redis');

  if (flag(opts, 'dry-run')) {
    const target = container || `<redis container of bench-${platform}>`;
    process.stdout.write(`[dry-run] docker exec ${target} redis-cli INFO all -> ${outFile}\n`);
    process.stdout.write(`[dry-run] docker exec ${target} redis-cli MEMORY STATS | SLOWLOG GET 128 --raw | CLIENT LIST | LATENCY LATEST\n`);
    return;
  }
  bench.ensureDir(runDir);
  if (!container) {
    bench.writeJson(outFile, {
      captured_at: new Date().toISOString(),
      platform,
      container: null,
      status: 'N/A',
      reason: `no running redis container in bench-${platform}`,
      summary: null,
    });
    process.stderr.write(`[bench] redis: N/A (no container)\n`);
    return;
  }

  const exec = (args) => spawnSync('docker', ['exec', container, 'redis-cli', ...args], {
    encoding: 'utf8', timeout: 30000, maxBuffer: 16 * 1024 * 1024,
  });
  const capture = (label, args) => {
    const res = exec(args);
    if (res.status !== 0 || res.error) {
      return {
        ok: false,
        text: res.stdout || '',
        reason: String(res.error?.message || res.stderr || res.stdout || `${label} failed`).trim().slice(0, 500),
      };
    }
    return { ok: true, text: res.stdout || '', reason: null };
  };

  const infoRes = capture('INFO', ['INFO', 'all']);
  const memoryRes = capture('MEMORY STATS', ['MEMORY', 'STATS']);
  const slowlogRes = capture('SLOWLOG', ['--raw', 'SLOWLOG', 'GET', '128']);
  const clientsRes = capture('CLIENT LIST', ['CLIENT', 'LIST']);
  const latencyRes = capture('LATENCY LATEST', ['LATENCY', 'LATEST']);

  const info = parseRedisInfo(infoRes.text);
  const memoryStats = parseRedisMemoryStats(memoryRes.text);
  const slowlog = parseRedisSlowlog(slowlogRes.text);
  const clients = parseRedisClientList(clientsRes.text);
  const latency = parseRedisLatency(latencyRes.text);
  const failures = [
    ['INFO', infoRes], ['MEMORY STATS', memoryRes], ['SLOWLOG GET', slowlogRes],
    ['CLIENT LIST', clientsRes], ['LATENCY LATEST', latencyRes],
  ].filter(([, result]) => !result.ok);
  const summary = redisSummary(info, memoryStats, slowlog, clients, latency);
  const result = {
    captured_at: new Date().toISOString(),
    platform,
    container,
    status: !infoRes.ok ? 'error' : failures.length ? 'partial' : 'ok',
    reason: failures.length
      ? failures.map(([label, r]) => `${label}: ${r.reason}`).join('; ').slice(0, 1000)
      : null,
    info,
    memory_stats: memoryStats,
    slowlog,
    clients,
    latency,
    summary,
  };
  bench.writeJson(outFile, result);
  process.stderr.write(
    `[bench] redis: ${result.status}${result.reason ? ` (${result.reason.split(';')[0]})` : ''} -> ${outFile}\n`,
  );
  if (!infoRes.ok) process.exitCode = 1;
}

/* ------------------------------------------------------------------------- */
/* database                                                                  */
/* ------------------------------------------------------------------------- */

function findDbContainer(platform) {
  const res = spawnSync(
    'docker',
    ['ps', '--filter', `label=com.docker.compose.project=bench-${platform}`,
      '--format', '{{.Names}}\t{{.Image}}\t{{.Label "com.docker.compose.service"}}'],
    { encoding: 'utf8', timeout: 20000 },
  );
  if (res.status !== 0) return null;
  for (const line of res.stdout.split(/\r?\n/)) {
    const [name, image = '', service = ''] = line.split('\t');
    if (!name) continue;
    // Match the repository, not the tag: an engine's app tag can be
    // "2.5.2-nginx-mysql", which is not a database.
    const repository = image.split('@')[0].replace(/:[^/:]+$/, '');
    const haystack = `${service} ${repository}`;
    if (/postgres|timescale|cockroach/i.test(haystack)) return { name, engine: 'postgres', image };
    if (/mysql|mariadb|percona/i.test(haystack)) return { name, engine: 'mysql', image };
  }
  return null;
}

function findContainerByService(platform, service) {
  const res = spawnSync(
    'docker',
    ['ps', '--filter', `label=com.docker.compose.project=bench-${platform}`,
      '--filter', `label=com.docker.compose.service=${service}`, '--format', '{{.Names}}'],
    { encoding: 'utf8', timeout: 20000 },
  );
  if (res.status !== 0) return null;
  return res.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)[0] || null;
}

function dockerExecInput(container, shellCommand, input, timeout = 60000) {
  return spawnSync('docker', ['exec', '-i', container, 'sh', '-lc', shellCommand], {
    input,
    encoding: 'utf8',
    timeout,
    maxBuffer: 64 * 1024 * 1024,
  });
}

const POSTGRES_SNAPSHOT_SQL = `
SELECT json_build_object(
  'version', current_setting('server_version'),
  'database', current_database(),
  'size_bytes', pg_database_size(current_database()),
  'db', (SELECT to_jsonb(d) FROM (
          SELECT numbackends, xact_commit, xact_rollback, blks_read, blks_hit,
                 tup_returned, tup_fetched, tup_inserted, tup_updated, tup_deleted,
                 deadlocks, temp_files, temp_bytes, conflicts
          FROM pg_stat_database WHERE datname = current_database()) d),
  'tables', (SELECT coalesce(json_agg(t), '[]'::json) FROM (
          SELECT relname, n_live_tup, n_dead_tup, seq_scan, idx_scan,
                 n_tup_ins, n_tup_upd, n_tup_del
          FROM pg_stat_user_tables ORDER BY relname) t),
  'bgwriter', (SELECT to_jsonb(b) FROM (
          SELECT buffers_clean, maxwritten_clean, buffers_alloc FROM pg_stat_bgwriter) b),
  'wal', (SELECT to_jsonb(w) FROM (
          SELECT wal_records, wal_fpi, wal_bytes FROM pg_stat_wal) w)
);`;

const ORDERS_TABLE_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * BENCH_ORDERS_TABLE is interpolated into SQL, so it is restricted to a plain
 * unqualified identifier. Anything else is rejected before any command runs.
 */
function validateOrdersTable(value) {
  const table = String(value ?? '').trim();
  if (!ORDERS_TABLE_PATTERN.test(table)) {
    throw new Error(
      `invalid BENCH_ORDERS_TABLE ${JSON.stringify(value)}: expected an unqualified identifier matching ${ORDERS_TABLE_PATTERN}`,
    );
  }
  return table;
}

/**
 * Resolve the orders table for the DB collectors.
 *
 * BENCH_ORDERS_TABLE is an explicit operator override. Otherwise the adapter's
 * own oracle binding is used: adapters/<platform>/oracles.json
 * mapping.orders_table (matrix.yaml oracles.platforms is the legacy fallback
 * inside loadOracleConfig). This is the same declaration the correctness
 * oracles use, so the exact DB count can never drift from the table the
 * adapter calls orders.
 */
function resolveOrdersTable(platform, { env = process.env, adapterDir } = {}) {
  const explicit = env.BENCH_ORDERS_TABLE;
  if (explicit !== undefined && String(explicit).trim() !== '') {
    // An explicit override is still validated (and rejected) before any SQL.
    return { table: validateOrdersTable(explicit), source: 'BENCH_ORDERS_TABLE', config: null, reason: null };
  }
  let config = null;
  let configError = null;
  try {
    config = loadOracleConfig({}, platform, adapterDir || bench.adapterDir(platform));
  } catch (error) {
    configError = error.message;
  }
  if (configError) {
    return { table: null, source: null, config: null, reason: `adapter oracle mapping is invalid: ${configError}` };
  }
  const mapped = config && config.mapping ? config.mapping.orders_table : undefined;
  if (mapped === undefined || mapped === null || mapped === '') {
    return {
      table: null,
      source: null,
      config,
      reason: `no orders_table mapping for ${platform} (adapters/${platform}/oracles.json or matrix.yaml) and BENCH_ORDERS_TABLE is unset`,
    };
  }
  try {
    return {
      table: validateOrdersTable(mapped),
      source: config.source || 'adapter oracle mapping',
      config,
      reason: null,
    };
  } catch (error) {
    return { table: null, source: null, config, reason: `adapter orders_table mapping is unusable: ${error.message}` };
  }
}

/**
 * Fallback when no adapter mapping exists: the DB's own table list. Only an
 * unambiguous table whose name ends in order/orders is accepted; zero or
 * several candidates stay N/A instead of guessing.
 */
function deriveOrdersTableFromTables(names) {
  const matches = [...new Set((names || [])
    .map((name) => String(name || '').replace(/^.*\./, ''))
    .filter((name) => /(?:^|_)(?:order|orders)$/i.test(name)))];
  if (matches.length === 1) return { table: matches[0], source: 'db table list', reason: null };
  if (!matches.length) return { table: null, source: null, reason: 'no table ending in order/orders in the DB table list' };
  return { table: null, source: null, reason: `ambiguous orders table in DB table list: ${matches.join(', ')}` };
}

function tableNamesFromSnapshot(snapshot) {
  if (!snapshot || snapshot.status !== 'ok' || !snapshot.data) return [];
  const tables = Array.isArray(snapshot.data.tables) ? snapshot.data.tables : [];
  return tables
    .map((row) => (typeof row === 'string' ? row : row && (row.relname || row.table || row.table_name)))
    .filter(Boolean)
    .map(String);
}

/** Keep the adapter mapping authoritative, else derive from the captured table list. */
function ordersTableForSnapshot(resolved, snapshot) {
  if (resolved && resolved.table) return resolved;
  const derived = deriveOrdersTableFromTables(tableNamesFromSnapshot(snapshot));
  if (derived.table) return { ...resolved, table: derived.table, source: derived.source, reason: null };
  return {
    ...resolved,
    reason: [resolved && resolved.reason, derived.reason].filter(Boolean).join('; '),
  };
}

/**
 * Compatibility views needed to address the orders table.
 *
 * Some adapters map orders_table to a view the oracle collector renders as a
 * CTE (for example WooCommerce's bench_orders over wp_wc_orders). Counting the
 * bare name would fail, so the same views are injected into the count.
 */
function ordersCountViews(resolved, dialect) {
  const config = resolved && resolved.config;
  const table = resolved && resolved.table;
  if (!config || !table) return { cte: '', isView: false, reason: null };
  const isView = Array.isArray(config.views) && config.views.some((view) => view && view.name === table);
  if (!isView) return { cte: '', isView: false, reason: null };
  try {
    return {
      cte: renderOracleViews(config.views, {
        dialect: config.dialect || dialect,
        mapping: config.mapping || {},
        unsupported: config.unsupported || {},
      }),
      isView: true,
      reason: null,
    };
  } catch (error) {
    return { cte: '', isView: true, reason: `could not render adapter views for ${table}: ${error.message}` };
  }
}

/**
 * Exact row count for the orders table. The identifier is validated, then
 * quoted by psql (`:"orders_table"`); existence and SELECT privilege are
 * checked first so a missing/unreadable table returns null plus a reason
 * instead of aborting the whole db snapshot. `assumeExists` is for a mapped
 * compatibility view: the CTE defines it, so there is no catalog entry to
 * probe.
 */
function buildOrdersCountSql(table, { cte = '', assumeExists = false } = {}) {
  const name = validateOrdersTable(table);
  const countSql = injectOracleViews(cte, 'SELECT count(*) AS order_count FROM :"orders_table"');
  if (assumeExists) {
    return [
      `\\set orders_table ${name}`,
      `${countSql} \\gset`,
      "SELECT json_build_object('order_count', :order_count);",
    ].join('\n');
  }
  return [
    `\\set orders_table ${name}`,
    "SELECT to_regclass(quote_ident(:'orders_table')) IS NOT NULL AS has_orders \\gset",
    '\\if :has_orders',
    "SELECT has_table_privilege(quote_ident(:'orders_table'), 'SELECT') AS can_orders \\gset",
    '\\if :can_orders',
    `${countSql} \\gset`,
    "SELECT json_build_object('order_count', :order_count);",
    '\\else',
    "SELECT json_build_object('order_count', NULL, 'order_count_reason', format('no SELECT privilege on table %I', :'orders_table'));",
    '\\endif',
    '\\else',
    "SELECT json_build_object('order_count', NULL, 'order_count_reason', format('table %I not found', :'orders_table'));",
    '\\endif',
  ].join('\n');
}

/** MySQL metadata probe: does the mapped table/view exist in this database? */
function buildMySqlOrdersExistsSql(table) {
  const name = validateOrdersTable(table);
  // The identifier is restricted to [A-Za-z_][A-Za-z0-9_]*, so it is safe
  // inside the string literal.
  return `SELECT COUNT(*) FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = '${name}';`;
}

function buildMySqlOrdersCountSql(table, { cte = '' } = {}) {
  const name = validateOrdersTable(table);
  return injectOracleViews(cte, `SELECT COUNT(*) FROM \`${name}\`;`);
}

/** First bare integer line from `mysql -N -B` output. */
function parseMySqlScalar(text) {
  for (const line of String(text || '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (/^-?\d+$/.test(trimmed)) return Number(trimmed);
  }
  return null;
}

function mysqlFailureReason(res, fallback) {
  const stderr = String((res && res.stderr) || '')
    .split(/\r?\n/)
    .filter((line) => line.trim() && !/Using a password on the command line interface can be insecure/i.test(line))
    .join('\n')
    .trim();
  return (stderr || (res && res.error && res.error.message) || fallback).slice(0, 500);
}

function parseOrdersCountOutput(text) {
  for (const line of String(text || '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
      if (!Object.prototype.hasOwnProperty.call(parsed, 'order_count')) continue;
      if (parsed.order_count === null || parsed.order_count === undefined) {
        return {
          order_count: null,
          order_count_reason: parsed.order_count_reason || 'order count unavailable',
        };
      }
      const count = Number(parsed.order_count);
      return {
        order_count: Number.isInteger(count) && count >= 0 ? count : null,
        order_count_reason: Number.isInteger(count) && count >= 0 ? null : 'order count was not a non-negative integer',
      };
    } catch { /* not a complete JSON line; keep looking */ }
  }
  return { order_count: null, order_count_reason: 'order-count query returned no JSON' };
}

/**
 * Record the exact orders evidence on an ok snapshot. A mapped compatibility
 * view is counted through its adapter CTE, a mapped real table directly, and
 * with no mapping at all the captured table list may name one unambiguous
 * orders table. Whenever a count cannot be produced, order_count_reason says
 * exactly which of those steps failed.
 */
function attachOrdersEvidence(snapshot, resolved, { engine, countOrders } = {}) {
  if (!snapshot || snapshot.status !== 'ok' || !snapshot.data || typeof snapshot.data !== 'object') return;
  const orders = ordersTableForSnapshot(resolved, snapshot);
  const views = ordersCountViews(orders, engine);
  snapshot.data.orders_table = orders.table || null;
  snapshot.data.orders_table_source = orders.source || null;
  if (!orders.table) {
    snapshot.data.order_count = null;
    snapshot.data.order_count_reason = orders.reason || 'orders table unavailable';
    return;
  }
  if (views.reason) {
    snapshot.data.order_count = null;
    snapshot.data.order_count_reason = views.reason;
    return;
  }
  let counted = null;
  try {
    counted = countOrders ? countOrders(orders.table, views) : null;
  } catch (error) {
    counted = { order_count: null, order_count_reason: error.message };
  }
  const count = counted && counted.order_count;
  snapshot.data.order_count = Number.isInteger(count) && count >= 0 ? count : null;
  if (snapshot.data.order_count === null) {
    snapshot.data.order_count_reason = (counted && counted.order_count_reason) || 'order count unavailable';
  }
}

async function cmdDb(opts) {
  const runDir = path.resolve(opts['run-dir']);
  const platform = opts.platform;
  const label = opts.label;
  if (!platform || !['before', 'after'].includes(label)) {
    throw new Error('--platform and --label before|after are required');
  }
  const orders = resolveOrdersTable(platform);
  const target = findDbContainer(platform);
  const outFile = path.join(runDir, `db-${label}.json`);
  const mysqlShell = 'mysql -N -B -u"$MYSQL_USER" -p"$MYSQL_PASSWORD" "$MYSQL_DATABASE"';
  if (flag(opts, 'dry-run')) {
    const shape = target
      ? (target.engine === 'postgres'
        ? `docker exec -i ${target.name} sh -lc 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -X -q -A -t -f -' < postgres-snapshot.sql`
        : `docker exec -i ${target.name} sh -lc 'mysql -N -B -u"$MYSQL_USER" -p"$MYSQL_PASSWORD" "$MYSQL_DATABASE"' < mysql-snapshot.sql`)
      : 'no database container found -> N/A';
    process.stdout.write(`[dry-run] ${shape} -> ${outFile}\n`);
    process.stdout.write(
      `[dry-run] exact orders count from ${orders.table || '<no orders table mapping>'}`
        + `${orders.source ? ` (${orders.source})` : ''}${orders.reason ? ` [${orders.reason}]` : ''} -> ${outFile}\n`,
    );
    return;
  }
  bench.ensureDir(runDir);
  const snapshot = {
    label,
    captured_at: new Date().toISOString(),
    engine: target?.engine || null,
    container: target?.name || null,
    status: 'ok',
    data: null,
    reason: null,
  };

  if (!target) {
    snapshot.status = 'N/A';
    snapshot.reason = `no PostgreSQL/MySQL container found in bench-${platform}`;
    bench.writeJson(outFile, snapshot);
    process.stderr.write(`[bench] db ${label}: N/A (${snapshot.reason})\n`);
    return;
  }

  if (target.engine === 'postgres') {
    const res = dockerExecInput(
      target.name,
      'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -X -q -A -t -v ON_ERROR_STOP=1 -f -',
      POSTGRES_SNAPSHOT_SQL,
    );
    if (res.status !== 0) {
      snapshot.status = 'error';
      snapshot.reason = String(res.stderr || res.error?.message || 'psql failed').slice(0, 2000);
    } else {
      try {
        snapshot.data = JSON.parse(res.stdout.trim());
      } catch (error) {
        snapshot.status = 'error';
        snapshot.reason = `could not parse psql JSON: ${error.message}`;
      }
    }
    attachOrdersEvidence(snapshot, orders, {
      engine: 'postgres',
      countOrders: (table, views) => {
        const countRes = dockerExecInput(
          target.name,
          'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -X -q -A -t -v ON_ERROR_STOP=0 -f -',
          buildOrdersCountSql(table, { cte: views.cte, assumeExists: views.isView }),
        );
        const counted = parseOrdersCountOutput(countRes.stdout);
        if (counted.order_count === null && countRes.status !== 0) {
          const stderr = String(countRes.stderr || countRes.error?.message || '').trim();
          if (stderr) counted.order_count_reason = stderr.slice(0, 500);
        }
        return counted;
      },
    });
  } else {
    const status = dockerExecInput(target.name, mysqlShell, 'SHOW GLOBAL STATUS;');
    const variables = dockerExecInput(target.name, mysqlShell, 'SHOW GLOBAL VARIABLES;');
    const tables = dockerExecInput(
      target.name,
      mysqlShell,
      'SELECT table_name, table_rows, data_length, index_length FROM information_schema.tables WHERE table_schema = DATABASE() ORDER BY table_name;',
    );
    if (status.status !== 0) {
      snapshot.status = 'error';
      snapshot.reason = String(status.stderr || status.error?.message || 'mysql failed').slice(0, 2000);
    } else {
      const wanted = new Set([
        'Questions', 'Queries', 'Com_select', 'Com_insert', 'Com_update', 'Com_delete',
        'Innodb_rows_read', 'Innodb_rows_inserted', 'Innodb_rows_updated', 'Innodb_rows_deleted',
        'Innodb_buffer_pool_read_requests', 'Innodb_buffer_pool_reads', 'Innodb_deadlocks',
        'Slow_queries', 'Threads_connected', 'Threads_running', 'Uptime', 'Table_locks_waited',
        'Com_commit', 'Com_rollback',
      ]);
      const allStatus = parseMySqlStatus(status.stdout);
      const filtered = Object.fromEntries(Object.entries(allStatus).filter(([k]) => wanted.has(k)));
      snapshot.data = {
        status: filtered,
        variables: Object.fromEntries(
          Object.entries(parseMySqlStatus(variables.stdout)).filter(([k]) => [
            'version', 'innodb_buffer_pool_size', 'max_connections',
            'innodb_flush_log_at_trx_commit', 'sync_binlog',
          ].includes(k)),
        ),
        tables: tables.stdout
          ? tables.stdout.split(/\r?\n/).filter(Boolean).map((line) => {
            const [name, rows, dataLength, indexLength] = line.split('\t');
            return { table: name, rows: Number(rows), data_length: Number(dataLength), index_length: Number(indexLength) };
          })
          : [],
      };
    }
    attachOrdersEvidence(snapshot, orders, {
      engine: 'mysql',
      countOrders: (table, views) => {
        if (!views.isView) {
          const existsRes = dockerExecInput(target.name, mysqlShell, buildMySqlOrdersExistsSql(table));
          const found = parseMySqlScalar(existsRes.stdout);
          if (existsRes.status !== 0) {
            return { order_count: null, order_count_reason: mysqlFailureReason(existsRes, 'orders table existence check failed') };
          }
          if (!(found > 0)) {
            return { order_count: null, order_count_reason: `table \`${table}\` not found in ${target.name}` };
          }
        }
        const countRes = dockerExecInput(target.name, mysqlShell, buildMySqlOrdersCountSql(table, { cte: views.cte }));
        const count = parseMySqlScalar(countRes.stdout);
        if (countRes.status !== 0 || count === null) {
          return { order_count: null, order_count_reason: mysqlFailureReason(countRes, 'order-count query returned no count') };
        }
        return { order_count: count, order_count_reason: null };
      },
    });
  }

  bench.writeJson(outFile, snapshot);
  process.stderr.write(`[bench] db ${label}: ${snapshot.status} (${target.engine}) -> ${outFile}\n`);
}

function parseMySqlStatus(text) {
  const out = {};
  for (const line of String(text || '').split(/\r?\n/)) {
    const [key, value] = line.split('\t');
    if (!key) continue;
    out[key] = Number.isFinite(Number(value)) ? Number(value) : value;
  }
  return out;
}

/* ------------------------------------------------------------------------- */
/* optional PostgreSQL capacity evidence (pg_stat_statements)                */
/* ------------------------------------------------------------------------- */

function pgStatEnabled(env = process.env) {
  return /^(1|true|yes|on)$/i.test(String(env.BENCH_PG_STAT_STATEMENTS || '').trim());
}

// Sections runner/sql/pg-capacity.sql is expected to produce. `required`
// marks evidence a capacity verdict can read: a missing one must be visible as
// N/A, not silently absent. checkpointer/wal are optional (older servers).
const PG_CAPACITY_SECTIONS = {
  statements: { empty: [], required: true },
  statements_summary: { empty: null, required: false },
  database: { empty: null, required: true },
  cache: { empty: null, required: true },
  connections: { empty: null, required: true },
  wait_events: { empty: [], required: true },
  locks: { empty: [], required: true },
  bgwriter: { empty: null, required: true },
  checkpointer: { empty: null, required: false },
  wal: { empty: null, required: false },
};

/**
 * Incremental brace/string scanner. It lets the collector tell a complete
 * JSON value from a psql-wrapped continuation line without being fooled by
 * braces inside query text.
 */
function scanJsonChunk(state, chunk) {
  for (const ch of chunk) {
    if (state.inString) {
      if (state.escape) state.escape = false;
      else if (ch === '\\') state.escape = true;
      else if (ch === '"') state.inString = false;
    } else if (ch === '"') {
      state.inString = true;
    } else if (ch === '{' || ch === '[') {
      state.depth += 1;
    } else if (ch === '}' || ch === ']') {
      state.depth -= 1;
    }
  }
  return state;
}

/**
 * Merge the JSON objects emitted by runner/sql/pg-capacity.sql.
 *
 * psql may wrap a long value (notably json_agg arrays) over several lines, so
 * a section is accumulated until braces balance, then parsed. Non-JSON lines
 * (psql notices, errors) are ignored; an unparsable complete value is kept as
 * a bounded parse error instead of failing the whole capture or swallowing
 * the sections that follow it.
 */
function parsePgCapacityOutput(text) {
  const sections = {};
  const parseErrors = [];
  let buffer = '';
  let state = { depth: 0, inString: false, escape: false };

  const flush = () => {
    if (!buffer) return;
    try {
      const parsed = JSON.parse(buffer);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        Object.assign(sections, parsed);
      } else {
        parseErrors.push(buffer.slice(0, 200));
      }
    } catch {
      parseErrors.push(buffer.slice(0, 200));
    }
    buffer = '';
    state = { depth: 0, inString: false, escape: false };
  };

  for (const raw of String(text || '').split(/\r?\n/)) {
    const trimmed = raw.trim();
    if (!buffer) {
      if (!trimmed.startsWith('{')) continue;
      // Drop indentation but keep the rest of the line verbatim: it may end
      // inside a string where trailing spaces are significant.
      buffer = raw.trimStart();
      scanJsonChunk(state, buffer);
    } else {
      // A wrap is only a line break: drop it inside a string (where it would
      // change the value), keep it as JSON whitespace everywhere else.
      const continuation = state.inString ? raw : `\n${raw}`;
      buffer += continuation;
      scanJsonChunk(state, continuation);
    }
    if (state.depth === 0 && !state.inString) flush();
  }
  flush();
  return { sections, parseErrors };
}

function pgCapacityNaReason(name, stderr) {
  const text = String(stderr || '');
  if (/must be loaded via shared_preload_libraries/i.test(text)) {
    return 'pg_stat_statements is installed but not preloaded (shared_preload_libraries)';
  }
  if (/permission denied/i.test(text)) return 'permission denied; see warnings';
  if (name.startsWith('statements')) return 'pg_stat_statements unavailable or returned no section';
  if (name === 'checkpointer') return 'pg_stat_checkpointer is not available on this server';
  if (name === 'wal') return 'pg_stat_wal is not available on this server';
  return 'section not returned by pg-capacity.sql; see warnings';
}

/**
 * Make every expected section explicit. Existing data (and explicit
 * <name>_status/<name>_reason markers written by the SQL) is preserved; a
 * missing section becomes an empty value plus N/A and a reason.
 */
function ensurePgCapacitySections(sections, { stderr = '' } = {}) {
  const out = sections && typeof sections === 'object' ? sections : {};
  const missing = [];
  for (const [name, spec] of Object.entries(PG_CAPACITY_SECTIONS)) {
    if (Object.prototype.hasOwnProperty.call(out, name)) continue;
    missing.push(name);
    out[name] = spec.empty;
    if (!out[`${name}_status`]) out[`${name}_status`] = 'N/A';
    if (!out[`${name}_reason`]) out[`${name}_reason`] = pgCapacityNaReason(name, stderr);
  }
  const naSections = Object.keys(PG_CAPACITY_SECTIONS)
    .filter((name) => out[`${name}_status`] === 'N/A');
  return { sections: out, missing, naSections };
}

async function cmdPgStat(opts) {
  const runDir = path.resolve(opts['run-dir']);
  const platform = opts.platform;
  if (!platform) throw new Error('--platform is required');
  const outFile = path.join(runDir, 'pg-capacity.json');
  if (!pgStatEnabled() && !flag(opts, 'force')) {
    process.stderr.write('[bench] pg-stat: disabled (set BENCH_PG_STAT_STATEMENTS=1)\n');
    return;
  }
  const target = findDbContainer(platform);
  if (flag(opts, 'dry-run')) {
    process.stdout.write(
      `[dry-run] ${target && target.engine === 'postgres'
        ? `docker exec -i ${target.name} sh -lc 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -X -q -A -t -f -' < runner/sql/pg-capacity.sql`
        : 'no PostgreSQL container found -> N/A'} -> ${outFile}\n`,
    );
    return;
  }
  bench.ensureDir(runDir);
  const evidence = {
    captured_at: new Date().toISOString(),
    platform,
    engine: target?.engine || null,
    container: target?.name || null,
    status: 'ok',
    enabled: true,
    sections: {},
    parse_errors: [],
    reason: null,
  };
  if (!target) {
    evidence.status = 'N/A';
    evidence.reason = `no PostgreSQL/MySQL container found in bench-${platform}`;
  } else if (target.engine !== 'postgres') {
    evidence.status = 'N/A';
    evidence.reason = `pg-stat is PostgreSQL-only; ${platform} runs ${target.engine}`;
  } else {
    const sql = fs.readFileSync(PG_CAPACITY_SQL_FILE, 'utf8');
    const res = dockerExecInput(
      target.name,
      'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -X -q -A -t -v ON_ERROR_STOP=0 -f -',
      sql,
      120000,
    );
    const parsed = parsePgCapacityOutput(res.stdout);
    const normalized = ensurePgCapacitySections(parsed.sections, { stderr: res.stderr });
    evidence.sections = normalized.sections;
    evidence.parse_errors = parsed.parseErrors;
    evidence.na_sections = normalized.naSections;
    evidence.missing_sections = normalized.missing;
    if (res.stderr && String(res.stderr).trim()) {
      // Missing extension/views/privileges are reported, never hidden, but do
      // not fail the rest of the capture (psql runs with ON_ERROR_STOP=0).
      evidence.warnings = String(res.stderr).trim().split(/\r?\n/).slice(0, 20);
    }
    if (res.status !== 0) {
      evidence.status = 'error';
      evidence.reason = String(res.stderr || res.error?.message || 'psql failed').slice(0, 2000);
    } else if (!Object.keys(parsed.sections).length) {
      evidence.status = 'partial';
      evidence.reason = 'no JSON sections returned; is pg_stat_statements created and preloaded?';
    } else if (parsed.parseErrors.length) {
      evidence.status = 'partial';
      evidence.reason = `${parsed.parseErrors.length} JSON section(s) could not be parsed`;
    } else if (normalized.naSections.some((name) => PG_CAPACITY_SECTIONS[name]?.required)) {
      // Optional sections (checkpointer/wal on older servers) may be N/A
      // without degrading the capture; required evidence may not.
      evidence.status = 'partial';
      evidence.reason = `sections reported N/A: ${normalized.naSections.join(', ')}`;
    }
  }
  bench.writeJson(outFile, evidence);
  process.stderr.write(`[bench] pg-stat: ${evidence.status}${evidence.reason ? ` (${evidence.reason.split('\n')[0]})` : ''} -> ${outFile}\n`);
}

/* ------------------------------------------------------------------------- */
/* nginx logs                                                                */
/* ------------------------------------------------------------------------- */

function parseNginxStatuses(text) {
  const counts = {};
  const dispatchIds = new Set();
  let dispatchLines = 0;
  let errors = 0;
  for (const line of String(text || '').split(/\r?\n/)) {
    if (!line.trim()) continue;
    // combined access log: ... "GET / HTTP/1.1" 200 612 ...
    const match = /"\s+(\d{3})\s+(\d+|-)/.exec(line);
    if (match) {
      counts[match[1]] = (counts[match[1]] || 0) + 1;
      // did=$http_x_bench_dispatch_id; Nginx logs "-" when the header is absent.
      const dispatch = /\bdid=(\S+)/.exec(line);
      if (dispatch && dispatch[1] !== '-' && dispatch[1] !== '') {
        dispatchLines += 1;
        dispatchIds.add(dispatch[1]);
      }
    } else if (/\[(error|crit|alert|emerg)\]/.test(line)) {
      errors += 1;
    }
  }
  const total = Object.values(counts).reduce((a, b) => a + b, 0);
  const fiveXx = Object.entries(counts).filter(([code]) => code.startsWith('5')).reduce((a, [, n]) => a + n, 0);
  return {
    status_counts: counts,
    requests: total,
    // No access-log lines is no evidence of zero 5xx. Only a non-empty log can
    // establish a clean 5xx count; otherwise the sentinel is N/A (-1).
    five_xx: total > 0 ? fiveXx : NA,
    five_xx_rate: total > 0 ? fiveXx / total : NA,
    error_lines: errors,
    dispatch_lines: dispatchLines,
    unique_dispatch_ids: dispatchIds.size,
    requests_without_dispatch_id: total - dispatchLines,
    dispatch_header_present: dispatchLines > 0,
  };
}

/**
 * `docker logs` argv for one container. tail may be a non-negative line count
 * or "all"; since scopes the output to the run window. Exported so the
 * log-capture arguments are testable without Docker.
 */
function buildDockerLogArgs(container, { tail = 'all', since = null, timestamps = true } = {}) {
  if (!container) throw new Error('buildDockerLogArgs needs a container name');
  const tailText = String(tail);
  if (tailText !== 'all' && !/^\d+$/.test(tailText)) {
    throw new Error(`invalid log tail ${JSON.stringify(tail)} (expected a line count or "all")`);
  }
  const args = ['logs', '--tail', tailText];
  if (since) args.push('--since', String(since));
  if (timestamps) args.push('--timestamps');
  args.push(container);
  return args;
}

/**
 * Keep at most maxBytes of the tail of a log. maxBytes <= 0 means unlimited.
 * Returns the byte length of the original text so truncation is visible.
 */
function boundLogText(text, maxBytes) {
  const value = String(text || '');
  const bytes = Buffer.byteLength(value);
  if (!(maxBytes > 0) || bytes <= maxBytes) return { text: value, bytes, truncated: false };
  return { text: value.slice(-maxBytes), bytes, truncated: true };
}

function runSince(runDir) {
  try {
    const config = JSON.parse(fs.readFileSync(path.join(runDir, 'config.json'), 'utf8'));
    return config.created_at || null;
  } catch {
    return null;
  }
}

async function cmdNginx(opts) {
  const runDir = path.resolve(opts['run-dir']);
  const platform = opts.platform;
  const tail = String(val(opts, 'tail', 'all'));
  const maxBytes = Number(val(opts, 'max-bytes', 5 * 1024 * 1024));
  if (!Number.isFinite(maxBytes) || maxBytes < 0) throw new Error('--max-bytes must be a number >= 0 (0 = unlimited)');
  const container = findContainerByService(platform, 'nginx');
  // Scope bounded logs to this run. A long-lived Nginx container accumulates
  // earlier runs (and deploy-time 502s), which would otherwise be attributed
  // to the current measurement.
  const since = val(opts, 'since', null) || runSince(runDir);
  if (flag(opts, 'dry-run')) {
    process.stdout.write(`[dry-run] docker logs --tail ${tail}${since ? ` --since ${since}` : ''} --timestamps ${container || `<nginx container of bench-${platform}>`} -> ${path.join(runDir, 'nginx.log')} (max-bytes ${maxBytes || 'unlimited'})\n`);
    return;
  }
  bench.ensureDir(runDir);
  const logFile = path.join(runDir, 'nginx.log');
  if (!container) {
    fs.writeFileSync(logFile, `# no nginx container running for bench-${platform}\n`);
    bench.writeJson(path.join(runDir, 'nginx-summary.json'), { status: 'N/A', reason: 'no nginx container' });
    process.stderr.write(`[bench] nginx: N/A (no container)\n`);
    return;
  }
  const res = spawnSync('docker', buildDockerLogArgs(container, { tail, since }), {
    encoding: 'utf8', timeout: 120000, maxBuffer: 256 * 1024 * 1024,
  });
  const bounded = boundLogText(`${res.stdout || ''}${res.stderr || ''}`, maxBytes);
  const header = `# nginx logs for bench-${platform} (${container}) tail=${tail} since=${since || 'all'} ` +
    `bytes=${bounded.bytes} truncated=${bounded.truncated}\n`;
  fs.writeFileSync(logFile, header + bounded.text);
  const parsed = parseNginxStatuses(bounded.text);
  bench.writeJson(path.join(runDir, 'nginx-summary.json'), {
    status: res.status === 0 && !res.error ? 'ok' : 'error',
    reason: res.error?.message
      || (res.status !== 0 ? `docker logs exited ${res.status}` : null)
      || (parsed.requests === 0 ? 'no access-log requests captured for the run window' : null),
    truncated: bounded.truncated,
    bytes: bounded.bytes,
    since,
    ...parsed,
  });
  process.stderr.write(`[bench] nginx: ${Object.keys(parsed.status_counts).length} status codes -> ${logFile}\n`);
}

/* ------------------------------------------------------------------------- */
/* container logs                                                            */
/* ------------------------------------------------------------------------- */

/**
 * Capture `docker logs --since <run start>` for the app/worker/beat/db/redis
 * containers into <service>.log. Each file is bounded (tail kept) and every
 * outcome is recorded in logs-summary.json: a missing container is N/A, a
 * failed capture is an error (exit code 1), never a silent empty file.
 */
async function cmdLogs(opts) {
  const runDir = path.resolve(opts['run-dir']);
  const platform = opts.platform;
  const services = String(val(opts, 'services', DEFAULT_LOG_SERVICES.join(',')))
    .split(',').map((s) => s.trim()).filter(Boolean);
  const maxBytes = Number(val(opts, 'max-bytes', process.env.BENCH_LOG_MAX_BYTES || 20 * 1024 * 1024));
  if (!Number.isFinite(maxBytes) || maxBytes < 0) throw new Error('--max-bytes must be a number >= 0 (0 = unlimited)');
  const since = val(opts, 'since', null) || runSince(runDir);
  const summaryFile = path.join(runDir, 'logs-summary.json');

  if (flag(opts, 'dry-run')) {
    for (const service of services) {
      process.stdout.write(
        `[dry-run] docker logs --tail all${since ? ` --since ${since}` : ''} --timestamps ` +
          `<${service} container of bench-${platform}> > ${path.join(runDir, `${service}.log`)} ` +
          `(max-bytes ${maxBytes > 0 ? maxBytes : 'unlimited'})\n`,
      );
    }
    return;
  }

  bench.ensureDir(runDir);
  const summary = {
    captured_at: new Date().toISOString(),
    platform,
    since,
    max_bytes_per_file: maxBytes > 0 ? maxBytes : null,
    services: {},
  };
  let errors = 0;
  for (const service of services) {
    const container = findContainerByService(platform, service);
    if (!container) {
      summary.services[service] = { status: 'N/A', container: null, reason: `no running ${service} container in bench-${platform}` };
      process.stderr.write(`[bench] logs ${service}: N/A (no container)\n`);
      continue;
    }
    const res = spawnSync('docker', buildDockerLogArgs(container, { tail: 'all', since }), {
      encoding: 'utf8',
      timeout: 120000,
      maxBuffer: Math.max(64 * 1024 * 1024, maxBytes > 0 ? maxBytes + 8 * 1024 * 1024 : 256 * 1024 * 1024),
    });
    const combined = `${res.stdout || ''}${res.stderr || ''}`;
    const bounded = boundLogText(combined, maxBytes);
    const reason = res.error?.message
      || (res.status !== 0 ? String(res.stderr || `docker logs exited ${res.status}`).trim().slice(0, 500) : null);
    const header = `# ${service} logs for bench-${platform} (${container}) since=${since || 'all'} ` +
      `bytes=${bounded.bytes} truncated=${bounded.truncated}\n`;
    fs.writeFileSync(path.join(runDir, `${service}.log`), header + bounded.text);
    summary.services[service] = {
      status: reason ? 'error' : 'ok',
      container,
      bytes: bounded.bytes,
      truncated: bounded.truncated,
      reason: reason || null,
    };
    if (reason) {
      errors += 1;
      process.stderr.write(`[bench] logs ${service}: ERROR (${reason.split('\n')[0]})\n`);
    } else {
      process.stderr.write(`[bench] logs ${service}: ok (${bounded.bytes} bytes) -> ${path.join(runDir, `${service}.log`)}\n`);
    }
  }
  bench.writeJson(summaryFile, summary);
  if (errors) process.exitCode = 1;
}

/* ------------------------------------------------------------------------- */
/* k6 summary                                                                */
/* ------------------------------------------------------------------------- */

const DEFAULT_ADAPTER_TIMEOUTS_MS = [15000, 30000, 60000, 120000];

function firstNumber(...values) {
  for (const value of values) {
    if (typeof value === 'number' && Number.isFinite(value)) return value;
  }
  return NA;
}

function finiteNonNegative(...values) {
  for (const value of values) {
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value;
  }
  return null;
}

function firstNonNegative(...values) {
  for (const value of values) {
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value;
  }
  return NA;
}

function metricValues(metrics, name) {
  const entry = metrics && typeof metrics === 'object' ? metrics[name] : undefined;
  if (!entry || typeof entry !== 'object') return {};
  if (entry.values && typeof entry.values === 'object') return entry.values;
  return entry;
}

function metricBaseName(key) {
  const brace = String(key || '').indexOf('{');
  return brace === -1 ? String(key || '') : String(key || '').slice(0, brace);
}

/** Parse k6 metric tag syntax `name{k:v,k2:"v"}` or harness JSON tags. */
function parseMetricTagsFromKey(key) {
  const text = String(key || '');
  const open = text.indexOf('{');
  if (open === -1) return {};
  const close = text.lastIndexOf('}');
  if (close <= open) return {};
  const inner = text.slice(open + 1, close).trim();
  if (!inner) return {};
  try {
    if (inner.startsWith('[')) {
      const pairs = JSON.parse(inner);
      if (Array.isArray(pairs)) return Object.fromEntries(pairs.map((pair) => [String(pair[0]), pair[1]]));
    }
    if (inner.startsWith('{')) {
      const parsed = JSON.parse(inner);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    }
  } catch { /* fall through to k:v parsing */ }
  const tags = {};
  for (const part of inner.split(',')) {
    const idx = part.indexOf(':');
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    let v = part.slice(idx + 1).trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
      v = v.slice(1, -1);
    }
    if (k) tags[k] = v;
  }
  return tags;
}

function metricEntryTags(key, entry) {
  return {
    ...(entry && entry.tags && typeof entry.tags === 'object' ? entry.tags : {}),
    ...parseMetricTagsFromKey(key),
  };
}

function metricCountValue(entry) {
  if (!entry || typeof entry !== 'object') return null;
  const values = entry.values && typeof entry.values === 'object' ? entry.values : entry;
  return finiteNonNegative(values.count, values.value, entry.count, entry.value);
}

/** Total count for one metric name: exact aggregate first, else tagged keys. */
function metricTotalCount(metrics, name) {
  if (!metrics || typeof metrics !== 'object') return NA;
  const exact = metrics[name];
  if (exact && typeof exact === 'object') {
    const count = metricCountValue(exact);
    if (count !== null) return count;
  }
  let sum = 0;
  let found = false;
  for (const [key, entry] of Object.entries(metrics)) {
    if (metricBaseName(key) !== name) continue;
    const count = metricCountValue(entry);
    if (count === null) continue;
    sum += count;
    found = true;
  }
  return found ? sum : NA;
}

function metricRate(metrics, name) {
  const values = metricValues(metrics, name);
  return finiteNonNegative(values.rate, metrics?.[name]?.rate);
}

function extractStatusCounts(metrics) {
  const bench = {};
  const http = {};
  for (const [key, entry] of Object.entries(metrics || {})) {
    const base = metricBaseName(key);
    if (base !== 'bench_http_status' && base !== 'http_reqs') continue;
    const tags = metricEntryTags(key, entry);
    const status = String(tags.status ?? tags.status_code ?? '');
    if (!/^\d{3}$/.test(status)) continue;
    const count = metricCountValue(entry);
    if (count === null) continue;
    const bucket = base === 'bench_http_status' ? bench : http;
    bucket[status] = (bucket[status] || 0) + count;
  }
  const useBench = Object.keys(bench).length > 0;
  const counts = useBench ? bench : http;
  return {
    counts,
    source: useBench ? 'bench_http_status' : (Object.keys(http).length ? 'http_reqs' : 'N/A'),
  };
}

/** Tagged counts for one or more counter metrics (e.g. outcome names). */
function taggedCounts(metrics, baseNames, tagName) {
  const counts = {};
  let total = 0;
  let taggedTotal = 0;
  let found = false;
  let taggedFound = false;
  for (const [key, entry] of Object.entries(metrics || {})) {
    const base = metricBaseName(key);
    if (!baseNames.includes(base)) continue;
    const count = metricCountValue(entry);
    if (count === null) continue;
    total += count;
    found = true;
    const tag = metricEntryTags(key, entry)[tagName];
    if (tag !== undefined && tag !== null && tag !== '') {
      counts[String(tag)] = (counts[String(tag)] || 0) + count;
      taggedTotal += count;
      taggedFound = true;
    }
  }
  // k6 summary exports may carry both the base aggregate and tagged
  // submetrics. When tagged entries exist, the tagged sum is the dimension
  // total; otherwise the base aggregate is the only total available.
  return { counts, total: taggedFound ? taggedTotal : total, found, tagged_found: taggedFound };
}

function numberOrNull(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

/** Normalize an explicit journey funnel object/array into {stage: counts}. */
function normalizeFunnelValue(value) {
  if (!value || typeof value !== 'object') return null;
  let steps = [];
  let sessions = null;
  if (Array.isArray(value)) {
    steps = value;
  } else if (Array.isArray(value.steps)) {
    steps = value.steps;
  } else if (Array.isArray(value.stages)) {
    steps = value.stages;
  } else if (value.stages && typeof value.stages === 'object' && !Array.isArray(value.stages)) {
    steps = Object.entries(value.stages).map(([name, counts]) => (
      counts && typeof counts === 'object' && !Array.isArray(counts)
        ? { name, ...counts }
        : { name, entered: counts }
    ));
  } else {
    steps = Object.entries(value)
      .filter(([name, counts]) => name !== 'sessions' && name !== 'session'
        && (typeof counts === 'number' || (counts !== null && typeof counts === 'object' && !Array.isArray(counts))))
      .map(([name, counts]) => (typeof counts === 'number'
        ? { name, entered: counts }
        : { name, ...counts }));
  }
  const out = {};
  for (const step of steps) {
    if (!step || typeof step !== 'object') continue;
    const name = step.name || step.step || step.id || step.stage;
    if (!name) continue;
    out[name] = {
      entered: numberOrNull(step.entered ?? step.started ?? step.reached ?? step.count),
      completed: numberOrNull(step.completed ?? step.succeeded),
      abandoned: numberOrNull(step.abandoned ?? step.failed),
    };
  }
  const rawSessions = value.sessions || value.session;
  if (rawSessions && typeof rawSessions === 'object' && !Array.isArray(rawSessions)) {
    sessions = {
      started: numberOrNull(rawSessions.started ?? rawSessions.entered ?? rawSessions.total),
      completed: numberOrNull(rawSessions.completed),
      abandoned: numberOrNull(rawSessions.abandoned),
    };
  }
  if (!Object.keys(out).length && !sessions) return null;
  return { funnel: Object.keys(out).length ? out : null, sessions };
}

function scanFunnelMetrics(metrics) {
  // `reached` and `abandoned` are different events for the same stage: an
  // abandon is not an extra entry. Mirror summary.js: entered = max(reached,
  // abandoned), completed = entered - abandoned.
  const reached = {};
  const abandonedAtStage = {};
  for (const [key, entry] of Object.entries(metrics || {})) {
    if (metricBaseName(key) !== 'bench_funnel_stage') continue;
    const tags = metricEntryTags(key, entry);
    const stage = tags.stage;
    if (!stage) continue;
    const count = metricCountValue(entry);
    if (count === null) continue;
    const bucket = tags.kind === 'abandoned' ? abandonedAtStage : reached;
    bucket[String(stage)] = (bucket[String(stage)] || 0) + count;
  }
  const stageNames = new Set([...Object.keys(reached), ...Object.keys(abandonedAtStage)]);
  let funnel = null;
  if (stageNames.size) {
    funnel = {};
    for (const stage of stageNames) {
      const enteredCount = Math.max(reached[stage] || 0, abandonedAtStage[stage] || 0);
      const abandonedCount = abandonedAtStage[stage] || 0;
      funnel[stage] = {
        entered: enteredCount,
        completed: Math.max(0, enteredCount - abandonedCount),
        abandoned: abandonedCount,
      };
    }
  }
  const started = metricTotalCount(metrics, 'bench_session_started');
  const completed = metricTotalCount(metrics, 'bench_session_completed');
  const abandoned = metricTotalCount(metrics, 'bench_session_abandoned');
  const hasSessions = [started, completed, abandoned].some((value) => value >= 0);
  const sessions = hasSessions
    ? {
      started: started >= 0 ? started : null,
      completed: completed >= 0 ? completed : null,
      abandoned: abandoned >= 0 ? abandoned : null,
    }
    : null;
  return { funnel, sessions };
}

/**
 * Journey funnel from an explicit harness funnel section or from raw
 * bench_funnel_stage / bench_session_* counters. Absent evidence stays null
 * with a reason; it is never coerced to zeros.
 */
function normalizeFunnelSessions(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const started = numberOrNull(value.started ?? value.entered ?? value.total);
  const completed = numberOrNull(value.completed);
  const abandoned = numberOrNull(value.abandoned);
  if (started === null && completed === null && abandoned === null) return null;
  return { started, completed, abandoned };
}

function extractJourneyFunnel({ summary = {}, harness = {} } = {}) {
  const explicitSessions = normalizeFunnelSessions(
    harness.journey_sessions || harness.sessions
      || summary.journey_sessions || summary.sessions
      || (harness.run && harness.run.journey_sessions)
      || (summary.run && summary.run.journey_sessions),
  );
  const candidates = [
    ['harness.journey_funnel', harness.journey_funnel],
    ['harness.funnel', harness.funnel],
    ['harness.journeyFunnel', harness.journeyFunnel],
    ['harness.run.journey_funnel', harness.run && harness.run.journey_funnel],
    ['summary.journey_funnel', summary.journey_funnel],
    ['summary.funnel', summary.funnel],
    ['summary.journeyFunnel', summary.journeyFunnel],
    ['summary.run.journey_funnel', summary.run && summary.run.journey_funnel],
  ];
  for (const [source, value] of candidates) {
    const normalized = normalizeFunnelValue(value);
    if (normalized && (normalized.funnel || normalized.sessions)) {
      return {
        funnel: normalized.funnel || null,
        sessions: normalized.sessions || explicitSessions || null,
        source,
        reason: null,
      };
    }
  }
  for (const metrics of [summary.metrics, harness.metrics]) {
    if (!metrics || typeof metrics !== 'object') continue;
    const scanned = scanFunnelMetrics(metrics);
    if (scanned.funnel || scanned.sessions) {
      return {
        funnel: scanned.funnel || null,
        sessions: scanned.sessions || explicitSessions || null,
        source: 'k6 metric counters',
        reason: null,
      };
    }
  }
  return {
    funnel: null,
    sessions: explicitSessions || null,
    source: explicitSessions ? 'explicit_sessions' : null,
    reason: harness.journey_funnel_reason
      || summary.journey_funnel_reason
      || 'no journey funnel (harness journey_funnel, bench_funnel_stage or bench_session_* counters) in this run',
  };
}

function offeredRpsFromSegments(segments) {
  if (!Array.isArray(segments) || !segments.length) return null;
  let arrivals = 0;
  let seconds = 0;
  for (const segment of segments) {
    if (!segment || typeof segment !== 'object') continue;
    const start = Number(segment.startSecond);
    const end = Number(segment.endSecond);
    const rps = Number(segment.rps ?? segment.rate ?? segment.target);
    if (!Number.isFinite(start) || !Number.isFinite(end) || !(end > start) || !Number.isFinite(rps) || rps < 0) continue;
    arrivals += rps * (end - start);
    seconds += (end - start);
  }
  if (!(seconds > 0)) return null;
  return arrivals / seconds;
}

function parseK6DurationMs(value, defaultUnit = 'ms') {
  const match = /^(\d+(?:\.\d+)?)\s*(ms|s|m|h)?$/.exec(String(value ?? '').trim());
  if (!match) return null;
  const number = Number(match[1]);
  const unit = match[2] || defaultUnit;
  const multiplier = { ms: 1, s: 1000, m: 60000, h: 3600000 }[unit];
  if (!Number.isFinite(number) || !multiplier) return null;
  return number * multiplier;
}

function parseTimeUnitMs(value) {
  const ms = parseK6DurationMs(value, 's');
  return ms && ms > 0 ? ms : 1000;
}

function offeredRpsFromK6Options(options) {
  const scenarios = options && options.scenarios;
  if (!scenarios || typeof scenarios !== 'object') return null;
  let arrivals = 0;
  let seconds = 0;
  let found = false;
  for (const scenario of Object.values(scenarios)) {
    if (!scenario || typeof scenario !== 'object') continue;
    const executor = String(scenario.executor || '');
    const unitMs = parseTimeUnitMs(scenario.timeUnit || '1s');
    if (executor === 'constant-arrival-rate') {
      const durationMs = parseK6DurationMs(scenario.duration, 's');
      const rate = Number(scenario.rate);
      const durationSeconds = (durationMs || 0) / 1000;
      if (durationSeconds > 0 && Number.isFinite(rate) && rate >= 0) {
        arrivals += rate * (1000 / unitMs) * durationSeconds;
        seconds += durationSeconds;
        found = true;
      }
    } else if (executor === 'ramping-arrival-rate') {
      let previous = Number(scenario.startRate ?? 0);
      if (!Number.isFinite(previous)) previous = 0;
      for (const stage of scenario.stages || []) {
        if (!stage || typeof stage !== 'object') continue;
        const durationMs = parseK6DurationMs(stage.duration, 's');
        const target = Number(stage.target);
        const durationSeconds = (durationMs || 0) / 1000;
        if (!(durationSeconds > 0) || !Number.isFinite(target) || target < 0) continue;
        arrivals += ((previous + target) / 2) * (1000 / unitMs) * durationSeconds;
        seconds += durationSeconds;
        previous = target;
        found = true;
      }
    }
  }
  if (!found || !(seconds > 0)) return null;
  return arrivals / seconds;
}

/**
 * Offered RPS is the scheduled arrival rate in the executor's unit. It is
 * never derived from achieved throughput. All available descriptions are
 * computed (explicit harness fields including run.schedule.averageRps,
 * metadata schedule segments, raw k6 scenario options). The k6 executor
 * options are authoritative when present because they are what actually ran;
 * otherwise the explicit value, then the schedule segments. Any disagreement
 * is returned in `disagreement`, never silently resolved. Missing -> N/A (-1).
 */
function computeOfferedRps(summary = {}, harness = {}) {
  // Every description of the same load is computed, always. An explicit
  // harness value (including run.schedule.averageRps, which every real harness
  // summary carries) must not short-circuit the executor cross-check.
  const explicit = finiteNonNegative(
    harness.offered_rps,
    harness.scheduled_arrivals_per_s,
    harness.run && harness.run.offered_rps,
    harness.run && harness.run.schedule && harness.run.schedule.offered_rps,
    harness.run && harness.run.schedule && harness.run.schedule.averageRps,
    harness.schedule && harness.schedule.offered_rps,
    summary.offered_rps,
    summary.scheduled_arrivals_per_s,
    summary.run && summary.run.offered_rps,
    summary.run && summary.run.schedule && summary.run.schedule.offered_rps,
  );
  let scheduleValue = null;
  let scheduleSource = null;
  const scheduleCandidates = [
    ['harness.run.schedule', harness.run && harness.run.schedule],
    ['harness.schedule', harness.schedule],
    ['summary.run.schedule', summary.run && summary.run.schedule],
    ['summary.schedule', summary.schedule],
  ];
  for (const [source, schedule] of scheduleCandidates) {
    if (!schedule || typeof schedule !== 'object' || schedule.segmentsTruncated) continue;
    const value = offeredRpsFromSegments(schedule.segments);
    if (value !== null && Number.isFinite(value)) {
      scheduleValue = value;
      scheduleSource = `${source}.segments`;
      break;
    }
  }
  const optionValue = offeredRpsFromK6Options(summary.options || harness.options);
  const candidates = {
    explicit,
    schedule: scheduleValue,
    k6_options: optionValue,
  };

  // The k6 executor options describe what actually ran: they are authoritative
  // for offered load when present. Flag ANY disagreement among the available
  // descriptions (explicit harness value, planned schedule, executor options).
  let value = NA;
  let source = 'N/A';
  if (optionValue !== null && Number.isFinite(optionValue)) {
    value = optionValue;
    source = 'k6_options.scenarios';
  } else if (explicit !== null) {
    value = explicit;
    source = 'explicit';
  } else if (scheduleValue !== null) {
    value = scheduleValue;
    source = scheduleSource;
  }

  const roundMs = (number) => Math.round(number * 1000) / 1000;
  const named = [
    ['explicit', explicit],
    ['schedule', scheduleValue],
    ['k6_options', optionValue],
  ].filter(([, number]) => number !== null);
  const tolerance = Math.max(0.01, Math.abs(value) * 0.01);
  const comparisons = [];
  for (let i = 0; i < named.length; i += 1) {
    for (let j = i + 1; j < named.length; j += 1) {
      const [aName, aValue] = named[i];
      const [bName, bValue] = named[j];
      const delta = bValue - aValue;
      if (Math.abs(delta) > tolerance) {
        comparisons.push({ a: aName, b: bName, delta: roundMs(delta) });
      }
    }
  }
  const disagreement = comparisons.length
    ? {
      explicit: explicit === null ? null : roundMs(explicit),
      schedule: scheduleValue === null ? null : roundMs(scheduleValue),
      k6_options: optionValue === null ? null : roundMs(optionValue),
      delta: comparisons[0].delta,
      delta_vs: `${comparisons[0].a}->${comparisons[0].b}`,
      tolerance: roundMs(tolerance),
      schedule_source: scheduleSource,
      comparisons,
    }
    : null;
  return { value, source, candidates, disagreement };
}

function timeoutCandidates(summary = {}, options = {}) {
  const values = new Set(DEFAULT_ADAPTER_TIMEOUTS_MS);
  const add = (value) => {
    if (Array.isArray(value)) { value.forEach(add); return; }
    const number = Number(value);
    if (Number.isFinite(number) && number > 0) values.add(number);
  };
  add(options.adapterTimeoutMs);
  add(summary.adapter_timeout_ms);
  add(summary.adapterTimeoutMs);
  add(summary.timeout_ms);
  add(summary.run && summary.run.adapter_timeout_ms);
  add(options.harness && options.harness.adapter_timeout_ms);
  return [...values].sort((a, b) => a - b);
}

/**
 * Flag percentiles pinned at an adapter timeout (e.g. 15 s / 30 s / 60 s).
 * A p50/p95/p99 at the timeout cap is censored, not a real latency estimate.
 */
function detectTimeoutCensoring(percentiles = {}, { timeoutsMs = DEFAULT_ADAPTER_TIMEOUTS_MS, tolerance = 0.01 } = {}) {
  const fields = [];
  const matched = [];
  for (const [field, value] of Object.entries(percentiles)) {
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) continue;
    for (const timeout of timeoutsMs) {
      if (!(timeout > 0)) continue;
      const allowed = Math.max(50, timeout * tolerance);
      if (Math.abs(value - timeout) <= allowed) {
        fields.push(field);
        matched.push({ field, value_ms: value, timeout_ms: timeout });
        break;
      }
    }
  }
  return { censored: fields.length > 0, fields, matched };
}

function correctedP95Candidates(summary, harness) {
  const candidates = [];
  const push = (value, method, source) => {
    const number = Number(value);
    if (Number.isFinite(number) && number >= 0) {
      candidates.push({ value_ms: number, method: method || null, source });
    }
  };
  for (const [label, obj] of [['harness', harness], ['summary', summary]]) {
    if (!obj || typeof obj !== 'object') continue;
    for (const key of ['corrected_p95_ms', 'p95_corrected_ms', 'correctedP95Ms', 'correctedP95']) {
      if (typeof obj[key] === 'number') {
        push(obj[key], obj.corrected_p95_method || obj.correctedP95Method || 'harness_explicit', `${label}.${key}`);
      } else if (obj[key] && typeof obj[key] === 'object' && typeof obj[key].p95 === 'number') {
        push(obj[key].p95, obj[key].method || obj.corrected_p95_method || 'harness_explicit', `${label}.${key}.p95`);
      }
    }
  }
  for (const [label, obj] of [['harness', harness], ['summary', summary]]) {
    if (!obj || typeof obj !== 'object') continue;
    const ac = obj.arrivalCorrection || obj.arrival_correction;
    if (!ac || typeof ac !== 'object') continue;
    const explicitWindowMethod = (ac.correctedWindowP95 && ac.correctedWindowP95.method)
      || (ac.corrected_window_p95 && ac.corrected_window_p95.method)
      || null;
    for (const key of ['corrected_p95_ms', 'p95_corrected_ms', 'corrected_p95']) {
      if (typeof ac[key] === 'number') push(ac[key], explicitWindowMethod || ac.method || 'arrival_correction', `${label}.arrivalCorrection.${key}`);
      else if (ac[key] && typeof ac[key] === 'object' && typeof ac[key].p95 === 'number') {
        push(ac[key].p95, ac[key].method || explicitWindowMethod || 'arrival_correction', `${label}.arrivalCorrection.${key}.p95`);
      }
    }
    const maxP95 = ac.correctedMax && ac.correctedMax.p95 !== undefined
      ? ac.correctedMax.p95
      : (ac.corrected_max && ac.corrected_max.p95);
    const maxMethod = (ac.correctedMax && ac.correctedMax.method)
      || (ac.corrected_max && ac.corrected_max.method)
      || 'correctedMax';
    if (typeof maxP95 === 'number') push(maxP95, maxMethod, `${label}.arrivalCorrection.correctedMax.p95`);
    const windowP95 = ac.correctedWindowP95 && ac.correctedWindowP95.p95 !== undefined
      ? ac.correctedWindowP95.p95
      : (ac.corrected_window_p95 && ac.corrected_window_p95.p95);
    const windowMethod = (ac.correctedWindowP95 && ac.correctedWindowP95.method)
      || (ac.corrected_window_p95 && ac.corrected_window_p95.method)
      || 'correctedWindowP95';
    if (typeof windowP95 === 'number') push(windowP95, windowMethod, `${label}.arrivalCorrection.correctedWindowP95.p95`);
  }
  return candidates;
}

function percentileFrom(values, keys) {
  for (const key of keys) {
    const value = values[key];
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value;
  }
  return NA;
}

function classifyWorkload(summary = {}) {
  const candidates = [summary.iterations, summary.http_reqs_count, summary.family_ops_count]
    .filter((value) => typeof value === 'number' && Number.isFinite(value) && value >= 0);
  const hasEvidence = candidates.length > 0;
  const hasWorkload = candidates.some((value) => value > 0);
  return { hasEvidence, hasWorkload, zeroWorkload: !hasWorkload };
}

function finalizeNormalizedSummary(result, options = {}) {
  const workload = classifyWorkload(result);
  result.has_workload = workload.hasWorkload;
  result.zero_workload = workload.zeroWorkload;
  result.workload_evidence = workload.hasEvidence;
  const missing = [];
  if (!(result.p95_ms >= 0)) missing.push('p95_ms');
  if (!(result.errors?.unexpected_error_rate >= 0)) missing.push('unexpected_error_rate');
  if (!(result.errors?.http_req_failed_rate >= 0)) missing.push('http_req_failed_rate');
  if (!(result.errors?.http_5xx_rate >= 0)) missing.push('http_5xx_rate');
  if (!(result.errors?.rate_limited_429_rate >= 0)) missing.push('rate_limited_429_rate');
  if (!(result.dropped_iterations >= 0)) missing.push('dropped_iterations');
  result.missing_signals = missing;
  result.k6_failed = Boolean(result.k6_failed || options.k6_failed);
  if (result.k6_failed) {
    result.zero_workload = true;
    result.has_workload = false;
    result.status = 'invalid';
    result.reason = result.reason || 'k6 reported a failed run (k6_failed=true)';
  } else if (!workload.hasWorkload) {
    result.status = result.status && result.status !== 'ok' ? result.status : 'invalid';
    result.reason = result.reason || (workload.hasEvidence
      ? 'zero workload: no iterations or HTTP requests recorded in the k6 summary'
      : 'workload cannot be verified: no iteration or HTTP request counts in the k6 summary');
  } else if (!result.status || result.status === 'invalid') {
    result.status = 'ok';
    result.reason = null;
  }
  return result;
}

function defaultErrors() {
  return {
    unexpected_error_rate: NA,
    unexpected_error_rate_source: 'N/A',
    http_req_failed_rate: NA,
    http_req_failed_rate_source: 'N/A',
    http_5xx_rate: NA,
    http_5xx_source: 'N/A',
    rate_limited_429_rate: NA,
    rate_limited_429_count: NA,
    rate_limited_429_source: 'N/A',
    expected_negative_rate: NA,
    retries: NA,
    retries_per_iteration: NA,
    checks_failed_rate: NA,
  };
}

function normalizeErrorsObject(raw = {}) {
  const out = { ...defaultErrors(), ...(raw && typeof raw === 'object' ? raw : {}) };
  for (const key of ['unexpected_error_rate', 'http_req_failed_rate', 'http_5xx_rate', 'rate_limited_429_rate', 'rate_limited_429_count']) {
    out[key] = typeof out[key] === 'number' && Number.isFinite(out[key]) ? out[key] : NA;
  }
  return out;
}

function normalizeK6Summary(summary = {}, options = {}) {
  const isBenchStep = summary && summary.p95_ms !== undefined && summary.metrics === undefined;
  if (isBenchStep) {
    const result = {
      source: 'bench-step',
      status: summary.status || null,
      reason: summary.reason || null,
      offered_rps: firstNumber(summary.offered_rps, summary.scheduled_arrivals_per_s),
      scheduled_arrivals_per_s: firstNumber(summary.scheduled_arrivals_per_s, summary.offered_rps),
      achieved_rps: firstNumber(summary.achieved_rps),
      achieved_rps_unit: summary.achieved_rps_unit || 'N/A',
      iterations: firstNumber(summary.iterations, summary.iterations_count),
      iterations_per_s: firstNumber(summary.iterations_per_s),
      family_ops_per_s: firstNumber(summary.family_ops_per_s),
      family_ops_count: firstNumber(summary.family_ops_count),
      http_req_rate: firstNumber(summary.http_req_rate),
      http_reqs_count: firstNumber(summary.http_reqs_count),
      p50_ms: firstNumber(summary.p50_ms),
      p95_ms: firstNumber(summary.p95_ms),
      p99_ms: firstNumber(summary.p99_ms),
      // Raw p95 is never placed in the corrected column.
      corrected_p95_ms: firstNumber(summary.corrected_p95_ms),
      corrected_p95_method: summary.corrected_p95_method || (summary.corrected_p95_ms !== undefined ? 'explicit' : null),
      corrected_p95_source: summary.corrected_p95_source || (summary.corrected_p95_ms !== undefined ? 'bench-step' : null),
      corrected_p95_raw_fallback: summary.corrected_p95_ms === undefined && summary.p95_ms !== undefined
        ? summary.p95_ms : null,
      arrival_correction: summary.arrival_correction || null,
      errors: normalizeErrorsObject(summary.errors || {}),
      status_counts: summary.status_counts || {},
      status_counts_source: summary.status_counts_source || 'N/A',
      vus_max: firstNumber(summary.vus_max),
      dropped_iterations: firstNumber(summary.dropped_iterations),
      orders_completed: firstNumber(summary.orders_completed),
      orders_completed_source: summary.orders_completed_source || 'bench-step',
      checks_failed: firstNumber(summary.checks_failed),
      duration_seconds: firstNumber(summary.duration_seconds),
      timeout_censored: Boolean(summary.timeout_censored),
      timeout_censored_fields: Array.isArray(summary.timeout_censored_fields) ? summary.timeout_censored_fields : [],
      journey_funnel: summary.journey_funnel || null,
      journey_sessions: summary.journey_sessions || null,
      journey_funnel_source: summary.journey_funnel_source || (summary.journey_funnel ? 'bench-step' : null),
      journey_funnel_reason: summary.journey_funnel_reason || null,
      orders_reconciliation: summary.orders_reconciliation || null,
      orders_db_exact: firstNumber(summary.orders_db_exact),
      k6_failed: Boolean(summary.k6_failed),
    };
    if (result.corrected_p95_ms < 0) {
      result.corrected_p95_ms = NA;
      result.corrected_p95_method = null;
      result.corrected_p95_source = null;
      result.corrected_p95_raw_fallback = result.p95_ms >= 0 ? result.p95_ms : null;
    }
    if (!result.journey_funnel && !result.journey_sessions && !result.journey_funnel_reason) {
      result.journey_funnel_reason = 'no journey funnel data in this bench-step summary';
    }
    const timeout = detectTimeoutCensoring(
      { p50_ms: result.p50_ms, p95_ms: result.p95_ms, p99_ms: result.p99_ms },
      { timeoutsMs: timeoutCandidates(summary, options) },
    );
    if (!result.timeout_censored) {
      result.timeout_censored = timeout.censored;
      result.timeout_censored_fields = timeout.fields;
    }
    if (!(result.duration_seconds > 0)) result.duration_seconds = NA;
    result.dropped_iterations_source = result.dropped_iterations >= 0 ? 'k6' : 'N/A';
    if (!(result.dropped_iterations >= 0) && (result.iterations > 0 || result.http_reqs_count > 0)) {
      // Complete bench-step summary with workload but no drop counter: zero.
      result.dropped_iterations = 0;
      result.dropped_iterations_source = 'absent_zero';
    }
    result.dropped_iterations_fraction = result.dropped_iterations >= 0 && result.iterations >= 0
      && (result.dropped_iterations + result.iterations) > 0
      ? result.dropped_iterations / (result.dropped_iterations + result.iterations)
      : NA;
    return finalizeNormalizedSummary(result, options);
  }

  const harness = options.harness || (
    summary.arrivalCorrection || summary.arrival_correction || summary.journey_funnel || summary.run?.schedule
      ? summary
      : {}
  );
  const source = options.source || (harness === summary && (summary.arrivalCorrection || summary.journey_funnel || summary.run?.schedule)
    ? 'harness-summary'
    : 'k6-summary-export');
  const metrics = summary.metrics && typeof summary.metrics === 'object' ? summary.metrics : {};
  const rawDurationMs = finiteNonNegative(
    summary.state && summary.state.testRunDurationMs,
    summary.duration_ms,
    harness.state && harness.state.testRunDurationMs,
  );
  const rawDurationSeconds = finiteNonNegative(
    summary.duration_seconds,
    harness.duration_seconds,
    summary.run && summary.run.schedule && summary.run.schedule.durationSeconds,
    harness.run && harness.run.schedule && harness.run.schedule.durationSeconds,
    rawDurationMs !== null ? rawDurationMs / 1000 : undefined,
  );
  const durationSeconds = rawDurationSeconds !== null && rawDurationSeconds > 0 ? rawDurationSeconds : NA;

  const benchDuration = metricValues(metrics, 'bench_op_duration_ms');
  const familyDuration = metricValues(metrics, 'bench_family_duration_ms');
  const httpDuration = metricValues(metrics, 'http_req_duration');
  const correctedDuration = metricValues(metrics, 'bench_corrected_duration_ms');
  const pickPercentile = (keys) => {
    const fromBench = percentileFrom(benchDuration, keys);
    if (fromBench >= 0) return fromBench;
    const fromFamily = percentileFrom(familyDuration, keys);
    if (fromFamily >= 0) return fromFamily;
    return percentileFrom(httpDuration, keys);
  };
  // No p95 <- median/avg fallback: a missing p95 is N/A (-1), which can never
  // pass an SLO. p50 may use med/p(50) only; p99 requires p(99).
  const p95 = pickPercentile(['p(95)', 'p95']);
  const p50 = pickPercentile(['med', 'p(50)', 'p50']);
  const p99 = pickPercentile(['p(99)', 'p99']);

  const reqs = metricValues(metrics, 'http_reqs');
  const failed = metricValues(metrics, 'http_req_failed');
  const vusMax = metricValues(metrics, 'vus_max');
  const dropped = metricValues(metrics, 'dropped_iterations');
  const checks = metricValues(metrics, 'checks');
  const benchUnexpected = metricValues(metrics, 'bench_unexpected_error_rate');
  const extraUnexpected = metricValues(metrics, 'unexpected_error_rate');
  const bench5xx = metricValues(metrics, 'bench_http_5xx_rate');
  const benchHttpUnexpected = metricValues(metrics, 'bench_http_unexpected_rate');
  const bench429 = metricValues(metrics, 'bench_rate_limited_429_rate');
  const benchOrders = metricValues(metrics, 'bench_orders_completed');
  const orders = metricValues(metrics, 'orders_completed');
  const checkoutOrders = metricValues(metrics, 'checkout_completed');

  const iterationsCount = firstNonNegative(
    metricTotalCount(metrics, 'iterations'),
    metricTotalCount(metrics, 'bench_iteration'),
    harness.iterations,
    summary.iterations,
  );
  const benchIterationRate = metricRate(metrics, 'bench_iteration');
  const iterationsRate = metricRate(metrics, 'iterations');
  const iterationsPerS = firstNonNegative(
    iterationsRate,
    benchIterationRate,
    iterationsCount >= 0 && durationSeconds > 0 ? iterationsCount / durationSeconds : NA,
  );

  const statusInfo = extractStatusCounts(metrics);
  const statusCounts = statusInfo.counts;
  const statusTotal = Object.values(statusCounts).reduce((sum, value) => sum + Number(value || 0), 0);

  const familyOutcome = taggedCounts(metrics, ['bench_family_outcome'], 'outcome');
  const exactFamilyCount = metricCountValue(metrics && metrics.bench_family_outcome);
  const familyOpsCount = exactFamilyCount !== null ? exactFamilyCount : (familyOutcome.found ? familyOutcome.total : NA);
  const familyRate = firstNonNegative(
    metricRate(metrics, 'bench_family_outcome'),
    familyOpsCount >= 0 && durationSeconds > 0 ? familyOpsCount / durationSeconds : NA,
  );
  const httpReqRate = firstNonNegative(
    reqs.rate,
    reqs.count !== undefined && durationSeconds > 0 && Number.isFinite(Number(reqs.count)) ? Number(reqs.count) / durationSeconds : NA,
  );
  const httpReqsCount = finiteNonNegative(reqs.count, metrics.http_reqs?.count) ?? NA;

  let achievedRps = NA;
  let achievedUnit = 'N/A';
  if (familyRate >= 0) { achievedRps = familyRate; achievedUnit = 'family_ops_per_s'; }
  else if (iterationsPerS >= 0) { achievedRps = iterationsPerS; achievedUnit = 'iterations_per_s'; }
  else if (httpReqRate >= 0) { achievedRps = httpReqRate; achievedUnit = 'http_requests_per_s'; }

  const opOutcome = taggedCounts(metrics, ['bench_op_outcome'], 'outcome');
  const familyOutcomeTags = taggedCounts(metrics, ['bench_family_outcome'], 'outcome');
  const outcomeCounts = opOutcome.found && Object.keys(opOutcome.counts).length
    ? opOutcome
    : ((familyOutcomeTags.found && Object.keys(familyOutcomeTags.counts).length)
      ? familyOutcomeTags
      : (opOutcome.found ? opOutcome : familyOutcomeTags));
  const outcomeTotal = outcomeCounts.total;
  const expectedNegativeCount = outcomeCounts.counts.expected_negative ?? null;
  const expectedNegativeRate = expectedNegativeCount !== null && outcomeTotal > 0
    ? expectedNegativeCount / outcomeTotal
    : NA;

  const status429 = statusCounts['429'] !== undefined ? Number(statusCounts['429']) : null;
  const outcomeRateLimited = outcomeCounts.counts.rate_limited ?? null;
  const bench429Rate = firstNumber(bench429.rate, bench429.value);
  const bench429Count = finiteNonNegative(bench429.fails, bench429.count);
  let rateLimitedCount = NA;
  let rateLimitedRate = NA;
  let rateLimitedSource = 'N/A';
  if (status429 !== null && Number.isFinite(status429)) {
    rateLimitedCount = status429;
    rateLimitedRate = statusTotal > 0 ? status429 / statusTotal : NA;
    rateLimitedSource = statusInfo.source;
  } else if (bench429Rate >= 0) {
    // Scalar harness rate when per-status/tagged counters are absent. The
    // count is the rate metric's own failure count, or derived from a known
    // request/iteration total; it is never invented as zero.
    rateLimitedRate = bench429Rate;
    rateLimitedCount = bench429Count !== null
      ? bench429Count
      : (httpReqsCount >= 0
        ? Math.round(bench429Rate * httpReqsCount)
        : (iterationsCount >= 0 ? Math.round(bench429Rate * iterationsCount) : NA));
    rateLimitedSource = 'bench_rate_limited_429_rate';
  } else if (outcomeRateLimited !== null && Number.isFinite(outcomeRateLimited)) {
    rateLimitedCount = outcomeRateLimited;
    rateLimitedRate = outcomeTotal > 0 ? outcomeRateLimited / outcomeTotal : NA;
    rateLimitedSource = 'bench_op_outcome.rate_limited';
  }

  const status5xx = Object.entries(statusCounts)
    .filter(([code]) => code.startsWith('5'))
    .reduce((sum, [, count]) => sum + Number(count || 0), 0);
  const status5xxRate = statusTotal > 0 ? status5xx / statusTotal : NA;

  const unexpectedRate = firstNumber(benchUnexpected.rate, benchUnexpected.value, extraUnexpected.rate);
  const unexpectedSource = benchUnexpected.rate !== undefined || benchUnexpected.value !== undefined
    ? 'bench_unexpected_error_rate'
    : (extraUnexpected.rate !== undefined ? 'unexpected_error_rate' : 'N/A');
  // k6's raw http_req_failed is topology-dependent (in driver mode k6 only
  // sees the 200 driver POST) and counts expected-negative 4xx as failures.
  // Gate on platform statuses classified by classify.js instead; keep the raw
  // k6 value as a separate, never-gated field.
  const rawFailedRate = firstNumber(failed.rate, failed.value);
  const httpStatusSummary = harnessMetrics.summarizeHttpStatuses(statusCounts);
  const failedFromStatus = httpStatusSummary.unexpected_rate !== null ? httpStatusSummary.unexpected_rate : NA;
  const benchHttpUnexpectedRate = firstNumber(benchHttpUnexpected.rate, benchHttpUnexpected.value);
  // Prefer the platform-status classification, which is topology-independent;
  // the scalar harness rate fills in when no tagged status counts exist.
  const failedRate = failedFromStatus >= 0 ? failedFromStatus : benchHttpUnexpectedRate;
  const failedSource = failedFromStatus >= 0
    ? `${statusInfo.source}.classified`
    : (benchHttpUnexpectedRate >= 0 ? 'bench_http_unexpected_rate' : 'N/A');
  const fiveXxRate = firstNumber(bench5xx.rate, bench5xx.value, status5xxRate);
  const fiveXxSource = bench5xx.rate !== undefined || bench5xx.value !== undefined
    ? 'bench_http_5xx_rate'
    : (status5xxRate >= 0 ? `status_counts.${statusInfo.source}` : 'N/A');

  const checksFails = finiteNonNegative(checks.fails);
  const checksPasses = finiteNonNegative(checks.passes);
  const checksFailedRate = checksFails !== null && checksPasses !== null && (checksFails + checksPasses) > 0
    ? checksFails / (checksFails + checksPasses)
    : NA;
  const retriesCount = metricTotalCount(metrics, 'bench_adapter_retry');

  // k6 emits dropped_iterations only when drops happened. In a complete export
  // with real workload, absence means zero drops (the same contract as
  // summary.js); without workload it stays N/A.
  const droppedFromK6 = firstNumber(dropped.count, dropped.value);
  const droppedIterations = droppedFromK6 >= 0
    ? droppedFromK6
    : (Object.keys(metrics).length && (iterationsCount > 0 || httpReqsCount > 0) ? 0 : NA);
  const droppedSource = droppedFromK6 >= 0 ? 'k6' : (droppedIterations >= 0 ? 'absent_zero' : 'N/A');
  const droppedFraction = droppedIterations >= 0 && iterationsCount >= 0
    && (droppedIterations + iterationsCount) > 0
    ? droppedIterations / (droppedIterations + iterationsCount)
    : NA;

  const ordersCompleted = firstNonNegative(
    benchOrders.count,
    metricTotalCount(metrics, 'bench_orders_completed'),
    orders.count,
    orders.value,
    checkoutOrders.count,
    harness.orders_completed,
    harness.orders && harness.orders.total,
    summary.orders_completed,
  );

  const correctedCandidates = correctedP95Candidates(summary, harness);
  const correctedMetricP95 = percentileFrom(correctedDuration, ['p(95)', 'p95']);
  let correctedP95 = NA;
  let correctedMethod = null;
  let correctedSource = null;
  if (correctedCandidates.length) {
    ({ value_ms: correctedP95, method: correctedMethod, source: correctedSource } = correctedCandidates[0]);
  } else if (correctedMetricP95 >= 0) {
    correctedP95 = correctedMetricP95;
    correctedMethod = 'arrival_corrected_metric';
    correctedSource = 'bench_corrected_duration_ms';
  }
  // No correction: leave the corrected column N/A and expose raw p95 only in
  // the explicit fallback field. Never present raw as corrected.
  const correctedRawFallback = correctedP95 < 0 && p95 >= 0 ? p95 : null;
  const arrivalCorrection = harness.arrivalCorrection || harness.arrival_correction
    || summary.arrivalCorrection || summary.arrival_correction || null;

  const funnel = extractJourneyFunnel({ summary, harness });
  const offered = computeOfferedRps(summary, harness);
  const timeout = detectTimeoutCensoring(
    { p50_ms: p50, p95_ms: p95, p99_ms: p99 },
    { timeoutsMs: timeoutCandidates(summary, options) },
  );

  const result = {
    source,
    status: summary.status || null,
    reason: summary.reason || null,
    duration_seconds: durationSeconds,
    offered_rps: offered.value,
    scheduled_arrivals_per_s: offered.value,
    offered_rps_source: offered.source,
    offered_rps_candidates: offered.candidates || null,
    offered_rps_disagreement: offered.disagreement || null,
    achieved_rps: achievedRps,
    achieved_rps_unit: achievedUnit,
    iterations: iterationsCount,
    iterations_per_s: iterationsPerS,
    family_ops_per_s: familyRate,
    family_ops_count: familyOpsCount,
    http_req_rate: httpReqRate,
    http_reqs_count: httpReqsCount,
    p50_ms: p50,
    p95_ms: p95,
    p99_ms: p99,
    corrected_p95_ms: correctedP95,
    corrected_p95_method: correctedMethod,
    corrected_p95_source: correctedSource,
    corrected_p95_raw_fallback: correctedRawFallback,
    corrected_p95_candidates: correctedCandidates,
    arrival_correction: arrivalCorrection,
    errors: {
      ...defaultErrors(),
      unexpected_error_rate: unexpectedRate,
      unexpected_error_rate_source: unexpectedSource,
      http_req_failed_rate: failedRate,
      http_req_failed_rate_source: failedSource,
      http_req_failed_rate_raw: rawFailedRate,
      http_req_failed_rate_raw_source: rawFailedRate >= 0 ? 'http_req_failed' : 'N/A',
      http_status: httpStatusSummary,
      http_5xx_rate: fiveXxRate,
      http_5xx_source: fiveXxSource,
      rate_limited_429_rate: rateLimitedRate,
      rate_limited_429_count: rateLimitedCount,
      rate_limited_429_source: rateLimitedSource,
      expected_negative_rate: expectedNegativeRate,
      retries: retriesCount,
      retries_per_iteration: retriesCount >= 0 && iterationsCount > 0 ? retriesCount / iterationsCount : NA,
      checks_failed_rate: checksFailedRate,
    },
    status_counts: statusCounts,
    status_counts_source: statusInfo.source,
    vus_max: firstNumber(vusMax.max, vusMax.value),
    dropped_iterations: droppedIterations,
    dropped_iterations_source: droppedSource,
    dropped_iterations_fraction: droppedFraction,
    orders_completed: ordersCompleted,
    orders_completed_source: benchOrders.count !== undefined
      ? 'bench_orders_completed'
      : (orders.count !== undefined ? 'orders_completed'
        : (checkoutOrders.count !== undefined ? 'checkout_completed'
          : ((harness.orders_completed !== undefined || (harness.orders && harness.orders.total !== undefined))
            ? 'harness.orders' : 'N/A'))),
    checks_failed: firstNumber(checks.fails),
    timeout_censored: timeout.censored,
    timeout_censored_fields: timeout.fields,
    timeout_censored_matches: timeout.matched,
    journey_funnel: funnel.funnel,
    journey_sessions: funnel.sessions,
    journey_funnel_source: funnel.source,
    journey_funnel_reason: funnel.reason,
    orders_reconciliation: null,
    orders_db_exact: NA,
    k6_failed: Boolean(summary.k6_failed || summary.aborted),
  };
  return finalizeNormalizedSummary(result, options);
}

/**
 * Reconcile k6-completed orders with the exact DB order_count delta captured
 * by db-before/db-after. Both values are preserved; a mismatch is flagged,
 * never silently reconciled or averaged away.
 */
function snapshotOrderCount(snapshot) {
  if (!snapshot || snapshot.status !== 'ok' || !snapshot.data) return null;
  const raw = snapshot.data.order_count;
  if (raw === null || raw === undefined || raw === '') return null;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : null;
}

/**
 * Why one snapshot has no usable order_count. Named explicitly so an N/A
 * reconciliation says whether the snapshot is missing, failed, carried no
 * count, or recorded a collector reason (table not found, no privilege, ...).
 */
function snapshotOrderCountReason(snapshot, label) {
  if (!snapshot) return `${label} snapshot missing`;
  if (snapshot.status !== 'ok') {
    const detail = snapshot.reason ? `: ${String(snapshot.reason).split(/\r?\n/)[0].slice(0, 300)}` : '';
    return `${label} status ${snapshot.status}${detail}`;
  }
  const data = snapshot.data || {};
  if (data.order_count_reason) return `${label}: ${data.order_count_reason}`;
  const raw = data.order_count;
  if (raw === null || raw === undefined || raw === '') {
    return `${label} has no order_count${data.orders_table ? ` for ${data.orders_table}` : ''}`;
  }
  return `${label} order_count is not a non-negative number: ${JSON.stringify(raw)}`;
}

function reconcileOrderCounts(summary = {}, { before = null, after = null } = {}) {
  const k6Orders = typeof summary.orders_completed === 'number' && summary.orders_completed >= 0
    ? summary.orders_completed : null;
  const beforeCount = snapshotOrderCount(before);
  const afterCount = snapshotOrderCount(after);
  let dbExact = null;
  let dbReason = null;
  if (beforeCount !== null && afterCount !== null) {
    if (afterCount >= beforeCount) dbExact = afterCount - beforeCount;
    else dbReason = `order_count went backwards (${beforeCount} -> ${afterCount})`;
  } else {
    const reasons = [];
    if (beforeCount === null) reasons.push(snapshotOrderCountReason(before, 'db-before'));
    if (afterCount === null) reasons.push(snapshotOrderCountReason(after, 'db-after'));
    dbReason = reasons.join('; ');
  }
  const comparable = k6Orders !== null && dbExact !== null;
  const delta = comparable ? k6Orders - dbExact : null;
  const discrepancy = comparable ? Math.abs(delta) > 0 : null;
  const status = comparable ? (discrepancy ? 'discrepancy' : 'ok') : 'N/A';
  const reason = comparable
    ? (discrepancy
      ? `k6 orders_completed (${k6Orders}) disagrees with DB exact order_count delta (${dbExact}) by ${delta}`
      : null)
    : `reconciliation N/A: ${[k6Orders === null ? 'k6 orders_completed unavailable' : null, dbReason]
      .filter(Boolean).join('; ')}`;
  return { k6_orders: k6Orders, db_exact_orders: dbExact, delta, discrepancy, status, reason };
}

const RAW_K6_JSON_CANDIDATES = ['k6.json', 'k6-raw.json', 'k6-points.jsonl', 'k6-samples.jsonl'];

/**
 * Bucket a raw k6 `--out json=` export into per-step windows and write
 * steps.json. Raw Point lines are the only source that can produce per-step
 * latency buckets; the summary export cannot.
 *
 * bench.sh only writes the raw export when BENCH_K6_JSON_OUT=1 (bench.sh:938),
 * which defaults off. Until that default changes this returns a reason instead
 * of pretending a knee pipeline exists.
 */
function writeStepsFromRawK6(runDir, { bucketSeconds = 30, sourceFile = null } = {}) {
  const candidates = sourceFile ? [sourceFile] : RAW_K6_JSON_CANDIDATES;
  let file = null;
  for (const candidate of candidates) {
    const resolved = path.isAbsolute(candidate) ? candidate : path.join(runDir, candidate);
    if (bench.fileExists(resolved)) { file = resolved; break; }
  }
  if (!file) {
    return {
      written: false,
      reason: `no raw k6 JSON export in ${runDir} (bench.sh writes k6.json only when BENCH_K6_JSON_OUT=1)`,
    };
  }
  const samples = harnessSteps.parseK6JsonLines(fs.readFileSync(file, 'utf8'));
  if (!samples.length) {
    return { written: false, reason: `${path.basename(file)} contains no k6 Point samples` };
  }
  const harness = bench.readJson(path.join(runDir, 'harness-summary.json'), {});
  const schedule = harness.run && harness.run.schedule;
  const shape = schedule && Array.isArray(schedule.segments) && Number(schedule.durationSeconds) > 0
    ? {
      segments: schedule.segments,
      totalSeconds: Number(schedule.durationSeconds),
      maxRps: Number(schedule.maxRps) || 0,
      // Authoritative phase lengths let collectSteps mark warm-up/cooldown as
      // measured:false for the plateau knee.
      ...(schedule.phaseSeconds && typeof schedule.phaseSeconds === 'object'
        ? { phaseSeconds: schedule.phaseSeconds }
        : {}),
    }
    : null;
  const steps = harnessSteps.collectSteps(samples, { bucketSeconds, shape });
  const outFile = path.join(runDir, 'steps.json');
  bench.writeJson(outFile, steps);
  return { written: true, file: outFile, steps: steps.length, samples: samples.length, source: path.basename(file) };
}

function cmdSteps(opts) {
  const runDir = path.resolve(opts['run-dir']);
  const bucketSeconds = opts['bucket-seconds'] === undefined ? 30 : Number(opts['bucket-seconds']);
  const result = writeStepsFromRawK6(runDir, {
    bucketSeconds: Number.isFinite(bucketSeconds) && bucketSeconds > 0 ? bucketSeconds : 30,
    sourceFile: opts['raw-file'] ? path.resolve(opts['raw-file']) : null,
  });
  if (!result.written) {
    process.stderr.write(`[bench] steps: N/A (${result.reason})\n`);
    process.exitCode = 1;
    return;
  }
  process.stderr.write(`[bench] steps: ${result.steps} windows from ${result.samples} samples (${result.source}) -> ${result.file}\n`);
}

function cmdK6(opts) {
  const runDir = path.resolve(opts['run-dir']);
  const summaryFile = path.resolve(opts.summary);
  if (flag(opts, 'dry-run')) {
    process.stdout.write(`[dry-run] normalize ${summaryFile} -> ${path.join(runDir, 'k6-summary.json')}\n`);
    return;
  }
  bench.ensureDir(runDir);
  const outFile = path.join(runDir, 'k6-summary.json');
  if (!bench.fileExists(summaryFile)) {
    // k6 writes the summary on a normal exit; an aborted, init-failed or
    // crashed run may leave nothing. Record the absence as explicit N/A plus
    // invalid/zero-workload flags instead of failing silently.
    const normalized = {
      ...normalizeK6Summary({}, { missing: true }),
      source: 'missing',
      status: 'N/A',
      reason: `k6 summary not found: ${summaryFile}`,
      k6_failed: true,
      zero_workload: true,
      has_workload: false,
      workload_evidence: false,
    };
    bench.writeJson(outFile, normalized);
    process.stderr.write(`[bench] k6 summary: N/A (${summaryFile} not found)\n`);
    process.exitCode = 1;
    return;
  }
  let raw;
  try {
    raw = bench.readJson(summaryFile);
  } catch (error) {
    const normalized = {
      ...normalizeK6Summary({}, {}),
      source: 'error',
      status: 'error',
      reason: `cannot parse k6 summary ${summaryFile}: ${error.message}`,
      stack: error.stack || null,
      k6_failed: true,
      zero_workload: true,
      has_workload: false,
    };
    bench.writeJson(outFile, normalized);
    process.stderr.write(`[bench] k6 summary: ERROR (${error.message})\n`);
    process.exitCode = 1;
    return;
  }
  const harnessFile = path.join(runDir, 'harness-summary.json');
  let harness = {};
  if (bench.fileExists(harnessFile)) {
    try { harness = bench.readJson(harnessFile); } catch { harness = {}; }
  }
  const config = bench.readJson(path.join(runDir, 'config.json'), {});
  const manifest = bench.readJson(path.join(runDir, 'manifest.json'), {});
  const adapterTimeoutMs = [
    config.adapter_timeout_ms,
    manifest.adapter_timeout_ms,
    config.timeout_ms,
    manifest.timeout_ms,
    harness.adapter_timeout_ms,
  ].filter((value) => value !== undefined);
  const normalized = normalizeK6Summary(raw, {
    harness,
    source: 'k6-summary-export',
    adapterTimeoutMs: adapterTimeoutMs.length ? adapterTimeoutMs : undefined,
    durationSeconds: typeof config.duration_seconds === 'number' ? config.duration_seconds : undefined,
  });
  const before = bench.readJson(path.join(runDir, 'db-before.json'), null);
  const after = bench.readJson(path.join(runDir, 'db-after.json'), null);
  const reconciliation = reconcileOrderCounts(normalized, { before, after });
  normalized.orders_reconciliation = reconciliation;
  normalized.orders_db_exact = reconciliation.db_exact_orders;
  normalized.orders_k6 = reconciliation.k6_orders;
  bench.writeJson(outFile, normalized);
  process.stderr.write(`[bench] k6 summary normalized -> ${outFile} (offered_rps=${normalized.offered_rps}, workload=${normalized.has_workload ? 'yes' : 'NO/INVALID'})\n`);
  // Per-step buckets are derived from the raw export when it exists. The
  // summary export cannot be re-bucketed, so absence is reported, not faked.
  const steps = writeStepsFromRawK6(runDir);
  if (steps.written) {
    process.stderr.write(`[bench] steps -> ${steps.file} (${steps.steps} windows from ${steps.samples} samples)\n`);
  } else {
    process.stderr.write(`[bench] steps: N/A (${steps.reason})\n`);
  }
}

/* ------------------------------------------------------------------------- */
/* invariants                                                                */
/* ------------------------------------------------------------------------- */

const REQUIRED_INVARIANTS = ['negative_stock', 'oversold_orders', 'duplicate_captures', 'coupon_reuse'];

// The canonical five are always present in invariants.json. Adapters emit
// additional methodology counters (and aliases); they are recognized when
// emitted instead of being reported as unknown rows, but are never invented.
const CANONICAL_INVARIANTS = ['negative_stock', 'oversold_orders', 'duplicate_captures', 'coupon_reuse', 'deadlocks'];
const KNOWN_INVARIANT_COUNTERS = new Set([
  ...CANONICAL_INVARIANTS,
  'oversold_units',
  'coupon_over_burn',
  'coupon_over_burns',
  'orphan_reservations',
  'orphan_active_reservations',
  'ledger_mismatch',
  'ledger_stock_mismatch',
  'stock_movement_mismatch',
  'webhook_recovery',
  'webhook_recovery_rate',
  'duplicate_cart_lines',
  'webhook_recovery_pending',
  'paid_without_capture',
  'refund_exceeding_capture',
  'negative_net_paid',
  'payment_reference_reused',
  'pending_payments_older_than_bound',
  'captured_not_received_open_beyond_bound',
  'over_captured_orders',
  'authorized_not_settled',
  'webhook_unrecovered',
  'payment_webhook_recovery',
  'webhook_success',
  'webhook_succeeded',
]);
// Free-text diagnostic rows from invariants.sql, not counters.
const INVARIANT_NOTE_KEYS = new Set(['webhook_recovery_reason']);

function canonicalInvariants() {
  return {
    negative_stock: NA,
    oversold_orders: NA,
    duplicate_captures: NA,
    coupon_reuse: NA,
    deadlocks: NA,
  };
}

/**
 * Validate and merge one named invariant row. Unknown names and malformed
 * values are never silently coerced: a missing counter stays N/A (-1), and
 * only integer counts >= 0, the -1 sentinel or the textual N/A sentinel are
 * accepted.
 */
function mergeInvariantRow(counters, metric, value) {
  const key = String(metric || '').trim();
  const text = String(value ?? '').trim();
  if (!key || !Object.prototype.hasOwnProperty.call(counters, key)) return false;
  if (!/^-?\d+$/.test(text)) {
    // Adapters may spell the N/A sentinel as text (N/A, n/a, NA).
    if (/^n\/?a$/i.test(text)) {
      counters[key] = NA;
      return true;
    }
    return false;
  }
  const number = Number(text);
  if (!Number.isInteger(number) || number < -1) return false;
  counters[key] = number;
  return true;
}

/**
 * Post-parse alias normalization: platform-specific names feed the canonical
 * counters when the canonical row itself is N/A.
 */
function normalizeInvariantAliases(counters) {
  if (counters.oversold_orders === NA && counters.oversold_units >= 0) {
    counters.oversold_orders = counters.oversold_units;
  }
  if (counters.coupon_reuse === NA) {
    const overBurn = counters.coupon_over_burns >= 0
      ? counters.coupon_over_burns
      : counters.coupon_over_burn;
    if (overBurn >= 0) counters.coupon_reuse = overBurn;
  }
  return counters;
}

function invariantRequiredMissing(counters = {}) {
  return REQUIRED_INVARIANTS.filter((key) => counters[key] !== 0 && !(counters[key] > 0));
}

function parseInvariantRows(text, orderedNames = []) {
  const counters = canonicalInvariants();
  const rows = [];
  const bareNumbers = [];
  const unknown_rows = [];
  const invalid_rows = [];
  const notes = {};
  const record = (metric, value, rawLine) => {
    const key = String(metric || '').trim();
    if (!key) {
      unknown_rows.push(rawLine);
      return false;
    }
    if (INVARIANT_NOTE_KEYS.has(key)) {
      notes[key] = String(value ?? '').trim();
      return true;
    }
    if (!Object.prototype.hasOwnProperty.call(counters, key)) {
      if (!KNOWN_INVARIANT_COUNTERS.has(key)) {
        unknown_rows.push(rawLine);
        return false;
      }
      counters[key] = NA;
    }
    const ok = mergeInvariantRow(counters, key, value);
    if (!ok) invalid_rows.push(rawLine);
    return ok;
  };
  for (const line of String(text || '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('--')) continue;
    if (trimmed.includes('|')) {
      const [metric, value] = trimmed.split('|');
      rows.push([metric, value]);
      record(metric, value, trimmed);
    } else if (trimmed.includes('\t')) {
      const [metric, value] = trimmed.split('\t');
      rows.push([metric, value]);
      record(metric, value, trimmed);
    } else if (/^-?\d+$/.test(trimmed)) {
      const number = Number(trimmed);
      if (number < -1) invalid_rows.push(trimmed);
      else bareNumbers.push(number);
    }
  }
  if (bareNumbers.length && orderedNames.length) {
    orderedNames.forEach((name, i) => {
      if (i >= bareNumbers.length) return;
      record(name, bareNumbers[i], `${name}=${bareNumbers[i]}`);
    });
  } else if (bareNumbers.length && !orderedNames.length) {
    for (const value of bareNumbers) {
      if (value >= 0) invalid_rows.push(`unnamed bare invariant value: ${value}`);
    }
  }
  normalizeInvariantAliases(counters);
  return {
    counters,
    rows,
    bare_numbers: bareNumbers,
    ordered_names: orderedNames,
    unknown_rows,
    invalid_rows,
    notes,
  };
}

/**
 * Cumulative deadlock counter from a db-before/db-after snapshot.
 * PostgreSQL exposes pg_stat_database.deadlocks; MySQL exposes
 * Innodb_deadlocks in SHOW GLOBAL STATUS. Both are instance-lifetime counters.
 */
function deadlockCounterFromSnapshot(snapshot) {
  if (!snapshot || snapshot.status !== 'ok' || !snapshot.data) return null;
  const candidates = [
    snapshot.data.db && snapshot.data.db.deadlocks,
    snapshot.data.status && snapshot.data.status.Innodb_deadlocks,
  ];
  for (const candidate of candidates) {
    const value = Number(candidate);
    if (Number.isFinite(value)) return value;
  }
  return null;
}

function readDeadlockBaseline(runDir) {
  const text = readFileIfExists(path.join(runDir, 'db-before.json'));
  if (!text) return null;
  try {
    return deadlockCounterFromSnapshot(JSON.parse(text));
  } catch {
    return null;
  }
}

/**
 * Replace a cumulative deadlock counter with the delta since the baseline.
 * A counter reset (database restart) can make the raw delta negative; the
 * meaningful per-run value is then zero. Without a baseline the raw counter
 * is kept and reported as such.
 */
function applyDeadlockDelta(counters, baseline) {
  if (!counters || !Number.isFinite(counters.deadlocks) || counters.deadlocks < 0) {
    return { raw: null, baseline: null, delta: null, available: false };
  }
  const raw = counters.deadlocks;
  if (!Number.isFinite(baseline) || baseline < 0) {
    return { raw, baseline: null, delta: null, available: false };
  }
  const delta = Math.max(0, raw - baseline);
  counters.deadlocks = delta;
  return { raw, baseline, delta, available: true };
}


async function cmdInvariants(opts) {
  const runDir = path.resolve(opts['run-dir']);
  const platform = opts.platform;
  const tablePrefix = val(opts, 'table-prefix', 'wp_');
  const sqlFile = path.join(bench.adapterDir(platform), 'invariants.sql');
  const outFile = path.join(runDir, 'invariants.json');
  if (!bench.fileExists(sqlFile)) {
    if (!flag(opts, 'dry-run')) {
      bench.ensureDir(runDir);
      bench.writeJson(outFile, { status: 'N/A', reason: `no invariants.sql for ${platform}`, counters: canonicalInvariants() });
    }
    process.stderr.write(`[bench] invariants: N/A (no invariants.sql for ${platform})\n`);
    return;
  }
  let sql = fs.readFileSync(sqlFile, 'utf8').replace(/\{\{prefix\}\}/g, tablePrefix);
  const target = findDbContainer(platform);
  const orderedNames = [...sql.matchAll(/--\s*@invariant\s+([A-Za-z_][\w]*)/g)].map((m) => m[1]);

  if (flag(opts, 'dry-run')) {
    process.stdout.write(`[dry-run] run adapters/${platform}/invariants.sql through ${target ? `${target.engine} in ${target.name}` : 'no database (N/A)'} -> ${outFile}\n`);
    return;
  }
  bench.ensureDir(runDir);
  if (!target) {
    bench.writeJson(outFile, { status: 'N/A', reason: 'no database container', counters: canonicalInvariants() });
    process.stderr.write('[bench] invariants: N/A (no database container)\n');
    return;
  }

  // WooCommerce blocks are marked with -- @invariant NAME and return one
  // scalar each; MySQL prints them in order, so the markers are the map.
  const res = target.engine === 'postgres'
    ? dockerExecInput(target.name, 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -X -q -A -t -F "|" -v ON_ERROR_STOP=1 -f -', sql)
    : dockerExecInput(target.name, 'mysql -N -B -u"$MYSQL_USER" -p"$MYSQL_PASSWORD" "$MYSQL_DATABASE"', sql);

  if (res.status !== 0) {
    const reason = String(res.stderr || res.error?.message || 'SQL failed').slice(0, 2000);
    bench.writeJson(outFile, {
      status: 'error', engine: target.engine, container: target.name,
      reason, counters: canonicalInvariants(),
    });
    process.stderr.write(`[bench] invariants: ERROR (${reason.split('\n')[0]})\n`);
    process.exitCode = 1;
    return;
  }
  const parsed = parseInvariantRows(res.stdout, orderedNames);
  const deadlock = applyDeadlockDelta(parsed.counters, readDeadlockBaseline(runDir));
  const measured = Object.entries(parsed.counters).filter(([, v]) => v !== NA).length;
  const requiredMissing = invariantRequiredMissing(parsed.counters);
  const reasons = [];
  if (requiredMissing.length) reasons.push(`required invariants are N/A (-1): ${requiredMissing.join(', ')}`);
  if (parsed.invalid_rows.length) reasons.push(`invalid invariant rows: ${parsed.invalid_rows.slice(0, 5).join('; ')}`);
  if (parsed.unknown_rows.length) reasons.push(`unrecognized invariant rows: ${parsed.unknown_rows.slice(0, 5).join('; ')}`);
  const result = {
    status: requiredMissing.length ? 'partial' : 'ok',
    engine: target.engine,
    container: target.name,
    table_prefix: target.engine === 'mysql' ? tablePrefix : null,
    counters: parsed.counters,
    deadlocks: deadlock,
    rows: parsed.rows,
    bare_numbers: parsed.bare_numbers,
    ordered_names: parsed.ordered_names,
    unknown_rows: parsed.unknown_rows,
    invalid_rows: parsed.invalid_rows,
    notes: parsed.notes,
    required_missing: requiredMissing,
    quality_issue: requiredMissing.length > 0,
    reason: reasons.length ? reasons.join('; ') : null,
  };
  bench.writeJson(outFile, result);
  process.stderr.write(`[bench] invariants: ${result.status} (${measured}/${Object.keys(parsed.counters).length} counters${requiredMissing.length ? `; N/A required: ${requiredMissing.join(', ')}` : ''}) -> ${outFile}\n`);
}

/* ------------------------------------------------------------------------- */
/* correctness oracles                                                       */
/* ------------------------------------------------------------------------- */

/**
 * Parse psql/mysql rows shaped as `key|value[|reason]`.
 * `oracle.<name>` rows are zero-tolerance invariants; `payment_state.<state>`
 * rows are informational counts. Anything else is recorded as invalid, never
 * silently coerced into an oracle.
 */
const ORACLE_CLASSIFICATIONS = new Set(['expected_fault', 'product_bug', 'warning']);

/**
 * Strict non-negative integer count parser. An empty or malformed field must
 * stay invalid, never coerce to 0 (`Number('') === 0` was the old bug).
 */
function parseOracleCount(text) {
  const raw = String(text ?? '').trim();
  if (!/^\d+$/.test(raw)) return null;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : null;
}

function parseOracleRows(text, { delimiter = '|' } = {}) {
  const oracles = {};
  const paymentStates = {};
  const classification = {
    expected_fault: 0,
    product_bug: 0,
    warning: 0,
    by_scenario: {},
    rows: [],
  };
  const invalid = [];
  for (const raw of String(text || '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('--') || line.startsWith('#')) continue;
    const parts = line.split(delimiter);
    if (parts.length < 2) { invalid.push(line.slice(0, 200)); continue; }
    const key = parts[0].trim();
    const rawValue = parts[1].trim();
    const rest = parts.length > 2 ? parts.slice(2).join('|').trim() : '';
    if (key.startsWith('oracle.')) {
      const name = key.slice('oracle.'.length);
      // Explicit failure row: `oracle.<name>|error|SQLSTATE 42P01: ...`.
      if (!name) { invalid.push(line.slice(0, 200)); continue; }
      if (rawValue === 'error') {
        oracles[name] = { value: null, status: 'error', reason: rest || 'oracle query failed' };
        continue;
      }
      if (rawValue.toLowerCase() === 'n/a') {
        oracles[name] = { value: null, status: 'N/A', reason: rest || 'oracle not mapped' };
        continue;
      }
      const value = parseOracleCount(rawValue);
      if (value === null) { invalid.push(line.slice(0, 200)); continue; }
      const status = rest.toLowerCase() === 'n/a' ? 'N/A' : 'ok';
      oracles[name] = {
        value,
        status,
        reason: rest && rest.toLowerCase() !== 'ok' && status !== 'N/A' ? rest : null,
      };
    } else if (key.startsWith('oracle_class.')) {
      const value = parseOracleCount(rawValue);
      const [kind, scenario, ...more] = key.slice('oracle_class.'.length).split('.');
      const oracle = more.join('.');
      if (!ORACLE_CLASSIFICATIONS.has(kind) || !scenario || !oracle || value === null) {
        invalid.push(line.slice(0, 200));
        continue;
      }
      classification[kind] += value;
      const bucket = classification.by_scenario[scenario]
        || (classification.by_scenario[scenario] = { expected_fault: 0, product_bug: 0, warning: 0 });
      bucket[kind] += value;
      classification.rows.push({ classification: kind, scenario, oracle, value });
    } else if (key.startsWith('payment_state.')) {
      const value = parseOracleCount(rawValue);
      if (value === null) { invalid.push(line.slice(0, 200)); continue; }
      paymentStates[key.slice('payment_state.'.length)] = value;
    } else {
      invalid.push(line.slice(0, 200));
    }
  }
  return { oracles, payment_states: paymentStates, oracle_classification: classification, invalid };
}

/** SQLSTATE from psql's verbose `ERROR:  42P01: ...` output, when present. */
function sqlStateFromError(text) {
  const match = /(?:ERROR|FATAL|PANIC):\s*([0-9A-Z]{5}):/.exec(String(text || ''))
    || /\b([0-9A-Z]{5}):\s/.exec(String(text || ''));
  return match ? match[1] : null;
}

function shortSqlError(text, limit = 300) {
  const line = String(text || '').split(/\r?\n/).map((l) => l.trim()).find(Boolean) || 'oracle query failed';
  return line.slice(0, limit);
}

/**
 * Turn parsed rows into the final oracle map.
 *
 * Contract: every mapped oracle is `pass` (0), `violation` (>0) or `error`.
 * A missing row for a mapped oracle is an error, never N/A. N/A is reserved
 * for a platform/oracle that is not mapped at all, which is decided before
 * this function runs.
 */
function finalizeOracleResults(parsed, expected, { sqlError = null } = {}) {
  const oracles = {};
  if (sqlError) {
    const state = sqlStateFromError(sqlError);
    const short = shortSqlError(sqlError);
    const reason = `${state ? `SQLSTATE ${state}: ` : ''}${short}`;
    for (const name of expected) oracles[name] = { value: null, status: 'error', reason };
    return { oracles, status: 'error', reason };
  }
  for (const name of expected) {
    const row = parsed.oracles[name];
    if (!row) {
      oracles[name] = { value: null, status: 'error', reason: 'oracle did not return a row' };
    } else if (row.status === 'error') {
      oracles[name] = { value: null, status: 'error', reason: row.reason || 'oracle query failed' };
    } else if (row.status === 'N/A') {
      oracles[name] = { value: null, status: 'N/A', reason: row.reason || 'oracle not mapped' };
    } else if (typeof row.value !== 'number' || !Number.isFinite(row.value) || row.value < 0) {
      oracles[name] = { value: null, status: 'error', reason: 'oracle returned no numeric count' };
    } else {
      oracles[name] = {
        value: row.value,
        status: row.value === 0 ? 'pass' : 'violation',
        reason: row.reason || null,
      };
    }
  }
  const errors = Object.entries(oracles).filter(([, row]) => row.status === 'error').map(([name]) => name);
  const na = Object.entries(oracles).filter(([, row]) => row.status === 'N/A').map(([name]) => name);
  return {
    oracles,
    status: errors.length ? 'error' : (expected.length && na.length === expected.length ? 'N/A' : 'ok'),
    reason: errors.length
      ? `oracle errors: ${errors.join(', ')}`
      : (expected.length && na.length === expected.length ? `oracles not mapped: ${na.join(', ')}` : null),
  };
}

function normalizeDialect(value) {
  const text = String(value ?? '').trim().toLowerCase();
  if (['postgres', 'postgresql', 'pg'].includes(text)) return 'postgres';
  if (['mysql', 'mariadb'].includes(text)) return 'mysql';
  throw new Error(`unsupported SQL dialect: ${JSON.stringify(value)} (expected postgres or mysql)`);
}

/**
 * Split commerce-oracles.sql into named blocks. See the file header for the
 * @oracle/@requires/@identifiers/@dialect/@end format.
 */
function parseOracleSqlFile(text) {
  const defs = [];
  let current = null;
  let dialect = null;
  let buffer = [];
  const flushBody = () => {
    if (current && dialect && buffer.length) {
      current.dialects[dialect] = (current.dialects[dialect] || '') + `${buffer.join('\n')}\n`;
    }
    buffer = [];
  };
  const flushDef = () => {
    if (!current) return;
    flushBody();
    defs.push(current);
    current = null;
    dialect = null;
  };
  for (const raw of String(text || '').split(/\r?\n/)) {
    const marker = /^--\s*@([\w-]+)\s*(.*)$/.exec(raw.trim());
    if (marker) {
      const kind = marker[1];
      const rest = marker[2].trim();
      if (kind === 'oracle') {
        flushDef();
        current = {
          name: rest,
          requires: [],
          identifiers: [],
          dialects: {},
          aux: false,
          allowEmpty: false,
        };
      } else if (current && kind === 'requires') {
        current.requires = rest.split(/\s+/).filter(Boolean);
      } else if (current && kind === 'identifiers') {
        current.identifiers = rest.split(/\s+/).filter(Boolean);
      } else if (current && kind === 'dialect') {
        flushBody();
        dialect = normalizeDialect(rest);
      } else if (current && kind === 'aux') {
        current.aux = true;
      } else if (current && kind === 'allow-empty') {
        current.allowEmpty = true;
      } else if (current && kind === 'end') {
        flushDef();
      }
      continue;
    }
    if (current && dialect) buffer.push(raw);
  }
  flushDef();
  const seen = new Set();
  for (const def of defs) {
    if (!def.name) throw new Error('oracle block without a name');
    if (seen.has(def.name)) throw new Error(`duplicate oracle block: ${def.name}`);
    seen.add(def.name);
    if (!Object.keys(def.dialects).length) throw new Error(`oracle ${def.name} has no SQL body`);
  }
  return defs;
}

/**
 * Resolve the platform's oracle config: adapters/<platform>/oracles.json when
 * present, else matrix.yaml oracles.platforms.<platform>.
 */
function loadOracleConfig(matrix, platform, adapterDir = bench.adapterDir(platform)) {
  const file = path.join(adapterDir, 'oracles.json');
  if (bench.fileExists(file)) {
    const raw = bench.readJson(file);
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new Error(`${path.relative(bench.REPO_ROOT, file)} must be a JSON object`);
    }
    const engine = raw.engine ? normalizeDialect(raw.engine) : null;
    const dialect = normalizeDialect(raw.dialect || raw.engine || 'postgres');
    if (engine && engine !== dialect) {
      throw new Error(`${path.relative(bench.REPO_ROOT, file)}: engine ${engine} does not match dialect ${dialect}`);
    }
    const mapping = raw.mapping && typeof raw.mapping === 'object' && !Array.isArray(raw.mapping)
      ? raw.mapping : {};
    for (const [key, value] of Object.entries(mapping)) {
      if (!['string', 'number', 'boolean'].includes(typeof value)) {
        throw new Error(`${path.relative(bench.REPO_ROOT, file)}: mapping.${key} must be a scalar`);
      }
    }
    const unsupported = raw.unsupported && typeof raw.unsupported === 'object' && !Array.isArray(raw.unsupported)
      ? raw.unsupported : {};
    for (const [key, reason] of Object.entries(unsupported)) {
      if (typeof reason !== 'string' || !reason.trim()) {
        throw new Error(`${path.relative(bench.REPO_ROOT, file)}: unsupported.${key} needs a reason`);
      }
    }
    const views = Array.isArray(raw.views) ? raw.views : [];
    for (const [i, view] of views.entries()) {
      if (!view || typeof view.name !== 'string' || typeof view.sql !== 'string' || !view.name.trim() || !view.sql.trim()) {
        throw new Error(`${path.relative(bench.REPO_ROOT, file)}: views[${i}] needs {name, sql}`);
      }
    }
    return {
      engine: dialect,
      dialect,
      mapping,
      unsupported,
      views,
      source: path.relative(bench.REPO_ROOT, file),
    };
  }
  const entry = matrix?.oracles?.platforms?.[platform];
  if (!entry) return null;
  return {
    engine: normalizeDialect(entry.engine || 'postgres'),
    dialect: normalizeDialect(entry.dialect || entry.engine || 'postgres'),
    mapping: entry.mapping && typeof entry.mapping === 'object' ? entry.mapping : {},
    unsupported: {},
    views: [],
    source: 'matrix.yaml oracles.platforms',
  };
}

/** Validate and quote one (possibly dotted) SQL identifier for the dialect. */
function quoteOracleIdentifier(value, dialect) {
  const parts = String(value ?? '').trim().split('.');
  if (!parts.length || parts.some((part) => !/^[A-Za-z_][A-Za-z0-9_$]*$/.test(part))) {
    throw new Error(`invalid SQL identifier: ${JSON.stringify(value)}`);
  }
  return parts.map((part) => (dialect === 'mysql' ? `\`${part}\`` : `"${part}"`)).join('.');
}

/**
 * Render one oracle block for one dialect. Keys listed as unsupported are
 * never interpolated: the block is N/A with the adapter's reason.
 */
function renderOracleBlock(def, { dialect, mapping = {}, unsupported = {} } = {}) {
  const body = def.dialects[dialect];
  if (!body) {
    return { status: 'N/A', reason: `oracle ${def.name} has no ${dialect} definition` };
  }
  for (const key of def.requires) {
    if (Object.prototype.hasOwnProperty.call(unsupported, key)) {
      return { status: 'N/A', reason: unsupported[key] || `mapping key ${key} is unsupported` };
    }
    if (mapping[key] === undefined || mapping[key] === null || mapping[key] === '') {
      return { status: 'N/A', reason: `mapping key ${key} is not provided` };
    }
  }
  let sql = body;
  try {
    for (const key of def.requires) {
      const raw = String(mapping[key]);
      const replacement = def.identifiers.includes(key)
        ? quoteOracleIdentifier(raw, dialect)
        : raw;
      sql = sql.split(`{{${key}}}`).join(replacement);
    }
  } catch (error) {
    return { status: 'error', reason: error.message };
  }
  const leftover = [...new Set([...sql.matchAll(/\{\{\s*([A-Za-z_][\w]*)\s*\}\}/g)].map((m) => m[1]))];
  if (leftover.length) {
    return { status: 'error', reason: `unresolved placeholders: ${leftover.join(', ')}` };
  }
  return { status: 'ok', sql };
}

/**
 * Render compatibility views as an ordered CTE body: `"v1" AS (...), "v2" AS
 * (...)`. CTEs work on PostgreSQL and MySQL, leave no objects behind, and can
 * be referenced more than once (MySQL errors 1137 for a reused TEMPORARY
 * TABLE). The caller injects this into each oracle statement.
 */
function renderOracleViews(views, { dialect, mapping = {}, unsupported = {} } = {}) {
  const ctes = [];
  for (const view of views || []) {
    const name = quoteOracleIdentifier(view.name, dialect);
    let sql = String(view.sql);
    const keys = [...new Set([...sql.matchAll(/\{\{\s*([A-Za-z_][\w]*)\s*\}\}/g)].map((m) => m[1]))];
    for (const key of keys) {
      if (Object.prototype.hasOwnProperty.call(unsupported, key)) {
        throw new Error(`view ${view.name} requires unsupported key ${key}: ${unsupported[key]}`);
      }
      if (mapping[key] === undefined || mapping[key] === null || mapping[key] === '') {
        throw new Error(`view ${view.name} requires unmapped key ${key}`);
      }
      sql = sql.split(`{{${key}}}`).join(String(mapping[key]));
    }
    if (/\{\{\s*[A-Za-z_][\w]*\s*\}\}/.test(sql)) {
      throw new Error(`view ${view.name} has unresolved placeholders`);
    }
    ctes.push(`${name} AS (${sql})`);
  }
  return ctes.join(',\n');
}

/** Prepend the view CTEs to an oracle statement, chaining an existing WITH. */
function injectOracleViews(viewCtes, sql) {
  if (!viewCtes) return sql;
  const text = String(sql);
  const match = /^\s*WITH\s+/i.exec(text);
  if (match) {
    return `${text.slice(0, match.index)}WITH ${viewCtes},\n${text.slice(match.index + match[0].length)}`;
  }
  return `WITH ${viewCtes}\n${text}`;
}

/**
 * Run start for age-bound oracles: db-before.json captured_at, else
 * config.json created_at. Rejects unparsable or absurd future timestamps.
 */
function runStartedAtFromRunDir(runDir) {
  const invalid = [];
  for (const [file, key] of [['db-before.json', 'captured_at'], ['config.json', 'created_at']]) {
    const text = readFileIfExists(path.join(runDir, file));
    if (!text) continue;
    let doc;
    try { doc = JSON.parse(text); } catch { invalid.push(`${file}: invalid JSON`); continue; }
    const candidate = doc?.[key];
    if (!candidate) continue;
    const ms = Date.parse(candidate);
    if (!Number.isFinite(ms)) { invalid.push(`${file}.${key}: ${JSON.stringify(candidate)}`); continue; }
    if (ms > Date.now() + 3600 * 1000) { invalid.push(`${file}.${key}: in the future`); continue; }
    return { iso: new Date(ms).toISOString(), source: `${file}.${key}` };
  }
  return {
    iso: null,
    source: null,
    reason: invalid.length
      ? `invalid run start (${invalid.join('; ')})`
      : 'no db-before.captured_at or config.created_at',
  };
}

/** SQL literal value for the dialect; both are UTC, no timezone ambiguity. */
function formatRunStartedAt(iso, dialect) {
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) throw new Error(`invalid run start: ${JSON.stringify(iso)}`);
  return dialect === 'mysql'
    ? date.toISOString().slice(0, 19).replace('T', ' ')
    : date.toISOString();
}

function mergeOracleClassification(target, source) {
  for (const kind of ['expected_fault', 'product_bug', 'warning']) {
    target[kind] += Number(source[kind]) || 0;
  }
  for (const [scenario, counts] of Object.entries(source.by_scenario || {})) {
    const bucket = target.by_scenario[scenario]
      || (target.by_scenario[scenario] = { expected_fault: 0, product_bug: 0, warning: 0 });
    for (const kind of ['expected_fault', 'product_bug', 'warning']) {
      bucket[kind] += Number(counts[kind]) || 0;
    }
  }
  target.rows.push(...(source.rows || []));
}

async function cmdOracles(opts) {
  const runDir = path.resolve(opts['run-dir']);
  const platform = opts.platform;
  const outFile = path.join(runDir, 'oracles.json');
  const matrixFile = path.join(bench.REPO_ROOT, 'matrix.yaml');
  const matrix = bench.loadYamlTolerant(matrixFile).data || {};
  const sqlFile = opts['sql-file']
    ? path.resolve(opts['sql-file'])
    : path.resolve(bench.REPO_ROOT, matrix.oracles?.sql || path.relative(bench.REPO_ROOT, COMMERCE_ORACLES_SQL_FILE));

  const writeStatus = (status, reason, extra = {}) => {
    bench.ensureDir(runDir);
    bench.writeJson(outFile, {
      captured_at: new Date().toISOString(),
      platform,
      status,
      reason,
      oracles: {},
      auxiliary: {},
      payment_states: {},
      oracle_classification: {
        expected_fault: 0, product_bug: 0, warning: 0, by_scenario: {}, rows: [],
      },
      violations: [],
      ...extra,
    });
    process.stderr.write(`[bench] oracles: ${status} (${reason})\n`);
    if (status === 'error') process.exitCode = 1;
  };

  if (!bench.fileExists(sqlFile)) return writeStatus('error', `oracle SQL not found: ${sqlFile}`);
  let defs;
  try {
    defs = parseOracleSqlFile(fs.readFileSync(sqlFile, 'utf8'));
  } catch (error) {
    return writeStatus('error', `could not parse ${path.relative(bench.REPO_ROOT, sqlFile)}: ${error.message}`);
  }
  const coreNames = defs.filter((def) => !def.aux).map((def) => def.name);
  let config;
  try {
    config = loadOracleConfig(matrix, platform);
  } catch (error) {
    const oracles = {};
    for (const name of coreNames) oracles[name] = { value: null, status: 'error', reason: error.message };
    return writeStatus('error', error.message, { oracles });
  }
  if (!config) {
    const reason = `no oracle mapping for ${platform} (adapter oracles.json absent and no matrix.yaml mapping)`;
    const oracles = {};
    for (const name of coreNames) oracles[name] = { value: null, status: 'N/A', reason };
    return writeStatus('N/A', reason, { oracles });
  }

  // run_started_at is runner-owned: an adapter mapping can never spoof it.
  const runStart = runStartedAtFromRunDir(runDir);
  const oracleMapping = { ...config.mapping };
  delete oracleMapping.run_started_at;
  if (runStart.iso) {
    oracleMapping.run_started_at = formatRunStartedAt(runStart.iso, config.dialect);
  }

  if (flag(opts, 'dry-run')) {
    process.stdout.write(
      `[dry-run] oracles ${platform} dialect=${config.dialect} mapping=${config.source} blocks=${defs.length} `
      + `run_started_at=${runStart.iso || 'N/A'} (${runStart.source || runStart.reason}) -> ${outFile}\n`,
    );
    for (const def of defs) {
      let rendered = renderOracleBlock(def, {
        dialect: config.dialect, mapping: oracleMapping, unsupported: config.unsupported,
      });
      if (!runStart.iso && def.requires.includes('run_started_at')) {
        rendered = { status: 'error', reason: `run_started_at unavailable: ${runStart.reason}` };
      }
      process.stdout.write(
        `[dry-run] ${def.aux ? 'aux ' : ''}${def.name}: ${rendered.status}`
        + `${rendered.reason ? ` (${rendered.reason.split('\n')[0].slice(0, 160)})` : ''}\n`,
      );
    }
    return;
  }

  const target = findDbContainer(platform);
  if (!target) return writeStatus('N/A', 'no database container');
  if (target.engine !== config.engine) {
    return writeStatus('N/A', `oracle mapping expects ${config.engine}, ${platform} runs ${target.engine}`, {
      engine: target.engine, container: target.name, dialect: config.dialect,
    });
  }

  let viewCtes = '';
  try {
    viewCtes = renderOracleViews(config.views, {
      dialect: config.dialect, mapping: oracleMapping, unsupported: config.unsupported,
    });
  } catch (error) {
    const oracles = {};
    for (const name of coreNames) oracles[name] = { value: null, status: 'error', reason: `views: ${error.message}` };
    return writeStatus('error', `compatibility views failed: ${error.message}`, {
      engine: target.engine, container: target.name, dialect: config.dialect, oracles,
      mapping_source: config.source,
    });
  }

  const oracles = {};
  const auxiliary = {};
  const paymentStates = {};
  const classification = {
    expected_fault: 0, product_bug: 0, warning: 0, by_scenario: {}, rows: [],
  };
  const invalidRows = [];
  for (const def of defs) {
    let rendered = renderOracleBlock(def, {
      dialect: config.dialect, mapping: oracleMapping, unsupported: config.unsupported,
    });
    if (!runStart.iso && def.requires.includes('run_started_at')) {
      rendered = { status: 'error', reason: `run_started_at unavailable: ${runStart.reason}` };
    }
    if (rendered.status === 'N/A') {
      if (def.aux) auxiliary[def.name] = { status: 'N/A', reason: rendered.reason };
      else oracles[def.name] = { value: null, status: 'N/A', reason: rendered.reason };
      continue;
    }
    if (rendered.status === 'error') {
      if (def.aux) auxiliary[def.name] = { status: 'error', reason: rendered.reason };
      else oracles[def.name] = { value: null, status: 'error', reason: rendered.reason };
      continue;
    }
    const script = injectOracleViews(viewCtes, rendered.sql);
    const res = config.dialect === 'postgres'
      ? dockerExecInput(target.name, 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -X -q -A -t -F "|" -v ON_ERROR_STOP=1 -f -', script, 120000)
      : dockerExecInput(target.name, 'mysql -N -B -u"$MYSQL_USER" -p"$MYSQL_PASSWORD" "$MYSQL_DATABASE"', script, 120000);
    if (res.status !== 0) {
      const sqlError = String(res.stderr || res.error?.message || `${def.name} query failed`);
      if (def.aux) {
        auxiliary[def.name] = { status: 'error', reason: `${sqlStateFromError(sqlError) ? `SQLSTATE ${sqlStateFromError(sqlError)}: ` : ''}${shortSqlError(sqlError)}` };
      } else {
        const finalized = finalizeOracleResults({ oracles: {} }, [def.name], { sqlError });
        Object.assign(oracles, finalized.oracles);
      }
      continue;
    }
    // mysql -B frames rows with tabs; psql is told to use '|'.
    const parsed = parseOracleRows(res.stdout, {
      delimiter: config.dialect === 'mysql' ? '\t' : '|',
    });
    invalidRows.push(...parsed.invalid);
    Object.assign(paymentStates, parsed.payment_states);
    mergeOracleClassification(classification, parsed.oracle_classification);
    if (def.aux) {
      const hasRows = Object.keys(parsed.oracles).length
        || parsed.oracle_classification.rows.length
        || Object.keys(parsed.payment_states).length;
      auxiliary[def.name] = hasRows || def.allowEmpty
        ? { status: 'ok', reason: null }
        : { status: 'error', reason: 'auxiliary oracle returned no rows' };
    } else {
      const finalized = finalizeOracleResults(parsed, [def.name]);
      Object.assign(oracles, finalized.oracles);
    }
  }

  const violations = Object.entries(oracles)
    .filter(([, row]) => row.status === 'violation').map(([name]) => name);
  const errorNames = Object.entries(oracles)
    .filter(([, row]) => row.status === 'error').map(([name]) => name);
  const auxErrors = Object.entries(auxiliary)
    .filter(([, row]) => row.status === 'error').map(([name]) => name);
  const allNa = coreNames.length > 0 && coreNames.every((name) => oracles[name]?.status === 'N/A');
  const invalidReason = invalidRows.length
    ? `${invalidRows.length} row(s) were not a recognized oracle format: ${invalidRows.slice(0, 3).join('; ')}`
    : null;
  const reason = errorNames.length || auxErrors.length
    ? `oracle errors: ${[...errorNames, ...auxErrors].join(', ')}`
    : allNa ? `all mapped oracles are N/A: ${coreNames.join(', ')}`
      : invalidReason;
  const status = errorNames.length || auxErrors.length || invalidReason
    ? 'error' : allNa ? 'N/A' : 'ok';
  const result = {
    captured_at: new Date().toISOString(),
    platform,
    engine: target.engine,
    dialect: config.dialect,
    container: target.name,
    sql_file: path.relative(bench.REPO_ROOT, sqlFile),
    mapping_source: config.source,
    run_started_at: runStart.iso,
    run_started_at_source: runStart.source,
    views: (config.views || []).map((view) => view.name),
    status,
    reason,
    oracles,
    auxiliary,
    payment_states: paymentStates,
    oracle_classification: classification,
    violations,
  };
  bench.writeJson(outFile, result);
  process.stderr.write(
    `[bench] oracles: ${status} (${Object.keys(oracles).length} oracle(s), ${violations.length} violation(s)) -> ${outFile}\n`,
  );
  if (status === 'error') process.exitCode = 1;
}

/* ------------------------------------------------------------------------- */
/* init / all                                                                */
/* ------------------------------------------------------------------------- */

function cmdInit(opts) {
  const runDir = path.resolve(opts['run-dir']);
  if (flag(opts, 'dry-run')) {
    process.stdout.write(`[dry-run] create ${runDir}/config.json\n`);
    return;
  }
  bench.ensureDir(runDir);
  const config = {
    platform: opts.platform,
    profile: opts.profile,
    phase: opts.phase,
    families: opts.families ? String(opts.families).split(',').filter(Boolean) : [],
    duration_seconds: opts.duration === undefined ? null : Number(opts.duration),
    created_at: new Date().toISOString(),
    cgroup: {
      sut: CGROUP_LAYOUT === 'slice' ? SUT_CGROUP : `bench-${opts.platform}`,
      generator: CGROUP_LAYOUT === 'slice' ? GENERATOR_CGROUP : 'bench-generator',
      layout: CGROUP_LAYOUT,
      root: CGROUP_ROOT,
    },
    k6_target: 'http://127.0.0.1:8080',
    na_sentinel: NA,
    secrets_recorded: false,
  };
  bench.writeJson(path.join(runDir, 'config.json'), config);
  process.stderr.write(`[bench] init: ${runDir}\n`);
}

async function main(argv) {
  const sub = argv[0];
  const rest = argv.slice(1);
  if (!sub || sub === '-h' || sub === '--help') { usage(); return; }
  if (sub === 'resources') {
    return cmdResources(parseOptions(rest, {
      flags: new Set(['once', 'dry-run']),
      values: new Set(['run-dir', 'platform', 'duration', 'interval']),
      required: ['run-dir', 'platform'],
    }));
  }
  if (sub === 'containers') {
    return cmdContainers(parseOptions(rest, {
      flags: new Set(['once', 'dry-run']),
      values: new Set(['run-dir', 'platform', 'samples', 'interval']),
      required: ['run-dir', 'platform'],
    }));
  }
  if (sub === 'redis') {
    return cmdRedis(parseOptions(rest, {
      flags: new Set(['dry-run']),
      values: new Set(['run-dir', 'platform']),
      required: ['run-dir', 'platform'],
    }));
  }
  if (sub === 'db') {
    return cmdDb(parseOptions(rest, {
      flags: new Set(['dry-run']),
      values: new Set(['run-dir', 'platform', 'label']),
      required: ['run-dir', 'platform', 'label'],
    }));
  }
  if (sub === 'nginx') {
    return cmdNginx(parseOptions(rest, {
      flags: new Set(['dry-run']),
      values: new Set(['run-dir', 'platform', 'tail', 'max-bytes', 'since']),
      required: ['run-dir', 'platform'],
    }));
  }
  if (sub === 'logs') {
    return cmdLogs(parseOptions(rest, {
      flags: new Set(['dry-run']),
      values: new Set(['run-dir', 'platform', 'services', 'since', 'max-bytes']),
      required: ['run-dir', 'platform'],
    }));
  }
  if (sub === 'oracles') {
    return cmdOracles(parseOptions(rest, {
      flags: new Set(['dry-run']),
      values: new Set(['run-dir', 'platform', 'sql-file']),
      required: ['run-dir', 'platform'],
    }));
  }
  if (sub === 'pg-stat') {
    return cmdPgStat(parseOptions(rest, {
      flags: new Set(['dry-run', 'force']),
      values: new Set(['run-dir', 'platform']),
      required: ['run-dir', 'platform'],
    }));
  }
  if (sub === 'k6') {
    return cmdK6(parseOptions(rest, {
      flags: new Set(['dry-run']),
      values: new Set(['run-dir', 'summary']),
      required: ['run-dir', 'summary'],
    }));
  }
  if (sub === 'steps') {
    return cmdSteps(parseOptions(rest, {
      flags: new Set([]),
      values: new Set(['run-dir', 'bucket-seconds', 'raw-file']),
      required: ['run-dir'],
    }));
  }
  if (sub === 'invariants') {
    return cmdInvariants(parseOptions(rest, {
      flags: new Set(['dry-run']),
      values: new Set(['run-dir', 'platform', 'table-prefix']),
      required: ['run-dir', 'platform'],
    }));
  }
  if (sub === 'init') {
    return cmdInit(parseOptions(rest, {
      flags: new Set(['dry-run']),
      values: new Set(['run-dir', 'platform', 'profile', 'phase', 'families', 'duration']),
      required: ['run-dir', 'platform', 'profile', 'phase'],
    }));
  }
  if (sub === 'all') {
    const opts = parseOptions(rest, {
      flags: new Set(['dry-run']),
      values: new Set(['run-dir', 'platform', 'summary']),
      required: ['run-dir', 'platform'],
    });
    await cmdDb({ ...opts, label: 'after' });
    await cmdRedis(opts);
    if (pgStatEnabled()) await cmdPgStat(opts);
    await cmdNginx(opts);
    if (opts.summary) await cmdK6(opts);
    await cmdInvariants(opts);
    return;
  }
  throw new Error(`unknown subcommand: ${sub}`);
}

if (require.main === module) {
  main(process.argv.slice(2)).catch((error) => {
    process.stderr.write(`[bench] collect error: ${error.message}\n${error.stack || ''}\n`);
    process.exit(2);
  });
}

module.exports = {
  parseCgroupStat,
  parseIoStat,
  parsePressure,
  summarizeResources,
  parseStatsLine,
  parseRedisInfo,
  parseRedisMemoryStats,
  parseRedisSlowlog,
  parseRedisClientList,
  parseRedisLatency,
  redisSummary,
  parseMySqlStatus,
  validateOrdersTable,
  resolveOrdersTable,
  deriveOrdersTableFromTables,
  ordersTableForSnapshot,
  ordersCountViews,
  buildOrdersCountSql,
  buildMySqlOrdersExistsSql,
  buildMySqlOrdersCountSql,
  parseMySqlScalar,
  mysqlFailureReason,
  attachOrdersEvidence,
  snapshotOrderCountReason,
  parseOrdersCountOutput,
  parseNginxStatuses,
  buildDockerLogArgs,
  boundLogText,
  parseInvariantRows,
  deadlockCounterFromSnapshot,
  readDeadlockBaseline,
  applyDeadlockDelta,
  normalizeK6Summary,
  writeStepsFromRawK6,
  detectTimeoutCensoring,
  reconcileOrderCounts,
  extractJourneyFunnel,
  computeOfferedRps,
  classifyWorkload,
  invariantRequiredMissing,
  REQUIRED_INVARIANTS,
  canonicalInvariants,
  pgStatEnabled,
  parsePgCapacityOutput,
  ensurePgCapacitySections,
  PG_CAPACITY_SECTIONS,
  parseOracleRows,
  sqlStateFromError,
  shortSqlError,
  finalizeOracleResults,
  loadOracleConfig,
  normalizeDialect,
  parseOracleSqlFile,
  quoteOracleIdentifier,
  renderOracleBlock,
  renderOracleViews,
  injectOracleViews,
  runStartedAtFromRunDir,
  formatRunStartedAt,
  DEFAULT_LOG_SERVICES,
};
