# Adapter socket

Every engine fits the same socket. The socket is deliberately split into two layers:

1. **Manifest (`adapters/<engine>/socket.json`)** — declarative: identity, category, stack, pins, tier profiles, capabilities, known gaps, snapshot commands, invariant paths.
2. **Operation module (`adapters/<engine>/adapter.js`)** — executable: maps the fixed operation names to the platform's REST/GraphQL/plugin calls.

The k6 harness never knows whether the engine is REST, GraphQL, Node, Python, PHP, or a plugin. It calls operation names through the adapter driver.

## Fixed operations

| Group | Operations |
|---|---|
| Config | `init`, `home` (config fallback allowed) |
| Catalog | `catalogList`, `search`, `productDetail` |
| Cart | `cartGet`, `cartAdd`, `cartUpdate`, `cartRemove`, `couponApply` |
| Auth | `login`, `refresh`, `logout`, `profile` |
| Checkout | `checkout`, `pay`, `webhook` |
| Admin | `adminBulkPrice`, `adminBulkStock`, `adminOrdersPage`, `adminExportCsv` |
| Correctness | `raceOversell`, `raceCoupon`, `raceDoubleCapture`, `fuzz` |

A capability is `supported`, `partial`, or `na`. `partial`/`na` must include a reason and evidence path. Missing admin bulk/CSV or tax support is declared, never hidden.

## Manifest shape

```json
{
  "schema": "cartwright-benchmarks/socket/1",
  "engine": "saleor",
  "category": "self-hosted-headless-commerce",
  "stack": "Python/Django/GraphQL/PG/Redis/Celery",
  "pins": {
    "git_sha": "...",
    "image_digests": ["sha256:..."],
    "db": "postgres:17.12-alpine@sha256:...",
    "cache": "redis:8.12.2-alpine@sha256:..."
  },
  "tiers": {
    "a": { "vcpu": 2, "memory_gib": 4, "swap_gib": 0 },
    "b": { "vcpu": 4, "memory_gib": 8, "swap_gib": 0 }
  },
  "payment": { "mode": "mock-gateway", "plugin": "adapters/saleor/payment" },
  "seed": { "snapshot": "fixtures/.snapshot", "restore": "fixtures/reset.sh" },
  "invariants": "invariants.sql",
  "known_gaps": []
}
```

## Payment seam

All engines use the local mock gateway (`mock-gateway/`) with deterministic latency and a 3% fault schedule. The gateway protocol is documented in `mock-gateway/README.md`. If an engine cannot call the gateway natively, its adapter provides a thin payment plugin under `adapters/<engine>/payment/`; the plugin is benchmark-only and pinned with the adapter.

## Seeding seam

- Canonical dataset: `dataset/generate.py` -> deterministic JSON (`seed=42`), counts from `dataset.yaml`.
- Each adapter owns `seed` and `snapshot`/`restore`.
- Seed once per engine; snapshot; restore per trial.
- CI may build snapshots in parallel via `.github/workflows/seed-snapshots.yml`; local runs restore those artifacts or local snapshots.
