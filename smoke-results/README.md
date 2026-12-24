# Smoke results (unreviewed, not for publication)

Smoke-size dataset (scale 0.05), one host, cgroup tier A, short plateaus. These check that each adapter and the harness
work end to end; they are not benchmark results. Each folder holds the raw per-run files (`metrics.json`, `gates.json`,
`invariants.json`, collectors, logs) and a `report/REPORT.md` rendered by `scripts/report.py`. Handles files (which
held admin credentials) were left out.

- `saleor-smoke/raw-artifacts`: the charged-but-unordered checkout (a harness bug, fixed) and the nested-query 500.
- `vendure-smoke/race-verification`: the oversell and single-use-coupon findings, reproduced by hand.
- `admin-fixed-check`: the same admin operations per minute on all three engines (not gated).
