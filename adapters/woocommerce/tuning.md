# WooCommerce tuning log

Two profiles, same images, same WordPress 7.2 / WooCommerce 11.4.1, same
dataset, same 4 vCPU / 4 GiB / no-swap parent cgroup (including the shared
Nginx edge proxy).

- **oob** (`compose.yml`): vendor defaults. WordPress, WooCommerce, Apache,
  PHP, MySQL and Redis run as shipped. No persistent object cache, no
  request-scheduler change, no worker.
- **tuned** (`compose.yml` + `compose.tuned.yml`): the six changes below.
  Each is a configuration change, not a code or schema change.

Effort is documented per platform, not claimed equal. This package records the
six items below; no
custom PHP patches, no modified WooCommerce code, no additional caching
plugin beyond the standard Redis Object Cache drop-in, and no dataset or
schema shortcuts.

| # | Component | oob | tuned | Reason | Effort |
|---|-----------|-----|-------|--------|--------|
| 1 | Redis object cache | plugin installed, drop-in disabled, `maxmemory 0` | drop-in enabled (`wp redis enable`), `maxmemory 256mb`, `allkeys-lru`, `io-threads 2` | WooCommerce rebuilds options, transients and product caches on every request. A persistent object cache removes that repeated work and is the standard production setting. Capped so the cache cannot eat the 4 GiB budget. | 1 |
| 2 | OPcache | image defaults plus `opcache.memory_consumption=128`, 10k files | 256 MB, 20k files, 32 MB interned strings, revalidate 60 s | WooCommerce is a large PHP codebase. More opcache space avoids evictions under load; JIT stays off because it does not help I/O-bound PHP. | 1 |
| 3 | MySQL/InnoDB | MySQL 8.4 defaults (128 MiB buffer pool, 16 MiB log buffer) | 1 GiB buffer pool, 64 MiB log buffer, `O_DIRECT`, `io_capacity=800`, 8k table cache, 200 connections | The working set (10k products + 20k variations + lookup tables) exceeds the default pool. 1 GiB leaves room for PHP/Redis inside 4 GiB. Durability (`flush_log_at_trx_commit=1`) is not relaxed. | 1 |
| 4 | WP-Cron scheduling | request-triggered pseudo-cron (WordPress default) | `DISABLE_WP_CRON=true` plus a dedicated `cron` service running `wp cron event run --due-now` every 60 s | Pseudo-cron makes customer requests pay for scheduled work and creates latency spikes. A worker moves that cost off the request path. | 1 |
| 5 | Apache workers | prefork defaults (256 workers, keep-alive 5 s) | 64 workers, keep-alive 2 s, `MaxConnectionsPerChild=2000` | 256 mod_php workers can exhaust 4 GiB. 64 x ~35 MiB stays conservative while keeping keep-alive cheap. | 1 |
| 6 | PHP memory / realpath | `memory_limit=256M` | `memory_limit=512M`, same realpath cache | WooCommerce admin and large cart operations can exceed 256 MB; 512 MB is a conventional production value and still safe with 64 workers only under real load. | 1 |

## Effective tuned values (LITERALS)

`compose.tuned.yml` uses literal values, not `${ENV:-default}` interpolation, so
a stale `.env` or shell variable can never shadow the tuned profile. These are
the values a run resolves to (the runner manifest must record these effective
values; the adapter-local copy is in `capabilities.json.tuning`):

| Setting | oob (`compose.yml` from `.env.example` defaults) | tuned (`compose.tuned.yml` literal) |
|---|---|---|
| MySQL buffer pool | 128M | **1024M** |
| MySQL log buffer | 16M | **64M** |
| `innodb_flush_log_at_trx_commit` | 1 | **1** (durability identical) |
| `innodb_flush_method` | default | **O_DIRECT** |
| `innodb_io_capacity` | default | **800** |
| MySQL max connections | 151 | **200** |
| MySQL table open cache | 2000 | **8000** |
| MySQL tmp/max-heap tables | default | **64M / 64M** |
| Redis maxmemory | 0 (unlimited) | **256mb** with `allkeys-lru`, `io-threads 2` |
| PHP OPcache | 128 MB, 10k files | **256 MB, 20k files, 32 MB strings** |
| Apache prefork | 256 workers, keep-alive 5 s | **64 workers, keep-alive 2 s** |
| WP object cache | disabled | **enabled (Redis drop-in)** |
| WP-Cron | pseudo-cron on requests | **DISABLE_WP_CRON=true + cron service** |
| PHP memory limit | 256M | **512M** |

`.env.example` carries the oob/base values and `BENCH_NGINX_MEM_LIMIT=256m`;
it no longer shadows tuned values.

## What is deliberately identical

- WordPress 7.2, WooCommerce 11.4.1, PHP 8.3, MySQL 8.4.13, Redis 7.4.12 —
  every image pinned by tag **and** digest (MySQL/Redis/WP-CLI in compose,
  WordPress base in the Dockerfile build arg).
- HPOS (custom order tables) is enabled in **both** profiles. It is a data
  model choice, not a performance trick, and is required for the invariant
  queries to be comparable.
- The plugin set: WooCommerce plus Redis Object Cache in both profiles.
- The dataset, product structure, coupons, customers, orders and shipping
  configuration.
- The fake payment gateway and the mail/HTTP suppression mu-plugin.
- `innodb_flush_log_at_trx_commit=1` in both profiles: no durability trade.

## Sizing inside the 4 GiB stack cgroup

Per-service `mem_limit` (and `memswap_limit`, equal, inside `memory.swap.max=0`)
now covers every service **and** the shared Nginx edge proxy:

| Service | Limit |
|---|---:|
| `db` (MySQL) | 1408m |
| `web` (Apache + mod_php) | 1408m |
| `redis` | 256m |
| `cli` (WP-CLI, one-shot tools profile) | 384m |
| `cron` (tuned WP-Cron worker) | 192m |
| shared Nginx (runner overlay) | 256m |
| **total** | **3904m <= 4096m** |

The parent cgroup remains the hard enforcement point (`cgroup_parent:
bench-woocommerce` / the runner slice); the per-service limits prevent one
component from silently consuming the whole 4 GiB and make the split explicit.

## Non-root services

`cli` and `cron` run as UID/GID **33:33** (the web image's `www-data`, owner of
the shared `wp_data` volume) with the plain `wp` entrypoint. The WP-CLI image's
own `www-data` is UID 82, which would not own the web volume files; running as
33 matches the volume ownership. No `--allow-root`, no `user: "0:0"`. `HOME` and
`WP_CLI_CACHE_DIR` point at `/tmp` because the CLI image's home directory is not
writable.

## Profile-specific runtime config and snapshots

The snapshot archive (DB dump + uploads only) is profile-neutral and recorded
as `bench_profile=profile-neutral`. `seed.sh` writes the profile configuration
for the profile it was run with; `reset.sh` **re-applies** the requested/running
profile configuration after restoring (`wp config set DISABLE_WP_CRON`,
`WP_MEMORY_LIMIT`, `wp redis enable/disable`, removing the object-cache drop-in
for oob). A manifest recording a concrete different `bench_profile` is a loud
failure unless `BENCH_ALLOW_PROFILE_CONVERSION=1` (the adapter `reset(ctx)`
passes that explicit flag; direct `reset.sh` requires it). Snapshot metadata
includes profile, seed, counts, versions, seeder sha256 and db/wp-content
sha256; restore records `fixtures/.snapshot-restore.json` and emits
`BENCH_SNAPSHOT_METADATA=`. `seed.sh` refuses to reseed while a snapshot exists
unless `BENCH_ALLOW_RESEED=1`; reset never silently reseeds.

## Reproducing the profiles

```bash
# oob
docker compose -f compose.yml up -d --build
./fixtures/seed.sh

# tuned (overlay uses literal tuned values + tuned Apache/OPcache files)
docker compose -f compose.yml -f compose.tuned.yml --profile tuned up -d --build
BENCH_PROFILE=tuned ./fixtures/seed.sh
```

Deploy each profile from a clean database volume (or restore the snapshot; reset
re-applies the requested profile config). Snapshot checksums/profile metadata are
verified before restore.

## Tuning budget status (2026-12-20)

Declared categories: 6. **In budget:** OPcache, MySQL/InnoDB, Apache workers,
PHP memory/realpath. **Out of budget and UNTESTED:** Redis object-cache
enablement (a feature that is off in `oob`) and the dedicated `cron` container
(a new service). No A/B sweep exists, so no tuned delta here has a measured
performance claim; see the budget definition in `docs/FAIRNESS.md`.
