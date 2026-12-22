# Vendure adapter

Maps the generic benchmark socket onto **Vendure 3.x** through the GraphQL
Shop API and Admin API, with a benchmark-only PaymentMethodHandler for the
shared mock gateway. The adapter is plain CommonJS JavaScript with **zero npm
dependencies** (Node >= 20 built-ins only) and never imports Vendure packages.

```
adapters/vendure/
  socket.json                  declarative socket manifest (pins, tiers, payment, seed, gaps)
  adapter.js                   socket operations + tagged HTTP/GraphQL layer
  adapter.test.js              25 unit tests against a local GraphQL/gateway stub
  static.test.js               manifest/compose/fixtures/payment/no-dependency checks
  capabilities.json            supported / partial / N/A per operation, with reasons
  compose.yml                  production Vendure stack (PostgreSQL 17, Redis 8)
  compose.tier-a.yml           2 vCPU / 4 GiB memory overlay
  compose.tier-b.yml           4 vCPU / 8 GiB memory overlay
  compose.tuned.yml            benchmark tuning overlay (tuning.md)
  invariants.sql               the seven methodology checks + deadlocks/payment probes
  payment/                     benchmark-only mock-gateway Vendure payment handler
  fixtures/
    seed.sh / seed.js          canonical dataset load (Admin API + introspected SQL)
    snapshot.sh                pg_dump + provenance metadata + checksums
    snapshot-meta.js           snapshot provenance build/validate
    reset.sh                   fail-fast snapshot restore + Redis flush (never reseeds)
    handles.sh / handles.js    identity-pool manifest derived from restored rows
    vendure-app/               minimal production Vendure application shell
```

## Version pinning

| Component | Pin | Source |
|---|---|---|
| Vendure (`@vendure/core`, `@vendure/asset-server-plugin`) | **3.6.0** | `fixtures/vendure-app/package.json`, build-arg checked by the Dockerfile |
| Node runtime | `node:22-alpine@sha256:1314fb30ec37592d5845e5a160d522c0e680972aa534549940b8d73bde88481a` | local Docker image store, 2026-12-22 |
| PostgreSQL | `postgres:17.12-alpine@sha256:69bacad2d537e24ac7f3e54cf875c3f0c2e8a985a40db3f63d27ab777748cd67` | local Docker image store |
| Redis | `redis:8-alpine@sha256:71885d8cc6e42f2bc0aa2eb853bfc4be200b5108a46ac50e117ae1df0531fb80` | local Docker image store |

No official Vendure application image was verified in this environment, so the
application is built from the pinned npm packages in
`fixtures/vendure-app/package.json` on the pinned Node base. The Dockerfile
fails the build when `VENDURE_VERSION` disagrees with `package.json`. The
`package-lock.json` must be generated (`npm install --package-lock-only`) at
integration time; this static deliverable does not contain one.

## Deploy

```bash
cd adapters/vendure
cp .env.example .env          # fill every __SET_AT_INTEGRATION__ value
docker compose build
docker compose up -d
docker compose ps
curl -fsS http://localhost:3000/health
```

The app port is published on loopback only; the runner's shared Nginx edge
reaches it over the compose network. `BENCH_GATEWAY_URL` is reached from the
container through `host.docker.internal:host-gateway` (Linux `extra_hosts`).

## Seed, snapshot, reset

```bash
cd adapters/vendure
./fixtures/seed.sh           # Admin API catalog/identities + SQL history
./fixtures/snapshot.sh       # quiesced pg_dump + provenance + SHA256SUMS
./fixtures/reset.sh          # restore snapshot, ANALYZE, flush Redis, restart
```

`reset.sh` is **snapshot-only and fail-fast**: it validates
`fixtures/.snapshots/$BENCH_SEED_ID/snapshot.json` (dataset hash, seed,
profile), verifies `SHA256SUMS`, recreates the database, `pg_restore`s,
`ANALYZE`s, `FLUSHALL`s Redis, restarts the app and re-derives the handle
manifest. A missing/mismatched snapshot aborts before any database change and
it **never falls back to a re-seed**.

`seed.js` is idempotent by natural key (product slug, customer email, coupon
code, `ORD-2024-*` order code). Catalog and identities go through the Admin
API; the 50k historical orders are inserted directly with psql because
replaying storefront checkouts would take hours and mutate live stock. The SQL
phase introspects `information_schema` and **aborts on an unmapped NOT NULL
column** rather than fabricating a value. `BENCH_SEED_DRY_RUN=1` prints the
plan and the generated SQL without touching the stack.

`BENCH_PSQL_VIA_DOCKER=1` runs the SQL phase through
`docker compose exec postgres psql`. `seed.sh` selects it automatically when
`VENDURE_DATABASE_URL` is not set (the compose stack does not publish 5432).

## CI seeding

`make seed-ci ENGINE=vendure` (used by the seed-snapshots workflow) relies on
`fixtures/ci-setup.sh` running first. It derives `.env` from `.env.example`,
replaces every placeholder with a fresh hex secret, points `VENDURE_URL` at the
published app port, leaves `VENDURE_DATABASE_URL` unset so psql runs through
`docker compose exec`, and writes the snapshot to `fixtures/.snapshot-ci`.
An existing `.env` is left untouched unless `CI_FORCE_ENV=1`.

## Dataset profile

The shared `dataset.yaml` at the repository root is the single source of
truth: **seed 42, 2,000 products × 5 variants, 50 categories, 5,000 customers,
50,000 historical orders, 100 active + 2 expired coupons**. The adapter reads
it by default; `BENCH_DATASET_FILE` may point at another copy and `BENCH_*`
overrides always win.

A missing dataset file is a hard error, never a silent fallback. The effective
counts, source and hash are written to `fixtures/.seed.json` and
`snapshot.json`, and `reset.sh` refuses a snapshot from a different profile.

## Adapter context

`adapter.js` reads everything from `ctx`:

| Key | Purpose |
|---|---|
| `ctx.baseUrl` | Vendure origin, e.g. `http://localhost:8080` |
| `ctx.config.shopApiPath` / `adminApiPath` | default `/shop-api` / `/admin-api` |
| `ctx.channelToken` or `VENDURE_CHANNEL_TOKEN` | `vendure-token` header |
| `ctx.adminUsername`, `ctx.adminPassword` | Admin API session (staff) |
| `ctx.customerEmail`, `ctx.customerPassword` | Shop API customer login |
| `ctx.staffPassword` | per-staff identity password |
| `ctx.gatewayUrl`, `ctx.gatewaySecret` | shared mock gateway + HMAC secret |
| `ctx.paymentFallback` | `plugin` (default) or `adapter` |
| `ctx.tag(record)` / `ctx.tags.add(record)` | receives every tagged request |
| `ctx.state` | per-VU driver state (`guestSession`, `adminSession`, `addresses`, `webhookSeen`) |
| `ctx.runFixture` / `ctx.execFile` | used by `seed`, `snapshot`, `reset` |
| `ctx.sql` / `ctx.db.query` / `ctx.execFile` | used by `invariants` |

Sessions are plain objects `{ kind, email, api, token, cookies, userId, ... }`.
The token is the `vendure-auth-token` response header (the stack runs
`tokenMethod: bearer`); a session cookie is also captured when the server uses
cookie mode.

## API mapping

| Operation | Vendure route(s) |
|---|---|
| `init` | Shop `activeChannel` |
| `home` | Shop `activeOrder`, `products`, `collections` |
| `catalogList` | Shop `products(options:{take,skip})` |
| `search` | Shop `search(input:{term,take,skip,groupByProduct})` |
| `productDetail` | Shop `product(id|slug)` |
| `cartGet` | Shop `activeOrder` |
| `cartAdd` | Shop `addItemToOrder` (product → variant resolution) |
| `cartUpdate` | Shop `adjustOrderLine` (qty ≤ 0 → remove) |
| `cartRemove` | Shop `removeOrderLine` |
| `couponApply` | Shop `applyCouponCode` / `removeCouponCode` |
| `login` | Shop `login` (customer) / Admin `login` (staff) |
| `refresh` | re-authentication (no refresh token in Vendure core) |
| `logout` | Shop/Admin `logout` |
| `profile` | Shop `activeCustomer` + `activeOrder` / Admin `me` |
| `checkout` | `setCustomerForOrder`, `setOrderShippingAddress`, `setOrderBillingAddress`, `eligibleShippingMethods`, `setOrderShippingMethod`, `transitionOrderToState(ArrangingPayment)`, `eligiblePaymentMethods` |
| `pay` | Shop `addPaymentToOrder` (plugin or adapter-mediated gateway) |
| `webhook` | gateway `/v1/events` → Admin order lookup → `addNoteToOrder` |
| `adminBulkPrice` / `adminBulkStock` | Admin `updateProductVariant` per id (bounded pool) |
| `adminOrdersPage` | Admin `orders(options)` |
| `adminExportCsv` | Admin `orders(options)` pages → CSV in the adapter |
| `raceOversell` / `raceCoupon` | concurrent independent guest Shop sessions |
| `raceDoubleCapture` | concurrent gateway confirms with one idempotency key |
| `fuzz` | deterministic invalid Shop API inputs |

Every request emits one tagged record with `platform`, `family`, `operation`,
`route` and `step`.

## Auth model

- **Shop API**: customer `login` → bearer session token; guest carts get their
  own session token on first mutation.
- **Admin API**: staff/superadmin `login`; the adapter uses a supplied staff
  identity first, then `VENDURE_ADMIN_USERNAME/PASSWORD`.
- **Logout** is a real server-side session invalidation in Vendure.
- **Refresh** is a renewal: Vendure core has no refresh token, so the adapter
  re-authenticates with credentials cached from the earlier login and replaces
  the token. Declared `partial`.

## Payment semantics

The benchmark payment method is `bench-mock-gateway`, implemented by the
benchmark-only handler in `payment/`. Primary mode calls
`POST /v1/intents` then `/confirm` from inside Vendure and records the gateway
payment id as the Vendure payment `transactionId`. With
`BENCH_PAYMENT_FALLBACK=adapter`, `adapter.js` performs those two gateway calls
and hands the confirmed reference to the handler, which records it without a
second call. Both modes keep Vendure's payment/order state authoritative and
are recorded in `socket.json` (`payment.fallback`). The gateway's deterministic
3% faults surface as Vendure `Declined` payment results.

## Invariants

`invariants.sql` emits `(metric, value, na_reason)` rows. Metrics with no honest
SQL evidence are `NULL` + a reason and reported as N/A, never zero:
negative stock, oversold orders/units (against the seeded
`bench_stock_baseline`), duplicate/over captures, coupon over-burn (placed
order redemptions via `order_promotions_promotion` vs `promotion.usageLimit`;
Vendure 3.x has no `usageCount` column), orphan reservations, a
`stock_movement` ledger check (Allocation - Release + Sale vs placed order
lines), webhook recovery (N/A in SQL; reported by the webhook operation),
deadlocks and payment-state probes.
Uncertain columns are read through `to_jsonb(row)` so a schema change yields
N/A instead of a parse error or a fabricated zero. `deadlocks` is cumulative;
the runner reports the per-run delta.

## Verification

`verification: static-only`. This deliverable has not started a Vendure stack,
PostgreSQL, Redis, the mock gateway or any load. The unit suite runs the adapter
against a local HTTP stub; the static suite checks the manifest, compose pins,
fixture scripts and payment plugin. GraphQL documents were written against the
official Vendure documentation retrieved through Context7 and must be validated
against the pinned live schema at integration.
