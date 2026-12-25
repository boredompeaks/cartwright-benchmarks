# cartwright-benchmarks: architecture

Status: design for a reusable, publishable harness. Nothing here is a result.

## 1. Goals and non-goals

Goals
- Same workload, same data, same edge, same database and cache, same hardware envelope for every engine.
- Every number in a published table is computed by `scripts/report.py` from raw files committed next to it.
- A skeptic can rerun one engine with one command and get the same tables within trial noise.
- A run that the harness itself broke (generator saturated, snapshot mismatch, clock skew) is marked INVALID and
  never silently reported. A run where the engine was slow is VALID and its slowness is the result.

Non-goals
- Tuning one engine beyond its own production docs. Better configs come in as reviewed PRs, applied to that engine only, and recorded in Table E.
- Measuring storefront rendering. Every engine is driven through its headless API.

## 2. Topology

```
            private network, RTT measured and recorded
 ┌─────────────┐   ┌─────────────────────────────────────────┐   ┌────────────────┐
 │ LOADGEN     │   │ SUT host (tier A 2c/2G, tier B 4c/8G)    │   │ GATEWAY host   │
 │ k6 + driver │──▶│ edge (pinned nginx) ─▶ app ─▶ PG17/MySQL8│◀─▶│ mock-gateway   │
 │ collectors  │   │                  worker ─▶ Redis 8       │   │ webhook sender │
 └─────────────┘   └─────────────────────────────────────────┘   └────────────────┘
```

`TOPOLOGY=vm` uses three hosts reached over SSH. `TOPOLOGY=cgroup` puts the three roles in separate cgroups on one host
(cpuset-pinned, no shared cores, memory-capped, swap off). Cgroup runs are labelled "single-host" in every table and
can never be mixed with VM runs in one comparison.

## 3. Repository layout

```
cartwright-benchmarks/
├── Makefile                     make run ENGINE=saleor TIER=a MODE=knee TRIALS=3
├── bench.yaml                   tiers, ladder, plateau, SLOs, mix, fault rates (one source of truth)
├── dataset/generate.py          canonical JSON, seed=42, + SHA256
├── mock-gateway/                intents, confirm, capture, refund, signed webhooks, fault injection, event log
├── edge/nginx.conf              one edge for all; knee and defense variants
├── common/postgresql.conf       one PG config for all PG engines
├── common/my.cnf                MySQL equivalent for WooCommerce
├── engines/<engine>/
│   ├── engine.yaml              versions, digests, API style, capabilities, parity notes
│   ├── compose.yml              production deployment from the engine's own docs
│   ├── compose.tier-{a,b}.yml   worker counts sized per tier from the engine's docs
│   ├── hooks.sh                 the adapter contract, shell side (section 4)
│   ├── seed/                    loads canonical JSON through the engine's own API/ORM
│   ├── payment/                 the engine-side mock-gateway plugin (section 6)
│   ├── k6.js                    the adapter contract, k6 side (section 4)
│   └── invariants.sql           the 7 checks, same column names for every engine
├── k6/
│   ├── lib/                     classification, tags, Zipf, journey tree, adapter loader
│   ├── funnel.js                open model, all buckets, ladder or constant rate
│   ├── races.js                 closed model, barrier-synced waves
│   ├── admin_bulk.js            bulk ops alone (also a bucket inside funnel)
│   └── fuzzer.js                negative traffic alone (also a bucket inside funnel)
├── scripts/
│   ├── run.sh                   one trial: restore → up → gates → warmup → window → cooldown → collect
│   ├── collect.sh               1 Hz cgroup/docker stats, pg_stat_activity sampler, before/after catalogs
│   ├── gates.py                 validity gates (section 9)
│   └── report.py                Tables A–E, knee, ratios, "where it lost"
├── tests/                       unit tests for every script and the gateway; contract tests per adapter
└── results/<run-id>/            raw k6 JSON, stats CSV, catalog dumps, gateway events, manifest
```

## 4. The adapter contract

An engine is supported when both halves pass `make contract ENGINE=x`.

Shell side, `engines/<x>/hooks.sh` (sourced, functions only):

| Function | Must do | Fails the run if |
|---|---|---|
| `up` / `down` | start/stop the full production stack incl. worker | any service not healthy in 300 s |
| `ready` | return 0 only when API answers a real read | — |
| `seed` | load canonical JSON via the engine's own API or ORM, configure tax, shipping, coupons, payment method, webhook secret | counts ≠ canonical counts |
| `snapshot` / `restore` | dump/restore DB + media; write SHA256 of the restored state's row counts | checksum ≠ seed manifest |
| `counts` | JSON of products, variants, customers, orders, coupons, total stock | — |
| `handles` | JSON the k6 side needs: ids, slugs, customer emails, coupon codes, hot SKUs for races | missing keys |
| `backlog` | number of pending background jobs (Celery, BullMQ, job_record, event table, Action Scheduler) | > 0 at window start |
| `db` | how collectors reach the DB (container, user, dbname, engine=pg|mysql) | — |
| `limits on|off` | switch the engine's native rate limiter / admission control | engine claims a limiter it does not have |

k6 side, `engines/<x>/k6.js` exports one object. Every method makes real requests through the edge, tags each request
with `cls` (endpoint class) and `svc` (`internal` or `gateway`), and returns a small state object:

```
home, list(page, category), filter(category, facet), search(term), pdp(product),
cartCreate(), cartGet(c), cartAdd(c, variant, qty), cartUpdate(c, line, qty), cartRemove(c, line),
login(customer) / refresh(session) / logout(session) / profile(session),
setAddress(c), shippingQuote(c), applyCoupon(c, code),
checkout(c) → {orderRef, intentId}        (engine creates the gateway intent server-side)
adminBulkPrice(items[100]), adminBulkStock(items[100]), adminOrderList(page), adminExport(),
fuzzTargets() → [{name, method, url, headers, body, expect:[status...]}]
```

`k6/lib/contract.js` asserts each method exists and returns the right shape; `tests/contract/` runs it against a live stack.

## 5. Parity rules every adapter must meet

| Step in checkout | Rule |
|---|---|
| Variant lookup and active check | engine's own check, not skipped by the adapter |
| Stock | reserve/decrement in the engine's transaction; no adapter-side stock math |
| Coupon | engine validates and records usage; 100 coupons, 10 single-use |
| Tax | flat 18 % on every engine, configured through the engine's own tax feature |
| Shipping | one flat table rate, configured natively, no carrier HTTP |
| Order | engine persists order, lines, status history |
| Payment | engine-side plugin creates intent server-side; k6 confirms at the gateway (the shopper's step); the gateway's signed webhook settles the payment in the engine |
| Async | engine's own worker sends the confirmation event; backlog must drain in cooldown |

Where an engine cannot meet a rule natively, the gap is written in `engine.yaml` → `parity_gaps` and printed in Table E.
No gap is ever closed by making another engine skip the step.

## 6. Payment and webhooks (the part the old harness lacked)

Gateway API (Stripe-shaped, minor units):
- `POST /v1/intents` {amount_minor, currency, reference, webhook_url} + `Idempotency-Key` → intent
- `POST /v1/intents/:id/confirm` → succeeded | failed (shopper step, `svc=gateway`)
- `POST /v1/intents/:id/capture`, `POST /v1/intents/:id/refund`
- webhook `POST webhook_url`, header `X-Mock-Signature: t=<unix>,v1=<hmac-sha256(secret, t + "." + body)>`,
  events `payment_intent.succeeded|failed|captured`, unique `event.id`; retries on non-2xx at 1, 2, 4, 8, 16, 29 s.
- `GET /v1/events` full send log; `GET /v1/stats`; `POST /v1/admin/reset {seed, profile}`.

Latency: lognormal fit to p50 120 ms / p95 350 ms (profile `spec`), or 0 ms (profile `zero`, for isolating the engine).
Faults, 3 % of intents, chosen by a seeded PRNG over the intent sequence so every engine gets the same fault sequence:

| Fault | What the gateway does | What a correct engine does |
|---|---|---|
| timeout | confirm hangs past the client timeout, then succeeds; webhook follows | settles from the webhook |
| http_500 | confirm returns 500 once; retry succeeds | k6 retries with same idempotency key; one capture |
| duplicate | webhook sent twice, 0–2 s apart | settles once |
| delayed | webhook delayed 2–5 s | settles late, order stays pending meanwhile |
| out_of_order | `captured` arrives before `succeeded` | ends captured, not reverted |
| bad_signature | first delivery has a bad signature, correct one 10 s later | rejects the first (4xx), settles on the second |
| engine_5xx | (not injected; observed) | gateway retries; recovery measured |

Engine plugins: Saleor payment app (Transactions API, sync webhooks `TRANSACTION_INITIALIZE_SESSION`/`CHARGE_REQUESTED`,
reports via `transactionEventReport`); Medusa payment module provider (`initiatePayment`, `authorizePayment`,
`capturePayment`, `getWebhookActionAndData` on `/hooks/payment/mock-gateway_mock`); Vendure `PaymentMethodHandler` +
plugin controller calling `settlePayment`; EverShop payment extension with its own webhook route; WooCommerce
`WC_Payment_Gateway` + `woocommerce_api_bench_gateway` callback. All five verify the signature, dedupe on `event.id`,
and are written to do the same work. Table D's recovery rate = injected-fault intents that reach the paid state in the
engine within 60 s, over all injected-fault intents.

## 7. Workload

Open model for everything except races. One `ramping-arrival-rate` or `constant-arrival-rate` scenario per bucket,
rates derived from one total rate R and the spec's request shares, so the realized mix is the spec's mix by construction:

| Bucket | Share | Scenario content |
|---|---|---|
| browse+search | 58 % | home, list/paginate/filter, search, PDP; Zipf s=1.1 over products; 10 % bounce |
| session+cart | 19 % | cart get/add/patch/remove on a per-VU cart |
| checkout+payment | 8 % | address, shipping, coupon 25 %, checkout, confirm 95 % / abandon 5 % |
| auth | 5 % | 80 % token reuse, 20 % fresh login; refresh, profile, logout |
| webhooks | 5 % | driven by the gateway; k6 accounts for them in the share using the gateway log |
| fuzzer | 3 % | adapter `fuzzTargets()`; expected 4xx counted as rejects, 5xx/timeouts as failures, leaks checked |
| admin bulk | 2 % | 100-SKU price and stock updates, order list pages, CSV export trigger |

The journey tree (home → list 90 % → search 35 % → PDP 75 % → add 28 % → …) drives the per-iteration branching inside
the browse, cart and checkout scenarios. `report.py` prints realized shares and fails the run if any bucket is off by
more than 2 points.

Ladder: rates are expressed as total requests/s. Default ladder per tier in `bench.yaml`; each step is a 5-minute
plateau so the knee definition (5-minute plateau) is met; the 15-minute window is three plateaus around the expected
knee (`make probe` finds it with a short ladder first; the probe is recorded and never reported).

Races (`races.js`, closed model, `per-vu-iterations` + a barrier on the gateway host that answers every VU at the same instant):
1. last units: 200 buyers on one SKU with stock 5 → exactly 5 orders, 0 negative stock
2. single-use coupon: 100 buyers apply one single-use code → ≤ 1 order uses it
3. double submit: 50 carts each submitted twice concurrently → one order per cart
4. double capture: 50 paid intents get concurrent confirm + duplicate webhook → one capture each
5. restock vs buy: an admin restocks a 5-unit item to 10 while 60 buyers check out → no negative stock, sales ≤ 15, ledger exact
Invariants run after the funnel and again after the race wave.

Modes: `knee` (native limiters off, edge unlimited), `defense-native` (each engine's own limiters as shipped),
`defense-edge` (identical nginx `limit_req`/`limit_conn` + upstream queue returning 503 with Retry-After for all).
Engines with no native limiter show "none" in defense-native; that is a finding, not a gap to paper over.

## 8. Request classification (fixes the old "dropped = invalid" bug)

| Outcome | Rule |
|---|---|
| ok | 2xx/3xx, and body has no engine error (GraphQL `errors`, `ErrorResult`, Woo `code`) |
| rejected | any 4xx on fuzzer requests, or a business rejection the adapter declares (out of stock, coupon used) |
| shed | 429, or 503 with Retry-After |
| fail | 5xx (except 503 + Retry-After), network error, client timeout (10 s) |
| fail_4xx | a 4xx (or GraphQL error / ErrorResult on a 200) the adapter did not declare; reported as its own column |
| fail_leak | fuzzer request answered 5xx, or a stack trace / SQL text in the body |
| dropped | k6 `dropped_iterations` (engine too slow to free a VU): counted in true-failure %, never makes a run invalid |

The headline knee judges the SLO on all buckets except fuzz (a fixed rule in report.py). Fuzz 5xx and leaks are reported in Tables A and D;
the all-traffic knee from the original spec is shown beside the headline.

## 9. Validity gates (run is INVALID, rerun, report the reason)

Calibration: `make calibrate` measures each adapter's requests per iteration per bucket and divides arrival rates by it,
so the realized request mix is the spec's mix for every engine. The admin pool (100 cold products) takes bulk stock writes
and is never bought by checkout traffic, which keeps the stock ledger exact.


- generator CPU > 80 % of its cores for > 10 s, or k6 exit ≠ 0, or k6 OOM
- snapshot checksum ≠ manifest; counts ≠ canonical
- background backlog > 0 at window start
- RTT p95 > 1 ms between loadgen and SUT edge (VM topology; 300 TCP connects)
- clock skew > 50 ms between hosts (ssh `date`, best of 7 samples, error bound subtracted)
- webhook retries never count toward the mix (first deliveries only)
- gateway did not see every intent the engine created (lost sends)
- realized mix off by > 2 points

## 10. Collection

1 Hz: per-container CPU and RSS (from cgroup files, not `docker stats` CLI), host steal and iowait.
1 Hz: `pg_stat_activity` (states, `wait_event_type='Lock'` samples → lock wait ms), MySQL `performance_schema` equivalent.
Before/after: `pg_stat_user_tables`, `pg_statio_user_tables`, `pg_stat_database` (deadlocks, conflicts), `pg_stat_wal`,
`pg_stat_statements` (reset at window start; top 3 by mean time > 50 ms), `/proc/diskstats` for IOPS.

## 11. Reporting

`report.py` reads only `results/` and `bench.yaml`. Tables A–E as in the spec plus:
- per-trial values and median with min–max, never a single trial;
- ratios against a baseline engine chosen in `bench.yaml` (Cartwright when present, otherwise none);
- cost columns from `prices.yaml` (instance type, $/month, source URL, date); blank if prices.yaml is empty;
- "Where it lost": every metric where the baseline is worse than any competitor, generated, not written.

## 12. Per-engine plan, known problems, parity gaps

Saleor 3.23 (Python/Django/GraphQL, Celery)
- Run: uvicorn workers per Saleor docs, Celery worker + beat, Redis cache; `DEBUG=False`.
- Payment: Transactions API with a payment app; staff tokens lack HANDLE_PAYMENTS, so only the app may report events.
- Problems seen: `LOGIN_ATTEMPT_DELAYED` throttles fresh logins (auth bucket must reuse tokens 80 %);
  checkoutComplete is heavy (tax, shipping, stock allocation in one call); pg_dump must match server major version.
- Native limiter: none for API traffic (login delay only).

Medusa v2 (2.24, Node/TS, workflows, Redis event bus)
- Run: `medusa start` in production mode, worker mode `worker` as a second process, Redis event bus + cache + workflow engine.
- Payment: payment module provider; checkout completes the cart, payment is authorized then captured by the provider on
  webhook; admin capture is not used.
- Problems seen: single Node process saturates one core (cluster mode is not in Medusa's docs: noted, not added);
  publishable API key header on every store call; `fields=` param changes query cost a lot, so the adapter uses the docs' default.
- Native limiter: none.

Vendure 3.6 (Node/TS/NestJS/GraphQL, job queue)
- Run: server + separate worker, `BullMQJobQueuePlugin` or DB job queue per docs; DefaultSearchPlugin index must be
  built before snapshot.
- Payment: `PaymentMethodHandler` returns Authorized with the intent id; webhook controller settles.
- Problems seen: collections need filters to have products; ErrorResult union types return 200 (classifier must read
  `__typename`); job_record backlog must be empty at snapshot.
- Native limiter: none.

EverShop 2.4 (Node/Express/GraphQL+REST, event processor)
- Run: the official image pinned by digest plus the payment extension, production build made in the image; `evershop
  start` is one web process that forks EverShop's event-subscriber and cron processes.
- Payment: `engines/evershop/app/extensions/bench-gateway`, built like EverShop's own Stripe module: checkout makes the
  order (payment pending), the intent comes from the order's total, and the shopper's return and the signed webhook both
  read the intent and pay the order once under a row lock.
- Seed: EverShop's own services (products, variant groups, customers, coupons) and its importOrder for history.
- Problems seen: GraphQL resolver errors and refused coupons answer 500; malformed JSON answers 500 (a real finding);
  createCart answers the cart uuid without hyphens; order numbers come from max(order_id)+1 and collide under concurrent
  checkouts; no stock ledger (the seed records a baseline for the invariants).
- Native limiter: yes, per client IP and hardcoded (/api 120 requests a minute), so it cannot be switched off in knee
  mode. Every engine sees one client address per virtual user; requests over the limit are counted as shed.

WooCommerce 11.4.1 on WordPress 7.2 (PHP 8.3, Apache mod_php, MySQL 8.4, Action Scheduler) — "Agency alternative" row
- Run: the official WordPress image (Apache with mod_php) + OPcache, Redis object cache, HPOS on, a cron container that runs
  wp-cron.php every 10 s for Action Scheduler. WooCommerce and Redis Object Cache come from wordpress.org zips, sha256 pinned.
- Payment: a `WC_Payment_Gateway` plugin; `process_payment` makes the intent; the webhook (`woocommerce_api_<id>`, HMAC) and
  the shopper's return (a REST route with the order key) pay the order once under a MySQL named lock, reading the paid state
  from the database (the persistent object cache can serve a stale order).
- Storefront: the Store API with its Cart-Token (no nonce needed when the token is sent); signed-in shoppers log in through
  wp-login.php and use the wp_rest nonce. Admin: WC REST v3 with an Application Password; the price batch is one variations
  batch per product.

Cartwright main at 66d1a46 (Django 5 + DRF, gunicorn, PostgreSQL 17, Redis, Celery worker and beat) — baseline row
- Run: Cartwright's own backend Dockerfile, built from the pinned commit, with a thin overlay (`bench` app: settings, one URL,
  the payment adapter and the seed commands). Production settings, DEBUG off; TLS redirect and secure cookies off because the
  edge speaks plain HTTP. Workers and admission control get the SUT's CPU count.
- Payment: Cartwright's `ProviderAdapter` seam (`PAYMENT_PROVIDER_ADAPTER`) points at a bench adapter for the mock gateway.
  The gateway's signed webhook is checked, translated to the provider shape Cartwright expects and handed in-process to
  Cartwright's own webhook view, re-signed with its webhook secret, so its verify, dedupe and capture code all run.
- Storefront: `/api/v1/store` with CSRF from the cookie; guests carry the guest order token; signed-in shoppers use JWT access
  and refresh tokens. Admin: staff JWT after a trusted-device MFA login; prices go through product PATCH, stock through
  bulk-stock deltas.
- Limiters: adaptive admission control (503 + Retry-After) and DRF throttles (429 + Retry-After). `limits off` for the knee
  mode, as shipped for defense-native. Both answers count as shed.
- Problems seen: plugins must be in the image, not the DB snapshot; historical orders seed at about 5 a second; MySQL, so
  Table C uses MySQL counters (labelled).
- Native limiter: Store API rate limiting exists, off by default; it stays off.

## 13. What the old repo got wrong that this design fixes

- dropped iterations reported as invalid runs → section 8
- no webhooks, so idempotency and recovery were never tested → section 6
- adapter-specific workarounds hidden in shared code → everything engine-specific lives in `engines/<x>/`
- seeding that deleted volumes on failure → seed never runs `down -v`; it stops and leaves the stack for inspection
- host tools assumed (pg_dump version) → all DB tools run inside the engine's DB container
