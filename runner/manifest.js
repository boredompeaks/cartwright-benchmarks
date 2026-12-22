#!/usr/bin/env node
'use strict';

/**
 * manifest.js - version/config/provenance manifest for results/<run-id>/.
 *
 * Records:
 *   - git SHA, branch, dirty flag and working-tree status hash (plus status
 *     entry count/list) for the benchmark repo and for every build context
 *     (including the Cartwright app source tree);
 *   - full SHA-256 hashes of harness/k6/lib/harness.js, harness/src/*,
 *     journeys.yaml, matrix.yaml, runner files, dataset.yaml, the Nginx
 *     config, compose + profile overlays and the k6 entrypoint;
 *   - resolved image IDs/digests for every referenced image and every locally
 *     built app image (build context is recorded separately, never mistaken
 *     for an image reference);
 *   - effective non-secret BENCH_* values actually used; secret-shaped values
 *     are recorded as name+sha256 only;
 *   - snapshot provenance (paths, hashes, checksum verification, metadata
 *     profile/seed, row counts from db-before.json);
 *   - cgroup verification (actual cpu.max/memory.max/memory.swap.max and
 *     subtree_control from stack_cgroup.sh verify, checked against the live
 *     cgroup filesystem).
 *
 * If required provenance is missing the manifest is still written (so the
 * gap is visible) and the CLI exits non-zero, so bench.sh marks the run
 * invalid before any load is sent.
 *
 * Usage:
 *   manifest.js --run-dir DIR --platform P --profile oob|tuned|capacity
 *               --phase NAME [--families a,b] [--k6-script FILE]
 *               [--plan FILE] [--seed N] [--run-profile NAME] [--label LABEL]
 *               [--db-before FILE] [--cgroup-verify FILE]
 *               [--snapshot-metadata PLATFORM=FILE]
 *               [--dry-run] [--no-digests]
 *   manifest.js status --run-dir DIR --spec FILE|- [--reset]
 *
 * Secrets are never recorded: adapter env VALUES are omitted, and BENCH_*
 * values whose names look secret (password/secret/token/key/auth) or whose
 * value is large (e.g. BENCH_HANDLES_JSON) are recorded as name+sha256 only.
 */

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const bench = require('./lib/bench');

const RUN_STATUS_SCHEMA = 'commerce-bench/status/1';
const RUN_STATES = ['complete', 'invalid', 'aborted', 'smoke', 'diagnostic'];
const CHECK_STATUSES = ['pass', 'fail', 'warn', 'N/A'];
// Identity material is never recorded, even when it is short: BENCH_HANDLES_JSON
// carries login handles and TOTP secrets for every seeded identity.
const SECRET_ENV_RE = /(PASSWORD|PASSWD|SECRET|TOKEN|API_KEY|PRIVATE_KEY|CREDENTIAL|AUTH|HANDLES?|IDENTIT|TOTP)/i;
const MAX_RECORDED_ENV_VALUE = 512;
const NGINX_DEFAULT_PIN = 'nginx:1.27.4-alpine@sha256:4ff102c5d78d254a6f0da062b3cf39eaf07f01eec0927fd21e219d0af8bc0591';
const K6_DEFAULT_PIN = 'grafana/k6@sha256:3d8e5c7f1d53ec59408c2ffbd9943602a0985ffcbd4a2430ec00f3ffca89796e';
const DRIVER_DEFAULT_PIN = 'node:22-alpine@sha256:1314fb30ec37592d5845e5a160d522c0e680972aa534549940b8d73bde88481a';

function usage() {
  const text = fs.readFileSync(__filename, 'utf8');
  const block = /\/\*\*([\s\S]*?)\*\//.exec(text);
  if (block) process.stderr.write(`${block[1].replace(/^ \* ?/gm, '').trim()}\n`);
}

function parseArgs(argv) {
  const opts = { families: [], dryRun: false, digests: true, snapshotMetadata: {} };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      i += 1;
      if (i >= argv.length) throw new Error(`${arg} needs a value`);
      return argv[i];
    };
    switch (arg) {
      case '--run-dir': opts.runDir = path.resolve(next()); break;
      case '--platform': opts.platform = next(); break;
      case '--profile': opts.profile = next(); break;
      case '--phase': opts.phase = next(); break;
      case '--families': opts.families = next().split(',').filter(Boolean); break;
      case '--k6-script': opts.k6Script = path.resolve(next()); break;
      case '--plan': opts.plan = path.resolve(next()); break;
      case '--seed': opts.seed = next(); break;
      case '--run-profile': opts.runProfile = next(); break;
      case '--label': opts.label = next(); break;
      case '--db-before': opts.dbBefore = path.resolve(next()); break;
      case '--cgroup-verify': opts.cgroupVerify = path.resolve(next()); break;
      case '--snapshot-metadata': {
        const value = next();
        const match = /^([^=]+)=(.+)$/.exec(value);
        if (!match) throw new Error(`--snapshot-metadata must be platform=FILE, got ${JSON.stringify(value)}`);
        opts.snapshotMetadata[match[1]] = path.resolve(match[2]);
        break;
      }
      case '--dry-run': opts.dryRun = true; break;
      case '--no-digests': opts.digests = false; break;
      case '-h': case '--help': usage(); process.exit(0); break;
      default: throw new Error(`unknown argument: ${arg}`);
    }
  }
  if (!opts.runDir || !opts.platform || !opts.profile || !opts.phase) {
    throw new Error('--run-dir, --platform, --profile and --phase are required');
  }
  if (!bench.PLATFORMS.includes(opts.platform)) throw new Error(`unknown platform: ${opts.platform}`);
  if (!['oob', 'tuned', 'capacity'].includes(opts.profile)) throw new Error(`unknown profile: ${opts.profile}`);
  return opts;
}

/* ------------------------------------------------------------------------- */
/* shared helpers                                                            */
/* ------------------------------------------------------------------------- */

function parseSeed(value) {
  if (value === undefined || value === null || value === '') return null;
  const num = Number(value);
  return Number.isFinite(num) ? num : String(value);
}

/** Parse a Docker-style memory limit ("256m", "1g", "268435456") to bytes. */
function parseMemoryBytes(value) {
  if (value === undefined || value === null || value === '') return null;
  const match = /^(\d+(?:\.\d+)?)\s*([kmgt]?b?)?$/i.exec(String(value).trim());
  if (!match) return null;
  const units = { '': 1, b: 1, k: 1024, kb: 1024, m: 1024 ** 2, mb: 1024 ** 2, g: 1024 ** 3, gb: 1024 ** 3, t: 1024 ** 4, tb: 1024 ** 4 };
  const multiplier = units[(match[2] || '').toLowerCase()];
  if (!multiplier) return null;
  return Math.round(Number(match[1]) * multiplier);
}

function loadYamlFile(file) {
  let yaml;
  try {
    // Debian ships js-yaml as a system module; this is not an npm install.
    yaml = require('js-yaml');
  } catch {
    throw new Error('js-yaml is required to read YAML (install node-js-yaml or run npm install js-yaml)');
  }
  return yaml.load(fs.readFileSync(file, 'utf8')) || {};
}

/** Expand compose ${VAR:-default}/${VAR}/${VAR:?err}/$VAR interpolation. */
function interpolateCompose(value, env = process.env) {
  if (typeof value !== 'string') return value;
  return value.replace(
    /\$\{([A-Za-z_][A-Za-z0-9_]*)(?:(:-|-|:\?|\?)([^}]*))?\}|\$([A-Za-z_][A-Za-z0-9_]*)/g,
    (match, name, op, arg, plain) => {
      const key = name || plain;
      const current = env[key];
      if (plain) return current !== undefined ? current : match;
      if (op === ':-') return current !== undefined && current !== '' ? current : (arg || '');
      if (op === '-') return current !== undefined ? current : (arg || '');
      if (op === ':?') return current !== undefined && current !== '' ? current : match;
      if (op === '?') return current !== undefined ? current : match;
      return current !== undefined ? current : match;
    },
  );
}

function isUnresolvedRef(value) {
  return typeof value !== 'string' || /\$\{|\$[A-Za-z_]/.test(value);
}

function relPosix(root, file) {
  return path.relative(root, file).split(path.sep).join('/');
}

function walkFiles(dir, out = []) {
  if (!bench.dirExists(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === 'runtime') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(full, out);
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

/* ------------------------------------------------------------------------- */
/* git provenance                                                            */
/* ------------------------------------------------------------------------- */

function gitInfo(dir = bench.REPO_ROOT, env = process.env) {
  const run = (args) => spawnSync('git', ['-C', dir, ...args], {
    encoding: 'utf8', timeout: 15000, env,
  });
  const head = run(['rev-parse', 'HEAD']);
  if (head.status !== 0) {
    return {
      available: false,
      dir,
      reason: String(head.stderr || head.error?.message || 'git rev-parse failed').trim().slice(0, 500),
    };
  }
  const sha = String(head.stdout).trim();
  const branchRun = run(['rev-parse', '--abbrev-ref', 'HEAD']);
  const statusRun = run(['status', '--porcelain=v1', '--untracked-files=all']);
  const statusText = statusRun.status === 0 ? statusRun.stdout : '';
  const statusLines = statusText.split(/\r?\n/).filter(Boolean);
  const describeRun = run(['describe', '--always', '--dirty', '--tags']);
  const topRun = run(['rev-parse', '--show-toplevel']);
  return {
    available: true,
    dir,
    repository: topRun.status === 0 ? String(topRun.stdout).trim() : dir,
    sha,
    short_sha: sha.slice(0, 7),
    branch: branchRun.status === 0 ? String(branchRun.stdout).trim() : null,
    dirty: statusLines.length > 0,
    status_sha256: bench.sha256Text(statusText),
    status_entries: statusLines.length,
    status_entries_list: statusLines.slice(0, 200).map((line) => line.slice(0, 300)),
    describe: describeRun.status === 0 ? String(describeRun.stdout).trim() : null,
  };
}

/* ------------------------------------------------------------------------- */
/* compose / image / build-context parsing                                   */
/* ------------------------------------------------------------------------- */

function composeFilesFor(platform, opts = {}) {
  const dir = opts.adapterDir || bench.adapterDir(platform);
  const files = [];
  const base = path.join(dir, 'compose.yml');
  if (bench.fileExists(base)) files.push(base);
  if (bench.dirExists(dir)) {
    for (const name of fs.readdirSync(dir).sort()) {
      if (/^compose\.[^/]+\.yml$/.test(name)) files.push(path.join(dir, name));
    }
  }
  const shared = path.join(opts.runnerDir || bench.RUNNER_DIR, 'compose', 'nginx.compose.yml');
  if (bench.fileExists(shared)) files.push(shared);
  return files;
}

function activeComposeProfiles(opts = {}) {
  const env = opts.env || process.env;
  const active = new Set();
  if (opts.profile) active.add(String(opts.profile));
  for (const name of String(env.COMPOSE_PROFILES || '').split(',')) {
    const trimmed = name.trim();
    if (trimmed) active.add(trimmed);
  }
  return active;
}

function serviceProfileNames(def) {
  if (!def || def.profiles === undefined || def.profiles === null) return [];
  const raw = Array.isArray(def.profiles) ? def.profiles : String(def.profiles).split(/[\s,]+/);
  return raw.map((name) => String(name).trim()).filter(Boolean);
}

// Compose only starts a profiled service when one of its profiles is active.
// An inactive service must not contribute images or build contexts to the
// manifest, otherwise a run is blocked on an image it never uses.
function serviceEnabled(def, activeProfiles) {
  const profiles = serviceProfileNames(def);
  if (!profiles.length) return true;
  return profiles.some((name) => activeProfiles.has(name));
}

function serviceEntries(file, env = process.env, activeProfiles = new Set()) {
  const doc = loadYamlFile(file);
  const services = doc && typeof doc === 'object' && doc.services && typeof doc.services === 'object'
    ? doc.services : {};
  const entries = [];
  for (const [service, def] of Object.entries(services)) {
    if (!def || typeof def !== 'object' || Array.isArray(def)) continue;
    if (!serviceEnabled(def, activeProfiles)) continue;
    let image = null;
    if (typeof def.image === 'string') {
      const interpolated = interpolateCompose(def.image, env);
      image = {
        raw: def.image,
        reference: isUnresolvedRef(interpolated) ? null : interpolated,
        unresolved: isUnresolvedRef(interpolated),
      };
    }
    let build = null;
    if (def.build !== undefined && def.build !== null) {
      if (typeof def.build === 'string') {
        build = { context: def.build, dockerfile: 'Dockerfile' };
      } else if (typeof def.build === 'object') {
        build = {
          context: def.build.context || '.',
          dockerfile: def.build.dockerfile || 'Dockerfile',
        };
      }
    }
    entries.push({ service, file, image, build });
  }
  return entries;
}

/**
 * Parses compose files into image references and build contexts. Build
 * contexts (including YAML anchors such as the Cartwright fake-payment bind
 * mount or x-database-url anchor) are never emitted as image references.
 */
function composeImageInfo(platform, opts = {}) {
  const env = opts.env || process.env;
  const adapterDir = opts.adapterDir || bench.adapterDir(platform);
  const files = composeFilesFor(platform, { ...opts, adapterDir });
  const activeProfiles = opts.activeProfiles || activeComposeProfiles({ ...opts, env });
  const images = new Map();
  const builds = new Map();
  const unresolved = [];
  const allServices = [];
  let parsedAny = false;
  for (const file of files) {
    parsedAny = true;
    const entries = serviceEntries(file, env, activeProfiles);
    for (const entry of entries) {
      const source = relPosix(bench.REPO_ROOT, file);
      allServices.push(entry.service);
      if (entry.image) {
        if (entry.image.reference) {
          const existing = images.get(entry.image.reference) || {
            reference: entry.image.reference,
            kind: 'image',
            sources: [],
            services: [],
          };
          if (!existing.sources.includes(source)) existing.sources.push(source);
          if (!existing.services.includes(entry.service)) existing.services.push(entry.service);
          existing.digest_pinned = /@sha256:[0-9a-f]{64}$/.test(entry.image.reference);
          images.set(entry.image.reference, existing);
        } else {
          unresolved.push({
            kind: 'image',
            service: entry.service,
            file: source,
            raw: entry.image.raw,
            reason: 'compose image interpolation is unresolved (set the variable or give a default)',
          });
        }
      }
      if (entry.build) {
        const contextRaw = interpolateCompose(entry.build.context, env);
        const dockerfileRaw = interpolateCompose(entry.build.dockerfile, env);
        if (isUnresolvedRef(contextRaw)) {
          unresolved.push({
            kind: 'build_context',
            service: entry.service,
            file: source,
            raw: entry.build.context,
            reason: 'build context interpolation is unresolved',
          });
          continue;
        }
        const baseDir = path.dirname(file);
        const contextPath = path.resolve(baseDir, contextRaw);
        const key = `${entry.service}\u0000${contextPath}`;
        const existing = builds.get(key) || {
          service: entry.service,
          file: source,
          context_raw: entry.build.context,
          context: contextPath,
          dockerfile: path.resolve(contextPath, dockerfileRaw),
          dockerfile_raw: dockerfileRaw,
          derived_image: null,
          explicit_image: null,
        };
        if (entry.image && entry.image.reference) existing.explicit_image = entry.image.reference;
        if (!existing.derived_image) {
          existing.derived_image = entry.image && entry.image.reference
            ? entry.image.reference
            : `bench-${platform}-${entry.service}:latest`;
        }
        builds.set(key, existing);
      }
    }
  }
  if (!parsedAny) {
    throw new Error(`no compose files found for platform '${platform}'`);
  }
  const buildList = [...builds.values()].sort((a, b) => a.service.localeCompare(b.service) || a.context.localeCompare(b.context));
  // Locally built services without an explicit image are still real images in
  // the stack (compose names them bench-<platform>-<service>:latest).
  for (const entry of buildList) {
    const ref = entry.derived_image;
    if (!images.has(ref)) {
      images.set(ref, {
        reference: ref,
        kind: 'built',
        sources: [entry.file],
        services: [entry.service],
        digest_pinned: false,
      });
    }
  }
  return {
    files: files.map((file) => ({ file, relative: relPosix(bench.REPO_ROOT, file) })),
    images: [...images.values()].sort((a, b) => a.reference.localeCompare(b.reference)),
    build_contexts: buildList.map((entry) => ({
      ...entry,
      context_relative: tillRelative(bench.REPO_ROOT, entry.context),
      dockerfile_relative: tillRelative(bench.REPO_ROOT, entry.dockerfile),
    })),
    unresolved,
    services: [...new Set(allServices)].sort(),
  };
}

function tillRelative(root, target) {
  const rel = path.relative(root, target);
  return rel.startsWith('..') ? target : rel.split(path.sep).join('/');
}

function imageReferences(platform, opts = {}) {
  const info = composeImageInfo(platform, opts);
  const refs = info.images.map((image) => image.reference);
  if (!refs.length) refs.push(NGINX_DEFAULT_PIN);
  return [...new Set(refs)].sort();
}

function dockerImageInfo(reference, env = process.env) {
  const res = spawnSync(
    'docker',
    ['image', 'inspect', '--format', '{{.Id}}|{{json .RepoDigests}}', reference],
    { encoding: 'utf8', timeout: 15000, env },
  );
  if (res.status !== 0) {
    return {
      found: false,
      image_id: null,
      repo_digests: [],
      resolved_digest: null,
      reason: String(res.stderr || res.error?.message || `docker image inspect exited ${res.status}`).trim().slice(0, 500),
    };
  }
  const line = String(res.stdout || '').trim().split(/\r?\n/)[0] || '';
  const [id, digestsRaw] = line.split('|');
  let digests = [];
  try {
    const parsed = JSON.parse(digestsRaw || '[]');
    digests = Array.isArray(parsed) ? parsed : [];
  } catch { /* keep empty */ }
  const pinnedMatch = /@(sha256:[0-9a-f]{64})$/.exec(reference);
  let digest = pinnedMatch ? pinnedMatch[1] : null;
  if (!digest && digests.length) {
    const repo = reference.split('@')[0].replace(/:([^:/]+)$/, '');
    const match = digests.find((d) => d.startsWith(`${repo}@`)) || digests[0];
    const m = /@(sha256:[0-9a-f]{64})$/.exec(match);
    digest = m ? m[1] : null;
  }
  return {
    found: Boolean(id),
    image_id: id || null,
    repo_digests: digests,
    resolved_digest: digest,
  };
}

function resolveImages(composeInfo, opts = {}) {
  const resolve = opts.imageResolver || dockerImageInfo;
  return composeInfo.images.map((image) => {
    if (opts.dryRun) {
      return { ...image, found: null, image_id: null, repo_digests: [], resolved_digest: null, resolution: 'skipped_dry_run' };
    }
    if (!opts.digests) {
      return { ...image, found: null, image_id: null, repo_digests: [], resolved_digest: null, resolution: 'skipped_no_digests' };
    }
    const info = resolve(image.reference, opts.env || process.env);
    return {
      ...image,
      found: info.found,
      image_id: info.image_id,
      repo_digests: info.repo_digests || [],
      resolved_digest: info.resolved_digest || null,
      reason: info.reason || null,
      resolution: info.found ? 'resolved' : 'missing',
    };
  });
}

const BUILD_METADATA_FILES = [
  'Dockerfile', 'package.json', 'package-lock.json', 'requirements.txt',
  'pyproject.toml', 'composer.json', 'composer.lock',
];

function buildContextInfo(entry) {
  const exists = bench.dirExists(entry.context);
  const dockerfile = entry.dockerfile && bench.fileExists(entry.dockerfile) ? entry.dockerfile : null;
  const metadata = {};
  if (exists) {
    for (const name of BUILD_METADATA_FILES) {
      const file = path.join(entry.context, name);
      if (bench.fileExists(file)) metadata[name] = bench.sha256File(file);
    }
  }
  const git = exists ? gitInfo(entry.context) : { available: false, reason: 'build context directory missing' };
  return {
    service: entry.service,
    source_file: entry.file,
    context: entry.context,
    context_relative: entry.context_relative,
    exists,
    dockerfile: dockerfile ? tillRelative(bench.REPO_ROOT, dockerfile) : entry.dockerfile_relative,
    dockerfile_sha256: dockerfile ? bench.sha256File(dockerfile) : null,
    metadata_sha256: metadata,
    git,
    derived_image: entry.derived_image,
    explicit_image: entry.explicit_image,
  };
}

/* ------------------------------------------------------------------------- */
/* inputs                                                                    */
/* ------------------------------------------------------------------------- */

function inputFilesFor(platform, k6Script, opts = {}) {
  const repo = opts.repoRoot || bench.REPO_ROOT;
  const adapterDir = opts.adapterDir || bench.adapterDir(platform);
  const required = new Set();
  const optional = new Set();
  const addRequired = (file) => { if (file) required.add(file); };
  const addOptional = (file) => { if (file) optional.add(file); };

  addRequired(path.join(repo, 'matrix.yaml'));
  addRequired(path.join(repo, 'journeys.yaml'));
  addRequired(path.join(repo, 'dataset.yaml'));
  addRequired(path.join(repo, 'nginx', 'nginx.conf'));
  addRequired(path.join(repo, 'harness', 'k6', 'lib', 'harness.js'));

  for (const file of walkFiles(path.join(repo, 'harness', 'src'))) addOptional(file);
  for (const file of walkFiles(path.join(repo, 'harness', 'k6'))) addOptional(file);
  const harnessSrc = walkFiles(path.join(repo, 'harness', 'src'));
  if (!harnessSrc.length) addRequired(path.join(repo, 'harness', 'src'));
  addOptional(path.join(repo, 'harness', 'package.json'));
  for (const file of walkFiles(path.join(repo, 'runner'))) addOptional(file);
  for (const file of walkFiles(path.join(repo, 'schemas'))) addOptional(file);
  for (const file of walkFiles(path.join(repo, 'media'))) addOptional(file);

  for (const file of composeFilesFor(platform, { adapterDir, runnerDir: opts.runnerDir || bench.RUNNER_DIR })) {
    if (file === path.join(adapterDir, 'compose.yml')) addRequired(file);
    else addOptional(file);
  }
  if (bench.adapterPresent(platform) || bench.fileExists(path.join(adapterDir, 'compose.yml'))) {
    addRequired(path.join(adapterDir, 'compose.yml'));
    for (const name of ['adapter.js', 'capabilities.json', 'invariants.sql', 'oracles.json', 'tuning.md', 'README.md']) {
      const file = path.join(adapterDir, name);
      if (bench.fileExists(file) || ['adapter.js', 'capabilities.json', 'invariants.sql'].includes(name)) {
        addRequired(file);
      }
    }
    const fixtures = path.join(adapterDir, 'fixtures');
    if (bench.dirExists(fixtures)) {
      for (const entry of fs.readdirSync(fixtures).sort()) {
        const file = path.join(fixtures, entry);
        if (bench.fileExists(file) && /\.(sh|sql|json|py|js|mjs)$/.test(entry)) addOptional(file);
      }
    }
  }
  if (k6Script) addRequired(path.resolve(k6Script));

  const inputs = {};
  const missingRequired = [];
  for (const file of [...required].sort()) {
    const rel = tillRelative(repo, file);
    if (bench.fileExists(file)) inputs[rel] = bench.sha256File(file);
    else missingRequired.push(rel);
  }
  for (const file of [...optional].sort()) {
    if (required.has(file)) continue;
    const rel = tillRelative(repo, file);
    if (!(rel in inputs) && bench.fileExists(file)) inputs[rel] = bench.sha256File(file);
  }
  return { inputs, required: [...required].map((f) => tillRelative(repo, f)).sort(), missingRequired };
}

/* ------------------------------------------------------------------------- */
/* snapshot provenance                                                       */
/* ------------------------------------------------------------------------- */

// Snapshot directory environment variables each adapter's fixture scripts
// actually read (adapters/<engine>/fixtures/*.sh and .env.example). A missing
// entry here silently selected the wrong snapshot for that engine.
const SNAPSHOT_ENV_KEYS = {
  cartwright: ['CARTWRIGHT_SNAPSHOT_DIR'],
  evershop: ['SNAPSHOT_DIR'],
  medusa: ['MEDUSA_SNAPSHOT_DIR', 'SNAPSHOT_DIR'],
  saleor: ['SALEOR_SNAPSHOT_DIR'],
  vendure: ['VENDURE_SNAPSHOT_DIR'],
  woocommerce: ['SNAPSHOT_DIR'],
};

function resolveSnapshotDir(adapterDir, raw) {
  const value = String(raw);
  return path.isAbsolute(value) ? value : path.resolve(adapterDir, value);
}

// A snapshot metadata file (manifest.txt, snapshot.json, ...) lives inside the
// snapshot directory it describes, so its directory is the snapshot. This is
// how --snapshot-metadata and the plan's recorded seeded-metadata source are
// turned back into a path.
function snapshotDirFromMetadataFile(file) {
  return file ? path.dirname(path.resolve(String(file))) : null;
}

// plan.js records the seeded metadata it actually used as
// "snapshot:<repo-relative file>:<key>" under inputs.dataset_seeded.<platform>.
// Honour it when no env var names a snapshot, so a plan and its manifest agree.
function planSnapshotMetadataFile(planFile, platform) {
  if (!planFile || !bench.fileExists(planFile)) return null;
  try {
    const plan = bench.readJson(planFile);
    const seeded = plan?.inputs?.dataset_seeded?.[platform];
    if (!seeded || seeded.available !== true) return null;
    const match = /^snapshot:(.+):[A-Za-z0-9_]+$/.exec(String(seeded.source || ''));
    if (!match) return null;
    const file = path.isAbsolute(match[1]) ? match[1] : path.resolve(bench.REPO_ROOT, match[1]);
    return bench.fileExists(file) ? file : null;
  } catch {
    return null;
  }
}

function snapshotDirFor(platform, opts = {}) {
  const env = opts.env || process.env;
  const adapterDir = opts.adapterDir || bench.adapterDir(platform);
  const fixtures = path.join(adapterDir, 'fixtures');
  const candidates = [];
  if (bench.dirExists(fixtures)) {
    for (const entry of fs.readdirSync(fixtures).sort()) {
      if (/^\.?snapshot/.test(entry) && bench.dirExists(path.join(fixtures, entry))) {
        candidates.push(path.join(fixtures, entry));
      }
    }
    if (bench.dirExists(path.join(fixtures, '.snapshots'))) {
      for (const entry of fs.readdirSync(path.join(fixtures, '.snapshots')).sort()) {
        const dir = path.join(fixtures, '.snapshots', entry);
        if (bench.dirExists(dir)) candidates.push(dir);
      }
    }
  }
  let selected = null;
  let source = null;
  const envKeys = SNAPSHOT_ENV_KEYS[platform] || [];
  const envKey = envKeys.find((key) => env[key]);
  const explicitMetadata = (opts.snapshotMetadata || {})[platform];
  const planMetadata = planSnapshotMetadataFile(opts.plan, platform);
  if (explicitMetadata) {
    selected = snapshotDirFromMetadataFile(explicitMetadata);
    source = 'cli:--snapshot-metadata';
  } else if (envKey) {
    selected = resolveSnapshotDir(adapterDir, env[envKey]);
    source = `env:${envKey}`;
  } else if (planMetadata) {
    selected = snapshotDirFromMetadataFile(planMetadata);
    source = 'plan:inputs.dataset_seeded';
  } else {
    const ciSnapshot = path.join(fixtures, '.snapshot-ci');
    // The CI snapshot is the tracked-in-spirit artifact for every engine; when
    // the platform default is absent, use it instead of a nonexistent path.
    const withCiFallback = (dir, label) => {
      if (!bench.dirExists(dir) && bench.dirExists(ciSnapshot)) {
        return { dir: ciSnapshot, source: `default:fixtures/.snapshot-ci (fallback: ${label} absent)` };
      }
      return { dir, source: `default:${label}` };
    };
    let fallback;
    if (platform === 'medusa') {
      const seedId = env.BENCH_SEED_ID || 'bench-v1';
      fallback = withCiFallback(path.join(fixtures, '.snapshots', seedId), `fixtures/.snapshots/${seedId}`);
    } else if (platform === 'woocommerce' && bench.fileExists(path.join(fixtures, 'snapshot', 'db.sql.gz'))) {
      fallback = { dir: path.join(fixtures, 'snapshot'), source: 'default:fixtures/snapshot' };
    } else if (platform === 'woocommerce') {
      fallback = { dir: ciSnapshot, source: 'default:fixtures/.snapshot-ci' };
    } else {
      fallback = withCiFallback(path.join(fixtures, '.snapshot'), 'fixtures/.snapshot');
    }
    selected = fallback.dir;
    source = fallback.source;
  }
  return {
    selected: path.resolve(selected),
    source,
    candidates: [...new Set(candidates)].map((dir) => tillRelative(bench.REPO_ROOT, dir)),
  };
}

function hashDirectory(dir) {
  const files = walkFiles(dir).filter((file) => path.basename(file) !== 'SHA256SUMS');
  const entries = [];
  let bytes = 0;
  for (const file of files) {
    const stat = fs.statSync(file);
    bytes += stat.size;
    entries.push({
      path: relPosix(dir, file),
      bytes: stat.size,
      sha256: bench.sha256File(file),
    });
  }
  const aggregate = entries.length
    ? bench.sha256Text(entries.map((e) => `${e.path}\0${e.sha256}`).join('\n'))
    : null;
  return { files: entries, bytes, aggregate };
}

function verifyChecksums(dir) {
  const file = path.join(dir, 'SHA256SUMS');
  if (!bench.fileExists(file)) return null;
  const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/).filter((line) => line.trim());
  const mismatches = [];
  let checked = 0;
  for (const line of lines) {
    const match = /^([0-9a-fA-F]{64})\s+\*?(.+)$/.exec(line.trim());
    if (!match) {
      mismatches.push({ file: line.trim().slice(0, 120), reason: 'unparseable checksum line' });
      continue;
    }
    const [, digest, name] = match;
    const target = path.join(dir, name.trim());
    checked += 1;
    if (!bench.fileExists(target)) {
      mismatches.push({ file: name.trim(), reason: 'missing' });
      continue;
    }
    if (bench.sha256File(target) !== digest.toLowerCase()) {
      mismatches.push({ file: name.trim(), reason: 'sha256 mismatch' });
    }
  }
  return { file: 'SHA256SUMS', ok: mismatches.length === 0, checked, mismatches };
}

function parseKVFile(file) {
  if (!bench.fileExists(file)) return null;
  const out = {};
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const idx = trimmed.indexOf('=');
    if (idx <= 0) continue;
    out[trimmed.slice(0, idx).trim()] = trimmed.slice(idx + 1).trim();
  }
  return out;
}

const SNAPSHOT_KV_FILES = ['MANIFEST', 'manifest.txt', 'manifest.env'];
const SNAPSHOT_JSON_FILES = ['snapshot.json', 'metadata.json'];

// A snapshot may be tied to one deployment profile or shared by all of them.
// "profile-neutral"/"canonical" mean the same thing as "shared": the database
// and media are independent of process-level oob/tuned settings.
const SNAPSHOT_SHARED_PROFILES = new Set(['shared', 'profile-neutral', 'neutral', 'canonical']);

// Only these keys are row counts. Everything else in a manifest (seed,
// version, byte sizes, timestamps, hashes) must never be mistaken for one.
const SNAPSHOT_ROW_COUNT_KEYS = new Set([
  'addresses', 'addresses_per_customer', 'administrators', 'api_keys', 'attachments',
  'categories', 'cold_stock', 'cold_stock_per_variant', 'coupons', 'customer_pool_size',
  'customers', 'historical_orders', 'hot_products', 'hot_stock', 'hot_stock_per_variant',
  'order_itemmeta', 'order_items', 'orders', 'orders_hpos', 'orders_legacy',
  'product_categories', 'product_images', 'product_pool_size', 'product_variations',
  'product_variants', 'products', 'shipping_methods', 'staff', 'staff_identities',
  'staff_pool_size', 'tax_classes', 'users', 'users_total', 'variants',
  'variants_per_product',
]);

function normalizeSnapshotProfile(value) {
  if (value === undefined || value === null) return null;
  const text = String(value).trim().toLowerCase();
  if (!text) return null;
  if (SNAPSHOT_SHARED_PROFILES.has(text)) return 'shared';
  return text;
}

// Exact match, or a shared snapshot for any deployment profile. A tuned
// snapshot never satisfies an oob run (or vice versa).
function profileCompatible(snapshotProfile, runProfile) {
  const snap = normalizeSnapshotProfile(snapshotProfile);
  const run = normalizeSnapshotProfile(runProfile);
  if (!snap || !run) return false;
  if (snap === 'shared') return true;
  return snap === run;
}

function normalizeCountKey(key) {
  return String(key)
    .replace(/^bench[_-]?/i, '')
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[-\s]+/g, '_')
    .toLowerCase();
}

function numericCount(value) {
  if (typeof value === 'number') {
    return Number.isInteger(value) && value >= 0 ? value : null;
  }
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) return Number(value.trim());
  return null;
}

function addRowCounts(target, block) {
  if (!block || typeof block !== 'object' || Array.isArray(block)) return target;
  for (const [key, value] of Object.entries(block)) {
    const normalized = normalizeCountKey(key);
    if (!SNAPSHOT_ROW_COUNT_KEYS.has(normalized)) continue;
    const count = numericCount(value);
    if (count !== null) target[normalized] = count;
  }
  return target;
}

// Authority order for overlapping metadata, highest first. Adapter-specific
// JSON written by the current snapshot tooling outranks the generic KV
// manifests; conflicts between any of them are rejected, never resolved by
// letting a lower-authority file relabel a field.
const SNAPSHOT_SOURCE_AUTHORITY = ['snapshot.json', 'metadata.json', 'MANIFEST', 'manifest.txt', 'manifest.env'];
const SNAPSHOT_PROFILE_KEYS = ['profile', 'bench_profile', 'BENCH_PROFILE', 'deployment_profile'];
// seed_id / BENCH_SEED_ID are snapshot identifiers (e.g. "bench-v1"), not the
// numeric dataset seed, so they are excluded from conflict detection.
const SNAPSHOT_SEED_KEYS = ['seed', 'dataset_seed', 'bench_seed', 'bench_random_seed', 'BENCH_SEED'];

/** Flattens a JSON snapshot document onto `target` (scalars, dataset and snapshot blocks). */
function applyJsonSnapshotMetadata(target, doc) {
  for (const key of ['schema', 'platform', 'profile', 'seed', 'dataset_hash', 'dataset_spec_hash', 'dataset_sha256', 'created_at', 'snapshot_at', 'db_engine']) {
    if (doc[key] !== undefined) target[key] = doc[key];
  }
  if (doc.dataset && typeof doc.dataset === 'object') {
    if (doc.dataset.profile !== undefined) target.profile = doc.dataset.profile;
    if (doc.dataset.seed !== undefined) target.seed = doc.dataset.seed;
    if (doc.dataset.dataset_sha256 !== undefined) target.dataset_sha256 = doc.dataset.dataset_sha256;
    addRowCounts(target, doc.dataset);
  }
  if (doc.snapshot && typeof doc.snapshot === 'object') {
    if (doc.snapshot.profile !== undefined) target.profile = doc.snapshot.profile;
    if (doc.snapshot.seed !== undefined) target.seed = doc.snapshot.seed;
    if (doc.snapshot.dataset_sha256 !== undefined) target.dataset_sha256 = doc.snapshot.dataset_sha256;
    if (doc.snapshot.snapshot_hash !== undefined) target.snapshot_hash = doc.snapshot.snapshot_hash;
    addRowCounts(target, doc.snapshot.counts);
  }
  return target;
}

/**
 * Every provenance candidate in a JSON snapshot, kept per nested scope instead
 * of flattened last-wins: top-level, dataset.* and snapshot.* can each declare
 * a profile, seed or dataset hash, and disagreement between them is a real
 * conflict even inside one file.
 */
function jsonSnapshotEntries(file, doc) {
  const entries = [];
  const push = (key, value, scope) => {
    if (value === undefined || value === null) return;
    entries.push({ file, key, value, scope });
  };
  for (const key of ['schema', 'platform', 'profile', 'seed', 'dataset_hash', 'dataset_spec_hash', 'dataset_sha256', 'created_at', 'snapshot_at', 'db_engine']) {
    push(key, doc[key], 'top');
  }
  if (doc.dataset && typeof doc.dataset === 'object') {
    for (const key of ['profile', 'seed', 'dataset_sha256']) push(key, doc.dataset[key], 'dataset');
  }
  if (doc.snapshot && typeof doc.snapshot === 'object') {
    for (const key of ['profile', 'seed', 'dataset_sha256']) push(key, doc.snapshot[key], 'snapshot');
  }
  return entries;
}

/**
 * Every provenance value together with the file it came from, so a conflict
 * can name both sides instead of silently keeping the last one.
 */
function snapshotMetadataEntries(metadata, jsonDocs) {
  const entries = [];
  for (const [file, doc] of Object.entries(metadata)) {
    if (jsonDocs[file]) {
      entries.push(...jsonSnapshotEntries(file, doc));
      continue;
    }
    for (const [key, value] of Object.entries(doc)) {
      if (value === undefined || value === null) continue;
      entries.push({ file, key, value });
    }
  }
  return entries;
}

function snapshotMetadataConflicts(entries) {
  const fields = [
    { field: 'profile', keys: SNAPSHOT_PROFILE_KEYS, normalize: normalizeSnapshotProfile },
    { field: 'platform', keys: ['platform'], normalize: (value) => String(value).trim().toLowerCase() },
    { field: 'seed', keys: SNAPSHOT_SEED_KEYS, normalize: (value) => String(parseSeed(value)) },
    { field: 'dataset_hash', keys: ['dataset_hash'], normalize: (value) => String(value).trim().toLowerCase() },
    { field: 'dataset_spec_hash', keys: ['dataset_spec_hash'], normalize: (value) => String(value).trim().toLowerCase() },
    { field: 'dataset_sha256', keys: ['dataset_sha256'], normalize: (value) => String(value).trim().toLowerCase() },
  ];
  const conflicts = [];
  for (const { field, keys, normalize } of fields) {
    const matching = entries.filter((entry) => keys.includes(entry.key));
    const distinct = [...new Set(matching.map((entry) => normalize(entry.value)).filter((value) => value && value !== 'null'))];
    if (distinct.length > 1) {
      conflicts.push({
        field,
        values: matching.map((entry) => ({
          file: entry.file,
          key: entry.key,
          scope: entry.scope || null,
          value: String(entry.value),
        })),
      });
    }
  }
  return conflicts;
}

/**
 * Reads snapshot provenance from every format the adapters actually write:
 *   - key=value files: MANIFEST / manifest.txt / manifest.env
 *   - JSON: snapshot.json (Saleor, Medusa) and metadata.json (Cartwright)
 * Profile names are normalised (profile-neutral/canonical -> shared), row
 * counts come only from known count keys, and conflicting values across files
 * are reported instead of being merged last-wins.
 */
function readSnapshotMetadata(dir) {
  const metadata = {};
  const jsonDocs = {};
  const parseErrors = [];
  for (const name of SNAPSHOT_KV_FILES) {
    const parsed = parseKVFile(path.join(dir, name));
    if (parsed) metadata[name] = parsed;
  }
  for (const name of SNAPSHOT_JSON_FILES) {
    const file = path.join(dir, name);
    if (!bench.fileExists(file)) continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        metadata[name] = parsed;
        jsonDocs[name] = parsed;
      } else {
        parseErrors.push(`${name}: expected a JSON object`);
      }
    } catch (error) {
      parseErrors.push(`${name}: ${error.message}`);
    }
  }

  const entries = snapshotMetadataEntries(metadata, jsonDocs);
  const conflicts = snapshotMetadataConflicts(entries);

  const merged = {};
  for (const name of [...SNAPSHOT_SOURCE_AUTHORITY].reverse()) {
    const doc = metadata[name];
    if (!doc) continue;
    if (jsonDocs[name]) applyJsonSnapshotMetadata(merged, doc);
    else Object.assign(merged, doc);
  }

  const declaredProfiles = [...new Set(
    entries.filter((entry) => SNAPSHOT_PROFILE_KEYS.includes(entry.key))
      .map((entry) => normalizeSnapshotProfile(entry.value))
      .filter(Boolean),
  )];
  const declaredPlatforms = [...new Set(
    entries.filter((entry) => entry.key === 'platform')
      .map((entry) => String(entry.value).trim().toLowerCase())
      .filter(Boolean),
  )];
  const profileKey = SNAPSHOT_PROFILE_KEYS.find((key) => merged[key] !== undefined) || null;
  // seed_id / BENCH_SEED_ID name a snapshot build ("bench-v1"), not the fixed
  // dataset seed, so they never satisfy the seed requirement.
  const seedKey = SNAPSHOT_SEED_KEYS.find((key) => merged[key] !== undefined) || null;
  const datasetHashKey = ['dataset_hash', 'dataset_spec_hash', 'dataset_sha256']
    .find((key) => merged[key] !== undefined) || null;
  const metadataRowCounts = addRowCounts({}, merged);
  return {
    files: Object.keys(metadata),
    source: SNAPSHOT_SOURCE_AUTHORITY.find((name) => metadata[name]) || null,
    values: merged,
    profile: profileKey ? normalizeSnapshotProfile(merged[profileKey]) : null,
    profile_raw: profileKey ? merged[profileKey] : null,
    profile_source: profileKey,
    profiles: declaredProfiles,
    platform: declaredPlatforms[0] || null,
    platforms: declaredPlatforms,
    seed: seedKey ? parseSeed(merged[seedKey]) : null,
    seed_source: seedKey,
    dataset_hash: datasetHashKey ? merged[datasetHashKey] : null,
    dataset_hash_source: datasetHashKey,
    dataset_spec_hash: merged.dataset_spec_hash || null,
    created_at: merged.created_at || merged.snapshot_at || null,
    row_counts: Object.keys(metadataRowCounts).length ? metadataRowCounts : null,
    conflicts,
    parse_errors: parseErrors,
  };
}

function readDbBeforeRowCounts(file) {
  if (!file) return { source: null, status: 'missing', reason: 'no --db-before file was provided', order_count: null, tables: [] };
  if (!bench.fileExists(file)) return { source: file, status: 'missing', reason: `db-before.json not found: ${file}`, order_count: null, tables: [] };
  const snap = bench.readJson(file);
  if (!snap || snap.status !== 'ok' || !snap.data) {
    return {
      source: file,
      status: snap?.status || 'error',
      reason: snap?.reason || 'db-before snapshot is not ok',
      order_count: null,
      tables: [],
    };
  }
  const data = snap.data;
  let tables = [];
  if (Array.isArray(data.tables)) {
    tables = data.tables.map((row) => {
      if (!row || typeof row !== 'object') return null;
      const name = row.relname ?? row.table ?? row.table_name;
      const rows = row.n_live_tup ?? row.rows ?? row.table_rows ?? null;
      return name ? { table: String(name), rows: typeof rows === 'number' ? rows : null } : null;
    }).filter(Boolean);
  }
  return {
    source: file,
    status: 'ok',
    engine: snap.engine || null,
    captured_at: snap.captured_at || null,
    order_count: typeof data.order_count === 'number' ? data.order_count : null,
    order_count_reason: data.order_count_reason || null,
    tables,
  };
}

function snapshotInfo(platform, opts = {}) {
  const lookup = snapshotDirFor(platform, opts);
  const dir = lookup.selected;
  const exists = bench.dirExists(dir);
  const result = {
    platform,
    selected: dir,
    selected_relative: tillRelative(bench.REPO_ROOT, dir),
    selected_source: lookup.source,
    candidates: lookup.candidates,
    exists,
  };
  let metadata = { profile: null, seed: null, profile_source: null, seed_source: null, row_counts: null, files: [] };
  if (exists) {
    const hashed = hashDirectory(dir);
    result.hash = hashed.aggregate;
    result.files = hashed.files;
    result.bytes = hashed.bytes;
    result.checksums = verifyChecksums(dir);
    metadata = readSnapshotMetadata(dir);
  } else {
    result.hash = null;
    result.files = [];
    result.bytes = 0;
    result.checksums = null;
  }
  result.metadata = metadata;
  result.profile = metadata.profile;
  result.profile_source = metadata.profile_source;
  result.profiles = metadata.profiles || (metadata.profile ? [metadata.profile] : []);
  result.platform = metadata.platform || null;
  result.platforms = metadata.platforms || [];
  result.platform_mismatch = result.platforms.filter((declared) => declared !== String(platform).toLowerCase());
  result.conflicts = metadata.conflicts || [];
  result.seed = metadata.seed;
  result.seed_source = metadata.seed_source;
  result.dataset_hash = metadata.dataset_hash || null;
  result.dataset_hash_source = metadata.dataset_hash_source || null;
  result.dataset_spec_hash = metadata.dataset_spec_hash || null;
  result.created_at = metadata.created_at || null;
  result.run_seed = parseSeed(opts.seed);
  result.row_counts = readDbBeforeRowCounts(opts.dbBefore);
  result.metadata_row_counts = metadata.row_counts;
  return result;
}

/* ------------------------------------------------------------------------- */
/* cgroup provenance                                                         */
/* ------------------------------------------------------------------------- */

function liveCgroupDir(root, rawPath) {
  const text = String(rawPath || '');
  if (text === root || text.startsWith(`${root}${path.sep}`)) return text;
  const name = text.replace(/^\/sys\/fs\/cgroup\/?/, '');
  return path.resolve(root, name);
}

function readLiveCgroup(root, relativePath, name) {
  const dir = liveCgroupDir(root, relativePath);
  const read = (file) => {
    const full = path.join(dir, file);
    return bench.fileExists(full) ? fs.readFileSync(full, 'utf8').trim() : null;
  };
  return {
    name,
    path: dir,
    exists: bench.dirExists(dir),
    cpu_max: read('cpu.max'),
    memory_max: read('memory.max'),
    memory_swap_max: read('memory.swap.max'),
    subtree_control: read('cgroup.subtree_control'),
  };
}

function cgroupInfo(platform, opts = {}) {
  const reasons = [];
  let verify = null;
  let artifact = null;
  let source = null;
  if (opts.cgroupVerify) {
    artifact = opts.cgroupVerify;
    source = 'manifest --cgroup-verify';
    if (bench.fileExists(opts.cgroupVerify)) {
      try {
        verify = bench.readJson(opts.cgroupVerify);
      } catch (error) {
        reasons.push(`cgroup verify artifact unreadable: ${error.message}`);
      }
    } else {
      reasons.push(`cgroup verify artifact not found: ${opts.cgroupVerify}`);
    }
  } else if (!opts.dryRun) {
    const script = path.join(opts.runnerDir || bench.RUNNER_DIR, 'stack_cgroup.sh');
    if (bench.fileExists(script)) {
      const res = spawnSync('bash', [script, 'verify', platform, '--json'], {
        encoding: 'utf8', timeout: 30000, env: opts.env || process.env,
      });
      source = 'stack_cgroup.sh verify';
      if (res.status === 0 || String(res.stdout || '').trim().startsWith('{')) {
        try {
          verify = JSON.parse(String(res.stdout || '').trim());
        } catch (error) {
          reasons.push(`stack_cgroup.sh verify produced invalid JSON: ${error.message}`);
        }
      } else {
        reasons.push(`stack_cgroup.sh verify failed (exit ${res.status}): ${String(res.stderr || '').trim().slice(0, 500)}`);
      }
    } else {
      reasons.push(`stack_cgroup.sh not found at ${script}`);
    }
  } else {
    source = 'dry-run';
    reasons.push('dry-run: live cgroup verification skipped');
  }

  const containersInfo = verify?.containers && typeof verify.containers === 'object' ? verify.containers : null;
  const result = {
    verified: false,
    source,
    artifact: artifact ? artifact : null,
    schema: verify?.schema || null,
    layout: verify?.layout || (opts.env || process.env).BENCH_CGROUP_LAYOUT || 'slice',
    root: verify?.root || '/sys/fs/cgroup',
    checks: Array.isArray(verify?.checks) ? verify.checks : [],
    slices: [],
    containers: {
      checked: containersInfo?.checked === true,
      ok: containersInfo?.ok ?? null,
      expected_slice: containersInfo?.expected_slice ?? null,
      items: Array.isArray(containersInfo?.items) ? containersInfo.items : [],
      failures: Array.isArray(containersInfo?.failures) ? containersInfo.failures : [],
    },
    warnings: verify?.warnings || [],
    mismatch: [],
    reasons,
  };

  if (verify) {
    if (verify.schema !== 'commerce-bench/cgroup-verify/1') {
      reasons.push(`unexpected cgroup verify schema: ${verify.schema || '<missing>'}`);
    }
    if (verify.ok !== true) {
      reasons.push('stack_cgroup.sh verify reported ok=false');
      for (const slice of Array.isArray(verify.slices) ? verify.slices : []) {
        for (const check of slice.checks || []) {
          if (!check.ok) {
            reasons.push(`${slice.label || slice.name} ${check.field}: actual=${JSON.stringify(check.actual)} expected=${JSON.stringify(check.expected)}`);
          }
        }
      }
    }
    if (!containersInfo || containersInfo.checked !== true) {
      reasons.push('cgroup verify artifact did not prove container placement (containers.checked != true)');
    } else if (containersInfo.ok !== true) {
      reasons.push('cgroup verify artifact reports containers outside the SUT slice');
      for (const failure of Array.isArray(containersInfo.failures) ? containersInfo.failures : []) {
        reasons.push(`container: ${failure}`);
      }
    }
    if (!verify.root) {
      reasons.push('cgroup verify artifact has no root record; live cgroup values cannot be compared');
    }
    const root = verify.root || '/sys/fs/cgroup';
    for (const slice of Array.isArray(verify.slices) ? verify.slices : []) {
      const actual = slice.actual || {};
      const live = readLiveCgroup(root, slice.path, slice.name || slice.label);
      const sliceResult = {
        name: slice.name || null,
        label: slice.label || null,
        path: slice.path || null,
        ok: slice.ok === true,
        expected: slice.expected || null,
        actual: {
          cpu_max: actual.cpu_max ?? null,
          memory_max: actual.memory_max ?? null,
          memory_swap_max: actual.memory_swap_max ?? null,
          subtree_control: actual.subtree_control ?? null,
        },
        live: {
          exists: live.exists,
          cpu_max: live.cpu_max,
          memory_max: live.memory_max,
          memory_swap_max: live.memory_swap_max,
          subtree_control: live.subtree_control,
        },
        live_matches_verify: null,
      };
      if (verify.root && bench.dirExists(root) && bench.dirExists(liveCgroupDir(root, slice.path))) {
        const compare = [];
        const pairs = [
          ['cpu_max', 'cpu.max'], ['memory_max', 'memory.max'],
          ['memory_swap_max', 'memory.swap.max'], ['subtree_control', 'cgroup.subtree_control'],
        ];
        for (const [key, field] of pairs) {
          if (String(actual[key] ?? '') !== String(live[key] ?? '')) {
            compare.push({ field, verify: actual[key] ?? null, live: live[key] ?? null });
          }
        }
        sliceResult.live_matches_verify = compare.length === 0;
        for (const mismatch of compare) {
          result.mismatch.push({ slice: slice.name || slice.label, ...mismatch });
          reasons.push(`${slice.label || slice.name} live ${mismatch.field} (${mismatch.live}) differs from verified value (${mismatch.verify})`);
        }
      } else if (verify.root) {
        result.mismatch.push({ slice: slice.name || slice.label, field: 'path', verify: slice.path, live: null });
        reasons.push(`${slice.label || slice.name} live cgroup path is missing: ${slice.path}`);
      }
      result.slices.push(sliceResult);
    }
    const allOk = verify.ok === true && Boolean(verify.root) && result.mismatch.length === 0
      && result.slices.length > 0 && result.slices.every((s) => s.ok)
      && containersInfo?.checked === true && containersInfo?.ok === true;
    result.verified = allOk && verify.schema === 'commerce-bench/cgroup-verify/1';
    if (!result.slices.length) reasons.push('cgroup verify artifact contains no slices');
  }
  result.reasons = [...new Set(reasons)];
  return result;
}

/* ------------------------------------------------------------------------- */
/* environment provenance                                                    */
/* ------------------------------------------------------------------------- */

function envNames(platform) {
  const file = path.join(bench.adapterDir(platform), '.env.example');
  if (!bench.fileExists(file)) return [];
  return fs.readFileSync(file, 'utf8')
    .split(/\r?\n/)
    .map((line) => /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(line))
    .filter(Boolean)
    .map((match) => match[1])
    .sort();
}

function benchEnvSummary(env = process.env) {
  const recorded = {};
  const redacted = [];
  const names = [];
  for (const key of Object.keys(env).sort()) {
    if (!/^BENCH_[A-Z0-9_]+$/.test(key)) continue;
    names.push(key);
    const value = String(env[key] ?? '');
    if (SECRET_ENV_RE.test(key) || value.length > MAX_RECORDED_ENV_VALUE) {
      redacted.push({
        name: key,
        bytes: Buffer.byteLength(value),
        sha256: bench.sha256Text(value),
        reason: SECRET_ENV_RE.test(key) ? 'secret-shaped name' : 'value too long to record',
      });
    } else {
      recorded[key] = value;
    }
  }
  return { bench_env: recorded, redacted_env: redacted, env_names: names };
}

/* ------------------------------------------------------------------------- */
/* build manifest                                                            */
/* ------------------------------------------------------------------------- */

function planMetadata(opts) {
  if (!opts.plan) return null;
  const info = { file: tillRelative(bench.REPO_ROOT, opts.plan), exists: bench.fileExists(opts.plan), sha256: null, seed: null, profiles: [] };
  if (!info.exists) return info;
  info.sha256 = bench.sha256File(opts.plan);
  try {
    const plan = bench.readJson(opts.plan);
    info.seed = plan.seed ?? null;
    info.steps = Array.isArray(plan.steps) ? plan.steps.length : null;
    info.profiles = Array.isArray(plan.profiles) ? plan.profiles : [];
    info.selected_run_profiles = Array.isArray(plan.selected_run_profiles) ? plan.selected_run_profiles : [];
  } catch (error) {
    info.reason = `plan is not valid JSON: ${error.message}`;
  }
  return info;
}

function tuningInfo(platform, profile) {
  const dir = bench.adapterDir(platform);
  const baseFile = path.join(dir, 'compose.yml');
  const overlayFile = path.join(dir, 'compose.tuned.yml');
  const hasOverlay = bench.fileExists(overlayFile);
  const overlayApplied = profile === 'tuned' && hasOverlay;
  const settings = [];
  if (overlayApplied) {
    const overlay = loadYamlFile(overlayFile);
    for (const [service, values] of Object.entries(overlay.services || {})) {
      for (const [key, value] of Object.entries(values || {})) {
        settings.push({ service, key, value });
      }
    }
  }
  return {
    profile,
    active: {
      overlay_applied: overlayApplied,
      overlay: overlayApplied ? tillRelative(bench.REPO_ROOT, overlayFile) : null,
      overlay_sha256: overlayApplied ? bench.sha256File(overlayFile) : null,
      settings,
      settings_sha256: bench.sha256Text(JSON.stringify(settings)),
    },
    oob: {
      overlay_applied: false,
      vendor_defaults: true,
      base_compose: tillRelative(bench.REPO_ROOT, baseFile),
      base_compose_sha256: bench.fileExists(baseFile) ? bench.sha256File(baseFile) : null,
    },
  };
}

function capabilityVersion(platform) {
  const file = path.join(bench.adapterDir(platform), 'capabilities.json');
  const caps = bench.readJson(file, {});
  const direct = caps[`${platform}_version`];
  if (direct) return String(direct);
  if (caps.version) return String(caps.version);
  if (caps.versions && typeof caps.versions === 'object') {
    return Object.entries(caps.versions).map(([k, v]) => `${k}=${v}`).join('; ');
  }
  return 'unknown';
}

function buildManifest(opts) {
  const env = opts.env || process.env;
  const adapterDir = opts.adapterDir || bench.adapterDir(opts.platform);
  const repoRoot = opts.repoRoot || bench.REPO_ROOT;
  const runnerDir = opts.runnerDir || bench.RUNNER_DIR;
  const git = opts.git || gitInfo(repoRoot, env);
  const composeInfo = composeImageInfo(opts.platform, { env, adapterDir, runnerDir, profile: opts.profile });
  const imageEntries = [...composeInfo.images];
  const addToolImage = (reference, kind, service, source) => {
    if (!reference) return;
    const existing = imageEntries.find((image) => image.reference === reference);
    if (existing) {
      if (!existing.services.includes(service)) existing.services.push(service);
      if (!existing.sources.includes(source)) existing.sources.push(source);
      return;
    }
    imageEntries.push({
      reference,
      kind,
      sources: [source],
      services: [service],
      digest_pinned: /@sha256:[0-9a-f]{64}$/.test(reference),
    });
  };
  addToolImage(env.BENCH_K6_IMAGE || K6_DEFAULT_PIN, 'generator', 'k6', 'runner/bench.sh');
  addToolImage(env.BENCH_DRIVER_IMAGE || DRIVER_DEFAULT_PIN, 'driver', 'adapter-driver', 'runner/bench.sh');
  const images = resolveImages({ images: imageEntries }, {
    dryRun: opts.dryRun,
    digests: opts.digests !== false,
    imageResolver: opts.imageResolver,
    env,
  });
  const buildContexts = (opts.buildContexts
    || composeInfo.build_contexts.map((entry) => buildContextInfo(entry)));
  const inputs = opts.inputFiles || inputFilesFor(opts.platform, opts.k6Script, { repoRoot, adapterDir, runnerDir });
  const snapshot = opts.snapshot || snapshotInfo(opts.platform, {
    env, adapterDir, seed: opts.seed, dbBefore: opts.dbBefore,
    plan: opts.plan, snapshotMetadata: opts.snapshotMetadata,
  });
  const cgroup = opts.cgroup || cgroupInfo(opts.platform, {
    cgroupVerify: opts.cgroupVerify, dryRun: opts.dryRun, env, runnerDir,
  });
  const benchEnv = benchEnvSummary(env);
  const plan = planMetadata(opts);

  const missing = [];
  if (!git.available) missing.push('git.sha');
  for (const rel of inputs.missingRequired) missing.push(`inputs:${rel}`);
  if (!composeInfo.files.length) missing.push('inputs:compose');
  for (const item of composeInfo.unresolved) {
    missing.push(`${item.kind}:${item.service}:${item.raw}`);
  }
  for (const image of images) {
    if (image.resolution === 'skipped_no_digests') missing.push(`image:${image.reference}:resolution_skipped`);
    else if (image.resolution !== 'skipped_dry_run' && image.found !== true) {
      missing.push(`image:${image.reference}:unresolved`);
    }
  }
  const nginxImage = images.find((image) => image.services.includes('nginx'));
  if (nginxImage && !nginxImage.digest_pinned) missing.push(`image:${nginxImage.reference}:not_digest_pinned`);
  for (const image of images) {
    if ((image.kind === 'generator' || image.kind === 'driver') && !image.digest_pinned) {
      missing.push(`image:${image.reference}:not_digest_pinned`);
    }
  }
  for (const ctx of buildContexts) {
    const label = ctx.context_relative || ctx.context;
    if (!ctx.exists) missing.push(`build_context:${label}:missing`);
    if (ctx.exists && !ctx.dockerfile_sha256) missing.push(`build_context:${label}:dockerfile_missing`);
    if (ctx.exists && !ctx.git?.available) {
      if (opts.platform === 'cartwright' || ctx.service === 'backend') {
        missing.push(`build_context:${label}:git_sha`);
      } else if (!Object.keys(ctx.metadata_sha256 || {}).length) {
        missing.push(`build_context:${label}:no_source_provenance`);
      }
    }
  }
  if (!snapshot.exists) missing.push('snapshot:path');
  if (snapshot.exists && !snapshot.hash) missing.push('snapshot:hash');
  if (!snapshot.row_counts || snapshot.row_counts.status !== 'ok') missing.push('snapshot:row_counts');
  if (snapshot.exists && snapshot.checksums && snapshot.checksums.ok !== true) missing.push('snapshot:checksums');
  if (snapshot.metadata && Array.isArray(snapshot.metadata.parse_errors)) {
    for (const error of snapshot.metadata.parse_errors) missing.push(`snapshot:metadata_parse:${error}`);
  }
  for (const conflict of Array.isArray(snapshot.conflicts) ? snapshot.conflicts : []) {
    const detail = conflict.values.map((value) => (
      `${value.file}${value.scope ? `[${value.scope}]` : ''}:${value.key}=${value.value}`
    )).join('|');
    missing.push(`snapshot:metadata_conflict:${conflict.field}:${detail}`);
  }
  if (Array.isArray(snapshot.platform_mismatch) && snapshot.platform_mismatch.length) {
    missing.push(`snapshot:platform_foreign:${snapshot.platform_mismatch.join(',')} (adapter is ${opts.platform}; remove the foreign metadata and regenerate)`);
  }
  const declaredProfiles = Array.isArray(snapshot.profiles) && snapshot.profiles.length
    ? snapshot.profiles
    : (snapshot.profile ? [snapshot.profile] : []);
  if (!declaredProfiles.length) {
    missing.push('snapshot:profile (snapshot metadata declares no profile; regenerate the snapshot with fixtures/snapshot.sh)');
  } else if (!declaredProfiles.every((declared) => profileCompatible(declared, opts.profile))) {
    missing.push('snapshot:profile_mismatch');
  }
  if (!snapshot.seed) {
    missing.push('snapshot:seed (snapshot metadata has no seed; regenerate the snapshot with fixtures/snapshot.sh)');
  }
  if (!snapshot.dataset_hash) {
    missing.push('snapshot:dataset_hash (snapshot metadata has no dataset hash; regenerate the snapshot with fixtures/snapshot.sh)');
  }
  if (!cgroup.verified) {
    missing.push('cgroup:verify');
    for (const reason of cgroup.reasons) missing.push(`cgroup:${reason}`);
  }

  const manifest = {
    schema: 'commerce-bench/manifest/1',
    run_id: path.basename(opts.runDir),
    created_at: new Date().toISOString(),
    platform: opts.platform,
    platform_version: capabilityVersion(opts.platform),
    profile: opts.profile,
    phase: opts.phase,
    families: opts.families,
    run_profile: opts.runProfile || null,
    label: opts.label || null,
    adapter_present: bench.adapterPresent(opts.platform),
    host: bench.hostInfo(),
    toolchain: bench.toolchainInfo(),
    git,
    images,
    build_contexts: buildContexts,
    inputs: inputs.inputs,
    snapshot,
    cgroup,
    provenance: {
      complete: missing.length === 0,
      missing,
      generated_at: new Date().toISOString(),
    },
    config: {
      cgroup: {
        sut: cgroup.slices.find((s) => s.name === 'sut')?.path || `${env.BENCH_SUT_CGROUP || env.BENCH_CGROUP_PARENT || 'bench.slice'}`,
        generator: cgroup.slices.find((s) => s.name === 'generator')?.path || `${env.BENCH_GENERATOR_CGROUP || 'benchgen.slice'}`,
        layout: cgroup.layout,
        root: cgroup.root,
        verified: cgroup.verified,
        verify_source: cgroup.source,
        verify_artifact: cgroup.artifact,
        slices: cgroup.slices,
        warnings: cgroup.warnings,
      },
      nginx: {
        config: 'nginx/nginx.conf',
        image: nginxImage?.reference || null,
        image_digest_pinned: Boolean(nginxImage?.digest_pinned),
        shared: true,
        inside_sut_cgroup: true,
        host_port: Number(env.BENCH_NGINX_PORT || 8080),
        memory_limit: env.BENCH_NGINX_MEM_LIMIT || '256m',
        memory_limit_bytes: parseMemoryBytes(env.BENCH_NGINX_MEM_LIMIT) ?? 256 * 1024 * 1024,
      },
      profile: opts.profile,
      plan,
      seed: parseSeed(opts.seed),
      tuning: tuningInfo(opts.platform, opts.profile),
      k6_script: opts.k6Script ? tillRelative(bench.REPO_ROOT, opts.k6Script) : null,
    },
    environment: {
      // Names only for adapter env. Effective non-secret BENCH_* values used
      // for this run are recorded below; secret-shaped values are hashed.
      adapter_env_names: envNames(opts.platform),
      secret_values_recorded: false,
      bench_env: benchEnv.bench_env,
      redacted_env: benchEnv.redacted_env,
      env_names: benchEnv.env_names,
    },
    notes: [
      'N/A sentinel for numeric fields is -1.',
      'Image digests are resolved only from images already present locally; no pull happens here.',
      'Build contexts are recorded separately from image references and carry their own source provenance.',
      'Provenance completeness is enforced: missing required provenance makes this manifest exit non-zero and benchmark.sh marks the run invalid.',
    ],
  };
  return manifest;
}

function mainManifest(argv) {
  const opts = parseArgs(argv);
  bench.ensureDir(opts.runDir);
  const manifest = buildManifest(opts);
  if (opts.dryRun) {
    if (!manifest.provenance.complete) {
      process.stderr.write(`[bench] manifest dry-run provenance incomplete: ${manifest.provenance.missing.join('; ')}\n`);
    }
    process.stdout.write(`${JSON.stringify({ ...manifest, dry_run: true }, null, 2)}\n`);
    return 0;
  }
  const file = bench.writeJson(path.join(opts.runDir, 'manifest.json'), manifest);
  process.stderr.write(`[bench] wrote ${file}\n`);
  if (!manifest.provenance.complete) {
    process.stderr.write(
      `[bench] manifest provenance INCOMPLETE; refusing clean run:\n  ${manifest.provenance.missing.join('\n  ')}\n`,
    );
    return 2;
  }
  return 0;
}

/* ------------------------------------------------------------------------- */
/* run status.json                                                           */
/* ------------------------------------------------------------------------- */

function normalizeStatusError(entry) {
  if (typeof entry === 'string') return { code: entry, message: entry, stack: null };
  const code = String(entry?.code ?? 'error');
  const message = String(entry?.message ?? entry?.detail ?? '').slice(0, 4000);
  let stack = entry?.stack;
  if (!stack && entry?.error && typeof entry.error === 'object') {
    stack = entry.error.stack;
  }
  return {
    code,
    message,
    stack: stack ? String(stack).slice(0, 8000) : null,
  };
}

function normalizeStatusChecks(input) {
  if (Array.isArray(input)) {
    return input.map((raw) => {
      const name = String(raw?.name ?? '').trim();
      if (!name) throw new Error('status check needs a name');
      const status = String(raw?.status ?? '');
      if (!CHECK_STATUSES.includes(status)) {
        throw new Error(`invalid status check status ${JSON.stringify(status)} for ${name}`);
      }
      return {
        name,
        status,
        detail: raw.detail === undefined ? null : raw.detail,
        reason: raw.reason === undefined ? null : raw.reason,
      };
    });
  }
  const out = [];
  for (const [name, raw] of Object.entries(input || {})) {
    const ok = raw && typeof raw === 'object' ? Boolean(raw.ok) : Boolean(raw);
    const detail = raw && typeof raw === 'object' && raw.detail !== undefined
      ? String(raw.detail) : (typeof raw === 'string' ? raw : null);
    const explicitStatus = raw && typeof raw === 'object' ? String(raw.status ?? '') : '';
    const status = CHECK_STATUSES.includes(explicitStatus)
      ? explicitStatus
      : (ok ? 'pass' : 'fail');
    out.push({
      name,
      status,
      detail,
      reason: status === 'pass' ? null : (detail || (status === 'warn' ? 'warning' : 'failed')),
    });
  }
  return out;
}

function writeRunStatus(runDir, patch = {}, options = {}) {
  const file = path.join(runDir, 'status.json');
  const reset = options.reset === true;
  const prev = reset || !bench.fileExists(file) ? {} : bench.readJson(file, {});
  const STATE_RANK = { complete: 0, diagnostic: 1, smoke: 2, invalid: 3, aborted: 4 };
  let state = patch.state !== undefined ? patch.state : prev.state;
  if (!reset && prev.state && (STATE_RANK[prev.state] ?? 0) > (STATE_RANK[state] ?? 0)) {
    // A stricter lifecycle state from a prior writer (for example verdict.js)
    // always wins over a looser patch; a run never becomes more complete.
    state = prev.state;
  }
  if (!RUN_STATES.includes(state)) {
    throw new Error(`invalid run status state ${JSON.stringify(state)}; expected one of ${RUN_STATES.join('|')}`);
  }
  const reasons = [];
  for (const reason of [
    ...(Array.isArray(prev.reasons) ? prev.reasons : []),
    ...(Array.isArray(patch.reasons) ? patch.reasons : []),
    ...(typeof patch.reason === 'string' ? [patch.reason] : []),
  ]) {
    const text = String(reason ?? '').trim();
    if (text && !reasons.includes(text)) reasons.push(text.slice(0, 2000));
  }
  const prevChecks = Array.isArray(prev.checks)
    ? normalizeStatusChecks(prev.checks)
    : normalizeStatusChecks(prev.checks || {});
  const patchChecks = normalizeStatusChecks(
    Array.isArray(patch.checks) ? patch.checks : (patch.checks || {}),
  );
  const byName = new Map(prevChecks.map((check) => [check.name, check]));
  for (const check of patchChecks) byName.set(check.name, check);
  const checks = [...byName.values()];
  const errors = [
    ...(Array.isArray(prev.errors) ? prev.errors : []),
    ...(Array.isArray(patch.errors) ? patch.errors : []),
  ].map(normalizeStatusError);
  const run = { ...(prev.run || {}), ...(patch.run || {}) };
  const platform = patch.platform ?? run.platform ?? prev.platform ?? 'unknown';
  const profileRaw = patch.profile ?? run.deployment_profile ?? run.profile ?? prev.profile;
  const profile = ['oob', 'tuned', 'capacity'].includes(String(profileRaw || '')) ? String(profileRaw) : undefined;
  const runProfile = patch.run_profile ?? run.run_profile ?? prev.run_profile ?? null;
  const phase = patch.phase ?? run.phase ?? prev.phase ?? 'unknown';
  const workloadCheck = checks.find((check) => check.name === 'workload');
  const noWorkload = patch.no_workload !== undefined
    ? Boolean(patch.no_workload)
    : (workloadCheck ? workloadCheck.status === 'fail' : Boolean(prev.no_workload));
  const qualityIssues = [];
  for (const issue of [
    ...(Array.isArray(prev.quality_issues) ? prev.quality_issues : []),
    ...(Array.isArray(patch.quality_issues) ? patch.quality_issues : []),
  ]) {
    const text = String(issue ?? '').trim();
    if (text && !qualityIssues.includes(text)) qualityIssues.push(text);
  }
  const firstReason = reasons.length ? reasons.slice(0, 5).join('; ').slice(0, 2000) : null;
  const out = {
    schema: RUN_STATUS_SCHEMA,
    run_id: path.basename(runDir),
    state,
    reason: patch.reason !== undefined ? patch.reason : (prev.reason && !reset ? prev.reason : firstReason),
    reasons,
    platform,
    ...(profile ? { profile } : {}),
    run_profile: runProfile,
    phase,
    generated_at: options.now ? new Date(options.now).toISOString() : new Date().toISOString(),
    no_workload: noWorkload,
    quality_issues: qualityIssues,
    checks,
    errors,
  };
  for (const key of ['run', 'artifacts', 'k6_window', 'cgroup', 'chaos', 'driver', 'meta']) {
    if (patch[key] !== undefined) out[key] = patch[key];
    else if (!reset && prev[key] !== undefined) out[key] = prev[key];
  }
  bench.ensureDir(runDir);
  bench.writeJson(file, out);
  return out;
}

function statusUsage() {
  return 'usage: manifest.js status --run-dir DIR --spec FILE|- [--reset]';
}

function parseStatusArgs(argv) {
  const opts = { reset: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      i += 1;
      if (i >= argv.length) throw new Error(`${arg} needs a value`);
      return argv[i];
    };
    switch (arg) {
      case '--run-dir': opts.runDir = path.resolve(next()); break;
      case '--spec': opts.spec = next(); break;
      case '--reset': opts.reset = true; break;
      case '-h': case '--help': process.stderr.write(`${statusUsage()}\n`); process.exit(0); break;
      default: throw new Error(`unknown argument: ${arg}`);
    }
  }
  if (!opts.runDir || !opts.spec) throw new Error(statusUsage());
  return opts;
}

function mainStatus(argv) {
  const opts = parseStatusArgs(argv);
  const raw = opts.spec === '-' ? fs.readFileSync(0, 'utf8') : fs.readFileSync(opts.spec, 'utf8');
  let spec;
  try {
    spec = JSON.parse(raw);
  } catch (error) {
    throw new Error(`status spec is not valid JSON: ${error.message}`);
  }
  const status = writeRunStatus(opts.runDir, spec, { reset: opts.reset });
  process.stderr.write(`[bench] status ${status.state} -> ${path.join(opts.runDir, 'status.json')}\n`);
  return 0;
}

function main(argv) {
  if (argv[0] === 'status') return mainStatus(argv.slice(1));
  return mainManifest(argv);
}

if (require.main === module) {
  try {
    const code = main(process.argv.slice(2));
    if (typeof code === 'number' && code !== 0) process.exit(code);
  } catch (error) {
    process.stderr.write(`[bench] manifest error: ${error.stack || error.message}\n`);
    process.exit(2);
  }
}

module.exports = {
  RUN_STATES,
  RUN_STATUS_SCHEMA,
  NGINX_DEFAULT_PIN,
  K6_DEFAULT_PIN,
  DRIVER_DEFAULT_PIN,
  buildManifest,
  buildContextInfo,
  capabilityVersion,
  cgroupInfo,
  composeImageInfo,
  dockerImageInfo,
  envNames,
  benchEnvSummary,
  gitInfo,
  imageReferences,
  inputFilesFor,
  interpolateCompose,
  parseSeed,
  resolveImages,
  snapshotInfo,
  tuningInfo,
  writeRunStatus,
};
