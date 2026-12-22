#!/usr/bin/env node
/**
 * Validate matrix.yaml and dataset.yaml without touching a platform.
 *
 *   node harness/cli/validate-config.js [--json] [--matrix PATH] [--dataset PATH]
 *
 * dataset.yaml is strict YAML: the canonical counts live under `canonical`,
 * the fixed numeric seed under `seed`, and the downscale environment overrides
 * under `downscale.env`. The tolerant reader in src/yaml.js parses this file
 * without a dependency; loadDatasetConfig is called with the strict values as
 * overrides so the report reflects the authoritative document even though the
 * shared parser in src/dataset.js still tolerates the older Markdown-table
 * form for other callers.
 */

import { readFileSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadMatrix, validateMatrix } from '../src/matrix.js';
import { loadDatasetConfig } from '../src/dataset.js';
import { parseLooseYaml } from '../src/yaml.js';
import { shapeMetadata } from '../src/schedule.js';
import { buildLoadShape } from '../src/schedule.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, '../..');

const CANONICAL_KEYS = [
  'categories', 'products', 'hotProducts', 'variantsPerProduct', 'coldStock', 'hotStock',
  'productImages', 'customers', 'addressesPerCustomer', 'staffIdentities', 'customerPoolSize',
  'productPoolSize', 'coupons', 'historicalOrders', 'shippingMethods', 'taxClasses',
];

const REQUIRED_DOWNSCALE_ENVS = [
  'BENCH_PRODUCT_COUNT', 'BENCH_VARIANTS_PER_PRODUCT', 'BENCH_CATEGORY_COUNT',
  'BENCH_CUSTOMER_COUNT', 'BENCH_ADDRESSES_PER_CUSTOMER', 'BENCH_HISTORICAL_ORDER_COUNT',
  'BENCH_STAFF_POOL_SIZE',
];

const REQUIRED_SECTIONS = [
  'schema', 'seed', 'currency', 'prices', 'tax', 'canonical', 'hot_cold', 'deterministic_ids',
  'historical_order_rule', 'shipping_rule', 'coupon_rule', 'media_rule', 'downscale',
];

function parseArgs(argv) {
  const args = { json: false, matrix: resolve(REPO, 'matrix.yaml'), dataset: resolve(REPO, 'dataset.yaml') };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--json') args.json = true;
    else if (arg === '--matrix') args.matrix = resolve(argv[++index]);
    else if (arg === '--dataset') args.dataset = resolve(argv[++index]);
    else if (arg === '--help' || arg === '-h') args.help = true;
    else throw new Error(`unknown argument: ${arg}`);
  }
  return args;
}

function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Validate the strict dataset.yaml contract and collect the counts overrides. */
function validateDatasetDocument(datasetText, datasetPath) {
  const parsed = parseLooseYaml(datasetText) || {};
  const errors = [];
  const warnings = [];
  const canonical = isObject(parsed.canonical) ? parsed.canonical : {};
  const overrides = {};
  for (const key of CANONICAL_KEYS) {
    const value = canonical[key];
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
      errors.push(`dataset.yaml canonical.${key} must be a positive number`);
    } else {
      overrides[key] = value;
    }
  }
  const seed = parsed.seed;
  if (typeof seed !== 'number' || !Number.isInteger(seed) || seed < 0) {
    errors.push('dataset.yaml seed must be a fixed non-negative integer');
  } else {
    overrides.seed = seed;
  }
  for (const section of REQUIRED_SECTIONS) {
    if (parsed[section] === undefined || parsed[section] === null || parsed[section] === '') {
      errors.push(`dataset.yaml is missing required section: ${section}`);
    }
  }
  if (parsed.schema !== undefined && !/^commerce-bench\/dataset\/\d+$/.test(String(parsed.schema))) {
    errors.push(`dataset.yaml schema must look like commerce-bench/dataset/N, got ${parsed.schema}`);
  }

  const downscale = isObject(parsed.downscale) && isObject(parsed.downscale.env)
    ? parsed.downscale.env : {};
  const requiredEnvs = new Map([
    ['BENCH_PRODUCT_COUNT', canonical.products],
    ['BENCH_VARIANTS_PER_PRODUCT', canonical.variantsPerProduct],
    ['BENCH_CATEGORY_COUNT', canonical.categories],
    ['BENCH_CUSTOMER_COUNT', canonical.customers],
    ['BENCH_ADDRESSES_PER_CUSTOMER', canonical.addressesPerCustomer],
    ['BENCH_HISTORICAL_ORDER_COUNT', canonical.historicalOrders],
    ['BENCH_STAFF_POOL_SIZE', canonical.staffIdentities],
  ]);
  for (const name of REQUIRED_DOWNSCALE_ENVS) {
    const entry = downscale[name];
    if (!isObject(entry)) {
      errors.push(`dataset.yaml downscale.env.${name} is missing`);
      continue;
    }
    if (typeof entry.canonical !== 'number' || entry.canonical <= 0) {
      errors.push(`dataset.yaml downscale.env.${name}.canonical must be a positive number`);
    } else if (requiredEnvs.has(name) && entry.canonical !== requiredEnvs.get(name)) {
      errors.push(`dataset.yaml downscale.env.${name}.canonical=${entry.canonical} != canonical value ${requiredEnvs.get(name)}`);
    }
    if (entry.quick !== undefined && (typeof entry.quick !== 'number' || entry.quick <= 0)) {
      errors.push(`dataset.yaml downscale.env.${name}.quick must be a positive number`);
    }
  }
  if (parsed.downscale?.quick_profile && isObject(parsed.downscale.quick_profile)) {
    const quick = parsed.downscale.quick_profile;
    for (const name of REQUIRED_DOWNSCALE_ENVS) {
      if (typeof quick[name] !== 'number' || quick[name] <= 0) {
        errors.push(`dataset.yaml downscale.quick_profile.${name} must be a positive number`);
      }
    }
  }

  // Canonical media bytes are hash-checked against both the manifest and the
  // dataset document; a stale checksum is a hard error.
  let media = null;
  if (isObject(parsed.media_rule)) {
    const mediaFile = resolve(REPO, 'media', 'bench-product.png');
    const manifestFile = resolve(REPO, 'media', 'MANIFEST.json');
    if (!existsSync(mediaFile) || !existsSync(manifestFile)) {
      errors.push('media/bench-product.png or media/MANIFEST.json is missing');
    } else {
      const bytes = readFileSync(mediaFile);
      const digest = sha256(bytes);
      const manifest = JSON.parse(readFileSync(manifestFile, 'utf8'));
      const rule = parsed.media_rule;
      media = { file: mediaFile, bytes: bytes.length, sha256: digest };
      for (const [label, expected] of [
        ['media/MANIFEST.json sha256', manifest.sha256],
        ['dataset.yaml media_rule.sha256', rule.sha256],
      ]) {
        if (expected && expected !== digest) errors.push(`${label} ${expected} != actual ${digest}`);
      }
      for (const [label, expected] of [
        ['media/MANIFEST.json bytes', manifest.bytes],
        ['dataset.yaml media_rule.bytes', rule.bytes],
      ]) {
        if (expected !== undefined && Number(expected) !== bytes.length) {
          errors.push(`${label} ${expected} != actual ${bytes.length}`);
        }
      }
      if (!/^[0-9a-f]{64}$/.test(String(rule.sha256 || ''))) {
        errors.push('dataset.yaml media_rule.sha256 must be a 64-hex sha256');
      }
    }
  }

  const warningsFinal = [
    ...(seed === undefined || seed === null
      ? ['dataset.yaml does not record a numeric random seed; pass BENCH_DATASET_SEED or rely on the matrix randomization seed']
      : []),
  ];
  if (datasetPath && !existsSync(datasetPath)) warningsFinal.push(`dataset path not found: ${datasetPath}`);
  return { parsed, overrides, errors, warnings: warningsFinal, media };
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log('usage: node harness/cli/validate-config.js [--json] [--matrix PATH] [--dataset PATH]');
    return 0;
  }
  const matrixText = readFileSync(args.matrix, 'utf8');
  const datasetText = readFileSync(args.dataset, 'utf8');
  const strict = validateDatasetDocument(datasetText, args.dataset);
  const dataset = loadDatasetConfig(datasetText, strict.overrides);
  const datasetWarnings = [...new Set([...dataset.warnings, ...strict.warnings])];
  const matrix = loadMatrix(matrixText, { dataset });
  const validation = validateMatrix(matrix);
  const datasetErrors = strict.errors;

  // Build every enabled profile once so a bad shape fails here, not mid-run.
  const shapes = {};
  for (const [name, profile] of Object.entries(matrix.profiles)) {
    const phase = matrix.runOrder.find((entry) => entry.profile === name);
    const families = phase?.families?.length ? phase.families : Object.keys(matrix.families);
    const shape = buildLoadShape(profile, { seed: profile.randomization.seed, matrix, families });
    shapes[name] = shapeMetadata(shape, { maxSegments: 5, maxWindows: 3, maxEvents: 3 });
  }

  const report = {
    matrix: args.matrix,
    dataset: args.dataset,
    families: Object.keys(matrix.families),
    profiles: Object.keys(matrix.profiles),
    run_order: matrix.runOrder.map((entry) => entry.phase),
    slo: matrix.slo,
    dataset_schema: strict.parsed.schema ?? null,
    dataset_seed: dataset.seed,
    dataset_counts: Object.fromEntries(Object.entries(dataset).filter(([, value]) => typeof value === 'number')),
    dataset_downscale_env: Object.keys(strict.parsed.downscale?.env || {}),
    dataset_media: strict.media,
    dataset_warnings: datasetWarnings,
    dataset_validation: { errors: datasetErrors, warnings: strict.warnings },
    validation,
    shapes,
  };

  if (args.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(`matrix:  ${report.matrix}`);
    console.log(`dataset: ${report.dataset}`);
    console.log(`dataset schema: ${report.dataset_schema}, seed: ${report.dataset_seed}`);
    console.log(`families: ${report.families.join(', ')}`);
    console.log(`profiles: ${report.profiles.join(', ')}`);
    console.log(`run order: ${report.run_order.join(' -> ')}`);
    console.log(`slo: p95<=${matrix.slo.p95Ms}ms, unexpected<${matrix.slo.unexpectedErrorRate}, sustained_5xx=${matrix.slo.sustained5xx}`);
    for (const [name, shape] of Object.entries(shapes)) {
      console.log(`shape ${name}: ${shape.durationSeconds}s, max ${shape.maxRps} rps, ${shape.segmentCount} segments, ${shape.weightWindowCount} weight windows, ${JSON.stringify(shape.eventCounts)} events, seed ${shape.seed}`);
    }
    for (const warning of [...validation.warnings, ...datasetWarnings]) console.log(`warning: ${warning}`);
    for (const error of [...validation.errors, ...datasetErrors]) console.log(`error: ${error}`);
  }
  return validation.errors.length || datasetErrors.length ? 1 : 0;
}

try {
  process.exitCode = main();
} catch (error) {
  console.error(`validate-config: ${error.message}`);
  process.exitCode = 1;
}
