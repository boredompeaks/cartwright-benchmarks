# Vendure tuning

This file records what the `compose.tuned.yml` overlay changes and why. It is a
per-platform effort log, **not** an equality claim: the `oob` profile keeps
Vendure/PostgreSQL/Redis defaults, the `tuned` profile applies the values below.
Every value is a literal service setting in the overlay so no `.env` value can
shadow it. Durability is never traded for throughput: `fsync=on` and
`synchronous_commit=on` stay on in both profiles.

## Out of the box (`oob`)

| Service | Setting | Value |
|---|---|---|
| PostgreSQL 17 | shared_buffers / work_mem / effective_cache_size | image defaults (128MB / 4MB / 4GB hint) |
| PostgreSQL 17 | max_connections | 100 |
| Redis 8 | appendonly / maxmemory | `no` / unlimited |
| Vendure server | DB pool / libuv threads / heap | 10 / default / Node default |
| Vendure worker | DB pool / heap | 10 / Node default |

## Tuned (`tuned`)

| Service | Setting | Value | Why |
|---|---|---|---|
| PostgreSQL | `max_connections` | 60 | server 20 + worker 10 + psql/snapshot headroom; fewer backends than the 100 default on a 2-4 vCPU box |
| PostgreSQL | `shared_buffers` | 512MB | ~1/8 of the 4 GiB Tier A cgroup; leaves room for the app and page cache |
| PostgreSQL | `work_mem` | 8MB | avoids spill for the catalog/order list sorts without allowing many concurrent large sorts |
| PostgreSQL | `maintenance_work_mem` | 128MB | faster ANALYZE after each snapshot restore |
| PostgreSQL | `effective_cache_size` | 2GB | planner hint for the OS page cache on Tier A |
| PostgreSQL | `synchronous_commit` / `fsync` | `on` / `on` | durability is part of parity; never relaxed |
| Redis | `appendonly` | `no` | Redis is a cache for sessions/worker state in this stack; reset flushes it |
| Redis | `maxmemory` / policy | 192MB / `allkeys-lru` | bounded cache inside the 256MB container limit |
| Vendure server | `DB_POOL_SIZE` | 20 | enough for the API's concurrent resolvers without starving the worker |
| Vendure worker | `DB_POOL_SIZE` | 10 | job queue + scheduler only |
| Vendure server/worker | `UV_THREADPOOL_SIZE` | 8 | matches Tier B's 4 vCPU (I/O-bound fs/dns work) |
| Vendure server | `NODE_OPTIONS` | `--max-old-space-size=1024` | inside the 1280MB container limit |
| Vendure worker | `NODE_OPTIONS` | `--max-old-space-size=640` | inside the 768MB container limit |

Tier B overlays raise the container limits (see `compose.tier-b.yml`); the
values above are the Tier A baseline. The runner records the resolved settings
in its manifest, so a tuned run is reproducible from the evidence.

## What is deliberately not tuned

- No JIT/query-cache toggles, no `fsync=off`, no `synchronous_commit=off`.
- No application code changes between profiles: both profiles run the same
  pinned Vendure image, the same plugins and the same dataset.
- No Nginx throttling overlay: Vendure has no app-level throttle to disable.
