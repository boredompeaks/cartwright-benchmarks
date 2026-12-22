# Decisions log (2026-12-22)

| # | Decision | Choice |
|---|---|---|
| 1 | WSL RAM | Raise WSL allocation to 12-13 GiB via `.wslconfig`; Tier B becomes possible. Restart required from Windows. |
| 2 | Tier A | 2 vCPU / 4 GiB / no swap. The 2 vCPU / 2 GiB Cartwright experiment is out of scope for this benchmark. |
| 3 | Tier B | 4 vCPU / 8 GiB / no swap. |
| 4 | Protocol | 3 trials per engine/tier/mode; 14m envelope (2m warmup + 8m ramp + 3m soak + 1m cool-down); 5-minute plateau knee. |
| 5 | Engine scope | All six: Cartwright, Saleor, Medusa v2, Vendure, EverShop, WooCommerce. Build Vendure/EverShop adapters. |
| 6 | Reuse | Reuse hardened benchmark engine modules; rebuild the generic socket, canonical seed, mock gateway, races, tiers, reporting. Do not reuse old results or stale snapshots. |
| 7 | Parity gaps | Benchmark-only seams allowed (tax/home/payment/admin shims) but pinned and disclosed; otherwise capability = N/A with reason. |
| 8 | Host cleanup | Stop `bench-cartwright` and other nonessential local services during measurement. |
| 9 | Seeding | Seed once per engine, snapshot, restore per trial. CI matrix can build snapshots in parallel and upload artifacts; local runs restore. |
| 10 | Load generator | No second VM. Native k6 outside SUT cgroup, pinned to dedicated CPUs; mock gateway in its own cgroup. Label results single-host-local. |
| 11 | Local RAM | Target 12 GiB WSL allocation (13 GiB if stable on 16 GiB Windows host). |
| 12 | Identity | Principal engineer / benchmark architect; lean context; delegate implementation slices to subq-savant-1.4. |
