/**
 * Static checks for the EverShop adapter: manifests, pins, fixtures and the
 * zero-dependency rule. No stack is started.
 *
 *   node --test adapters/evershop/*.test.js
 */

import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, statSync } from "node:fs";
import { execFileSync } from "node:child_process";

const here = new URL("./", import.meta.url);

function read(name) {
  return readFileSync(new URL(name, here), "utf8");
}

test("socket.json is a complete socket manifest", () => {
  const socket = JSON.parse(read("socket.json"));
  assert.equal(socket.schema, "cartwright-benchmarks/socket/1");
  assert.equal(socket.engine, "evershop");
  assert.match(socket.category, /self-hosted commerce/i);
  assert.match(socket.stack, /Node\.js/);
  assert.match(socket.stack, /PostgreSQL/);
  assert.deepEqual(socket.tiers.a, { vcpu: 2, memory_gib: 4, swap_gib: 0 });
  assert.deepEqual(socket.tiers.b, { vcpu: 4, memory_gib: 8, swap_gib: 0 });
  assert.equal(socket.payment.mode, "mock-gateway");
  assert.equal(socket.payment.fallback.mode, "adapter-mediated");
  assert.equal(socket.seed.snapshot, "fixtures/snapshot");
  assert.equal(socket.seed.restore, "fixtures/reset.sh");
  assert.equal(socket.invariants, "invariants.sql");
  assert.ok(Array.isArray(socket.known_gaps) && socket.known_gaps.length > 0);
  assert.match(socket.verification, /no load was generated/);
});

test("compose pins EverShop, PostgreSQL 17 and no floating tags", () => {
  const compose = read("compose.yml");
  assert.match(compose, /evershop\/evershop:2\.4\.0@sha256:[0-9a-f]{64}/);
  assert.match(compose, /postgres:17-alpine@sha256:[0-9a-f]{64}/);
  assert.doesNotMatch(compose, /image:\s*[^\n]+:latest/);
  for (const line of compose.split(/\r?\n/).filter((l) => /^\s*image:/.test(l))) {
    assert.match(line, /@sha256:/, `image is digest-pinned: ${line.trim()}`);
  }
  assert.match(compose, /synchronous_commit=on/);
  assert.match(compose, /fsync=on/);
  const tierA = read("compose.tier-a.yml");
  const tierB = read("compose.tier-b.yml");
  assert.match(tierA, /mem_limit: 2304m/);
  assert.match(tierB, /mem_limit: 5120m/);
  assert.match(read("compose.tuned.yml"), /shared_buffers=512MB/);
});

test("adapter.js uses only Node built-ins and relative imports", () => {
  const source = read("adapter.js");
  // API routes are mounted under /api (verified against the live 2.4.0 stack).
  assert.match(source, /STOREFRONT_GRAPHQL: "\/api\/graphql"/);
  assert.match(source, /ADMIN_GRAPHQL: "\/api\/admin\/graphql"/);
  const specifiers = [...source.matchAll(/from\s+["']([^"']+)["']/g)].map((m) => m[1]);
  assert.ok(specifiers.length > 0);
  for (const specifier of specifiers) {
    assert.ok(
      specifier.startsWith("node:") || specifier.startsWith("./") || specifier.startsWith("../"),
      `no npm dependency: ${specifier}`,
    );
  }
  assert.doesNotMatch(source, /from\s+["'](pg|express|graphql|axios)["']/);
});

test("capabilities cover the socket operation set with valid statuses", () => {
  const caps = JSON.parse(read("capabilities.json"));
  assert.equal(caps.platform, "evershop");
  const required = [
    "init", "home", "catalogList", "search", "productDetail", "cartGet",
    "cartAdd", "cartUpdate", "cartRemove", "couponApply", "login", "refresh",
    "logout", "profile", "checkout", "pay", "webhook", "adminBulkPrice",
    "adminBulkStock", "adminOrdersPage", "adminExportCsv", "raceOversell",
    "raceCoupon", "raceDoubleCapture", "fuzz",
  ];
  for (const name of required) {
    const entry = caps.operations[name];
    assert.ok(entry, `${name} is declared`);
    assert.match(String(entry.status), /^(supported|partial|na|n\/a|unsupported|gap)$/);
  }
  assert.equal(caps.operations.adminExportCsv.status, "na");
  assert.equal(caps.operations.fuzz.status, "na");
  assert.equal(caps.payment.admin_credentials_in_pay, false);
  assert.match(caps.verification, /no load was generated/);
});

test("invariants.sql declares the canonical counters and N/A sentinels", () => {
  const sql = read("invariants.sql");
  for (const name of [
    "negative_stock", "oversold_orders", "duplicate_captures", "coupon_reuse",
    "orphan_active_reservations", "ledger_stock_mismatch", "webhook_unrecovered", "deadlocks",
  ]) {
    assert.match(sql, new RegExp(`--\\s*@invariant\\s+${name}\\b`), `${name} block exists`);
  }
  assert.match(sql, /\(-1\)::int/);
  assert.match(sql, /product_inventory/);
  assert.match(sql, /payment_transaction/);
});

test("the payment extension is benchmark-only and registers bench_mock", () => {
  const bootstrap = read("payment/bench-payment/dist/bootstrap.js");
  assert.match(bootstrap, /registerPaymentMethod/);
  assert.match(bootstrap, /bench_mock/);
  assert.doesNotMatch(bootstrap, /api\.stripe\.com|paypal\.com/);
  assert.equal(
    JSON.parse(read("payment/bench-payment/package.json")).private,
    true,
  );
});

test("fixture scripts are executable and snapshot-first", () => {
  for (const name of ["seed.sh", "snapshot.sh", "reset.sh", "handles.sh"]) {
    const path = new URL(`fixtures/${name}`, here);
    assert.ok(existsSync(path), `${name} exists`);
    assert.ok(statSync(path).mode & 0o111, `${name} is executable`);
    assert.match(read(`fixtures/${name}`), /^#!\/usr\/bin\/env bash/);
  }
  const seed = read("fixtures/seed.sh");
  assert.match(seed, /refusing to reseed/);
  assert.match(seed, /BENCH_ALLOW_RESEED/);
  const reset = read("fixtures/reset.sh");
  assert.match(reset, /refusing an unverifiable snapshot/);
  assert.match(reset, /silent reseed/i);
  assert.match(reset, /BENCH_SNAPSHOT_METADATA=/);
  // Handles are derived, not snapshotted: reset and seed both rebuild them.
  assert.match(reset, /fixtures\/handles\.sh/);
  assert.match(seed, /fixtures\/handles\.sh/);
  // The handle regeneration reads the restored rows only; it never seeds.
  const handles = read("fixtures/handles.sh");
  assert.match(handles, /handles\.sql/);
  assert.match(handles, /fixtures\/handles\.json/);
  assert.match(handles, /chmod 600/);
  assert.doesNotMatch(handles, /seed\.sql/);
});

test("seed.sql reads canonical counts from psql variables, not hardcoded totals", () => {
  const sql = read("fixtures/seed.sql");
  for (const variable of [":products", ":variants", ":categories", ":customers", ":orders", ":hot_products"]) {
    assert.ok(sql.includes(variable), `${variable} is used`);
  }
  assert.match(sql, /evershop\.importing/);
  assert.match(sql, /bench_dataset_meta/);
  // EverShop 1.0.2 dropped product_category and moved the link to
  // product.category_id; a regression here broke a CI seed run.
  assert.doesNotMatch(sql, /INSERT\s+INTO\s+product_category/i);
  assert.match(sql, /category_id/);
  assert.match(read("fixtures/handles.sql"), /customerPool/);
  assert.match(read("fixtures/handles.sql"), /staffPool/);
});

test("dataset.mjs reads dataset.yaml and applies env overrides", () => {
  const output = execFileSync("node", [new URL("fixtures/dataset.mjs", here).pathname, "--json"], {
    env: { ...process.env, BENCH_PRODUCT_COUNT: "", BENCH_SEED: "" },
    encoding: "utf8",
  });
  const data = JSON.parse(output);
  assert.match(data.datasetSha256, /^[0-9a-f]{64}$/);
  assert.equal(typeof data.seed, "number");
  assert.ok(data.seed > 0);
  assert.ok(data.counts.products > 0);
  assert.ok(data.counts.categories > 0);
  assert.equal(data.counts.products, data.canonical.products);

  const downscaled = JSON.parse(execFileSync("node", [new URL("fixtures/dataset.mjs", here).pathname, "--json"], {
    env: { ...process.env, BENCH_PRODUCT_COUNT: "123" },
    encoding: "utf8",
  }));
  assert.equal(downscaled.counts.products, 123);
  assert.equal(downscaled.profile, "downscaled");
});
