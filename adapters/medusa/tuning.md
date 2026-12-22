# Medusa tuning log (oob vs tuned)

The benchmark runs two profiles on the same pinned stack. `oob` is the vendor
default. `tuned` is documented per-platform configuration; effort is not
claimed equal. No profile changes
code, routes, or the workload.

All knobs live in `.env` (see `.env.example`); `compose.yml` interpolates them
with the vendor-default values. `compose.tuned.yml` is **self-contained**: it
sets every tuned key as a literal service setting for every service it applies
to (postgres, redis, medusa-api, medusa-worker), so a `.env` value cannot
shadow a tuned setting. The runner manifest records those literal resolved
values (`tuning.active.settings`).

The parent cgroup is **2 vCPU / 4 GiB / no swap** for Tier A (`bench.slice`;
Tier B is 4 vCPU / 8 GiB). Tier A per-service limits: PostgreSQL 1024 MiB,
Redis 256 MiB, API 1280 MiB, worker 1024 MiB = 3584 MiB; plus the shared Nginx
edge proxy overlay at 256 MiB in the same cgroup = 3840 MiB, leaving 256 MiB
headroom inside 4096 MiB. `compose.tier-a.yml`/`compose.tier-b.yml` make the
per-tier split explicit (Tier B: 2048 + 512 + 3072 + 1536 = 7168 MiB, +256 MiB
Nginx = 7424 MiB of 8192 MiB). No per-service `pids_limit` is set (the peers do
not set one either); the cgroup is the single resource boundary.

## oob (out of the box)

| Area | Setting | Value |
|---|---|---|
| PostgreSQL | `shared_buffers` / `work_mem` / `maintenance_work_mem` / `effective_cache_size` / `max_connections` / `synchronous_commit` / `fsync` | 128MB / 4MB / 64MB / 4GB / 100 / on / on (PostgreSQL defaults) |
| Redis | `appendonly` / `maxmemory` / `maxmemory-policy` | no / 0 / noeviction (Redis defaults) |
| Node | `UV_THREADPOOL_SIZE` / `NODE_OPTIONS` | 4 / unset (Node defaults) |
| Medusa | DB pool max | 10 (Medusa default) |

Structural settings shared by both profiles (not tuning):

- `DISABLE_MEDUSA_ADMIN=true`: the Admin dashboard is not part of the measured
  workload; the Admin API is still served.
- Separate `medusa-api` and `medusa-worker` processes: Medusa's documented
  production topology, not a performance tweak.
- `pp_mock-gateway_gateway` benchmark payment provider: speaks the shared mock
  gateway protocol (no real PSP); `pp_system_default` remains the fallback.
  Customer capture uses the benchmark-only storefront seam, never admin
  credentials.
- Redis-backed cache/event bus/workflow engine/locking: documented production
  module set.

## tuned

| Area | Setting | oob -> tuned | Reason |
|---|---|---|---|
| PostgreSQL | `shared_buffers` | 128MB -> 512MB | Fits the read-heavy catalog working set in the 1 GiB DB container. |
| PostgreSQL | `effective_cache_size` | 4GB -> 2GB | Honest hint for a 4 GiB total stack instead of the host-RAM default. |
| PostgreSQL | `work_mem` | 4MB -> 8MB | Reduces spill for catalog/admin sorts without risking OOM at 60 connections. |
| PostgreSQL | `maintenance_work_mem` | 64MB -> 128MB | Speeds seed/restore and vacuum; not in the hot path. |
| PostgreSQL | `max_connections` | 100 -> 60 | API pool 20 + worker pool 10 + headroom; avoids oversubscription at 4 vCPU. |
| PostgreSQL | `synchronous_commit` / `fsync` | on/on (unchanged) | Durability parity across platforms; never traded for throughput. |
| Redis | `maxmemory` / policy | 0 / noeviction -> 192mb / allkeys-lru | Cache is disposable; keeps Redis inside its 256 MiB container instead of OOM-killing. |
| Node (API + worker) | `UV_THREADPOOL_SIZE` | 4 -> 8 | More crypto/fs parallelism for auth + catalog mix on 4 vCPU. |
| Node (API + worker) | `NODE_OPTIONS` | unset -> `--max-old-space-size=768` | Keeps V8 heap inside the API 1280 MiB / worker 1024 MiB limits. |
| Medusa | `DB_POOL_MAX` | 10 -> 20 (API), worker stays 10 | Matches the API's share of the 60 DB connections under open-loop load. |

Effective tuned values (literal in `compose.tuned.yml`, recorded by the runner):

```dotenv
PG_SHARED_BUFFERS=512MB
PG_EFFECTIVE_CACHE_SIZE=2GB
PG_WORK_MEM=8MB
PG_MAINTENANCE_WORK_MEM=128MB
PG_MAX_CONNECTIONS=60
REDIS_MAXMEMORY=192mb
REDIS_MAXMEMORY_POLICY=allkeys-lru
UV_THREADPOOL_SIZE=8
MEDUSA_NODE_OPTIONS=--max-old-space-size=768
DB_POOL_MAX=20   # API; worker 10
```

## Effort accounting (not an equality claim)

The tuned profile touches four categories (database memory, cache, runtime
heap/thread pool, connection pool), each value with a stated reason. This is
documentation of what was changed, not a claim that effort is equal across
platforms. The tuning was chosen from vendor documentation and the
fixed **4 vCPU / 4 GiB** envelope only. No benchmark result was used to choose
or iterate values, and no Medusa-specific query, index, or code change is made.
Index/query tuning would have to be offered to every platform equally and is
out of scope for this adapter.

## Measurement caveat — UNTESTED TUNING

Authoring phase only: **no tuned value has been measured yet.** The tuned
profile must be accepted only if an A/B sweep shows a median knee improvement
with invariant counters unchanged. Values are documented as untested.

## Measurement notes

- Tuned values are applied by `compose.tuned.yml` (literal overrides), and the
  stack is recreated between profiles (`docker compose down` then `up`), so no
  setting leaks across runs.
- Durability is on in both profiles (`fsync=on`, `synchronous_commit=on`).
  A host crash invalidates the run; it is repeated.
- Sizing is unchanged between oob/tuned profiles: the parent cgroup is the
  selected tier (A: 2 vCPU / 4 GiB or B: 4 vCPU / 8 GiB, no swap) and the
  per-service limits come from `compose.yml` plus the matching
  `compose.tier-{a,b}.yml` overlay.

## Tuning budget status (2026-12-20)

Declared categories: 10, all configuration values in existing services (in
budget). **UNTESTED:** no A/B sweep exists in this repo, so none of these
changes has a measured performance claim. See `docs/FAIRNESS.md` for the
measurable budget definition.
