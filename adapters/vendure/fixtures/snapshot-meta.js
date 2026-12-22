#!/usr/bin/env node
'use strict';

/**
 * Build and validate Vendure snapshot provenance.
 *
 *   node fixtures/snapshot-meta.js build <snapshot-dir>
 *   node fixtures/snapshot-meta.js validate <snapshot-dir>
 *
 * The snapshot records the effective dataset (counts + seed + hash + source),
 * the adapter/Vendure versions and the database dump checksum. reset.sh refuses
 * to restore when the current run's dataset/profile does not match, so a
 * snapshot from a different profile can never silently serve a run.
 *
 * Zero npm dependencies (Node >= 20).
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const adapter = require('../adapter.js');

const SCHEMA = 'cartwright-benchmarks/vendure-snapshot/1';

function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function currentProvenance(env = process.env) {
  const resolved = adapter.resolveDataset({ env });
  return {
    dataset: resolved.dataset,
    datasetHash: resolved.datasetHash,
    datasetSpecHash: resolved.datasetSpecHash,
    datasetSource: resolved.source,
    seed: resolved.dataset.seed,
    profile: env.BENCH_PROFILE || 'shared',
  };
}

function build(snapshotDir) {
  const dump = path.join(snapshotDir, 'db.dump');
  if (!fs.existsSync(dump)) throw new Error(`no db.dump in ${snapshotDir}`);
  const current = currentProvenance();
  const seedFile = path.join(__dirname, '.seed.json');
  const seed = fs.existsSync(seedFile) ? readJson(seedFile) : null;
  const metadata = {
    schema: SCHEMA,
    seed_id: process.env.BENCH_SEED_ID || 'bench-v1',
    created_at: new Date().toISOString(),
    vendure_version: adapter.vendureVersion,
    adapter_version: adapter.adapterVersion,
    verification: 'static-only',
    profile: current.profile,
    seed: current.seed,
    dataset: current.dataset,
    dataset_hash: current.datasetHash,
    dataset_spec_hash: current.datasetSpecHash,
    dataset_source: current.datasetSource,
    db: {
      dump: 'db.dump',
      sha256: sha256File(dump),
      bytes: fs.statSync(dump).size,
    },
    redis: {
      restore: 'flush',
      reason: 'Redis is a cache for sessions and worker state in this stack; reset flushes it instead of restoring stale keys.',
    },
    counts: seed && seed.counts ? seed.counts : null,
  };
  fs.writeFileSync(path.join(snapshotDir, 'snapshot.json'), `${JSON.stringify(metadata, null, 2)}\n`, { mode: 0o600 });
  return metadata;
}

function validate(snapshotDir, env = process.env) {
  const file = path.join(snapshotDir, 'snapshot.json');
  if (!fs.existsSync(file)) throw new Error(`no snapshot.json in ${snapshotDir}; rebuild the snapshot with fixtures/snapshot.sh`);
  const metadata = readJson(file);
  if (metadata.schema !== SCHEMA) throw new Error(`unsupported snapshot schema ${metadata.schema}; expected ${SCHEMA}`);
  const current = currentProvenance(env);

  if (Number(metadata.seed) !== Number(current.seed)) {
    throw new Error(`snapshot seed ${metadata.seed} != current seed ${current.seed}`);
  }
  if (metadata.dataset_hash !== current.datasetHash) {
    throw new Error(
      `snapshot dataset hash ${metadata.dataset_hash} != current ${current.datasetHash} (counts/seed changed)`,
    );
  }
  const runProfile = env.BENCH_PROFILE || current.profile;
  if (metadata.profile !== 'shared' && runProfile !== 'shared' && metadata.profile !== runProfile) {
    throw new Error(`snapshot profile ${metadata.profile} != run profile ${runProfile}`);
  }
  const dump = path.join(snapshotDir, metadata.db?.dump || 'db.dump');
  if (!fs.existsSync(dump)) throw new Error(`snapshot dump ${dump} is missing`);
  const actual = sha256File(dump);
  if (metadata.db?.sha256 && metadata.db.sha256 !== actual) {
    throw new Error(`snapshot dump checksum mismatch: metadata ${metadata.db.sha256} != file ${actual}`);
  }
  return {
    ok: true,
    seed_id: metadata.seed_id,
    seed: metadata.seed,
    profile: metadata.profile,
    datasetHash: metadata.dataset_hash,
    dumpSha256: actual,
  };
}

function main(argv) {
  const command = argv[2];
  const dir = argv[3] ? path.resolve(argv[3]) : null;
  if (!dir) throw new Error('usage: snapshot-meta.js <build|validate> <snapshot-dir>');
  if (command === 'build') {
    console.log(JSON.stringify(build(dir), null, 2));
    return;
  }
  if (command === 'validate') {
    console.log(JSON.stringify(validate(dir), null, 2));
    return;
  }
  throw new Error(`unknown command ${command}`);
}

if (require.main === module) {
  try {
    main(process.argv);
  } catch (error) {
    console.error(`snapshot-meta: ${error.message}`);
    process.exit(1);
  }
}

module.exports = { build, validate, currentProvenance, SCHEMA };
