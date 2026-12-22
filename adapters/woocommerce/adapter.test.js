/**
 * Unit tests for the WooCommerce adapter.
 *
 * No stack is started and no load is sent: a fake ctx.fetch returns Node
 * Response objects and records every tagged request.
 *
 *   node --test adapters/woocommerce/*.test.js
 */

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import {
  parseHandleManifest,
  stateFromHandleManifest,
  validateHandleManifest,
} from "../../harness/src/handles.js";

import adapter, {
  CANONICAL_DATASET,
  CapabilityGap,
  ConfigurationError,
  ExpectedNegative,
  adminBulkPrice,
  adminBulkStock,
  adminExportCsv,
  adminMutate,
  adminOrdersPage,
  adminRead,
  capabilities,
  cartAdd,
  catalogList,
  checkout,
  forgotPassword,
  invariants,
  login,
  pay,
  productDetail,
  register,
  search,
} from "./adapter.js";

const CANONICAL_JOURNEY_OPERATIONS = [
  "catalogList", "productDetail", "search", "login", "refresh", "logout",
  "register", "forgotPassword", "cartAdd", "cartUpdate", "cartRemove",
  "couponApply", "checkout", "pay", "orderRead", "adminRead", "adminMutate",
  "adminBulkPrice", "adminBulkStock", "adminOrdersPage", "adminExportCsv",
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
    baseUrl: "http://woo.test",
    requestTimeoutMs: 5000,
    tag(meta) {
      requests.push(meta);
    },
    async fetch(url, init) {
      calls.push({ url: String(url), init });
      return handler(new URL(url), init);
    },
    env: {},
    admin: { consumerKey: "ck_test", consumerSecret: "cs_test" },
    tablePrefix: "wp_",
    ...overrides,
  };
  return { ctx, requests, calls };
}

function primedSession(extra = {}) {
  const session = adapter.createSession("customer", extra);
  session.nonce = "nonce-1";
  session.cartToken = "cart-token-1";
  return session;
}

function bodyOf(call) {
  const raw = call?.init?.body;
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return Object.fromEntries(new URLSearchParams(raw));
  }
}

test("capabilities manifest declares every canonical journey operation", () => {
  for (const operation of CANONICAL_JOURNEY_OPERATIONS) {
    const entry = capabilities.operations[operation];
    assert.ok(entry, `${operation} is declared`);
    assert.equal(typeof entry.status, "string", `${operation} has a status`);
  }
  assert.equal(capabilities.operations.register.status, "na");
  assert.equal(capabilities.operations.forgotPassword.status, "na");
  assert.equal(adapter.capabilities, capabilities, "default export exposes the same manifest");
});

test("catalogList shapes products and carries the page cursor", async () => {
  const { ctx, requests } = makeCtx(() => jsonResponse(
    [{ id: 11, name: "Bench", prices: { price: "10" }, categories: [{ id: 2 }], is_in_stock: true }],
    { headers: { "x-wp-total": "21", "x-wp-totalpages": "2" } },
  ));
  const result = await catalogList(ctx, null, { cursor: { page: 1, perPage: 10 } });
  assert.equal(result.items[0].id, 11);
  assert.deepEqual(result.cursor, { page: 1, perPage: 10 });
  assert.deepEqual(result.nextCursor, { page: 2, perPage: 10 });
  assert.equal(result.total, 21);
  assert.equal(requests[0].operation, "catalogList");
  assert.equal(requests[0].platform, "woocommerce");
});

test("productDetail and search require their canonical arguments", async () => {
  await assert.rejects(() => productDetail({}, null, {}), ConfigurationError);
  await assert.rejects(() => search({}, null, { query: "" }), ConfigurationError);
});

test("login uses WordPress user_login and ignores a staff TOTP placeholder", async () => {
  const handler = (url) => {
    if (url.pathname === "/wp-login.php") {
      return new Response("", {
        status: 302,
        headers: { "set-cookie": "wordpress_logged_in_abc=cookie; Path=/" },
      });
    }
    if (url.pathname === "/wp-json/wc/store/v1/cart") {
      return jsonResponse([], { headers: { nonce: "n-1", "cart-token": "t-1" } });
    }
    return jsonResponse({}, { status: 404 });
  };
  const { ctx, calls } = makeCtx(handler, {
    env: { WOO_ADMIN_USER: "benchadmin", WOO_ADMIN_PASSWORD: "admin-password" },
  });
  const session = await login(ctx, {
    user: { username: "benchadmin", password: "customer-password", totpSecret: "no-totp:benchadmin" },
  });
  assert.equal(session.kind, "admin");
  const form = bodyOf(calls[0]);
  assert.equal(form.log, "benchadmin");
  assert.equal(form.pwd, "admin-password", "administrator password comes from the environment");
  assert.equal(form.totp, undefined, "no TOTP field is sent");

  const customer = await login(ctx, { user: { login: "benchcust00001", password: "customer-password" } });
  assert.equal(customer.kind, "customer");
  const customerLogin = [...calls].reverse().find((call) => call.url.includes("/wp-login.php"));
  assert.equal(bodyOf(customerLogin).log, "benchcust00001");
});

test("login rejects a missing login name instead of inventing one", async () => {
  const { ctx } = makeCtx(() => jsonResponse({}));
  await assert.rejects(() => login(ctx, { user: { password: "x" } }), ConfigurationError);
});

test("cartAdd resolves a variable parent to a purchasable variation", async () => {
  const handler = (url, init) => {
    if (url.pathname === "/wp-json/wc/store/v1/products/11") {
      return jsonResponse({ id: 11, type: "variable", variations: [{ id: 111 }] });
    }
    if (url.pathname === "/wp-json/wc/store/v1/cart/add-item" && init.method === "POST") {
      return jsonResponse({
        items: [{ key: "line-1", id: 111, quantity: 1 }],
        items_count: 1,
      });
    }
    return jsonResponse({}, { status: 404 });
  };
  const { ctx, calls } = makeCtx(handler);
  const result = await cartAdd(ctx, primedSession(), { productId: 11, qty: 2 });
  assert.equal(result.lineId, "line-1");
  const add = calls.find((call) => call.url.endsWith("/cart/add-item"));
  assert.deepEqual(bodyOf(add), { id: 111, quantity: 2 });
});

test("cartAdd never reports a success it cannot resolve to a line", async () => {
  const handler = (url, init) => {
    if (url.pathname === "/wp-json/wc/store/v1/products/11") {
      return jsonResponse({ id: 11, type: "simple" });
    }
    if (url.pathname === "/wp-json/wc/store/v1/cart/add-item" && init.method === "POST") {
      return jsonResponse({ items: [{ key: "other-line", id: 999, quantity: 1 }], items_count: 1 });
    }
    return jsonResponse({}, { status: 404 });
  };
  const { ctx } = makeCtx(handler);
  await assert.rejects(
    () => cartAdd(ctx, primedSession(), { productId: 11, qty: 1 }),
    (error) => error instanceof ExpectedNegative && error.code === "LINE_NOT_RESOLVED",
  );
});

test("checkout honours the journey payment_method and returns the order handle", async () => {
  const handler = (url) => {
    if (url.pathname.endsWith("/cart/update-customer")) return jsonResponse({});
    if (url.pathname === "/wp-json/wc/store/v1/cart") {
      return jsonResponse({
        shipping_rates: [{
          package_id: "pkg-1",
          shipping_rates: [{ rate_id: "flat_rate:1", name: "Bench Flat 5", method_id: "flat_rate" }],
        }],
      });
    }
    if (url.pathname.endsWith("/cart/select-shipping-rate")) return jsonResponse({});
    if (url.pathname === "/wp-json/wc/store/v1/checkout") {
      return jsonResponse({
        order_id: 501,
        order_key: "wc_order_key",
        status: "on-hold",
        payment_result: { payment_status: "pending" },
      }, { status: 201 });
    }
    return jsonResponse({}, { status: 404 });
  };
  const { ctx, calls } = makeCtx(handler);
  const address = {
    first_name: "Bench", last_name: "Shopper", address_1: "1 Market St",
    city: "Bench City", state: "CA", postcode: "00001", country: "US",
    email: "bench-shopper@example.invalid",
  };
  const order = await checkout(ctx, primedSession(), {
    addressId: address,
    shippingMethod: "flat_rate:1",
    payment_method: "cod",
  });
  assert.equal(order.orderId, 501);
  assert.equal(order.orderNumber, "501");
  assert.equal(order.orderKey, "wc_order_key");
  assert.equal(order.paymentMethod, "cod");
  assert.equal(order.state, "on-hold");
  assert.equal(order.paymentState, "pending");
  assert.equal(order.captured, false, "COD checkout never captures");
  const place = calls.find((call) => call.url.endsWith("/wc/store/v1/checkout"));
  assert.equal(bodyOf(place).payment_method, "cod");
  assert.equal(bodyOf(place).billing_address.email, "bench-shopper@example.invalid");
});

test("checkout never invents an email or address, and fails on an unknown addressId", async () => {
  const { ctx } = makeCtx(() => jsonResponse({}));
  const bareSession = primedSession();
  const addressWithoutEmail = {
    first_name: "Bench", last_name: "Shopper", address_1: "1 Market St",
    city: "Bench City", state: "CA", postcode: "00001", country: "US",
  };
  await assert.rejects(
    () => checkout(ctx, bareSession, { addressId: addressWithoutEmail, shippingMethod: "flat_rate:1" }),
    (error) => error instanceof ConfigurationError && /billing email/.test(error.message),
  );
  await assert.rejects(
    () => checkout(ctx, bareSession, { addressId: "no-such-address", shippingMethod: "flat_rate:1" }),
    (error) => error instanceof ExpectedNegative
      && error.code === "ADDRESS_NOT_FOUND"
      && error.status === 404,
  );
});

test("cartAdd requires a session instead of skipping variable resolution", async () => {
  const { ctx } = makeCtx(() => jsonResponse({}));
  await assert.rejects(
    () => cartAdd(ctx, null, { productId: 11, qty: 1 }),
    (error) => error instanceof ConfigurationError && /session/.test(error.message),
  );
});

test("unknown productDetail is a typed expected negative", async () => {
  const { ctx } = makeCtx(() => jsonResponse({ message: "not found" }, { status: 404 }));
  await assert.rejects(
    () => productDetail(ctx, primedSession(), { productId: 999 }),
    (error) => error instanceof ExpectedNegative && error.status === 404,
  );
});

test("cart update/remove with an unknown lineId is a typed expected negative", async () => {
  const { ctx, calls } = makeCtx((url, init) => {
    if (init.method === "POST" && url.pathname.endsWith("/cart/update-item")) {
      return jsonResponse({ code: "woocommerce_rest_cart_invalid_key", message: "Invalid item key" }, { status: 400 });
    }
    if (init.method === "POST" && url.pathname.endsWith("/cart/remove-item")) {
      return jsonResponse({ code: "woocommerce_rest_cart_invalid_key", message: "Invalid item key" }, { status: 409 });
    }
    return jsonResponse({}, { status: 404 });
  });
  const { cartUpdate, cartRemove } = await import("./adapter.js");
  await assert.rejects(
    () => cartUpdate(ctx, primedSession(), { lineId: "missing-key", qty: 2 }),
    (error) => error instanceof ExpectedNegative && error.status === 400,
  );
  await assert.rejects(
    () => cartRemove(ctx, primedSession(), { lineId: "missing-key" }),
    (error) => error instanceof ExpectedNegative && error.status === 409,
  );
  assert.ok(calls.some((call) => call.url.endsWith("/cart/update-item")));
  assert.ok(calls.some((call) => call.url.endsWith("/cart/remove-item")));
});

test("couponApply rejects a 200 response that did not apply the coupon", async () => {
  const { ctx } = makeCtx(() => jsonResponse({ coupons: [], items: [] }));
  const { couponApply } = await import("./adapter.js");
  await assert.rejects(
    () => couponApply(ctx, primedSession(), { code: "BENCH-ONCE-01" }),
    (error) => error instanceof ExpectedNegative && error.code === "COUPON_NOT_APPLIED",
  );
});

test("pay is idempotent on a paid order and returns captured:false for COD without charging", async () => {
  const paidHandler = (url) => {
    if (url.pathname === "/wp-json/wc/store/v1/order/501") {
      return jsonResponse({ id: 501, status: "processing", transaction_id: "pay_501", payment_method: "bench_gateway" });
    }
    return jsonResponse({}, { status: 404 });
  };
  const paid = makeCtx(paidHandler, { orderKey: "wk", customerEmail: "c@example.invalid" });
  const paidResult = await pay(paid.ctx, primedSession(), { orderId: 501 });
  assert.equal(paidResult.alreadyPaid, true);
  assert.equal(paidResult.captured, true);
  assert.equal(paidResult.verified, true);
  assert.equal(paid.calls.some((call) => call.url.endsWith("/wc/store/v1/checkout/501")), false);

  const codHandler = (url) => {
    if (url.pathname === "/wp-json/wc/store/v1/order/502") {
      return jsonResponse({ id: 502, status: "on-hold", payment_method: "cod" });
    }
    if (url.pathname === "/wp-json/wc/store/v1/checkout/502") {
      return jsonResponse({ payment_result: { payment_status: "success" } });
    }
    return jsonResponse({}, { status: 404 });
  };
  const cod = makeCtx(codHandler, { orderKey: "wk", customerEmail: "c@example.invalid" });
  const codResult = await pay(cod.ctx, primedSession(), { orderId: 502 });
  assert.equal(codResult.captured, false, "COD pay never charges");
  assert.equal(codResult.verified, true, "verified by the Store API order read");
  assert.equal(codResult.naReason, "offline_cash_on_delivery");
  assert.equal(codResult.provider, "cod");
  assert.equal(cod.calls.some((call) => call.url.includes("/checkout/502")), false, "COD never posts a payment");
});

test("pay never uses admin credentials when the customer order key is missing", async () => {
  const { ctx, calls } = makeCtx((url) => {
    if (url.pathname === "/wp-json/wc/v3/orders/777") {
      return jsonResponse({ id: 777, status: "processing", transaction_id: "bench_777" });
    }
    return jsonResponse({}, { status: 404 });
  });
  await assert.rejects(
    () => pay(ctx, primedSession(), { orderId: 777 }),
    (error) => error instanceof CapabilityGap && /admin credentials/.test(error.message),
  );
  assert.equal(calls.some((call) => call.url.includes("/wc/v3/")), false,
    "pay must not fall back to the admin REST read");
});

test("pay requires an orderId and orderRead uses admin REST only for an admin session", async () => {
  const { ctx, calls } = makeCtx((url, init) => {
    if (url.pathname === "/wp-json/wc/v3/orders/900") {
      return jsonResponse({ id: 900, status: "completed" });
    }
    return jsonResponse({}, { status: 404 });
  });
  await assert.rejects(() => pay(ctx, primedSession(), {}), ConfigurationError);

  const { orderRead } = await import("./adapter.js");
  const order = await orderRead(ctx, adapter.createSession("admin"), { orderId: 900 });
  assert.equal(order.readVia, "admin-rest-v3");
  assert.equal(order.identity, "admin");
  assert.equal(order.adminProxy, true);
  assert.ok(calls.some((call) => call.url.includes("/wc/v3/orders/900")));

  await assert.rejects(
    () => orderRead(ctx, primedSession(), { orderId: 900 }),
    (error) => error instanceof CapabilityGap && /never read through admin credentials/.test(error.message),
    "a customer/guest order read never borrows admin credentials",
  );
});

test("refresh is an explicit cart-nonce renewal and never auto-replays", async () => {
  const { ctx, requests, calls } = makeCtx((url) => {
    if (url.pathname === "/wp-json/wc/store/v1/cart") {
      return jsonResponse([], { headers: { nonce: "n-2", "cart-token": "t-2" } });
    }
    return jsonResponse({}, { status: 404 });
  });
  const { refresh } = await import("./adapter.js");
  const session = await refresh(ctx, primedSession());
  assert.equal(session.nonce, "n-2");
  assert.equal(session.cartToken, "t-2");
  assert.equal(requests[0].operation, "refresh");
  assert.equal(calls.length, 1, "one explicit request, no hidden retries");
  assert.match(capabilities.operations.refresh.notes, /cart-nonce renewal/);
});

test("requests are bounded by a timeout with a clear typed error", async () => {
  const { ctx } = makeCtx(() => new Promise((resolve, reject) => {
    // The injected fetch rejects like AbortSignal.timeout aborts.
    setTimeout(() => reject(Object.assign(new Error("The operation timed out"), { name: "TimeoutError" })), 10);
  }));
  ctx.requestTimeoutMs = 5;
  await assert.rejects(
    () => catalogList(ctx, primedSession(), {}),
    (error) => error.code === "TIMEOUT" && /timed out/.test(error.message) && Boolean(error.cause),
  );
});

test("seed/reset pass the deployment profile and reset records snapshot metadata", async () => {
  const seen = [];
  const { ctx } = makeCtx(() => jsonResponse({}), {
    profile: "tuned",
    exec: async (command, args, options) => {
      seen.push({ command, args, env: options.env });
      if (args[0].endsWith("reset.sh")) {
        return { exitCode: 0, stdout: 'BENCH_SNAPSHOT_METADATA={"effective_profile":"tuned","converted":true}\n' };
      }
      return { exitCode: 0, stdout: "" };
    },
  });
  const { seed, reset } = await import("./adapter.js");
  const seeded = await seed(ctx);
  assert.equal(seeded.profile, "tuned");
  const resetResult = await reset(ctx);
  assert.equal(resetResult.profile, "tuned");
  assert.equal(resetResult.metadata.effective_profile, "tuned");
  assert.equal(seen[0].env.BENCH_PROFILE, "tuned");
  assert.equal(seen[1].env.BENCH_PROFILE, "tuned");
  assert.equal(seen[1].env.BENCH_ALLOW_PROFILE_CONVERSION, "1");
});

test("adminRead allow-lists resources and declares the audit-log gap", async () => {
  const { ctx, requests } = makeCtx(
    () => jsonResponse([], { headers: { "x-wp-total": "3", "x-wp-totalpages": "1" } }),
  );
  const orders = await adminRead(ctx, null, { resource: "orders", first: 5 });
  assert.equal(orders.total, 3);
  assert.equal(requests[0].route, "/wc/v3/orders");

  await adminRead(ctx, null, { resource: "dashboard" });
  assert.equal(requests[1].route, "/wc/v3/reports/sales");

  await adminRead(ctx, null, { resource: "reports/orders/totals" });
  assert.equal(requests[2].route, "/wc/v3/reports/orders/totals");

  await assert.rejects(
    () => adminRead(ctx, null, { resource: "auditLog" }),
    (error) => error instanceof CapabilityGap && /audit log/.test(error.message),
  );
});

test("adminMutate fulfils an order and refunds through the refunds route", async () => {
  const handler = (url, init) => {
    if (url.pathname === "/wp-json/wc/v3/orders/77" && init.method === "PUT") {
      return jsonResponse({ id: 77, status: "completed" });
    }
    if (url.pathname === "/wp-json/wc/v3/orders/77" && init.method === "GET") {
      return jsonResponse({ id: 77, total: "42.00" });
    }
    if (url.pathname === "/wp-json/wc/v3/orders/77/refunds" && init.method === "POST") {
      return jsonResponse({ id: 9, amount: "42.00" }, { status: 201 });
    }
    if (url.pathname === "/wp-json/wc/v3/products" && init.method === "POST") {
      return jsonResponse({ id: 88, name: "New" }, { status: 201 });
    }
    return jsonResponse({}, { status: 404 });
  };
  const { ctx, calls } = makeCtx(handler);

  const fulfilled = await adminMutate(ctx, null, { action: "order.fulfill", targetId: 77 });
  assert.equal(fulfilled.data.status, "completed");
  assert.equal(bodyOf(calls[0]).status, "completed");

  const refunded = await adminMutate(ctx, null, { action: "order.refund", targetId: 77 });
  assert.equal(refunded.data.id, 9);
  const refund = calls.find((call) => call.url.endsWith("/refunds"));
  assert.equal(bodyOf(refund).amount, "42.00");

  const created = await adminMutate(ctx, null, {
    action: "product.create",
    payload: { name: "New", type: "simple", regular_price: "9.00" },
  });
  assert.equal(created.data.id, 88);
  const create = calls.find((call) => call.url.endsWith("/wc/v3/products") && call.init.method === "POST");
  assert.equal(bodyOf(create).regular_price, "9.00");

  await assert.rejects(
    () => adminMutate(ctx, null, { action: "nope", targetId: 1 }),
    (error) => error instanceof CapabilityGap,
  );
});

test("invariants runs every block, aliases schema counters and keeps N/A sentinels", async () => {
  const seen = [];
  const { ctx } = makeCtx(() => {
    throw new Error("no HTTP in this test");
  }, {
    sql: async (statement) => {
      seen.push(statement);
      if (/performance_schema/.test(statement)) throw new Error("performance_schema disabled");
      return { rows: [{ n: 0 }] };
    },
  });
  const result = await invariants(ctx);
  for (const name of [
    "negative_stock", "oversold_units", "duplicate_captures", "coupon_over_burns",
    "orphan_active_reservations", "ledger_stock_mismatch", "webhook_recovery",
  ]) {
    assert.equal(result[name], 0, `${name} is reported`);
  }
  assert.equal(result.oversold_orders, 0, "verdict schema alias oversold_orders is reported");
  assert.equal(result.coupon_reuse, 0, "verdict schema alias coupon_reuse is reported");
  assert.equal(result.deadlocks, -1, "unavailable performance_schema is N/A (-1), never a reassuring zero");
  assert.match(result.errors.deadlocks, /performance_schema/);
  assert.equal(seen.length, 8, "every @invariant statement ran");
  assert.ok(seen.some((statement) => /WITH captures AS/.test(statement)), "the HPOS duplicate-capture CTE ran");
  assert.ok(seen.some((statement) => /bench_stock_baseline/.test(statement)), "the oversold baseline check ran");
});

test("invariants requires SQL access", async () => {
  await assert.rejects(() => invariants({}), CapabilityGap);
});

test("register and forgotPassword declare their capability gaps", async () => {
  await assert.rejects(() => register({}, {}), CapabilityGap);
  await assert.rejects(() => forgotPassword({}, {}), CapabilityGap);
});

test("oracle proposal is MySQL, documented, and never maps an unsupported key", () => {
  const config = JSON.parse(readFileSync(new URL("./oracles.json", import.meta.url), "utf8"));
  assert.equal(config.engine, "mysql");
  assert.equal(config.dialect, "mysql");
  assert.ok(Array.isArray(config.views) && config.views.length >= 4);
  for (const view of config.views) {
    assert.match(view.name, /^[a-z][a-z0-9_]*$/);
    assert.ok(view.sql.trim(), `${view.name} has SQL`);
    assert.ok(view.comment && view.comment.length > 20, `${view.name} states its real source tables`);
  }
  for (const key of Object.keys(config.mapping)) {
    assert.equal(config.unsupported[key], undefined, `${key} is either mapped or unsupported, never both`);
  }
  for (const [key, reason] of Object.entries(config.unsupported)) {
    assert.ok(reason.trim().length > 20, `${key} has a precise reason`);
  }
});

test("oracle mapping reconciles paid_at and keeps payment_created_at unsupported", () => {
  const config = JSON.parse(readFileSync(new URL("./oracles.json", import.meta.url), "utf8"));
  assert.equal(config.mapping.order_paid_at, "paid_at");
  assert.ok(config.unsupported.payment_created_at, "payment_created_at stays unsupported");
  assert.match(config.unsupported.payment_created_at, /set_date_paid|paid_at|order field/i);
  assert.ok(config.notes.some((note) => /set_date_paid/.test(note)));
  const orders = config.views.find((view) => view.name === "bench_orders");
  assert.match(orders.sql, /st\.date_paid/);
  assert.match(orders.sql, /_date_paid/);
  const statusEvents = config.views.find((view) => view.name === "bench_status_events");
  assert.match(statusEvents.sql, /wc-completed/);
  assert.match(config.mapping.terminal_order_statuses, /wc-/,
    "status events and order status share one code vocabulary");
  assert.equal(config.unsupported.payment_fault_token_regex !== undefined, true);
});

test("capabilities are honest about COD pay, admin fallback, throttle and snapshot semantics", () => {
  assert.equal(capabilities.status.includes("authored-not-executed"), false);
  assert.equal(capabilities.operations.seed.status, "partial");
  assert.equal(capabilities.operations.reset.status, "partial");
  assert.equal(capabilities.operations.adminMutate.status, "partial");
  assert.match(capabilities.operations.pay.reason, /never uses admin credentials/);
  assert.match(capabilities.operations.pay.reason, /captured:false/);
  assert.match(capabilities.operations.orderRead.notes, /admin-rest-v3/);
  assert.match(capabilities.operations.refresh.notes, /cart-nonce renewal/);
  assert.match(capabilities.operations.adminMutate.action_semantics["order.fulfill"], /status update/);
  assert.equal(capabilities.throttles.app_level_rate_limits, false);
  assert.equal(capabilities.snapshot.profile_handling.includes("BENCH_ALLOW_PROFILE_CONVERSION"), true);
  assert.equal(capabilities.tuning.tuned["mysql_innodb_flush_log_at_trx_commit"].includes("1"), true);
  assert.equal(capabilities.verification.includes("no live stack"), true);
});

test("compose, Dockerfile and fixture scripts are pinned, bounded and non-root", () => {
  const compose = readFileSync(new URL("./compose.yml", import.meta.url), "utf8");
  const tuned = readFileSync(new URL("./compose.tuned.yml", import.meta.url), "utf8");
  const dockerfile = readFileSync(new URL("./Dockerfile", import.meta.url), "utf8");
  const envExample = readFileSync(new URL("./.env.example", import.meta.url), "utf8");
  const reset = readFileSync(new URL("./fixtures/reset.sh", import.meta.url), "utf8");
  const seed = readFileSync(new URL("./fixtures/seed.sh", import.meta.url), "utf8");

  // All images pinned by immutable digest (no floating/tag-only runtime image).
  for (const image of [
    "mysql:8.4.13@sha256:",
    "redis:7.4.12-alpine@sha256:",
    "wordpress:cli-2.12.0-php8.3@sha256:",
  ]) {
    assert.ok(compose.includes(image), `compose pins ${image}`);
  }
  assert.match(dockerfile, /wordpress:7\.2-php8\.3-apache@sha256:/);
  assert.equal(/wordpress:\$\{WORDPRESS_VERSION\}/.test(dockerfile), false);

  // Tuned values are literal; .env/.env.example cannot shadow them.
  assert.equal(/\$\{[A-Z_]+:?[-?]/.test(tuned.replace(/^#.*$/gm, "")), false,
    "compose.tuned.yml has no env interpolation");
  assert.match(tuned, /--innodb-buffer-pool-size=1024M/);
  assert.match(tuned, /--innodb-flush-log-at-trx-commit=1/);
  assert.match(tuned, /--max-connections=200/);
  assert.match(tuned, /--table-open-cache=8000/);
  assert.match(tuned, /--maxmemory\n\s+- 256mb/);
  assert.match(envExample, /MYSQL_INNODB_BUFFER_POOL_SIZE=128M/);
  assert.match(envExample, /BENCH_NGINX_MEM_LIMIT=256m/);

  // Per-service memory limits plus the shared Nginx fit inside 4 GiB.
  const limits = [...compose.matchAll(/mem_limit:\s*(\d+)m/g)].map((m) => Number(m[1]));
  assert.deepEqual(limits, [1408, 256, 1408, 384, 192]);
  const total = limits.reduce((a, b) => a + b, 0) + 256;
  assert.ok(total <= 4096, `declared memory ${total} MiB must be <= 4096 MiB (including shared nginx)`);
  const composeCode = compose.replace(/^\s*#.*$/gm, "");
  assert.equal(/user:\s*["']?0:0/.test(composeCode), false, "no root service");
  assert.equal(/--allow-root/.test(composeCode), false, "no root-only WP-CLI invocation");
  assert.match(composeCode, /user:\s*["']33:33["']/);
  assert.match(composeCode, /127\.0\.0\.1:\$\{BENCH_PORT/);

  // Snapshot/reset fail-fast and profile application.
  assert.match(reset, /checksum mismatch/);
  assert.match(reset, /snapshot profile/);
  assert.match(reset, /BENCH_ALLOW_PROFILE_CONVERSION/);
  assert.match(reset, /redis enable/);
  assert.match(reset, /DISABLE_WP_CRON true/);
  assert.match(reset, /BENCH_SNAPSHOT_METADATA=/);
  assert.match(seed, /refusing to reseed/);
  assert.match(seed, /BENCH_ALLOW_RESEED=1/);
});

test("the bounded product pool is accepted by the harness parser and stays unique", () => {
  const PRODUCTS = 1000;
  const CUSTOMERS = 512;
  const productPool = Array.from({ length: PRODUCTS }, (_, index) => ({
    id: 11 + index,
    slug: `bench-product-${String(index + 1).padStart(5, "0")}`,
  }));
  // A duplicate must be dropped, not counted twice.
  productPool.push({ ...productPool[0] });

  const manifest = {
    version: 1,
    platform: "woocommerce",
    handles: {
      product: { handle: "11", id: 11, sku: "BENCH-000001" },
      hotProduct: { handle: "11", id: 11, sku: "BENCH-000001" },
      order: { handle: "30016", id: 30016 },
      address: {
        handle: "customer-2",
        address: {
          billing: {
            first_name: "Bench", last_name: "Customer00001", address_1: "101 Market Street",
            city: "Bench City", state: "NY", postcode: "00037", country: "US",
            email: "benchcust00001@example.invalid",
          },
          shipping: {
            first_name: "Bench", last_name: "Customer00001", address_1: "11 Warehouse Road",
            city: "Bench City", state: "NY", postcode: "00037", country: "US",
            email: "benchcust00001@example.invalid",
          },
        },
      },
      shippingMethod: { handle: "flat_rate", instanceIds: [1, 2, 3] },
      coupon: { handle: "BENCH-ONCE-01" },
      couponPercent: { handle: "BENCH-PCT10-01" },
    },
    customerPool: Array.from({ length: CUSTOMERS }, (_, index) => ({
      username: `benchcust${String(index + 1).padStart(5, "0")}`,
      email: `benchcust${String(index + 1).padStart(5, "0")}@example.invalid`,
      id: 2 + index,
    })),
    staffPool: [{ username: "benchadmin", totpSecret: "no-totp:benchadmin" }],
    productPool,
  };

  const parsed = parseHandleManifest(manifest, { platform: "woocommerce" });
  const validation = validateHandleManifest(parsed, { platform: "woocommerce" });
  assert.equal(validation.valid, true, validation.errors.join("; "));

  const state = stateFromHandleManifest(parsed, {});
  assert.equal(state.productPoolSource, "manifest");
  assert.equal(state.productIds.length, PRODUCTS, "pool is capped at BENCH_PRODUCT_POOL_SIZE");
  assert.equal(new Set(state.productIds).size, PRODUCTS, "pool entries are unique");
  assert.equal(state.productIds[0], "11");
  assert.equal(state.hotProductIds[0], "11", "hotProduct handle is preserved");
  assert.equal(state.customerPool.length, CUSTOMERS);
  assert.equal(state.staffPool.length, 1);

  const bytes = Buffer.byteLength(JSON.stringify(manifest));
  assert.ok(bytes < 128 * 1024, `serialized handles manifest is ${bytes} bytes`);
});

test("canonical dataset (seed 42) is consistent across adapter, seeder, compose and socket", () => {
  const socket = JSON.parse(readFileSync(new URL("./socket.json", import.meta.url), "utf8"));
  const caps = JSON.parse(readFileSync(new URL("./capabilities.json", import.meta.url), "utf8"));
  const seed = readFileSync(new URL("./fixtures/seed.php", import.meta.url), "utf8");
  const compose = readFileSync(new URL("./compose.yml", import.meta.url), "utf8");
  const envExample = readFileSync(new URL("./.env.example", import.meta.url), "utf8");

  assert.equal(CANONICAL_DATASET.seed, 42);
  assert.equal(CANONICAL_DATASET.products, 2000);
  assert.equal(CANONICAL_DATASET.variantsPerProduct, 5);
  assert.equal(CANONICAL_DATASET.categories, 50);
  assert.equal(CANONICAL_DATASET.customers, 5000);
  assert.equal(CANONICAL_DATASET.historicalOrders, 50000);
  assert.equal(CANONICAL_DATASET.activeCoupons, 100);
  assert.equal(CANONICAL_DATASET.expiredCoupons, 2);
  assert.equal(CANONICAL_DATASET.staffIdentities, 64);
  assert.equal(CANONICAL_DATASET.hotProducts, 200);
  assert.equal(CANONICAL_DATASET.productPoolSize, 1000);
  assert.equal(CANONICAL_DATASET.customerPoolSize, 512);

  assert.equal(socket.dataset.seed, CANONICAL_DATASET.seed);
  assert.equal(socket.dataset.products, CANONICAL_DATASET.products);
  assert.equal(socket.dataset.variants_per_product, CANONICAL_DATASET.variantsPerProduct);
  assert.equal(socket.dataset.historical_orders, CANONICAL_DATASET.historicalOrders);
  assert.equal(caps.dataset.canonical.products, CANONICAL_DATASET.products);
  assert.equal(caps.dataset.canonical.staffIdentities, CANONICAL_DATASET.staffIdentities);

  assert.match(seed, /BENCH_SEED', 42/);
  assert.match(seed, /BENCH_PRODUCT_COUNT', 2000/);
  assert.match(seed, /BENCH_VARIANTS_PER_PRODUCT', 5/);
  assert.match(seed, /BENCH_CATEGORY_COUNT', 50/);
  assert.match(seed, /BENCH_HISTORICAL_ORDER_COUNT', 50000/);
  assert.match(seed, /BENCH_STAFF_POOL_SIZE', 64/);
  assert.match(seed, /BENCH_HOT_PRODUCT_COUNT', 200/);
  assert.match(compose, /BENCH_SEED:-42/);
  assert.match(compose, /BENCH_HISTORICAL_ORDER_COUNT:-50000/);
  assert.match(compose, /BENCH_VARIANTS_PER_PRODUCT:-5/);
  assert.match(envExample, /BENCH_SEED=42/);
});

test("socket manifest declares identity, pins, tiers, payment and seed paths", () => {
  const socket = JSON.parse(readFileSync(new URL("./socket.json", import.meta.url), "utf8"));
  const compose = readFileSync(new URL("./compose.yml", import.meta.url), "utf8");
  const dockerfile = readFileSync(new URL("./Dockerfile", import.meta.url), "utf8");
  assert.equal(socket.schema, "cartwright-benchmarks/socket/1");
  assert.equal(socket.engine, "woocommerce");
  assert.equal(socket.category, "monolith");
  assert.match(socket.category_detail, /plugin baseline/);
  assert.match(socket.stack, /^PHP\/WordPress\/WooCommerce\/MySQL\/Redis$/);
  for (const pin of ["woocommerce", "wordpress", "mysql", "redis", "wp_cli_image"]) {
    assert.ok(socket.pins[pin], `socket pins ${pin}`);
  }
  assert.match(socket.pins.mysql, /^mysql:8\.4\.13@sha256:[0-9a-f]{64}$/);
  assert.match(socket.pins.redis, /^redis:7\.4\.12-alpine@sha256:[0-9a-f]{64}$/);
  assert.ok(compose.includes(socket.pins.mysql), "socket MySQL pin matches compose");
  assert.ok(compose.includes(socket.pins.redis), "socket Redis pin matches compose");
  assert.ok(compose.includes(socket.pins.wp_cli_image), "socket WP-CLI pin matches compose");
  assert.ok(dockerfile.includes(socket.pins.wordpress_image), "socket WordPress pin matches Dockerfile");
  assert.deepEqual(socket.tiers.a, { vcpu: 2, memory_gib: 4, swap_gib: 0 });
  assert.deepEqual(socket.tiers.b, { vcpu: 4, memory_gib: 8, swap_gib: 0 });
  assert.equal(socket.payment.mode, "mock-gateway");
  assert.equal(socket.payment.plugin, "adapters/woocommerce/payment");
  assert.equal(socket.payment.fallback, null);
  assert.equal(socket.seed.restore, "fixtures/reset.sh");
  assert.equal(socket.invariants, "invariants.sql");
  assert.ok(socket.known_gaps.length > 0, "known gaps are declared");
});

test("seeder bulk-writes historical orders instead of one WC_Order save per order", () => {
  const seed = readFileSync(new URL("./fixtures/seed.php", import.meta.url), "utf8");
  const seedSh = readFileSync(new URL("./fixtures/seed.sh", import.meta.url), "utf8");
  const snapshot = readFileSync(new URL("./fixtures/snapshot.sh", import.meta.url), "utf8");
  const reset = readFileSync(new URL("./fixtures/reset.sh", import.meta.url), "utf8");

  // The fast path clones a real prototype order into HPOS rows in batches.
  assert.match(seed, /function bench_bulk_insert/);
  assert.match(seed, /BENCH_SEED_BULK_ORDERS/);
  assert.match(seed, /BENCH_SEED_BULK_CUSTOMERS/);
  assert.match(seed, /START TRANSACTION/);
  assert.match(seed, /COMMIT/);
  // wc_orders is keyed by id; the satellite tables link through order_id.
  // Looking the prototype up by order_id in wc_orders is a SQL error.
  assert.match(seed, /'orders'\s*=> 'id'/);
  assert.match(seed, /'operational'\s*=> 'order_id'/);
  assert.match(seed, /WHERE \{\$bench_lookup_key\} = %d/);
  assert.match(seed, /wc_order_operational_data/);
  assert.match(seed, /woocommerce_order_itemmeta/);
  assert.match(seed, /set_status\( 'completed', false \)/);
  assert.match(seed, /failed validation/);
  // The CRUD loop stays as a documented fallback for non-HPOS stacks.
  assert.match(seed, /using the WC CRUD order path/);

  // Seeding must not race WP-Cron/Action Scheduler workers.
  assert.match(seedSh, /DISABLE_WP_CRON true/);

  // created_via lives on the operational-data table, not wc_orders.
  assert.match(snapshot, /wc_order_operational_data od ON od\.order_id=o\.id WHERE od\.created_via='bench'/);
  assert.match(reset, /wc_order_operational_data od ON od\.order_id=o\.id WHERE od\.created_via='bench'/);
});

test("seeder builds the canonical coupon groups and legacy aliases", () => {
  const seed = readFileSync(new URL("./fixtures/seed.php", import.meta.url), "utf8");
  assert.match(seed, /BENCH-ONCE-%02d/);
  assert.match(seed, /BENCH-PCT10-%02d/);
  assert.match(seed, /BENCH-FIXED100-%02d/);
  assert.match(seed, /'BENCH-ONCE'\s*=> 'BENCH-ONCE-01'/);
  assert.match(seed, /'BENCH-PCT10'\s*=> 'BENCH-PCT10-01'/);
  assert.match(seed, /'BENCH-FIXED100'\s*=> 'BENCH-FIXED100-01'/);
  assert.match(seed, /'BENCH-EXPIRED-1'/);
  assert.match(seed, /'BENCH-EXPIRED-2'/);
});

test("payment plugin calls the mock gateway and never captures without a confirmed success", () => {
  const plugin = readFileSync(new URL("./payment/bench-payment.php", import.meta.url), "utf8");
  const muPlugin = readFileSync(new URL("./fixtures/mu-plugins/bench-tools.php", import.meta.url), "utf8");
  assert.match(plugin, /\/v1\/intents/);
  assert.match(plugin, /\/confirm/);
  assert.match(plugin, /'succeeded' === \$status && '' !== \$payment_id/);
  assert.match(plugin, /payment_complete\( \$payment_id \)/);
  assert.match(plugin, /hash_hmac\( 'sha256'/);
  assert.match(plugin, /bench-gateway\/v1/);
  assert.equal(/WC_Gateway_Bench_Fake/.test(muPlugin), false, "no in-process fake capture remains");
});

test("admin bulk price/stock, orders page and CSV export use native REST routes", async () => {
  const handler = (url, init) => {
    if (url.pathname === "/wp-json/wc/v3/products/batch" && init.method === "POST") {
      return jsonResponse({ update: [{ id: 11 }, { id: 12 }] });
    }
    if (url.pathname === "/wp-json/wc/v3/products/77/variations/batch" && init.method === "POST") {
      return jsonResponse({ update: [{ id: 771 }] });
    }
    if (url.pathname === "/wp-json/wc/v3/orders" && init.method === "GET") {
      return jsonResponse(
        [{
          id: 501, number: "501", status: "completed", total: "42.00", currency: "INR",
          payment_method: "bench_gateway", transaction_id: "pay_1", customer_id: 2,
        }],
        { headers: { "x-wp-total": "1", "x-wp-totalpages": "1" } },
      );
    }
    return jsonResponse({}, { status: 404 });
  };
  const { ctx, calls } = makeCtx(handler);

  const price = await adminBulkPrice(ctx, null, {
    updates: [{ id: 11, price: "9.00" }, { id: 12, regular_price: "12.00" }],
  });
  assert.equal(price.updated, 2);
  const priceBatch = calls.find((call) => call.url.endsWith("/products/batch"));
  assert.deepEqual(bodyOf(priceBatch).update.map((entry) => entry.regular_price), ["9.00", "12.00"]);

  const stock = await adminBulkStock(ctx, null, {
    updates: [{ id: 11, stock_quantity: 7 }],
    variations: [{ productId: 77, updates: [{ id: 771, quantity: 3 }] }],
  });
  assert.equal(stock.batches.length, 2);
  assert.equal(stock.batches[1].target, "variations");

  const page = await adminOrdersPage(ctx, null, { page: 1, perPage: 5, status: "completed" });
  assert.equal(page.orders[0].orderId, 501);
  assert.equal(page.total, 1);

  const exported = await adminExportCsv(ctx, null, { perPage: 5 });
  assert.equal(exported.format, "csv");
  assert.equal(exported.platform_exporter, false);
  assert.match(exported.csv.split("\n")[0], /order_id,order_number,status/);
  assert.match(exported.csv, /501,501,completed/);

  await assert.rejects(
    () => adminBulkPrice(ctx, null, { updates: [] }),
    ConfigurationError,
  );
});
