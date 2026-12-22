# Cartwright adapter

Cartwright `0.1.0` for the commerce-bench vendor-neutral benchmark.

- **Pinned version:** `0.1.0` (`VERSION` in the Cartwright checkout)
- **Pinned source commit:** `6668a35b6c29d76542b5b7f183f6b84d90624ad2`
  (sibling checkout `${CARTWRIGHT_SOURCE_DIR:-../../../cartwright}` HEAD, Django 6.1 / DRF)
- **Built image:** local `cartwright-backend:bench` built from
  `${CARTWRIGHT_SOURCE_DIR:-../../../cartwright}/backend`. It is a local build,
  not a registry digest; the runner manifest must record the built image ID and
  the pinned source commit for every run.
- **API:** Django REST Framework over HTTP, **v1 only**
  `/api/v1/{store,account,admin,webhooks}/` plus `/health/`. Cartwright 0.1.0
  removed the legacy `/api/` mount, so `CARTWRIGHT_API_MOUNT=v1` is the only
  accepted value and any other value fails fast.
- **Contract:** `commerce-bench/1` (see `docs/ADAPTER-CONTRACT.md`)
- **Parity evidence:** `PARITY.md`, `oracles.json`, `capabilities.json`,
  `socket.json` (machine-readable adapter socket manifest), `invariants.sql`

## Stack topology

```
bench-cartwright cgroup (4 vCPU, 4 GiB, no swap)
├── backend   cartwright-backend:bench   gunicorn (2 workers x 4 threads, oob)
├── worker    same image                celery worker (concurrency 2 oob)
├── beat      same image                celery beat
├── db        postgres:17-alpine@sha256:69bacad2… authoritative database
├── redis     redis:8-alpine@sha256:7c001f90… cache + celery broker
└── nginx     shared runner overlay      edge proxy :8080 (256 MiB)
```

`migrate` is a one-shot service that exits before a measured run. The runner
overlays the shared nginx edge proxy (`:8080`) inside the same cgroup; the
backend only publishes its application port.

Memory budget from `compose.yml` including Nginx and the one-shot migrate
service: 1280 + 640 + 192 + 1024 + 256 + 256 + nginx 256 = **3904 MiB** inside
the 4 GiB parent, with `memswap_limit == mem_limit` so the stack cannot swap.
DB/Redis ports are loopback-only; app port is loopback-only. The parent cgroup,
not the per-container limits, is the fairness boundary. See `tuning.md` for the
oob/tuned split (oob Gunicorn 2x4 vendor defaults, tuned 4x8 labelled untested).

## Deploy

Prerequisites: Docker + Compose, Node >= 20, and a fresh Cartwright checkout
(default `../../../cartwright`, override with `CARTWRIGHT_SOURCE_DIR`).

```bash
cd adapters/cartwright
cp .env.example .env          # fill placeholders locally; never commit .env

# The runner creates and limits the parent cgroup referenced by cgroup_parent
# (bench.slice: 4 vCPU, 4 GiB, no swap; see docs/RUNNER.md) first. compose.yml
# defaults to bench.slice too, so a direct `docker compose up` uses the real SUT
# slice (or fails clearly if it does not exist).

docker compose up -d --build
curl -fsS http://127.0.0.1:8000/api/v1/store/config/   # readiness before seeding
# after fixtures/seed.sh:
curl -fsS http://127.0.0.1:8000/health/
```

`DJANGO_ENV=local`, `SECURE_SSL_REDIRECT=false` and non-Secure cookies are the
plain-HTTP local posture. The stack refuses to boot without
`DJANGO_SECRET_KEY`, `TOTP_ENCRYPTION_KEY`, `POSTGRES_PASSWORD` and
`CSRF_TRUSTED_ORIGINS`, exactly as the platform's own guards require.

## Seed, snapshot, reset

```bash
fixtures/seed.sh       # migrate + bulk ORM dataset load through manage.py shell
fixtures/snapshot.sh   # dump + media + handles + metadata + checksums
fixtures/reset.sh      # verify + restore snapshot + flush Redis (never reseeds)
```

`seed.sh` / `snapshot.sh` / `reset.sh` run through `ctx.runFixture()` when the
adapter driver supplies it, otherwise self-execute with `bash`.

`seed.sh` reads the canonical counts/seed from the environment (defaults are the
canonical contract mirrored in `socket.json`; quick-validation values are in
`.env.example`) and writes:

- `fixtures/handles.json` (mode 0600): canonical handle -> real row ids/slug/
  code, `productPool` (1000, `{id, slug}`), `customerPool` (512,
  `{username, email, id}`), `staffPool` (64, `{username, totpSecret}`), the
  address handle's full address object for guest/manifest fixture use, and
  `couponAliases` (`BENCH-ONCE` -> `BENCH-ONCE-01`, `BENCH-PCT10` ->
  `BENCH-PCT10-01`, `BENCH-FIXED100` -> `BENCH-FIXED100-01`).
- `fixtures/dataset-metadata.json`: platform, fixed seed, profile, effective
  counts, env values, canonical spec sha256, canonical media bytes/sha256, and
  (after snapshot) the snapshot record (`snapshot_hash`, artifact checksums).

Environment counts (all optional; canonical default in parentheses):

| Env | Canonical | Quick validation |
|---|---:|---:|
| `BENCH_SEED` | 42 | 42 |
| `BENCH_PRODUCT_COUNT` | 2000 | 200 |
| `BENCH_VARIANTS_PER_PRODUCT` | 5 | 5 |
| `BENCH_CATEGORY_COUNT` | 50 | 10 |
| `BENCH_HOT_PRODUCT_COUNT` | 200 | 20 |
| `BENCH_COLD_STOCK` | 1000000 | 1000 |
| `BENCH_HOT_STOCK` | 100000 | 100 |
| `BENCH_CUSTOMER_COUNT` | 5000 | 50 |
| `BENCH_ADDRESSES_PER_CUSTOMER` | 2 | 2 |
| `BENCH_HISTORICAL_ORDER_COUNT` | 50000 | 100 |
| `BENCH_STAFF_POOL_SIZE` | 64 | 8 |
| `BENCH_CUSTOMER_POOL_SIZE` | 512 | 50 |
| `BENCH_PRODUCT_POOL_SIZE` | 1000 | 100 |
| `BENCH_COUPON_ONCE_COUNT` | 10 | 2 |
| `BENCH_COUPON_PERCENT_COUNT` | 80 | 4 |
| `BENCH_COUPON_FIXED_COUNT` | 10 | 2 |
| `BENCH_COUPON_EXPIRED_COUNT` | 2 | 2 |

`seed.sh` is idempotent on the benchmark marker set (`bench-` prefixes): an
existing dataset with matching counts is skipped; a mismatched existing dataset
is refused loudly; `BENCH_FORCE_SEED=1` deletes and recreates it. Missing
required env, missing/mismatched canonical media bytes, or non-positive count
overrides fail before anything is written. The seed runs entirely through the
ORM in `fixtures/seed.py` (no management command is added to the Cartwright
checkout). Identity is index-deterministic: product ids 1..N = canonical index,
slug `bench-product-00001`, variant ids `(product-1)*variants+slot+1`, SKUs
`bench-product-00001-s`/`-l`, customer/staff usernames, order numbers
`ORD-2024-%08X`, deterministic TOTP secret per staff identity, payment ids; the
fixed numeric seed names the profile (no RNG draw is required).

Keep `DJANGO_SECRET_KEY` and `TOTP_ENCRYPTION_KEY` stable across
seed/snapshot/reset: the snapshot contains rows encrypted with them (the seeded
staff TOTP device), and a changed key makes those rows unreadable.

`snapshot.sh` writes `cartwright.dump`, `media.tgz`, `handles.json`,
`metadata.json` and `SHA256SUMS` (covering dump, media, handles and metadata)
and records the snapshot hash + checksums in `dataset-metadata.json`.
`reset.sh` verifies the checksum manifest, snapshot hash, current `dataset.yaml`
spec hash, requested profile, seed and requested count overrides BEFORE stopping
services or touching the database; then restores DB + media + matching handles
manifest and flushes Redis. It never reseeds and never falls back to seeding: a
missing/mismatched snapshot or profile is a hard failure. The deadlock counter in
`pg_stat_database` is **not** reset by a restore; the runner takes a db-before
baseline and stores the per-run delta in `invariants.json`.

## Adapter CLI

```bash
node adapter.js ping          # init: probe health, store config, catalogue
node adapter.js capabilities  # print capabilities.json
node adapter.js seed          # wrapper for fixtures/seed.sh
node adapter.js snapshot      # wrapper for fixtures/snapshot.sh
node adapter.js reset         # wrapper for fixtures/reset.sh
node adapter.js invariants    # run invariants.sql
```

The module exports the contract operations both flat and under `operations`:
`init, seed, reset, login, logout, catalogList, productDetail, search, cartAdd,
cartUpdate, cartRemove, couponApply, checkout, pay, orderRead, webhook,
adminRead, adminMutate, adminBulkPrice, adminBulkStock, adminOrdersPage,
adminExportCsv, invariants`, plus `register, forgotPassword, refresh, snapshot`.

Every HTTP call is tagged `{platform, family, operation, route, step}` through
`ctx.tag()` / `ctx.tags.add()` and the `x-commerce-bench-tags` header
(base64url JSON). `ctx.family` overrides the workload family (for example
`checkout_hot`), while setup traffic keeps `family: setup`. No module-level
product/session cache exists: sessions live in the per-dispatch ctx and product
resolution is fetched every dispatch (tested).

## API mapping (verified against `backend/config/urls.py` and app urlconfs)

| Benchmark op | Cartwright route(s) |
|---|---|
| `login` (customer) | `GET /api/v1/store/cart/` (csrf), `POST /api/v1/account/storefront/login/` |
| `login` (staff) | `GET /api/v1/store/cart/`, `POST /api/v1/account/login/` (+ per-identity TOTP) |
| `refresh` (explicit only) | `POST /api/v1/account/token/refresh/` |
| `logout` | `POST /api/v1/account/logout/` (blacklists only that refresh token) |
| `register` | `POST /api/v1/account/register/` |
| `forgotPassword` | `POST /api/v1/account/password-reset/` (explicit email required) |
| `catalogList` | `GET /api/v1/store/products/?page=N` |
| `productDetail` | `GET /api/v1/store/products/{slug}/` (bare numeric index accepted) |
| `search` | `GET /api/v1/store/products/?search=` |
| `cartAdd` | `GET /api/v1/store/cart/`, `GET /api/v1/store/products/{slug}/`, `POST /api/v1/store/cart/` |
| `cartUpdate` | `PATCH /api/v1/store/cart/{item_id}/` (explicit lineId) |
| `cartRemove` | `DELETE /api/v1/store/cart/{item_id}/` (explicit lineId) |
| `couponApply` | `POST /api/v1/store/cart/coupon/` (explicit code) |
| `checkout` | `GET /api/v1/account/addresses/`, `POST /api/v1/store/orders/checkout/` |
| `pay` | `GET /api/v1/store/orders/{order_id}/`, `POST /api/v1/store/orders/payment/`, `POST /api/v1/store/orders/payment/verify/` |
| `orderRead` | `GET /api/v1/store/orders/{order_id}/` or `GET /api/v1/store/orders/guest/{order_number}/` |
| `adminRead` | `/api/v1/admin/{dashboard,audit-log,health,orders/}` |
| `adminMutate` | `/api/v1/admin/orders/{id}/{fulfill,cancel,refund}/`, `/api/v1/admin/inventory/adjustments/`, `/api/v1/store/products/` create/update/delete |

`productId` may be a slug (`bench-product-00001`) or a bare numeric benchmark
index (`1`); both resolve to the real product before cart operations. Unknown
product/address/line/order ids are typed expected negatives (`PRODUCT_NOT_FOUND`,
`ADDRESS_NOT_FOUND`/`ADDRESS_ID_REQUIRED`/`ADDRESS_REQUIRED`, HTTP_404 with a
clear message, `ORDER_NOT_FOUND`) — never silently replaced by a synthetic
address, email, product or default cart line.

## Authentication

- **Customers:** `storefront/login/` returns a JWT access token and sets the
  HttpOnly `refresh_token` cookie. The session cookie carries the cart.
- **Staff:** `login/` is the MFA-aware door; the adapter generates RFC 6238
  TOTP codes from the per-identity `totpSecret` in the handle manifest's
  `staffPool` entry. A password-only staff login is refused in the adapter.
  The pool is indexed by VU id (1-based), so VU `n` uses `staffPool[n-1]` and
  concurrent admin VUs never share a TOTP identity/replay watermark. Past the
  pool end (or when `ctx.state.staffPool` exists without an identity) admin
  operations fail closed with a capability gap instead of sharing an identity.
- **CSRF:** guest/session mutations replay `csrftoken` as `X-CSRFToken`; Bearer
  requests short-circuit the session CSRF gate. The adapter keeps a per-session
  cookie jar.
- **Refresh/logout:** the refresh token is read from the cookie jar; explicit
  `refresh` rotates it (tagged family `auth`, operation `refresh`) and logout
  blacklists only the presented refresh token. There is **no** transparent 401
  refresh/replay inside any other operation and no automatic retry of
  non-idempotent mutations. With `DEBUG=false` over plain HTTP the refresh
  cookie is marked `Secure`; the adapter's cookie jar (a scripted client, not a
  browser) replays it anyway. A browser on plain HTTP would not.
- **Throttles and client IPs:** DRF scoped throttles stay on at vendor defaults
  (`auth` 10/min, `cart` 60/min, `coupon` 10/min, `checkout_guest` 60/min,
  `payment` 10/min, guest scopes, admin login, per-account login backoff); a
  429 is raised as an expected negative (`ThrottledError`), never hidden or
  retried in a loop. Default benchmark policy is per-VU distinct client IPs
  (`BENCH_SIMULATE_CLIENT_IPS=1` in `.env.example`, runner derives
  `BENCH_TRUST_CLIENT_XFF=1`, `NUM_PROXIES=1` matches the one Nginx hop).
  `compose.throttle-off.yml` (only when `BENCH_THROTTLES=off`) raises every DRF
  scope including `PAYMENT_THROTTLE_RATE` and the admin-login budget to
  1,000,000/second and pushes per-account backoff out of reach, with the same
  values as `compose.capacity.yml`; it never disables auth, validation,
  permissions or durability. Redis is flushed between runs by reset, so
  throttle state does not leak across resets.

## Local fake payment provider and fault seam

`fixtures/bench_fake_payment.py` is mounted read-only at
`/opt/bench/bench_fake_payment.py` and selected with
`PAYMENT_PROVIDER_ADAPTER=bench_fake_payment.UATFakePaymentAdapter`. This uses
Cartwright's documented provider seam (INTEGRATION.md: "plug in a payment
provider"), not a code patch. It is deterministic, makes no network calls and
uses a **public fixture HMAC constant** mirrored in `adapter.js`. It must never
be selected outside the benchmark.

The shared mock gateway (`docs/GATEWAY-CONTRACT.md`, `MOCK_GATEWAY_URL`,
default `http://127.0.0.1:9099`) is called by the adapter before Cartwright's
verify: `POST /v1/intents` then `POST /v1/intents/{id}/confirm`, with the
resulting references forwarded as `X-Bench-Gateway-Intent-Id` /
`X-Bench-Gateway-Payment-Id` headers (ignored by Cartwright, recorded in the
result). This adapter-mediated fallback is declared in `socket.json`
(`payment.fallback`); the provider seam above stays the Cartwright-side
implementation. When `MOCK_GATEWAY_URL` is unset the adapter keeps the
fake-provider-only path. `RAZORPAY_WEBHOOK_SECRET` is non-empty in
`compose.yml`/`.env.example` so `POST /api/v1/webhooks/razorpay/` is not 503.

Contract:

- `checkout` creates the order: `payment_status` is `pending` (prepaid) or
  `cod_pending` (COD), and the result reports `orderId`, `orderNumber`,
  `status`, `paymentStatus`, `paymentMethod` and `captured: false` honestly.
- `pay` (prepaid) reads the order, calls the real `payment/` intent endpoint,
  derives the deterministic fake payment id/signature, and calls the real
  `payment/verify/` endpoint, so signature binding, provider fetch, order
  ownership, stock commit, coupon capture and ledger writes are the platform's
  own code. It never uses admin credentials. Unknown orderId is a typed
  `ORDER_NOT_FOUND` from the order read before any provider call. Already-paid
  returns `alreadyPaid: true` without a second intent/capture.
- `pay` (COD) returns `{captured:false, verified:true, naReason:"offline_cash_on_delivery"}`
  and makes no provider call; `orderRead` reads the real persisted `cod_pending`
  state. It is an explicit N/A capture, never counted as a capture.
- **Payment fault seam:** deterministic from `BENCH_PAYMENT_FAULT_RATE` /
  `BENCH_PAYMENT_FAULT_SEED`. The signed token format is
  `_bf1_<scenario>_<hmac16>` (HMAC-SHA256 of `fault:<scenario>` with the public
  fixture constant). The gateway **order** id stays clean because Cartwright's
  verify view binds `orders_order.razorpay_order_id`; the token is a suffix on
  the gateway **payment** id, stored as `orders_order.razorpay_payment_id`
  (the oracle's `order_gateway_payment_id` mapping) and matched by
  `payment_fault_token_regex`. `verify_payment_signature` validates signature +
  token only; `fetch_payment_record` maps `response_lost` to
  `ProviderUnavailable` (backend 503), pending/cancelled statuses to a 400
  provider mismatch, and refund scenarios to `create_refund`/`fetch_refund`
  refusal/dedupe. Provider stderr emits structured `bench-payment-fault` traces;
  the adapter writes intended-vs-observed rows with stacks to
  `$BENCH_RUN_DIR/faults.jsonl` (see `FAULT-EVIDENCE.md`). Every adapter error
  carries a stack and (where wrapped) a cause.

## Dataset mapping

`fixtures/seed.py` loads `dataset.yaml` logically:

| dataset document | Cartwright representation |
|---|---|
| 50 categories (3-level tree logically) | `Product.category` string (`Bench Category NN`) — no Category model |
| 2,000 products | `Product` rows `bench-product-00001..02000`, explicit pk = index |
| 5 variants per product | `ProductVariant` rows `Small`/`Large`/`Variant 3..5`, explicit deterministic pks, SKUs `-s`/`-l`/`-v3`…, prices 19.99/24.99/19.99… |
| cold/hot stock | 1,000,000 per cold variant, 100,000 per hot variant (first 200 products) |
| 1 product image (canonical bytes) | one shared `products/bench-product.png` seeded from `/opt/bench-media/bench-product.png`, bytes/hash verified against `media/MANIFEST.json` |
| 5,000 customers, 2 addresses | `auth_user` `bench-customer-NNNNN` + `Address` rows (Mumbai/Maharashtra/400001/IN, same phone) |
| 64 staff identities | `auth_user` `bench-staff-NNNN`, admin group, per-identity derived TOTP device |
| 100 active coupons + 2 expired | `BENCH-ONCE-01..10` (single-use 10%), `BENCH-PCT10-01..80`, `BENCH-FIXED100-01..10`, `BENCH-EXPIRED-1/2` |
| 50,000 historical orders | delivered/captured/fulfilled `Order` rows (1 item qty 1, `ORD-2024-%08X`, total 68.99) with applied `payment.captured` `PaymentEvent`s |
| 3 shipping methods | `bench-standard` 49.00, `bench-express` 149.00, `bench-economy` 29.00 + national rates |
| 2 tax classes/rates | **N/A**: Cartwright has no tax model (declared gap); flat 0% parity, prices gross/tax-inclusive |
| currency/prices | INR, 2-decimal; base 19.99, second variant 24.99 |

Customer and staff credentials are fixtures read from the environment and never
printed by the adapter. Every identity uses `example.invalid`.

## Invariants

`invariants.sql` returns named `metric|value` rows mapped to the verdict schema:

| Metric | Probe |
|---|---|
| `negative_stock` | product/variant stock or ledger `stock_after` below zero |
| `oversold_orders` | live holds aggregated per (product, variant) key before counting distinct orders whose demand exceeds stock |
| `duplicate_captures` | surplus applied capture events per order and per gateway payment id, plus one provider payment id attached to several orders |
| `coupon_over_burn` | non-cancelled order-row redemptions beyond a coupon's usage limit plus redemptions after an expired coupon's `valid_until` (never `used_count`); `coupon_reuse` is the harness-compatible alias |
| `orphan_reservations` | active holds that are expired, on a cancelled/delivered order, or on an already payment-final order |
| `ledger_mismatch` | current variant/product stock vs latest `StockMovement.stock_after`, plus consecutive movements where `stock_after != previous_after + delta` |
| `webhook_recovery` | **N/A (-1)**: Cartwright stores no injected-fault ledger with timestamps, so "reconciled within 60s" is not derivable from SQL; gateway/faults.jsonl evidence is the authority. `webhook_recovery_pending` is the persisted diagnostic |
| `deadlocks` | raw cumulative `pg_stat_database.deadlocks`; runner replaces with per-run delta against db-before baseline |
| `duplicate_cart_lines` | diagnostic only: duplicate (cart, product, variant) lines |

The adapter returns named canonical counters; a metric missing from the output is
the N/A sentinel `-1`, never a silent zero. The adapter runs the file through
`ctx.sql()` when the harness provides it, otherwise host `psql` using
`CARTWRIGHT_DATABASE_URL`, otherwise `docker compose exec db psql` (no host
client needed). See `PARITY.md` and `oracles.json` for the payment/order oracle
binding (view `bench_payment_events`) and its caveats.

## Conformance and tests

Static/unit tests (no stack, no load; this is what has been executed):

```bash
cd adapters/cartwright
node --test adapter.test.js static.test.js
node --test ../../harness/test/conformance.test.js
node ../../harness/cli/conformance.js --platform cartwright
node ../../harness/cli/validate-config.js
node ../../harness/cli/validate-handles.js
node ../../media/validate.js
```

Live conformance (orchestrator-only; requires the stack up, seeded, and env from
`.env`). It exercises real routes: init, bare-numeric/unknown productDetail,
customer login, cart add/update/remove + unknown lineId rejection, coupon
unknown rejection, checkout unknown addressId + real prepaid checkout -> pay ->
orderRead, COD checkout -> pay captured:false -> orderRead cod_pending, explicit
refresh/logout, per-VU staff login distinct identities, adminRead orders and
unknown-resource gap, adminMutate order.cancel on a pending order, and invariants
SQL. It prints one JSON summary and exits non-zero on failure:

```bash
cd adapters/cartwright
node conformance-live.js                     # reads .env if present; never prints secrets
# optional: node conformance-live.js --base-url http://127.0.0.1:8080
# optional: node conformance-live.js --with-lifecycle   # also seed/snapshot/reset checks (destructive)
```

The harness CLI also supports `node harness/cli/conformance.js --platform
cartwright --live --base-url http://127.0.0.1:8080`, which spawns the adapter's
live script. Live runs are the orchestrator's job; this authoring phase ran only
Node unit/mock/static tests.

## Known gaps and blockers

1. **No live stack was run in authoring.** The adapter, fixtures, fake provider
   and compose stack are statically/unit tested only; the first integration run
   must execute `seed.sh` -> `snapshot.sh` -> `reset.sh` and `conformance-live.js`
   against the pinned commit and record the built image ID.
2. **Tax classes** cannot be represented (no tax model). Declared `N/A`; tax
   is flat 0% everywhere (a declared parity gap).
3. **Category tree** is a flat string column. Declared in `capabilities.json`.
4. **`register`** creates an inactive account and the verification mail is
   asynchronous; `forgotPassword` cannot read its token in-band. Both are
   `partial`; forgotPassword requires an explicit email.
5. **Guest checkout** requires an explicit guest email and address fixture; no
   synthetic values are invented. Default measured checkout is a signed-in
   customer; set `BENCH_GUEST_CHECKOUT=0` to let guest journeys abandon cleanly.
6. **Admin coverage** is the order-centric staff API plus catalogue writes;
   dashboard/auditLog are HTML pages (partial for structured JSON), and
   coupon/shipping writes are Django-admin only. Admin bulk price/stock are
   non-atomic per-item fan-out (partial) and there is no CSV export endpoint
   (`adminExportCsv` is `na`); admin orders pagination is supported.
   Cancelling a delivered seeded historical order is an honest 409 expected
   negative.
7. **Search** is PostgreSQL trigram matching, not a dedicated search engine.
8. **Media** is served by Django/WhiteNoise or the runner's nginx, not a CDN.
9. **Legacy `/api/` mount removed**; only `/api/v1/` is supported.
10. **Runner-owned items reported to orchestrator:** manifest does not yet
    record the locally built image ID/git SHA/effective tuning values; matrix.yaml
    still duplicates the Cartwright oracle mapping now in `oracles.json`; the
    runner SQL `payment_event_applied_twice` groups without an outcome/pattern
    filter (noted in `PARITY.md`); `harness/test/yaml.test.js` and
    `matrix-dataset.test.js` still assert the old Markdown-table dataset shape
    and missing-seed warning and must be updated by the harness owner.

## Security

- `.env`, `fixtures/.snapshot`, `fixtures/handles.json` and
  `fixtures/dataset-metadata.json` are gitignored and never committed.
- The fake payment key is a public fixture constant, not a credential.
- No real email, payment, carrier or webhook integration is configured; the
  email backend is local and the payment provider is the fake.
- All fixture identities are synthetic (`example.invalid`).
- Never print `.env` values; fixture scripts keep handles/credentials out of
  console logs and write handles mode 0600.

## Handle manifest

`fixtures/seed.sh` writes `fixtures/handles.json` (mode 0600) from the seed.
Canonical `bench-product-00001` maps to Cartwright's 1-based
`bench-product-00001` slug and numeric id 1; `productPool` entries `{id, slug}`
resolve to the numeric id first so bare-numeric productDetail/cartAdd is
exercised. `hotProduct` is the first hot product; `order` is the first historical
order; `address` carries the real address handle plus a full address object
(label, line1/line2, city/state/postal_code/country/phone, full_name) for
manifest fixture resolution; `shippingMethod` is `bench-standard`; the
single-use coupon handle is `BENCH-ONCE-01` (`couponAliases` maps the legacy
`BENCH-ONCE` to it), the percentage handle is `BENCH-PCT10-01`, and the fixed
handle is `BENCH-FIXED100-01`. `staffPool` is the 64-entry per-VU TOTP identity
list and `customerPool` the 512-entry per-VU customer list.
