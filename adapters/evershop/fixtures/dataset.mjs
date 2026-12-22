#!/usr/bin/env node
/**
 * Read the canonical dataset counts from ../../dataset.yaml and apply the
 * documented downscale environment overrides.
 *
 * Zero npm dependencies: dataset.yaml's `canonical:` block is a strict YAML
 * mapping of `key: integer`, so a small line parser is enough and stays
 * identical to what the other adapters read.
 *
 *   node fixtures/dataset.mjs --json
 *   node fixtures/dataset.mjs --shell
 */

import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";

const DATASET_URL = new URL("../../../dataset.yaml", import.meta.url);
const text = readFileSync(DATASET_URL, "utf8");

function canonicalBlock(source) {
  const counts = {};
  let inBlock = false;
  for (const rawLine of source.split(/\r?\n/)) {
    if (/^canonical:\s*$/.test(rawLine)) {
      inBlock = true;
      continue;
    }
    if (!inBlock) continue;
    if (/^\S/.test(rawLine)) break; // next top-level key
    const match = rawLine.match(/^\s+([A-Za-z0-9_]+):\s*([0-9]+)\s*(?:#.*)?$/);
    if (match) counts[match[1]] = Number(match[2]);
  }
  return counts;
}

const canonical = canonicalBlock(text);
// The fixed seed is a top-level scalar, not part of the canonical counts block.
const topLevelSeed = text.match(/^seed:\s*([0-9]+)\s*$/m);
if (topLevelSeed) canonical.seed = Number(topLevelSeed[1]);
if (!canonical.products || !canonical.customers || !canonical.seed) {
  throw new Error("dataset.yaml canonical block or seed was not found or is incomplete");
}

const OVERRIDES = {
  BENCH_SEED: "seed",
  BENCH_PRODUCT_COUNT: "products",
  BENCH_VARIANTS_PER_PRODUCT: "variantsPerProduct",
  BENCH_CATEGORY_COUNT: "categories",
  BENCH_HOT_PRODUCT_COUNT: "hotProducts",
  BENCH_COLD_STOCK: "coldStock",
  BENCH_HOT_STOCK: "hotStock",
  BENCH_CUSTOMER_COUNT: "customers",
  BENCH_ADDRESSES_PER_CUSTOMER: "addressesPerCustomer",
  BENCH_HISTORICAL_ORDER_COUNT: "historicalOrders",
  BENCH_STAFF_POOL_SIZE: "staffIdentities",
  BENCH_CUSTOMER_POOL_SIZE: "customerPoolSize",
  BENCH_PRODUCT_POOL_SIZE: "productPoolSize",
};

const effective = { ...canonical };
for (const [envName, key] of Object.entries(OVERRIDES)) {
  const raw = process.env[envName];
  if (raw === undefined || raw === "") continue;
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`${envName} must be a positive integer, got '${raw}'`);
  }
  effective[key] = value;
}

const specSha256 = createHash("sha256").update(text).digest("hex");
const profile = Object.entries(OVERRIDES).some(([envName, key]) => {
  const raw = process.env[envName];
  return raw !== undefined && raw !== "" && Number(raw) !== canonical[key];
}) ? "downscaled" : "canonical";

const output = {
  seed: effective.seed,
  profile,
  counts: effective,
  canonical,
  datasetSha256: specSha256,
  datasetFile: DATASET_URL.pathname,
};

if (process.argv.includes("--shell")) {
  const lines = [
    `BENCH_SEED=${output.seed}`,
    `BENCH_PROFILE_DATASET=${output.profile}`,
    `BENCH_DATASET_SHA256=${output.datasetSha256}`,
    `CATEGORIES=${effective.categories}`,
    `PRODUCTS=${effective.products}`,
    `VARIANTS=${effective.variantsPerProduct}`,
    `HOT_PRODUCTS=${effective.hotProducts}`,
    `COLD_STOCK=${effective.coldStock}`,
    `HOT_STOCK=${effective.hotStock}`,
    `CUSTOMERS=${effective.customers}`,
    `ADDRESSES_PER_CUSTOMER=${effective.addressesPerCustomer}`,
    `HISTORICAL_ORDERS=${effective.historicalOrders}`,
    `STAFF_POOL=${effective.staffIdentities}`,
    `CUSTOMER_POOL=${effective.customerPoolSize}`,
    `PRODUCT_POOL=${effective.productPoolSize}`,
  ];
  process.stdout.write(`${lines.join("\n")}\n`);
} else {
  process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
}
