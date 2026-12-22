#!/usr/bin/env node
'use strict';

/**
 * Snapshot metadata helper for the Saleor adapter.
 *
 * A snapshot is only usable when its content hash AND dataset identity match
 * the run configuration. `build` writes snapshot.json with the dataset counts,
 * fixed seed, dataset hash, profile and file checksums; `validate` fails
 * loudly on a missing file, a profile mismatch or a dataset mismatch.
 *
 * Usage:
 *   node fixtures/snapshot-meta.js build <snapshot-dir>
 *   node fixtures/snapshot-meta.js validate <snapshot-dir>
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const SCHEMA = 'commerce-bench/snapshot/1';
const PLATFORM = 'saleor';
const DATASET_FILES = Object.freeze(['saleor.dump', 'media.tgz']);

function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function loadDatasetHelper(env = process.env) {
  // Require lazily so this helper can be unit-tested without loading the whole adapter CLI.
  const adapter = require('../adapter.js');
  // One shared seed env name: adapter.js still reads BENCH_DATASET_SEED, so
  // forward the canonical BENCH_SEED when the legacy name is absent.
  const normalized = { ...env };
  if ((normalized.BENCH_DATASET_SEED === undefined || normalized.BENCH_DATASET_SEED === '')
    && normalized.BENCH_SEED !== undefined && normalized.BENCH_SEED !== '') {
    normalized.BENCH_DATASET_SEED = normalized.BENCH_SEED;
  }
  return adapter.resolveDataset({ env: normalized });
}

function normalizeProfile(value) {
  const text = String(value || '').trim().toLowerCase();
  if (!text) return 'shared';
  return ['oob', 'tuned', 'capacity'].includes(text) ? text : 'shared';
}

function buildSnapshotMetadata(snapshotDir, { env = process.env } = {}) {
  const { dataset, datasetHash, datasetSpecHash, source } = loadDatasetHelper(env);
  const files = {};
  for (const name of DATASET_FILES) {
    const file = path.join(snapshotDir, name);
    if (!fs.existsSync(file)) throw new Error(`snapshot file missing: ${file}`);
    files[name] = sha256File(file);
  }
  const repoRoot = path.resolve(__dirname, '..', '..', '..');
  const datasetSource = source && path.isAbsolute(source)
    ? (path.relative(repoRoot, source).startsWith('..') ? path.basename(source) : path.relative(repoRoot, source).split(path.sep).join('/'))
    : (source || null);
  const metadata = {
    schema: SCHEMA,
    platform: PLATFORM,
    // The database/media content is identical for oob and tuned (the profiles
    // differ only in process settings), so a snapshot is profile 'shared'.
    profile: 'shared',
    seed: dataset.seed,
    seed_env: 'BENCH_SEED',
    dataset_hash: datasetHash,
    dataset_spec_hash: datasetSpecHash,
    dataset,
    dataset_source: datasetSource,
    // These values are re-derived from dataset.yaml + environment, not read
    // back from the seeded database. The seeded channel metadata carries the
    // same identity, but this helper does not query it.
    dataset_origin: 'spec-derived',
    dataset_origin_source: 'dataset.yaml+environment (adapter.resolveDataset)',
    spec_derived_fields: ['seed', 'dataset', 'dataset_hash', 'dataset_spec_hash'],
    db_engine: 'postgres',
    files,
    created_at: new Date().toISOString(),
  };
  fs.writeFileSync(path.join(snapshotDir, 'snapshot.json'), `${JSON.stringify(metadata, null, 2)}\n`, { mode: 0o600 });
  return metadata;
}

function validateSnapshotMetadata(snapshotDir, { env = process.env } = {}) {
  const errors = [];
  const metaFile = path.join(snapshotDir, 'snapshot.json');
  if (!fs.existsSync(metaFile)) {
    errors.push(`snapshot metadata missing: ${metaFile} (rebuild the snapshot with fixtures/snapshot.sh)`);
    return { ok: false, errors, metadata: null };
  }
  let metadata;
  try {
    metadata = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
  } catch (error) {
    errors.push(`snapshot.json is not valid JSON: ${error.message}`);
    return { ok: false, errors, metadata: null };
  }
  if (metadata.schema !== SCHEMA) errors.push(`snapshot schema ${metadata.schema} != ${SCHEMA}`);
  if (metadata.platform !== PLATFORM) errors.push(`snapshot platform ${metadata.platform} != ${PLATFORM}`);

  const expected = loadDatasetHelper(env);
  if (metadata.dataset_hash !== expected.datasetHash) {
    errors.push(
      `snapshot dataset hash ${metadata.dataset_hash} != configured dataset hash ${expected.datasetHash}`
      + ` (seed ${metadata.seed} vs ${expected.dataset.seed}, counts ${JSON.stringify(metadata.dataset)} vs ${JSON.stringify(expected.dataset)})`,
    );
  }
  if (metadata.dataset_spec_hash !== expected.datasetSpecHash) {
    errors.push(
      `snapshot dataset spec hash ${metadata.dataset_spec_hash || '(missing)'} != configured dataset.yaml spec hash ${expected.datasetSpecHash}; the snapshot was seeded from a different dataset spec and must be rebuilt`,
    );
  }
  for (const key of Object.keys(expected.dataset)) {
    if (Number(metadata.dataset?.[key]) !== Number(expected.dataset[key])) {
      errors.push(`snapshot dataset.${key}=${metadata.dataset?.[key]} != configured ${expected.dataset[key]}`);
    }
  }

  const configuredProfile = normalizeProfile(
    env.BENCH_DEPLOY_PROFILE || env.BENCH_PROFILE,
  );
  const snapshotProfile = String(metadata.profile || 'shared');
  if (snapshotProfile !== 'shared' && configuredProfile !== 'shared' && snapshotProfile !== configuredProfile) {
    errors.push(`snapshot profile ${snapshotProfile} != run profile ${configuredProfile}`);
  }

  for (const name of DATASET_FILES) {
    const file = path.join(snapshotDir, name);
    if (!fs.existsSync(file)) {
      errors.push(`snapshot file missing: ${file}`);
      continue;
    }
    const actual = sha256File(file);
    if (metadata.files?.[name] !== actual) {
      errors.push(`snapshot file ${name} sha256 ${actual} != metadata ${metadata.files?.[name]}`);
    }
  }

  return { ok: errors.length === 0, errors, metadata };
}

function main(argv) {
  const command = argv[2] || 'validate';
  const dir = path.resolve(argv[3] || path.join(__dirname, '.snapshot'));
  if (command === 'build') {
    const metadata = buildSnapshotMetadata(dir);
    process.stdout.write(`${JSON.stringify({ snapshot: dir, dataset_hash: metadata.dataset_hash, profile: metadata.profile })}\n`);
    return;
  }
  if (command === 'validate') {
    const result = validateSnapshotMetadata(dir);
    if (!result.ok) {
      for (const error of result.errors) process.stderr.write(`snapshot-meta: ${error}\n`);
      process.exit(1);
    }
    process.stdout.write(`${JSON.stringify({ snapshot: dir, dataset_hash: result.metadata.dataset_hash, profile: result.metadata.profile })}\n`);
    return;
  }
  process.stderr.write('usage: snapshot-meta.js <build|validate> <snapshot-dir>\n');
  process.exit(2);
}

if (require.main === module) main(process.argv);

module.exports = {
  SCHEMA,
  PLATFORM,
  buildSnapshotMetadata,
  validateSnapshotMetadata,
  sha256File,
};
