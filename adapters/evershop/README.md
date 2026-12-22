# EverShop adapter

EverShop 2.4.0 for the commerce benchmark socket. EverShop is a
TypeScript-first Node.js commerce platform (Express, React, GraphQL,
PostgreSQL).

**Verification status: unit/static plus a local smoke.** The adapter has unit
tests against a fake transport and static checks of its manifests, compose
files and fixture scripts. A local EverShop 2.4.0 + PostgreSQL 17 stack was
also seeded, snapshotted, reset and exercised through the storefront/admin API
(catalog, cart, coupon, checkout, order read, admin bulk). No load was
generated.

## Version pinning

| Component | Pin | Source |
|---|---|---|
| EverShop | `2.4.0` | npm registry (`@evershop/evershop@2.4.0`) |
| EverShop image | `evershop/evershop:2.4.0@sha256:385934128c115f0ea92df17f5d70998532208d4a94b9b6b28149af74b5b3f6b2` | Docker Hub tag `2.4.0` (multi-arch index; amd64 manifest `sha256:1bfc54d…`) |
| Node.js | `20.20.2` | provided by the image |
| PostgreSQL | `postgres:17-alpine@sha256:69bacad2d537e24ac7f3e54cf875c3f0c2e8a985a40db3f63d27ab777748cd67` | the digest already used by the Cartwright stack (parity) |
| Redis | not used | EverShop keeps sessions in PostgreSQL (`connect-pg-simple`) and has no Redis dependency |

## Stack

`compose.yml` runs two SUT services:

- `evershop` — the pinned official image on port 3000;
- `db` — PostgreSQL 17 with durability on (`fsync=on`,
  `synchronous_commit=on`, `full_page_writes=on`).

The shared Nginx edge is the runner overlay
(`runner/compose/nginx.compose.yml`, `APP_UPSTREAM=evershop:3000`); k6 targets
Nginx on `:8080`, never the app port.

Tier overlays: `compose.tier-a.yml` (2 vCPU / 4 GiB) and
`compose.tier-b.yml` (4 vCPU / 8 GiB). `compose.tuned.yml` is the optional
tuned profile.

## Layout

```
adapter.js             socket operations, zero npm deps, Node >= 20
adapter.test.js        unit tests with a fake ctx.fetch
static.test.js         manifest/compose/fixture static checks
capabilities.json      declared operation capabilities and gaps
socket.json            declarative socket manifest
invariants.sql         post-load SQL counters
compose.yml            EverShop + PostgreSQL 17
compose.tier-{a,b}.yml  tier memory overlays
compose.tuned.yml      tuned PostgreSQL/Node values
config/                production node-config files
payment/bench-payment  benchmark-only payment method extension
fixtures/              dataset reader, seed SQL, handles, snapshot/reset
PARITY.md              operation-by-operation parity and gaps
tuning.md              oob vs tuned values and memory budget
```

## Quick start

```bash
cd adapters/evershop
cp .env.example .env    # fill every __SET_AT_INTEGRATION__
docker compose -f compose.yml -f compose.tier-a.yml up -d db evershop
./fixtures/seed.sh
./fixtures/snapshot.sh
# runs/reset are driven by the runner afterwards
./fixtures/reset.sh
```

Bring the shared Nginx overlay up for measurements:

```bash
APP_UPSTREAM=evershop:3000 \
BENCH_NGINX_CONF=$PWD/../../nginx/nginx.conf \
BENCH_SUT_CGROUP=bench.slice \
docker compose -f compose.yml -f compose.tier-a.yml \
  -f ../../runner/compose/nginx.compose.yml up -d nginx
```

For CI seeding (`make seed-ci ENGINE=evershop`), `fixtures/ci-setup.sh`
generates an ephemeral `.env` from `.env.example` with fresh hex secrets before
the stack starts. It is a no-op when `.env` already exists; set `CI_FORCE_ENV=1`
to regenerate it, or `CI_ENV_PATH=<path>` to write somewhere else.

## Dataset

`dataset.yaml` at the repository root is authoritative; the adapter reads its
counts (never a copy) and honours the documented `BENCH_*` overrides. The
current canonical profile is 2,000 products with 5 variants each, 50
categories, 5,000 customers, 50,000 historical orders, 200 hot products and
102 coupons (100 active, 2 expired), seed 42.

`fixtures/seed.sql` writes directly to PostgreSQL. That is deliberate: the
dataset is bulk data and EverShop has no import API for every entity. The SQL
uses EverShop 2.4.0's real schema and its own `evershop.importing` setting for
historical orders, so the platform's stock and event triggers behave as they
do for its import engine. Customers, addresses, products, variants, coupons,
shipping methods and settings are all created; see the comments in the file.

`fixtures/seed.sh` emits the handle manifest (`fixtures/handles.json`, mode
600) that maps canonical handles to EverShop values:

- product handle = variant SKU (`bench-product-00001-s`);
- cart line handle = cart item UUID;
- shipping method handle = core method UUID (EverShop's API requires it);
- address handle = customer address UUID plus the resolved address object;
- order handle = order UUID;
- coupon handles = `BENCH-ONCE-01` / `BENCH-PCT10-01` (the canonical scheme's
  first entries; the legacy aliases map to them).

## Snapshot and restore

`fixtures/snapshot.sh` dumps PostgreSQL (`pg_dump --clean --if-exists`) and the
media volume plus a manifest recording versions, dataset hash/spec, seed,
counts, seeder hash and artifact hashes. `fixtures/reset.sh` verifies the
manifest and every hash, stops the app during restore, restores the DB and
media, and emits `BENCH_SNAPSHOT_METADATA=`. A missing, corrupt or mismatched
snapshot is a hard failure; it never falls back to seeding.

## Payment

`payment/bench-payment` is a benchmark-only EverShop extension that registers
the `bench_mock` payment method. It does not call any gateway. The shared mock
gateway is outside the SUT network and EverShop has no customer-facing capture
endpoint, so `adapter.js` performs intent creation/confirmation and records the
fallback in `socket.json` (`payment.fallback`). Admin capture is opt-in
(`ctx.config.adminCapture`) and off by default.

## Tests

```bash
node --test adapters/evershop/*.test.js
```

Unit tests use a fake `ctx.fetch`; static tests check manifests, digest pins,
the zero-npm-dependency rule, fixture scripts and the dataset reader.
