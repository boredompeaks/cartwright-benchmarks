# EverShop tuning

Two deployment profiles share the same pins and durability:

- **oob** (`compose.yml`, the defaults): vendor defaults only.
- **tuned** (`compose.tuned.yml`): literal values, so `.env` cannot shadow them.

The tier overlays (`compose.tier-a.yml`, `compose.tier-b.yml`) only change
memory limits; they do not change PostgreSQL or Node settings.

## Memory budget

Tier A (2 vCPU / 4 GiB):

| Service | Limit |
|---|---:|
| evershop | 2304m |
| db | 1024m |
| shared nginx (runner overlay) | 256m |
| **total** | **3584m ≤ 4096m** |

Tier B (4 vCPU / 8 GiB):

| Service | Limit |
|---|---:|
| evershop | 5120m |
| db | 2048m |
| shared nginx (runner overlay) | 256m |
| **total** | **7424m ≤ 8192m** |

`memswap_limit` equals `mem_limit` for every service and the outer cgroup has
zero swap.

## PostgreSQL

| Knob | oob | tuned |
|---|---:|---:|
| `fsync` | on | on (never traded) |
| `synchronous_commit` | on | on (never traded) |
| `full_page_writes` | on | on (never traded) |
| `max_connections` | 100 | 200 |
| `shared_buffers` | 128MB | 512MB |
| `work_mem` | 4MB | 8MB |
| `maintenance_work_mem` | 64MB | 128MB |
| `effective_cache_size` | 4GB | 2GB |
| `random_page_cost` | 4.0 | 1.1 |
| `effective_io_concurrency` | default | 200 |
| `wal_compression` | off | on |

The oob values are PostgreSQL's own defaults except the durability settings,
which are explicit in both profiles.

## Node / EverShop

| Setting | oob | tuned |
|---|---:|---:|
| `DB_POOL_MAX` | 20 | 40 |
| `NODE_OPTIONS` | unset | `--max-old-space-size=1536` |
| `UV_THREADPOOL_SIZE` | default (4) | 8 |

`DB_POOL_MAX` is per Node process. EverShop runs the web process plus its
event-subscriber and cron children; the pool total must stay below the
PostgreSQL `max_connections` budget after the runner's own connections.

## Notes

- EverShop has no Redis in this stack. Sessions use `connect-pg-simple`, so
  PostgreSQL is both the data store and the session store.
- The Express rate limiter is part of EverShop's default middleware. Throttle
  semantics are declared in `capabilities.json`; no throttle-off overlay is
  provided here.
- Effective values must be resolved into the runner manifest; these files are
  inputs, not evidence.
