#!/usr/bin/env node
/**
 * Validate generated adapter handle manifests without a stack.
 *
 *   node cli/validate-handles.js [manifest.json ...]
 *
 * With no arguments every adapters/<platform>/fixtures/handles.json that
 * exists is validated against the canonical vocabulary for that platform. When
 * adapters/<platform>/fixtures/dataset-metadata.json exists (Cartwright writes
 * it from seed.sh; other adapters may adopt the same shape) the manifest is
 * also checked against the recorded seed/counts/pool sizes and the current
 * strict dataset.yaml, so a stale seed or hand-edited pool fails loudly.
 * Exit code 1 if any manifest is invalid.
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { parseHandleManifest, validateHandleManifest } from '../src/handles.js';
import { parseLooseYaml } from '../src/yaml.js';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const ADAPTERS = join(REPO, 'adapters');
const DATASET_FILE = join(REPO, 'dataset.yaml');

function sha256File(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

function targets(args) {
  if (args.length) return args.map((file) => ({ file: resolve(file), platform: null }));
  if (!existsSync(ADAPTERS)) return [];
  return readdirSync(ADAPTERS, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => ({
      file: join(ADAPTERS, entry.name, 'fixtures', 'handles.json'),
      platform: entry.name,
    }))
    .filter(({ file }) => existsSync(file));
}

/**
 * Cross-check one manifest against its optional dataset-metadata.json and the
 * canonical dataset.yaml seed. Returns {errors, warnings}.
 */
function checkDatasetMetadata(file, platform, manifest) {
  const errors = [];
  const warnings = [];
  if (!platform) return { errors, warnings };
  const metadataFile = join(ADAPTERS, platform, 'fixtures', 'dataset-metadata.json');
  if (!existsSync(metadataFile)) return { errors, warnings };
  let metadata;
  try {
    metadata = JSON.parse(readFileSync(metadataFile, 'utf8'));
  } catch (error) {
    errors.push(`dataset-metadata.json is not valid JSON: ${error.message}`);
    return { errors, warnings };
  }
  if (metadata.platform !== platform) {
    errors.push(`dataset-metadata.json platform ${metadata.platform} != ${platform}`);
  }
  let datasetSeed = null;
  if (existsSync(DATASET_FILE)) {
    const parsed = parseLooseYaml(readFileSync(DATASET_FILE, 'utf8')) || {};
    if (typeof parsed.seed === 'number') datasetSeed = parsed.seed;
    if (metadata.dataset_sha256 && metadata.dataset_sha256 !== sha256File(DATASET_FILE)) {
      errors.push('dataset.yaml changed since dataset-metadata.json was written; re-run fixtures/seed.sh');
    }
  }
  if (datasetSeed !== null && metadata.seed !== datasetSeed) {
    errors.push(`dataset-metadata seed ${metadata.seed} != dataset.yaml seed ${datasetSeed}`);
  }
  const counts = metadata.counts || {};
  const checks = [
    ['staff_pool_size', (manifest.staffPool || []).length],
    ['customer_pool_size', (manifest.customerPool || []).length],
    ['product_pool_size', (manifest.productPool || []).length],
  ];
  for (const [key, actual] of checks) {
    if (typeof counts[key] === 'number' && counts[key] !== actual) {
      errors.push(`${key}: manifest has ${actual}, dataset-metadata records ${counts[key]}`);
    }
  }
  const address = manifest.handles && manifest.handles.address;
  if (address && (!address.address || typeof address.address !== 'object')) {
    errors.push('handles.address lacks the fixture address object (needed for guest/manifest address resolution); re-run fixtures/seed.sh');
  }
  if (metadata.seed !== undefined && counts.products !== undefined && counts.customers !== undefined) {
    warnings.push(`metadata profile=${metadata.profile || 'unknown'} seed=${metadata.seed} products=${counts.products} customers=${counts.customers}`);
  }
  return { errors, warnings };
}

const found = targets(process.argv.slice(2));
if (!found.length) {
  console.log('no handle manifests found (they are written by each adapter seed)');
  process.exit(0);
}

let failed = 0;
for (const { file, platform } of found) {
  try {
    const manifest = parseHandleManifest(readFileSync(file, 'utf8'), { platform });
    const result = validateHandleManifest(manifest, { platform });
    const cross = checkDatasetMetadata(file, platform, manifest);
    const errors = [...result.errors, ...cross.errors];
    const warnings = [...result.warnings, ...cross.warnings];
    if (errors.length === 0) {
      console.log(`ok   ${file}`);
    } else {
      failed += 1;
      console.error(`FAIL ${file}: ${errors.join('; ')}`);
    }
    for (const warning of warnings) console.warn(`warn ${file}: ${warning}`);
  } catch (error) {
    failed += 1;
    console.error(`FAIL ${file}: ${error.message}`);
  }
}
process.exit(failed ? 1 : 0);
