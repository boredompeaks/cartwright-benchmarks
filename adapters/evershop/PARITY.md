# EverShop parity

Scope: EverShop 2.4.0 in this adapter's stack. Parity means **equally
evidenced**, not equally capable: every operation is really supported or an
explicit, reasoned gap. Verification: unit/static tests plus a local
seed/snapshot/reset and API smoke against EverShop 2.4.0 + PostgreSQL 17; no
load was sent.

## Socket operations

| Operation | Status | Evidence / reason |
|---|---|---|
| `init` | supported | Storefront GraphQL probe `{ hello }`; reports both GraphQL paths. Unit test. |
| `home` | supported | `init` plus the first catalog page; config fallback allowed by the socket. |
| `seed` | partial | `fixtures/seed.sh` through `ctx.runFixture`/`ctx.exec`; typed gap without the runner bridge. Snapshot-first, no silent reseed. |
| `reset` | partial | `fixtures/reset.sh` through the runner bridge; verifies manifest and hashes, restores DB+media, never seeds. |
| `catalogList` | supported | `products(filters)` with EverShop's canonical `page`/`limit` collection filters. Unit test. |
| `search` | supported | `products` with the `keyword` filter (full-text `PRODUCT_SEARCH_INDEX`). |
| `productDetail` | supported | Numeric handle → `product(id)`; SKU handle → `products(sku filter)`. Unit test for both. |
| `cartGet` | supported | Storefront `cart(id)` by cart UUID. |
| `cartAdd` | supported | `POST /api/carts` on first add, then `POST /api/cart/:cart_id/items`; line handle is the cart item UUID. Unit test. |
| `cartUpdate` | **partial** | EverShop's API is relative (`action: increase|decrease`, `qty`), not absolute. The adapter reads the cart and sends one computed delta; a concurrent change can make the final qty differ. Unit test. |
| `cartRemove` | supported | `DELETE /api/cart/:cart_id/items/:item_id`. |
| `couponApply` | supported | `POST /api/carts/:cart_id/coupons`; applied only when the cart read-back carries the coupon. EverShop validates at checkout. Unit test. |
| `login` | supported | `POST /api/customer/tokens` and `POST /api/user/tokens`; guest sessions have no token. Unit test (customer), admin token path unit-tested via `adminRead`. |
| `refresh` | supported | `POST /api/customer/token/refresh` / `POST /api/user/token/refresh`; explicit only. |
| `logout` | **partial** | Bearer JWTs are stateless. The adapter clears client tokens and reports `serverSide:false`; the cookie-session logout route cannot revoke a bearer token. |
| `profile` | supported | `currentCustomer` GraphQL read and `PATCH /api/customers/me`. |
| `register` | supported | `POST /api/customers`; not auto-signed-in. |
| `forgotPassword` | N/A | EverShop emails the reset token; the benchmark disables outbound email and the token is never returned in-band. Typed gap. |
| `checkout` | supported | One `POST /api/carts/:cart_id/checkout` with addresses, shipping method/provider, payment method and email. Address handles resolve through the manifest; an unknown address is a typed expected negative. |
| `pay` | **partial** | Adapter-mediated mock-gateway fallback: create intent, confirm, read the order back. EverShop has no customer capture endpoint; admin capture is opt-in only (`ctx.config.adminCapture`). Gateway capture and order payment state are reported separately. |
| `orderRead` | **partial** | `order(uuid)` works for a customer-owned order. Guest orders need EverShop's tracking token, which checkout does not return as an order key; the adapter never proxies through admin credentials. |
| `webhook` | **partial** | EverShop has outbound webhooks (`webhook`, `webhook_delivery`) but no inbound payment-webhook endpoint. The adapter reads gateway events, verifies their HMAC, optionally delivers them to a caller URL, and reports `engineReconciled:false`. |
| `adminRead` | supported | Admin GraphQL `orders`, `products`, `customers`, `adminUsers`. `dashboard` and `auditLog` have no resource; `coupons` is a typed gap because its resolver needs a session-cookie `context.user` and bearer auth leaves it unset. |
| `adminMutate` | partial | Allow-listed: `order.cancel`, `order.refund`, `product.update`, `product.update_stock`, `coupon.create`. `order.capture` is a typed gap (bench_mock has no capture handler); no status-transition endpoint → declared gap. |
| `adminBulkPrice` | **partial** | No bulk endpoint; per-product `PATCH /api/products/:id` loop, partial counts on failure. |
| `adminBulkStock` | **partial** | Same loop with `{qty, manage_stock, stock_availability}`. |
| `adminOrdersPage` | supported | Admin GraphQL order collection with page/limit filters. Unit test. |
| `adminExportCsv` | N/A | EverShop imports CSV but exposes no export endpoint. Typed gap. Unit test. |
| `raceOversell` | partial | Adapter barrier helper: contenders create carts, add the same SKU, then check out together. Measures the real stock decrement at order placement, but is not a native race primitive. |
| `raceCoupon` | partial | Barrier helper around coupon apply + checkout; reads `coupon.used_time` when SQL is available. |
| `raceDoubleCapture` | partial | Exercises mock-gateway idempotency (one intent, two concurrent confirms). It cannot double-capture in EverShop because there is no customer capture endpoint. |
| `fuzz` | N/A | Harness-owned HTTP fuzzing; the adapter exposes no malformed-operation surface. |

## Legacy adapter operations

`adminRead`, `adminMutate`, `orderRead`, `register`, `forgotPassword`,
`invariants`, `createSession` and `serializeSession` are also exported so the
existing harness contract keeps working. `refresh` and `register` are the
optional matrix extras.

## Identity pools

- `customerPool`: seeded EverShop customers ordered by `customer_id`, one per
  VU (default 512, capped by the 5,000 seeded customers). EverShop has no
  username column; the pool carries `email` and `id`.
- `staffPool`: admin users ordered by `admin_user_id`, `totpSecret` set to
  `no-totp:<email>`.
- **Staff/admin family is excluded from comparative scoring.** EverShop 2.4
  has no TOTP provider in this stack, so admin results measure identity
  topology, not the same workload as Cartwright's per-VU TOTP identities.
- The harness assigns pool entry *n* to VU *n* and fails closed past the end.

## Payment

- `bench_mock` is registered by the benchmark-only extension mounted from
  `payment/bench-payment`. It provides no capture handler.
- `pay` calls the shared mock gateway from the adapter process (the gateway is
  outside the SUT cgroup/network), then reads the order back. This fallback is
  recorded in `socket.json`.
- No admin credentials are used by default. When `adminCapture` is explicitly
  enabled, the adapter calls `POST /api/orders/:id/capture` and reports that
  separately.
- Faults: the gateway's 3% confirm faults are returned as structured
  `gatewayFault` results; order reconciliation of a fault is not claimed.

## Dataset normalisation

| Canonical | EverShop |
|---|---|
| logical product | variant group (`variant_group`) |
| variants | product rows in the group, one per canonical slot |
| variant SKU | `bench-product-{index:05d}-{s,l,v3,…}` |
| stock per variant | `product_inventory.qty` (EverShop's real inventory table) |
| 3-level category tree | real `category.parent_id` tree with the 50 canonical categories |
| customer username | EverShop has email only; `bench-customer-{index:05d}@example.invalid` |
| staff TOTP | no TOTP in this stack → `no-totp:` placeholder, admin family excluded |
| coupon scheme | 100 active + 2 expired rows from `dataset.yaml` `coupon_scheme` |
| historical orders | `order` + `order_item` + `payment_transaction` capture rows, status completed / payment paid / shipment delivered |
| shipping methods | three core methods in an India shipping zone; handles are method UUIDs |

## Invariants

`invariants.sql` reports the canonical counters plus extras:

| Check | EverShop evidence |
|---|---|
| negative stock | `product_inventory.qty < 0` |
| oversold orders | non-canceled orders holding items of a negative-inventory product; `oversold_units` adds the magnitude |
| duplicate captures | one transaction id on multiple orders, or multiple capture ids on one order (`payment_action='capture'`) |
| coupon over-burns | actual non-canceled order redemptions beyond `max_uses_time_per_coupon`; `used_time` is not trusted |
| orphan active reservations | **N/A (-1)**: EverShop has no stock reservation table |
| ledger mismatch | captured total per order vs grand total; the stock-movement leg is **N/A (-1)** (no immutable stock ledger) |
| webhook recovery | overdue `webhook_delivery` rows older than 60 s |
| deadlocks | cumulative `pg_stat_database.deadlocks`; needs a runner baseline delta |

## Known limitations

- Direct DB seeding bypasses application validation (documented, deterministic).
- The mock gateway is not reachable from inside the SUT network.
- EverShop's customer/admin JWTs are stateless.
- The payment extension is benchmark-only and never ships.
- EverShop's per-IP rate limiter is hardcoded (300/min pages, 120/min API,
  8/15min auth). Fair load needs per-VU client IPs: `BENCH_TRUST_CLIENT_XFF=1`
  on the shared Nginx and `TRUST_PROXY_HOPS=1` in the app. Without it, one
  generator IP is capped at 2 API req/s. The limiter is a native defense, so
  the knee/defense distinction is declared rather than silently disabled.
