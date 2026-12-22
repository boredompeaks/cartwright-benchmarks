# Methodology (locked before measurement)

## Dataset

Canonical, deterministic, `seed=42`:

- 2,000 products, 10,000 variants (5 per product), 50 categories, 200 brands/attributes
- 5,000 registered customers, 50,000 historical orders
- 100 active coupons (10 single-use, 80 percentage, 10 fixed) + 2 expired fixture coupons
- Zipf traffic skew `s=1.1`; top 10% of SKUs receive ~60% of browse/cart traffic

`dataset/generate.py` is the source of truth. Adapters map it into their schemas.

## Workload mix (sums to 100% of requests)

| Bucket | Share | Executor |
|---|---:|---|
| Catalog browse & search | 58% | `constant-arrival-rate` |
| Session & cart ops | 19% | `constant-arrival-rate` |
| Checkout & payment funnel | 8% | `constant-arrival-rate` |
| Auth flows | 5% | `constant-arrival-rate` |
| Webhooks & fault injection | 5% | `constant-arrival-rate` |
| Negative / fuzzer traffic | 3% | `constant-arrival-rate` |
| Bulk admin ops | 2% | `constant-arrival-rate` |

Race waves are closed-model, barrier-synced, and reported separately from throughput.

## Run protocol

- 2m unmeasured warm-up
- 14m measured envelope: 8m ramp + 3m soak + 1m cool-down
- 3 independent trials per engine/tier/mode; median + min-max
- Clean DB snapshot restore before every trial
- One SUT at a time; k6 and mock gateway outside the SUT cgroup

## Knee definition

Highest sustained arrival rate where all hold over a 5-minute plateau:

- `p95(internal) <= 500 ms`
- `p99(internal) <= 1500 ms`
- `true_5xx_or_timeout_rate < 0.5%`
- `dropped_iterations < 1%`

## Invariants (post-load SQL, both funnel and race waves)

1. Negative stock rows = 0
2. Oversold units (`captured_qty > initial_stock`) = 0
3. Duplicate captures = 0
4. Coupon over-burns = 0
5. Orphan active reservations = 0
6. Ledger/stock-movement mismatch = 0
7. Webhook/notification recovery rate reported; target 100% of injected faults reconciled within 60s

## Parity controls

- Same Caddy/Nginx edge, same pinned PostgreSQL 17 and Redis 8 images/config, `synchronous_commit=on`, `innodb_flush_log_at_trx_commit=1` for WooCommerce.
- Production config for every engine; no dev servers, no `DEBUG=True`, no source maps.
- Tax: flat 0% everywhere unless the adapter supports a benchmark-only flat tax seam; declared in `known_gaps`.
- Same mock gateway latency/fault schedule for every engine.
- Same canonical dataset cardinality and Zipf skew.
