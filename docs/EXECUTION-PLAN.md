# Execution plan (1-1.5 days)

## Phase 0 — Host and build (2-4h)

1. Apply `C:\Users\boredompeaks\.wslconfig` (written with `memory=12GB`, `processors=12`, `swap=8GB`) from Windows: `wsl --shutdown`, restart WSL/opencode. Confirm `free -h` shows ~12 GiB.
2. Stop `bench-cartwright` and nonessential local services. Keep only orchestrator, Docker, k6.
3. Build/pull pinned images for all six engines; generate canonical dataset (`dataset/generate.py`).
4. Seed + snapshot each engine once (local, or pull CI artifacts from `.github/workflows/seed-snapshots.yml`).
5. Run a short `smoke` trial per engine (not headline) to validate adapter operations and invariants.

## Phase 1 — Measurement (about 20-24h)

- 72 runs: 6 engines × 2 tiers × 2 modes × 3 trials.
- Per run: reset snapshot (~1m) + start/health (~1m) + 14m envelope + collect (~1m) ≈ 17m.
- 72 × 17m ≈ 20.4h. Add stack switches (~1h) and retries (~2-3h). Tight but fits 36h.
- Balanced engine order to spread thermal drift. Record host memory/CPU and OOM kills with every run.
- Any OOM or invariant failure is a real result/typed retry, not a silent pass.

## Phase 2 — Report (1-2h)

- `python3 scripts/report.py --results results --out results/report`.
- Review Tables A-E, provenance, known gaps, and "where we lost".
- Do not hand-edit ratios.

## Cut list if schedule slips (in order)

1. Retry once on OOM/incomplete; if still failing, record `incomplete`/`N/A` with evidence.
2. Reduce Tier A failing engines to `N/A/OOM` rather than reducing the stack.
3. If adapters are not live-verified, publish their results as `static-only / not measured`; do not fabricate.
4. Do not cut trials from 3 to 2 for headline engines without recording the protocol change.
