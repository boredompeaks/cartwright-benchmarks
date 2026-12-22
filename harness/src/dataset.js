/**
 * Canonical dataset configuration.
 *
 * dataset.yaml is the authoritative document. Current versions are strict YAML
 * with counts under `canonical` and a fixed numeric `seed`; the tolerant table
 * extractor is kept for older Markdown-table documents. The canonical keys
 * below mirror the logical counts every adapter seeds. No platform-specific
 * schema is assumed.
 */

import { parseMarkdownTables, parseLooseYaml } from './yaml.js';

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
});

const ENTITY_KEYS = Object.freeze({
  categories: 'categories',
  products: 'products',
  'variants per product': 'variantsPerProduct',
  'stock per cold variant': 'coldStock',
  'hot sku stock': 'hotStock',
  'product images': 'productImages',
  customers: 'customers',
  'staff/admin identities': 'staffIdentities',
  addresses: 'addressesPerCustomer',
  coupons: 'coupons',
  'historical orders': 'historicalOrders',
  'shipping methods': 'shippingMethods',
  'tax classes/rates': 'taxClasses',
});

function parseCount(text) {
  const match = String(text).match(/-?\d[\d,]*/);
  if (!match) return null;
  const value = Number(match[0].replace(/,/g, ''));
  return Number.isFinite(value) ? value : null;
}

/**
 * Read counts out of the dataset.yaml Markdown table.
 * Returns only the keys that were present.
 */
export function parseDatasetCounts(text) {
  const counts = {};
  for (const cells of parseMarkdownTables(text)) {
    if (cells.length < 2) continue;
    const key = ENTITY_KEYS[String(cells[0]).toLowerCase()];
    if (!key) continue;
    const value = parseCount(cells[1]);
    if (value !== null) counts[key] = value;
  }
  const productsNote = parseMarkdownTables(text)
    .find((cells) => String(cells[0]).toLowerCase() === 'products')?.[2];
  const hot = productsNote && String(productsNote).match(/(\d+)\s+hot products/i);
  if (hot) counts.hotProducts = Number(hot[1]);
  return counts;
}

/** Merge the canonical config with dataset.yaml counts and explicit overrides. */
export function loadDatasetConfig(text, overrides = {}) {
  const parsed = parseLooseYaml(text) || {};
  const fromTable = parseDatasetCounts(text);
  const fromCanonical = parsed.canonical && typeof parsed.canonical === 'object' && !Array.isArray(parsed.canonical)
    ? Object.fromEntries(
      Object.entries(parsed.canonical).filter(([, value]) => typeof value === 'number' && Number.isFinite(value)),
    )
    : {};
  const merged = { ...CANONICAL_DATASET, ...fromTable, ...fromCanonical };
  for (const [key, value] of Object.entries(overrides)) {
    if (value !== undefined && value !== null) merged[key] = Number(value);
  }
  // Explicit overrides win over the file's seed; otherwise use the document.
  const fileSeed = parsed.seed ?? merged.seed ?? null;
  const seed = overrides.seed !== undefined && overrides.seed !== null
    ? Number(overrides.seed)
    : (fileSeed === null ? null : Number(fileSeed));
  return {
    ...merged,
    seed,
    source: 'dataset.yaml',
    warnings: seed === null
      ? ['dataset.yaml does not record a numeric random seed; pass BENCH_DATASET_SEED or rely on the matrix randomization seed']
      : [],
  };
}

/** Product pool for a workload family. */
export function productPool(dataset, kind = 'cold') {
  if (kind === 'hot') {
    return { kind, size: dataset.hotProducts, stockPerVariant: dataset.hotStock };
  }
  return {
    kind: 'cold',
    size: Math.max(0, dataset.products - dataset.hotProducts),
    stockPerVariant: dataset.coldStock,
  };
}
