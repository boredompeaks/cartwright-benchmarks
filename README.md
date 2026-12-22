# cartwright-benchmarks

Generic, evidence-first benchmark harness for self-hosted commerce engines.

**Targets:** Cartwright (subject), Saleor, Medusa v2, Vendure, EverShop (self-hosted headless), WooCommerce (agency footnote).

## Non-negotiables

- One SUT stack at a time, isolated in a cgroup slice.
- k6 and the mock gateway run outside the SUT slice.
- Same canonical dataset, same client, same network path, same think time, same SLO.
- Tiers: **A = 2 vCPU / 4 GiB / no swap**, **B = 4 vCPU / 8 GiB / no swap**.
- Modes: **knee** (limiters off) and **defense** (native limiters on).
- 3 independent trials per engine/tier/mode; median + min-max.
- Missing capability = `N/A` with evidence, never a silent skip.
- Raw evidence is committed/generated; every ratio is emitted by `scripts/report.py`.

## Status

Scaffolding and contracts are in place. See:

- `IDENTITY.md` — role, goal, operating rules
- `docs/ARCHITECTURE.md` — layout, lifecycle, evidence
- `docs/socket/ADAPTER-SOCKET.md` — generic adapter socket
- `docs/METHODOLOGY.md` — locked dataset, mix, knee, invariants
- `docs/HOST.md` — WSL setup and honest limits

## Local host note

The WSL allocation must be raised to 12-13 GiB via `.wslconfig` (see `docs/HOST.md`) before Tier B. The current 7.8 GiB allocation cannot run Tier B.
