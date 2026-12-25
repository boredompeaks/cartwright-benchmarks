# commerce-loadbench

A reusable, open benchmark harness for self-hosted headless commerce engines. Same data, same edge, same database
config, same hardware envelope for every engine; every published number is computed by `scripts/report.py` from raw files.

Design: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md). How the spec maps to code, and where it was tightened: [docs/METHODOLOGY.md](docs/METHODOLOGY.md).

## Quick start

One command runs the whole benchmark, with nothing to edit in between:

```
make bench ENGINES=saleor,medusa,vendure TIER=a      # TOPOLOGY=cgroup by default; TOPOLOGY=vm for publishable runs
```

For each engine it:
1. generates the canonical dataset once (seed 42, frozen by its sha256; `SCALE=0.05` for a smoke-size run),
2. builds the engine image from `engines/<x>/app` (only when that source changed),
3. seeds through the engine's own API or ORM and snapshots it (only when the dataset or the image changed),
4. runs the adapter contract test, and stops if it fails,
5. probes uncalibrated, writes `calibration.json`, probes again calibrated (stops if that probe is invalid) and takes the
   measured ladder around its knee,
6. then runs the trials in ABBA order across engines, the race waves, and the report (`report/REPORT.md`), and lists any
   invalid run.

Offline hosts: `MEDUSA_BASE_IMAGE` / `VENDURE_BASE_IMAGE` name an image that already holds the pinned `node_modules`, and
`SALEOR_IMAGE_SOURCE` a local checkout of Saleor's 3.23.55 tag.

Pieces, for development:

```
make test                    # unit tests + end-to-end self-test on a fake engine (no real engine needed)
make prepare ENGINE=vendure  # steps 1-4 for one engine
make run ENGINE=vendure TIER=a MODE=knee TRIAL=1 LADDER=4,8,12   # one trial
```

`TOPOLOGY=vm` (three hosts; `SUT_DOCKER_HOST`, `GW_DOCKER_HOST` as `ssh://user@host`) is the publishable setup.
`TOPOLOGY=cgroup` (one host, three cpuset-pinned memory-capped cgroups) is for development and is labelled in every table.

## Layout

| Path | What it is |
|---|---|
| `bench.yaml` | tiers, protocol, SLOs, traffic mix, journey branching, races. One source of truth |
| `dataset/` | deterministic generator + tests |
| `mock-gateway/` | intents, confirm, capture, refund, signed webhooks with retries, seeded 3 % faults, race barrier, event log |
| `edge/` | the one nginx config every engine sits behind (knee / defense) |
| `common/` | shared PostgreSQL and MySQL configs, catalog queries |
| `k6/` | `funnel.js` (open model, all 7 buckets), `races.js` (barrier waves), `fuzzer.js`, `admin_bulk.js`, `contract.js` |
| `engines/<x>/` | an adapter: `hooks.sh`, `k6.js`, `engine.yaml`, compose, seed, payment plugin, `invariants.sql` |
| `engines/_fake/` | reference adapter and in-memory engine used by the self-test; it can plant defects |
| `scripts/` | `run.sh` (one trial), `drive.py` (balanced campaign), collectors, `gates.py`, `report.py` |
| `tests/` | unit and end-to-end tests |

## Adding an engine

Copy `engines/_fake/hooks.sh` and `engines/_fake/k6.js`, implement every function (the contract is in
ARCHITECTURE section 4), then `make prepare ENGINE=<x>` until it passes. It fails on a missing hook (`build`, `seed`, `snapshot`, `restore`,
`up`, `down`, `ready`, `counts`, `handles`, `backlog`, `db_info`, `limits`, `orders_since`, `invariants`, `roles`,
`upstream`, `provenance`), on a hook output of the wrong shape (counts, the seven invariant keys, handles, a numeric
backlog), on an adapter method that throws, a coupon that should be refused, a checkout without a gateway intent, or a
fuzz request that leaks. The same shape checks run on every trial.

## License

MIT, see [LICENSE](LICENSE). It covers this harness: the scripts, adapters, plugins and docs here. The engines under test
are fetched at pinned versions and keep their own licences.
