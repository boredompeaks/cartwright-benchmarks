'use strict';

/**
 * Static contract checks for the Cartwright adapter package (no stack/load):
 * dataset.yaml strict YAML + downscale env contract + media hash, compose
 * memory budget/tuning consistency, fixture scripts/metadata round-trip,
 * oracles.json render against runner/sql/commerce-oracles.sql, invariants.sql
 * canonical definitions, capabilities.json honesty, and shared conformance.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { pathToFileURL } = require('node:url');

const ADAPTER_DIR = __dirname;
const REPO = path.resolve(ADAPTER_DIR, '..', '..');
const collect = require(path.join(REPO, 'runner', 'collect.js'));
const adapter = require('./adapter');

function read(file) {
  return fs.readFileSync(path.join(ADAPTER_DIR, file), 'utf8');
}

function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function stripShellComments(text) {
  return text.split(/\r?\n/).filter((line) => !/^\s*#/.test(line)).join('\n');
}

async function parseYaml(text) {
  const moduleUrl = pathToFileURL(path.join(REPO, 'harness', 'src', 'yaml.js')).href;
  const { parseLooseYaml } = await import(moduleUrl);
  return parseLooseYaml(text);
}

test('socket canonical dataset is the new benchmark contract; shared dataset.yaml is checked when migrated', async (t) => {
  const socket = JSON.parse(read('socket.json'));
  assert.equal(socket.schema, 'cartwright-benchmarks/socket/1');
  assert.equal(socket.engine, 'cartwright');
  assert.equal(socket.category, 'self-hosted-headless-commerce');
  assert.equal(socket.tiers.a.vcpu, 2);
  assert.equal(socket.tiers.a.memory_gib, 4);
  assert.equal(socket.tiers.b.vcpu, 4);
  assert.equal(socket.tiers.b.memory_gib, 8);
  assert.equal(socket.payment.mode, 'mock-gateway');
  assert.equal(socket.payment.fallback.active, true);
  assert.equal(socket.invariants, 'invariants.sql');
  assert.ok(socket.pins.git_sha);
  assert.equal(socket.seed.canonical.seed, 42);
  assert.equal(socket.seed.canonical.products, 2000);
  assert.equal(socket.seed.canonical.variantsPerProduct, 5);
  assert.equal(socket.seed.canonical.categories, 50);
  assert.equal(socket.seed.canonical.customers, 5000);
  assert.equal(socket.seed.canonical.historicalOrders, 50000);
  assert.equal(socket.seed.canonical.staffIdentities, 64);
  assert.equal(socket.seed.canonical.hotProducts, 200);
  assert.equal(socket.seed.canonical.productPoolSize, 1000);
  assert.equal(socket.seed.canonical.customerPoolSize, 512);
  assert.equal(socket.seed.canonical.couponsActive, 100);
  assert.equal(socket.seed.canonical.legacyCouponAliases['BENCH-ONCE'], 'BENCH-ONCE-01');
  const canonical = adapter.internals.CANONICAL_DATASET;
  assert.equal(canonical.seed, socket.seed.canonical.seed);
  assert.equal(canonical.products, socket.seed.canonical.products);
  assert.equal(canonical.variantsPerProduct, socket.seed.canonical.variantsPerProduct);
  assert.equal(canonical.staffIdentities, socket.seed.canonical.staffIdentities);
  assert.equal(canonical.historicalOrders, socket.seed.canonical.historicalOrders);

  // dataset.yaml is owned by the benchmark core. Validate its shape now and
  // only compare counts once it declares the same generation as socket.json.
  const text = fs.readFileSync(path.join(REPO, 'dataset.yaml'), 'utf8');
  assert.doesNotMatch(text, /^\s*\|/m, 'no Markdown table rows remain');
  assert.doesNotMatch(text, /^\s*-{3,}\s*$/m, 'single document, no YAML document marker prose');
  const parsed = await parseYaml(text);
  assert.equal(parsed.schema, 'commerce-bench/dataset/2');
  assert.equal(parsed.currency, 'INR');
  assert.equal(parsed.prices.base, 19.99);
  assert.equal(parsed.prices.second_variant, 24.99);
  assert.equal(parsed.prices.prices_include_tax, true);
  assert.equal(parsed.tax.classes.length, 2);
  assert.deepEqual(parsed.tax.classes.map((entry) => entry.rate_percent), [0, 10]);
  if (Number(parsed.seed) !== canonical.seed || Number(parsed.canonical?.products) !== canonical.products) {
    t.diagnostic(
      `dataset.yaml still declares the previous generation (seed ${parsed.seed}, products ${parsed.canonical?.products}); `
      + 'socket.json/adapter.js carry the new canonical contract until the benchmark core updates it',
    );
    return;
  }
  assert.equal(parsed.canonical.categories, canonical.categories);
  assert.equal(parsed.canonical.hotProducts, canonical.hotProducts);
  assert.equal(parsed.canonical.variantsPerProduct, canonical.variantsPerProduct);
  assert.equal(parsed.canonical.customers, canonical.customers);
  assert.equal(parsed.canonical.addressesPerCustomer, canonical.addressesPerCustomer);
  assert.equal(parsed.canonical.staffIdentities, canonical.staffIdentities);
  assert.equal(parsed.canonical.coupons, canonical.coupons);
  assert.equal(parsed.canonical.historicalOrders, canonical.historicalOrders);
  assert.equal(parsed.canonical.shippingMethods, canonical.shippingMethods);
  assert.equal(parsed.canonical.taxClasses, canonical.taxClasses);
});

test('canonical media bytes and MANIFEST agree with the dataset document', async (t) => {
  const mediaFile = path.join(REPO, 'media', 'bench-product.png');
  const manifestFile = path.join(REPO, 'media', 'MANIFEST.json');
  if (!fs.existsSync(mediaFile) || !fs.existsSync(manifestFile)) {
    t.skip('media/ is not present in this checkout (shared artifact regenerated by the seed step)');
    return;
  }
  const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
  assert.equal(sha256File(mediaFile), manifest.sha256);
  assert.equal(fs.statSync(mediaFile).size, manifest.bytes);
  const parsed = await parseYaml(fs.readFileSync(path.join(REPO, 'dataset.yaml'), 'utf8'));
  assert.equal(parsed.media_rule.sha256, manifest.sha256);
  assert.equal(parsed.media_rule.bytes, manifest.bytes);
});

test('compose memory budget includes Nginx/migrate and stays within 4 GiB; ports are loopback', () => {
  const compose = read('compose.yml');
  const limits = [...compose.matchAll(/^\s*mem_limit:\s*(\d+)m/gm)].map((match) => Number(match[1]));
  assert.deepEqual(limits.sort((a, b) => a - b), [192, 256, 256, 640, 1024, 1280]);
  const sum = limits.reduce((total, value) => total + value, 0);
  assert.equal(sum, 3648);
  assert.ok(sum + 256 <= 4096, `compose+nginx ${sum + 256} <= 4096`);
  const swaps = [...compose.matchAll(/^\s*memswap_limit:\s*(\d+)m/gm)].map((match) => Number(match[1]));
  assert.deepEqual(swaps.sort((a, b) => a - b), limits);
  assert.match(compose, /127\.0\.0\.1:\$\{CARTWRIGHT_DB_PORT:-5432\}:5432/);
  assert.match(compose, /127\.0\.0\.1:\$\{CARTWRIGHT_REDIS_PORT:-6379\}:6379/);
  assert.match(compose, /127\.0\.0\.1:\$\{CARTWRIGHT_API_PORT:-8000\}:8000/);
  assert.match(compose, /GUNICORN_WORKERS:-2/);
  assert.match(compose, /GUNICORN_THREADS:-4/);
  assert.match(compose, /PRODUCTS_PAGE_SIZE:-20/);
  assert.match(compose, /commit 6668a35b6c29d76542b5b7f183f6b84d90624ad2/);
  assert.match(compose, /fsync=on/);
  assert.match(compose, /synchronous_commit=on/);
  assert.match(compose, /full_page_writes=on/);
});

test('tuned overlay, capacity/throttle-off overlays and tuning.md are consistent at 4 vCPU', () => {
  const tuned = read('compose.tuned.yml');
  assert.match(tuned, /GUNICORN_WORKERS:\s*"4"/);
  assert.match(tuned, /GUNICORN_THREADS:\s*"8"/);
  assert.match(tuned, /shared_buffers=512MB/);
  assert.match(tuned, /fsync=on/);
  const capacity = read('compose.capacity.yml');
  const throttleOff = read('compose.throttle-off.yml');
  const scope = (text) => [...text.matchAll(/^\s*(THROTTLE_[A-Z_]+|PAYMENT_THROTTLE_RATE):/gm)]
    .map((match) => match[1]).sort();
  assert.deepEqual(scope(capacity), scope(throttleOff));
  assert.ok(scope(capacity).includes('PAYMENT_THROTTLE_RATE'));
  const tuning = read('tuning.md');
  assert.match(tuning, /4 vCPU/);
  assert.match(tuning, /4 workers x 8 threads/);
  assert.match(tuning, /UNTESTED/);
  assert.match(tuning, /3904 MiB/);
  assert.doesNotMatch(tuning, /fixed 2 vCPU|2-vCPU SUT/);
  assert.match(read('README.md'), /4 vCPU/);
  assert.match(read('.env.example'), /GUNICORN_WORKERS=2/);
  assert.match(read('.env.example'), /BENCH_SIMULATE_CLIENT_IPS=1/);
  assert.match(read('.env.example'), /# BENCH_THROTTLES=off/);
  assert.match(read('.env.example'), /CARTWRIGHT_GUEST_EMAIL=/);
});

test('fixtures implement env counts, deterministic ids, media hash check, metadata and fail-fast reset', () => {
  const seedPy = read('fixtures/seed.py');
  const countEnv = [
    'BENCH_SEED', 'BENCH_PRODUCT_COUNT', 'BENCH_VARIANTS_PER_PRODUCT', 'BENCH_CATEGORY_COUNT',
    'BENCH_CUSTOMER_COUNT', 'BENCH_ADDRESSES_PER_CUSTOMER', 'BENCH_HISTORICAL_ORDER_COUNT',
    'BENCH_STAFF_POOL_SIZE', 'BENCH_COUPON_ONCE_COUNT', 'BENCH_COUPON_PERCENT_COUNT',
    'BENCH_COUPON_FIXED_COUNT', 'BENCH_COUPON_EXPIRED_COUNT',
  ];
  for (const env of countEnv) {
    assert.match(seedPy, new RegExp(`env_positive_int\\("${env}"`), `seed.py reads ${env}`);
  }
  assert.match(seedPy, /env_positive_int\("BENCH_SEED", 42\)/);
  assert.match(seedPy, /env_positive_int\("BENCH_PRODUCT_COUNT", 2000\)/);
  assert.match(seedPy, /env_positive_int\("BENCH_VARIANTS_PER_PRODUCT", 5\)/);
  assert.match(seedPy, /env_positive_int\("BENCH_HISTORICAL_ORDER_COUNT", 50000\)/);
  assert.match(seedPy, /env_positive_int\("BENCH_STAFF_POOL_SIZE", 64\)/);
  assert.match(seedPy, /BENCH-ONCE-\{index:02d\}/);
  assert.match(seedPy, /BENCH-PCT10-\{index:02d\}/);
  assert.match(seedPy, /BENCH-FIXED100-\{index:02d\}/);
  assert.match(seedPy, /c414cd0e204de974f73753c7e28d7638e7b3691bb8b1a2bab6b25bb7fed7ce77/);
  assert.match(seedPy, /BENCH_DATASET_META=/);
  assert.match(seedPy, /BENCH_HANDLES=/);
  assert.match(seedPy, /id=next_variant_id/);
  assert.match(seedPy, /setval\(pg_get_serial_sequence\('products_productvariant'/);
  const seedSh = read('fixtures/seed.sh');
  assert.match(seedSh, /metadata\.js" write/);
  for (const env of countEnv.filter((name) => name !== 'BENCH_SEED')) {
    assert.ok(seedSh.includes(env), `seed.sh forwards ${env}`);
  }
  assert.ok(seedSh.includes('BENCH_SEED=${BENCH_SEED:-42}'), 'seed.sh defaults the seed to 42');
  const snapshot = read('fixtures/snapshot.sh');
  assert.match(snapshot, /metadata\.js" snapshot/);
  assert.match(snapshot, /SHA256SUMS/);
  const reset = read('fixtures/reset.sh');
  assert.match(reset, /metadata\.js" verify/);
  const activeReset = stripShellComments(reset);
  assert.doesNotMatch(activeReset, /\bseed\.(sh|py)\b/, 'reset never invokes a seed');
  assert.match(reset, /handles\.json/);
  assert.match(reset, /FLUSHALL/);
});

test('metadata helper round-trips a snapshot and fails loudly on profile mismatch or corruption', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cartwright-meta-'));
  const snapshotDir = path.join(dir, 'snapshot');
  fs.mkdirSync(snapshotDir);
  const metaOut = path.join(dir, 'dataset-metadata.json');
  const markerFile = path.join(dir, 'marker.json');
  const handlesFile = path.join(dir, 'handles.json');
  const marker = {
    schema: 'commerce-bench/dataset-seed/1',
    dataset_schema: 'commerce-bench/dataset/2',
    platform: 'cartwright',
    seed: 42,
    profile: 'oob',
    id_scheme_version: 1,
    currency: 'INR',
    prices: { base: '19.99', second_variant: '24.99' },
    counts: {
      categories: 10, products: 200, hot_products: 20, variants_per_product: 5, variants: 1000,
      cold_stock_per_variant: 1000, hot_stock_per_variant: 100, customers: 50,
      addresses_per_customer: 2, addresses: 100, historical_orders: 100, staff_pool_size: 8,
      customer_pool_size: 50, product_pool_size: 100,
      coupons: 8, coupons_once: 2, coupons_percent: 4, coupons_fixed: 2, coupons_expired: 2,
      shipping_methods: 3, tax_classes: 2,
    },
    env: {
      BENCH_SEED: 42,
      BENCH_PRODUCT_COUNT: 200,
      BENCH_VARIANTS_PER_PRODUCT: 5,
      BENCH_CATEGORY_COUNT: 10,
      BENCH_HOT_PRODUCT_COUNT: 20,
      BENCH_COLD_STOCK: 1000,
      BENCH_HOT_STOCK: 100,
      BENCH_CUSTOMER_COUNT: 50,
      BENCH_ADDRESSES_PER_CUSTOMER: 2,
      BENCH_HISTORICAL_ORDER_COUNT: 100,
      BENCH_STAFF_POOL_SIZE: 8,
      BENCH_CUSTOMER_POOL_SIZE: 50,
      BENCH_PRODUCT_POOL_SIZE: 100,
      BENCH_COUPON_ONCE_COUNT: 2,
      BENCH_COUPON_PERCENT_COUNT: 4,
      BENCH_COUPON_FIXED_COUNT: 2,
      BENCH_COUPON_EXPIRED_COUNT: 2,
    },
    media: { path: 'products/bench-product.png', source: '/opt/bench-media/bench-product.png', bytes: 70, sha256: 'c414cd0e204de974f73753c7e28d7638e7b3691bb8b1a2bab6b25bb7fed7ce77' },
  };
  fs.writeFileSync(markerFile, JSON.stringify(marker));
  fs.writeFileSync(handlesFile, JSON.stringify({ version: 1, platform: 'cartwright', handles: {} }));
  fs.writeFileSync(path.join(snapshotDir, 'cartwright.dump'), 'dump-bytes');
  fs.writeFileSync(path.join(snapshotDir, 'media.tgz'), 'media-bytes');
  const script = path.join(ADAPTER_DIR, 'fixtures', 'metadata.js');
  const run = (args, env = {}) => spawnSync(process.execPath, [script, ...args], {
    encoding: 'utf8', env: { ...process.env, ...env },
  });
  try {
    let result = run(['write', '--marker', markerFile, '--out', metaOut, '--profile', 'oob']);
    assert.equal(result.status, 0, result.stderr);
    const written = JSON.parse(fs.readFileSync(metaOut, 'utf8'));
    assert.equal(written.seed, 42);
    assert.equal(written.profile, 'oob');
    assert.equal(written.counts.products, 200);
    assert.equal(written.snapshot, null);
    assert.equal(written.dataset_sha256, sha256File(path.join(REPO, 'dataset.yaml')));

    result = run(['snapshot', '--snapshot', snapshotDir, '--metadata', metaOut, '--handles', handlesFile]);
    assert.equal(result.status, 0, result.stderr);
    const snapMeta = JSON.parse(fs.readFileSync(path.join(snapshotDir, 'metadata.json'), 'utf8'));
    assert.match(snapMeta.snapshot.snapshot_hash, /^[0-9a-f]{64}$/);
    assert.ok(fs.existsSync(path.join(snapshotDir, 'SHA256SUMS')));
    const sums = fs.readFileSync(path.join(snapshotDir, 'SHA256SUMS'), 'utf8');
    for (const name of ['cartwright.dump', 'media.tgz', 'handles.json', 'metadata.json']) {
      assert.match(sums, new RegExp(`${name}$`, 'm'));
    }
    assert.equal(JSON.parse(fs.readFileSync(metaOut, 'utf8')).snapshot.snapshot_hash, snapMeta.snapshot.snapshot_hash);

    result = run(['verify', '--snapshot', snapshotDir, '--profile', 'oob']);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).ok, true);

    result = run(['verify', '--snapshot', snapshotDir, '--profile', 'tuned']);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /profile mismatch/);

    result = run(['verify', '--snapshot', snapshotDir, '--profile', 'oob'], { BENCH_PRODUCT_COUNT: '500' });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /count mismatch/);

    fs.appendFileSync(path.join(snapshotDir, 'cartwright.dump'), 'corrupt');
    result = run(['verify', '--snapshot', snapshotDir, '--profile', 'oob']);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /checksum mismatch/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('oracles.json maps every SQL-required key, renders every oracle block and view, and scenarios are known', () => {
  const oracles = JSON.parse(read('oracles.json'));
  assert.equal(oracles.platform, 'cartwright');
  assert.equal(oracles.engine, 'postgres');
  assert.equal(oracles.dialect, 'postgres');
  const sql = fs.readFileSync(path.join(REPO, 'runner', 'sql', 'commerce-oracles.sql'), 'utf8');
  const defs = collect.parseOracleSqlFile(sql);
  const keys = [...new Set(defs.flatMap((def) => def.requires))]
    .filter((key) => key !== 'run_started_at');
  assert.ok(keys.length > 30);
  const covered = new Set([...Object.keys(oracles.mapping), ...Object.keys(oracles.unsupported || {})]);
  for (const key of keys) assert.ok(covered.has(key), `oracles.json covers SQL key ${key}`);
  const extra = [...covered].filter((key) => !keys.includes(key));
  assert.deepEqual(extra, [], 'no oracles.json key is absent from the SQL @requires union');
  assert.ok(Array.isArray(oracles.views) && oracles.views.length === 1);
  assert.equal(oracles.views[0].name, 'bench_payment_events');
  assert.match(oracles.views[0].sql, /orders_order/);
  assert.match(oracles.views[0].sql, /orders_paymentevent/);
  const config = collect.loadOracleConfig({}, 'cartwright', ADAPTER_DIR);
  assert.equal(config.source, 'adapters/cartwright/oracles.json');
  const mapping = { ...config.mapping, run_started_at: '2026-01-01T00:00:00Z' };
  for (const def of defs) {
    const rendered = collect.renderOracleBlock(def, {
      dialect: config.dialect, mapping, unsupported: config.unsupported,
    });
    assert.equal(rendered.status, 'ok', `${def.name}: ${rendered.reason || ''}`);
    assert.doesNotMatch(rendered.sql, /\{\{[A-Za-z_]/);
  }
  const views = collect.renderOracleViews(config.views, {
    dialect: config.dialect, mapping, unsupported: config.unsupported,
  });
  assert.match(views, /"bench_payment_events" AS \(/);
  const tokenRe = new RegExp(config.mapping.payment_fault_token_regex);
  const paymentId = 'pay_bench_order_bench_abcdef123456_6899_INR_abcdef12_bf1_double_refund_0123456789abcdef';
  assert.equal(paymentId.match(tokenRe)[1], 'double_refund');
  const scenarios = JSON.parse(config.mapping.payment_fault_scenarios_json);
  const known = new Set(defs.map((def) => def.name));
  for (const names of Object.values(scenarios)) {
    for (const name of names) assert.ok(known.has(name));
  }
  assert.deepEqual(Object.keys(scenarios).sort(), [
    'captured_not_received', 'captured_then_cancelled', 'double_capture_attempt', 'double_refund',
    'pending_not_captured', 'refund_after_cancel', 'webhook_duplicate', 'webhook_lost', 'webhook_out_of_order',
  ]);
});

test('invariants.sql defines the seven methodology probes plus harness counters', () => {
  const sql = read('invariants.sql');
  for (const metric of [
    'negative_stock', 'oversold_orders', 'duplicate_captures', 'coupon_over_burn',
    'orphan_reservations', 'ledger_mismatch', 'webhook_recovery',
    // harness-compatible alias and diagnostics
    'coupon_reuse', 'deadlocks', 'duplicate_cart_lines',
  ]) {
    assert.ok(sql.includes(`'${metric}'`), `invariants.sql defines ${metric}`);
  }
  assert.match(sql, /PARTITION BY l\.product_id, l\.variant_id/);
  assert.match(sql, /status <> 'cancelled'/);
  assert.match(sql, /used_count is (a platform counter and is )?never read/i);
  assert.match(sql, /deadlock[^\n]*delta|delta[^\n]*deadlock/i);
  assert.match(sql, /webhook_recovery', \(-1\)::bigint/, 'webhook recovery is an explicit N/A');
  assert.doesNotMatch(sql, /used_count\s*(=|>|<)/);
  assert.doesNotMatch(sql, /\|\|\s*value\s*\|/); // named metric,value rows
});

test('capabilities.json is honest, matches the pinned commit and declares per-action/per-resource status', () => {
  const caps = JSON.parse(read('capabilities.json'));
  assert.equal(caps.platform, 'cartwright');
  assert.equal(caps.cartwright_commit, adapter.cartwrightCommit);
  assert.match(caps.cartwright_image_digest, /^sha256:[0-9a-f]{64}$/);
  assert.match(caps.cartwright_image_digest_note, /not a registry digest/i);
  assert.equal(caps.canonical_dataset.seed, 42);
  assert.equal(caps.canonical_dataset.products, 2000);
  assert.equal(caps.canonical_dataset.variants_per_product, 5);
  assert.equal(caps.canonical_dataset.historical_orders, 50000);
  assert.match(caps.canonical_dataset.tax, /flat 0%/);
  const valid = new Set(['supported', 'partial', 'unsupported', 'n/a', 'na', 'gap']);
  for (const [name, entry] of Object.entries(caps.operations)) {
    assert.ok(valid.has(entry.status), `operation ${name} status ${entry.status}`);
    if (entry.status === 'partial' || entry.status === 'na') {
      assert.ok(entry.reason, `${name} ${entry.status} has reason`);
    }
  }
  assert.equal(caps.operations.refresh.status, 'supported');
  assert.match(caps.operations.refresh.notes, /explicit|NO transparent/i);
  assert.match(caps.operations.pay.notes, /COD/);
  assert.match(caps.operations.pay.notes, /never admin credentials/i);
  assert.equal(caps.operations.adminOrdersPage.status, 'supported');
  assert.equal(caps.operations.adminBulkPrice.status, 'partial');
  assert.equal(caps.operations.adminBulkStock.status, 'partial');
  assert.equal(caps.operations.adminExportCsv.status, 'na');
  assert.match(caps.operations.adminExportCsv.reason, /CSV/);
  assert.match(caps.operations.adminBulkPrice.reason, /non-atomic/);
  for (const resource of ['orders', 'order', 'health', 'dashboard', 'auditLog']) {
    assert.ok(caps.operations.adminRead.resources[resource], `adminRead resource ${resource} declared`);
  }
  for (const action of ['order.fulfill', 'order.cancel', 'order.refund', 'inventory.adjust', 'product.create', 'product.update', 'product.delete']) {
    assert.ok(caps.operations.adminMutate.actions[action], `adminMutate action ${action} declared`);
  }
  assert.equal(caps.identity_pools, undefined);
  assert.equal(caps.identities.staffPool.size, 64);
  assert.equal(caps.identities.customerPool.size, 512);
  assert.equal(caps.identities.productPool.size, 1000);
  assert.equal(caps.payment.admin_credentials_in_pay, false);
  assert.equal(caps.payment.mode, 'mock-gateway');
  assert.equal(caps.payment.fallback.active, true);
  assert.match(caps.payment.webhook_secret, /RAZORPAY_WEBHOOK_SECRET/);
  assert.match(caps.payment.fault_injection.token_format, /_bf1_<scenario>_<hmac16>/);
  assert.match(caps.payment.fault_injection.token_format, /gateway PAYMENT id/);
  assert.equal(caps.throttles.app_level_rate_limits, true);
  assert.match(caps.throttles.throttle_off_overlay, /identical|compose\.capacity/);
  assert.ok(fs.existsSync(path.join(ADAPTER_DIR, 'PARITY.md')));
  assert.match(read('PARITY.md'), /bench_payment_events/);
  assert.match(read('FAULT-EVIDENCE.md'), /gateway payment id/);
});

test('shared conformance checks pass for the Cartwright adapter package in static mode', async () => {
  const { checkAdapter } = await import(pathToFileURL(path.join(REPO, 'harness', 'src', 'conformance.js')).href);
  const source = read('adapter.js');
  const manifest = JSON.parse(read('capabilities.json'));
  const report = await checkAdapter({
    platform: 'cartwright',
    module: adapter,
    manifest,
    source,
    exercise: false,
    adapterDir: ADAPTER_DIR,
  });
  const failed = report.checks.filter((entry) => entry.status === 'fail');
  assert.deepEqual(failed, [], `conformance failures: ${JSON.stringify(failed)}`);
  assert.equal(report.ok, true);
  const ids = new Set(report.checks.map((entry) => entry.id));
  for (const id of [
    'contract-cod-pay', 'contract-unknown-id', 'contract-bare-numeric-productDetail',
    'contract-refresh-replay', 'contract-shared-admin-logout', 'contract-reset-seed-hooks',
    'contract-oracle-sql-render', 'contract-invariants', 'contract-oracle-fault-scenarios',
  ]) {
    assert.ok(ids.has(id), `shared check ${id} present`);
  }
  assert.equal(report.checks.find((entry) => entry.id === 'contract-cod-pay').status, 'pass');
  assert.equal(report.checks.find((entry) => entry.id === 'contract-unknown-id').status, 'pass');
  assert.equal(report.checks.find((entry) => entry.id === 'contract-refresh-replay').status, 'pass');
  assert.equal(report.checks.find((entry) => entry.id === 'contract-oracle-sql-render').status, 'pass');
});
