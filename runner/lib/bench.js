'use strict';

/**
 * Shared Node helpers for the commerce-bench runner.
 * No npm dependencies beyond the system-provided js-yaml.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const RUNNER_DIR = path.resolve(__dirname, '..');
const REPO_ROOT = path.resolve(RUNNER_DIR, '..');

// Canonical platform set (matches schemas/verdict.schema.json). Ordering is a
// separate concern: `platformOrder(matrix, requested)` honors matrix.yaml
// platform_order (rep 1) and the planner balances it across repetitions.
const PLATFORMS = ['cartwright', 'saleor', 'medusa', 'vendure', 'evershop', 'woocommerce'];

// Two resource envelopes. Tier switching is a cgroup write, never a VM:
//   A = 2 vCPU / 4 GiB / no swap
//   B = 4 vCPU / 8 GiB / no swap
// The 2 vCPU / 2 GiB experiment is explicitly out of scope for this benchmark.
const CGROUP_TIERS = Object.freeze({
  A: Object.freeze({
    tier: 'A',
    label: 'A',
    cpus: 2,
    cpu_max: '200000 100000',
    memory_max_bytes: 4 * 1024 * 1024 * 1024,
    memory_swap_max_bytes: 0,
  }),
  B: Object.freeze({
    tier: 'B',
    label: 'B',
    cpus: 4,
    cpu_max: '400000 100000',
    memory_max_bytes: 8 * 1024 * 1024 * 1024,
    memory_swap_max_bytes: 0,
  }),
});

function cgroupLimitsForTier(tier = 'A') {
  const key = String(tier || 'A').toUpperCase();
  const selected = CGROUP_TIERS[key];
  if (!selected) throw new Error(`unknown tier "${tier}" (expected A or B)`);
  return Object.freeze({
    tier: selected.tier,
    sut_cgroup: 'bench.slice',
    generator_cgroup: 'benchgen.slice',
    cpu_max: selected.cpu_max,
    cpus: selected.cpus,
    memory_max_bytes: selected.memory_max_bytes,
    memory_swap_max_bytes: selected.memory_swap_max_bytes,
    generator_cpu_max: '200000 100000',
    generator_cpus: 2,
    generator_memory_max_bytes: 2 * 1024 * 1024 * 1024,
  });
}

/**
 * Declared SUT/generator envelope for the default tier. These are the values a
 * run must be configured with, not proof that it was: `cgroupLimitsFromVerify()`
 * reads the actual values from a `stack_cgroup.sh verify` artifact and the plan
 * records both (declared vs actual) with an explicit source.
 */
const CGROUP_LIMITS = cgroupLimitsForTier('A');

function integerOrNull(value) {
  if (value === null || value === undefined || value === 'max') return null;
  const number = Number(String(value).trim());
  return Number.isFinite(number) ? number : null;
}

/**
 * Extract the actual cgroup limits from a `commerce-bench/cgroup-verify/1`
 * artifact (the JSON written by `stack_cgroup.sh verify --json`). Never fills a
 * missing slice with the declared defaults: unavailable stays unavailable.
 */
function cgroupLimitsFromVerify(verify, options = {}) {
  const reasons = [];
  const result = {
    available: false,
    source: options.source || 'cgroup-verify',
    platform: null,
    artifact_ok: false,
    sut: null,
    generator: null,
    cpu_max: null,
    memory_max_bytes: null,
    memory_swap_max_bytes: null,
    generator_cpu_max: null,
    generator_memory_max_bytes: null,
    generator_memory_swap_max: null,
    containers: null,
    reasons,
  };
  if (!verify || typeof verify !== 'object') {
    reasons.push('no cgroup verify artifact');
    return result;
  }
  result.platform = verify.platform || null;
  result.artifact_ok = verify.ok === true;
  if (verify.schema !== 'commerce-bench/cgroup-verify/1') {
    reasons.push(`unexpected cgroup verify schema: ${verify.schema || '<missing>'}`);
  }
  if (verify.ok !== true) reasons.push('stack_cgroup.sh verify reported ok=false');
  const containers = verify.containers;
  result.containers = containers && typeof containers === 'object'
    ? { checked: containers.checked === true, ok: containers.ok === true, failures: containers.failures || [] }
    : null;
  if (!containers || containers.checked !== true) {
    reasons.push('containers.checked is not true: actual SUT container placement in the cgroup was not verified');
  } else if (containers.ok !== true) {
    reasons.push('containers.ok is not true: one or more SUT containers are outside the expected cgroup');
  }
  const byName = {};
  for (const slice of Array.isArray(verify.slices) ? verify.slices : []) {
    const label = String(slice.label || '');
    const name = slice.name || (label.startsWith('generator') ? 'generator' : 'sut');
    const actual = slice.actual || {};
    byName[name] = {
      label: slice.label || null,
      path: slice.path || null,
      ok: slice.ok === true,
      cpu_max: actual.cpu_max ?? null,
      memory_max: actual.memory_max ?? null,
      memory_swap_max: actual.memory_swap_max ?? null,
    };
  }
  result.sut = byName.sut || null;
  result.generator = byName.generator || null;
  if (!result.sut) reasons.push('verify artifact has no SUT slice');
  if (!result.generator) reasons.push('verify artifact has no generator slice');
  if (result.sut) {
    result.cpu_max = result.sut.cpu_max;
    result.memory_max_bytes = integerOrNull(result.sut.memory_max);
    result.memory_swap_max_bytes = integerOrNull(result.sut.memory_swap_max);
  }
  if (result.generator) {
    result.generator_cpu_max = result.generator.cpu_max;
    result.generator_memory_max_bytes = integerOrNull(result.generator.memory_max);
    result.generator_memory_swap_max = integerOrNull(result.generator.memory_swap_max);
  }
  result.available = reasons.length === 0;
  return result;
}

/**
 * Resolve the matrix platform order. A `platform_order` list must name every
 * canonical platform exactly once; without it the canonical order is used.
 * `requested` restricts the selection while preserving the resolved order.
 */
function platformOrder(matrix = {}, requested = []) {
  const raw = matrix.platform_order ?? matrix.platformOrder;
  let order;
  if (raw === undefined || raw === null) {
    order = [...PLATFORMS];
  } else {
    if (!Array.isArray(raw) || !raw.length) {
      throw new Error('matrix.yaml platform_order must be a non-empty list');
    }
    order = raw.map((entry) => String(entry).trim());
    const unknown = order.filter((platform) => !PLATFORMS.includes(platform));
    if (unknown.length) throw new Error(`unknown platform in platform_order: ${unknown.join(', ')}`);
    if (order.length !== PLATFORMS.length || new Set(order).size !== order.length) {
      throw new Error(
        `platform_order must list each platform exactly once (${PLATFORMS.join(', ')}), got [${order.join(', ')}]`,
      );
    }
  }
  const wants = Array.isArray(requested) && requested.length ? [...new Set(requested.map(String))] : null;
  if (wants) {
    for (const platform of wants) {
      if (!PLATFORMS.includes(platform)) throw new Error(`unknown platform: ${platform}`);
    }
  }
  return (wants ? order.filter((platform) => wants.includes(platform)) : order);
}

// N/A sentinel for numeric fields (the JSON schema only allows numbers).
const NA = -1;

function adapterDir(platform) {
  return path.join(REPO_ROOT, 'adapters', platform);
}

function adapterPresent(platform) {
  return fs.existsSync(path.join(adapterDir(platform), 'compose.yml'));
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function utcStamp(date = new Date()) {
  return date.toISOString().replace(/\.\d{3}Z$/, 'Z').replace(/[:]/g, '').replace(/-/g, '');
}

function runId({ phase, platform, profile, repetition }) {
  return `${utcStamp()}__${phase}__${platform}__${profile}__r${repetition}`;
}

function sha256File(file) {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(file));
  return hash.digest('hex');
}

function sha256Text(text) {
  return crypto.createHash('sha256').update(String(text)).digest('hex');
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    if (fallback !== undefined) return fallback;
    throw error;
  }
}

function writeJson(file, value) {
  ensureDir(path.dirname(file));
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
  return file;
}

function fileExists(file) {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

function dirExists(dir) {
  try {
    return fs.statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Loads matrix.yaml even though it currently has a few un-commented prose
 * lines before the first key (lines 3-5). The repair only comments leading
 * prose; valid YAML is never rewritten. The repair is reported, not hidden.
 */
function loadYamlTolerant(file) {
  let yaml;
  try {
    // Debian ships js-yaml as a system module; this is not an npm install.
    yaml = require('js-yaml');
  } catch {
    throw new Error('js-yaml is required to read YAML (install node-js-yaml or run npm install js-yaml)');
  }
  const original = fs.readFileSync(file, 'utf8');
  try {
    return { data: yaml.load(original), repaired: false, text: original };
  } catch (firstError) {
    const repairedText = commentLeadingProse(original);
    if (repairedText === original) throw firstError;
    const data = yaml.load(repairedText);
    process.stderr.write(
      `[bench] WARN: ${path.relative(REPO_ROOT, file)} is not valid YAML as written; ` +
        'un-commented prose before the first key was treated as comments. Fix the file.\n',
    );
    return { data, repaired: true, text: repairedText };
  }
}

function commentLeadingProse(text) {
  const lines = text.split(/\r?\n/);
  let firstKey = -1;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (/^\s*(#|$)/.test(line)) continue;
    if (/^[A-Za-z_][A-Za-z0-9_-]*\s*:/.test(line) || /^---\s*$/.test(line)) {
      firstKey = i;
      break;
    }
  }
  if (firstKey <= 0) return text;
  for (let i = 0; i < firstKey; i += 1) {
    if (lines[i].trim() && !lines[i].trimStart().startsWith('#')) lines[i] = `# ${lines[i]}`;
  }
  return lines.join('\n');
}

function median(values) {
  const nums = values.filter((v) => typeof v === 'number' && Number.isFinite(v)).sort((a, b) => a - b);
  if (!nums.length) return null;
  const mid = Math.floor(nums.length / 2);
  return nums.length % 2 ? nums[mid] : (nums[mid - 1] + nums[mid]) / 2;
}

/** Sample variance (n-1). Null when fewer than two finite values. */
function variance(values) {
  const nums = values.filter((v) => typeof v === 'number' && Number.isFinite(v));
  if (nums.length < 2) return null;
  const mean = nums.reduce((a, b) => a + b, 0) / nums.length;
  return nums.reduce((sum, v) => sum + (v - mean) ** 2, 0) / (nums.length - 1);
}

function stdev(values) {
  const value = variance(values);
  return value === null ? null : Math.sqrt(value);
}

function summarize(values) {
  const nums = values.filter((v) => typeof v === 'number' && Number.isFinite(v));
  if (!nums.length) return { count: 0, min: null, median: null, max: null, mean: null, variance: null, stdev: null };
  return {
    count: nums.length,
    min: Math.min(...nums),
    median: median(nums),
    max: Math.max(...nums),
    mean: nums.reduce((a, b) => a + b, 0) / nums.length,
    variance: variance(nums),
    stdev: stdev(nums),
  };
}

function pruneUndefined(object) {
  return Object.fromEntries(Object.entries(object).filter(([, value]) => value !== undefined));
}

function parseDuration(text, fallback = null) {
  if (text === undefined || text === null || text === '') return fallback;
  if (typeof text === 'number') return text;
  const match = /^(\d+(?:\.\d+)?)\s*(ms|s|m|h)$/.exec(String(text).trim());
  if (!match) return fallback;
  const value = Number(match[1]);
  const unit = { ms: 0.001, s: 1, m: 60, h: 3600 }[match[2]];
  return Math.round(value * unit);
}

function hostMode() {
  if (process.platform !== 'linux') return `single-host-${process.platform}`;
  try {
    const version = fs.readFileSync('/proc/version', 'utf8').toLowerCase();
    if (version.includes('microsoft') || version.includes('wsl')) return 'single-host-wsl';
  } catch { /* no procfs */ }
  return 'single-host-linux';
}

function hostInfo() {
  const cpus = os.cpus();
  let osRelease = {};
  try {
    osRelease = Object.fromEntries(
      fs.readFileSync('/etc/os-release', 'utf8').split(/\r?\n/).filter(Boolean)
        .map((line) => {
          const idx = line.indexOf('=');
          return [line.slice(0, idx), line.slice(idx + 1).replace(/^"|"$/g, '')];
        }),
    );
  } catch { /* not Linux or no os-release */ }
  return {
    hostname: os.hostname(),
    host_mode: hostMode(),
    platform: os.platform(),
    arch: os.arch(),
    kernel: os.release(),
    os: osRelease.PRETTY_NAME || `${os.type()} ${os.release()}`,
    cpu_model: cpus[0]?.model || 'unknown',
    cpu_count: cpus.length,
    memory_total_bytes: os.totalmem(),
    node: process.version,
  };
}

function commandVersion(cmd, args = ['--version']) {
  try {
    const { execFileSync } = require('node:child_process');
    return execFileSync(cmd, args, { encoding: 'utf8', timeout: 10000, stdio: ['ignore', 'pipe', 'ignore'] }).trim().split('\n')[0];
  } catch {
    return null;
  }
}

function toolchainInfo() {
  return pruneUndefined({
    node: process.version,
    docker: commandVersion('docker', ['--version']),
    docker_compose: commandVersion('docker', ['compose', 'version']),
    k6: commandVersion('k6', ['version']),
    shellcheck: commandVersion('shellcheck', ['--version']),
    jq: commandVersion('jq', ['--version']),
  });
}

module.exports = {
  RUNNER_DIR,
  REPO_ROOT,
  PLATFORMS,
  CGROUP_LIMITS,
  CGROUP_TIERS,
  cgroupLimitsForTier,
  cgroupLimitsFromVerify,
  platformOrder,
  NA,
  adapterDir,
  adapterPresent,
  ensureDir,
  utcStamp,
  runId,
  sha256File,
  sha256Text,
  readJson,
  writeJson,
  fileExists,
  dirExists,
  loadYamlTolerant,
  commentLeadingProse,
  median,
  summarize,
  variance,
  stdev,
  pruneUndefined,
  parseDuration,
  hostInfo,
  hostMode,
  toolchainInfo,
  commandVersion,
};
