# scripts/

Reporting and its tests. `report.py` is the only reporter: it reads raw run
directories and emits Tables A-E, never a hand-entered number.

```sh
python3 scripts/report.py --results results --out results/report
python3 scripts/report.py --results results --out results/report --monthly-cost 120
python3 scripts/report.py --self-test
python3 scripts/test_report.py
```

Python 3 standard library only (runs on 3.8+).

## Inputs

`--results DIR` is scanned (up to 4 levels deep) for directories containing at
least one known evidence file. Each such directory is one trial
(`results/<run-id>/`). The output directory is skipped. Rows are grouped by
**engine x tier x mode**; every trial in a group contributes one value per
metric.

Canonical files and accepted aliases (first present wins):

| Canonical | Accepted names | Shape used |
|---|---|---|
| `meta.json` | `meta.json` | identity/provenance; falls back to `manifest.json`, `config.json`, `verdict.json` |
| `k6-summary.json` | `k6-summary.json`, `k6-summary.raw.json` | normalized k6 summary (`achieved_rps`, `p50_ms`/`p95_ms`/`p99_ms`, `orders_completed`, `duration_seconds`, `errors.*`, `status_counts`) or a raw k6 summary export (`metrics.<name>.values`) |
| `k6-raw.jsonl` | `k6-raw.jsonl`, `k6.json`, `k6-raw.json`, `k6-points.jsonl`, `k6-samples.jsonl` | JSONL k6 `--out json` Point records: `{"type":"Point","metric":"bench_op_duration_ms","data":{"time","value","tags"}}` |
| `resources.jsonl` | `resources.jsonl` | per-second samples: `{"ts","sut":{"cpu_usage_usec","memory":{"current","peak","max"}}}` (flat `memory.current`/`rss_bytes` also accepted) |
| `containers.jsonl` | `containers.jsonl` | optional per-container rows: `{"ts","service" or "name","cpu_pct","mem_used_bytes"}` |
| `db-before.json`, `db-after.json` | same | `{"status":"ok","engine":"postgres|mysql","data":{...}}`; PostgreSQL `data.db.*`, `data.tables[]` (`n_tup_ins/upd/del`, `n_dead_tup`, `seq_scan`, `idx_scan`), `data.wal.wal_bytes`, `data.order_count` |
| `invariants.json` | `invariants.json` | `{"status","counters":{...}}` (top-level counters accepted) |
| `verdict.json` | `verdict.json` | lifecycle `status.state`; non-complete runs are excluded from Tables A-D and listed in Table E. The run-level `knee` object feeds Table A's Knee sub-table |
| `gateway.json` | `gateway.json` | optional mock-gateway evidence (`faults_injected`, `faults_reconciled`, ...) |
| `pg-capacity.json` | `pg-capacity.json` | optional: `sections.connections.used`, `sections.locks[]`, `sections.statements[]` |

Missing or unparsable files are tolerated: the affected cells are `N/A` and
the reason is recorded in Table E ("Where lost"). A present file with bad
JSON is reported, never treated as zero. Numeric `-1` (the runner sentinel) is
`N/A`.

## Tables

- **A - Throughput/latency by endpoint class**: Browse Cached, Browse Uncached,
  Search, Cart GET, Cart Mutation, Auth Login, Checkout Internal, Payment
  Gateway, Webhook, Admin Bulk, Fuzzer, Aggregate. Per class: sustained RPS,
  orders/min, p50/p95/p99/p99.9 ms, expected rejects %, shed %, true failure %.
  Classes are derived from `operation`/`family`/`route` tags. Browse counts as
  Cached only on positive cache evidence; unknown cache state is Uncached.
  Percentages prefer outcome counters (`expected_negative`, `rate_limited`,
  `unexpected_error`/`transport_error`/`auth_error`/`timeout`), then HTTP
  statuses (429 = shed; 5xx/408/504 = failure; other 4xx = expected reject).
  A 503 with `Retry-After` cannot be told apart from a plain 503 in raw k6
  tags, so it counts as a true failure unless an outcome tag says otherwise.
  The Aggregate row uses the k6 summary first, raw samples for p99.9.
  A Knee sub-table reads `verdict.json`'s run-level `knee` object: RPS, failure
  RPS, plateau seconds, p95/p99 ms, 5xx+timeout %, dropped %, and status.
  `five_xx_timeout_rate`/`dropped_fraction` are converted to percent (a value
  already above 1 is treated as a percentage); absent fields, `-1` sentinels and
  unknown future knee fields are `N/A`, never a crash or a zero. Across trials
  the status is the worst real label (invalid, then fail), with `N/A` last:
  `N/A` means not measured, so it never hides a determined knee.
- **B - Unit economics**: idle RAM, peak RSS (total and per service), average/
  peak CPU cores and % of tier vCPU, PostgreSQL connections, WAL bytes per 1000
  orders, orders/min per GB peak RAM, monthly infra cost, cost per 100k orders.
- **C - Database health**: tuple inserts/updates/deletes (total and per 1000
  orders), dead tuples, sequential vs index scans, cache hit %, lock waits,
  deadlocks, slow queries >50 ms (top 3 from `pg_stat_statements`).
- **D - Invariants**: the 7 methodology checks (negative stock, oversold units,
  duplicate captures, coupon over-burns, orphan reservations, ledger/stock
  mismatch, webhook recovery). A group fails if any trial fails; the worst
  value (max count, min recovery) is shown, never a median that hides it.
- **E - Provenance**: engine versions, git SHAs, image digests, host mode,
  dataset/config hashes, known gaps, and where evidence was lost.

## Aggregation and output

Each group/trial value is aggregated to **median with min-max and n** across
trials. Percentiles use linear interpolation on sorted samples,
`index=(n-1)*q`; p95/p99/p99.9 require 20/100/1000 samples (else `N/A`), so a
tiny sample can never masquerade as a tail percentile.

`--out` receives `report.md` and `tables/`:

- `a_throughput`, `b_unit_economics`, `c_database_health`, `d_invariants`:
  `.csv` + `.json`
- `e_methodology.md` + `e_methodology.json` (definitions, source coverage,
  provenance rows)

CSV is long format, one line per metric:
`engine,tier,mode,row,metric,median,min,max,n,label`
(`label` carries pass/fail/N/A for invariant status metrics, empty otherwise).
`N/A` is written for unmeasured values. JSON files carry the same rows plus
title, source, run count and metric list.

Cost: `--monthly-cost USD` overrides `meta.monthly_cost_usd` /
`meta.monthly_cost` / `meta.cost.monthly_usd`. Cost per 100k orders assumes a
30-day month at the measured orders/min, so it is only emitted when both cost
and orders/min exist.

## Tests and fixtures

- `report.py --self-test` builds three synthetic trials in a temp directory and
  checks median/min-max, percentile interpolation and thresholds, WAL/orders,
  orders/min/GB, cost per 100k orders, invariant worst-case and N/A handling.
- `test_report.py` runs 14 unittest cases against `fixtures/results/run-001..003`
  (3 trials, 120 raw samples per browse trial, one missing `resources.jsonl` and
  `invariants.json` to prove N/A tolerance, plus knee optionals and adapter
  counter aliases).
