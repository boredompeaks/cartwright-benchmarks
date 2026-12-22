#!/usr/bin/env node
'use strict';

/**
 * Dataset metadata + snapshot checksum helper for the Cartwright fixtures.
 *
 *   node metadata.js write    --marker FILE --out FILE [--profile P]
 *   node metadata.js snapshot --snapshot DIR --metadata FILE --handles FILE
 *   node metadata.js verify   --snapshot DIR [--profile P]
 *
 * It never prints or stores credentials. The metadata file records the fixed
 * seed, effective counts, profile, dataset.yaml spec hash and canonical media
 * hash; the snapshot metadata additionally records the DB dump / media archive
 * / handles manifest checksums and a snapshot hash. reset.sh calls `verify`
 * before touching the database and fails loudly on any mismatch; it never
 * reseeds.
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const FIXTURES_DIR = __dirname;
const ADAPTER_DIR = path.resolve(FIXTURES_DIR, '..');
const REPO_ROOT = path.resolve(ADAPTER_DIR, '..', '..');
const DATASET_FILE = path.join(REPO_ROOT, 'dataset.yaml');
const MEDIA_FILE = path.join(REPO_ROOT, 'media', 'bench-product.png');
const MEDIA_MANIFEST = path.join(REPO_ROOT, 'media', 'MANIFEST.json');

const COUNT_ENV_KEYS = Object.freeze({
  BENCH_PRODUCT_COUNT: 'products',
  BENCH_VARIANTS_PER_PRODUCT: 'variants_per_product',
  BENCH_CATEGORY_COUNT: 'categories',
  BENCH_HOT_PRODUCT_COUNT: 'hot_products',
  BENCH_COLD_STOCK: 'cold_stock_per_variant',
  BENCH_HOT_STOCK: 'hot_stock_per_variant',
  BENCH_CUSTOMER_COUNT: 'customers',
  BENCH_ADDRESSES_PER_CUSTOMER: 'addresses_per_customer',
  BENCH_HISTORICAL_ORDER_COUNT: 'historical_orders',
  BENCH_STAFF_POOL_SIZE: 'staff_pool_size',
  BENCH_CUSTOMER_POOL_SIZE: 'customer_pool_size',
  BENCH_PRODUCT_POOL_SIZE: 'product_pool_size',
  BENCH_COUPON_ONCE_COUNT: 'coupons_once',
  BENCH_COUPON_PERCENT_COUNT: 'coupons_percent',
  BENCH_COUPON_FIXED_COUNT: 'coupons_fixed',
  BENCH_COUPON_EXPIRED_COUNT: 'coupons_expired',
});

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function sha256File(file) {
  return sha256(fs.readFileSync(file));
}

function sortKeys(value) {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, sortKeys(value[key])]));
  }
  return value;
}

function canonicalJson(value) {
  return JSON.stringify(sortKeys(value));
}

function fail(message) {
  process.stderr.write(`[metadata] ERROR: ${message}\n`);
  process.exit(1);
}

function parseArgs(argv) {
  const [command, ...rest] = argv;
  const opts = { command };
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index];
    if (arg === '--marker') opts.marker = path.resolve(rest[++index]);
    else if (arg === '--out') opts.out = path.resolve(rest[++index]);
    else if (arg === '--profile') opts.profile = rest[++index];
    else if (arg === '--snapshot') opts.snapshot = path.resolve(rest[++index]);
    else if (arg === '--metadata') opts.metadata = path.resolve(rest[++index]);
    else if (arg === '--handles') opts.handles = path.resolve(rest[++index]);
    else fail(`unknown argument: ${arg}`);
  }
  return opts;
}

function requestedProfile(explicit) {
  if (explicit) return explicit;
  if (process.env.BENCH_DATASET_PROFILE) return process.env.BENCH_DATASET_PROFILE;
  if (process.env.BENCH_DEPLOY_PROFILE) return process.env.BENCH_DEPLOY_PROFILE;
  const profile = String(process.env.BENCH_PROFILE || '');
  if (['oob', 'tuned', 'capacity'].includes(profile)) return profile;
  return '';
}

function readJson(file, label) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    fail(`${label} is not readable JSON (${file}): ${error.message}`);
  }
}

function validateSeedMarker(marker) {
  const errors = [];
  if (!marker || typeof marker !== 'object') return ['marker is not an object'];
  if (marker.platform !== 'cartwright') errors.push(`marker platform ${marker.platform} != cartwright`);
  if (!Number.isInteger(marker.seed)) errors.push('marker seed must be an integer');
  if (!marker.counts || typeof marker.counts !== 'object') errors.push('marker counts missing');
  if (!marker.env || typeof marker.env !== 'object') errors.push('marker env missing');
  if (!marker.media || typeof marker.media !== 'object') errors.push('marker media missing');
  if (marker.media) {
    if (marker.media.bytes !== 70) errors.push(`marker media bytes ${marker.media.bytes} != 70`);
    if (marker.media.sha256 !== 'c414cd0e204de974f73753c7e28d7638e7b3691bb8b1a2bab6b25bb7fed7ce77') {
      errors.push('marker media sha256 is not the canonical hash');
    }
  }
  for (const name of Object.keys(COUNT_ENV_KEYS)) {
    if (typeof marker.env?.[name] !== 'number' || marker.env[name] <= 0) {
      errors.push(`marker env.${name} must be a positive number`);
    }
  }
  const counts = marker.counts || {};
  if (['coupons_once', 'coupons_percent', 'coupons_fixed'].every((key) => Number.isInteger(counts[key]))) {
    const active = counts.coupons_once + counts.coupons_percent + counts.coupons_fixed;
    if (Number.isInteger(counts.coupons) && counts.coupons !== active) {
      errors.push(`marker counts.coupons ${counts.coupons} != once+percent+fixed ${active}`);
    }
  }
  return errors;
}

function cmdWrite(opts) {
  if (!opts.marker || !opts.out) fail('write requires --marker FILE and --out FILE');
  if (!fs.existsSync(opts.marker)) fail(`seed marker file not found: ${opts.marker}`);
  const marker = readJson(opts.marker, 'seed marker');
  const errors = validateSeedMarker(marker);
  if (errors.length) fail(`invalid seed metadata: ${errors.join('; ')}`);
  if (fs.existsSync(MEDIA_MANIFEST)) {
    const manifest = readJson(MEDIA_MANIFEST, 'media manifest');
    if (manifest.sha256 !== marker.media.sha256 || manifest.bytes !== marker.media.bytes) {
      fail('media/MANIFEST.json differs from the seeded canonical media metadata');
    }
    if (sha256File(MEDIA_FILE) !== manifest.sha256) {
      fail('media/bench-product.png does not match media/MANIFEST.json');
    }
  }
  const profile = opts.profile || marker.profile || requestedProfile() || 'canonical';
  const metadata = {
    schema: 'commerce-bench/dataset-metadata/1',
    platform: marker.platform,
    dataset_schema: marker.dataset_schema,
    dataset_file: 'dataset.yaml',
    dataset_sha256: sha256File(DATASET_FILE),
    dataset_spec_hash: sha256File(DATASET_FILE),
    seed: marker.seed,
    profile,
    created_at: new Date().toISOString(),
    id_scheme_version: marker.id_scheme_version,
    currency: marker.currency,
    prices: marker.prices,
    counts: marker.counts,
    env: marker.env,
    media: marker.media,
    snapshot: null,
  };
  fs.writeFileSync(opts.out, `${JSON.stringify(metadata, null, 2)}\n`);
  process.stdout.write(`${JSON.stringify({ written: opts.out, seed: metadata.seed, profile: metadata.profile, dataset_sha256: metadata.dataset_sha256 })}\n`);
}

function artifactsFor(snapshotDir) {
  const names = ['cartwright.dump', 'media.tgz', 'handles.json'];
  const artifacts = {};
  for (const name of names) {
    const file = path.join(snapshotDir, name);
    if (!fs.existsSync(file)) fail(`snapshot artifact missing: ${file} - run fixtures/snapshot.sh first`);
    const stat = fs.statSync(file);
    if (stat.size <= 0) fail(`snapshot artifact is empty: ${file}`);
    artifacts[name] = { bytes: stat.size, sha256: sha256File(file) };
  }
  return artifacts;
}

function snapshotHashFor(meta) {
  const core = {
    platform: meta.platform,
    dataset: meta.dataset,
    snapshot: {
      profile: meta.snapshot.profile,
      seed: meta.snapshot.seed,
      counts: meta.snapshot.counts,
      dataset_sha256: meta.snapshot.dataset_sha256,
      artifacts: meta.snapshot.artifacts,
    },
  };
  return sha256(Buffer.from(canonicalJson(core), 'utf8'));
}

function checksumsText(snapshotDir, names) {
  return names.map((name) => `${sha256File(path.join(snapshotDir, name))}  ${name}`).join('\n') + '\n';
}

function cmdSnapshot(opts) {
  if (!opts.snapshot || !opts.metadata || !opts.handles) {
    fail('snapshot requires --snapshot DIR --metadata FILE --handles FILE');
  }
  const snapshotDir = opts.snapshot;
  if (!fs.existsSync(snapshotDir)) fs.mkdirSync(snapshotDir, { recursive: true });
  if (!fs.existsSync(opts.metadata)) fail(`dataset metadata missing: ${opts.metadata} - run fixtures/seed.sh first`);
  if (!fs.existsSync(opts.handles)) fail(`handle manifest missing: ${opts.handles} - run fixtures/seed.sh first`);
  const hostMeta = readJson(opts.metadata, 'dataset metadata');
  if (hostMeta.platform !== 'cartwright') fail(`dataset metadata platform ${hostMeta.platform} != cartwright`);
  const snapshotMetaFile = path.join(snapshotDir, 'metadata.json');
  if (fs.existsSync(snapshotMetaFile)) fs.rmSync(snapshotMetaFile);

  // Copy the handle manifest into the snapshot so a restore also restores the
  // exact handle -> row mapping of that database state.
  fs.copyFileSync(opts.handles, path.join(snapshotDir, 'handles.json'));
  const datasetCopy = { ...hostMeta, snapshot: null };
  const artifacts = artifactsFor(snapshotDir);
  const snapshotMeta = {
    schema: 'commerce-bench/dataset-snapshot/1',
    platform: 'cartwright',
    dataset: datasetCopy,
    snapshot: {
      profile: datasetCopy.profile,
      seed: datasetCopy.seed,
      counts: datasetCopy.counts,
      dataset_sha256: datasetCopy.dataset_sha256,
      dataset_spec_hash: datasetCopy.dataset_sha256,
      artifacts,
      checksums_file: 'SHA256SUMS',
      created_at: new Date().toISOString(),
    },
  };
  snapshotMeta.snapshot.snapshot_hash = snapshotHashFor(snapshotMeta);
  fs.writeFileSync(snapshotMetaFile, `${JSON.stringify(snapshotMeta, null, 2)}\n`);

  const names = ['cartwright.dump', 'handles.json', 'media.tgz', 'metadata.json'];
  fs.writeFileSync(path.join(snapshotDir, 'SHA256SUMS'), checksumsText(snapshotDir, names));

  const snapshotRecord = {
    dir: path.relative(REPO_ROOT, snapshotDir) || snapshotDir,
    metadata: 'metadata.json',
    checksums_file: 'SHA256SUMS',
    checksums_sha256: sha256File(path.join(snapshotDir, 'SHA256SUMS')),
    snapshot_hash: snapshotMeta.snapshot.snapshot_hash,
    profile: snapshotMeta.snapshot.profile,
    seed: snapshotMeta.snapshot.seed,
    artifacts,
  };
  const updated = { ...hostMeta, snapshot: snapshotRecord };
  fs.writeFileSync(opts.metadata, `${JSON.stringify(updated, null, 2)}\n`);
  process.stdout.write(`${JSON.stringify({ snapshot: snapshotDir, snapshot_hash: snapshotRecord.snapshot_hash, profile: snapshotRecord.profile, seed: snapshotRecord.seed })}\n`);
}

function parseChecksums(text) {
  const entries = [];
  for (const rawLine of String(text).split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = /^([0-9a-f]{64})\s+\*?(.+)$/.exec(line);
    if (!match) fail(`malformed checksum line: ${line}`);
    entries.push({ sha256: match[1], name: match[2] });
  }
  return entries;
}

function cmdVerify(opts) {
  if (!opts.snapshot) fail('verify requires --snapshot DIR');
  const snapshotDir = opts.snapshot;
  const snapshotMetaFile = path.join(snapshotDir, 'metadata.json');
  const checksumsFile = path.join(snapshotDir, 'SHA256SUMS');
  if (!fs.existsSync(snapshotMetaFile)) {
    fail(`snapshot metadata missing: ${snapshotMetaFile} - run fixtures/snapshot.sh (reset never reseeds)`);
  }
  if (!fs.existsSync(checksumsFile)) {
    fail(`snapshot checksums missing: ${checksumsFile} - run fixtures/snapshot.sh (reset never reseeds)`);
  }
  const meta = readJson(snapshotMetaFile, 'snapshot metadata');
  const errors = [];
  if (meta.schema !== 'commerce-bench/dataset-snapshot/1') errors.push(`unexpected snapshot metadata schema ${meta.schema}`);
  if (meta.platform !== 'cartwright') errors.push(`snapshot platform ${meta.platform} != cartwright`);
  if (!meta.dataset || !meta.snapshot) errors.push('snapshot metadata lacks dataset/snapshot blocks');

  const checksumEntries = parseChecksums(fs.readFileSync(checksumsFile, 'utf8'));
  const listed = new Set(checksumEntries.map((entry) => entry.name));
  for (const required of ['cartwright.dump', 'media.tgz', 'handles.json', 'metadata.json']) {
    if (!listed.has(required)) errors.push(`SHA256SUMS does not cover ${required}`);
  }
  for (const entry of checksumEntries) {
    const file = path.join(snapshotDir, entry.name);
    if (!fs.existsSync(file)) {
      errors.push(`checksummed snapshot file missing: ${entry.name}`);
      continue;
    }
    const actual = sha256File(file);
    if (actual !== entry.sha256) {
      errors.push(`checksum mismatch for ${entry.name}: expected ${entry.sha256}, got ${actual}`);
    }
  }

  if (meta.dataset && meta.snapshot) {
    const recordedArtifacts = meta.snapshot.artifacts || {};
    for (const name of ['cartwright.dump', 'media.tgz', 'handles.json']) {
      const file = path.join(snapshotDir, name);
      if (!fs.existsSync(file)) continue;
      const actual = { bytes: fs.statSync(file).size, sha256: sha256File(file) };
      const recorded = recordedArtifacts[name];
      if (!recorded) errors.push(`snapshot metadata does not record artifact ${name}`);
      else if (recorded.sha256 !== actual.sha256 || recorded.bytes !== actual.bytes) {
        errors.push(`artifact ${name} differs from snapshot metadata`);
      }
    }
    const recomputed = snapshotHashFor(meta);
    if (recomputed !== meta.snapshot.snapshot_hash) {
      errors.push(`snapshot_hash mismatch: metadata ${meta.snapshot.snapshot_hash} != recomputed ${recomputed}`);
    }
    if (meta.dataset.dataset_sha256 !== sha256File(DATASET_FILE)) {
      errors.push(
        `dataset.yaml changed since the snapshot (snapshot ${meta.dataset.dataset_sha256}, current ${sha256File(DATASET_FILE)}); `
        + 're-seed and re-snapshot instead of restoring a mismatched dataset',
      );
    }
    const profile = requestedProfile(opts.profile);
    // A profile-neutral snapshot is valid for every deployment profile: the
    // database and media do not depend on process-level oob/tuned settings.
    const sharedProfiles = new Set(['shared', 'profile-neutral', 'neutral', 'canonical']);
    const snapshotProfile = String(meta.snapshot.profile || '').trim().toLowerCase();
    const requested = String(profile || '').trim().toLowerCase();
    if (requested && !sharedProfiles.has(snapshotProfile) && requested !== snapshotProfile) {
      errors.push(
        `profile mismatch: snapshot profile is ${meta.snapshot.profile}, requested ${profile}; `
        + 'reset restores only a matching snapshot and never reseeds',
      );
    }
    if (process.env.BENCH_SEED && Number(process.env.BENCH_SEED) !== meta.dataset.seed) {
      errors.push(`seed mismatch: snapshot seed ${meta.dataset.seed}, requested BENCH_SEED=${process.env.BENCH_SEED}`);
    }
    for (const [envName, countKey] of Object.entries(COUNT_ENV_KEYS)) {
      const raw = process.env[envName];
      if (raw === undefined || raw === '') continue;
      const requested = Number(raw);
      if (!Number.isInteger(requested) || requested <= 0) {
        errors.push(`${envName} must be a positive integer, got ${raw}`);
        continue;
      }
      if (requested !== meta.snapshot.counts?.[countKey]) {
        errors.push(
          `count mismatch: ${envName}=${requested} but snapshot has ${countKey}=${meta.snapshot.counts?.[countKey]}; `
          + 'reset never reseeds - seed+snapshot with matching counts or reset without the override',
        );
      }
    }
  }

  if (errors.length) fail(`snapshot verification failed:\n  - ${errors.join('\n  - ')}`);
  process.stdout.write(`${JSON.stringify({
    ok: true,
    snapshot: snapshotDir,
    snapshot_hash: meta.snapshot.snapshot_hash,
    profile: meta.snapshot.profile,
    seed: meta.dataset.seed,
    dataset_sha256: meta.dataset.dataset_sha256,
    counts: meta.snapshot.counts,
    checksums_sha256: sha256File(checksumsFile),
  })}\n`);
}

const opts = parseArgs(process.argv.slice(2));
switch (opts.command) {
  case 'write':
    cmdWrite(opts);
    break;
  case 'snapshot':
    cmdSnapshot(opts);
    break;
  case 'verify':
    cmdVerify(opts);
    break;
  default:
    fail(`usage: node metadata.js <write|snapshot|verify> ...`);
}
