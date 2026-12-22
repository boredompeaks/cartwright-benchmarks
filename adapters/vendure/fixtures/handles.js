#!/usr/bin/env node
'use strict';

/**
 * Derive the harness identity-pool manifest from the restored Vendure rows.
 *
 * Writes fixtures/handles.json (mode 0600) with:
 *   handles          canonical logical handles -> real Vendure ids/codes
 *   productPool      up to BENCH_PRODUCT_POOL_SIZE {id,slug} entries
 *   customerPool     up to BENCH_CUSTOMER_POOL_SIZE {email,id} entries
 *   staffIdentities  admin users, one per dataset.staffIdentities (username;
 *                    TOTP is not required by this stack, so the harness
 *                    `staffPool` entries carry an empty totpSecret - an
 *                    explicit no-TOTP declaration)
 *
 * The shared passwords never travel in the manifest.
 *
 * Zero npm dependencies (Node >= 20).
 */

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const MAX_MANIFEST_BYTES = 128 * 1024;
const PLATFORM = 'vendure';

function loadEnvFile(file) {
  if (!fs.existsSync(file)) return {};
  const env = {};
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const match = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (!match || line.trim().startsWith('#')) continue;
    env[match[1]] = match[2].replace(/^['"]|['"]$/g, '');
  }
  return env;
}

function psqlJson(sql, env) {
  const args = ['-X', '-q', '-A', '-t', '-v', 'ON_ERROR_STOP=1', '-c', sql];
  if (env.BENCH_PSQL_VIA_DOCKER === '1') {
    const dockerArgs = ['compose', 'exec', '-T', 'postgres', 'psql', '-U', env.POSTGRES_USER || 'vendure', '-d', env.POSTGRES_DB || 'vendure', ...args];
    return execFileSync('docker', dockerArgs, { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 }).trim();
  }
  if (!env.VENDURE_DATABASE_URL && !env.DATABASE_URL) {
    throw new Error('VENDURE_DATABASE_URL is required (or set BENCH_PSQL_VIA_DOCKER=1)');
  }
  const url = env.VENDURE_DATABASE_URL || env.DATABASE_URL;
  return execFileSync('psql', [url, ...args], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 }).trim();
}

function jsonQuery(sql, env, fallback) {
  try {
    const output = psqlJson(sql, env);
    return output ? JSON.parse(output) : fallback;
  } catch (error) {
    if (/does not exist|relation .* not found/i.test(error.stderr || error.message)) return fallback;
    throw error;
  }
}

function buildManifest(env = process.env) {
  const productLimit = Math.max(1, Number(env.BENCH_PRODUCT_POOL_SIZE || 1000));
  const customerLimit = Math.max(1, Number(env.BENCH_CUSTOMER_POOL_SIZE || 512));

  // Vendure keeps the storefront slug on product_translation, not product
  // (the product row itself has no slug column). Prefer the English
  // translation and fall back to any other language deterministically.
  const productPool = jsonQuery(
    `SELECT coalesce(json_agg(x), '[]') FROM (
       SELECT p.id, t.slug
       FROM product p
       JOIN LATERAL (
         SELECT pt.slug
         FROM product_translation pt
         WHERE pt."baseId" = p.id
         ORDER BY (pt."languageCode" <> 'en'), pt."languageCode"
         LIMIT 1
       ) t ON TRUE
       WHERE p."deletedAt" IS NULL
       ORDER BY p.id LIMIT ${productLimit}
     ) x`,
    env,
    [],
  );
  const customerPool = jsonQuery(
    `SELECT coalesce(json_agg(x), '[]') FROM (
       SELECT id, "emailAddress" AS email FROM customer
       WHERE "deletedAt" IS NULL
       ORDER BY "emailAddress" LIMIT ${customerLimit}
     ) x`,
    env,
    [],
  );
  const staffIdentities = jsonQuery(
    `SELECT coalesce(json_agg(x), '[]') FROM (
       SELECT identifier AS username FROM "user"
       WHERE identifier LIKE 'bench-staff-%' AND "deletedAt" IS NULL
       ORDER BY identifier
     ) x`,
    env,
    [],
  );
  const shipping = jsonQuery(
    `SELECT coalesce(json_agg(x), '[]') FROM (
       SELECT sm.id, sm.code, t.name
       FROM shipping_method sm
       JOIN LATERAL (
         SELECT st.name
         FROM shipping_method_translation st
         WHERE st."baseId" = sm.id
         ORDER BY (st."languageCode" <> 'en'), st."languageCode"
         LIMIT 1
       ) t ON TRUE
       ORDER BY sm.id LIMIT 1
     ) x`,
    env,
    [],
  )[0] || null;
  const order = jsonQuery(
    `SELECT coalesce(json_agg(x), '[]') FROM (
       SELECT id, code FROM "order"
       WHERE code LIKE 'ORD-2024-%' ORDER BY id LIMIT 1
     ) x`,
    env,
    [],
  )[0] || null;
  const coupons = jsonQuery(
    `SELECT coalesce(json_agg(x), '[]') FROM (
       SELECT "couponCode" AS code, "usageLimit" AS usage_limit FROM promotion
       WHERE "deletedAt" IS NULL AND "couponCode" IS NOT NULL
       ORDER BY "couponCode"
     ) x`,
    env,
    [],
  );
  const singleUse = coupons.find((coupon) => Number(coupon.usage_limit) === 1) || coupons[0] || null;
  const percent = coupons.find((coupon) => /^BENCH-PCT10/.test(coupon.code)) || coupons[1] || null;

  const firstProduct = productPool[0] || null;
  const manifest = {
    version: 1,
    platform: PLATFORM,
    handles: {
      product: firstProduct ? { handle: firstProduct.slug, id: firstProduct.id } : null,
      hotProduct: firstProduct ? { handle: firstProduct.slug, id: firstProduct.id } : null,
      order: order ? { handle: order.id, number: order.code } : null,
      address: {
        handle: 'bench-address-00001',
        address: {
          fullName: 'Bench Customer',
          streetLine1: '1 Bench Street',
          city: 'Mumbai',
          province: 'Maharashtra',
          postalCode: '400001',
          countryCode: 'IN',
          phoneNumber: '9876543210',
        },
      },
      shippingMethod: shipping ? { handle: shipping.id, code: shipping.code, name: shipping.name } : null,
      coupon: singleUse ? { handle: singleUse.code } : null,
      couponPercent: percent ? { handle: percent.code } : null,
    },
    productPool,
    customerPool,
    staffIdentities,
    // Vendure native auth does not require TOTP in this stack; the empty
    // secret is the explicit no-TOTP declaration, not a fabricated secret.
    staffPool: staffIdentities.map((entry) => ({ username: entry.username, totpSecret: '' })),
    derived_at: new Date().toISOString(),
  };

  // Keep the serialized manifest inside the exec/env budget by shrinking the
  // pools (customer pool last) until it fits.
  let bytes = Buffer.byteLength(JSON.stringify(manifest));
  while (bytes > MAX_MANIFEST_BYTES && manifest.customerPool.length > 1) {
    manifest.customerPool.pop();
    bytes = Buffer.byteLength(JSON.stringify(manifest));
  }
  while (bytes > MAX_MANIFEST_BYTES && manifest.productPool.length > 1) {
    manifest.productPool.pop();
    bytes = Buffer.byteLength(JSON.stringify(manifest));
  }
  if (bytes > MAX_MANIFEST_BYTES) throw new Error(`handle manifest is ${bytes} bytes, over the ${MAX_MANIFEST_BYTES} budget`);
  return { manifest, bytes };
}

function main() {
  const env = { ...loadEnvFile(path.join(__dirname, '..', '.env')), ...process.env };
  if (!env.VENDURE_DATABASE_URL && !env.DATABASE_URL && env.BENCH_PSQL_VIA_DOCKER === undefined) {
    env.BENCH_PSQL_VIA_DOCKER = '1';
  }
  const { manifest, bytes } = buildManifest(env);
  const file = path.join(__dirname, 'handles.json');
  fs.writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
  console.log(JSON.stringify({
    file,
    bytes,
    productPool: manifest.productPool.length,
    customerPool: manifest.customerPool.length,
    staffIdentities: manifest.staffIdentities.length,
  }, null, 2));
}

if (require.main === module) {
  try {
    main();
  } catch (error) {
    console.error(`handles: ${error.message}`);
    process.exit(1);
  }
}

module.exports = { buildManifest, MAX_MANIFEST_BYTES };
