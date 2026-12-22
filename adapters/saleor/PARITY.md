# Saleor parity

Scope: `adapters/saleor/` only. This document states what is really supported,
what is partial and what is an explicit gap. It is evidence, not a claim of
equal capability with another platform.

## Canonical operations

| Operation | Status | Evidence / mapping |
|---|---|---|
| `init` | supported | `shop` + `channel` probe; fails on an inactive channel or a required operation declared N/A |
| `seed` | supported | Admin GraphQL dataset seed from `dataset.yaml` + `BENCH_*` overrides; snapshot-build path only (guarded once a snapshot exists). `fixtures/seed.sh` also sets customer+staff passwords through the Django shell |
| `reset` | partial | `fixtures/reset.sh` (via `ctx.runFixture`/`ctx.execFile` or local): validates `snapshot.json` dataset hash/profile/counts + `SHA256SUMS`, restores DB, sanitizes non-seed payment state, ANALYZEs, restores media inside the app container, flushes Redis. Fails loudly on missing/mismatched snapshot; never re-seeds; no host destructive fallback |
| `login` | supported | `tokenCreate` JWT access + refresh; customer, guest bootstrap and admin/staff identities. Measured login is **one attempt** (no login retry in the auth family); setup traffic keeps setup-only retries |
| `logout` | partial | discards the caller's local tokens only (`revoked:false`). It **never calls `tokensDeactivateAll`**, which revokes every JWT token of the user and would drop every VU sharing an admin identity |
| `catalogList` | supported | `products(first, after, channel)` cursor page |
| `productDetail` | supported | `product(id, channel)`; unknown id = `PRODUCT_NOT_FOUND` expected negative |
| `search` | supported | `products(search:)` PostgreSQL full-text search (no Algolia app) |
| `cartAdd` | supported | `checkoutCreate` + `checkoutCustomerAttach` + `checkoutLinesAdd`; productId resolves to the canonical first variant (or explicit `variantIndex`), **no per-session round-robin**; missing added line = `LINE_NOT_ADDED` |
| `cartUpdate` | supported | `checkoutLinesUpdate` (`qty <= 0` deletes the line); unknown line = `LINE_NOT_FOUND`; invalid qty = `QUANTITY_INVALID` |
| `cartRemove` | supported | `checkoutLinesDelete`; a line still present after the mutation = `LINE_NOT_FOUND` |
| `couponApply` | supported | `checkoutAddPromoCode` |
| `checkout` | supported | email + shipping/billing address + delivery method + `checkoutComplete`; `prepaid` and `cod` accepted, other methods are a typed gap. Returns `orderId`, `orderNumber`, `chargeStatus`, `paymentMethod`, `paymentState`, `paymentCaptured:false`. Unknown addressId/shippingMethod are typed expected negatives |
| `pay` | partial | Adapter-mediated mock-gateway fallback. COD: `captured:false`, `naReason: offline_cash_on_delivery`, no transaction created. Prepaid: gateway intent/confirm, then `transactionCreate` records the charged TransactionItem; `captured:true` only when both succeeded, and a lost confirm is reconciled by intent read-back (never retried). Requires the benchmark admin/staff token for `transactionCreate` (documented fallback, no standalone payment app). An already-captured order is reported honestly from its charge state |
| `orderRead` | partial | customer/staff `order(id)`; unknown order = `ORDER_NOT_FOUND`; guest has no order token (gap) |
| `adminRead` | partial | products, orders, customers, vouchers, checkouts, channels, warehouses, shippingZones, productTypes, dashboard, auditLog. `auditLog` is partial (homepageEvents order-activity feed, not a security audit log) |
| `adminMutate` | partial | product.update/delete, variant.update, order.confirm/cancel/markPaid/fulfill, stock.update, voucher.create, customer.update, channel.metadata; `order.refund` is an explicit gap |
| `invariants` | supported | `invariants.sql` via `ctx.sql` or `psql`; named counters; a missing canonical row is an error, never coerced to 0; deadlocks needs a runner baseline delta |
| `refresh` | supported | explicit `tokenRefresh` token rotation; tagged as auth work; never an implicit refresh/replay inside another operation |
| `register` | partial | `accountRegister` creates an unconfirmed user and returns no session; confirmation mail is async |
| `forgotPassword` | partial | `requestPasswordReset`; email is async and the token is never in-band |
| `snapshot` | supported | sanitizes non-seed payment state, `pg_dump` custom format + media tarball + `snapshot.json` metadata + checksums |

### Explicit gaps and why

- **Per-session logout**: Saleor exposes only `tokensDeactivateAll`; the JWT
  design has no per-token blacklist. It is not called (it would revoke every
  VU's admin session access).
- **Guest order read**: `order(id)` needs an authenticated owner or staff.
  `order_order.checkout_token` exists in the schema, but the public `order`
  query has no token argument, so a guest cannot redeem it.
- **Prepaid capture**: `transactionCreate` requires an app/staff token
  (`HANDLE_PAYMENTS`); there is no customer-callable capture endpoint and no
  standalone payment app is deployed. The adapter therefore uses the
  benchmark admin/staff token as a documented adapter-mediated fallback
  (`socket.json` `payment.fallback`) to record a mock-gateway capture.
- **Order refund**: the fake provider creates a staff-owned `TransactionItem`
  with no app to execute a refund. `transactionRequestAction` only records a
  request, and the legacy `orderRefund` works on `Payment` rows that the
  Transactions path never creates.
- **Payment fault injection**: prepaid confirms use the gateway's deterministic
  3% fault schedule; there is no inbound Saleor webhook receiver (see below).
- **Registration / password reset**: the account or token is only delivered by
  asynchronous email.
- **Staff TOTP pool**: Saleor 3.23 has no TOTP/2FA. 64 staff identities are
  seeded (`bench-staff-0001..0064`) and published as `staffIdentities` evidence;
  the harness `staffPool` shape is not emitted because its validator requires a
  non-empty `totpSecret` and no TOTP secret is fabricated. The adapter uses a
  supplied per-VU staff identity and caches the login; otherwise it shares the
  configured admin account. Admin-auth is excluded from comparative scoring
  until the harness supports optional TOTP.

## Oracle mapping (`oracles.json`)

Status: **6/7 core oracles render** against the snapshot (`engine: postgres`,
`dialect: postgresql`). `matrix.yaml` and `runner/` are unchanged.

Two ordered temp views derive the missing semantics from real tables:

- **`saleor_order`** (`order_order` + `payment_transactionitem` +
  `payment_transactionevent`): exposes the real order columns plus `paid_at`
  and `gateway_payment_id`, taken only from a `charge_success` event that Saleor
  includes in calculations on a transaction with `charged_value > 0`.
  Authorizations, pending charges, refunds and info events cannot be mistaken
  for a capture.
- **`saleor_payment_event`** (`payment_transactionevent` joined to
  `payment_transactionitem` on `transaction_id`): exposes `order_id`,
  `event_type` (the real type), `outcome` (computed from the real type:
  successful types included in calculations = `applied`, failure types =
  `rejected`, else `observed`), `amount`, `gateway_id` and `created_at`.
  `capture_event_pattern` is the quoted LIKE pattern `'%charge_success%'` and
  `applied_outcome` is the constant `applied`; both describe that schema
  semantic rather than renaming a column.

Mapped through the views: `orders_table`, `payments_table`, `order_paid_at`,
`order_gateway_payment_id`, `payment_event_type`, `payment_outcome`,
`payment_amount`, `payment_gateway_id`, `payment_created_at`,
`capture_event_pattern`, `applied_outcome`. Refunds remain
`order_ordergrantedrefund` (`amount_value`, `status`, `created_at`), and
`captured_statuses` is `'full','overcharged'` (never `partial`).
`pending_order_status` is the real status `unconfirmed`; Saleor's
post-payment `unfulfilled` is a fulfillment state, not payment-pending, so
using it would turn every long-lived paid order into a false violation.

`payment_event_applied_twice` uses the canonical definition (capture/charge
event with an applied outcome, grouped by gateway payment id). This adapter
binds `payment_gateway_id`, `payment_outcome=applied`,
`payment_event_type`, `capture_event_pattern='%charge_success%'`. The runner
SQL block must require `payment_gateway_id` + `payment_outcome` (the current
block in `runner/sql/commerce-oracles.sql` does not yet bind them; runner owner
must add them to `@requires` so the mapping is genuinely exercised).

Snapshot results (after `fixtures/sanitize-seed-state.sql` removes the old
stray fake-provider charge and all non-seed payment rows; the repository
snapshot is sanitized on restore and before any new dump):

| Oracle | Value | Status |
|---|---:|---|
| `paid_without_capture` | 0 | ok |
| `refund_exceeding_capture` | 0 | ok |
| `negative_net_paid` | 0 | ok |
| `payment_event_applied_twice` | 0 | ok (under the canonical definition; runner SQL must add the gateway/outcome requires) |
| `captured_not_received_open_beyond_bound` | 0 | ok |
| `pending_payments_older_than_bound` | 0 | ok |
| `terminal_state_regressed` | — | N/A |

`payment_state_census` is `ok` (needs only the order payment status; the clean
snapshot has 50000 orders with `charge_status=none`, 0 paid_at, 0 gateway ids,
0 transaction events). `payment_fault_classification` remains N/A (no fault
token).

Still unsupported, with reasons in `oracles.json`:

| Key | Why |
|---|---|
| `status_event_from`, `status_event_to` | `order_orderevent` has a type + JSON parameters, no from/to status pair. `terminal_state_regressed` stays N/A rather than inventing a sequence. |
| `payment_fault_token_regex`, `payment_fault_scenarios_json` | No payment fault seam (the adapter has no gateway token or webhook deliveries). |

## Identity pools

- **customerPool: 512** (`email` + user id), configurable with
  `SALEOR_CUSTOMER_POOL_SIZE` (alias `BENCH_CUSTOMER_POOL_SIZE`), derived from
  the snapshot's 5000 `bench-customer-*` users. Covers the 300 VU cap; the real
  ceiling is `BENCH_CUSTOMER_COUNT` seeded customers.
- **productPool: 1000** (`{id, slug}`), configurable with
  `BENCH_PRODUCT_POOL_SIZE`, derived from the snapshot's 2000 products.
- **staffIdentities: 64** (`bench-staff-0001..0064@example.invalid`) seeded by
  `fixtures/seed.sh` with `SALEOR_STAFF_PASSWORD`; carried in `handles.json` as
  evidence. `staffPool` is not emitted (no TOTP; harness validator requires a
  `totpSecret`). `adminRead`/`adminMutate` accept a supplied staff identity and
  cache a per-VU login; without one the single configured admin account is
  shared (declared limitation; admin-auth excluded from comparative scoring).

## Payment seam

- Model: Saleor Transactions API (`payment_transactionitem` /
  `payment_transactionevent`), recorded after a shared mock-gateway capture.
- Intent: checkout creates an unpaid order; `pay` creates a gateway intent for
  the order total with a deterministic idempotency key.
- Capture: gateway confirm, then `transactionCreate` stores the charged
  TransactionItem (admin/staff token, documented fallback). `captured:true` only
  when both succeeded; a gateway capture Saleor cannot record is refunded
  best-effort and fails loudly.
- COD: supported as an unpaid order (`charge_status none`,
  `paymentState cash_on_delivery_pending`); `pay` returns `captured:false` +
  `naReason offline_cash_on_delivery` and never creates a transaction.
- Verify: `pay` re-reads the order and reports the real `chargeStatus`; an
  already-captured order (by this or an external app) is reported
  `captured:true, alreadyCaptured:true, replayed:true` without a second charge.
- Fault scenarios: **supported** for prepaid confirms (deterministic 3%
  `http_500` / `timeout_504` / `delayed_duplicate`). A lost confirm is
  reconciled by reading the intent back, never by retrying the confirm. There is
  no inbound Saleor webhook receiver, so webhook recovery is N/A with a reason.
  Duplicate-capture races are still measured by `duplicate_captures`.

## Throttles and client IP

- Saleor has no DRF-style throttle table. The real limits are the login-failure
  backoff in `saleor/account/throttling.py` (per IP and per IP+user; no env
  switch) and the GraphQL query-cost ceiling
  (`GRAPHQL_QUERY_MAX_COMPLEXITY`, default 50000).
- Login failure backoff has no configuration switch, so `BENCH_THROTTLES=off`
  cannot disable it; `compose.throttle-off.yml` only raises the query-cost
  ceiling (never to 0) and aligns forwarded-address attribution. Per-VU
  `X-Forwarded-For` (`BENCH_SIMULATE_CLIENT_IPS=1` + runner-set
  `BENCH_TRUST_CLIENT_XFF=1`) gives each VU its own backoff bucket; without it
  all VUs share one bucket. Measured login is a single attempt and does not
  retry/backoff inside the auth family.
- `get_client_ip()` trusts `X-Forwarded-For` directly. Redis is flushed by
  `fixtures/reset.sh` between runs.

## Snapshot and reset

- `fixtures/.snapshot` is verified: `snapshot.json` (dataset hash/counts/seed,
  dataset.yaml spec hash, `profile: shared`, file checksums) and `SHA256SUMS`
  (dump, media, snapshot.json). **The checked-in local snapshot predates
  dataset.yaml v2 (currency/prices/1-based identities/shared media) and its
  metadata records the v1 spec hash: reset therefore fails loudly with a
  dataset-spec mismatch until it is rebuilt with `BENCH_FORCE_SEED=1` +
  `fixtures/snapshot.sh`.**
- `fixtures/reset.sh` fails loudly if any of snapshot.json/saleor.dump/
  media.tgz/SHA256SUMS is missing or the dataset hash/profile differs. It
  verifies checksums, restores DB, runs `sanitize-seed-state.sql` (removes all
  payment transaction rows and resets order charge state to `none`, clearing the
  old stray charged order), runs `ANALYZE`, restores media **inside the app
  container** (there is no host-side destructive fallback) and flushes Redis.
  It never seeds and never regenerates media.
- `fixtures/snapshot.sh` runs the same sanitize step, dumps DB + media, writes
  `snapshot.json` and `SHA256SUMS`. A clean snapshot has 0 paid_at, 0 gateway
  ids and 0 transaction events.
- `fixtures/seed.sh` refuses to run when a snapshot exists unless
  `BENCH_FORCE_SEED=1`.
- Media: the seeder uploads the canonical `media/bench-product.png` **once**
  and attaches that URL to every other product with
  `productMediaCreate(mediaUrl: ...)`, matching the peers' one-physical-file
  cardinality (N logical media rows over one image). The existing snapshot
  predates this change (legacy 10k per-product files) and must be rebuilt with
  `BENCH_FORCE_SEED=1` + `snapshot.sh` before a media-sensitive run; no media
  workload is enabled in `matrix.yaml`.

## Dataset shape (dataset.yaml v2, aligned with Medusa)

- `dataset.yaml` (schema commerce-bench/dataset/2) is authoritative once it
  describes this generation (fixed seed 42); while the core document still
  carries the previous generation's seed, its counts are ignored and only its
  raw spec hash is recorded (the adapter's `CANONICAL_DATASET`/socket contract
  applies). `BENCH_*` overrides: `BENCH_PRODUCT_COUNT`, `BENCH_VARIANTS_PER_PRODUCT`,
  `BENCH_CATEGORY_COUNT`, `BENCH_CUSTOMER_COUNT`,
  `BENCH_ADDRESSES_PER_CUSTOMER`, `BENCH_HISTORICAL_ORDER_COUNT`,
  `BENCH_STAFF_POOL_SIZE`, `BENCH_HOT_PRODUCT_COUNT`, `BENCH_COUPON_COUNT`,
  `BENCH_SEED` (canonical; `BENCH_DATASET_SEED` remains as an alias; fallback
  fixed seed 42). dataset.yaml's `downscale.env` also names the seed
  `BENCH_SEED`, and the runner uses it for the k6 schedule seed; the first
  non-empty name wins, so `BENCH_SEED` takes precedence over the alias).
  Counts+seed are hashed (`datasetHash`); the raw dataset.yaml spec hash
  (`datasetSpecHash`) is recorded in `snapshot.json` and reset fails on either
  mismatch or profile mismatch.
- Identity (1-based per dataset.yaml deterministic_ids): product slug/name
  `bench-product-00001` / `Bench Product 00001`; variant sku
  `bench-product-00001-s`/`-l`, names Small/Large; customer email
  `bench-customer-00001@example.invalid`; staff username `bench-staff-0001`
  (1-based, 4 digits); categories `Bench Category 01..50` (3-level tree).
- Money: currency INR (2 decimals), prices entered tax-inclusive with 0%
  standard tax class; variant slot 1 = 19.99, slot 2 = 24.99, further slots =
  base 19.99. Shipping Standard/Express/Economy = 49.00/149.00/29.00.
- Coupons: 100 active + 2 expired. Active groups: 10 single-use percentage 10
  (`BENCH-ONCE-01..10`, usage_limit 1), 80 percentage 10 (`BENCH-PCT10-01..80`),
  10 fixed 100.00 (`BENCH-FIXED100-01..10`); expired: percentage 10
  (`BENCH-EXPIRED-1`) and fixed 50.00 (`BENCH-EXPIRED-2`). Legacy handles
  `BENCH-ONCE`, `BENCH-PCT10`, `BENCH-FIXED100` are aliases for the first code
  of their group (no duplicate voucher rows). The platform code is the handle;
  role/type/value follow dataset.yaml.
- Historical orders: 50000 (or override), one line item qty 1, status
  UNFULFILLED (Saleor rejects FULFILLED without fulfillment objects, which are
  not seeded), externalReference `ORD-2024-{index:08X}` (1-based), total 68.99
  INR (19.99 base + 49.00 standard shipping carried on the single line).
  **Normalisation gap:** the canonical fixture is delivered/fulfilled, but
  `orderBulkCreate` does not create TransactionItem/TransactionEvent or
  fulfillment objects here, so both the fulfilled state and historical payment
  evidence (applied capture event + gateway id) are NOT seeded; the order is
  unpaid in Saleor's payment tables. Declared here and in capabilities.json
  rather than fabricated.
- Hot/cold: first `hotProducts` (200 canonical, 10% of products and scaled
  proportionally when products is downscaled) get 100,000 stock per variant;
  the rest 1,000,000 per variant.
- Media: one canonical file (70 B PNG sha256 `c414cd0e...`) uploaded once and
  referenced by all products.
- Tax classes: two native classes/rates (Bench Standard 0%, Bench Reduced 10%),
  standard default on products.

## What a peer reviewer should verify

1. That `oracles.json` derives `order_paid_at` / `order_gateway_payment_id` only
   from a successful charge event in the `saleor_order` view, never from a
   renamed base column, and that every still-omitted key has a reason.
2. That `pay` never reports a capture without both a gateway confirmation and a
   stored charged Saleor TransactionItem: COD returns captured:false and creates
   no transaction; a lost confirm is reconciled by read-back, never retried; the
   admin-token recording fallback is documented in socket.json.
3. That `logout` never calls `tokensDeactivateAll` and returns `revoked:false`.
4. That measured `login` is a single attempt, `refresh` is explicit only, and
   no workload operation silently refreshes/replays on 401.
5. That `cartAdd` uses the canonical first-variant rule (no round-robin) and
   unknown product/variant/line/address/shipping/order ids are typed expected
   negatives.
6. That `fixtures/reset.sh` verifies snapshot metadata + checksums, fails fast,
   restores media inside the container, sanitizes non-seed payment state, and
   never calls the seed or image upload path.
7. That `invariants.sql` has a zero baseline on the clean snapshot and named
   counters; `deadlocks` is reported as a cumulative value with the runner
   baseline-delta contract documented.
