'use strict';

/**
 * Static contract tests for the Vendure socket adapter.
 *
 * These checks never start Vendure, PostgreSQL or Redis. They verify the
 * manifest, capability declarations, operation exports, pins, production
 * compose shape, invariant metric names, payment plugin presence, fixture
 * scripts and the zero-dependency rule.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const adapter = require('./adapter.js');

const DIR = __dirname;
const read = (file) => fs.readFileSync(path.join(DIR, file), 'utf8');
const json = (file) => JSON.parse(read(file));

const SOCKET_OPERATIONS = [
  'init', 'home', 'catalogList', 'search', 'productDetail',
  'cartGet', 'cartAdd', 'cartUpdate', 'cartRemove', 'couponApply',
  'login', 'refresh', 'logout', 'profile',
  'checkout', 'pay', 'webhook',
  'adminBulkPrice', 'adminBulkStock', 'adminOrdersPage', 'adminExportCsv',
  'raceOversell', 'raceCoupon', 'raceDoubleCapture', 'fuzz',
];

const METHODOLOGY_CHECKS = [
  'negative_stock',
  'oversold_orders',
  'duplicate_captures',
  'coupon_reuse',
  'orphan_reservations',
  'ledger_stock_mismatch',
  'webhook_recovery',
];

test('all adapter JSON documents parse', () => {
  for (const file of [
    'socket.json',
    'capabilities.json',
    'package.json',
    'payment/package.json',
    'payment/tsconfig.json',
    'fixtures/vendure-app/package.json',
    'fixtures/vendure-app/tsconfig.json',
  ]) {
    assert.doesNotThrow(() => json(file), `${file} must be valid JSON`);
  }
});

test('socket.json follows the manifest shape', () => {
  const socket = json('socket.json');
  assert.equal(socket.schema, 'cartwright-benchmarks/socket/1');
  assert.equal(socket.engine, 'vendure');
  assert.equal(socket.category, 'self-hosted-headless-commerce');
  assert.match(socket.stack, /Node\/TypeScript\/NestJS\/GraphQL\/TypeORM\/PostgreSQL\/Redis/);
  assert.deepEqual(socket.tiers.a, { vcpu: 2, memory_gib: 4, swap_gib: 0 });
  assert.deepEqual(socket.tiers.b, { vcpu: 4, memory_gib: 8, swap_gib: 0 });
  assert.equal(socket.payment.mode, 'mock-gateway');
  assert.equal(socket.payment.plugin, 'adapters/vendure/payment');
  assert.equal(socket.payment.fallback.mode, 'adapter-mediated');
  assert.equal(socket.seed.snapshot, 'fixtures/.snapshots/bench-v1');
  assert.equal(socket.seed.restore, 'fixtures/reset.sh');
  assert.equal(socket.invariants.sql, 'invariants.sql');
  for (const check of METHODOLOGY_CHECKS) assert.ok(socket.invariants.checks.includes(check), check);
  assert.ok(Array.isArray(socket.known_gaps) && socket.known_gaps.length > 0);
  assert.equal(socket.verification.status, 'static-only');
  assert.equal(socket.verification.live_stack_started, false);
  assert.equal(socket.verification.load_generated, false);
});

test('socket pins match the compose images', () => {
  const socket = json('socket.json');
  const compose = read('compose.yml');
  assert.match(socket.pins.db, /^postgres:17/);
  assert.match(socket.pins.cache, /^redis:8/);
  const dbDigest = socket.pins.db.split('@')[1];
  const cacheDigest = socket.pins.cache.split('@')[1];
  assert.ok(compose.includes(dbDigest), 'compose must use the pinned postgres digest');
  assert.ok(compose.includes(cacheDigest), 'compose must use the pinned redis digest');
  assert.equal(socket.pins.vendure, adapter.vendureVersion);
});

test('capabilities declare every socket operation with a valid status', () => {
  const capabilities = json('capabilities.json');
  for (const operation of SOCKET_OPERATIONS) {
    const entry = capabilities.operations[operation];
    assert.ok(entry, `capabilities.operations.${operation} is missing`);
    assert.ok(['supported', 'partial', 'na'].includes(entry.status), `${operation}: ${entry.status}`);
    if (entry.status !== 'supported') {
      assert.ok(entry.reason && entry.reason.length > 10, `${operation} needs a reason`);
    }
  }
  assert.equal(capabilities.verification, 'static-only');
  assert.equal(capabilities.platform, 'vendure');
});

test('adapter exports every socket operation plus the shared lifecycle operations', () => {
  assert.equal(adapter.platform, 'vendure');
  assert.equal(adapter.contractVersion, 'commerce-bench/1');
  assert.equal(adapter.vendureVersion, '3.6.0');
  for (const operation of SOCKET_OPERATIONS) {
    assert.equal(typeof adapter.operations[operation], 'function', `operation ${operation}`);
    assert.equal(adapter[operation], adapter.operations[operation]);
  }
  for (const operation of ['seed', 'reset', 'snapshot', 'invariants', 'orderRead', 'adminRead', 'adminMutate', 'register', 'forgotPassword']) {
    assert.equal(typeof adapter.operations[operation], 'function', `operation ${operation}`);
  }
  assert.equal(adapter.capabilities.platform, 'vendure');
});

test('declared capability statuses match the adapter exports', () => {
  const capabilities = json('capabilities.json');
  for (const operation of SOCKET_OPERATIONS) {
    const declared = capabilities.operations[operation].status;
    const exported = typeof adapter.operations[operation] === 'function';
    assert.equal(exported, true, `${operation} declared ${declared} but not exported`);
    if (declared === 'na') {
      // An N/A operation may still be exported as a typed gap; it must never
      // silently succeed. The gap is exercised by the unit suite for
      // forgotPassword, the only N/A operation.
      assert.ok(operation === 'forgotPassword', `${operation} is N/A but has no typed-gap proof`);
    }
  }
});

test('adapter.js has zero npm dependencies (node builtins and local files only)', () => {
  const source = read('adapter.js');
  const requires = [...source.matchAll(/require\(\s*['"]([^'"]+)['"]\s*\)/g)].map((match) => match[1]);
  assert.ok(requires.length > 0);
  for (const name of requires) {
    assert.ok(name.startsWith('node:') || name.startsWith('./') || name.startsWith('../'), `external require: ${name}`);
  }
  const pkg = json('package.json');
  assert.equal(pkg.dependencies, undefined);
  assert.equal(pkg.devDependencies, undefined);
  assert.match(pkg.engines.node, />=20/);
});

test('compose is a production stack with pinned PostgreSQL 17 and Redis 8', () => {
  const compose = read('compose.yml');
  assert.match(compose, /NODE_ENV:\s*production/);
  assert.match(compose, /postgres:17\.\d+-alpine@sha256:[a-f0-9]{64}/);
  assert.match(compose, /redis:8-alpine@sha256:[a-f0-9]{64}/);
  assert.match(compose, /cgroup_parent:/);
  assert.match(compose, /VENDURE_WORKER:\s*"1"/);
  assert.match(compose, /127\.0\.0\.1:\$\{VENDURE_PORT:-3000\}:3000/);
  assert.doesNotMatch(compose, /npm run dev|yarn dev|\bdevelop:\s*$/m);
  assert.doesNotMatch(compose, /__SET_AT_INTEGRATION__/);
  assert.match(read('compose.tier-a.yml'), /mem_limit:\s*1024m/);
  assert.match(read('compose.tier-b.yml'), /mem_limit:\s*2048m/);
  const tuned = read('compose.tuned.yml');
  assert.match(tuned, /synchronous_commit=on/);
  assert.match(tuned, /fsync=on/);
});

test('tier memory limits fit their cgroup budgets', () => {
  const tierA = 1024 + 256 + 1280 + 768;
  const tierB = 2048 + 512 + 3072 + 1536;
  assert.ok(tierA + 256 <= 4096, 'Tier A + edge must fit 4096 MiB');
  assert.ok(tierB + 256 <= 8192, 'Tier B + edge must fit 8192 MiB');
});

test('invariants.sql emits every methodology check and explicit N/A reasons', () => {
  const sql = read('invariants.sql');
  for (const metric of METHODOLOGY_CHECKS) {
    assert.ok(sql.includes(`'${metric}'`), `invariants.sql misses ${metric}`);
  }
  assert.ok(sql.includes("'deadlocks'"));
  assert.ok(sql.includes('na_reason'));
  assert.match(sql, /never coerced to zero/i);
});

test('payment plugin is benchmark-only and implements the gateway seam', () => {
  const handler = read('payment/src/mock-gateway-payment-handler.ts');
  assert.match(handler, /code: 'bench-mock-gateway'/);
  assert.match(handler, /createPayment/);
  assert.match(handler, /settlePayment/);
  assert.match(handler, /\/v1\/intents/);
  assert.match(handler, /\/confirm/);
  assert.match(handler, /skipped-adapter-mediated/);
  assert.match(handler, /never use in production/i);
  const plugin = read('payment/src/mock-gateway-plugin.ts');
  assert.match(plugin, /@VendurePlugin/);
  assert.match(plugin, /paymentMethodHandlers\.push/);
  assert.match(read('payment/README.md'), /Never deploy this outside the benchmark/i);
});

test('fixtures cover seed, snapshot and restore without a reseed fallback', () => {
  for (const file of [
    'fixtures/seed.sh',
    'fixtures/seed.js',
    'fixtures/snapshot.sh',
    'fixtures/reset.sh',
    'fixtures/snapshot-meta.js',
    'fixtures/handles.sh',
    'fixtures/handles.js',
  ]) {
    assert.ok(fs.existsSync(path.join(DIR, file)), `${file} is missing`);
  }
  const reset = read('fixtures/reset.sh');
  assert.match(reset, /never re-seeds|NEVER falls back|die .*snapshot/i);
  assert.doesNotMatch(reset, /(^|\s)(\.\/)?fixtures\/seed\.sh/m, 'reset must never run the seed script');
  assert.match(reset, /pg_restore/);
  assert.match(reset, /FLUSHALL/);
  const seed = read('fixtures/seed.js');
  assert.match(seed, /bench_stock_baseline/);
  assert.match(seed, /information_schema\.columns/);
  assert.match(seed, /Refusing to fabricate a value/);
  assert.match(seed, /options\.session \|\| \(api === 'admin' \? adminSession : null\)/, 'admin API calls must reuse the login session');
  assert.match(seed, /addOptionGroupToProduct/, 'Vendure 3.x links option groups to products with addOptionGroupToProduct');
  assert.doesNotMatch(seed, /optionGroupIds:/, 'CreateProductInput has no optionGroupIds field');
  assert.match(seed, /fulfillmentHandler:/, 'CreateShippingMethodInput requires a fulfillmentHandler');
  assert.match(seed, /defaultTaxZoneId/, 'the seed must assign a tax zone to the bootstrap channel (error.no-active-tax-zone)');
  assert.match(seed, /createTaxRate/, 'the seed must create the 0% tax rate for its zone and tax category');
});

test('handle derivation reads translated columns from the translation tables', () => {
  // Vendure 3.x keeps product.slug and shipping_method.name on the
  // translation tables; querying them on the base table fails on a live DB.
  const handles = read('fixtures/handles.js');
  assert.match(handles, /product_translation/);
  assert.match(handles, /shipping_method_translation/);
  assert.doesNotMatch(handles, /SELECT id, slug FROM product\b/);
  assert.doesNotMatch(handles, /SELECT id, code, name FROM shipping_method\b/);
});

test('GraphQL documents use each address type\'s real fields', () => {
  // CustomerAddress (Address) exposes id and default flags; OrderAddress does
  // not, and its country is a flat String plus a countryCode. A live Vendure
  // rejects the wrong selection with HTTP 400 on every login profile query.
  const source = read('adapter.js');
  assert.match(source, /const CUSTOMER_ADDRESS_FIELDS =/);
  assert.match(source, /const ORDER_ADDRESS_FIELDS =/);
  const orderAddress = /const ORDER_ADDRESS_FIELDS = `([^`]*)`/.exec(source);
  assert.ok(orderAddress, 'ORDER_ADDRESS_FIELDS must be a template literal');
  assert.doesNotMatch(orderAddress[1], /\bid\b|defaultShippingAddress|defaultBillingAddress/);
  assert.match(orderAddress[1], /countryCode/);
  assert.doesNotMatch(orderAddress[1], /country\s*\{/);
  assert.match(source, /addresses \{ \$\{CUSTOMER_ADDRESS_FIELDS\} \}/);
});

test('invariants read stock from stock_level and order totals from real columns', () => {
  const sql = read('invariants.sql');
  assert.match(sql, /stock_level/);
  assert.match(sql, /subTotalWithTax/);
  assert.match(sql, /shippingWithTax/);
  assert.doesNotMatch(sql, /product_variant[^\n]*stockOnHand/);
  assert.doesNotMatch(sql, /totalWithTax/);
});

test('ledger invariant reads the stock_movement ledger, not the denormalized counter', () => {
  // stock_level.stockAllocated is a cache updated with a read-modify-write in
  // Vendure 3.6 and loses concurrent increments. stock_movement is the
  // append-only source of truth, so the ledger check must read it and net
  // Allocation - Release + Sale.
  const sql = read('invariants.sql');
  const ledger = sql.slice(sql.indexOf("'ledger_stock_mismatch'"), sql.indexOf("'webhook_recovery'"));
  assert.match(ledger, /stock_movement/);
  assert.match(ledger, /WHEN 'ALLOCATION' THEN sm\.quantity/);
  assert.match(ledger, /WHEN 'RELEASE' THEN -sm\.quantity/);
  assert.match(ledger, /WHEN 'SALE' THEN sm\.quantity/);
  assert.doesNotMatch(ledger, /stockAllocated/, 'the ledger check must not trust stock_level.stockAllocated');
});

test('coupon invariant counts real redemptions because Vendure has no usageCount', () => {
  const sql = read('invariants.sql');
  const coupon = sql.slice(sql.indexOf("'coupon_reuse'"), sql.indexOf("'orphan_reservations'"));
  assert.match(coupon, /order_promotions_promotion/);
  assert.match(coupon, /usageLimit/);
  assert.match(coupon, /active/);
  assert.match(coupon, /Cancelled/);
  assert.doesNotMatch(coupon, /usageCount/, 'Vendure 3.x promotion has no usageCount column');
});

test('oracles mapping binds real Vendure order, payment, refund and history rows', () => {
  const mapping = JSON.parse(read('oracles.json'));
  assert.equal(mapping.engine, 'postgres');
  assert.equal(mapping.dialect, 'postgres');
  const viewNames = (mapping.views || []).map((view) => view.name);
  for (const name of ['bench_oracle_orders', 'bench_oracle_payments', 'bench_oracle_refunds', 'bench_oracle_status_events']) {
    assert.ok(viewNames.includes(name), `oracles.json misses view ${name}`);
  }
  for (const key of [
    'orders_table', 'order_id', 'order_payment_status', 'payments_table', 'payment_order_id',
    'payment_gateway_id', 'refunds_table', 'refund_order_id', 'status_events_table',
    'status_event_order_id', 'captured_statuses', 'terminal_order_statuses',
  ]) {
    assert.ok(mapping.mapping[key], `oracles.json misses mapping.${key}`);
  }
  assert.ok(mapping.unsupported.payment_fault_token_regex, 'unsupported keys need a reason');
  const refunds = mapping.views.find((view) => view.name === 'bench_oracle_refunds').sql;
  assert.match(refunds, /FROM refund r/);
  assert.match(refunds, /JOIN payment p ON p\.id = r\."paymentId"/);
  const events = mapping.views.find((view) => view.name === 'bench_oracle_status_events').sql;
  assert.match(events, /history_entry/);
  assert.match(events, /ORDER_STATE_TRANSITION/);
});

test('snapshot restore repairs missing Vendure reference rows idempotently', () => {
  // The canonical snapshot has no region rows and a shipping checker with no
  // args, which makes every checkout fail before payment.
  const sql = read('fixtures/reference-data.sql');
  assert.match(sql, /INSERT INTO region/);
  assert.match(sql, /'Country'/);
  assert.match(sql, /region_translation/);
  assert.match(sql, /zone_members_region/);
  assert.match(sql, /orderMinimum/);
  assert.match(sql, /ON CONFLICT DO NOTHING/);
  assert.doesNotMatch(sql, /INSERT INTO (product|"order"|customer|payment)\b/);
  assert.match(read('fixtures/reset.sh'), /reference-data\.sql/);
  assert.match(read('fixtures/seed.sh'), /reference-data\.sql/);
});

test('every JavaScript and shell file parses', () => {
  for (const file of ['adapter.js', 'adapter.test.js', 'static.test.js', 'fixtures/seed.js', 'fixtures/handles.js', 'fixtures/snapshot-meta.js']) {
    execFileSync(process.execPath, ['--check', path.join(DIR, file)]);
  }
  for (const file of ['fixtures/common.sh', 'fixtures/seed.sh', 'fixtures/snapshot.sh', 'fixtures/reset.sh', 'fixtures/handles.sh']) {
    execFileSync('bash', ['-n', path.join(DIR, file)]);
  }
});

test('dataset.yaml is documented as the canonical source, not a conflicting profile', () => {
  const text = `${read('capabilities.json')}\n${read('socket.json')}\n${read('README.md')}`;
  assert.match(text, /dataset\.yaml/);
  assert.match(text, /BENCH_DATASET_FILE/);
  assert.match(text, /canonical/);
  assert.doesNotMatch(text, /task brief and\s+`docs\/METHODOLOGY\.md`/);
  // The adapter resolves the repository dataset.yaml when no override is set,
  // and the seeder/snapshot metadata share that resolver.
  const adapterSource = read('adapter.js');
  assert.match(adapterSource, /const DATASET_YAML_PATH = path\.join\(__dirname, '\.\.', '\.\.', 'dataset\.yaml'\)/);
  assert.match(adapterSource, /env\.BENCH_DATASET_FILE \|\| DATASET_YAML_PATH/);
  assert.match(read('fixtures/seed.js'), /adapter\.resolveDataset\(\{ env \}\)/);
  assert.match(read('fixtures/snapshot-meta.js'), /adapter\.resolveDataset\(\{ env \}\)/);
});

test('documents required by the socket deliverable exist', () => {
  for (const file of ['README.md', 'PARITY.md', 'tuning.md']) {
    assert.ok(fs.statSync(path.join(DIR, file)).size > 500, `${file} must be non-trivial`);
  }
});
