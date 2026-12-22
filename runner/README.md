# Runner

Sequential, cgroup-isolated execution tooling for commerce-bench. **Authoring
only by default**: nothing here starts a stack or sends load unless you run the
commands below yourself.

One platform stack runs at a time, always behind the shared Nginx overlay and
inside the SUT systemd slice (`bench.slice`). The k6 generator runs in a pinned
container in its own sibling slice (`benchgen.slice`).

## Layout

```
runner/
  bench.sh                 orchestration entry point (up/down/status/dataset/plan/run/...)
  chaos.sh                 safe chaos timeline executor (netem, kills, restarts)
  sweep-gunicorn.sh        repeat one plan across Gunicorn worker x thread cells
  adapter-driver.js        local HTTP adapter driver for real-platform k6 runs
  stack_cgroup.sh          verify SUT + generator slices (legacy cgroupfs create/remove)
  compose/nginx.compose.yml shared Nginx overlay (identical nginx.conf for every stack)
  plan.js                  sequential planner for matrix.yaml run_order + run profiles
  manifest.js              version/config manifest for results/<run-id>/
  collect.js               resource, container, DB, Nginx, k6, log and oracle collectors
  sql/commerce-oracles.sql generic payment/order correctness oracles
  verdict.js               verdict.json builder + schema validation
  report.js                Markdown + SVG/HTML cross-platform report
  lib/common.sh            shell helpers (locking, exclusivity guards, env loading)
  lib/compose.sh           compose argument assembly
  lib/bench.js             shared Node helpers
  test/*.test.js           node:test suites (no Docker, no cgroups, no load)
```

## Prerequisites

- Linux with cgroup v2. This host uses Docker's systemd cgroup driver, so the
  pre-created `bench.slice` / `benchgen.slice` are the enforcement point (no
  root needed to verify them).
- Docker Engine with Compose v2.
- Node.js >= 20 and the system `js-yaml` module (Debian: `node-js-yaml`).
- `jq`, `flock` (util-linux), `shellcheck` for validation.
- A k6 container image for measurement (`BENCH_K6_IMAGE`, default
  `grafana/k6@sha256:3d8e5c7f1d53ec59408c2ffbd9943602a0985ffcbd4a2430ec00f3ffca89796e`;
  the runner never pulls) and a harness k6 script. `BENCH_K6_IMAGE` overrides
  the pin explicitly.

Each adapter needs `adapters/<platform>/.env`; copy `.env.example` and fill it
locally. The runner never prints those values.

## 1. Cgroups

The verified method uses two existing systemd slices. The runner never creates,
writes to, or removes them.

```bash
# Read-only verification of bench.slice for tier A (2 vCPU / 4 GiB / no swap)
# and benchgen.slice (2 vCPU / 2 GiB). Slice layout is the default.
runner/stack_cgroup.sh verify cartwright
# Tier B (4 vCPU / 8 GiB / no swap):
runner/stack_cgroup.sh verify cartwright --tier B

# `create` is also read-only in the slice layout; `--dry-run` prints the check.
runner/stack_cgroup.sh create cartwright --dry-run
runner/stack_cgroup.sh create cartwright

# Show the SUT slice, generator slice, and their live counters.
runner/stack_cgroup.sh status

# `remove` is a no-op for systemd-managed slices.
runner/stack_cgroup.sh remove cartwright
```

Prove container placement with a host cgroup namespace:

```bash
docker run --rm --cgroup-parent=bench.slice    --cgroupns=host alpine cat /proc/self/cgroup
docker run --rm --cgroup-parent=benchgen.slice --cgroupns=host alpine cat /proc/self/cgroup
```

Legacy `flat`/`nested` cgroupfs layouts (`/sys/fs/cgroup/bench-<platform>`,
`/sys/fs/cgroup/bench-generator`) are still available with
`--layout flat|nested` on hosts that do not use the systemd driver. Override the
slice names with `BENCH_SUT_CGROUP` / `BENCH_GENERATOR_CGROUP`, and the root
with `BENCH_CGROUP_ROOT`.

## 2. Stack orchestration

```bash
# Dry run: prints the compose command without touching Docker.
runner/bench.sh up saleor --profile oob --dry-run

# Deploy exactly one stack (refuses if another bench stack or k6 is running).
runner/bench.sh up saleor --profile oob
runner/bench.sh up saleor --profile tuned --no-build
# Diagnostic only, Cartwright: unlimited throttles + per-VU XFF trust.
runner/bench.sh up cartwright --profile capacity

# Status: running bench projects, k6, cgroup limits, compose services.
runner/bench.sh status
runner/bench.sh status saleor

# Tear down.
runner/bench.sh down saleor
```

`GUNICORN_WORKERS` and `GUNICORN_THREADS` are compose-time environment (not k6
environment): `bench.sh` forwards them to the deployment, defaulting to
`3 x 4` when unset. Adapter `.env` values cannot override the host value.
`BENCH_EXTRA_COMPOSE_FILE` optionally layers an extra compose overlay last
(colon-separated paths); the Gunicorn sweep uses it to make a cell win over
literal values in `compose.tuned.yml`.

`up` acquires `results/.locks/bench.lock`, refuses on any other
`bench-*` Compose project or a running k6 (host process or container),
verifies the slices, then runs `docker compose ... up -d --build` with the
shared Nginx overlay. `prepare_stack_env` exports
`BENCH_CGROUP_PARENT=bench.slice`, so every service and Nginx join `bench.slice`
and proxy `:8080` to the platform app (`backend:8000`, `api:8000`,
`medusa-api:9000`, `server:3000`, `web:3000`, `web:80`; BENCH_APP_UPSTREAM
overrides the upstream). The app's host port is moved from 8080 to 18080 for
engines that publish it there (WooCommerce today) so Nginx owns 8080.

## 3. Dataset lifecycle

```bash
runner/bench.sh dataset saleor seed --dry-run
runner/bench.sh dataset saleor seed
runner/bench.sh dataset saleor snapshot
runner/bench.sh dataset saleor reset
```

These call `adapters/<platform>/fixtures/{seed,snapshot,reset}.sh` with the
adapter's environment. Missing fixtures or a missing adapter are `N/A`
(exit code 3), never failures. The stack must already be running.

## 4. Sequential plan

```bash
# Human-readable plan. Actual default (2026-12-20): 30 stages, all `tuned`
# (2 phases x 5 platforms x 1 enabled profile x 3 repetitions) because
# matrix.yaml profiles_enabled is [tuned]. Seed comes from matrix.yaml
# plan.seed (20261220) or --seed; there is no hidden default.
runner/bench.sh plan

# Machine-readable plan for the run driver.
runner/bench.sh plan --json --out results/plan.json

# Print the exact commands per step, including blocked platforms.
runner/bench.sh plan --dry-run
```

`matrix.yaml` `run_order` is expanded in file order (currently `combined_full`
first, `checkout_admin_focus` second); the undecided `tbd` phase is not
expanded. Per-phase ramp settings (`warmup`, `ramp`, `soak`, `cooldown`) come
from `matrix.yaml` `profiles.<name>`. Platform (deployment) profiles come from
`profiles_enabled`, which is currently `[tuned]` only — `oob` is defined but not
enabled in the default plan; `capacity` is a manual Cartwright-only diagnostic
(see `docs/CAPACITY-PROFILE.md`). Run-profile durations are derived from the ramp
profile (`duration_seconds` = full k6 schedule window; `measured_duration_seconds`
= ramp+soak); an explicit disagreeing `duration` is a validation error. The plan
seed comes from `matrix.yaml plan.seed` (20261220) or `--seed` with no hidden
default; each repetition gets a deterministic seed shared across platforms and a
balanced platform order (rep 1 in matrix `platform_order` with the incumbent
last, later reps reversed/rotated ABBA). Every step carries warm-up and cooldown.
Each platform step is `ready` when its adapter exists and `blocked` (N/A, never
failed) when it does not. `--no-randomize` disables the rep-order shuffle.

`matrix.yaml` is valid YAML as committed (its prose preamble is commented), so
`matrix.repaired_prose` is `false`. The planner still tolerates un-commented
leading prose and reports a repair if one is ever reintroduced.

### Run profiles

`--run-profile NAME` selects a first-class run profile from `matrix.yaml`
`run_profiles` (`oob`, `tuned`, `capacity`, `correctness`, `simulation`,
`saturation`, `chaos`, `combined`, `scaled`). It is independent of the deployment
profile: `--profile tuned --run-profile correctness` deploys the tuned stack and
runs the correctness window. Each run profile names a ramp profile (durations are
derived from it), families, journey profile, repetitions and an `abort_on_slo`
flag. Omitting `--run-profile` keeps the historical plan shape.

**Current gaps (see `docs/BENCHMARK-PROFILES.md`):** verified 2026-12-20 —
`journeys.yaml` defines every run-profile journey name, `runner/plan.js` derives
durations and validates journey names, `abort_on_slo` sets k6 `abortOnFail`,
and `BENCH_STEP_DURATION` is checked against the k6 schedule window at init.
`report.js` segregates runs by `status.json` state, and `plan.js index
--results DIR` generates the results index (evidence vs excluded). Chaos qdisc
detection, NET_ADMIN preflight and anchor-file
support are fixed in `runner/chaos.sh` (static inspection), pending a live chaos
run. The harness and runner unit suites are currently red mid-edit — see
Validation below.

```bash
runner/bench.sh plan --platform cartwright --run-profile correctness
runner/bench.sh plan --json --run-profile chaos --out results/plan.json
```

See `docs/BENCHMARK-PROFILES.md` for the profile table, oracle mapping and the
chaos timeline format.

## 5. Running the sequence

```bash
runner/bench.sh run --plan results/plan.json --dry-run
runner/bench.sh run --plan results/plan.json --k6-script harness/<script>.js

# Validation/smoke: keep the summary even when SLO thresholds are crossed.
BENCH_K6_NO_THRESHOLDS=1 runner/bench.sh run --plan results/plan.json --k6-script harness/<script>.js
```

The driver walks the plan in order, deploys one stack at a time, resets the
dataset, samples resources from `bench.slice` / `benchgen.slice` during the
step, runs k6 in a container pinned to `benchgen.slice`, collects DB/Nginx/k6
evidence, builds the verdict, writes the report, cools down, and tears the
stack down. `--dry-run` prints every command without executing it.

### Chaos timeline

`bench.sh run` starts the timeline automatically when a step carries
`fault_windows` (or `BENCH_CHAOS=1` with `BENCH_CHAOS_TIMELINE`), immediately
before k6, and waits for it afterwards; `BENCH_CHAOS=0` disables it. The
timeline is written into the run directory and a running timeline is
terminated (which triggers its restore trap) if the driver exits early.

`runner/chaos.sh` can also execute a timeline standalone and refuses to run
without explicit `--run-dir` and `--timeline`:

```bash
# Validate the timeline and print the start/restore schedule (no Docker):
runner/chaos.sh --run-dir results/r1 --timeline chaos.yaml --validate-only

# Show what would happen:
runner/chaos.sh --run-dir results/r1 --timeline chaos.yaml --dry-run

# Run alongside an active bench.sh run:
runner/chaos.sh --run-dir results/r1 --timeline chaos.yaml
```

It supports `db_latency` (tc netem), `kill_worker`, `kill_redis`,
`terminate_db_backends` and `restart_backend`, records every action in
`<run-dir>/chaos.jsonl`, and restores netem and stopped containers from an
`EXIT`/`INT`/`TERM` trap. It never removes containers, volumes or data. The full
timeline format and safety rules are in `docs/BENCHMARK-PROFILES.md`.

## 6. Gunicorn sweep

```bash
# Generate a Cartwright-only tuned plan, then run 2x8, 4x4 and 4x8 in turn.
runner/sweep-gunicorn.sh --k6-script harness/k6/ramp.js

# Same sweep against an existing plan (its profiles are kept).
runner/sweep-gunicorn.sh --plan results/plan.json --k6-script harness/k6/ramp.js

# Choose cells, or only print what would run.
runner/sweep-gunicorn.sh --k6-script harness/k6/ramp.js --cells 2x8,4x8
runner/sweep-gunicorn.sh --k6-script harness/k6/ramp.js --dry-run
```

The sweep exports `GUNICORN_WORKERS`/`GUNICORN_THREADS` per cell and calls
`runner/bench.sh run` with a distinct `--label`, so every run directory ends in
`__<sweep-id>-<cell>`. It starts nothing itself; `bench.sh run` owns deploy,
dataset reset, load and teardown, and the sweep never deletes results. Output:
`results/gunicorn-sweep-<timestamp>/` with `plan.json` (when generated),
`gunicorn-cell.compose.yml`, `runs.jsonl`, `summary.md` and `summary.csv`.

The sweep exports `BENCH_ORDERS_TABLE` (default `orders_order`,
operator-overridable) for every `bench.sh` invocation. That selects the orders
table for the fallback counter and enables the exact `order_count` in the DB
snapshots.

Metric definitions:

- **Orders completed/min** (primary): `bench_orders_completed` from the k6
  summary, divided by the measured step duration and multiplied by 60.
- **DB-committed orders/min (exact)**: the delta of `data.order_count` between
  `db-before.json` and `db-after.json`, per minute. Preferred whenever both
  snapshots carry the count.
- **DB-committed orders/min (approx.)**: the fallback when `order_count` is
  absent or inconsistent: the delta of `pg_stat_user_tables.n_tup_ins` for the
  selected orders table, per minute. `n_tup_ins` counts inserted order rows and
  can include inserts from transactions that later rolled back, so it is an
  upper-bound approximation, **not** a transaction-commit count.

A run contributes to exactly one DB column. The sweep summary prints exact and
approximate medians in separate columns, so the two are never silently mixed.
Missing snapshots, a missing orders table, a stats reset, or a non-PostgreSQL
fallback render the affected column as `N/A`.

## 7. Evidence collection

```bash
# Initialize results/<run-id>/config.json.
node runner/collect.js init --run-dir results/r1 --platform saleor \
  --profile oob --phase combined_survey --families catalog_reads,cart --duration 300

# Host + cgroup CPU/memory/IO/pressure samples (1s for 5 minutes), or one sample.
node runner/collect.js resources --run-dir results/r1 --platform saleor --duration 300 --interval 1
node runner/collect.js resources --run-dir results/r1 --platform saleor --once

# Per-container docker stats.
node runner/collect.js containers --run-dir results/r1 --platform saleor --once

# Redis INFO all, MEMORY STATS, SLOWLOG, CLIENT LIST and LATENCY -> redis.json.
# This is a SINGLE capture at the end of the run, not an interval poll. Any
# future interval-driven capture must run at a phase boundary or >=30s apart:
# Redis is single-threaded and INFO all + CLIENT LIST can perturb it under a
# high client count. BENCH_REDIS_INTERVAL (seconds or "phase") is guarded by
# bench.sh run.
node runner/collect.js redis --run-dir results/r1 --platform saleor

# DB before/after snapshots (PostgreSQL or MySQL, credentials stay in-container).
node runner/collect.js db --run-dir results/r1 --platform saleor --label before
node runner/collect.js db --run-dir results/r1 --platform saleor --label after

# Optional PostgreSQL capacity evidence (pg_stat_statements, waits, locks,
# checkpoints, WAL). Off unless explicitly enabled:
BENCH_PG_STAT_STATEMENTS=1 node runner/collect.js pg-stat \
  --run-dir results/r1 --platform cartwright

# Nginx logs + status counts. Defaults are bounded; a full run log is:
node runner/collect.js nginx --run-dir results/r1 --platform saleor
node runner/collect.js nginx --run-dir results/r1 --platform saleor --tail all --max-bytes 0

# Container logs since the run start, bounded per file (backend/worker/beat/db/redis).
node runner/collect.js logs --run-dir results/r1 --platform saleor
node runner/collect.js logs --run-dir results/r1 --platform saleor --services backend,worker --max-bytes 10485760

# k6 summary export -> normalized metrics (missing summary -> visible N/A).
node runner/collect.js k6 --run-dir results/r1 --summary results/r1/k6-summary.raw.json

# Generic payment/order oracles -> oracles.json. The mapping comes from
# adapters/<platform>/oracles.json when present, else matrix.yaml. Each oracle
# renders with only its own required keys: an unsupported key makes that oracle
# N/A (with the adapter's reason) while the others still run. Supported
# dialects: postgres and mysql. Optional `views` are chained as CTE prefixes in
# declaration order before each oracle (no persistent objects, safe to reopen).
# Violations are also classified as expected_fault or product_bug from the
# signed bench payment token; no token or an unexplained oracle is a bug.
# Age-bound oracles are scoped to run_started_at (db-before captured_at, else
# config created_at); older rows become historical_backlog warnings only.
node runner/collect.js oracles --run-dir results/r1 --platform cartwright

# Canonical invariant counters from adapters/<platform>/invariants.sql.
node runner/collect.js invariants --run-dir results/r1 --platform saleor
```

`bench.sh run` performs all of these itself: it captures Nginx (full), k6,
container logs and oracles even when k6 fails, and warns instead of hiding a
capture failure.

Every collector accepts `--dry-run`. Numeric N/A is `-1`; the report renders it
as `N/A`. Secrets are never recorded: DB commands run inside the container and
SQL is passed on stdin.

`runner/manifest.js` (2026-12-20 snapshot) records git HEAD/branch/dirty flag and
working-tree status hash, image references plus resolved local digests, local
build contexts with Dockerfile/source provenance, required and optional input
SHA-256 hashes (`matrix.yaml`, `journeys.yaml`, `dataset.yaml`, nginx, harness,
runner, schemas, media, adapter files, k6 script), snapshot provenance
(hash/files/checksums/profile/seed/row counts), cgroup verification
(`stack_cgroup.sh verify --json`), effective non-secret `BENCH_*` values
(secret-shaped values redacted to name/bytes/sha256) and plan metadata. It emits
`provenance.complete`/`missing[]` and exits non-zero when required provenance is
missing. `node runner/manifest.js status --run-dir DIR --spec FILE|- [--reset]`
writes `status.json` (`schemas/status.schema.json`).

## 8. Verdict and report

```bash
node runner/manifest.js --run-dir results/r1 --platform saleor \
  --profile oob --phase combined_survey --families catalog_reads,cart

node runner/verdict.js build --run-dir results/r1
node runner/verdict.js validate results/r1/verdict.json

# One run, or every run under results/.
node runner/report.js --run-dir results/r1
node runner/report.js --results results --out-dir results/report
```

`verdict.js build` validates against `schemas/verdict.schema.json` and the run
lifecycle (`schemas/status.schema.json`); it writes `status.json` beside the
verdict, masks measurements for non-evidence states (`invalid`, `aborted`,
`smoke`, `diagnostic`), sets `status`, `run_profile`, step `knee_status`/
`slo_status`/`corrected_p95_*` and the top-level `knee` object. An invalid
verdict is written as `verdict.invalid.json` and exits non-zero. `report.js`
segregates runs by `status.json` state (complete evidence vs excluded) and
`plan.js index --results DIR` generates the results index. `report.js`
aggregates repetitions as median (min-max) and writes `report.md` plus a
self-contained `report.html` with SVG bar charts and tables for throughput,
p95/p99, errors, orders/min, DB cost per order, and invariants. Optional
sections for the journey funnel, payment-state census, correctness oracles and
chaos windows appear when their evidence exists and are rendered as an explicit
`N/A` when it does not (never as zero or a failure). As of the 2026-12-20
snapshot the harness emits `journey_funnel` and `arrivalCorrection`
(`harness-summary/2`), and the verdict step carries `corrected_p95_ms` /
`corrected_p95_method` / `corrected_p95_source`, `status`, `knee_status`,
`slo_status`, `achieved_rps_unit`, `timeout_censored` and `orders_reconciliation`.
The default verdict still has one aggregate step, so a per-window knee is `N/A`
with a reason unless raw k6 samples are analyzed; no stored run was inspected
here. Additional sections cover
Redis memory/hit-rate/eviction/slowlog evidence, the top-10
`pg_stat_statements` rows (rank, calls, mean/total time, % of statement time,
blocks, WAL bytes, truncated query), the app-vs-DB CPU split from the existing
`containers.jsonl` samples (mean/median/p95 and share of SUT CPU per group),
k6-dispatch vs Nginx-upstream request reconciliation (fan-out and residual),
and `faults.jsonl` fault evidence with bounded stacks.

The shared Nginx log format includes `did=$http_x_bench_dispatch_id`, so
dispatch reconciliation is possible whenever the harness sends
`X-Bench-Dispatch-Id`. If the header is absent those columns are `N/A`; the
k6-dispatch and upstream counts are still shown.

## Validation

```bash
shellcheck runner/bench.sh runner/chaos.sh runner/sweep-gunicorn.sh runner/stack_cgroup.sh runner/lib/*.sh
bash -n runner/bench.sh runner/chaos.sh
node --test runner/test/*.test.js
```

The runner tooling is Bash + Node, so its unit tests use the built-in
`node:test` runner (planner, collectors, verdict schema, report, adapter
driver). They need no Docker, cgroups, network, or load. Shell scripts are
checked with `shellcheck`, and the driver with `node --check`.

Suite sizes move with concurrent code edits, so no count is hardcoded here. Get
the current numbers and status by running `node --test runner/test/*.test.js`,
`cd harness && npm test`, and each adapter's `node --test adapter.test.js`.

### Adapter driver

k6 cannot load Node adapters, so `bench.sh run` starts
`runner/adapter-driver.js` before each k6 invocation and stops it afterwards.
Since the 2026-12-20 snapshot the driver runs as a container pinned to the
generator slice (`--cgroup-parent ${BENCH_GENERATOR_CGROUP:-benchgen.slice}`) and
`bench.sh run` writes `driver-placement.json` recording `out_of_budget`. The
driver speaks the harness protocol (`POST /dispatch`, see
`harness/k6/lib/harness.js`) and sets `ADAPTER_DRIVER_URL` for the k6
container. It can also be run by hand:

```bash
ADAPTER_DRIVER_PORT=9090 node runner/adapter-driver.js --platform cartwright
curl -s http://127.0.0.1:9090/healthz
```

Adapter traffic is routed to the Nginx entry point (`BENCH_BASE_URL`, default
`http://127.0.0.1:8080`), never directly to the app port. The driver binds
loopback by default, bounds request/response bodies (1 MiB / 8 MiB), never logs
adapter environment values, and shuts down gracefully on SIGINT/SIGTERM.

## Known blockers / limitations

- `run` without `--dry-run` requires `--k6-script` (or `BENCH_K6_SCRIPT`).
- The k6 container image must already be present locally (`BENCH_K6_IMAGE`);
  the runner never pulls.
- The Nginx overlay defaults to `nginx:1.27.4-alpine`; pin a digest with
  `BENCH_NGINX_IMAGE` and record it in the manifest for a published run.
- The slices are host configuration managed outside this repository; the
  runner can verify them but cannot create or resize them.
