# WooCommerce adapter

Vendor-neutral commerce-bench adapter for **WooCommerce 11.4.1 on
WordPress 7.2** (PHP 8.3, MySQL 8.4.13, Redis 7.4.12).

Status: **unit-tested and statically validated; no stack was built or started
and no load was sent by this package.** Live validation is a run-stage gate.

## Files

```
adapter.js               contract operations (Store API + REST v3)
adapter.test.js          unit tests (fake fetch, no stack)
capabilities.json        supported / partial / N/A per operation + tuning/snapshot metadata
socket.json              adapter socket manifest: identity, category, pins, tiers, payment, seed/snapshot paths, invariants
oracles.json             MySQL oracle mapping + compatibility views (CTE-inlined)
PARITY.md                operation/capability/oracle/identity parity record
payment/                 benchmark-only mock-gateway WooCommerce payment plugin (bench_gateway)
compose.yml              oob stack, all images digest-pinned, per-service mem_limits
compose.tuned.yml        tuned overlay with literal values (no ${...} placeholders)
Dockerfile               WordPress base digest + Redis extension + OPcache
.env.example             configuration names (no secrets); oob values + nginx limit
fixtures/
  seed.sh                core install, pinned plugins, HPOS, profile config, seed (refuses silent reseed)
  seed.php               deterministic dataset (WP-CLI eval-file)
  pools.php              derives customer/staff pools from existing users
  create-api-key.php     upserts the REST consumer key from env
  snapshot.sh            mysqldump + wp-content archive + metadata/hash manifest
  reset.sh               verifies manifest/hash/profile, restores, applies profile config, records metadata
  mu-plugins/bench-tools.php   mail/HTTP suppression and benchmark-safe defaults (payment is the bench-payment plugin)
  php/                   PHP and OPcache ini files
  apache/                baseline and tuned Apache config
invariants.sql           7 METHODOLOGY checks (stock, oversell, capture, coupon, reservations, ledger, webhook recovery) + deadlocks
tuning.md                oob vs tuned changes, effective literals, memory split, effort log (not an equality claim)
```

## Verified versions and sources

Checked against the official sources on **2026-12-17**:

| Component | Version | Image pin |
|---|---|---|
| WordPress | 7.2 | `wordpress:7.2-php8.3-apache@sha256:572ef519ee464a6c39a3dbbfb2920c82b43298993bd58e085065bc475c47cb39` (Dockerfile build arg) |
| WooCommerce | 11.4.1 | installed by `seed.sh` from WordPress.org at the pinned version |
| MySQL | 8.4.13 (LTS) | `mysql:8.4.13@sha256:2eefa37102820b382a2655dd5f0d3c237dc9e7101881cf8606f0552b134676ac` |
| Redis | 7.4.12 | `redis:7.4.12-alpine@sha256:7f7d30b7fdd09467bac58198a1f166dd69789d348d4fe859cccb20e0cf287fbe` |
| WP-CLI | 2.12.0 | `wordpress:cli-2.12.0-php8.3@sha256:fc50189ac8d3256891d0d964f8d80cf62189eb6262f53c7fd8bfc40debd71029` |
| Redis Object Cache | 3.1.1 | installed by `seed.sh` at the pinned version |
| PHP Redis extension | 6.2.0 | built in Dockerfile (PECL) |

API references: [Store API](https://developer.woocommerce.com/docs/apis/store-api/),
[REST API v3](https://developer.woocommerce.com/docs/apis/rest-api/),
[WP-CLI](https://developer.wordpress.org/cli/).

Every image is pinned by tag **and** digest. No floating/latest tag anywhere.

## Stack topology

- **web**: Apache + mod_php (official WordPress image + Dockerfile), PHP 8.3,
  loopback-only published port `127.0.0.1:${BENCH_PORT:-8080}:80`.
- **db**: MySQL 8.4.13, single instance, persistent volume.
- **redis**: Redis 7.4.12, object cache (enabled only in the tuned profile).
- **cli**: one-shot WP-CLI 2.12.0 (`tools` profile), runs as non-root UID/GID 33
  (web volume owner), no `--allow-root`.
- **cron**: WP-Cron worker, tuned profile only, also non-root UID/GID 33; oob
  keeps WordPress pseudo-cron.
- **payment**: benchmark-only `bench-payment` plugin mounted read-only from
  `payment/` into `wp-content/plugins`, activated by seed/reset; it bridges
  `bench_gateway` to the shared mock gateway (`BENCH_GATEWAY_URL`, outside the
  SUT cgroup). No fake in-process capture exists.
- Every service declares `cgroup_parent: ${BENCH_CGROUP_PARENT:-bench.slice}`
  (a direct `docker compose up` also targets the real SUT slice and fails
  clearly if it does not exist) and the runner puts the shared Nginx in the same
  SUT slice: **tier A = 2 vCPU / 4 GiB / no swap; tier B = 4 vCPU / 8 GiB / no
  swap** (`socket.json`). The per-service memory budget below is written for the
  4 GiB tier and leaves headroom on tier B.

Per-service `mem_limit` (with equal `memswap_limit`) covers every service and
the shared Nginx: db 1408 + web 1408 + redis 256 + cli 384 + cron 192 + shared
Nginx 256 = **3904 MiB <= 4096 MiB**.

WooCommerce Store API authentication: `GET /wp-json/wc/store/v1/cart` returns
`Nonce` and `Cart-Token` response headers; POSTs send `Nonce`/`Cart-Token`. The
adapter stores both on the session and refreshes them from every response.
`refresh` is an explicit cart-nonce renewal, not an auth-token rotation.

Admin API authentication: HTTP Basic with a WooCommerce consumer key/secret
(`ck_...`/`cs_...`) created in the database from environment values by
`create-api-key.php`. WordPress only accepts this over HTTP when
`WP_ENVIRONMENT_TYPE=local`, set in compose. The WordPress admin UI login goes
through `wp-login.php` (cookie session).

## Profiles

- `oob`: `compose.yml` + vendor defaults; `.env`/`.env.example` carry matching
  oob knobs (MySQL 128M pool/151 connections/2000 table cache, Redis maxmemory 0).
- `tuned`: `compose.yml` + `compose.tuned.yml` with **literal** tuned values
  (MySQL 1024M pool, 64M log buffer, flush_trx_commit=1, 200 connections, 8000
  table cache, O_DIRECT, io_capacity 800; Redis 256mb + io-threads 2; OPcache
  256M; Apache 64 workers; WP-Cron worker; Redis object cache). No `${...}`
  placeholder exists in the overlay, so a stale `.env` cannot shadow tuned.
  Effective values are recorded in `capabilities.json.tuning` and `tuning.md`;
  the runner manifest must record the resolved non-secret values (runner-owned).

## Deploy

```bash
cp .env.example .env
# fill MYSQL_*, WOO_ADMIN_PASSWORD, BENCH_CUSTOMER_PASSWORD,
# WOO_CONSUMER_KEY, WOO_CONSUMER_SECRET
# CI instead runs fixtures/ci-setup.sh, which fills those with ephemeral hex
# secrets (idempotent; CI_FORCE_ENV=1 regenerates, CI_ENV_PATH redirects).

# Parent cgroup/slice (runner creates the shared guidelines). Example:
sudo mkdir -p /sys/fs/cgroup/bench-woocommerce
echo "+cpu +memory +pids" | sudo tee /sys/fs/cgroup/cgroup.subtree_control
echo "400000 100000" | sudo tee /sys/fs/cgroup/bench-woocommerce/cpu.max
echo "4294967296"    | sudo tee /sys/fs/cgroup/bench-woocommerce/memory.max
echo "0"            | sudo tee /sys/fs/cgroup/bench-woocommerce/memory.swap.max

# oob
docker compose -f compose.yml up -d --build

# tuned
docker compose -f compose.yml -f compose.tuned.yml --profile tuned up -d --build
```

Only one platform stack may run at a time, and the k6 generator must stay
outside `bench-woocommerce`. The runner owns the shared Nginx overlay.

## Seed, snapshot, reset

**Snapshot-first.** A CI snapshot exists at `fixtures/.snapshot-ci`
(`db.sql.gz` + `wp-content.tar.gz` + `manifest.txt` with profile, versions and
sha256 hashes). Use restore, not seed:

```bash
SNAPSHOT_DIR=fixtures/.snapshot-ci ./fixtures/reset.sh   # explicit
./fixtures/reset.sh                                      # auto: snapshot/ then .snapshot-ci
BENCH_PROFILE=tuned BENCH_ALLOW_PROFILE_CONVERSION=1 ./fixtures/reset.sh
```

`reset.sh`:

1. verifies `manifest.txt` has `bench_profile`, versions, `db_sha256` /
   `wp_content_sha256` matching the files, plus the dataset spec hash,
   `bench_seed` and the recorded row counts; after restore it re-reads the
   database and fails loudly on any count/seed mismatch. Missing/corrupt
   metadata fails loudly (never an unverifiable restore);
2. the snapshot archive stores DB + uploads only and is recorded as
   `bench_profile=profile-neutral`, so the same snapshot serves oob and tuned;
   a manifest that records a *concrete* different profile fails loudly unless
   `BENCH_ALLOW_PROFILE_CONVERSION=1` (the adapter `reset(ctx)` passes that
   explicit flag; direct `reset.sh` requires opt-in). The running stack profile
   is detected from the web container so a stale `BENCH_PROFILE` cannot silently
   mislabel the restore;
3. restores MySQL and wp-content (uploads + optional object-cache drop-in),
   re-applies local access values and REST key from `.env`, rebuilds
   `fixtures/handles.json` with pools from the restored DB, flushes Redis;
4. **re-applies the effective profile config**: tuned -> `DISABLE_WP_CRON=true`,
   `WP_MEMORY_LIMIT=512M`, `wp redis enable`; oob -> `DISABLE_WP_CRON=false`,
   `WP_MEMORY_LIMIT=256M`, `wp redis disable` + object-cache drop-in removal;
5. records `fixtures/.snapshot-restore.json` and emits
   `BENCH_SNAPSHOT_METADATA=` (snapshot profile, effective profile, converted
   flag, versions, hashes, seed, restored_at).

Media is restored from the wp-content archive, never regenerated. A missing
snapshot is a hard failure; there is no silent reseed.

**Existing snapshots must be regenerated.** `fixtures/snapshot/` and
`fixtures/.snapshot-ci` predate the database-sourced dataset metadata
(`dataset_sha256`, `dataset_spec_sha256`, `bench_seed`, row counts). They are
deliberately not hand-annotated: run `fixtures/seed.sh` (with
`BENCH_ALLOW_RESEED=1`) and `fixtures/snapshot.sh` on a live stack to rebuild
them. `reset.sh` refuses the old metadata rather than restoring it silently.

A brand-new `wp_data` volume still needs WordPress core and the pinned plugins
installed once (`seed.sh` first half); the snapshot replaces only DB + uploads,
not plugin code.

Only when no snapshot exists (or with explicit `BENCH_ALLOW_RESEED=1`):

```bash
./fixtures/seed.sh                         # oob; refuses over existing snapshot
BENCH_PROFILE=tuned ./fixtures/seed.sh     # tuned
./fixtures/snapshot.sh                     # writes metadata/hash manifest
```

Seeding is the expensive path: 2,000 variable products with 10,000
variations (5 per product), one shared image, 5,000 customers with two
addresses, 50,000 historical orders through the Woo object layer, 102 coupons
and 64 staff administrators, then caches flushed. It is idempotent via
`bench_dataset_marker` (v2).
`BENCH_PRODUCT_COUNT`, `BENCH_VARIANTS_PER_PRODUCT`, `BENCH_CUSTOMER_COUNT`,
`BENCH_HISTORICAL_ORDER_COUNT`, `BENCH_HOT_PRODUCT_COUNT`,
`BENCH_CATEGORY_COUNT` and the pool sizes can shrink for smoke tests (defaults
match the canonical seed 42; legacy `BENCH_PRODUCTS`-style aliases are still
accepted).
`BENCH_SEED=42` is the single shared seed name; snapshot.sh reads the
seeded value back from the database rather than the environment.

`seed.php` calls `set_date_paid()` for all 50,000 historical orders, so a fresh
seed has a real `paid_at`; an older snapshot may predate that call and have
NULL `paid_at`. Both facts are reconciled in `oracles.json` / `PARITY.md`.
`payment_created_at` stays unsupported (an order paid date is not a
payment-event timestamp).

## Dataset mapping

| Canonical | WooCommerce |
|---|---|
| 50 categories, 3 levels | `product_cat` terms (2 roots + 8 groups + 40 leaves; no default root term in the count check) |
| 2,000 products x 5 variants | 2,000 variable products + 10,000 variations; hot products 1-200 with 100,000 stock per variation, cold 1,000,000 |
| 5,000 customers, 2 addresses | `wp_users` customers + user meta billing/shipping (100 sample addresses exported for checkout) |
| 100 active coupons + 2 expired | `BENCH-ONCE-01..10` (limit 1), `BENCH-PCT10-01..80`, `BENCH-FIXED100-01..10`, `BENCH-EXPIRED-1/2`; legacy aliases map to the first of each group |
| 50,000 historical orders | HPOS `wc_orders`, 1 item, completed, gateway transaction id `order_bench_hist_*`, `set_date_paid` |
| 64 staff identities | `bench-staff-0001..0064` administrators (no TOTP in WordPress) |
| media | one canonical `media/bench-product.png` attachment shared by all products |
| stock | `wc_product_meta_lookup` / variation stock, `wc_reserved_stock` holds, `bench_stock_baseline` for oversell checks |

## Shared operation contract

- `checkout` places the order and returns `orderId`, `orderNumber`, honest
  `state`/`status`, `paymentState` and `captured` (`false` for COD; `true` only
  after the mock gateway confirmed the payment through the `bench_gateway`
  plugin). Address resolution never
  invents a street/email: unknown `addressId` is `ExpectedNegative
  ADDRESS_NOT_FOUND`, missing billing email is a configuration error (address,
  `ctx.customerEmail`, or signed-in session email only). A requested shipping
  method not offered is `ExpectedNegative SHIPPING_METHOD_NOT_FOUND` (no
  `rates[0]` default).
- `pay` is a customer/storefront path only (Store API + order key); It never
  uses admin credentials. Missing order key is a typed `CapabilityGap`, never an
  admin read/capture. COD returns `captured:false`,
  `naReason:"offline_cash_on_delivery"`, verified after a real Store API read,
  and never charges. A paid order reports alreadyPaid captured+verified and is
  never captured twice.
- `orderRead`: Store API read with order key+billing email
  (`readVia:store-api`); without them the public operation falls back to REST v3
  (`readVia:admin-rest-v3`, `identity:admin`, `adminProxy:true`) and discloses
  it. `pay` never takes that fallback.
- `refresh`: explicit cart nonce/cart-token renewal only; one request, no hidden
  401 refresh/replay inside any operation, non-idempotent mutations never replayed.
- Unknown `productId`/`lineId`/`orderId`/`addressId`/admin targets are typed
  `ExpectedNegative`/`CapabilityGap` with details/cause. No synthetic
  billing email, no `purchasableProductId` skip without a session, no
  `items[0]`/last-line/`rates[0]` fallback, no `{applied:false}` success for a
  coupon that was not applied.
- Every HTTP request uses `AbortSignal.timeout(requestTimeoutMs)` (default 30 s)
  and reports a typed `TIMEOUT`/`NETWORK_ERROR` with cause. One HTTP attempt per
  step; no hidden retries.

## Adapter API

`adapter.js` is an ESM module exporting every contract operation plus
`refresh`, `register`, `createSession`, `serializeSession`, `invariants` and
declared `capabilities`. Sessions returned by `login` are JSON-safe handles
(cookie jar, Store API nonce, cart token, order key/email); errors are typed
(`CapabilityGap`, `ExpectedNegative`, `UnexpectedResponse`,
`ConfigurationError`).

`ctx` is supplied by the harness:
`baseUrl`, `tag(meta)`, `fetch`, `requestTimeoutMs`, `admin:{consumerKey,
consumerSecret}`, `addresses`, `resolveAddress`, `customerEmail`, `orderKey`,
`paymentMethod`, `tablePrefix`, `sql(statement)`, `exec(command,args,options)`,
`fixturesDir`, `env`, `profile`.

## Capability gaps (declared N/A, not failures)

- `forgotPassword`: no honest implementation while outbound email is disabled.
- `register`: WordPress emails the generated password; outbound mail disabled;
  snapshot provides 5,000 synthetic customers.
- `logout` (partial): server-side logout needs a nonce scraped from
  `wp-admin/profile.php`; otherwise only the client session is cleared.
- `pay` (partial): COD returns `captured:false` (never charges); `bench_gateway`
  confirms the shared mock gateway during checkout; unpaid `pay` uses the Store
  API with the checkout order key. Faults are propagated and recorded, never
  reported as captures; never admin credentials.
  `checkout` + `pay` are scored as one unit and capture placement is declared,
  not compared per operation.
- `orderRead` REST v3 admin read only for an admin session; a guest/customer
  without the Store API order key is a typed capability gap. `adminRead
  auditLog` is a typed gap (WooCommerce core has no audit-log resource).
- `adminMutate` (partial): `order.fulfill` is only a status PUT to `completed`
  (no fulfilment object); `order.refund` posts a real refund row; unknown
  actions are gaps.
- `adminBulkPrice`/`adminBulkStock` (supported): native `products/batch` and
  nested `products/:id/variations/batch`.
- `adminOrdersPage` (supported): `/wc/v3/orders` with pagination headers.
- `adminExportCsv` (partial): WooCommerce's CSV exporter is an admin Analytics
  UI action with no REST endpoint; the adapter serializes `/wc/v3/orders` and
  labels the provenance (`platform_exporter:false`).
- `invariants`: needs MySQL `ctx.sql`; implements the 7 METHODOLOGY checks.
  `webhook_recovery` and `deadlocks` are N/A `-1` when unreadable, never zero.
- `seed`/`reset` (partial): shell fixtures need `ctx.exec`; adapter raises a
  typed gap without it; snapshot-first and no silent reseed.
- `identity staffPool`: the seeder provisions `BENCH_STAFF_POOL_SIZE` (default
  64) distinct administrators, but WooCommerce has no TOTP second factor, so
  admin-family results stay explicitly excluded from comparative scoring.
- `fuzz`: harness-level; adapter exposes tagged routes only.

Payment faults are **partial**: the shared mock gateway injects deterministic
latency and a 3% confirm fault schedule; the `bench_gateway` plugin propagates
faults (order failed, no capture) and records them in the gateway event ledger.
The generic asynchronous payment-state plan is not fully replayable, so
payment correctness is also covered by the invariant counters.

## Payment, COD and returns

- `bench_gateway` (benchmark-only plugin in `payment/`): creates one intent,
  confirms it with a stable idempotency key and calls `payment_complete()` only
  for a confirmed `succeeded` result with a `payment_id`; repeat calls are
  no-ops. A fault leaves the order failed/uncaptured.
- `cod` (WooCommerce built-in, enabled by seed and reset): checkout creates the
  order without capture (`captured:false`, state on-hold/pending); pay returns
  `captured:false` with `naReason:"offline_cash_on_delivery"` and never charges.
  The `cod_order` journey never calls `pay`.
- `checkout` honours journey `payment_method`/`paymentMethod`; unavailable
  gateway is a WooCommerce expected negative, never silently replaced.
- `adminMutate` maps `order.fulfill` to status `completed`, `order.cancel` to
  `cancelled`, `order.refund` to `POST /wc/v3/orders/:id/refunds` (full total
  when no amount supplied); `order.update_status`, `order.add_note`, product/
  customer updates and coupon creation also supported.

## Throttling and client IP

WordPress and WooCommerce core apply **no request-rate limit** to the Store
API, REST v3 or `wp-login.php`; without a security plugin there is no login
backoff either. There is therefore no `compose.throttle-off.yml`; there is no
app-level throttle budget to disable and `BENCH_THROTTLES=off` is a no-op for
this adapter. Because no app throttles exist, default per-VU XFF is optional.

When `BENCH_SIMULATE_CLIENT_IPS=1`, the runner forwards the generator's per-VU
`X-Forwarded-For` and sets `BENCH_TRUST_CLIENT_XFF=1` at the shared Nginx hop.
Apache's `mod_remoteip` consumes it (`fixtures/apache/oob.conf`), so
`REMOTE_ADDR` and the recorded order IP follow the per-VU address. Otherwise
Nginx overwrites the header with its own peer address.

## Known semantic differences

- **HPOS** (High-Performance Order Storage) is enabled in both profiles; orders
  live in `wc_orders*` tables, not posts.
- Store API order reads need the order key + billing email; admin reads use
  the REST consumer key and are labelled `readVia:admin-rest-v3`.
- Product images: every product has one image; all platforms seed the same
  canonical `media/bench-product.png` (physical normalization, one image per
  product).
- Historical orders are created with the stock-reduced flag so they do not
  change current stock; all 50,000 get a real `set_date_paid` in a fresh seed.
- All email is suppressed by mu-plugin and outbound HTTP blocked (the mock
  gateway host is the only exception). Payment methods are `bench_gateway`
  (mock-gateway confirm) and built-in cash on delivery.
- cli/cron run as non-root UID 33:33 (web volume owner), not root.

## Fairness notes

- oob uses vendor defaults; tuned changes are the six documented items in
  `tuning.md`, each with a reason (effort is not claimed equal); tuned values are
  literals that `.env` cannot shadow.
- No WooCommerce core code is patched, no dataset shortcut, no durability
  relaxation (`innodb_flush_log_at_trx_commit=1` both profiles).
- Whole stack (web, db, cache, worker, shared Nginx) inside one parent cgroup;
  the load generator is not.
- Snapshot restore verifies metadata/hash, accepts a profile-neutral snapshot
  for either profile, applies the requested profile config, and fails loudly
  (unless explicitly converted) when a concrete snapshot profile mismatches.

## Handle manifest and identity pools

`fixtures/seed.sh` and `fixtures/reset.sh` write `fixtures/handles.json` (mode
0600). Canonical `bench-product-00001` maps to WooCommerce's first product;
single-use coupon `BENCH-ONCE-01` (percentage `BENCH-PCT10-01`, fixed
`BENCH-FIXED100-01`), with legacy alias handles `BENCH-ONCE`/`BENCH-PCT10`/
`BENCH-FIXED100` mapped to the first of each group. Address handle is
the sample-address key with billing/shipping objects; shipping is `flat_rate`;
order handle is the first historical order id.

`fixtures/pools.php` derives pools from existing rows (never creates users or
products, never touches media):

- `customerPool` - 512 `{username,email,id}` customers (`BENCH_CUSTOMER_POOL_SIZE`).
  WordPress authenticates with `user_login`; adapter prefers `user.login`, then
  `username`, then `email`.
- `staffPool` - up to `BENCH_STAFF_POOL_SIZE` (default 64) administrators
  `{username,totpSecret}`, one per VU, never shared. WooCommerce has **no TOTP
  second factor**; `totpSecret` is an explicit schema placeholder
  (`no-totp:<login>`) the adapter never reads. The admin-family comparison stays
  excluded because there is no comparable second factor; the base admin
  credential is `WOO_ADMIN_USER`/`WOO_ADMIN_PASSWORD`.
- `productPool` - up to `BENCH_PRODUCT_POOL_SIZE` (default 1000) published
  products `{id,slug}`, deduped, in stable ID order; 2,000 available.

Pool entry *n* is VU *n* (1-based), fails closed past the end; serialized
manifest is ~82 KiB under the 128 KiB cap.

## Testing

```bash
node --test adapters/woocommerce/*.test.js    # 34 unit tests, fake fetch
(cd harness && npm test)                      # shared harness suite
node --test runner/test/oracles.test.js       # oracle SQL rendering tests
```

## One-at-a-time run recipe

No step below is run by this adapter package during authoring. Assuming the
stack is already deployed and the snapshot exists:

```bash
runner/bench.sh up woocommerce --profile oob
runner/bench.sh dataset woocommerce reset
runner/bench.sh plan --json --platform woocommerce --profile oob \
  --run-profile correctness --out results/woo-plan.json
BENCH_SIMULATE_CLIENT_IPS=1 runner/bench.sh run --plan results/woo-plan.json \
  --k6-script harness/k6/journey.js --label woocommerce-correctness
runner/bench.sh down woocommerce
```

Only fall back to `bench.sh dataset woocommerce seed` (then `snapshot`) when no
snapshot exists (or with `BENCH_ALLOW_RESEED=1`).

## Invariants and oracles

`invariants.sql` uses `{{prefix}}` and HPOS tables; named blocks implement the
seven METHODOLOGY checks: `negative_stock`, `oversold_units`,
`duplicate_captures`, `coupon_over_burns`, `orphan_active_reservations`,
`ledger_stock_mismatch`, `webhook_recovery` (plus the `deadlocks` diagnostic).
`oversold_units` compares captured units against `bench_stock_baseline`;
`ledger_stock_mismatch` is the closest expressible check because WooCommerce has
no stock-movement ledger; `webhook_recovery` reads `bench_gateway_events` and is
N/A `-1` when no fault was recorded. The adapter also emits the verdict-schema
aliases `oversold_orders` and `coupon_reuse`. `oracles.json` maps
capture evidence to recorded transaction ids (`wc_orders.transaction_id` and
`_transaction_id` meta), creates `bench_orders` / `bench_payment_events` /
`bench_refunds` / `bench_status_events` as CTE views (no TEMPORARY TABLE),
normalizes status-note labels to `wc-*` codes so `terminal_order_statuses` is
one vocabulary, and keeps `payment_created_at` unsupported with its reason.
