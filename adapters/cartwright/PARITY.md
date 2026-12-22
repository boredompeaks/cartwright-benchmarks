# Cartwright parity record

Scope: `adapters/cartwright/**` only. Pinned Cartwright `0.1.0` at
`6668a35b6c29d76542b5b7f183f6b84d90624ad2` (sibling checkout HEAD, Django 6.1
/ DRF). This document records what is really supported, what is partial and
what is an explicit gap, with the route/schema evidence. It is evidence, not a
claim of equal capability with another platform.

No stack was started, no dataset was seeded and no load was sent in this phase;
everything below is verified statically against the backend urlconfs/views/
models plus Node unit/mock tests. Live conformance is the orchestrator's step
(`node adapters/cartwright/conformance-live.js`).

## Canonical operations

| Operation | Status | Evidence / mapping |
|---|---|---|
| `init` | supported | `GET /health/`, `GET /api/v1/store/config/`, `GET /api/v1/store/products/?page=1`; fails on a false database/media check or a required operation declared N/A/unsupported |
| `seed` | supported | `fixtures/seed.sh`: `manage.py migrate` + `manage.py shell < fixtures/seed.py` (ORM bulk writes). Reads the adapter's canonical dataset (mirrored in socket.json) + BENCH_* env overrides, fixed seed 42, deterministic IDs/SKUs/order numbers/TOTP, media hash-check against `media/MANIFEST.json`, idempotent with `BENCH_FORCE_SEED=1`, writes handles.json (0600) + dataset-metadata.json |
| `reset` | supported | `fixtures/reset.sh`: verifies snapshot metadata + SHA256SUMS + snapshot_hash + dataset.yaml spec hash + profile/seed/count overrides, restores DB dump/media/handles, flushes Redis; **never reseeds**, hard-fails missing/mismatched snapshot |
| `login` | supported | Customer `POST /api/v1/account/storefront/login/`; staff `POST /api/v1/account/login/` with per-identity TOTP; bootstrap `GET /api/v1/store/cart/`; pre-minted access accepted |
| `logout` | supported | `POST /api/v1/account/logout/` blacklists only the presented refresh token; no shared-admin logout |
| `refresh` | supported | `POST /api/v1/account/token/refresh/` explicit operation only, tagged `family=auth operation=refresh`; no transparent 401 refresh/replay anywhere |
| `register` | partial | `POST /api/v1/account/register/` creates inactive account; verification mail async, token not in-band |
| `forgotPassword` | partial | `POST /api/v1/account/password-reset/` requires explicit email; token delivered asynchronously, not in-band |
| `catalogList` | supported | `GET /api/v1/store/products/?page=N`; `PRODUCTS_PAGE_SIZE=20` identical both profiles; nextCursor numeric page |
| `productDetail` | supported | `GET /api/v1/store/products/{slug}/`; bare numeric productId -> canonical slug (1 -> bench-product-00001); unknown -> typed `PRODUCT_NOT_FOUND` |
| `search` | supported | `GET /api/v1/store/products/?search=` (PostgreSQL trigram; no separate search service); non-empty query required |
| `cartAdd` | supported | `GET /cart/` bootstrap + `GET /products/{slug}/` resolve + `POST /cart/ {product_id, variant_id, quantity}`; first active variant (Small); unknown product/variant typed expected negative; returns explicit `lineId` |
| `cartUpdate` | supported | `PATCH /api/v1/store/cart/{item_id}/ {quantity}`; explicit lineId required; unknown line -> typed 404 expected negative |
| `cartRemove` | supported | `DELETE /api/v1/store/cart/{item_id}/`; explicit lineId required; unknown line -> typed 404 expected negative |
| `couponApply` | supported | `POST /api/v1/store/cart/coupon/ {code}`; explicit code required; invalid/expired/unknown -> typed 400 expected negative |
| `checkout` | supported | `GET /api/v1/account/addresses/` + `POST /api/v1/store/orders/checkout/`; creates order pending payment (`pending` prepaid / `cod_pending` cod), returns `orderId/orderNumber/paymentStatus/paymentMethod/captured:false`; `payment_method` prepaid|cod else capability gap; unknown/missing addressId typed negative; guest needs explicit email + address fixture |
| `pay` | supported | `GET /orders/{id}/`, `POST /orders/payment/`, `POST /orders/payment/verify/` customer path via local fake provider only (never admin creds); adapter-mediated shared gateway intent/confirm first when `MOCK_GATEWAY_URL` is set (references forwarded as X-Bench-Gateway-* headers); COD -> `captured:false`, no provider call; already paid -> `alreadyPaid:true`; unknown orderId -> typed `ORDER_NOT_FOUND` before provider |
| `orderRead` | supported | account `GET /orders/{id}/` (numeric), guest `GET /orders/guest/{order_number}/` + `X-Guest-Order-Token`; unknowns typed `ORDER_NOT_FOUND` |
| `webhook` | partial | `POST /api/v1/webhooks/razorpay/` delivers a caller-supplied raw body + `X-Razorpay-Signature` (and optional event id). The adapter does not canonicalise the shared gateway's events; 400 is a typed expected negative, 503 means no webhook secret. |
| `adminRead` | supported | `GET /admin/orders/?page=&page_size=` (JSON, measured resource, pagination supported), `/admin/orders/{id}/` (JSON), `/admin/health/` (JSON); `/admin/dashboard/` and `/admin/audit-log/` render HTML (partial for structured JSON, bounded text); unknown resource typed capability gap; requires per-VU staff identity |
| `adminMutate` | supported | `order.fulfill`, `order.cancel`, `order.refund` (Idempotency-Key + reason; fake provider refunds), `inventory.adjust`, `product.create`, `product.update`, `product.delete`; unknown action typed capability gap; unknown target/precondition typed expected negative. Cancelling a delivered seeded historical order is a genuine 409, not emulated |
| `adminBulkPrice` | partial | No bulk JSON endpoint: bounded per-product PATCH fan-out (max 100), non-atomic, per-item results |
| `adminBulkStock` | partial | No bulk JSON endpoint: bounded per-product inventory-adjustment fan-out (max 100), non-atomic |
| `adminExportCsv` | na | Admin API is paginated JSON orders only; no CSV export endpoint |
| `invariants` | supported | `invariants.sql` via ctx.sql / psql / docker compose exec db; named counters for the seven methodology checks + harness alias/diagnostics; missing metric -> -1; deadlocks raw cumulative with runner delta contract |
| `snapshot` | supported | `fixtures/snapshot.sh`: dump + media + handles + metadata + SHA256SUMS + snapshot_hash recorded in dataset-metadata.json |

Explicit gaps/limitations: no Category model (flat category string), no tax
model (2 canonical tax classes are N/A, gross/tax-inclusive prices), search is
trigram not a search service, admin dashboard/auditLog are HTML, guest checkout
needs explicit email/address fixtures, admin refund is staff-only, local fake
payment provider only.

## Shared contract decisions

1. **Checkout/pay boundary.** `checkout` places the order (pending payment /
   `cod_pending`) and never captures; `pay` performs the customer/provider
   path. The checkout result includes `orderId`, `orderNumber`, `paymentStatus`,
   `paymentMethod` and `captured:false`.
2. **COD.** Checkout with `payment_method: cod` creates a COD order; `pay` on a
   COD order returns `captured:false, verified:true, naReason:"offline_cash_on_delivery"`
   with no provider call; `orderRead` verifies the persisted `cod_pending` state.
3. **No admin credentials in `pay`.** Only the customer session/guest token and
   the local fake provider seam are used. Admin/refund paths are separate.
4. **No hidden 401 refresh/replay.** Removed from the HTTP helper; the explicit
   `refresh` operation is the only rotation path and is tagged as auth. The
   runner driver additionally strips refresh credentials from workload
   operations. Non-idempotent mutations are never auto-replayed.
5. **No silent fallbacks.** Removed: synthetic Mumbai address for unresolved
   ids, invented `Bench ...` address/phone values, per-session synthetic guest
   email, first/last cart-line default, default `BENCH-PCT10` coupon, default
   `search` term, default `forgotPassword` email. Unknown
   addressId/productId/lineId/orderId produce typed expected-negative or
   capability-gap errors with clear messages; errors preserve stacks/causes.
6. **Per-VU identity pools.** `staffPool` 64 (`bench-staff-NNNN` + derived
   per-identity TOTP secret; VU n -> staffPool[n-1]), `customerPool` 512,
   `productPool` 1000 (`{id, slug}` resolves numeric id first so bare-numeric
   productDetail is exercised). Past the pool end a VU gets no identity; admin
   reads fail closed with a capability gap instead of sharing a TOTP identity.
7. **Throttle/XFF policy.** Documented in `capabilities.json` and README:
   default per-VU distinct client IPs (`BENCH_SIMULATE_CLIENT_IPS=1` in
   `.env.example`, runner derives `BENCH_TRUST_CLIENT_XFF=1`, `NUM_PROXIES=1`
   one Nginx hop); `compose.throttle-off.yml` and `compose.capacity.yml` carry
   identical DRF scope/backoff values; throttle-off never disables auth,
   validation, permissions or durability; Redis flush between runs clears
   throttle state.
8. **Fault seam.** Deterministic `_bf1_<scenario>_<hmac16>` token as a suffix
   on the gateway **payment** id (gateway **order** id stays clean so
   `razorpay_order_id` reference gate is honest; `razorpay_payment_id` is the
   oracle's `order_gateway_payment_id`). Provider signature validation accepts
   valid tokens and defers fault behaviour to `fetch_payment_record` /
   `create_refund`/`fetch_refund` so Cartwright's real error mapping
   (503 unavailable / 400 mismatch / refund refusal) applies. Evidence rows in
   `faults.jsonl` keep intended plan and observed result side by side, with
   stack; provider stderr carries `bench-payment-fault` traces.
9. **Shared mock gateway.** The adapter calls `POST /v1/intents` and
   `POST /v1/intents/{id}/confirm` at `MOCK_GATEWAY_URL` before Cartwright's
   payment/verify, forwards `X-Bench-Gateway-Intent-Id`/`-Payment-Id` headers and
   records `payment.fallback` (adapter-mediated) in `socket.json`. The
   Cartwright provider seam stays `bench_fake_payment.py`; when the gateway URL
   is unset the adapter keeps the fake-provider-only path. `RAZORPAY_WEBHOOK_SECRET`
   is non-empty in compose/.env.example so the webhook endpoint is not 503.

## Identity pools

| Pool | Size | Source / limitation |
|---|---:|---|
| `productPool` | 1000 | Seeded products first N ordered by id, `{id, slug}`; `handleOf` resolves id; no products created |
| `customerPool` | 512 | Seeded `bench-customer-*` first N ordered by username, `{username, email, id}`; VU n = entry n-1; fail closed past end |
| `staffPool` | 64 | Seeded `bench-staff-NNNN` with `TOTPDevice` per identity; secret derived deterministically from `BENCH_STAFF_TOTP_SECRET` + username; VU n = entry n-1; fail closed past end |
| address fixture | 1 canonical handle with object | `handles.address` = `{handle, address:{label,line1,line2,city,state,postal_code,country,phone,full_name}}`; manifest fixture resolution for guest/VU address handle; unknown id still rejected |

TOTP replay watermark is per user; one identity per admin VU avoids collisions.
The adapter refuses password-only staff login and requires `totpSecret` for a
supplied staff identity.

## Dataset parity

The benchmark's canonical dataset is seed 42 with 2,000 products x 5 variants,
50 categories, 5,000 customers, 50,000 historical orders, 100 active coupons
(10 single-use + 80 percentage + 10 fixed) plus 2 expired, 64 staff identities,
200 hot products, `productPoolSize` 1000 and `customerPoolSize` 512. Cartwright's
adapter mirrors that contract in `socket.json`/`adapter.js`/`fixtures/seed.py`;
the core `dataset.yaml` remains the benchmark-owned document and this adapter
does not edit it. Index-deterministic IDs/SKUs/order numbers/TOTP, hot/cold
rules, INR currency with 19.99/24.99 prices, flat 0% tax (Cartwright has no tax
model: declared gap), shipping 49/149/29, canonical media (70 bytes sha256
`c414cd…`), customer/staff/address rules and explicit BENCH_* env overrides:
`BENCH_SEED`, `BENCH_PRODUCT_COUNT`, `BENCH_VARIANTS_PER_PRODUCT`,
`BENCH_CATEGORY_COUNT`, `BENCH_HOT_PRODUCT_COUNT`, `BENCH_COLD_STOCK`,
`BENCH_HOT_STOCK`, `BENCH_CUSTOMER_COUNT`, `BENCH_ADDRESSES_PER_CUSTOMER`,
`BENCH_HISTORICAL_ORDER_COUNT`, `BENCH_STAFF_POOL_SIZE`,
`BENCH_CUSTOMER_POOL_SIZE`, `BENCH_PRODUCT_POOL_SIZE`,
`BENCH_COUPON_ONCE_COUNT`, `BENCH_COUPON_PERCENT_COUNT`,
`BENCH_COUPON_FIXED_COUNT`, `BENCH_COUPON_EXPIRED_COUNT`.

`fixtures/seed.py`/`seed.sh` implement all of them (canonical defaults, quick
values in `.env.example`). `fixtures/dataset-metadata.json` records seed,
counts, profile, env, canonical spec sha256, media sha256 and the snapshot
record; `snapshot.sh` captures DB + media + handles + metadata + checksums; and
`reset.sh` verifies all of it and fails loudly on missing/mismatched profile,
seed, counts or spec hash, never reseeding.

## Oracle mapping (`oracles.json`)

Status: all 7 core oracle blocks and both auxiliary blocks render for the
`postgres` dialect; the matrix duplicate mapping still works but is superseded
by `adapters/cartwright/oracles.json` when present (runner/collect.js prefers
the adapter file). **Live execution of the oracles against a seeded snapshot is
not yet run in this phase**; static render is tested.

One compatibility view is declared:

- **`bench_payment_events`**: unions real `orders_paymentevent` deliveries
  (real `event_type`/`outcome`/`gateway_payment_id`) with the verify-written
  capture on `orders_order` (`paid_at` + `razorpay_payment_id`, emitting
  `event_type='order.settled'`, `outcome='applied'`). Cartwright has no Payment
  table: its verify path writes the capture onto the order row, while
  PaymentEvent holds webhook deliveries. Deriving the order capture row makes
  `paid_without_capture`/pending-payment evidence see real verify captures
  without inventing a second webhook event or matching `capture_event_pattern`
  twice.

Mapping highlights: `orders_table=orders_order`,
`order_payment_status=payment_status`, `order_total=total_amount`,
`order_paid_at=paid_at`, `order_gateway_payment_id=razorpay_payment_id`,
`payments_table=bench_payment_events`, `refunds_table=orders_refund`
(`amount`/`status`/`created_at`), `status_events_table=orders_orderstatusevent`
(`from_status`/`to_status`/`id`/`created_at`), `captured_statuses =
'captured','partially_refunded','refunded'`, `pending_payment_status=pending`,
`pending_order_status=pending`, `terminal_order_statuses =
'delivered','cancelled'`, `refund_processed_status=processed`,
`capture_event_pattern='%captur%'`, `applied_outcome=applied`,
`pending_order_max_age=24 hours`, `pending_payment_max_age=2 hours`,
`payment_fault_token_regex=_bf1_([a-z][a-z0-9_]*?)_[0-9a-f]{16}` and
`payment_fault_scenarios_json` matching the nine fake-provider scenarios.

Caveats: the generic runner SQL's `payment_event_applied_twice` groups
payments_table by `(order_id, event_type, amount)` without an outcome/pattern
filter; on this schema `bench_payment_events` keeps last-order captures as
`order.settled` (does not match `%captur%`) and PaymentEvent capture rows are
unique per seeded order, so the current dataset does not collide, but the runner
SQL should still filter `payment_outcome='applied' AND event_type LIKE
capture_event_pattern` per its documented definition. `matrix.yaml` still
carries a duplicate Cartwright mapping; it should be removed/synced by the
orchestrator (not edited here).

## Invariants

`invariants.sql` emits named `metric|value` rows (runner consumes names; no
positional counters). The seven methodology checks:

- `negative_stock`: product/variant stock or StockMovement `stock_after` < 0.
- `oversold_orders`: active, unexpired `StockReservation` rows summed per
  `(product_id, variant_id)` key before comparing with variant stock (product
  stock for legacy NULL-variant holds), then distinct affected orders counted.
- `duplicate_captures`: surplus applied capture events per order and per
  gateway payment id, plus one `razorpay_payment_id` across several orders.
- `coupon_over_burn` (`coupon_reuse` alias): order-row redemptions on
  **non-cancelled** orders above a coupon's `usage_limit`, plus redemptions
  after an expired coupon's `valid_until` (`used_count` never read).
- `orphan_reservations`: active holds that are expired, on a
  cancelled/delivered order, or on an order already payment-final.
- `ledger_mismatch`: current variant/product stock vs the latest
  `StockMovement.stock_after`, plus consecutive movements where
  `stock_after != previous_after + delta`.
- `webhook_recovery`: **N/A (-1)** because Cartwright stores no injected-fault
  ledger with timestamps; the "reconciled within 60s" rate comes from
  gateway/faults.jsonl evidence. `webhook_recovery_pending` counts persisted
  deliveries that never applied and were not followed by an applied event.
- `deadlocks` (diagnostic): raw cumulative `pg_stat_database.deadlocks`; the
  runner replaces it with `raw - db-before baseline` (clamped at 0) and records
  `{raw, baseline, delta, available}` in invariants.json.
- `duplicate_cart_lines`: diagnostic only.

The adapter returns named keys with a missing metric as `-1` (the runner's N/A
sentinel), never 0. The shared runner recognises only its legacy five-counter
vocabulary, so the extra methodology rows land in its `unknown_rows` quality
note instead of being silently dropped.

## Fixtures / compose / tuning

- `compose.yml`: memory budget includes Nginx and migrate and sums to **3904
  MiB ≤ 4096** (backend 1280, worker 640, beat 192, db 1024, redis 256, migrate
  256, nginx 256), `memswap_limit == mem_limit`, DB/Redis/app ports loopback-
  only, postgres/redis digest-pinned; backend image is a local build from the
  pinned sibling source commit (manifest must record image ID); all app
  containers are non-root (Cartwright Dockerfile USER appuser). `PRODUCTS_PAGE_SIZE=20`
  and `DEFAULT_CURRENCY=INR` identical in all profiles.
- oob vendor Gunicorn defaults are 2 workers x 4 threads (matches backend
  script/runbook); tuned is 4 x 8 for the 4-vCPU slice, kept consistent across
  compose.yml/.env.example/compose.tuned.yml/tuning.md and explicitly labelled
  untested until the A/B sweep. Celery 2 -> 4.
- `compose.capacity.yml` and `compose.throttle-off.yml` carry identical DRF
  scopes (including `PAYMENT_THROTTLE_RATE`) and login-backoff values; capacity
  additionally sets Gunicorn 4x8; overlays are never layered twice. Client-IP
  default policy is per-VU distinct IPs via `BENCH_SIMULATE_CLIENT_IPS=1`
  (runner derives `BENCH_TRUST_CLIENT_XFF=1`), `NUM_PROXIES=1`.

## What a reviewer should verify live

1. `fixtures/seed.sh` with canonical env then quick env (`BENCH_FORCE_SEED=1`)
   emits both markers, media hash matches `media/MANIFEST.json`, handles size
   `< 128 KiB`, staffPool 64 with unique secrets, customerPool 512, productPool
   1000, couponAliases map to the first of each group, address object present.
2. `fixtures/snapshot.sh` writes dump/media/handles/metadata/SHA256SUMS and
   records snapshot_hash; `fixtures/reset.sh` fails with a missing metadata file
   or a changed `dataset.yaml`/profile/count env, restores DB/media/handles when
   matching, and never reseeds.
3. `node adapters/cartwright/conformance-live.js` (stack up, `.env` loaded):
   unknown product/address/line/order rejections, bare numeric productDetail,
   prepaid checkout -> pay -> orderRead captured, COD checkout -> pay
   captured:false -> orderRead cod_pending, explicit refresh/logout, distinct
   per-VU staff logins, adminRead orders + unknown resource gap, adminMutate on
   a pending order, invariants SQL.
4. `node runner/collect.js oracles --run-dir <dir> --platform cartwright
   --dry-run` renders all blocks from `oracles.json`; then execute against the
   snapshot and verify `bench_payment_events` sees both seeded PaymentEvents and
   live verify captures.
5. `node harness/cli/validate-config.js`, `validate-handles.js`,
   `adapters/cartwright` Node tests, `harness/cli/conformance.js --platform
   cartwright` pass.
