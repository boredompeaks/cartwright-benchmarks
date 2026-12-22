# Vendure parity

Scope: Vendure 3.6.0 in this adapter's stack. Parity means **equally
evidenced**, not equally capable: every socket operation is either really
supported or an explicit, reasoned gap, and correctness/identity/observability
evidence exists wherever the schema supports it. Nothing in this document was
produced by starting a stack or sending load.

## Canonical operations

| Operation | Status | Evidence / reason |
|---|---|---|
| `init` | supported | Shop `activeChannel`; unit test. |
| `home` | supported | `activeOrder` + `products` + `collections`; unit test via `BenchHome` stub. |
| `catalogList` | supported | Shop `products(options:{take,skip})`, opaque offset cursor; unit test asserts `skip=1` on the second page. |
| `productDetail` | supported | Shop `product(id|slug)`; null product → typed `PRODUCT_NOT_FOUND`; unit test. |
| `search` | supported | Shop `search(input:{term,take,skip,groupByProduct})`. The stack configures Vendure's database-backed search plugin, not Elasticsearch; that is declared rather than implied. Unit test. |
| `cartGet` | supported | Shop `activeOrder`. |
| `cartAdd` | supported | `addItemToOrder`; a product handle is resolved to a variant with one cached product query. Negative quantity and insufficient stock are Vendure ErrorResults → typed expected negatives. Unit test. |
| `cartUpdate` | supported | `adjustOrderLine`; qty ≤ 0 delegates to remove. Unit test. |
| `cartRemove` | supported | `removeOrderLine`. Unit test. |
| `couponApply` | supported | `applyCouponCode` / `removeCouponCode`; invalid coupon is a typed expected negative. Unit test. |
| `login` | supported | Shop `login` for customers, Admin `login` for staff; token from `vendure-auth-token`; unit test. |
| `refresh` | **partial** | Vendure core has no refresh token. Re-authenticates from credentials cached in-process and replaces the token. Explicit auth operation only; no hidden replay inside workload operations. Unit test asserts `rotated:false`. |
| `logout` | supported | Shop/Admin `logout` invalidates the server session; local token discarded. Unit test. |
| `profile` | supported | Shop `activeCustomer` + addresses + `activeOrder`; Admin `me`. Unit test covers the customer path. |
| `register` | **partial** | `registerCustomerAccount` creates the account. In-band login only works because this stack disables verification; otherwise it returns `{registered:true, verified:false}` instead of faking a session. |
| `forgotPassword` | **N/A** | The reset token is sent by an email notification handler; outbound notifications are disabled and the token is never returned in-band. Typed gap. |
| `checkout` | supported | Customer/guest assignment → addresses → shipping method → `transitionOrderToState(ArrangingPayment)` → eligible payment methods. It stops before placing the order because Vendure places it in `addPaymentToOrder`. Unit test. |
| `pay` | supported | `addPaymentToOrder` with `bench-mock-gateway`. Plugin mode lets the handler call the gateway; adapter mode calls it first and passes a confirmed reference. A declined gateway is a typed expected negative, never a success. Unit tests cover both modes and the wrong-state path. |
| `webhook` | **partial** | No inbound webhook endpoint in this stack. The adapter polls the gateway feed, verifies HMAC-SHA256, deduplicates by event id, reconciles against Admin order records and writes an order note. Unit tests cover valid, duplicate and tampered events. Delivery to an external URL is not emulated. |
| `orderRead` | supported | A customer reads its own `activeOrder`; a staff session may read Admin `order(id)`. A guest gets a typed gap, never an admin proxy. |
| `adminRead` | supported | Allow-listed Admin queries (orders, products, variants, customers, promotions, collections, facets, shipping/payment methods, channels, stock locations). `dashboard` is N/A; `auditLog` is partial (order history/payments, not a general audit log). |
| `adminMutate` | supported | Allow-listed Admin mutations: order cancel/refund/fulfill, variant update, customer update, promotion update. Unknown actions are typed gaps. |
| `adminBulkPrice` | supported | `updateProductVariant` per id in a bounded pool. No single bulk-price mutation is assumed across Vendure versions. Unit test. |
| `adminBulkStock` | supported | `updateProductVariant(stockOnHand)` per id; delta reads first. Unit test. |
| `adminOrdersPage` | supported | Admin `orders(options)`; unit test asserts pagination and money normalization. |
| `adminExportCsv` | **partial** | Vendure core has no CSV export query. The adapter pages the real Admin orders query and serialises CSV itself. Unit test checks header and row count. |
| `raceOversell` | **partial** | Barrier-synced `addItemToOrder` on independent guest sessions; observed stock is read before/after through the Admin API. It reports accepted units above the initial stock but cannot see internal reservation timing. Unit test. |
| `raceCoupon` | **partial** | Concurrent coupon applications on independent carts; over-burn is only computed when a usage limit is supplied. Vendure may accept at apply time and reject at checkout, so both counters are returned. |
| `raceDoubleCapture` | supported | Concurrent confirms of one intent with one idempotency key; counts distinct payment ids. Unit test asserts one payment id for four confirms. |
| `fuzz` | **partial** | Deterministic invalid-input matrix (unknown product, negative quantity, bogus coupon, invalid token, malformed query). It asserts typed negatives and zero 5xx; it is not coverage-guided. Unit test checks determinism. |
| `invariants` | **partial** | Requires SQL access. Seven methodology metrics plus deadlocks/payment probes; unavailable metrics are NULL + reason. Unit test covers parsing and N/A propagation. |

## Admin family and identity topology

Vendure native auth is username/password. This stack does not require TOTP, so
staff identities are emitted as `{username, totpSecret: ''}`: an explicit
no-TOTP declaration, never a fabricated secret. One real administrator row per
seeded staff identity is created. The admin family is still declared and excluded from comparative
scoring until the harness has an explicit no-TOTP platform shape, because other
platforms require a second factor.

Throttle-off has no meaning here: Vendure core in this stack configures no rate
limiter and the shared Nginx has no `limit_req`/`limit_conn`, so there is no
`compose.throttle-off.yml` to disable anything.

## Dataset normalisation

| Canonical | Vendure mapping |
|---|---|
| categories | Collections (flat list here; Vendure supports nested collections but this seed writes one level) |
| products / variants | `product` + `product_variant`, one option group per product |
| hot/cold stock | `stockOnHand` per variant |
| customers | `customer` + native `user` with password |
| staff identities | administrators with the superadmin role |
| coupons | `promotion` with `couponCode`, usage limit and end date |
| historical orders | `order` state `OrderCompleted` (Vendure has no stored "delivered"), `order_line`, settled `payment` |
| media | **declared gap**: no asset upload in this static deliverable |

Historical orders carry one line, one settled payment, `ORD-2024-XXXXXXXX`
codes and zero tax (flat 0% standard class), matching the canonical
`19.99 + 49.00 = 68.99` shape. The order state is `OrderCompleted` because
Vendure has no `Delivered` state; the payment row is the capture evidence.

## Oracle mapping (`oracles.json`)

| Key | Vendure binding |
|---|---|
| `orders_table` | `bench_oracle_orders` over `"order"` + `payment` |
| `order_id` | `id` |
| `order_status` | `state` |
| `order_payment_status` | derived: `captured` (Settled payment), `cancelled`, else `pending` |
| `order_total` | `subTotalWithTax + shippingWithTax` (Vendure stores no order total) |
| `order_paid_at` | `max(payment."createdAt")` where state `Settled` |
| `order_created_at` | `"createdAt"` |
| `order_gateway_payment_id` | `max(payment."transactionId")` (the mock gateway payment id) |
| `payments_table` | `bench_oracle_payments` over `payment` |
| `payment_order_id` | `"orderId"` |
| `payment_event_type` | `Settled`→`capture`, `Authorized`→`authorization`, else `lower(state)` |
| `payment_outcome` | `Settled`→`applied`, `Authorized`→`pending`, `Cancelled`→`cancelled`, else `rejected` |
| `payment_amount` | `amount` |
| `payment_gateway_id` | `"transactionId"` |
| `payment_created_at` | `"createdAt"` |
| `refunds_table` | `bench_oracle_refunds` over `refund` joined to `payment` |
| `refund_order_id` | `payment."orderId"` |
| `refund_amount` | `total` |
| `refund_status` | `lower(state)` |
| `refund_created_at` | `"createdAt"` |
| `status_events_table` | `bench_oracle_status_events` over `history_entry` (`ORDER_STATE_TRANSITION`) |
| `status_event_order_id` / `from` / `to` / `created_at` / `id` | `"orderId"` / `data->>from` / `data->>to` / `"createdAt"` / `id` |
| `captured_statuses` | `'captured'` |
| `pending_payment_status` / `pending_order_status` | `pending` |
| `terminal_order_statuses` | `'Cancelled','Delivered','OrderCompleted'` |
| `refund_processed_status` | `settled` |
| `capture_event_pattern` / `applied_outcome` | `'capture'` / `applied` |
| `pending_order_max_age` / `pending_payment_max_age` | `24 hours` / `2 hours` |

Validated against the live smoke snapshot: all seven core oracles return 0
(pass) and the payment-state census is populated. `payment_fault_classification`
is N/A because Vendure gateway references carry no Cartwright fault token.

## Invariant mapping

| Methodology check | Vendure probe | Status |
|---|---|---|
| Negative stock | `product_variant.stockOnHand`/`stockAllocated` < 0 via `to_jsonb` | expressible |
| Oversold units | order line quantity vs adapter-owned `bench_stock_baseline` | expressible after seeding |
| Duplicate captures | surplus settled/authorized `payment` rows per order + over-capture vs order total | expressible |
| Coupon over-burns | placed redemptions via `order_promotions_promotion` vs `promotion.usageLimit` | expressible (Vendure 3.x has no `usageCount`) |
| Orphan active reservations | `stockAllocated > 0` with no open order line | expressible with a documented definition |
| Ledger/stock mismatch | `stock_movement` net allocation vs placed order-line quantity | expressible; `stockAllocated` is a cache that can drift |
| Webhook recovery | not SQL | **N/A in SQL**, reported by the `webhook` operation |

## Gaps

- Validated against the pinned Vendure 3.6 smoke snapshot; other minor-version
  schema differences still fall back to explicit N/A reasons via `to_jsonb`.
- No product media in the seed.
- `refresh` is re-authentication; `forgotPassword` is N/A.
- Webhook reconciliation is adapter-mediated; there is no inbound endpoint.
- CSV export is adapter-side.
- `stock_level.stockAllocated` is a denormalized cache; the ledger invariant uses `stock_movement` because Vendure 3.6 can lose concurrent counter increments.
- Admin auth is declared/excluded from comparative scoring.
