/**
 * Unit tests for the EverShop adapter.
 *
 * No stack is started and no load is sent: a fake ctx.fetch returns Node
 * Response objects and records every tagged request.
 *
 *   node --test adapters/evershop/*.test.js
 */

import test from "node:test";
import assert from "node:assert/strict";

import adapter, {
  CapabilityGap,
  ConfigurationError,
  adminExportCsv,
  adminRead,
  cartAdd,
  cartUpdate,
  catalogList,
  couponApply,
  createSession,
  init,
  invariants,
  login,
  productDetail,
} from "./adapter.js";

const SOCKET_OPERATIONS = [
  "init", "home", "catalogList", "search", "productDetail",
  "cartGet", "cartAdd", "cartUpdate", "cartRemove", "couponApply",
  "login", "refresh", "logout", "profile",
  "checkout", "pay", "webhook",
  "adminBulkPrice", "adminBulkStock", "adminOrdersPage", "adminExportCsv",
  "raceOversell", "raceCoupon", "raceDoubleCapture", "fuzz",
];

function jsonResponse(body, { status = 200, headers = {} } = {}) {
  return new Response(body === undefined ? "" : JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

function makeCtx(handler, overrides = {}) {
  const requests = [];
  const calls = [];
  const ctx = {
    baseUrl: "http://evershop.test",
    requestTimeoutMs: 5000,
    pageSize: 20,
    tag(meta) {
      requests.push(meta);
    },
    async fetch(url, init) {
      calls.push({ url: String(url), init });
      return handler(new URL(url), init);
    },
    env: {},
    ...overrides,
  };
  return { ctx, requests, calls };
}

function bodyOf(call) {
  if (!call?.init?.body) return null;
  try {
    return JSON.parse(call.init.body);
  } catch {
    return null;
  }
}

test("capabilities manifest declares every socket operation", () => {
  for (const operation of SOCKET_OPERATIONS) {
    const entry = adapter.capabilities.operations[operation];
    assert.ok(entry, `${operation} is declared`);
    assert.equal(typeof entry.status, "string", `${operation} has a status`);
    assert.ok(
      ["supported", "partial", "na", "n/a", "unsupported", "gap"].includes(String(entry.status).toLowerCase()),
      `${operation} status is valid`,
    );
    if (["partial", "na", "n/a", "unsupported", "gap"].includes(String(entry.status).toLowerCase())) {
      assert.ok(entry.reason || entry.notes, `${operation} gap carries a reason`);
    }
  }
  assert.equal(adapter.capabilities.platform, "evershop");
  assert.equal(adapter.capabilities.operations.adminExportCsv.status, "na");
  assert.equal(adapter.capabilities.operations.fuzz.status, "na");
});

test("init probes the storefront GraphQL schema and tags the request", async () => {
  const { ctx, requests } = makeCtx((url, init) => {
    assert.equal(url.pathname, "/api/graphql");
    assert.equal(init.method, "POST");
    assert.match(bodyOf({ init }).query, /hello/);
    return jsonResponse({ data: { hello: "world" } });
  });
  const result = await init(ctx);
  assert.equal(result.hello, "world");
  assert.equal(result.adminGraphql, "/api/admin/graphql");
  assert.equal(requests[0].platform, "evershop");
  assert.equal(requests[0].operation, "init");
  assert.equal(requests[0].family, "platform");
});

test("catalogList shapes products and sends page/limit filters", async () => {
  const { ctx, calls } = makeCtx(() => jsonResponse({
    data: {
      products: {
        items: [{
          productId: 11,
          uuid: "u-11",
          name: "Bench Product 00001",
          sku: "bench-product-00001-s",
          price: { regular: { value: 19.99, currency: "INR" } },
          inventory: { isInStock: true, stockAvailability: 100, manageStock: true },
        }],
        currentPage: 2,
        total: 21,
      },
    },
  }));
  const result = await catalogList(ctx, null, { cursor: { page: 2, perPage: 10 } });
  assert.equal(result.items[0].id, 11);
  assert.equal(result.items[0].sku, "bench-product-00001-s");
  assert.equal(result.total, 21);
  assert.deepEqual(result.cursor, { page: 2, perPage: 10 });
  const graphqlCall = calls.find((call) => call.url.endsWith("/api/graphql?page=2&limit=10"));
  assert.ok(graphqlCall, "page and limit are on the GraphQL URL");
  const filters = bodyOf(graphqlCall).variables.filters;
  assert.deepEqual(filters, [
    { key: "page", operation: "eq", value: "2" },
    { key: "limit", operation: "eq", value: "10" },
  ]);
});

test("productDetail resolves numeric ids and SKU handles differently", async () => {
  const seen = [];
  const { ctx } = makeCtx((url, init) => {
    const body = bodyOf({ init });
    seen.push(body);
    if (body.variables.id) {
      return jsonResponse({
        data: {
          product: {
            productId: 7,
            sku: "bench-product-00007-s",
            name: "Bench Product 00007",
            price: { regular: { value: 19.99, currency: "INR" } },
          },
        },
      });
    }
    return jsonResponse({
      data: {
        products: {
          items: [{ productId: 8, sku: "bench-product-00008-l", name: "Bench Product 00008" }],
          currentPage: 1,
          total: 1,
        },
      },
    });
  });
  const byId = await productDetail(ctx, null, { productId: "7" });
  assert.equal(byId.id, 7);
  const bySku = await productDetail(ctx, null, { productId: "bench-product-00008-l" });
  assert.equal(bySku.id, 8);
  assert.equal(seen[1].variables.filters[0].key, "sku");
});

test("productDetail requires an argument", async () => {
  await assert.rejects(() => productDetail({}, null, {}), ConfigurationError);
});

test("cartAdd creates one cart and returns the real line handle", async () => {
  const { ctx, calls } = makeCtx(() => jsonResponse({
    data: {
      cartId: "11111111-1111-4111-8111-111111111111",
      count: 1,
      items: [{ uuid: "line-1", product_sku: "bench-product-00001-s", qty: 2 }],
    },
  }));
  const session = createSession("guest");
  const result = await cartAdd(ctx, session, { productId: "bench-product-00001-s", qty: 2 });
  assert.equal(result.lineId, "line-1");
  assert.equal(session.cartUuid, "11111111-1111-4111-8111-111111111111");
  const call = calls.find((c) => c.url.endsWith("/api/carts"));
  assert.deepEqual(bodyOf(call), {
    items: [{ sku: "bench-product-00001-s", qty: 2 }],
  });
});

test("cartUpdate reads the cart then sends the computed relative delta", async () => {
  const { ctx, calls } = makeCtx((url, init) => {
    if (init.method === "PATCH") {
      return jsonResponse({ data: { item: { uuid: "line-1", qty: 5 }, cartId: "cart-1" } });
    }
    return jsonResponse({
      data: {
        cart: {
          uuid: "cart-1",
          totalQty: 2,
          items: [{ cartItemId: 1, uuid: "line-1", productSku: "s", qty: 2 }],
          grandTotal: { value: 39.98, currency: "INR" },
        },
      },
    });
  });
  const session = createSession("customer", { cartUuid: "cart-1" });
  const result = await cartUpdate(ctx, session, { lineId: "line-1", qty: 5 });
  assert.equal(result.qty, 5);
  assert.equal(result.action, "increase");
  const patch = calls.find((c) => c.init.method === "PATCH");
  assert.deepEqual(bodyOf(patch), { action: "increase", qty: 3 });
});

test("couponApply only reports applied when the cart really carries the coupon", async () => {
  const { ctx } = makeCtx((url, init) => {
    if (init.method === "POST" && url.pathname.endsWith("/coupons")) {
      return jsonResponse({ data: { coupon: "BENCH-PCT10" } });
    }
    return jsonResponse({
      data: {
        cart: {
          uuid: "cart-1",
          coupon: "BENCH-PCT10",
          totalQty: 1,
          items: [],
          grandTotal: { value: 17.99, currency: "INR" },
        },
      },
    });
  });
  const session = createSession("customer", { cartUuid: "cart-1" });
  const result = await couponApply(ctx, session, { code: "BENCH-PCT10" });
  assert.equal(result.applied, true);
  assert.equal(result.code, "BENCH-PCT10");
});

test("login stores customer bearer tokens", async () => {
  const { ctx } = makeCtx(() => jsonResponse({
    data: { accessToken: "access-1", refreshToken: "refresh-1" },
  }));
  const session = await login(ctx, { user: { email: "bench-customer-00001@example.invalid", password: "pw" } });
  assert.equal(session.kind, "customer");
  assert.equal(session.accessToken, "access-1");
  assert.equal(session.refreshToken, "refresh-1");
});

test("adminRead logs in with the admin token endpoint and uses the bearer token", async () => {
  const { ctx, calls } = makeCtx((url, init) => {
    if (url.pathname === "/api/user/tokens") {
      return jsonResponse({ data: { accessToken: "admin-token", refreshToken: "admin-refresh" } });
    }
    if (url.pathname === "/api/admin/graphql") {
      return jsonResponse({
        data: { orders: { items: [{ orderId: 1, uuid: "o-1", orderNumber: "ORD-1" }], currentPage: 1, total: 1 } },
      });
    }
    return jsonResponse({}, { status: 404 });
  }, { env: { BENCH_ADMIN_EMAIL: "benchadmin@example.invalid", BENCH_ADMIN_PASSWORD: "admin-pw" } });

  const result = await adminRead(ctx, null, { resource: "orders", page: 1, pageSize: 10 });
  assert.equal(result.items.length, 1);
  const adminGraphql = calls.find((call) => call.url.includes("/api/admin/graphql"));
  assert.equal(adminGraphql.init.headers.authorization, "Bearer admin-token");
});

test("adminExportCsv is a declared gap, never a fake CSV", async () => {
  await assert.rejects(
    () => adminExportCsv({}, null, { resource: "products" }),
    (error) => error instanceof CapabilityGap && /CSV export/.test(error.message),
  );
});

test("invariants parses @invariant blocks and preserves N/A sentinels", async () => {
  const ctx = {
    async sql(statement) {
      if (statement.includes("(-1)::int")) return { rows: [{ n: -1 }] };
      return { rows: [{ n: 0 }] };
    },
  };
  const result = await invariants(ctx);
  assert.equal(result.negative_stock, 0);
  assert.equal(result.oversold_orders, 0);
  assert.equal(result.duplicate_captures, 0);
  assert.equal(result.coupon_reuse, 0);
  assert.equal(result.orphan_active_reservations, -1);
  assert.equal(result.stock_movement_mismatch, -1);
});

test("invariants without a SQL bridge is a typed capability gap", async () => {
  await assert.rejects(
    () => invariants({}),
    (error) => error instanceof CapabilityGap && error.operation === "invariants",
  );
});
