#!/usr/bin/env node
/**
 * Snapshot metadata helper for the Medusa adapter.
 *
 * snapshot.json records the dataset identity (counts + fixed seed + dataset
 * hash), the profile, the Medusa version and the sha256 of every snapshot
 * file. reset.sh validates it before restoring and fails loudly on a missing
 * or mismatched snapshot; it never falls back to a full re-seed.
 *
 * Usage:
 *   node fixtures/snapshot-meta.js build <snapshot-dir>
 *   node fixtures/snapshot-meta.js validate <snapshot-dir>
 */

import { createHash } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

export const SNAPSHOT_SCHEMA = 'commerce-bench/snapshot/1'
export const PLATFORM = 'medusa'
export const DEFAULT_DATASET_SEED = 42

const FIXTURES_DIR = dirname(fileURLToPath(import.meta.url))
// dataset.yaml is the single source of truth. The seeder runs in the container
// where compose mounts it at /bench/dataset.yaml; host-side metadata reads the
// repository copy unless BENCH_DATASET_FILE names a readable file.
const REPO_DATASET_PATH = resolve(FIXTURES_DIR, '..', '..', '..', 'dataset.yaml')
const DATASET_PATH = process.env.BENCH_DATASET_FILE || REPO_DATASET_PATH

// Mirrors harness/src/dataset.js CANONICAL_DATASET for the canonical benchmark:
// 2000 products x 5 variants, 50 categories, 5000 customers, 50000 historical
// orders, 102 coupons (100 active + 2 expired) and 64 staff identities.
export const CANONICAL_DATASET = Object.freeze({
  categories: 50,
  products: 2000,
  hotProducts: 200,
  variantsPerProduct: 5,
  coldStock: 1000000,
  hotStock: 100000,
  productImages: 1,
  customers: 5000,
  staffIdentities: 64,
  addressesPerCustomer: 2,
  customerPoolSize: 512,
  productPoolSize: 1000,
  coupons: 102,
  historicalOrders: 50000,
  shippingMethods: 3,
  taxClasses: 2,
  seed: DEFAULT_DATASET_SEED,
})

export const DATASET_ENV_KEYS = Object.freeze({
  products: ['BENCH_PRODUCT_COUNT', 'BENCH_PRODUCTS'],
  variantsPerProduct: ['BENCH_VARIANTS_PER_PRODUCT'],
  categories: ['BENCH_CATEGORY_COUNT', 'BENCH_CATEGORIES'],
  customers: ['BENCH_CUSTOMER_COUNT', 'BENCH_CUSTOMERS'],
  addressesPerCustomer: ['BENCH_ADDRESSES_PER_CUSTOMER'],
  historicalOrders: ['BENCH_HISTORICAL_ORDER_COUNT', 'BENCH_HISTORICAL_ORDERS'],
  staffIdentities: ['BENCH_STAFF_POOL_SIZE'],
  hotProducts: ['BENCH_HOT_PRODUCT_COUNT', 'BENCH_HOT_PRODUCTS'],
  coupons: ['BENCH_COUPON_COUNT', 'BENCH_COUPONS'],
  customerPoolSize: ['BENCH_CUSTOMER_POOL_SIZE'],
  productPoolSize: ['BENCH_PRODUCT_POOL_SIZE'],
  shippingMethods: ['BENCH_SHIPPING_METHOD_COUNT'],
  taxClasses: ['BENCH_TAX_CLASS_COUNT'],
  coldStock: ['BENCH_COLD_STOCK'],
  hotStock: ['BENCH_HOT_STOCK'],
  seed: ['BENCH_SEED', 'BENCH_DATASET_SEED', 'BENCH_RANDOM_SEED'],
})

export function parseDatasetYaml(text) {
  const labels = {
    categories: 'categories',
    products: 'products',
    'variants per product': 'variantsPerProduct',
    'stock per cold variant': 'coldStock',
    'hot sku stock': 'hotStock',
    'product images': 'productImages',
    customers: 'customers',
    'staff/admin identities': 'staffIdentities',
    'staff identities': 'staffIdentities',
    'hot products': 'hotProducts',
    'addresses per customer': 'addressesPerCustomer',
    addresses: 'addressesPerCustomer',
    coupons: 'coupons',
    'historical orders': 'historicalOrders',
    'shipping methods': 'shippingMethods',
    'tax classes/rates': 'taxClasses',
    'tax classes': 'taxClasses',
    'customer pool size': 'customerPoolSize',
    'product pool size': 'productPoolSize',
  }
  const parsed = {}
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const line = rawLine.trim()
    if (line.startsWith('|')) {
      const cells = line.split('|').map((cell) => cell.trim())
      if (cells.length < 4) continue
      const key = labels[cells[1].toLowerCase()]
      if (!key) continue
      const match = cells[2].replace(/,/g, '').match(/-?\d+/)
      if (match) parsed[key] = Number(match[0])
      if (key === 'products') {
        const hot = String(cells[3] || '').match(/([\d,]+)\s+hot products/i)
        if (hot) parsed.hotProducts = Number(hot[1].replace(/,/g, ''))
      }
      continue
    }
    const yamlMatch = line.match(/^([A-Za-z_][A-Za-z0-9_]*)\s*:\s*(-?\d[\d,]*)\s*$/)
    if (yamlMatch) {
      const [, rawKey, rawValue] = yamlMatch
      const normalized = rawKey.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/[_-]+/g, ' ').toLowerCase()
      const key = labels[normalized] || labels[rawKey.toLowerCase()]
      if (key) parsed[key] = Number(rawValue.replace(/,/g, ''))
    }
    if (/^seed\s*:/i.test(line)) {
      const match = line.match(/seed\s*:\s*(\d+)/i)
      if (match) parsed.seed = Number(match[1])
    }
  }
  const proseSeed = String(text || '').match(/Fixed random seed[^\n]*?(\d{4,})/i)
  if (proseSeed && parsed.seed === undefined) parsed.seed = Number(proseSeed[1])
  return parsed
}

export function validateDataset(dataset) {
  if (dataset.products < 1) throw new Error('dataset.products must be >= 1')
  if (dataset.variantsPerProduct < 1) throw new Error('dataset.variantsPerProduct must be >= 1')
  if (dataset.hotProducts > dataset.products) throw new Error('dataset.hotProducts cannot exceed products')
  if (!Number.isFinite(dataset.seed)) throw new Error('dataset.seed must be a fixed numeric seed')
  return dataset
}

export function resolveDataset({ env = process.env, datasetFile = DATASET_PATH } = {}) {
  let fromFile = {}
  let rawText = ''
  if (!existsSync(datasetFile)) {
    throw new Error(`canonical dataset file not found: ${datasetFile} (set BENCH_DATASET_FILE to a readable dataset.yaml)`)
  }
  rawText = readFileSync(datasetFile, 'utf8')
  fromFile = parseDatasetYaml(rawText)
  const overrides = {}
  for (const [key, names] of Object.entries(DATASET_ENV_KEYS)) {
    for (const name of names) {
      const value = env[name]
      if (value === undefined || value === null || value === '') continue
      const number = Number(value)
      if (!Number.isFinite(number) || number < 0) throw new Error(`${name} must be a non-negative number`)
      overrides[key] = Math.trunc(number)
      break
    }
  }
  const merged = { ...CANONICAL_DATASET }
  for (const [key, value] of Object.entries({ ...fromFile, ...overrides })) {
    if (value !== undefined && value !== null && value !== '' && key in CANONICAL_DATASET) {
      merged[key] = Number(value)
    }
  }
  const productsOverridden = overrides.products !== undefined
  const hotOverridden = overrides.hotProducts !== undefined
  if (productsOverridden && !hotOverridden && merged.products !== CANONICAL_DATASET.products) {
    merged.hotProducts = Math.min(
      merged.products,
      Math.max(1, Math.round((merged.products * CANONICAL_DATASET.hotProducts) / CANONICAL_DATASET.products)),
    )
  }
  validateDataset(merged)
  const dataset = {}
  for (const key of Object.keys(CANONICAL_DATASET)) dataset[key] = merged[key]
  const datasetHash = createHash('sha256').update(JSON.stringify(dataset)).digest('hex')
  const datasetSpecHash = createHash('sha256').update(rawText).digest('hex')
  return { dataset, datasetHash, datasetSpecHash, source: datasetFile }
}

/**
 * The seeder writes the dataset identity it actually loaded to a result file
 * (fixtures/.seed.json is the host copy). Prefer that over re-deriving from
 * dataset.yaml + environment, which cannot prove what is in the snapshot.
 */
export function readSeedResult(env = process.env) {
  const file = env.BENCH_SEED_RESULT_FILE
    ? resolve(env.BENCH_SEED_RESULT_FILE)
    : resolve(FIXTURES_DIR, '.seed.json')
  if (!existsSync(file)) return null
  let parsed
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return null
  }
  if (!parsed || !parsed.dataset || !parsed.dataset_hash) return null
  return {
    dataset: parsed.dataset,
    datasetHash: parsed.dataset_hash,
    datasetSpecHash: parsed.dataset_spec_hash || null,
    seed: parsed.seed ?? parsed.dataset.seed,
    source: file,
  }
}

function sha256File(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex')
}

const REQUIRED_FILES = Object.freeze(['db.dump', 'uploads.tar'])

export function buildSnapshotMetadata(snapshotDir, { env = process.env } = {}) {
  // Read what the seeder actually loaded when its result file exists, and
  // also record what the current spec/environment expects so validation can
  // reject a snapshot that no longer matches the requested dataset.
  const seeded = readSeedResult(env)
  const configured = resolveDataset({ env })
  const resolved = seeded || configured
  const { dataset, datasetSpecHash } = resolved
  const datasetHash = resolved.datasetHash
  const files = {}
  for (const name of [...REQUIRED_FILES, 'publishable_key']) {
    const file = join(snapshotDir, name)
    if (!existsSync(file)) {
      if (name === 'publishable_key') continue
      throw new Error(`snapshot file missing: ${file}`)
    }
    files[name] = sha256File(file)
  }
  const metadata = {
    schema: SNAPSHOT_SCHEMA,
    platform: PLATFORM,
    // oob and tuned differ only in process settings; the seeded database and
    // uploads are identical, so the snapshot is profile 'shared'.
    profile: 'shared',
    seed: dataset.seed,
    seed_env: 'BENCH_SEED',
    dataset_hash: datasetHash,
    dataset_spec_hash: datasetSpecHash,
    dataset,
    // Origin is explicit: a spec-derived field is not evidence about the DB.
    dataset_origin: seeded ? 'seeded-db' : 'spec-derived',
    dataset_origin_source: seeded ? seeded.source : 'dataset.yaml+environment',
    spec_derived_fields: seeded ? [] : ['seed', 'dataset', 'dataset_hash', 'dataset_spec_hash'],
    configured_seed: configured.dataset.seed,
    configured_dataset_hash: configured.datasetHash,
    configured_dataset_spec_hash: configured.datasetSpecHash,
    medusa_version: env.MEDUSA_VERSION || '2.24.3',
    files,
    created_at: new Date().toISOString(),
  }
  writeFileSync(join(snapshotDir, 'snapshot.json'), `${JSON.stringify(metadata, null, 2)}\n`, { mode: 0o600 })
  return metadata
}

function normalizeProfile(value) {
  const text = String(value || '').trim().toLowerCase()
  if (!text) return 'shared'
  return ['oob', 'tuned', 'capacity'].includes(text) ? text : 'shared'
}

export function validateSnapshotMetadata(snapshotDir, { env = process.env } = {}) {
  const errors = []
  const metaFile = join(snapshotDir, 'snapshot.json')
  if (!existsSync(metaFile)) {
    errors.push(`snapshot metadata missing: ${metaFile} (rebuild with fixtures/snapshot.sh)`)
    return { ok: false, errors, metadata: null }
  }
  let metadata
  try {
    metadata = JSON.parse(readFileSync(metaFile, 'utf8'))
  } catch (error) {
    errors.push(`snapshot.json is not valid JSON: ${error.message}`)
    return { ok: false, errors, metadata: null }
  }
  if (metadata.schema !== SNAPSHOT_SCHEMA) errors.push(`snapshot schema ${metadata.schema} != ${SNAPSHOT_SCHEMA}`)
  if (metadata.platform !== PLATFORM) errors.push(`snapshot platform ${metadata.platform} != ${PLATFORM}`)

  const expected = resolveDataset({ env })
  if (metadata.dataset_hash !== expected.datasetHash) {
    errors.push(
      `snapshot dataset hash ${metadata.dataset_hash} != configured dataset hash ${expected.datasetHash}`
      + ` (seed ${metadata.seed} vs ${expected.dataset.seed}, counts ${JSON.stringify(metadata.dataset)} vs ${JSON.stringify(expected.dataset)})`,
    )
  }
  if (metadata.dataset_spec_hash !== expected.datasetSpecHash) {
    errors.push(
      `snapshot dataset spec hash ${metadata.dataset_spec_hash || '(missing)'} != configured dataset.yaml spec hash ${expected.datasetSpecHash}; the snapshot was seeded from a different dataset spec and must be rebuilt`,
    )
  }
  for (const key of Object.keys(expected.dataset)) {
    if (Number(metadata.dataset?.[key]) !== Number(expected.dataset[key])) {
      errors.push(`snapshot dataset.${key}=${metadata.dataset?.[key]} != configured ${expected.dataset[key]}`)
    }
  }
  // If the seeder's result file exists, the snapshot metadata must also match
  // what was actually seeded (not just the current spec).
  const seeded = readSeedResult(env)
  if (seeded) {
    if (metadata.dataset_hash !== seeded.datasetHash) {
      errors.push(`snapshot metadata dataset hash ${metadata.dataset_hash} != seeded dataset hash ${seeded.datasetHash} (${seeded.source})`);
    }
    if (Number(metadata.seed) !== Number(seeded.seed)) {
      errors.push(`snapshot metadata seed ${metadata.seed} != seeded seed ${seeded.seed} (${seeded.source})`);
    }
  }
  const configuredProfile = normalizeProfile(env.BENCH_DEPLOY_PROFILE || env.BENCH_PROFILE)
  const snapshotProfile = String(metadata.profile || 'shared')
  if (snapshotProfile !== 'shared' && configuredProfile !== 'shared' && snapshotProfile !== configuredProfile) {
    errors.push(`snapshot profile ${snapshotProfile} != run profile ${configuredProfile}`)
  }
  for (const name of [...REQUIRED_FILES, 'publishable_key']) {
    const file = join(snapshotDir, name)
    if (!existsSync(file)) {
      if (name === 'publishable_key') continue
      errors.push(`snapshot file missing: ${file}`)
      continue
    }
    const actual = sha256File(file)
    if (metadata.files?.[name] !== actual) {
      errors.push(`snapshot file ${name} sha256 ${actual} != metadata ${metadata.files?.[name]}`)
    }
  }
  return { ok: errors.length === 0, errors, metadata }
}

export function staffEmail(index) {
  // 1-based canonical staff username: bench-staff-0001..0064.
  return `bench-staff-${String(index + 1).padStart(4, '0')}@example.invalid`
}

function main(argv) {
  const command = argv[2] || 'validate'
  const dir = resolve(argv[3] || join(FIXTURES_DIR, '.snapshots', process.env.BENCH_SEED_ID || 'bench-v1'))
  if (command === 'build') {
    const metadata = buildSnapshotMetadata(dir)
    process.stdout.write(`${JSON.stringify({ snapshot: dir, dataset_hash: metadata.dataset_hash, profile: metadata.profile })}\n`)
    return
  }
  if (command === 'validate') {
    const result = validateSnapshotMetadata(dir)
    if (!result.ok) {
      for (const error of result.errors) process.stderr.write(`snapshot-meta: ${error}\n`)
      process.exit(1)
    }
    process.stdout.write(`${JSON.stringify({ snapshot: dir, dataset_hash: result.metadata.dataset_hash, profile: result.metadata.profile })}\n`)
    return
  }
  process.stderr.write('usage: snapshot-meta.js <build|validate> <snapshot-dir>\n')
  process.exit(2)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main(process.argv)
