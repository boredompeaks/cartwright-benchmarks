# CI seeding

Seeding is parallelized in GitHub Actions, one workflow per engine:

- `.github/workflows/seed-cartwright.yml`
- `.github/workflows/seed-saleor.yml`
- `.github/workflows/seed-medusa.yml`
- `.github/workflows/seed-vendure.yml`
- `.github/workflows/seed-evershop.yml`
- `.github/workflows/seed-woocommerce.yml`

Each calls the reusable `.github/workflows/_seed-engine.yml`, which:

1. runs `adapters/<engine>/fixtures/ci-setup.sh` to create an ephemeral `.env`,
2. runs `make seed-ci ENGINE=<engine>`,
3. uploads `<engine>-seed-snapshot` (retention 3 days),
4. tears the stack down.

Seeding is not measurement. CI uses `BENCH_CGROUP_PARENT=system.slice`; local measurement still uses the tier cgroups.

## Dispatch all six in parallel

```bash
scripts/ci-seed-all.sh
# or one engine:
gh workflow run seed-saleor.yml --ref master
```

## Pull snapshots locally

```bash
scripts/pull-seed-artifacts.sh
# or one engine:
scripts/pull-seed-artifacts.sh saleor
```

Snapshots land in `adapters/<engine>/fixtures/.snapshot-ci/`. Point the adapter's snapshot env at that directory for local runs, or copy it to the adapter's default snapshot path after verifying provenance.
