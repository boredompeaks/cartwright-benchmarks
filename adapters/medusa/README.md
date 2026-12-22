# Medusa adapter

Maps the commerce-bench operations onto **Medusa v2** through the Store API,
Admin API and Auth API. The adapter is plain JavaScript (ESM) and has no Medusa
imports; it only speaks HTTP.

```
adapters/medusa/
  adapter.js                  contract operations + tagged HTTP layer
  adapter.test.js             unit tests against a local HTTP server
  package.json                type: module (adapter is ESM) + test script
  socket.json                 adapter socket manifest (pins, tiers, payment, seed, gaps)
  capabilities.json           supported / partial / N/A per operation
  compose.yml                 pinned API, worker, PostgreSQL, Redis stack
  compose.tier-a.yml           explicit 2 vCPU / 4 GiB memory split
  compose.tier-b.yml           explicit 4 vCPU / 8 GiB memory split
  compose.tuned.yml           tuned profile overlay (never trades durability)
  .env.example                non-secret configuration names
  invariants.sql              negative stock, oversell, duplicate capture, coupon reuse,
                              paid-without-capture, over-refund, net-paid, stuck capture
  tuning.md                   oob vs tuned, per-platform effort log (not an equality claim)
  fixtures/
    seed.sh                   canonical dataset load + 64 staff identities
    handles.sh                derive productPool/customerPool + staff identities + cart address
    handles-build.js          pure manifest builder + 128 KiB budget (unit-tested)
    snapshot.sh               DB + uploads snapshot + snapshot.json metadata
    snapshot-meta.js          snapshot dataset/profile metadata build+validate
    reset.sh                  fail-fast snapshot restore (never re-seeds)
    medusa-app/               pinned Medusa application shell (npm ci lockfile build)
```

## Version pinning

| Component | Pin | Source |
|---|---|---|
| Medusa (`@medusajs/medusa`, `framework`, `cli`) | **2.24.3** | https://registry.npmjs.org/@medusajs/medusa/latest (resolved 2026-12-17) |
| Node runtime | `node:22-bookworm-slim@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070` | https://hub.docker.com/v2/repositories/library/node/tags/22-bookworm-slim |
| PostgreSQL | `postgres:17.12-alpine@sha256:69bacad2d537e24ac7f3e54cf875c3f0c2e8a985a40db3f63d27ab777748cd67` | local image set on this host (same pin as the Cartwright adapter) |
| Redis | `redis:8-alpine@sha256:7c001f908c1ff6b7cb87fabf75dce17abea4de0f4a4a1e26d94a43a7c2a4ddb2` | local image set on this host (same pin as the Cartwright adapter) |

`MEDUSA_VERSION` is also a compose build arg. The Dockerfile fails the build if
it disagrees with `fixtures/medusa-app/package.json`. There is no official
prebuilt Medusa application image: Medusa is an application you build, so the
API/worker images are built from the pinned npm packages on the pinned Node
base.

PostgreSQL is pinned to 17 (the peer parity pin). The old 16 data volume is not
upgraded in place: recreate `postgres_data` before the first 17 start.

Deployment topology is Medusa's documented production shape: PostgreSQL,
Redis, and the application in **server** and **worker** modes
(https://docs.medusajs.com/learn/deployment/general).

## Isolation and sizing

- Every service sets `cgroup_parent: ${BENCH_CGROUP_PARENT:-bench.slice}`, so a
  direct `docker compose up` also targets the real SUT slice (and fails clearly
  if `bench.slice` does not exist). The runner enforces 4 vCPU / 4 GiB / no swap
  on that parent (`docs/RUNNER.md`).
- Tier A per-service memory limits: PostgreSQL 1024 MiB, Redis 256 MiB, API
  1280 MiB, worker 1024 MiB = **3584 MiB**. The shared Nginx edge proxy overlay
  lives in the same SUT cgroup with 256 MiB, so the stack is **3840 MiB** inside
  the 4096 MiB parent: 256 MiB headroom. `compose.tier-a.yml` makes this split
  explicit; `compose.tier-b.yml` raises it to PostgreSQL 2048 + Redis 512 + API
  3072 + worker 1536 = **7168 MiB** (+256 MiB Nginx = 7424 MiB of 8192 MiB) for
  Tier B. No per-service `pids_limit` is set (same as the peer stacks); the
  cgroup is the single resource boundary.
- The load generator must run in a separate cgroup.

## Deploy

```bash
cd adapters/medusa
cp .env.example .env          # fill every __SET_AT_INTEGRATION__ value
docker compose build
docker compose up -d
docker compose ps
curl -fsS http://localhost:9000/health
```

No secrets are stored in this repository. `.env` is gitignored.

## Seed, snapshot, reset

```bash
cd adapters/medusa
./fixtures/seed.sh           # migrate + admin user + canonical dataset
./fixtures/snapshot.sh       # quiesced DB + uploads snapshot
./fixtures/reset.sh          # restore snapshot between measured runs
```

`reset.sh` is **snapshot-only and fail-fast**: it validates
`fixtures/.snapshots/$BENCH_SEED_ID/snapshot.json` (dataset hash, counts, fixed
seed, profile `shared`/matching run profile) and `SHA256SUMS`, then recreates
the DB, restores the dump, `ANALYZE`s, flushes Redis, restores uploads from the
snapshot and derives the identity pool from the restored rows. A missing
snapshot, missing metadata or dataset/spec/profile mismatch aborts before any
database change; it **never falls back to a re-seed**. The pre-existing local
snapshot predates dataset.yaml v2 (INR/19.99-24.99/1-based identities/shared
media) and carries the v0 spec hash, so rebuild it with `fixtures/seed.sh` +
`fixtures/snapshot.sh` before a live run; reset refuses it until then. It never regenerates
media and never creates users.

`seed.sh` creates the admin user and the canonical 64 staff identities
(`bench-staff-0001..0064`, `BENCH_STAFF_PASSWORD` falling back to
`BENCH_ADMIN_PASSWORD`), prints a redacted summary and writes
`fixtures/.seed.json` (mode 600) with the publishable key, region, sales
channel, stock location, shipping option ids, payment provider id, dataset
hash/counts. `FORCE_SEED=1 ./fixtures/seed.sh` re-runs the seed (the script is
idempotent by store metadata `bench_seed_id`).

Seed contents follow the canonical `dataset.yaml` mounted at
`/bench/dataset.yaml` (`BENCH_DATASET_FILE` may point at another copy; a
missing file is a hard error) plus `BENCH_*` overrides (same names as every
adapter): 50 categories, 2,000 products × 5 variants, 200 hot
SKUs, 5,000 login-capable customers × 2 addresses, 102 promotions (100 active:
10 single-use `BENCH-ONCE-01..10`, 80 `BENCH-PCT10-01..80`, 10
`BENCH-FIXED100-01..10`; 2 expired `BENCH-EXPIRED-1/2`), 50,000 historical
orders, 3 shipping options, 1 canonical product image uploaded once and reused
by every product, 64 staff identities, `seed=42`. Emails are
`*@example.invalid` (`bench-customer-00001@example.invalid` for customers,
1-based matching Saleor); the mock-gateway payment provider is used when
registered; no notification leaves the local provider.

## Identity pools

`fixtures/handles.sh` reads the rows already in the database (after seed or
snapshot restore) and writes them into `fixtures/handles.json` (mode 600):

- `productPool`: up to `BENCH_PRODUCT_POOL_SIZE` (default 1000) compact
  `{id, slug}` entries from the existing catalogue rows, deduped, with the
  canonical `product`/`hotProduct` kept first. The harness uses it for Zipf
  per-session product selection; without it every session hits the same SKU.
  No product is ever created and no media is regenerated.
- `customerPool`: one `{email, id}` per login-capable customer, default cap
  `BENCH_CUSTOMER_POOL_SIZE=512`. The harness assigns one identity per VU
  (`harness/src/session.js`), so the pool size is the VU ceiling for
  customer-isolated sessions; VUs past the end get no identity (a typed login
  gap) rather than a shared account.
- `staffIdentities`: **64 canonical** (`bench-staff-0001..0064@example.invalid`),
  seeded by `fixtures/seed.sh` and read from the `"user"` table by `handles.sh`.
  `staffPool: []` stays empty because Medusa admin auth is email+password and
  no TOTP provider exists; the Cartwright `{username, totpSecret}` shape has no
  honest mapping and no TOTP secret is fabricated. `adminRead`/`adminMutate`
  accept a supplied staff identity (cached per-VU login) else share the single
  admin identity from `.env`; admin-auth/staff pool are declared and excluded
  from comparative scoring until the harness supports optional TOTP.
- the `address` handle also carries the full address object, so guest checkout
  (no customer session) can still set a cart address.

The serialized manifest must fit the 128 KiB exec limit shared with
`BENCH_HANDLES_JSON` (`BENCH_HANDLE_MANIFEST_MAX_BYTES=131072`). The product pool
is filled first; the customer pool is reduced to fit (512 already fits, so the
default is not reduced). The shared customer password is
`BENCH_CUSTOMER_PASSWORD`; it is never written to the manifest.

## Adapter context

`adapter.js` reads everything from `ctx`:

| Key | Purpose |
|---|---|
| `ctx.baseUrl` | Medusa API origin, e.g. `http://localhost:9000` |
| `ctx.publishableKey` | `x-publishable-api-key` for Store API |
| `ctx.regionId`, `ctx.salesChannelId` | cart/region defaults |
| `ctx.adminEmail`, `ctx.adminPassword` | Admin API JWT (lazily fetched) |
| `ctx.paymentProviderId` | default `pp_mock-gateway_gateway` (seed-provided value wins) |
| `ctx.paymentSeamToken` | token for the benchmark capture route (`BENCH_PAYMENT_SEAM_TOKEN`) |
| `ctx.searchIndex` | `true` to use `POST /store/search` instead of product query |
| `ctx.recordRequest(record)` | receives every tagged request record |
| `ctx.runFixture`, `ctx.execFile` | used by `seed()` / `reset()` |
| `ctx.runSql`, `ctx.db.query`, `ctx.execFile` | used by `invariants()` |
| `ctx.customerEmail`, `ctx.customerPassword`, `ctx.cartId` | optional defaults |
| `ctx.addresses` | address objects by handle (from the handle manifest) |
| `ctx.state` | per-VU driver state (`cartId`, `lineId`, `orderId`, `paymentMethod`) |
| `ctx.requestHeaders` | extra headers merged into every request (auth still wins) |

A login session is `{ type, token, email, customerId, cartId, lineId, orderId }`.
Cart state is stored on the mutable session object.

## API mapping

| Operation | Medusa route(s) |
|---|---|
| `login` (customer) | `POST /auth/customer/emailpass`, `GET /store/customers/me` |
| `login` (admin) | `POST /auth/user/emailpass` |
| `refresh` | `POST /auth/customer/emailpass` or `POST /auth/user/emailpass` (re-authentication) |
| `register` | `POST /auth/customer/emailpass/register`, `POST /store/customers` |
| `forgotPassword` | N/A (no in-band reset token) |
| `catalogList` | `GET /store/products` |
| `productDetail` | `GET /store/products/{id}` |
| `search` | `GET /store/products?q=` (or `POST /store/search` when enabled) |
| `cartAdd` | `POST /store/carts`, `POST /store/carts/{id}/line-items` |
| `cartUpdate` / `cartRemove` | `POST` / `DELETE /store/carts/{id}/line-items/{line_id}` |
| `couponApply` | `POST /store/carts/{id}/promotions` |
| `checkout` | `POST /store/carts/{id}` → shipping method → `POST /store/payment-collections` → payment session → `POST /store/carts/{id}/complete` |
| `pay` | customer/storefront only: `GET /store/orders/{id}`; COD returns `captured:false` + `naReason offline_cash_on_delivery`; prepaid captures through the benchmark order/payment seam (the Store API never exposes a payment id) and reports `captured:true` only with capture evidence (admin capture is never used) |
| `orderRead` | `GET /store/orders/{id}` (signed-in customer); guest is a typed gap |
| `adminRead` | `GET /admin/{resource}[/{id}]` |
| `adminMutate` | allow-listed admin routes, plus composite `order.refund` and `order.fulfill` |

Every request emits one record with `platform`, `family`, `operation`, `route`,
`step`, `method`, `status`, `duration_ms`.

## Auth model

- **Store API**: publishable key header `x-publishable-api-key`; customer
  authentication is a bearer JWT from `/auth/customer/emailpass`.
- **Admin API**: bearer JWT from `/auth/user/emailpass` (a cookie session is
  also supported by Medusa, but the adapter uses JWT).
- **Logout**: JWT bearer tokens are stateless, so logout only discards the
  token locally. Declared `partial`.
- **Refresh**: this stack issues no refresh token, so `refresh` re-authenticates
  with the session email and the shared fixture password and replaces the
  token. Declared `partial`; it is a renewal, not a server-side refresh.

## Throttles and client IP

Medusa 2.24.3 in this stack ships **no app-level rate limiter** and no
per-account login backoff, and the shared Nginx proxy has no `limit_req` /
`limit_conn`. There is therefore nothing for a `compose.throttle-off.yml`
overlay to disable, so the adapter has no such file. If a deployment adds a
throttle module or proxy limits, add the overlay then.

The adapter sets no `X-Forwarded-For` and does not strip one. With
`BENCH_SIMULATE_CLIENT_IPS=1`, the k6 harness puts the per-VU address on the
driver request and the runner's fetch patch forwards it; the shared Nginx only
preserves a caller-supplied header when `BENCH_TRUST_CLIENT_XFF=1`. Because
Medusa applies no IP-based throttle, the address affects logging/attribution
only.

## Payment semantics and fault injection

Medusa's logical flow is intent (`payment_session`) → authorize (provider) →
capture → verify (read the order back). The benchmark stack registers a
benchmark-only provider, `pp_mock-gateway_gateway`
(`fixtures/medusa-app/src/modules/mock-gateway`), which speaks the shared mock
gateway protocol (`docs/GATEWAY-CONTRACT.md`): `initiatePayment` creates an
intent, `authorizePayment` reads its real status without confirming, and
`capturePayment` confirms the intent. The provider is pinned with the adapter
and contacts only the local gateway.

Because the stock Medusa Store API has no capture endpoint (the core route is
the Admin API `POST /admin/payments/{id}/capture`) and its API layer strips every
`payment_collection` field path (so a completed order never exposes a payment
id), the app also ships benchmark-only storefront seams (token
`BENCH_PAYMENT_SEAM_TOKEN`) which run the official `capturePaymentWorkflow`
inside Medusa:

- `POST /bench/orders/{id}/capture` resolves the order's payment server-side
  with `query.graph` (no admin credentials) and captures it; it returns an
  already-captured payment idempotently instead of capturing twice.
- `POST /bench/payments/{id}/capture` is the payment-id variant used when a
  payment id is available.

Neither is an admin API, and neither fabricates a capture: Medusa writes the
capture row only after the provider confirm succeeds.

- **COD** (`payment_method: cod`): checkout completes the order; `pay` reads the
  order, returns `captured:false`, `verified:true`, `naReason: offline_cash_on_delivery`
  and creates no transaction/capture row.
- **Prepaid**: `pay` reads the order. If a deployment exposes a captured payment
  (`captured_at` set) it reports `captured:true, alreadyCaptured:true,
  replayed:true`. Otherwise it calls the order capture seam, re-reads the order,
  and reports `captured:true` only when the seam returned a captured payment and
  the order shows capture evidence; a gateway fault/timeout is a real failure.
- **Guest contact**: checkout uses an explicit email, then the customer session
  email, then one documented synthetic per-VU guest email
  (`bench-guest-<uuid>@bench.invalid`). It never reuses a shared
  `BENCH_CUSTOMER_EMAIL` identity.

Fault injection is **partial**: the mock gateway applies its deterministic
confirm fault schedule (`http_500`, `timeout_504`, `delayed_duplicate`), so fault
scenarios exercise real failure paths and a failed confirm never yields a
captured payment. The legacy manual provider has no fault seam, and
`BENCH_PAYMENT_FAULT_RATE` is a gateway deployment setting rather than an
adapter option.

## Invariants

`invariants.sql` keeps the canonical counters strict and adds payment/order
state counters from row-level evidence:

| Counter | Evidence |
|---|---|
| `negative_stock`, `oversold_orders`, `duplicate_captures`, `coupon_reuse`, `deadlocks` | unchanged canonical probes |
| `oversold_units` | total units by which live reservation holds exceed stock |
| `orphan_active_reservations` | live reservation rows with no live order/cart line item |
| `paid_without_capture` | a payment with `captured_at` but no capture row |
| `refund_exceeding_capture` | refunded amount > captured amount for one payment |
| `negative_net_paid` | same comparison at payment-collection level |
| `captured_not_received_open_beyond_bound` | captured payment, collection still incomplete after 2 h |

`terminal_state_regressed` and `payment_event_applied_twice` are not emitted:
Medusa 2.24 has no order status-history table to prove a regression, and the
duplicate-capture probe already covers repeated captures per payment. Two of
the seven methodology checks are N/A with a reason in the SQL: ledger/stock
movement mismatch (Medusa has no append-only stock ledger; `inventory_level` is
the single source) and webhook recovery rate (no payment webhook event table;
measured from gateway evidence instead). Counters are named (`metric|value`)
and the adapter raises `INVARIANT_RESULT_INCOMPLETE` if a canonical counter is
missing instead of coercing it to zero. `deadlocks` is cumulative and the
runner must report a per-step baseline delta. No invariant is weakened to make
a run pass.

## Known gaps and blockers

1. **Live validation is still pending.** Static and unit validation only: no
   docker, compose, build or load has been run for this adapter revision. Seed
   script/workflow calls, shipping-option setup, historical-order fields and the
   invariant SQL must be validated against 2.24.3 on the first run.
2. **npm lockfile build.** `fixtures/medusa-app` commits `package-lock.json` and
   the Dockerfile installs it with `COPY package.json package-lock.json` +
   `npm ci` (so the lockfile is actually used); the adapter itself has no npm
   dependencies.
3. **Search index.** `POST /store/search` needs the search module/index
   configured; oob uses the product query path.
4. **Uploads.** The seed uploads the canonical `media/bench-product.png`
   through Medusa's file module once and attaches the returned URL as each
   product's thumbnail/image; `snapshot.sh` archives `/app/static` and
   `reset.sh` restores it from the snapshot instead of regenerating it.
5. **Worker readiness.** The worker has no HTTP health endpoint; the runner
   should use process/log readiness, not a container healthcheck.
6. **Staff identity isolation.** 64 staff identities are seeded and published
   as `staffIdentities`; `staffPool` stays empty because Medusa has no TOTP
   provider. The adapter supports per-VU staff logins when a staff identity is
   supplied and otherwise shares one admin account; admin-auth/staff pool are
   excluded from comparative scoring until the harness supports optional TOTP.
7. **Payment seam.** Prepaid capture depends on the benchmark-only
   `/bench/payments/{id}/capture` route and the mock-gateway provider; without
   them `pay` raises a typed gap rather than faking a capture. The mock
   gateway's fault schedule is deterministic (default 3%).

## Tests

```bash
# Adapter unit tests (local HTTP server, no stack, no load)
node --test adapters/medusa/*.test.js

# Shared harness contract tests
(cd harness && npm test)
```

## Security

- `.env` is gitignored; only names and placeholders are committed.
- Fixture identities use the non-routable `bench.invalid` domain.
- No real email, payment, carrier or webhook is configured.
- `fixtures/.seed.json` contains a publishable key and is written mode 600,
  gitignored.

## Handle manifest

`fixtures/seed.sh` writes `fixtures/handles.json` (mode 0600) from the seed
result, then `fixtures/handles.sh` enriches it with the customer pool and the
cart address object derived from the database. `reset.sh` re-runs that
derivation after restoring the snapshot. Canonical `bench-product-00001` maps to
Medusa's first product, handle `bench-product-00001` (1-based dataset.yaml v2); the
single-use coupon is `BENCH-ONCE-01` (percentage: `BENCH-PCT10-01`; the legacy
aliases `BENCH-ONCE`/`BENCH-PCT10` resolve to them). Order, address and
shipping handles are Medusa ids.
