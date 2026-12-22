# Architecture

`cartwright-benchmarks` is a generic benchmark core with per-engine adapters.

```
cartwright-benchmarks/
├── adapters/<engine>/      # engine-owned: compose, adapter.js, seed/snapshot, invariants, payment plugin
├── dataset/                # canonical dataset generator (deterministic JSON, seed=42)
├── mock-gateway/           # local deterministic payment gateway (latency + 3% faults)
├── harness/                # k6 scenario engine + pure JS modules
├── runner/                 # trial lifecycle, cgroups, snapshot/reset, collectors
├── scripts/report.py       # Tables A-E from raw JSON only
├── docs/                   # architecture, socket, methodology, host limits
├── scenarios/              # tier + mode + trial matrix
└── results/                # raw evidence + generated report
```

## Tiers

| Tier | vCPU | RAM | Swap | Notes |
|---|---:|---:|---:|---|
| A | 2 | 4 GiB | 0 | "best practical small box"; 2 GiB is explicitly out of scope for this benchmark |
| B | 4 | 8 GiB | 0 | requires the WSL allocation to be raised to 12-13 GiB via `.wslconfig` |

Tier switching is a cgroup write, not a VM. The SUT stack runs in `bench.slice`; the load generator and mock gateway are outside it.

## Modes

- `knee`: native rate limiters off; open-model ramping arrival rate; auto-compute the highest 5-minute plateau meeting the SLO.
- `defense`: same arrival envelope with native limiters/circuit breakers on; report shedding (`429`/`503 Retry-After`) separately from true failures.

## Trial lifecycle

1. `prepare` (once per engine/tier): pin images, start stack, seed canonical dataset if no verified snapshot exists, snapshot DB/Redis/media.
2. `reset` (per trial): restore verified snapshot, flush cache, clear sessions, assert counts.
3. `start`: apply tier cgroup limits, start stack, wait for health.
4. `warmup` (2m) -> `measure` (8m ramp + 3m soak, 1m cool-down; 14m total) -> collect.
5. `collect`: k6 raw + summary, resources timeline, DB stats before/after, invariants, OOM/restart events, gateway stats, provenance.
6. `teardown` or next trial.

## Evidence contract

Every run directory contains:

- `meta.json` — engine, tier, mode, trial, git SHA, image digests, dataset hash, config hash, host facts.
- `k6-summary.json`, `k6-raw.jsonl` — raw load evidence.
- `resources.jsonl` — per-second CPU/RSS per service and total, cgroup events.
- `db-before.json`, `db-after.json` — PostgreSQL/MySQL stats diffs.
- `invariants.json` — 7 correctness checks.
- `gateway.json` — mock gateway latency/fault evidence.
- `verdict.json` — SLO/knee/defense analysis, typed status.

## Reporting

`scripts/report.py` reads only raw run directories and emits Tables A-E plus machine-readable CSV/JSON. Medians and min-max ranges are computed across the 3 trials. No ratio is typed by hand.
