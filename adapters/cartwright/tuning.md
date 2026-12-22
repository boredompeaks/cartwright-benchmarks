# Cartwright tuning: oob vs tuned

Both profiles run the **same** compose topology, the same pinned versions, the
same parent cgroup (`bench.slice` on this host: **4 vCPU / 4 GiB / no swap**),
the same dataset, client, think time and SLO. Only the environment values below
differ; `compose.yml` defaults to the `oob` column and `compose.tuned.yml`
wires the `tuned` values.

## 4-vCPU environment note (honest status)

The vendor's out-of-the-box Gunicorn defaults are **2 workers x 4 threads**
(`backend/scripts/gunicorn-web.sh`, `backend/docs/deploy-runbook.md`; the
image's own `.env.example` documents 2/4). The benchmark SUT slice exposes
4 vCPU (`cpu.max=400000 100000`), so `tuned` scales Gunicorn to **4 workers x
8 threads** — one process per vCPU, the same per-worker thread pool — and
Celery worker concurrency 2 -> 4. These values are **kept consistent** across
`compose.yml` (oob 2/4), `compose.tuned.yml` (4/8), `.env.example` (2/4 oob
comment) and this document. The 4-vCPU scale-out is an engineering ratio, not
a measured sweep: it is labelled **untested** until the A/B sweep described
below is run; no benchmark result may claim it was proven.

Memory budget (identical both profiles, includes the shared 256 MiB Nginx and
the one-shot migrate service): backend 1280 + worker 640 + beat 192 + db 1024 +
redis 256 + migrate 256 + nginx 256 = **3904 MiB** inside the 4 GiB parent
(192 MiB headroom). `memswap_limit == mem_limit` on every service.

Durability is identical in both profiles and is never tuned:
`fsync=on`, `synchronous_commit=on`, `full_page_writes=on`.

## oob (out of the box)

`compose.yml` as committed, with vendor defaults:

- Backend: Cartwright's own image command (`scripts/gunicorn-web.sh`) with
  `GUNICORN_WORKERS=2`, `GUNICORN_THREADS=4` (the vendor defaults documented in
  the image's `.env.example` and `docs/deploy-runbook.md`).
- Celery worker: `--concurrency 2`; one beat process.
- PostgreSQL 17: image defaults (`shared_buffers=128MB`, `work_mem=4MB`,
  `maintenance_work_mem=64MB`, `effective_cache_size=4GB`,
  `max_connections=100`, `random_page_cost=4.0`, `checkpoint_timeout=5min`,
  `max_wal_size=1GB`).
- Redis 8: image defaults (RDB save points on, `appendonly no`,
  `maxmemory 0`, `noeviction`).
- `PRODUCTS_PAGE_SIZE=20` and `DEFAULT_CURRENCY=INR` are canonical deployment
  configuration, identical in both profiles and not tuning deltas.
- No extra application configuration beyond what is needed to run hermetically
  (local email backend, fake payment provider, no TLS redirect).
- `REDIS_URL` is declared on every app service so DRF throttle state is shared
  across Gunicorn workers. This is deployment configuration, identical in both
  profiles and not a tuning delta (the vendor's local compose leaves it unset
  on the web service, which makes throttle windows per-process).

## tuned (documented; effort not claimed equal; measured status: UNTESTED until A/B sweep)

Set in `.env` before `docker compose up` (or layered via `compose.tuned.yml`):

```bash
GUNICORN_WORKERS=4
GUNICORN_THREADS=8
CELERY_CONCURRENCY=4
PG_SHARED_BUFFERS=512MB
PG_EFFECTIVE_CACHE_SIZE=1536MB
PG_WORK_MEM=16MB
PG_MAINTENANCE_WORK_MEM=128MB
PG_MAX_CONNECTIONS=120
PG_RANDOM_PAGE_COST=1.1
PG_CHECKPOINT_TIMEOUT=15min
PG_MAX_WAL_SIZE=2GB
REDIS_SAVE=
REDIS_MAXMEMORY=192mb
REDIS_MAXMEMORY_POLICY=allkeys-lru
```

| # | Change | Reason | Risk / trade-off |
|---:|---|---|---|
| 1 | Gunicorn 2 workers x 4 threads -> 4 workers x 8 threads | 4 vCPU: one process per core; 8 threads per process cover DB/network waits without GIL contention across processes. | Larger per-process thread pool; each thread can hold one DB connection. Untested on 4 vCPU. |
| 2 | Celery concurrency 2 -> 4 | Outbox drains, reservation expiry and payment sweeps queue behind checkout traffic in mixed runs. | Extra memory inside the 640 MiB worker budget. |
| 3 | `shared_buffers=512MB` | Cartwright's catalogue reads are index-heavy; 128MB is small for 2k products and 50k orders. | Uses half of the 1024 MiB database budget. |
| 4 | `effective_cache_size=1536MB` | Tells the planner the OS page cache is large; better index choices for product/order reads. | Planner hint only; no memory consumed. |
| 5 | `work_mem=16MB` | Sorting and pagination on product/order lists. | Multiplied per sort node; the cgroup cap still bounds it. |
| 6 | `maintenance_work_mem=128MB` | Faster autovacuum and index maintenance after long seed/order runs. | Brief bounded spikes. |
| 7 | `max_connections=120` | 4 web workers x 8 threads = 32 web connections + Celery concurrency 4 + beat/fixtures fit without connection errors in both profiles (oob 2x4 = 8 web connections). | Each connection costs memory. |
| 8 | `random_page_cost=1.1` | Container storage is SSD/NVMe; 4.0 over-penalizes index scans. | Planner-only; can favour indexes on tiny tables. |
| 9 | `checkpoint_timeout=15min`, `max_wal_size=2GB` | Fewer checkpoints during sustained writes. | Longer crash-recovery window; `synchronous_commit` stays on. |
| 10 | Redis: RDB off, `maxmemory=192MB`, `allkeys-lru` | Redis is a disposable cache/broker here; the durable notification copy is the database outbox. Prevents growth past the 256 MiB budget and RDB forks during a run. | Evictions can raise database reads; measured, not assumed. |

### Effort accounting (not an equality claim)

Config-only, no code changes:

- 10 settings across 4 services, each listed above with reason and risk; the
  Gunicorn/Celery 4-vCPU values are consistent across compose/tuning/.env and
  labelled unmeasured.
- One candidate was considered and rejected: PgBouncer in front of PostgreSQL.
  It changes the topology and needs its own cgroup share, so it is not applied.
- Verification budget: one A/B sweep (oob vs tuned) per workload family at the
  knee, three repetitions, same machine. A change that does not improve the
  median knee under the SLO is reverted. No A/B sweep has been run yet; the
  tuned profile is accepted only after that sweep shows a median knee
  improvement with unchanged invariant counters.

### Overlays and automatic policies

- `compose.tuned.yml`: the tuned values above; layered only for the `tuned`
  deployment profile.
- `compose.capacity.yml`: the same throttle-DRF scopes and login backoff pushed
  to 1,000,000/second/out of reach plus the tuned Gunicorn 4x8 sizing for the
  capacity diagnostic; layered only for `capacity` and never twice with
  throttle-off.
- `compose.throttle-off.yml`: identical DRF scopes (including
  `PAYMENT_THROTTLE_RATE`) and per-account backoff values to the capacity
  overlay, without changing Gunicorn sizing; layered only when
  `BENCH_THROTTLES=off`. Authentication, validation, permissions and durability
  are untouched.
- Client IPs/throttles: default policy is per-VU distinct client IPs
  (`BENCH_SIMULATE_CLIENT_IPS=1` in `.env.example`) with the runner deriving
  `BENCH_TRUST_CLIENT_XFF=1`; `NUM_PROXIES=1` matches the single shared Nginx
  hop. Without simulate/throttle-off, all VUs share the Nginx peer and app
  throttles bucket together (`oob`/`tuned` default unchanged by tuning).
- `compose.pgstat.yml`: optional observability overlay; same durability and
  capacity sizing.

### What is deliberately not changed

- No change to cgroup limits, CPU pinning, host, kernel, network path, TLS,
  keep-alive, client, think time, dataset or SLO.
- No application-code or schema changes.
- No durability trade: `fsync`, `synchronous_commit` and `full_page_writes`
  stay on in both profiles.
- No stock-limit, reservation or coupon semantics changes: that would move
  correctness semantics, not performance.

## References

- PostgreSQL 17 resource configuration:
  <https://www.postgresql.org/docs/17/runtime-config-resource.html> and the
  PostgreSQL wiki tuning guide: <https://wiki.postgresql.org/wiki/Tuning_Your_PostgreSQL_Server>.
- Gunicorn design and settings:
  <https://docs.gunicorn.org/en/stable/design.html> and
  <https://docs.gunicorn.org/en/stable/settings.html>.
- Celery worker concurrency:
  <https://docs.celeryq.dev/en/stable/userguide/workers.html>.
- Redis memory optimization:
  <https://redis.io/docs/latest/operate/oss_and_stack/management/optimization/memory-optimization/>.
- Django database notes:
  <https://docs.djangoproject.com/en/6.1/ref/databases/>.

## Measurement caveat

Authoring phase only: no stack, seed, snapshot or load test has been executed
against the pinned source. The tuned values (including the 4-vCPU Gunicorn/Celery
scale-out) are static engineering choices; the tuned profile is accepted only if
the A/B sweep shows a median knee improvement with unchanged invariant counters.

## Tuning budget status (2026-12-20)

Declared categories: 10, all configuration values in existing services (in
budget). **UNTESTED:** no A/B sweep exists in this repo, so none of these
changes has a measured performance claim. See `docs/FAIRNESS.md` for the
measurable budget definition.
