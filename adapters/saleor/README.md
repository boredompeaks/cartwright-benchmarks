# Saleor adapter

Saleor 3.23 stack for the commerce-bench vendor-neutral benchmark.

- **Pinned version:** Saleor `3.23.55`
- **Version source:** <https://github.com/saleor/saleor/releases/tag/3.23.55> (latest stable at authoring time, 2026-12-17)
- **Container image:** `ghcr.io/saleor/saleor:3.23.55@sha256:a2f90b113def5db1ed204ddee93dca4a8cbe2b42a15d80f5f8f729fec6ef90dd` (published by Saleor's `publish-containers.yml` workflow)
- **API:** GraphQL over HTTP at `/graphql/`
- **Contract:** `commerce-bench/1` (see `docs/ADAPTER-CONTRACT.md`)

The Saleor image is pinned by tag and digest
(`ghcr.io/saleor/saleor@sha256:a2f90b113def5db1ed204ddee93dca4a8cbe2b42a15d80f5f8f729fec6ef90dd`),
resolved from `ghcr.io` at integration time. PostgreSQL and Redis are pinned by
tag **and** digest in `compose.yml`.

## Stack topology

```
bench-saleor cgroup (4 vCPU, 4 GiB, no swap)
├── api        ghcr.io/saleor/saleor:3.23.55@sha256:a2f90b...   uvicorn, 2 workers (vendor default)
├── worker     same image                     celery worker
├── scheduler  same image                     celery beat (required by Saleor)
├── db         postgres:17.12-alpine
├── redis      redis:8-alpine                cache + celery broker
└── (shared nginx edge proxy overlay: 256 MiB in the same cgroup)
```

No search service is required: Saleor 3.23 performs product search with
PostgreSQL full-text search. The optional Algolia Search App is not deployed.

Memory budget (from `compose.yml`): 1408 + 768 + 320 + 1024 + 256 + nginx 256
= **4032 MiB** inside the 4 GiB (4096 MiB) cgroup, with
`memswap_limit == mem_limit` so the stack cannot swap. The parent cgroup, not
per-container limits, is the fairness boundary. No per-service `pids_limit` is
set (same as the peer stacks).

## Deploy

Prerequisites: Docker + Compose, Node >= 20, `psql`/`pg_dump`/`pg_restore` and
`redis-cli` on the adapter host (for fixtures and invariants).

```bash
cd adapters/saleor
cp .env.example .env          # fill secrets locally; never commit .env

# The runner creates and limits the parent cgroup referenced by cgroup_parent
# (bench-saleor: 4 vCPU, 4 GiB, no swap; see docs/RUNNER.md) before deploy.

docker compose up -d db redis
docker compose run --rm api python3 manage.py migrate
docker compose up -d
```

The API listens on `SALEOR_API_PORT` (default 8000). PostgreSQL and Redis are
published on loopback only for fixtures and invariant probes; the load
generator talks to the API port.

## Seed, snapshot, reset

**The verified snapshot at `fixtures/.snapshot` is the source of truth.** It
contains `saleor.dump`, `media.tgz`, `snapshot.json` and `SHA256SUMS`. Restoring
it takes minutes; re-seeding 10k product media rows takes hours, so the reset
path never re-seeds and never regenerates media. The snapshot metadata records
the dataset hash/counts/seed, dataset.yaml spec hash and profile; reset fails
loudly if the configured dataset/spec/profile differs. The pre-existing local
snapshot predates dataset.yaml v2 (INR/19.99-24.99/1-based identities/shared
media), so it must be rebuilt with `BENCH_FORCE_SEED=1 fixtures/seed.sh` +
`fixtures/snapshot.sh` before a live run; reset will refuse it until then. Its
`snapshot.json` is generated metadata and still carries the audit host's
`/home/broskey/...` dataset path; it is deliberately not hand-edited (and its
checksum is not hand-edited either) - rebuilding the snapshot through
`snapshot-meta.js build` is the only correct fix.

```bash
# If the run uses the tuned override, export the same compose invocation:
#   export COMPOSE="docker compose -f compose.yml -f compose.tuned.yml"
fixtures/reset.sh      # verify metadata+checksums, restore DB + media, flush Redis
```

`fixtures/reset.sh`:
- refuses to run without `snapshot.json`, `saleor.dump`, `media.tgz` and
  `SHA256SUMS`;
- validates `snapshot.json` against the configured dataset (counts + fixed
  seed + hash) and profile (`shared`/matching run profile), then verifies
  `SHA256SUMS` before any destructive step;
- restores the PostgreSQL custom-format dump, runs
  `sanitize-seed-state.sql` (removes payment rows only for orders that are not
  seeded historical orders, identified by `external_reference ORD-2024-*`, and
  resets charge state only on those; seeded payment evidence is never erased),
  runs `ANALYZE`,
  restores the media tarball **inside the app container** (no host-side
  destructive fallback: if docker/compose is unavailable the reset fails) and
  flushes Redis;
- stops `api/worker/scheduler` during the restore by default
  (`BENCH_STOP_SERVICES=0` to disable).

`fixtures/seed.sh` is only for building a snapshot. It refuses to run when a
snapshot already exists unless `BENCH_FORCE_SEED=1` is set. It is idempotent by
natural keys (product slug, customer email, shipping method name, voucher code),
records the dataset hash/counts in channel metadata, creates 64 staff
identities, and writes a handle manifest with the customer/product pools, the
manifest AddressInput and the staff identity evidence. Historical orders are
created with `stockUpdatePolicy=SKIP`, one line qty 1, UNFULFILLED state
(Saleor rejects FULFILLED without fulfillment objects, which are not seeded),
externalReference `ORD-2024-{index:08X}`, total 68.99 INR and no payment rows
(declared normalisation gap), and are skipped when the first historical order
exists.

`fixtures/snapshot.sh` sanitizes non-seed payment state, freezes the current
state (`pg_dump` custom format + media tarball + `snapshot.json` metadata +
checksums). Run it only after a deliberate re-seed. A clean snapshot has 50000
orders, 0 paid_at, 0 gateway ids and 0 transaction events.

Media cardinality: the seeder uploads the canonical `media/bench-product.png`
once and attaches the returned URL to the remaining products with
`productMediaCreate(mediaUrl: ...)`, so the catalogue has N logical media rows
over one stored physical file like the peers. The pre-existing snapshot
predates this change and must be rebuilt (`BENCH_FORCE_SEED=1` + `snapshot.sh`)
before a media-sensitive run; no media workload is enabled in `matrix.yaml`.

The deadlock counter in `pg_stat_database` is **not** reset by a restore;
the runner must record a baseline and report the per-step delta (see
`invariants.sql`).

## Adapter CLI

```bash
node adapter.js ping          # init: probe shop + channel
node adapter.js capabilities  # print capabilities.json
node adapter.js seed          # dataset only (seed.sh wraps this)
node adapter.js invariants    # run invariants.sql via psql
node adapter.js snapshot      # wrapper for fixtures/snapshot.sh
node adapter.js reset         # wrapper for fixtures/reset.sh
```

The module exports the contract operations both flat and under `operations`:
`init, seed, reset, login, logout, catalogList, productDetail, search, cartAdd,
cartUpdate, cartRemove, couponApply, checkout, pay, orderRead, adminRead,
adminMutate, adminBulkPrice, adminBulkStock, adminOrdersPage, adminExportCsv,
invariants`, plus `register, forgotPassword, refresh, snapshot`.

Every HTTP call is tagged `{platform, family, operation, route, step}` through
`ctx.tag()` / `ctx.tags.add()` and the `x-commerce-bench-tags` header
(base64url JSON). `ctx.family` overrides the workload family (e.g.
`checkout_hot`), while setup traffic keeps `family: setup`.

## Authentication

- `tokenCreate(email, password)` returns a JWT access token (5 min default) and
  a refresh token (30 days).
- Measured `login` is exactly **one attempt**: there is no login retry/backoff
  inside the auth family. Setup/seed traffic keeps setup-only retries, and
  setup traffic may proactively rotate an expiring token with `tokenRefresh`
  (tagged as auth work).
- Workload operations never silently refresh on 401 and never replay a request:
  `refresh` is an explicit operation (`tokenRefresh`, tagged as auth work). A
  401/UNAUTHENTICATED error surfaces to the caller; non-idempotent mutations
  are never auto-replayed.
- `logout` discards the caller's local tokens only and returns
  `revoked:false`. It **never calls `tokensDeactivateAll`**, because that
  revokes every JWT token of the user (all VUs sharing an admin identity would
  lose access). Saleor has no per-session revocation (declared `partial`).
- Per-VU staff identities (`bench-staff-0001..0064`) are seeded and accepted by
  `adminRead`/`adminMutate` (`staff` arg or `ctx.staffIdentity`); without one
  the configured single admin account is used (declared limitation).

## Cart and checkout mapping

Saleor has no cart separate from checkout; the session's checkout is the cart.

| Benchmark op | Saleor |
|---|---|
| `cartAdd` | `checkoutCreate` (first call) + `checkoutCustomerAttach` + `checkoutLinesAdd` |
| `cartUpdate` | `checkoutLinesUpdate` (quantity <= 0 -> `checkoutLinesDelete`) |
| `cartRemove` | `checkoutLinesDelete` |
| `couponApply` | `checkoutAddPromoCode` |
| `checkout` | email + shipping/billing address + delivery method + `checkoutComplete` (returns orderId/orderNumber/chargeStatus/paymentMethod/paymentState/paymentCaptured:false) |
| `pay` | COD -> `captured:false` + `naReason offline_cash_on_delivery` + no transaction; prepaid -> mock gateway intent/confirm, recorded through `transactionCreate`, `captured:true` only when both the gateway confirmed and Saleor stored the charge |
| `orderRead` | `order(id)` |

`productId` resolves to the canonical first variant (or explicit `variantIndex`),
identical to Medusa; there is no per-session round-robin. An unknown product or
variant index is a typed expected negative. `addressId` is resolved from
`me.addresses` (customer session) or `customer(id)` (admin session with
`ctx.addressOwnerId`); an explicit addressId must be one of the customer's
addresses or the documented shared manifest address handle
(`ctx.addresses[handle]`), otherwise it is `ADDRESS_NOT_FOUND`. A guest has no
address book: it must pass the manifest address handle (`ctx.addresses`), and
there is no synthetic guest AddressInput; a missing or unknown addressId is
`ADDRESS_NOT_FOUND`. Guest contact email
is an explicit caller-supplied `ctx.state.guestEmail` or a documented synthetic
per-session `bench-guest-<uuid>@bench.invalid` (never a shared customer
identity). Guest `orderRead` is a declared gap.

The benchmark channel is created with `orderSettings.allowUnpaidOrders=true`,
so `checkout` creates the unpaid order and the payment step is separate
(`checkout` -> `pay(orderId)` -> `orderRead`). Saleor's native storefront flow
would charge the checkout first; that difference is declared here rather than
hidden. COD is an unpaid order with no charge and no transaction.

## Payment semantics

Saleor 3.23 has no built-in sandbox gateway: payment providers are apps and
`transactionCreate` needs an app/staff token with `HANDLE_PAYMENTS`. This adapter
wires the shared mock gateway (`docs/GATEWAY-CONTRACT.md`) as a documented
adapter-mediated fallback: it creates and confirms the intent, then records the
reference through `transactionCreate` with the benchmark admin/staff token
(`socket.json` `payment.fallback`). Money is reported captured only when the
gateway confirmed **and** Saleor stored the charged transaction.

- **COD**: supported. Checkout creates the unpaid order
  (`charge_status=none`, `paymentState=cash_on_delivery_pending`); `pay`
  returns `captured:false`, `verified` honestly (true when a customer session
  could read the order, false for a guest with no order token),
  `naReason: offline_cash_on_delivery`, and **never creates a transaction**.
- **Prepaid**: `pay` reads the order, runs `POST /v1/intents` +
  `/confirm` with a deterministic idempotency key, records the capture, and
  reads the order back. A lost confirm response is reconciled by reading the
  intent back; the confirm is **never retried** (no double charge). If Saleor
  cannot record a gateway capture, the adapter refunds best-effort and fails
  loudly (`PAYMENT_RECONCILIATION_REQUIRED`). An already-captured order is
  reported `captured:true, alreadyCaptured:true, replayed:true` without calling
  the gateway again.
- **Fault scenarios: supported** for prepaid confirms (deterministic 3%:
  `http_500`, `timeout_504`, `delayed_duplicate`). There is no inbound Saleor
  webhook receiver, so webhook recovery is N/A with a reason.

## Invariants

`invariants.sql` returns **named** `metric|value` rows mapped to the verdict
schema:

| Metric | Probe |
|---|---|
| `negative_stock` | `warehouse_stock.quantity < 0` (and negative allocation/reservation rows) |
| `oversold_orders` | distinct non-cancelled orders/active checkouts holding stock on an oversold stock row (live allocation + active reservation per stock row) |
| `oversold_units` | summed physical excess held over stock per stock row |
| `duplicate_captures` | surplus charged transaction items per order and per PSP reference |
| `coupon_reuse` | distinct non-cancelled, non-draft, non-expired orders redeeming a voucher beyond `usage_limit` (single-use = 1); METHODOLOGY's coupon over-burn check |
| `orphan_reservations` | active `warehouse_reservation` rows whose checkout line no longer exists |
| `ledger_mismatch` | `warehouse_stock.quantity_allocated` differs from the allocation ledger sum |
| `webhook_recovery` | `N/A` + reason: no inbound Saleor webhook receiver; the gateway ledger is outside PostgreSQL |
| `deadlocks` | `pg_stat_database.deadlocks` for the benchmark DB (cumulative; runner must report a baseline delta) |
| `paid_without_capture` | order charge_status claims money but no charged transaction/legacy payment exists |
| `refund_exceeding_capture` | per order, refunded value > charged value |
| `negative_net_paid` | per order, charged minus refunded is negative |
| `payment_reference_reused` | one PSP reference charged against several orders |
| `pending_payments_older_than_bound` | unpaid order older than 2 h that still has a transaction |
| `duplicate_cart_lines` | diagnostic: one line per (checkout, variant) is expected |

The verdict schema consumes the five canonical named counters; a missing
canonical row raises `INVARIANT_RESULT_INCOMPLETE` instead of being coerced to
0. The payment/order-state counters are reported alongside them. An invariant
is never weakened to make a run pass. `deadlocks` is cumulative for the
PostgreSQL instance lifetime and is not reset by a snapshot restore: the runner
must take a baseline and report the per-step delta (or restart the DB).

Table names are Saleor's Django defaults; they are documented at the top of
`invariants.sql`. The adapter runs the file through `ctx.sql()` when the
harness provides it, otherwise through `psql` using `SALEOR_DATABASE_URL`
(parsed into `PG*` environment variables, so the password never appears in
argv).

Correctness races from `docs/FAIRNESS.md` map as follows: stock races are
covered by `oversold_orders`/`negative_stock`; single-use coupons by
`coupon_reuse`; duplicate captures by `duplicate_captures`; concurrent cart
mutations by Saleor's checkout line matching (one line per variant by default,
`forceNewLine` is not used).

## Known semantic gaps

- No cart entity separate from checkout.
- Guest cart/checkout works (per-VU anonymous session), but guest `orderRead`
  is a gap: Saleor's `order(id)` needs an authenticated owner or staff, and a
  guest has no order token. Guest COD `pay` accordingly reports
  `verified:false`.
- No per-session JWT revocation (`logout` is `partial`; it never calls
  `tokensDeactivateAll`).
- No customer-callable payment capture: the adapter-mediated mock-gateway fallback records captures with the benchmark admin/staff token (documented in `socket.json`); COD is honest N/A with `captured:false`. There is no inbound webhook receiver, so webhook recovery is N/A.
- Duplicate-capture protection is a payment-app responsibility.
- `order.refund` is a capability gap (needs a payment app; no legacy Payment).
- Password-reset email is asynchronous (Celery) and not readable in-band;
  `EMAIL_URL=console://` keeps it local (`forgotPassword` is `partial`).
- `register` creates an unconfirmed user with no session; confirmation mail is
  asynchronous (`register` is `partial`).
- 64 staff identities are seeded and published as `staffIdentities`; no
  `staffPool` shape is emitted because Saleor has no TOTP and the harness
  validator requires a `totpSecret` (no fake secret). Admin-auth is excluded
  from comparative scoring until the harness supports optional TOTP.
- GraphQL-only API: the `fuzz` family is `partial` (no REST surface).
- Discount model: vouchers are seeded through `voucherCreate`; Saleor also has
  the newer promotions system, which is not used here.

## Tests

```bash
node --test adapters/saleor/*.test.js     # from the repo root
(cd harness && npm test)                 # shared harness contract
```

The adapter tests use a tiny local GraphQL HTTP server: no Saleor stack and no
load. They cover the capability manifest, session/JWT refresh, catalogue,
cart/checkout (including COD), mock-gateway prepaid capture and fault
reconciliation, admin operations, logout scope, no hidden replay, unknown-id
negatives, staff pool, seed/reset hooks, dataset/snapshot metadata and oracle
SQL render/invariants.

## Exact recipe for the later one-at-a-time run

One platform stack at a time. The runner owns cgroups, Nginx, k6 and the
generator; never run two bench stacks in parallel.

```bash
cd /home/boredompeaks/commerce-bench

# 0. One-time config (never commit .env).
cp adapters/saleor/.env.example adapters/saleor/.env   # fill secrets locally

# 1. Deploy the Saleor stack (the runner verifies bench.slice / benchgen.slice,
#    refuses if another bench stack or k6 is running, and adds the shared Nginx).
runner/bench.sh up saleor --profile tuned --no-build
runner/bench.sh status saleor

# 2. Restore the verified snapshot between runs (NEVER seed: rebuilding it takes hours).
runner/bench.sh dataset saleor reset
#    Equivalent direct check/restore:
#    (cd adapters/saleor/fixtures/.snapshot && sha256sum -c SHA256SUMS)
#    adapters/saleor/fixtures/reset.sh

# 3. Static/unit validation (no stack, no load).
node --check adapters/saleor/adapter.js
node --test adapters/saleor/*.test.js
(cd harness && npm test)
node harness/cli/validate-handles.js adapters/saleor/fixtures/handles.json

# 4. Plan and run one step at a time (choose the profile; the plan is sequential).
runner/bench.sh plan --platform saleor --run-profile correctness --out results/saleor-plan.json
runner/bench.sh run --plan results/saleor-plan.json \
  --k6-script harness/k6/journey.js --dry-run
runner/bench.sh run --plan results/saleor-plan.json \
  --k6-script harness/k6/journey.js

# 5. Tear down before the next platform.
runner/bench.sh down saleor
```

For a run that needs per-VU client IPs (journey/combined), export
`BENCH_SIMULATE_CLIENT_IPS=1` before `up`/`run`: the runner then sets
`BENCH_TRUST_CLIENT_XFF=1` and each VU gets its own XFF address. Set
`BENCH_THROTTLES=off` to layer `compose.throttle-off.yml`.

## Files

```
adapter.js          contract operations, GraphQL client, seeding, invariants, CLI
adapter.test.js     unit tests against a tiny local GraphQL server (no stack)
capabilities.json   per-operation status and reasons
oracles.json        proposed runner oracle mapping (+ unsupported reasons)
PARITY.md           operation/oracle/identity/payment/throttle evidence
compose.yml         pinned stack, cgroup_parent: ${BENCH_CGROUP_PARENT:-bench.slice}, 4 GiB budget
compose.tuned.yml   tuned profile overlay (see tuning.md)
compose.throttle-off.yml  benchmark-only query-cost/XFF overlay
.env.example        configuration names and non-secret defaults
fixtures/common.sh  shared fixture helpers (env, compose, PG* parsing)
fixtures/seed.sh    migrations, admin, dataset, customer passwords (snapshot build only)
fixtures/handles.sh rebuild fixtures/handles.json from the live database (read-only)
fixtures/reset.sh   checksum verify + snapshot restore + handles rebuild + Redis flush
fixtures/snapshot.sh pg_dump + media archive + checksums
invariants.sql      canonical correctness probes
tuning.md           oob vs tuned changes and effort log (not an equality claim)
```

Generated state (`fixtures/.snapshot`, `runtime/media`, `.env`) is local and
must not be committed. All fixture identities are synthetic
(`@example.invalid`), there are no real payment, email or carrier integrations,
and telemetry is disabled.

## Handle manifest

`fixtures/handles.sh` writes `fixtures/handles.json` (mode 0600) by resolving the
handles from the live database through read-only Admin GraphQL lookups. Both
`fixtures/seed.sh` and `fixtures/reset.sh` call it: a snapshot restores rows
only, so a restore must rebuild the manifest instead of trusting a stale file.
It fails loudly when a canonical handle (product, customer, address, shipping
method, coupon or order) is missing.
Canonical `bench-product-00001` maps to Saleor's first product (slug
`bench-product-00001`, 1-based per dataset.yaml v2); the single-use coupon is
`BENCH-ONCE-01` (percentage: `BENCH-PCT10-01`). Legacy handles `BENCH-ONCE`,
`BENCH-PCT10` and `BENCH-FIXED100` resolve to the first coupon of their group.
Order and address handles are the GraphQL ids of the seeded rows; the shipping
handle is the method name (`Bench Standard`), because checkout offers
`ShippingMethod:<pk>` ids while the zone lookup returns
`ShippingMethodType:<pk>` and only the name selects the right method on both.

- **customerPool: 512 entries** (`email` + GraphQL user id), configurable with
  `SALEOR_CUSTOMER_POOL_SIZE` (alias `BENCH_CUSTOMER_POOL_SIZE`). VU `n` logs in
  as `customerPool[n-1]`, deterministically and without cross-VU reuse, so
  concurrent VUs never share a checkout or order. The pool is the seeded
  `bench-customer-*` users looked up by email: on a restored snapshot they
  already exist, so the pool is derived from the database rather than creating
  new users. `fixtures/seed.sh` assigns the shared `SALEOR_CUSTOMER_PASSWORD`
  to every account (the Admin API has no password field).
- **productPool: 1000 entries** (`{id, slug}`), configurable with
  `BENCH_PRODUCT_POOL_SIZE` and bounded by the seeded catalogue. The harness
  resolves each entry to its product id for per-session Zipf selection, so the
  top-1 SKU share is not degenerate. The pool is the first N seeded products
  (`bench-product-00001`...), deduped by id; `product`/`hotProduct` are kept.
  It is derived from the snapshot, never created, and never touches media.
- **VU ceiling: 512** for VUs that need a unique customer identity. The
  benchmark caps runs at 300 VUs, so the default leaves headroom; the real
  ceiling is the 5000 seeded customers. Beyond the pool the harness assigns no
  identity instead of reusing another VU's account.
- The manifest is written as compact JSON and `writeHandleManifest` refuses to
  write more than **128 KiB** (the exec/env boundary limit). With the snapshot's
  512 customers + 1000 products + 64 staff identities + manifest AddressInput
  it is about 100 KB; lower `SALEOR_CUSTOMER_POOL_SIZE` or
  `BENCH_PRODUCT_POOL_SIZE` if a future dataset grows it.
- **staffIdentities: 64.** `fixtures/seed.sh` creates 64 staff users
  `bench-staff-0001..0064@example.invalid` (email+password, `SALEOR_STAFF_PASSWORD`
  or the admin password; Django shell sets the password) and the manifest
  publishes them as `staffIdentities` evidence. No `staffPool` shape is emitted:
  Saleor has no TOTP/2FA and the generic manifest validator requires a non-empty
  `totpSecret` for every entry; no TOTP secret is fabricated. `adminRead` /
  `adminMutate` accept a supplied staff identity and cache a per-VU login;
  without one they share `SALEOR_ADMIN_EMAIL`/`SALEOR_ADMIN_PASSWORD`. Admin-auth
  and the staff pool are excluded from comparative scoring until the harness
  supports optional TOTP. The admin identity is never taken from the customer
  pool.

## Client IP and throttles

Saleor 3.23 has no DRF-style scoped throttle table. Its app-level limits are:

- **Login-failure backoff** (`saleor/account/throttling.py`): per client IP and
  per (IP, user), 1 s..1 h, counters expire after 2 h; a successful login clears
  them. There is no environment switch (the delays are code constants).
- **GraphQL query cost** (`GRAPHQL_QUERY_MAX_COMPLEXITY`, default 50000): a
  validation ceiling, not a request rate limit.

`X-Forwarded-For` is honored: `get_client_ip()` reads it directly. The runner
installs the per-VU header when `BENCH_SIMULATE_CLIENT_IPS=1` and sets
`BENCH_TRUST_CLIENT_XFF=1` so the shared Nginx preserves it; in every other
profile Nginx overwrites it with `$remote_addr`. Throttle state lives in Redis,
and `fixtures/reset.sh` flushes it between runs.

`compose.throttle-off.yml` (layered by the runner when `BENCH_THROTTLES=off`)
raises the query-cost ceiling (never to 0) and aligns the logging filter with
the forwarded address. It documents that the login backoff cannot be disabled
by configuration; per-VU IPs are the correct isolation.

## Payment semantics

The adapter calls the shared mock gateway and records the capture in Saleor
through `transactionCreate` with the benchmark admin/staff token (documented
adapter-mediated fallback; see `socket.json` `payment.fallback`). It never
reports captured state the gateway or Saleor did not produce.

| Step | Saleor |
|---|---|
| intent | checkout creates the unpaid order (`allowUnpaidOrders=true`); `pay` creates a gateway intent for the order total |
| authorize | none separate: the gateway confirm is the charge |
| capture | mock gateway confirm, then `transactionCreate` stores the charged TransactionItem; `captured:true` only when both succeeded |
| verify | `pay` re-reads the order and reports the real `chargeStatus`; an already-captured order is reported `captured:true, alreadyCaptured:true, replayed:true` |

COD is an offline payment: `checkout` creates the unpaid order
(`charge_status=none`, `paymentState=cash_on_delivery_pending`); `pay` returns
`captured:false`, `naReason:'offline_cash_on_delivery'`, verifies the order with the
customer session when available (guest: `verified:false` because there is no
order token), and never creates a transaction.

**Payment fault scenarios: supported** for prepaid confirms (deterministic 3%
gateway faults). A lost confirm response is reconciled by reading the intent
back; the confirm is never retried. There is no inbound Saleor webhook receiver,
so webhook recovery is N/A with a reason. Duplicate-capture races are still
measured by the `duplicate_captures` invariant.

## COD, returns, shipping and admin journeys

- **COD** is supported: `checkout` accepts `payment_method: cod` and creates the
  unpaid order (`allowUnpaidOrders=true`); `pay` returns `captured:false` with
  `naReason offline_cash_on_delivery` and creates no transaction. `prepaid` creates the
  same unpaid order; `pay` then runs the mock gateway and records the capture.
  Other values are a typed capability gap.
- **Returns/refunds**: `adminMutate order.refund` is an explicit capability gap.
  It needs a payment app that can execute a refund against the captured
  TransactionItem; `transactionRequestAction` only records a request, and the
  legacy `orderRefund` mutation only handles `Payment` rows that the
  Transactions path never creates.
- **Fulfillment**: `adminMutate order.fulfill` calls `orderFulfill` with the
  order's `quantityToFulfill` lines; an explicit `input.warehouseId` is required
  (there is no first-warehouse substitution).
- **Shipping**: `adminRead shippingZones` reads them; there is no shipping
  mutation action (declare a gap rather than fake success).
- **Admin**: `adminRead` supports products, orders, customers, vouchers,
  checkouts, channels, warehouses, shippingZones, productTypes, dashboard and
  auditLog. `auditLog` maps to Saleor's `homepageEvents` order-activity feed
  because 3.23 has no security audit-log query (declared partial in
  capabilities.json). `adminMutate` is declared partial; `order.refund` is the
  explicit gap.
