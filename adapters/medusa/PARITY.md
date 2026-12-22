# Medusa parity

Scope: Medusa 2.24.3 in this adapter's stack. Parity here means **equally
evidenced**, not equally capable: every canonical operation is either really
supported or an explicit, reasoned gap, and correctness/identity/observability
evidence exists wherever the schema supports it. Nothing in this document was
produced by starting a stack or sending load.

## Canonical operations

| Operation | Status | Evidence / reason |
|---|---|---|
| `init` | supported | `GET /health`; capabilities returned (`adapter.js init`). |
| `seed` | partial | Requires `ctx.runFixture()` / `ctx.execFile()` (fixtures/seed.sh); a harness ctx without that hook raises a typed capability gap. |
| `reset` | partial | Requires `ctx.runFixture()` / `ctx.execFile()`; snapshot-only, fails loudly on missing/mismatched snapshot metadata; never falls back to a re-seed. |
| `catalogList` | supported | `GET /store/products` with offset cursor; unit test. |
| `productDetail` | supported | `GET /store/products/{id}`; 404 is a typed expected negative; unit test. |
| `search` | **partial** | `GET /store/products?q=` (Postgres filter). `POST /store/search` needs a search module/index that this stack does not configure. |
| `login` | supported | Customer `POST /auth/customer/emailpass` + `/store/customers/me`; admin/staff `POST /auth/user/emailpass`; unit test. |
| `refresh` | **partial** | No refresh token in this stack. Re-authenticates with the session email and the shared fixture password, then replaces the JWT. It is an explicit renewal operation (tagged auth work), never a hidden re-login inside another operation; no server-side token rotation. |
| `logout` | **partial** | Bearer JWTs are stateless; there is no revoke endpoint. The adapter discards the token locally and reports `revoked:false`. |
| `register` | supported | `POST /auth/customer/emailpass/register`, then `POST /store/customers` with the bearer token; unit test. |
| `forgotPassword` | **gap (N/A)** | Medusa sends the reset token through a notification provider; outbound notifications are disabled and the token is never returned in-band. The exported function raises a typed gap. |
| `cartAdd` | supported | `POST /store/carts`, `POST /store/carts/{id}/line-items`; null-session cart id kept in `ctx.state`; canonical first variant (or explicit `variantIndex`); no `cart.items[0]` fallback; missing line is `LINE_NOT_ADDED`; unit test. |
| `cartUpdate` | supported | `POST /store/carts/{id}/line-items/{line_id}`; unknown line is a typed expected negative; invalid qty is `QUANTITY_INVALID`; unit test. |
| `cartRemove` | supported | `DELETE /store/carts/{id}/line-items/{line_id}`; unit test. |
| `couponApply` | supported | `POST /store/carts/{id}/promotions`; unit test. |
| `checkout` | supported | Address → shipping method → payment collection/session → cart complete. `payment_method` `prepaid`/`cod`; an unknown method is a typed gap; unknown addressId/shipping method is a typed expected negative. Returns `orderId`, `orderNumber`, `orderStatus`, `paymentMethod`, `paymentState`, `paymentCaptured:false`. Guest contact uses an explicit email or a documented synthetic per-VU guest email (`bench-guest-<uuid>@bench.invalid`), never a shared `BENCH_CUSTOMER_EMAIL`; unit test. |
| `pay` | **partial** | Customer/storefront path only. COD: `captured:false`, `naReason: offline_cash_on_delivery`, verifies order, **no transaction/capture**. Prepaid: the Store API strips `payment_collection`, so the adapter captures through the benchmark-only order seam `POST /bench/orders/{id}/capture` (resolves the payment server-side with `query.graph`; official `capturePaymentWorkflow` + mock-gateway provider), never admin credentials; `POST /bench/payments/{id}/capture` is the payment-id variant. `captured:true` only after the order re-read shows capture evidence. Without the seam/provider it is a typed gap. Gateway faults are real failures. |
| `orderRead` | partial | `GET /store/orders/{id}` with a signed-in customer bearer token; 404 is an expected negative. A guest has no order token, so guest `orderRead` is a typed capability gap (never an admin proxy). |
| `adminRead` | **partial** | Allow-listed Admin API resources (`orders`, `products`, `customers`, `payments`, `returns`, `refunds`, `fulfillments`, ...). `dashboard` and `auditLog` are explicit N/A gaps: Medusa has no such Admin API resources. Uses a supplied per-VU staff identity (cached per VU) else shared admin. |
| `adminMutate` | supported | Allow-listed actions plus composite `order.refund` (payment refund) and `order.fulfill` (fulfillments). Native return/claim/exchange creation and carrier shipments are not exposed. |
| `adminBulkPrice` | supported | `POST /admin/products/{id}/variants/batch`; explicit per-variant prices or a percent/amount delta resolved from `GET /admin/products/{id}`. |
| `adminBulkStock` | supported | `POST /admin/inventory-items/location-levels/batch` with inventory item ids (stock is inventory-level data in Medusa). |
| `adminOrdersPage` | supported | `GET /admin/orders` with limit/offset/order/fields and an offset cursor. |
| `adminExportCsv` | **partial** | `POST /admin/orders/export` returns `202 {transaction_id}`; the CSV is delivered asynchronously by Medusa's export/notification pipeline, not in the HTTP response. |
| `invariants` | **partial** | Requires SQL access (`ctx.runSql`, `ctx.db.query` or `psql`). Named canonical counters plus payment/order-state counters; a missing canonical row raises `INVARIANT_RESULT_INCOMPLETE`, never 0; deadlocks needs a runner baseline delta. Two methodology checks are N/A with a reason (no stock ledger, no webhook event table). |

## Oracle mapping

`adapters/medusa/oracles.json` is a **proposal** for the runner (matrix.yaml
and runner/ are unchanged). It declares three ordered temporary views:

| View | Real evidence it computes |
|---|---|
| `bench_oracle_orders` | `"order"` → latest `order_payment_collection`/`payment_collection`; `payment.captured_at`; `capture`/`refund` row totals; latest `order_summary.totals` `current_order_total` (fallback `original_order_total`). `payment_status` is the collection status until money rows exist, then `captured`/`partially_refunded`/`refunded` from row totals. `gateway_payment_id` is `NULL` because Medusa has no order-level gateway id. |
| `bench_oracle_payments` | One row per real money event: `capture` rows (`event_type='capture'`, `outcome='applied'`) and `refund` rows (`event_type='refund'`, outcome from `refund.status`), linked to the order through `payment` → `payment_collection` → `order_payment_collection`. |
| `bench_oracle_refunds` | `refund` → `payment` → `payment_collection` → `order_payment_collection` → order. It only adds the missing order link; amount/status/created_at stay refund columns. |

| Key | Status | Binding / reason |
|---|---|---|
| `orders_table` | mapped | `bench_oracle_orders` |
| `order_id` | mapped | `id` |
| `order_status` | mapped | `status` (real `"order".status`) |
| `order_payment_status` | mapped | `payment_status` (computed by the view) |
| `order_total` | mapped | `total` (from `order_summary.totals` JSON) |
| `order_paid_at` | mapped | `paid_at` (`max(payment.captured_at)`) |
| `order_created_at` | mapped | `created_at` |
| `order_gateway_payment_id` | mapped | `gateway_payment_id`, always `NULL` (honest absence; no exemption is granted) |
| `payments_table` | mapped | `bench_oracle_payments` |
| `payment_order_id` | mapped | `order_id` (view-derived) |
| `payment_event_type` | mapped | `event_type` (`capture`/`refund`, the source table's meaning) |
| `payment_outcome` | mapped | `outcome` (`applied` for capture, derived from refund status) |
| `payment_amount` | mapped | `amount` |
| `payment_created_at` | mapped | `created_at` |
| `refunds_table` | mapped | `bench_oracle_refunds` |
| `refund_order_id` | mapped | `order_id` (view-derived from payment → collection → order) |
| `refund_amount` | mapped | `amount` |
| `refund_status` | mapped | `status` |
| `refund_created_at` | mapped | `created_at` |
| `captured_statuses` | mapped | `'captured','partially_refunded','refunded'` (view states meaning money was captured) |
| `pending_payment_status` | mapped | `awaiting` (real `payment_collection` value) |
| `pending_order_status` | mapped | `pending` (real `"order".status` value) |
| `terminal_order_statuses` | mapped | `'canceled'` (only provably terminal value) |
| `refund_processed_status` | mapped | `succeeded` (real `refund.status` value) |
| `capture_event_pattern` | mapped | `'capture'` (view event type) |
| `applied_outcome` | mapped | `applied` |
| `pending_order_max_age` | mapped | `24 hours` (policy bound) |
| `pending_payment_max_age` | mapped | `2 hours` (policy bound) |
| `payment_gateway_id` | unsupported | Medusa has no normalized gateway id; `payment.id` is the internal payment identity, not a PSP reference, and `payment.data` JSON cannot be verified from the snapshot. Binding it would claim a meaning it does not have. |
| `status_events_table` | unsupported | No append-only order status history table in 2.24 (`order_change` is edits, not transitions). |
| `status_event_order_id` | unsupported | Depends on `status_events_table`. |
| `status_event_from` | unsupported | Depends on `status_events_table`. |
| `status_event_to` | unsupported | Depends on `status_events_table`. |
| `status_event_id` | unsupported | Depends on `status_events_table`. |
| `status_event_created_at` | unsupported | Depends on `status_events_table`. |
| `payment_fault_token_regex` | unsupported | Medusa has no fault seam and never embeds the Cartwright `_bf1_` token. |
| `payment_fault_scenarios_json` | unsupported | No tokens exist to classify. |

Honest oracle status (corrected to match mappings):

| Oracle | Snapshot value | Status |
|---|---|---|
| `paid_without_capture` | — | **N/A** (`payment_gateway_id` unsupported; capture evidence needs a non-empty gateway id) |
| `refund_exceeding_capture` | 0 | pass |
| `negative_net_paid` | 0 | pass |
| `terminal_state_regressed` | — | **N/A** (no status history) |
| `payment_event_applied_twice` | — | **N/A** (canonical definition groups by gateway id + applied outcome; no honest gateway id) |
| `captured_not_received_open_beyond_bound` | 0 | pass |
| `pending_payments_older_than_bound` | 0 | pass |
| `payment_state_census` (aux) | `unknown: 50000` expected (historical orders have no payment rows); re-measure after seed | ok |
| `payment_fault_classification` (aux) | — | N/A (no fault token) |

Mapped count: 4/7 core oracles (`refund_exceeding_capture`, `negative_net_paid`,
`captured_not_received_open_beyond_bound`, `pending_payments_older_than_bound`).

**Runner SQL note:** the `payment_event_applied_twice` block in
`runner/sql/commerce-oracles.sql` currently declares only
`payments_table payment_order_id payment_event_type payment_amount` in
`@requires`; that omission would render it `ok` on Medusa even though the
canonical definition needs `payment_gateway_id` + `payment_outcome`. The runner
owner must add `payment_gateway_id payment_outcome` to `@requires` (Saleor
already binds both); with that change Medusa renders N/A with the
`payment_gateway_id` reason above, and the adapter test asserts that strict
render.

A synthetic check in a throwaway container (authoring phase, prior snapshot)
inserted one over-refunded payment and one captured payment without a capture
row: `paid_without_capture=1`, `refund_exceeding_capture=1`,
`negative_net_paid=1`. Baseline views returned 0 paid, 0 NULL totals, 0
payment/refund events and no impossible states; the order count must be
re-measured after the canonical (50,000 historical order) seed.

## Identity pools

`fixtures/handles.sh` reads rows that already exist; it never creates a user or
product and never touches media.

| Pool | Size | Notes |
|---|---|---|
| `productPool` | up to 1000 (default) | Existing catalogue rows as `{id,slug}`, deduped, `product`/`hotProduct` kept first. Snapshot has 2,000 products, so the cap is reached. Drives per-session Zipf selection. |
| `customerPool` | 512 (default cap) | One `{email,id}` per seeded customer (5000 canonical, `BENCH_CUSTOMER_COUNT`). One identity per VU; VUs past the end get no identity, never a shared account. |
| `staffIdentities` | 64 canonical | `fixtures/seed.sh` creates 64 staff users `bench-staff-0001..0064@example.invalid` with `BENCH_STAFF_PASSWORD`; `handles.sh` publishes them as `staffIdentities`. `staffPool: []` stays empty: Medusa admin auth is email+password with no TOTP provider, so the Cartwright `{username,totpSecret}` shape has no honest mapping and no TOTP secret is fabricated. `adminRead`/`adminMutate` accept a supplied staff identity (cached login per VU) else share the configured admin identity. Admin-auth/staff pool are excluded from comparative scoring until the harness supports optional TOTP. |

The serialized manifest is held under the 128 KiB exec budget
(`BENCH_HANDLE_MANIFEST_MAX_BYTES=131072`): product pool first, then customer
pool, then staff identities. Projected size with the real handles base, 1000
products, 512 customers and 64 staff identities stays below the cap.

## Payment seam

| Aspect | Status | Detail |
|---|---|---|
| Intent / authorize | real | Medusa payment session through the benchmark mock-gateway provider (`pp_mock-gateway_gateway`, `fixtures/medusa-app/src/modules/mock-gateway`): initiate creates a gateway intent, authorize reads its real status. |
| Capture | **real via benchmark seam** | Store API has no capture endpoint, so the app ships a token-guarded benchmark-only route `POST /bench/payments/{id}/capture` that runs the official `capturePaymentWorkflow`; the provider confirms the intent at the gateway. Admin credentials are never used for a customer payment. |
| Verify | real | Re-read the order/payment after checkout/pay; `captured:true` requires Medusa capture evidence; COD verifies the order exists. |
| COD | supported | Checkout completes the order; `pay` returns `captured:false` + `naReason offline_cash_on_delivery` and no transaction row. |
| Fault injection | **partial** | The mock gateway applies its deterministic confirm fault schedule (`http_500`, `timeout_504`, `delayed_duplicate`); failed confirms surface as real capture failures and never produce a captured payment. The legacy manual provider has no fault seam. |
| Real gateway | none | Only the local mock gateway is contacted; no real PSP and no money moves. |

## Throttle overlay

No `compose.throttle-off.yml` is needed. Medusa 2.24.3 in this stack configures
no app-level rate limiter and no login backoff, and the shared Nginx has no
`limit_req`/`limit_conn`. If a throttle module or proxy limit is added later,
an overlay in the Cartwright style becomes appropriate.

Client IP: the adapter neither sets nor strips `X-Forwarded-For`. With
`BENCH_SIMULATE_CLIENT_IPS=1` the runner injects the per-VU address into the
driver request and its fetch patch forwards it; the shared Nginx preserves it
only with `BENCH_TRUST_CLIENT_XFF=1`. No Medusa throttle keys on it.

## Snapshot / reset

- The old local snapshots and handles were deleted; the snapshot is rebuilt by
  the seed step into `fixtures/.snapshots/$BENCH_SEED_ID` (`db.dump`,
  `uploads.tar`, `publishable_key`, `snapshot.json`, `SHA256SUMS`);
  `MEDUSA_SNAPSHOT_DIR` can override it. `snapshot.json` records dataset
  hash/counts/seed, dataset.yaml spec hash, profile (`shared`), Medusa version
  and file checksums. Reset validates all of it and fails loudly on a mismatch;
  it never re-seeds.
- `reset.sh` is snapshot-only and **fail-fast**: a missing directory/file,
  missing `SHA256SUMS`/`snapshot.json`, or a dataset/profile mismatch aborts
  before any database change. It never falls back to a re-seed. On success:
  checksum verify → recreate DB → restore dump → `ANALYZE` → flush Redis →
  restore uploads from the snapshot → re-derive handles.
- Media is never regenerated. The seeder uploads the canonical
  `media/bench-product.png` **once** and reuses its URL for every product
  (same one-physical-file cardinality as peers).

## Invariants

`invariants.sql` keeps the canonical probes strict and adds row-level evidence
for the methodology checks: `oversold_units`, `orphan_active_reservations`,
`paid_without_capture` (captured payment with no capture row),
`refund_exceeding_capture` and `negative_net_paid` (refund total above capture
total per payment/collection), and
`captured_not_received_open_beyond_bound`. Two of the seven methodology checks
are N/A with a reason in the SQL: ledger/stock-movement mismatch (no
append-only stock ledger in Medusa; `inventory_level` is the single source) and
webhook recovery rate (no payment webhook event table; measured from gateway
evidence, target 100% reconciled within 60s). `terminal_state_regressed` and
`payment_event_applied_twice` are not emitted: no status-history table exists,
and repeated captures per payment are already counted by
`duplicate_captures`. Counters are named (`metric|value`); the adapter refuses
to coerce a missing canonical counter to zero. `deadlocks` is cumulative and
the runner must report a per-step baseline delta. No invariant is weakened to
make a run pass.

## Dataset shape (canonical benchmark, aligned with harness/src/dataset.js)

- The shared `dataset.yaml` (schema commerce-bench/dataset/2) mounted at
  `/bench/dataset.yaml` is the default source; `BENCH_DATASET_FILE` may point
  at another copy and a missing file is a hard error. `BENCH_*` overrides:
  `BENCH_PRODUCT_COUNT`, `BENCH_VARIANTS_PER_PRODUCT`,
  `BENCH_CATEGORY_COUNT`, `BENCH_CUSTOMER_COUNT`,
  `BENCH_ADDRESSES_PER_CUSTOMER`, `BENCH_HISTORICAL_ORDER_COUNT`,
  `BENCH_STAFF_POOL_SIZE`, `BENCH_HOT_PRODUCT_COUNT`, `BENCH_COUPON_COUNT`,
  `BENCH_PRODUCT_POOL_SIZE`, `BENCH_CUSTOMER_POOL_SIZE`,
  `BENCH_DATASET_SEED` (adapter default seed 42; dataset.yaml's
  `BENCH_SEED` name collides with the runner k6 schedule seed, so the adapter
  reads the fixed `seed` from dataset.yaml and only probes the unambiguous
  `BENCH_DATASET_SEED`). Counts+seed hash and raw dataset.yaml spec hash are
  recorded in the seed result and `snapshot.json`; reset fails on mismatch.
- Canonical defaults: 2,000 products × 5 variants, 50 categories, 200 hot
  products, 5,000 customers × 2 addresses, 50,000 historical orders, 102
  coupons, 64 staff identities, product pool 1000, customer pool 512, seed 42.
- Identity (1-based): product handle/title
  `bench-product-00001` / `Bench Product 00001`; variant sku
  `bench-product-00001-s`/`-l`/`-v3`..`-v5`, titles Small/Large/Variant 3..5;
  customer email `bench-customer-00001@example.invalid`; staff email
  `bench-staff-0001` (1-based, 4 digits); category names `Bench Category
  01..50` (3-level tree).
- Money: currency INR, prices entered tax-inclusive with 0% standard tax
  (products/orders/tax totals 0 on the standard class); variant slot 1 =
  19.99, slot 2 = 24.99, further slots = base 19.99. Shipping Standard/Express/
  Economy = 49.00/149.00/29.00 (prices 4900/14900/2900 inr cents; codes
  bench-standard/bench-express/bench-economy).
  **Tax normalisation gap:** Medusa's tax module is not configured with two
  named tax-class records; products/orders use the 0% standard rate so totals
  match the canonical formula, but the two-class API parity is not seeded
  (declared in capabilities.json).
- Coupons: 102 promotions. Active 100: 10 single-use percentage 10
  (`BENCH-ONCE-01..10`, limit 1), 80 percentage 10 (`BENCH-PCT10-01..80`),
  10 fixed 100.00 (`BENCH-FIXED100-01..10` = 10000 cents). Expired 2:
  `BENCH-EXPIRED-1` (percentage 10), `BENCH-EXPIRED-2` (fixed 50.00 = 5000
  cents). Legacy aliases `BENCH-ONCE`, `BENCH-PCT10`, `BENCH-FIXED100` resolve
  to the first code of each group; no extra promotion rows exist for them.
- Historical orders: 50,000 (or override), status completed (Medusa's fulfilled
  state, analogous to Saleor FULFILLED), one line item qty 1 at 19.99 INR and
  order summary total 68.99 INR (base + 49.00 standard shipping). **Normalisation
  gap:** no payment collection/payment/capture rows or fulfillment objects are
  seeded for historical orders, so historical payment evidence is absent (the
  payment_state_census shows them as unknown/none). Declared rather than
  fabricated.
- Hot/cold: first `hotProducts` (200 canonical, 10% of products and scaled
  proportionally when products is downscaled) get 100,000 stock per variant;
  the rest 1,000,000 per variant.
- Categories: 3-level tree with exactly `BENCH_CATEGORY_COUNT` nodes (50 -> 2
  top / 6 mid / 42 leaf; names Bench Category 01..50).
- Media: one canonical file (70 B PNG sha256 `c414cd0e...`) uploaded once and
  referenced by all products.

## What a peer reviewer should verify

1. Load the adapter (ESM) and confirm every canonical operation resolves to a
   function or a typed capability gap.
2. Run `./fixtures/reset.sh` against the snapshot and confirm it fails loudly on
   missing/mismatched metadata and never re-seeds; on a valid snapshot confirm
   uploads are restored (not regenerated) and `handles.json` is re-derived.
3. Check `handles.json` bytes < 131072, `productPool` length 1000 (or the real
   available count), `customerPool` 512 and `staffIdentities` 64.
4. Confirm no `staffPool` TOTP secret is fabricated and that the shared-admin
   fallback/per-VU staff limitation is declared.
5. Execute `invariants.sql` on the restored DB (clean run should be 0) and then
   with one synthetic violation per counter in a rolled-back transaction.
6. Confirm the oracle views are read-only `SELECT`s over real Medusa tables,
   that every remaining `unsupported` reason is accurate, and that no mapping
   renames a column to a different meaning.
7. Confirm `pay` never uses admin credentials for a customer payment and that
   COD never creates a capture row.
8. Confirm no throttle overlay is silently required and that XFF handling is
   the runner's, not the adapter's.
9. Confirm the mock-gateway provider records a capture only after a successful
   gateway confirm, and that a gateway fault surfaces as a failed capture.
10. Confirm `adminBulkPrice`/`adminBulkStock` use the real batch endpoints,
    `adminOrdersPage` paginates, and `adminExportCsv` reports its asynchronous
    nature instead of returning a fake CSV.

## Validation commands

```bash
node --test adapters/medusa/*.test.js
node harness/cli/conformance.js --platform medusa
```
