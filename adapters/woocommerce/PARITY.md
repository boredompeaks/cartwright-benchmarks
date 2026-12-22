# WooCommerce parity

Platform: WooCommerce 11.4.1 on WordPress 7.2, PHP 8.3, MySQL 8.4.13, Redis 7.4.12.
This is a static/unit integration record: no stack was started and no load was
sent in this change. "Parity" here means every canonical operation is either
really supported or an explicit, reasoned gap, with evidence wherever the
schema supports it.

## Canonical operations

| Operation | Status | Evidence |
|---|---|---|
| `init` | supported | Probes `/wp-json/` namespaces, primes a Store API nonce, optionally probes REST v3 with the consumer key. |
| `seed` | partial | `fixtures/seed.sh` -> `seed.php`; requires `ctx.exec` (typed gap without it). Refuses to reseed over an existing snapshot unless `BENCH_ALLOW_RESEED=1`. |
| `reset` | partial | `fixtures/reset.sh` verifies snapshot manifest profile/versions/sha256, restores DB + wp-content, re-applies local access values, applies the requested profile config (object cache, WP-Cron, memory), rebuilds handles/pools, records metadata/hash, flushes Redis. Requires `ctx.exec`; missing/corrupt snapshot or un-approved profile mismatch fails loudly. |
| `catalogList` | supported | `GET /wc/store/v1/products`, page/per_page, `x-wp-total`/`x-wp-totalpages`. |
| `productDetail` | supported | `GET /wc/store/v1/products/:id`; unknown id is typed expected-negative 404. |
| `search` | supported | `GET /wc/store/v1/products?search=`. |
| `login` | supported | `POST /wp-login.php` cookie session. WordPress uses `user_login` (email also accepted by core); staff uses `WOO_ADMIN_USER`/`WOO_ADMIN_PASSWORD`, no TOTP. |
| `refresh` | supported | `GET /wc/store/v1/cart` renews Nonce / Cart-Token (cart-nonce renewal, **not** an auth-token rotation). Explicit-only; no operation refreshes/replays on 401. |
| `logout` | partial | `wp-admin/profile.php` nonce scrape then `wp-login.php?action=logout`; if nonce absent only client session cleared. |
| `register` | gap | WordPress registration delivers the generated password by email; outbound mail disabled. |
| `forgotPassword` | gap | Password reset depends on email delivery; disabled by design. |
| `cartAdd` | supported | `POST /wc/store/v1/cart/add-item`; variable parent resolves to first variation (required by Store API); missing session/missing variations are typed gaps/expected negatives, never a silent skip; `lineId` null instead of last-line default. |
| `cartUpdate` | supported | `POST /wc/store/v1/cart/update-item`; unknown line key expected-negative. |
| `cartRemove` | supported | `POST /wc/store/v1/cart/remove-item`; unknown line key expected-negative. |
| `couponApply` | supported | `POST /wc/store/v1/cart/apply-coupon`; rejection is expected-negative, 200 without the coupon is `COUPON_NOT_APPLIED` (never `{applied:false}` success). |
| `checkout` | supported | `update-customer`, shipping-rate select, `POST /wc/store/v1/checkout`. Honours `payment_method` (`bench_gateway` or `cod`); returns `orderId/orderNumber/state/paymentState/captured` honestly. No synthetic address/email, no `rates[0]` shipping default; unknown addressId/shipping method expected-negative. Capture is reported only after the mock gateway confirms it. |
| `pay` | partial | Customer Store API path only; never admin credentials (missing order key is a typed gap). COD returns `captured:false`, `naReason:"offline_cash_on_delivery"`, verified after a real read, never charges. Paid order idempotent (`alreadyPaid`, never double capture). No async provider/webhook. |
| `orderRead` | supported | Store API read with key + billing email (`readVia:store-api`); REST v3 admin read (`readVia:admin-rest-v3`, `identity:admin`) only for an admin session. A guest/customer without the key is a typed capability gap; `pay` never uses admin credentials. |
| `adminRead` | supported (allow-listed) | REST v3 `orders`, `products`, `customers`, `coupons`, `reports/sales`, `reports/orders/totals`, `reports/products/totals`, `reports/customers/totals`; `dashboard` aliases `reports/sales`. `auditLog` is a gap: no audit-log REST resource. |
| `adminMutate` | partial | cancel, fulfill, refund, update_status, add_note, product create/update/stock/delete, customer update, coupon create. `order.fulfill` is only a status PUT to `completed` (no fulfilment object); unknown action/order target is a typed gap/expected negative. |
| `adminBulkPrice` | supported | Native `POST /wc/v3/products/batch` update array. |
| `adminBulkStock` | supported | `products/batch` for parents/simple; nested `products/:id/variations/batch` per parent for variations (not atomic across parents). |
| `adminOrdersPage` | supported | `GET /wc/v3/orders` with page/per_page/status/customer/orderby/order and `x-wp-total` headers. |
| `adminExportCsv` | partial | WooCommerce's CSV exporter is an admin Analytics UI action with no REST endpoint; the adapter serializes the REST orders feed to CSV and reports `platform_exporter:false`. |
| `invariants` | partial | Requires `ctx.sql` (MySQL). Seven METHODOLOGY checks plus a deadlock diagnostic; `webhook_recovery`/`deadlocks` are N/A `-1` when unreadable. |
| `fuzz` | harness-level | Adapter exposes tagged routes; malformed requests are the harness's job. |

`capabilities.json` is the machine-readable source of the same statuses,
including `tuning`, `snapshot`, `dataset` and `throttling` declarations.

## Oracle mapping (`oracles.json`)

`engine: mysql`, `dialect: mysql`. Four ordered views compute missing semantics
from real HPOS/comments rows; the runner inlines them as **CTEs**, not
TEMPORARY TABLEs.

| Key | Status | Value / reason |
|---|---|---|
| `orders_table` | mapped | `bench_orders` view over `wp_wc_orders` (`type='shop_order'`) + `wc_order_stats` + paid-date meta |
| `order_id` | mapped | `bench_orders.order_id` = `wc_orders.id` |
| `order_status` | mapped | `bench_orders.order_status` = `wc_orders.status` (`wc-*` code) |
| `order_payment_status` | mapped | `bench_orders.payment_status` **computed** from `transaction_id` (captured), unpaid order states with no transaction (pending), `wc-failed` (failed), else unpaid |
| `order_total` | mapped | `bench_orders.order_total` = `wc_orders.total_amount` |
| `order_paid_at` | mapped | `bench_orders.paid_at` = real `wc_order_stats.date_paid` or `_date_paid`/`_paid_date` meta when present, else NULL (never status/creation date) |
| `order_created_at` | mapped | `bench_orders.created_at` = `wc_orders.date_created_gmt` |
| `order_gateway_payment_id` | mapped | `bench_orders.gateway_payment_id` = `wc_orders.transaction_id` |
| `payments_table` | mapped | `bench_payment_events` view: one capture row per distinct recorded transaction id (`wc_orders.transaction_id` + `_transaction_id` meta) |
| `payment_order_id` | mapped | `bench_payment_events.order_id` |
| `payment_event_type` | mapped | `bench_payment_events.event_type` = `'capture'` (describes the transaction row) |
| `payment_outcome` | mapped | `bench_payment_events.outcome` = `'applied'` |
| `payment_amount` | mapped | `bench_payment_events.amount` = the order total tied to that transaction |
| `payment_gateway_id` | mapped | `bench_payment_events.gateway_id` = the recorded transaction id |
| `payment_created_at` | **unsupported** | WooCommerce records no payment timestamp on the transaction evidence: `transaction_id` has no time, `date_created_gmt` is order creation, and `paid_at` is an order field (persisted by current `seed.php` via `set_date_paid`) not a per-payment event timestamp. Accurate reason in `oracles.json.unsupported`. |
| `refunds_table` | mapped | `bench_refunds` view over `wp_wc_orders` rows with `type='shop_order_refund'` |
| `refund_order_id` | mapped | `bench_refunds.order_id` = `parent_order_id` |
| `refund_amount` | mapped | `bench_refunds.refund_amount` = `ABS(total_amount)`, so an unverified sign cannot invert an over-refund |
| `refund_status` | mapped | `bench_refunds.refund_status` normalized to `failed` (failed/cancelled/trash) or `processed` |
| `refund_created_at` | mapped | `bench_refunds.created_at` = `date_created_gmt` |
| `refund_processed_status` | mapped | `processed` |
| `status_events_table` | mapped | `bench_status_events` view over `wp_comments` order notes (`Order status changed from X to Y`) |
| `status_event_order_id` | mapped | `comment_post_ID` |
| `status_event_from` | mapped | parsed `from` label **normalized to `wc-*` status code** |
| `status_event_to` | mapped | parsed `to` label normalized to `wc-*` status code |
| `status_event_created_at` | mapped | `comment_date_gmt` |
| `status_event_id` | mapped | `comment_ID` |
| `captured_statuses` | mapped | `'captured'` (the `payment_status` value above) |
| `pending_payment_status` | mapped | `'pending'` (the `payment_status` value above) |
| `applied_outcome` | mapped | `'applied'` (describes the capture rows) |
| `capture_event_pattern` | mapped | `'%capture%'` (matches `event_type='capture'`) |
| `pending_order_status` | mapped | `wc-pending` |
| `terminal_order_statuses` | mapped | `'wc-completed','wc-cancelled','wc-refunded'` — same `wc-*` code vocabulary as `order_status` and the normalized status events (previously prose labels `'Cancelled','Refunded'` mismatched `wc_orders.status` codes) |
| `pending_order_max_age` | mapped | `24 HOUR` (MySQL INTERVAL form) |
| `pending_payment_max_age` | mapped | `2 HOUR` (MySQL INTERVAL form) |
| `payment_fault_token_regex` | unsupported | No asynchronous payment seam and no `_bf1_` token in WooCommerce gateway ids. |
| `payment_fault_scenarios_json` | unsupported | No fault tokens to classify. |

Coverage: **7 of 7 core oracle blocks render** (`terminal_state_regressed` is
covered by normalizing note labels to status codes; `payment_event_applied_twice`
uses the shared gateway/outcome definition). `payment_state_census` renders;
`payment_fault_classification` is N/A (no MySQL block / no fault seam).

MySQL blockers fixed in `runner/sql/commerce-oracles.sql` and validated by
`runner/test/oracles.test.js`:

- compatibility views are CTEs, never TEMPORARY TABLEs, so ERROR 1137 cannot
  arise; `pending_payments_older_than_bound` (MySQL) references its `pending`
  CTE once via a label join instead of four UNION branches;
- `payment_state_census` (MySQL) selects/group by the qualified `s.state`
  derived column so ONLY_FULL_GROUP_BY accepts it;
- `captured_not_received_open_beyond_bound` (MySQL) also uses a single CTE join;
- `payment_event_applied_twice` filters `gateway_id`/capture/applied outcome,
  matching its documented definition instead of grouping by amount.

No live DB execution is claimed in this change; it is a run-stage gate.

### paid_at reconciliation

`seed.php` calls `set_date_paid(gmdate(..., created+60))` for every one of the
50,000 historical orders, so a **fresh seed has a real non-NULL paid_at**. An
older snapshot may predate that seeder call and have NULL paid_at; that is
snapshot provenance, not a mapping gap. The view reads the real paid date when present (`wc_order_stats.date_paid`,
`_date_paid`/`_paid_date` meta) and never substitutes the order status/creation
date. `payment_created_at` stays unsupported with that reason.

## Correctness invariants

`invariants.sql` emits the seven METHODOLOGY blocks: `negative_stock`,
`oversold_units`, `duplicate_captures`, `coupon_over_burns`,
`orphan_active_reservations`, `ledger_stock_mismatch`, `webhook_recovery`,
plus the `deadlocks` diagnostic. The adapter also emits the verdict-schema
aliases `oversold_orders` and `coupon_reuse`.

- Capture evidence is a recorded transaction id (`wc_orders.transaction_id` or
  `_transaction_id` meta); equivalent to Bagisto applied `order_transactions`,
  Saleor charged `TransactionItem`, Cartwright applied `PaymentEvent`.
  `duplicate_captures` includes refunded captured orders.
- `oversold_units` compares captured units per variation against
  `bench_stock_baseline.initial_stock` (recorded at seed time).
- `coupon_over_burns` counts distinct orders per coupon against `_usage_limit`;
  cancelled/failed/trashed orders are not redemptions, refunded orders remain
  counted (canonical with Cartwright/Saleor); `_usage_count` is not read.
- `orphan_active_reservations` counts unexpired positive holds whose order is
  missing or cancelled/refunded/failed/trashed/checkout-draft.
- `ledger_stock_mismatch` is partial: WooCommerce has no stock-movement ledger,
  so it checks `wc_product_meta_lookup` against the authoritative `_stock` meta.
- `webhook_recovery` counts confirm faults not reconciled by a later
  confirm/webhook success within 60s from `bench_gateway_events`; `-1` (N/A)
  when no fault was recorded.
- `deadlocks` from `performance_schema`; unavailable -> adapter reports N/A
  `-1` and records `errors.deadlocks`, never zero.
- Block comments are stripped by the adapter before `@invariant` parsing so a
  semicolon in prose cannot truncate a statement.

## Payment seam

The benchmark-only `bench_gateway` WooCommerce plugin
(`adapters/woocommerce/payment/`) bridges to the shared mock gateway: one intent
with a stable idempotency key, then confirm. `payment_complete()` runs only for
a confirmed `succeeded` result with a `payment_id`; a fault marks the order
failed and is recorded in `bench_gateway_events`, never reported as captured.
Built-in `cod` creates an order without capture. A webhook receiver at
`/wp-json/bench-gateway/v1/webhook` verifies HMAC-SHA256 and records events but
does not replay the generic asynchronous fault plan, so payment-fault scenarios
are **partial**. COD `pay` returns `captured:false` /
`offline_cash_on_delivery` and never charges; no admin capture shortcut exists.

## Throttle overlay

None needed. WordPress/WooCommerce core applies no request-rate limit or login
backoff to the Store API, REST v3 or `wp-login.php`; there is no app-level
throttle budget to disable. `BENCH_THROTTLES=off` is a no-op for this adapter.
Per-VU `X-Forwarded-For` is honoured by Apache `mod_remoteip` when the runner
sets `BENCH_TRUST_CLIENT_XFF=1` for `BENCH_SIMULATE_CLIENT_IPS=1`; because no
app throttles exist, default per-VU XFF is optional here.

## Identity pools

- `customerPool`: 512 `{username, email, id}` entries from existing WordPress
  `customer` users (`BENCH_CUSTOMER_POOL_SIZE`, default 512). Snapshot has 5,000.
- `staffPool`: up to `BENCH_STAFF_POOL_SIZE` (default 64) `{username,
  totpSecret}` entries from the seeded `bench-staff-NNNN` administrators.
  WordPress/WooCommerce has **no TOTP second factor**, so `totpSecret` is an
  explicit placeholder (`no-totp:<login>`) the adapter never reads. Per-VU
  distinct staff identities are explicitly excluded
  (`staffPoolStatus: excluded-distinct-staff`); the base credential is
  `WOO_ADMIN_USER`/`WOO_ADMIN_PASSWORD`; admin REST uses the consumer key
  independently.
- `productPool`: 1,000 compact `{id, slug}` entries from the snapshot's 2,000
  published products, deduped, bounded by `BENCH_PRODUCT_POOL_SIZE`.

The harness assigns entry *n* to VU *n* and fails closed past the end. Compact
serialized manifest: ~82 KiB under the 128 KiB cap.

## Snapshot / reset

`fixtures/.snapshot-ci` has `db.sql.gz`, `wp-content.tar.gz` (uploads only) and
`manifest.txt` (profile `profile-neutral`, versions, sha256 hashes, counts).
`reset.sh` verifies those hashes/profile, restores DB/uploads, re-applies local
access values, **re-applies the requested/running profile config**, rebuilds
`handles.json` from the restored DB, records `fixtures/.snapshot-restore.json` +
emits `BENCH_SNAPSHOT_METADATA=`, and flushes Redis. A missing/corrupt snapshot
fails loudly; a manifest with a concrete different profile fails loudly unless
`BENCH_ALLOW_PROFILE_CONVERSION=1` (adapter `reset(ctx)` passes it explicitly;
direct script requires opt-in). `seed.sh` refuses to reseed while a snapshot
exists unless `BENCH_ALLOW_RESEED=1`. There is no silent reseed fallback.

## Images, memory, root services

- All images tag+digest pinned: MySQL 8.4.13, Redis 7.4.12-alpine, WP-CLI
  2.12.0-php8.3 in compose; WordPress 7.2-php8.3-apache as a Dockerfile build
  arg default.
- Per-service `mem_limit` = `memswap_limit`: db 1408m, web 1408m, redis 256m,
  cli 384m, cron 192m; shared Nginx 256m (runner) => total 3904m <= 4096m.
- Loopback-only app port `127.0.0.1:${BENCH_PORT}:80`; DB/Redis publish no host
  ports.
- No root services: cli/cron run as UID/GID 33:33 (web `wp_data` owner, since
  the CLI image's own www-data is uid 82 and would not own those files), with
  plain `wp` and `HOME=/tmp`, no `--allow-root`.

## Tuning overlay honesty

`compose.tuned.yml` uses literals for every tuned value (MySQL 1024M/64M/1/800/
200/8000/64M, Redis 256mb/io-threads 2) so `.env`/`.env.example` (oob/default
values + `BENCH_NGINX_MEM_LIMIT=256m`) cannot shadow tuned. Effective values are
listed in `tuning.md` and `capabilities.json.tuning`; the runner manifest must
record resolved values.

## What a peer reviewer should verify

1. `node --test adapters/woocommerce/*.test.js` passes (run it for the current
   count), including the shared conformance cases (COD checkout/pay captured:false, unknown
   address/product/line rejection, admin capture prohibition, no silent
   fallback, timeout, refresh policy, seeder/snapshot metadata, oracle SQL
   mapping/invariants, compose pin/memory/root checks).
2. `node harness/cli/conformance.js --platform woocommerce`: manifest and error
   taxonomy pass.
3. `fixtures/pools.php` only reads existing users/products (never creates rows
   or touches uploads); `fixtures/handles.json` contains `productPool` (1000),
   `customerPool` (512), `staffPool` (64) and stays under 128 KiB.
4. `invariants.sql` counters against a restored DB; no invariant was weakened.
5. `oracles.json` renders 7/7 core blocks with Woo's MySQL mapping; views are
   CTE-safe; `payment_created_at` stays unsupported with an accurate reason.
6. COD checkout creates an uncaptured order (`captured:false`), COD `pay`
   returns captured:false and never charges; `pay` never issues an admin call.
7. `compose.yml` pins every digest, sums mem limits including shared Nginx
   <= 4 GiB, and runs no root service; `compose.tuned.yml` has no `${...}`
   placeholder; `.env.example` matches intended oob/tuned behavior.

## Top remaining gaps

1. `adminMutate order.fulfill` is only a status PUT to completed (no
   fulfilment object in WooCommerce core REST).
2. `auditLog` has no WooCommerce REST resource (declared gap).
3. The generic asynchronous payment-state plan is only partially replayable
   (the mock gateway faults are propagated and recorded, but there is no
   provider-side event replay) and WordPress has no TOTP second factor
   (per-VU distinct staff excluded). Live validation of seeder/fixtures and
   MySQL oracle execution is still a run-stage gate.
