/**
 * EverShop adapter for commerce-bench.
 *
 * Target: EverShop 2.4.0 (Node.js 20 / TypeScript / Express / React / GraphQL /
 * PostgreSQL). The adapter talks only to EverShop's HTTP surfaces:
 *
 *   storefront GraphQL   POST /api/graphql
 *   admin GraphQL        POST /api/admin/graphql
 *   storefront REST      /api/carts, /api/cart/:cart_id/items, /api/carts/:id/...
 *   customer auth        /api/customer/tokens, /api/customer/token/refresh,
 *                        /api/customers/me
 *   admin auth           /api/user/tokens, /api/user/token/refresh
 *   admin operations     /api/products/:id, /api/orders/:id/{capture,cancel,refunds}
 *
 * Routes were checked against the EverShop 2.4.0 package source (route.json
 * files), not guessed. Every HTTP request goes through request() or
 * gatewayRequest() and carries { platform, family, operation, route, step }.
 *
 * Runtime: Node.js >= 20 (global fetch, AbortSignal.timeout). Zero npm
 * dependencies.
 *
 * @module adapters/evershop/adapter
 */

import { readFileSync } from "node:fs";
import { createHmac } from "node:crypto";

export const PLATFORM = "evershop";
export const ADAPTER_VERSION = "1.0.0";
export const CONTRACT_VERSION = "1";
export const EVERSHOP_VERSION = "2.4.0";
export const DEFAULT_TIMEOUT_MS = 30_000;
export const DEFAULT_PAGE_SIZE = 20;

/**
 * Declared capability manifest. The JSON file is the single source of truth;
 * exporting the parsed object lets the conformance checker see an explicit gap
 * rather than an undeclared operation.
 */
export const capabilities = Object.freeze(
  JSON.parse(readFileSync(new URL("./capabilities.json", import.meta.url), "utf8")),
);

/** EverShop 2.4.0 routes used by this adapter. */
export const ROUTES = Object.freeze({
  STOREFRONT_GRAPHQL: "/api/graphql",
  ADMIN_GRAPHQL: "/api/admin/graphql",
  CARTS: "/api/carts",
  CART_ITEMS: (cartId) => `/api/cart/${encodeURIComponent(cartId)}/items`,
  CART_ITEM: (cartId, itemId) =>
    `/api/cart/${encodeURIComponent(cartId)}/items/${encodeURIComponent(itemId)}`,
  CART_ADDRESSES: (cartId) => `/api/carts/${encodeURIComponent(cartId)}/addresses`,
  CART_CONTACTS: (cartId) => `/api/carts/${encodeURIComponent(cartId)}/contacts`,
  CART_SHIPPING_METHODS: (cartId) => `/api/carts/${encodeURIComponent(cartId)}/shippingMethods`,
  CART_PAYMENT_METHODS: (cartId) => `/api/carts/${encodeURIComponent(cartId)}/paymentMethods`,
  CART_CHECKOUT: (cartId) => `/api/carts/${encodeURIComponent(cartId)}/checkout`,
  CART_COUPONS: (cartId) => `/api/carts/${encodeURIComponent(cartId)}/coupons`,
  ORDERS: "/api/orders",
  ORDER_CAPTURE: (id) => `/api/orders/${encodeURIComponent(id)}/capture`,
  ORDER_CANCEL: (id) => `/api/orders/${encodeURIComponent(id)}/cancel`,
  ORDER_REFUNDS: (id) => `/api/orders/${encodeURIComponent(id)}/refunds`,
  PRODUCT: (id) => `/api/products/${encodeURIComponent(id)}`,
  COUPONS: "/api/coupons",
  CUSTOMERS: "/api/customers",
  CUSTOMER_TOKENS: "/api/customer/tokens",
  CUSTOMER_REFRESH: "/api/customer/token/refresh",
  CUSTOMER_ME: "/api/customers/me",
  CUSTOMER_LOGOUT: "/customer/logout",
  ADMIN_TOKENS: "/api/user/tokens",
  ADMIN_REFRESH: "/api/user/token/refresh",
  ADMIN_LOGOUT: "/user/logout",
});

/* ------------------------------------------------------------------ */
/* Typed errors                                                        */
/* ------------------------------------------------------------------ */

export class AdapterError extends Error {
  constructor(message, { code = "ADAPTER_ERROR", status, details, retryable = false, cause } = {}) {
    super(message);
    this.name = new.target.name;
    this.code = code;
    this.status = status;
    this.details = details;
    this.retryable = retryable;
    if (cause !== undefined) this.cause = cause;
  }
}

/** The platform cannot perform this operation, or cannot do it fairly. */
export class CapabilityGap extends AdapterError {
  constructor(operation, reason, detail) {
    super(`Capability gap in ${operation}: ${reason}`, {
      code: "CAPABILITY_GAP",
      details: { operation, reason, ...(detail || {}) },
    });
    this.operation = operation;
    this.reason = reason;
    this.detail = detail || null;
    this.status = "N/A";
    this.expected = true;
  }
}

/** A 4xx/5xx the benchmark deliberately provoked. */
export class ExpectedNegative extends AdapterError {
  constructor(message, { code = "EXPECTED_NEGATIVE", status, details } = {}) {
    super(message, { code, status, details });
    this.expected = true;
  }
}

/** A response the adapter did not expect, or any unexpected 5xx. */
export class UnexpectedResponse extends AdapterError {
  constructor(message, { code = "UNEXPECTED_RESPONSE", status, details, retryable = false, cause } = {}) {
    super(message, { code, status, details, retryable, cause });
  }
}

/** Bad adapter configuration (missing target, credentials, handles, ...). */
export class ConfigurationError extends AdapterError {
  constructor(message, { details, cause } = {}) {
    super(message, { code: "CONFIGURATION_ERROR", details, cause });
  }
}

/* ------------------------------------------------------------------ */
/* Small helpers                                                       */
/* ------------------------------------------------------------------ */

function requireObject(value, name) {
  if (!value || typeof value !== "object") {
    throw new ConfigurationError(`${name} must be an object`);
  }
  return value;
}

function baseUrl(ctx) {
  const url = ctx?.baseUrl || ctx?.url || ctx?.baseURL || ctx?.target?.baseUrl;
  if (!url) throw new ConfigurationError("ctx.baseUrl is required");
  return String(url).replace(/\/+$/, "");
}

function timeoutMs(ctx) {
  const ms = Number(ctx?.requestTimeoutMs ?? ctx?.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  if (!Number.isFinite(ms) || ms <= 0) {
    throw new ConfigurationError("ctx.requestTimeoutMs must be a positive number");
  }
  return ms;
}

/** Contract rule: every request carries platform, family, operation, route, step. */
function tag(ctx, meta) {
  if (typeof ctx?.tag === "function") {
    for (const key of ["family", "operation", "route", "step"]) {
      if (!meta?.[key]) throw new ConfigurationError(`request tag is missing '${key}'`);
    }
    ctx.tag({ platform: PLATFORM, ...meta });
    return;
  }
  const hook = ctx?.["tags.add"] || ctx?.onRequest || ctx?.recordRequest;
  if (typeof hook !== "function") {
    throw new ConfigurationError("ctx.tag(meta) is required so every HTTP request is tagged");
  }
  for (const key of ["family", "operation", "route", "step"]) {
    if (!meta?.[key]) throw new ConfigurationError(`request tag is missing '${key}'`);
  }
  hook({ platform: PLATFORM, ...meta });
}

function joinUrl(root, path) {
  if (/^https?:\/\//i.test(path)) return path;
  return `${root}${path.startsWith("/") ? "" : "/"}${path}`;
}

function encodeQuery(query) {
  if (!query) return "";
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined || value === null || value === "") continue;
    if (Array.isArray(value)) value.forEach((v) => params.append(key, String(v)));
    else params.set(key, String(value));
  }
  const text = params.toString();
  return text ? `?${text}` : "";
}

function truncate(value, max = 2000) {
  let text;
  try {
    text = typeof value === "string" ? value : JSON.stringify(value);
  } catch {
    text = String(value);
  }
  if (!text) return "";
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

function firstDefined(...values) {
  return values.find((value) => value !== undefined && value !== null && value !== "");
}

function setting(ctx, key, envNames = []) {
  for (const value of [ctx?.[key], ctx?.config?.[key]]) {
    if (value !== undefined && value !== null && value !== "") return value;
  }
  const env = ctx?.env || {};
  for (const name of envNames) {
    const value = env[name];
    if (value !== undefined && value !== null && value !== "") return value;
  }
  return undefined;
}

function isUuid(value) {
  return typeof value === "string"
    && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
}

/**
 * EverShop's cart REST responses expose the cart UUID without hyphens
 * (registerCartBaseFields' uuid resolver), while getCartByUUID() validates the
 * canonical hyphenated form. Normalize at the boundary.
 */
function normalizeUuid(value) {
  const text = String(value ?? "").trim();
  if (/^[0-9a-f]{32}$/i.test(text)) {
    return `${text.slice(0, 8)}-${text.slice(8, 12)}-${text.slice(12, 16)}-${text.slice(16, 20)}-${text.slice(20)}`;
  }
  return text;
}

function isNumericId(value) {
  return (typeof value === "number" && Number.isInteger(value) && value > 0)
    || (typeof value === "string" && /^[1-9][0-9]*$/.test(value));
}

function unique(values) {
  const seen = new Set();
  const out = [];
  for (const value of values || []) {
    const key = String(value ?? "");
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(value);
  }
  return out;
}

function stableStringify(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(",")}}`;
}

/* ------------------------------------------------------------------ */
/* Sessions                                                            */
/* ------------------------------------------------------------------ */

/** JSON-safe session handle. The harness treats it as opaque. */
export function createSession(kind = "guest", extra = {}) {
  return {
    kind,
    accessToken: null,
    refreshToken: null,
    customer: null,
    adminAccessToken: null,
    adminRefreshToken: null,
    admin: null,
    cartUuid: null,
    cartId: null,
    lineId: null,
    addresses: {},
    orders: {},
    ...extra,
  };
}

function hydrateSession(session) {
  if (!session) return null;
  if (!(session.orders instanceof Map)) {
    session.orders = new Map(Object.entries(session.orders || {}));
  }
  if (!session.addresses || typeof session.addresses !== "object") session.addresses = {};
  return session;
}

export function serializeSession(session) {
  if (!session) return null;
  hydrateSession(session);
  return {
    ...session,
    orders: Object.fromEntries(session.orders),
  };
}

function bearerToken(session, auth) {
  if (auth === "admin") return session?.adminAccessToken || null;
  if (auth === "customer") return session?.accessToken || null;
  if (auth === "none") return null;
  return session?.adminAccessToken || session?.accessToken || null;
}

/* ------------------------------------------------------------------ */
/* HTTP core                                                           */
/* ------------------------------------------------------------------ */

/**
 * Perform one tagged HTTP request against the SUT.
 */
async function request(ctx, meta, options = {}) {
  requireObject(ctx, "ctx");
  const {
    method = "GET",
    path,
    query,
    body,
    session,
    auth = "auto",
    headers = {},
    expected = [200],
    negative = [],
  } = options;
  if (!path) throw new ConfigurationError("request path is required");

  tag(ctx, meta);
  hydrateSession(session);

  const url = joinUrl(baseUrl(ctx), path) + encodeQuery(query);
  const requestHeaders = {
    accept: "application/json",
    "user-agent": ctx.userAgent || `commerce-bench/${PLATFORM}`,
    ...headers,
  };
  const token = bearerToken(session, auth);
  if (token) requestHeaders.authorization = `Bearer ${token}`;
  if (body !== undefined) requestHeaders["content-type"] = "application/json";

  const init = {
    method,
    headers: requestHeaders,
    redirect: "manual",
    signal: AbortSignal.timeout(timeoutMs(ctx)),
  };
  if (body !== undefined) init.body = JSON.stringify(body);

  const fetchImpl = ctx.fetch || ctx.http || globalThis.fetch;
  if (typeof fetchImpl !== "function") {
    throw new ConfigurationError("ctx.fetch (or global fetch) is required");
  }

  let response;
  try {
    response = await fetchImpl(url, init);
  } catch (error) {
    const timedOut = error?.name === "TimeoutError"
      || error?.name === "AbortError"
      || /timeout/i.test(String(error?.message || ""));
    throw new AdapterError(
      `network error on ${method} ${path}: ${timedOut ? `timed out after ${timeoutMs(ctx)}ms` : error.message}`,
      {
        code: timedOut ? "TIMEOUT" : "NETWORK_ERROR",
        retryable: true,
        cause: error,
        details: { method, path, timeoutMs: timedOut ? timeoutMs(ctx) : undefined },
      },
    );
  }

  const text = await response.text();
  let data = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = text;
    }
  }
  const result = { status: response.status, method, url, headers: response.headers, data, text };

  if (!expected.includes(response.status)) {
    const apiCode = data && typeof data === "object" ? data.code || data?.error?.code : undefined;
    const apiMessage = data && typeof data === "object"
      ? data.message || data?.error?.message
      : undefined;
    const code = apiCode || `HTTP_${response.status}`;
    const message = apiMessage || truncate(text, 300) || response.statusText;
    const details = { method, path, status: response.status, code, body: truncate(data) };
    if (negative.includes(response.status)) {
      throw new ExpectedNegative(`${method} ${path} -> ${response.status} ${code}: ${message}`, {
        code,
        status: response.status,
        details,
      });
    }
    throw new UnexpectedResponse(
      `${method} ${path} -> ${response.status} ${code}: ${message}`,
      { code, status: response.status, details, retryable: response.status === 429 || response.status >= 500 },
    );
  }

  return result;
}

/**
 * One tagged GraphQL call. EverShop serves the storefront schema at
 * /api/graphql and the admin schema at /api/admin/graphql.
 */
async function graphql(ctx, {
  session,
  admin = false,
  query,
  variables,
  operation,
  family,
  step = "query",
  page,
  limit,
  expected = [200],
  negative = [400],
}) {
  if (!query) throw new ConfigurationError("graphql requires a query document");
  const res = await request(
    ctx,
    {
      family,
      operation,
      route: admin ? ROUTES.ADMIN_GRAPHQL : ROUTES.STOREFRONT_GRAPHQL,
      step,
    },
    {
      method: "POST",
      path: admin ? ROUTES.ADMIN_GRAPHQL : ROUTES.STOREFRONT_GRAPHQL,
      query: { page, limit },
      body: { query, variables: variables || {} },
      session,
      auth: admin ? "admin" : "auto",
      expected,
      negative,
    },
  );
  const payload = res.data;
  if (payload && typeof payload === "object" && Array.isArray(payload.errors) && payload.errors.length) {
    const message = payload.errors.map((e) => e.message).join("; ");
    const details = { operation, errors: payload.errors, body: truncate(payload) };
    if (/not logged in|unauthorized|access denied|permission/i.test(message)) {
      throw new ExpectedNegative(`GraphQL ${operation} denied: ${message}`, {
        code: "UNAUTHORIZED",
        status: 401,
        details,
      });
    }
    if (/not found|invalid cart|does not exist|no such/i.test(message)) {
      throw new ExpectedNegative(`GraphQL ${operation} not found: ${message}`, {
        code: "NOT_FOUND",
        status: 404,
        details,
      });
    }
    throw new UnexpectedResponse(`GraphQL ${operation} failed: ${message}`, {
      code: "GRAPHQL_ERROR",
      details,
    });
  }
  return payload?.data ?? {};
}

/* ------------------------------------------------------------------ */
/* GraphQL documents and shapes                                        */
/* ------------------------------------------------------------------ */

const PRODUCT_FIELDS = `
  productId
  uuid
  name
  sku
  status
  visibility
  urlKey
  url
  price { regular { value currency } special { value currency } }
  inventory { isInStock stockAvailability manageStock }
  image { url }
`;

const PRODUCT_QUERY = `
  query Product($id: ID) {
    product(id: $id) { ${PRODUCT_FIELDS} }
  }
`;

const PRODUCTS_QUERY = `
  query Products($filters: [FilterInput]) {
    products(filters: $filters) {
      items { ${PRODUCT_FIELDS} }
      total
    }
  }
`;

const PRODUCT_DETAIL_QUERY = `
  query ProductDetail($id: ID) {
    product(id: $id) {
      ${PRODUCT_FIELDS}
      variantGroup {
        variantGroupId
        items {
          id
          product { productId sku name }
        }
      }
    }
  }
`;

const CART_QUERY = `
  query Cart($id: String!) {
    cart(id: $id) {
      cartId
      uuid
      totalQty
      coupon
      currency
      grandTotal { value currency }
      items {
        cartItemId
        uuid
        productId
        productSku
        productName
        qty
        finalPrice { value }
        lineTotal { value }
      }
    }
  }
`;

const CUSTOMER_QUERY = `
  query CurrentCustomer {
    currentCustomer {
      customerId
      uuid
      email
      fullName
      status
      addresses {
        customerAddressId
        uuid
        recipient
        givenName
        familyName
        addressLine1
        addressLine2
        locality
        administrativeArea
        postalCode
        country { code name }
        telephone
        isDefault
      }
    }
  }
`;

const ORDER_FIELDS = `
  orderId
  uuid
  orderNumber
  status { code name }
  paymentStatus { code name }
  shipmentStatus { code name }
  currency
  paymentMethod
  grandTotal { value currency }
  placedAt { value }
  createdAt { value }
  items { orderItemId productSku qty }
`;

const ORDER_QUERY = `
  query Order($uuid: String!) {
    order(uuid: $uuid) { ${ORDER_FIELDS} }
  }
`;

const ADMIN_ORDERS_QUERY = `
  query AdminOrders($filters: [FilterInput]) {
    orders(filters: $filters) {
      items { ${ORDER_FIELDS} }
      total
    }
  }
`;

const ADMIN_PRODUCTS_QUERY = `
  query AdminProducts($filters: [FilterInput]) {
    products(filters: $filters) {
      items { ${PRODUCT_FIELDS} }
      total
    }
  }
`;

function shapeProduct(product) {
  if (!product || typeof product !== "object") return product;
  return {
    id: product.productId,
    productId: product.productId,
    uuid: product.uuid,
    name: product.name,
    sku: product.sku,
    status: product.status,
    visibility: product.visibility,
    urlKey: product.urlKey,
    url: product.url,
    price: product.price?.regular?.value,
    specialPrice: product.price?.special?.value,
    currency: product.price?.regular?.currency,
    inStock: product.inventory?.isInStock,
    stockAvailability: product.inventory?.stockAvailability,
    manageStock: product.inventory?.manageStock,
    image: product.image?.url ?? null,
    variantGroupId: product.variantGroup?.variantGroupId ?? null,
    variants: Array.isArray(product.variantGroup?.items)
      ? product.variantGroup.items.map((item) => ({
        id: item.id,
        productId: item.product?.productId,
        sku: item.product?.sku,
        name: item.product?.name,
      }))
      : undefined,
  };
}

function shapeCart(cart) {
  if (!cart) {
    return { cartId: null, uuid: null, items: [], itemCount: 0, coupon: null, totals: null };
  }
  const items = (cart.items || []).map((item) => ({
    lineId: item.uuid,
    itemId: item.cartItemId,
    productId: item.productId,
    sku: item.productSku,
    name: item.productName,
    qty: item.qty,
    price: item.finalPrice?.value,
    lineTotal: item.lineTotal?.value,
  }));
  return {
    cartId: cart.uuid,
    uuid: cart.uuid,
    items,
    itemCount: cart.totalQty,
    coupon: cart.coupon ?? null,
    totals: cart.grandTotal?.value ?? null,
    currency: cart.grandTotal?.currency ?? cart.currency ?? null,
  };
}

function statusCode(value) {
  if (value === undefined || value === null) return null;
  if (typeof value === "object") return value.code ?? value.name ?? null;
  return value;
}

function dateValue(value) {
  if (value === undefined || value === null) return null;
  if (typeof value === "object") return value.value ?? value.text ?? null;
  return value;
}

function shapeOrder(order) {
  if (!order || typeof order !== "object") return order;
  // GraphQL returns camelCase; the checkout REST response is a raw DB row with
  // snake_case columns. Accept both.
  const status = statusCode(order.status);
  return {
    orderId: order.uuid,
    uuid: order.uuid,
    orderNumber: firstDefined(order.orderNumber, order.order_number),
    status,
    state: status,
    paymentStatus: statusCode(firstDefined(order.paymentStatus, order.payment_status)),
    shipmentStatus: statusCode(firstDefined(order.shipmentStatus, order.shipment_status)),
    paymentMethod: firstDefined(order.paymentMethod, order.payment_method),
    total: firstDefined(order.grandTotal?.value, order.grand_total),
    currency: firstDefined(order.grandTotal?.currency, order.currency),
    placedAt: dateValue(firstDefined(order.placedAt, order.placed_at)),
    createdAt: dateValue(firstDefined(order.createdAt, order.created_at)),
    items: order.items,
  };
}

function paginationFilters(page, limit) {
  const filters = [];
  if (page !== undefined && page !== null) filters.push({ key: "page", operation: "eq", value: String(page) });
  if (limit !== undefined && limit !== null) filters.push({ key: "limit", operation: "eq", value: String(limit) });
  return filters;
}

function cursorPage(cursor, fallbackSize) {
  if (cursor && typeof cursor === "object") {
    return {
      page: Number(cursor.page ?? 1) || 1,
      limit: Number(cursor.perPage ?? cursor.limit ?? fallbackSize) || fallbackSize,
    };
  }
  if (cursor !== undefined && cursor !== null && cursor !== "") {
    return { page: Number(cursor) || 1, limit: fallbackSize };
  }
  return { page: 1, limit: fallbackSize };
}

/* ------------------------------------------------------------------ */
/* Lifecycle                                                           */
/* ------------------------------------------------------------------ */

export async function init(ctx) {
  requireObject(ctx, "ctx");
  baseUrl(ctx); // validate early
  const data = await graphql(ctx, {
    query: "query BenchProbe { hello }",
    operation: "init",
    family: "platform",
    step: "probe",
  });
  return {
    platform: PLATFORM,
    adapterVersion: ADAPTER_VERSION,
    contractVersion: CONTRACT_VERSION,
    evershopVersion: EVERSHOP_VERSION,
    baseUrl: baseUrl(ctx),
    storefrontGraphql: ROUTES.STOREFRONT_GRAPHQL,
    adminGraphql: ROUTES.ADMIN_GRAPHQL,
    hello: data.hello ?? null,
    paymentMethod: ctx.paymentMethod || "bench_mock",
    userAgent: ctx.userAgent || `commerce-bench/${PLATFORM}`,
  };
}

/** Config/home fallback: probe plus the first catalog page. */
export async function home(ctx, session = null) {
  const probe = await init(ctx);
  let catalog = null;
  try {
    catalog = await catalogList(ctx, session, { page: 1, pageSize: ctx?.pageSize });
  } catch (error) {
    if (!(error instanceof ExpectedNegative)) throw error;
  }
  return { ...probe, catalog };
}

function fixtureContext(ctx) {
  requireObject(ctx, "ctx");
  const fixturesDir = ctx.fixturesDir || new URL("./fixtures/", import.meta.url).pathname;
  if (typeof ctx.runFixture === "function") {
    return { fixturesDir, run: (name, env) => ctx.runFixture(name, { env }) };
  }
  if (typeof ctx.exec === "function") {
    return {
      fixturesDir,
      run: (name, env) => ctx.exec("bash", [`${fixturesDir}/${name}.sh`], {
        env: { ...(ctx.env || {}), ...(env || {}) },
        cwd: fixturesDir,
      }),
    };
  }
  throw new CapabilityGap(
    "seed/reset",
    "requires ctx.runFixture() or ctx.exec() to run the EverShop fixture scripts",
  );
}

export async function seed(ctx) {
  const { run } = fixtureContext(ctx);
  const profile = setting(ctx, "profile") || "oob";
  const result = await run("seed", { BENCH_PROFILE: profile });
  if (result && result.exitCode) {
    throw new AdapterError(`seed.sh failed with exit code ${result.exitCode}`, {
      code: "SEED_FAILED",
      details: { stdout: truncate(result.stdout), stderr: truncate(result.stderr) },
    });
  }
  return { seeded: true, script: "fixtures/seed.sh", profile };
}

export async function reset(ctx) {
  const { run } = fixtureContext(ctx);
  const profile = setting(ctx, "profile") || "oob";
  const result = await run("reset", {
    BENCH_PROFILE: profile,
    BENCH_ALLOW_PROFILE_CONVERSION: "1",
  });
  if (result && result.exitCode) {
    throw new AdapterError(`reset.sh failed with exit code ${result.exitCode}`, {
      code: "RESET_FAILED",
      details: { stdout: truncate(result.stdout), stderr: truncate(result.stderr) },
    });
  }
  const metadataLine = String(result?.stdout || "")
    .split(/\r?\n/)
    .filter((line) => line.startsWith("BENCH_SNAPSHOT_METADATA="))
    .pop();
  let metadata = null;
  if (metadataLine) {
    try {
      metadata = JSON.parse(metadataLine.slice("BENCH_SNAPSHOT_METADATA=".length));
    } catch {
      metadata = null;
    }
  }
  return { reset: true, script: "fixtures/reset.sh", profile, metadata };
}

/* ------------------------------------------------------------------ */
/* Auth                                                                */
/* ------------------------------------------------------------------ */

function passwordFor(ctx, user, kind) {
  const env = ctx.env || {};
  if (kind === "admin") {
    // The per-VU staff pool has no password in the manifest; the shared
    // fixture secret comes from the environment. The root admin account and
    // the staff pool have different fixture passwords, so pick by identity.
    // A customer password carried by the generic auth descriptor is never
    // used for an admin login.
    const email = String(emailFor(user) || "").toLowerCase();
    const rootAdmin = email && env.BENCH_ADMIN_EMAIL
      && email === String(env.BENCH_ADMIN_EMAIL).toLowerCase();
    return rootAdmin
      ? firstDefined(env.BENCH_ADMIN_PASSWORD, user?.password)
      : firstDefined(env.BENCH_STAFF_PASSWORD, env.BENCH_ADMIN_PASSWORD, user?.password);
  }
  return firstDefined(user?.password, env.BENCH_CUSTOMER_PASSWORD);
}

function emailFor(user) {
  return firstDefined(user?.email, user?.login, user?.username);
}

async function customerLogin(ctx, session, user) {
  const email = emailFor(user);
  const password = passwordFor(ctx, user, "customer");
  if (!email) throw new ConfigurationError("customer login requires user.email (or user.login)");
  if (!password) throw new ConfigurationError("customer login requires user.password or BENCH_CUSTOMER_PASSWORD");
  const res = await request(
    ctx,
    { family: "auth", operation: "login", route: ROUTES.CUSTOMER_TOKENS, step: "customer-token" },
    {
      method: "POST",
      path: ROUTES.CUSTOMER_TOKENS,
      body: { email, password },
      expected: [200],
      negative: [400, 401],
    },
  );
  const data = res.data?.data || {};
  if (!data.accessToken) {
    throw new ExpectedNegative("EverShop returned no customer access token", {
      code: "INVALID_CREDENTIALS",
      status: res.status,
      details: { email },
    });
  }
  session.kind = "customer";
  session.accessToken = data.accessToken;
  session.refreshToken = data.refreshToken || null;
  session.customer = { email };
  return session;
}

async function adminLogin(ctx, session, user) {
  const email = emailFor(user);
  const password = passwordFor(ctx, user, "admin");
  if (!email) throw new ConfigurationError("admin login requires user.email (or user.username)");
  if (!password) {
    throw new ConfigurationError(
      "admin login requires user.password or BENCH_STAFF_PASSWORD/BENCH_ADMIN_PASSWORD",
    );
  }
  const res = await request(
    ctx,
    { family: "auth", operation: "login", route: ROUTES.ADMIN_TOKENS, step: "admin-token" },
    {
      method: "POST",
      path: ROUTES.ADMIN_TOKENS,
      body: { email, password },
      expected: [200],
      negative: [400, 401],
    },
  );
  const data = res.data?.data || {};
  if (!data.accessToken) {
    throw new ExpectedNegative("EverShop returned no admin access token", {
      code: "INVALID_CREDENTIALS",
      status: res.status,
      details: { email },
    });
  }
  session.kind = session.kind === "guest" ? "admin" : session.kind;
  session.adminAccessToken = data.accessToken;
  session.adminRefreshToken = data.refreshToken || null;
  session.admin = { email };
  return session;
}

export async function login(ctx, { user } = {}) {
  if (!user) throw new ConfigurationError("login(ctx, {user}) requires a user descriptor");
  const session = createSession("guest");
  if (user.guest || user.kind === "guest") {
    session.user = { login: "guest", role: "guest" };
    return serializeSession(session);
  }
  const kind = user.kind === "admin" || user.role === "admin" || user.role === "staff" || user.staff === true
    ? "admin"
    : "customer";
  if (kind === "admin") await adminLogin(ctx, session, user);
  else await customerLogin(ctx, session, user);
  session.user = {
    email: emailFor(user),
    role: kind,
  };
  return serializeSession(session);
}

export async function refresh(ctx, session) {
  hydrateSession(session);
  if (!session) throw new ConfigurationError("refresh requires a session");
  if (session.adminRefreshToken) {
    const res = await request(
      ctx,
      { family: "auth", operation: "refresh", route: ROUTES.ADMIN_REFRESH, step: "admin-refresh" },
      {
        method: "POST",
        path: ROUTES.ADMIN_REFRESH,
        body: { refreshToken: session.adminRefreshToken },
        expected: [200],
        negative: [400, 401],
      },
    );
    const token = res.data?.data?.accessToken;
    if (!token) throw new UnexpectedResponse("admin refresh returned no access token", { details: { body: truncate(res.data) } });
    session.adminAccessToken = token;
    return serializeSession(session);
  }
  if (session.refreshToken) {
    const res = await request(
      ctx,
      { family: "auth", operation: "refresh", route: ROUTES.CUSTOMER_REFRESH, step: "customer-refresh" },
      {
        method: "POST",
        path: ROUTES.CUSTOMER_REFRESH,
        body: { refreshToken: session.refreshToken },
        expected: [200],
        negative: [400, 401],
      },
    );
    const token = res.data?.data?.accessToken;
    if (!token) throw new UnexpectedResponse("customer refresh returned no access token", { details: { body: truncate(res.data) } });
    session.accessToken = token;
    return serializeSession(session);
  }
  throw new CapabilityGap("refresh", "the session carries no refresh token");
}

export async function logout(ctx, session) {
  hydrateSession(session);
  if (!session) return { loggedOut: true, serverSide: false };
  // The cookie-session logout route exists, but a bearer JWT cannot be revoked
  // by it. Try the route only for an admin cookie session; regardless, the
  // adapter reports serverSide:false for the stateless tokens.
  let routeStatus = null;
  if (session.adminAccessToken && ctx?.config?.cookieLogout === true) {
    try {
      const res = await request(
        ctx,
        { family: "auth", operation: "logout", route: ROUTES.ADMIN_LOGOUT, step: "admin-logout" },
        { path: ROUTES.ADMIN_LOGOUT, session, auth: "admin", expected: [200, 302], negative: [401, 403] },
      );
      routeStatus = res.status;
    } catch (error) {
      if (!(error instanceof ExpectedNegative)) throw error;
      routeStatus = error.status;
    }
  }
  session.accessToken = null;
  session.refreshToken = null;
  session.adminAccessToken = null;
  session.adminRefreshToken = null;
  session.customer = null;
  session.admin = null;
  session.kind = "guest";
  return {
    loggedOut: true,
    serverSide: false,
    reason: "EverShop bearer JWTs are stateless; the client tokens were discarded",
    routeStatus,
  };
}

export async function profile(ctx, session, { updates } = {}) {
  hydrateSession(session);
  if (!session?.accessToken) throw new ConfigurationError("profile requires a customer session");
  const data = await graphql(ctx, {
    session,
    query: CUSTOMER_QUERY,
    operation: "profile",
    family: "auth",
    step: "read",
  });
  let customer = data.currentCustomer;
  if (updates && typeof updates === "object" && Object.keys(updates).length) {
    const res = await request(
      ctx,
      { family: "auth", operation: "profile", route: ROUTES.CUSTOMER_ME, step: "update" },
      {
        method: "PATCH",
        path: ROUTES.CUSTOMER_ME,
        body: updates,
        session,
        auth: "customer",
        expected: [200],
        negative: [400, 401],
      },
    );
    customer = res.data?.data || customer;
  }
  return customer;
}

export async function register(ctx, { user } = {}) {
  if (!user) throw new ConfigurationError("register requires a user descriptor");
  const email = emailFor(user);
  const password = user.password;
  if (!email || !password) throw new ConfigurationError("register requires email and password");
  const res = await request(
    ctx,
    { family: "auth", operation: "register", route: ROUTES.CUSTOMERS, step: "create" },
    {
      method: "POST",
      path: ROUTES.CUSTOMERS,
      body: { email, password, full_name: user.full_name || user.fullName || user.username || null },
      expected: [200],
      negative: [400, 409],
    },
  );
  return { registered: true, customer: res.data?.data ?? null };
}

export async function forgotPassword(ctx, { user } = {}) {
  void ctx;
  void user;
  throw new CapabilityGap(
    "forgotPassword",
    "EverShop emails the reset token; the benchmark disables outbound email and the token is never returned in-band",
  );
}

/* ------------------------------------------------------------------ */
/* Catalog                                                             */
/* ------------------------------------------------------------------ */

export async function catalogList(ctx, session, { cursor, page, pageSize } = {}) {
  const paging = cursorPage(cursor, pageSize ?? ctx?.pageSize ?? DEFAULT_PAGE_SIZE);
  const pageNo = page ?? paging.page;
  const limit = pageSize ?? paging.limit;
  const data = await graphql(ctx, {
    session,
    query: PRODUCTS_QUERY,
    variables: { filters: paginationFilters(pageNo, limit) },
    operation: "catalogList",
    family: "catalog_reads",
    step: `page:${pageNo}`,
    page: pageNo,
    limit,
  });
  const collection = data.products || {};
  const items = (collection.items || []).map(shapeProduct);
  return {
    items,
    cursor: { page: pageNo, perPage: limit },
    nextCursor: items.length ? { page: pageNo + 1, perPage: limit } : null,
    total: Number(collection.total || 0),
    currentPage: pageNo,
  };
}

export async function search(ctx, session, { query, cursor, page, pageSize } = {}) {
  if (!query) throw new ConfigurationError("search requires a non-empty query");
  const paging = cursorPage(cursor, pageSize ?? ctx?.pageSize ?? DEFAULT_PAGE_SIZE);
  const pageNo = page ?? paging.page;
  const limit = pageSize ?? paging.limit;
  const data = await graphql(ctx, {
    session,
    query: PRODUCTS_QUERY,
    variables: {
      filters: [{ key: "keyword", operation: "eq", value: String(query) }, ...paginationFilters(pageNo, limit)],
    },
    operation: "search",
    family: "catalog_reads",
    step: "search",
    page: pageNo,
    limit,
  });
  const collection = data.products || {};
  return {
    query,
    items: (collection.items || []).map(shapeProduct),
    total: Number(collection.total || 0),
    cursor: { page: pageNo, perPage: limit },
  };
}

async function productBySku(ctx, session, sku, { detail = false } = {}) {
  const data = await graphql(ctx, {
    session,
    query: PRODUCTS_QUERY,
    // The sku filter supports like/in only; `eq` is silently ignored and
    // would return an unrelated default product.
    variables: { filters: [{ key: "sku", operation: "in", value: String(sku) }] },
    operation: detail ? "productDetail" : "cartAdd",
    family: detail ? "catalog_reads" : "cart",
    step: detail ? "read-by-sku" : "resolve-sku",
  });
  const item = data.products?.items?.[0];
  return item ? shapeProduct(item) : null;
}

export async function productDetail(ctx, session, { productId } = {}) {
  if (productId === undefined || productId === null || productId === "") {
    throw new ConfigurationError("productDetail requires productId");
  }
  if (!isNumericId(productId)) {
    const product = await productBySku(ctx, session, productId, { detail: true });
    if (!product) {
      throw new ExpectedNegative(`product ${productId} was not found`, {
        code: "PRODUCT_NOT_FOUND",
        status: 404,
        details: { productId: String(productId) },
      });
    }
    return product;
  }
  const data = await graphql(ctx, {
    session,
    query: PRODUCT_DETAIL_QUERY,
    variables: { id: String(productId) },
    operation: "productDetail",
    family: "catalog_reads",
    step: "read",
  });
  if (!data.product) {
    throw new ExpectedNegative(`product ${productId} was not found`, {
      code: "PRODUCT_NOT_FOUND",
      status: 404,
      details: { productId: String(productId) },
    });
  }
  return shapeProduct(data.product);
}

/* ------------------------------------------------------------------ */
/* Cart                                                                */
/* ------------------------------------------------------------------ */

export async function cartGet(ctx, session, { cartId } = {}) {
  hydrateSession(session);
  const uuid = normalizeUuid(cartId || session?.cartUuid);
  if (!uuid) return { ...shapeCart(null), reason: "no cart in this session yet" };
  const data = await graphql(ctx, {
    session,
    query: CART_QUERY,
    variables: { id: String(uuid) },
    operation: "cartGet",
    family: "cart",
    step: "read",
    negative: [400, 404],
  });
  return shapeCart(data.cart);
}

async function resolveSku(ctx, session, productId) {
  if (productId === undefined || productId === null || productId === "") {
    throw new ConfigurationError("cartAdd requires productId");
  }
  if (isNumericId(productId)) {
    const product = await productDetail(ctx, session, { productId });
    return product.sku;
  }
  return String(productId);
}

export async function cartAdd(ctx, session, { productId, qty = 1 } = {}) {
  hydrateSession(session);
  if (!session) throw new ConfigurationError("cartAdd requires a session");
  const sku = await resolveSku(ctx, session, productId);
  const quantity = Number(qty);
  if (!Number.isInteger(quantity) || quantity <= 0) {
    throw new ConfigurationError("cartAdd qty must be a positive integer");
  }

  let res;
  if (!session.cartUuid) {
    res = await request(
      ctx,
      { family: "cart", operation: "cartAdd", route: ROUTES.CARTS, step: "create-cart" },
      {
        method: "POST",
        path: ROUTES.CARTS,
        body: {
          items: [{ sku, qty: quantity }],
          ...(session.customer?.email ? { customer_email: session.customer.email } : {}),
        },
        session,
        expected: [200],
        negative: [400, 404],
      },
    );
    const data = res.data?.data || {};
    session.cartUuid = data.cartId ? normalizeUuid(data.cartId) : null;
    session.cartId = session.cartUuid;
    const item = Array.isArray(data.items) ? data.items[0] : null;
    if (!item) {
      throw new ExpectedNegative("EverShop created a cart but returned no item", {
        code: "LINE_NOT_RESOLVED",
        status: res.status,
        details: { sku },
      });
    }
    session.lineId = item.uuid;
    return {
      lineId: item.uuid,
      cartId: session.cartUuid,
      items: [{ lineId: item.uuid, sku: item.product_sku ?? sku, qty: item.qty }],
      itemCount: data.count ?? quantity,
    };
  }

  res = await request(
    ctx,
    { family: "cart", operation: "cartAdd", route: "/api/cart/:cart_id/items", step: "add-item" },
    {
      method: "POST",
      path: ROUTES.CART_ITEMS(session.cartUuid),
      body: { sku, qty: quantity },
      session,
      expected: [200],
      negative: [400, 404],
    },
  );
  const data = res.data?.data || {};
  const item = data.item;
  if (!item) {
    throw new ExpectedNegative("EverShop accepted the add but returned no line", {
      code: "LINE_NOT_RESOLVED",
      status: res.status,
      details: { sku, cartId: session.cartUuid },
    });
  }
  session.lineId = item.uuid;
  return {
    lineId: item.uuid,
    cartId: session.cartUuid,
    items: [{ lineId: item.uuid, sku: item.product_sku ?? sku, qty: item.qty }],
    itemCount: data.count ?? null,
  };
}

export async function cartUpdate(ctx, session, { lineId, qty } = {}) {
  hydrateSession(session);
  if (!lineId) throw new ConfigurationError("cartUpdate requires lineId");
  if (qty === undefined) throw new ConfigurationError("cartUpdate requires qty");
  if (!session?.cartUuid) throw new ConfigurationError("cartUpdate requires a cart in the session");
  const target = Number(qty);
  if (!Number.isInteger(target) || target <= 0) throw new ConfigurationError("cartUpdate qty must be a positive integer");

  const current = await cartGet(ctx, session);
  const line = (current.items || []).find((item) => String(item.lineId) === String(lineId));
  if (!line) {
    throw new ExpectedNegative(`cart line ${lineId} is not in the cart`, {
      code: "LINE_NOT_FOUND",
      status: 404,
      details: { lineId, cartId: session.cartUuid },
    });
  }
  const delta = target - Number(line.qty);
  if (delta === 0) {
    return { lineId, qty: target, cartId: session.cartUuid, changed: false, items: current.items };
  }
  const res = await request(
    ctx,
    { family: "cart", operation: "cartUpdate", route: "/api/cart/:cart_id/items/:item_id", step: "update-qty" },
    {
      method: "PATCH",
      path: ROUTES.CART_ITEM(session.cartUuid, lineId),
      body: { action: delta > 0 ? "increase" : "decrease", qty: Math.abs(delta) },
      session,
      expected: [200],
      negative: [400, 404],
    },
  );
  const item = res.data?.data?.item;
  return {
    lineId,
    qty: item?.qty ?? target,
    cartId: session.cartUuid,
    changed: true,
    action: delta > 0 ? "increase" : "decrease",
    delta: Math.abs(delta),
    items: item ? [{ lineId, sku: item.product_sku, qty: item.qty }] : undefined,
    note: "EverShop updates qty relatively; this is the computed delta from a prior read",
  };
}

export async function cartRemove(ctx, session, { lineId } = {}) {
  hydrateSession(session);
  if (!lineId) throw new ConfigurationError("cartRemove requires lineId");
  if (!session?.cartUuid) throw new ConfigurationError("cartRemove requires a cart in the session");
  const res = await request(
    ctx,
    { family: "cart", operation: "cartRemove", route: "/api/cart/:cart_id/items/:item_id", step: "remove" },
    {
      method: "DELETE",
      path: ROUTES.CART_ITEM(session.cartUuid, lineId),
      session,
      expected: [200],
      negative: [400, 404],
    },
  );
  const item = res.data?.data?.item;
  return { lineId, removed: true, cartId: session.cartUuid, item: item ?? null };
}

export async function couponApply(ctx, session, { code } = {}) {
  hydrateSession(session);
  if (!code) throw new ConfigurationError("couponApply requires code");
  if (!session?.cartUuid) throw new ConfigurationError("couponApply requires a cart in the session");
  const res = await request(
    ctx,
    { family: "cart", operation: "couponApply", route: "/api/carts/:cart_id/coupons", step: "apply" },
    {
      method: "POST",
      path: ROUTES.CART_COUPONS(session.cartUuid),
      body: { coupon: String(code) },
      session,
      expected: [200],
      negative: [400, 404],
    },
  );
  const cart = await cartGet(ctx, session);
  if (String(cart.coupon || "").toLowerCase() !== String(code).toLowerCase()) {
    throw new ExpectedNegative(`EverShop did not store coupon ${code} on the cart`, {
      code: "COUPON_NOT_APPLIED",
      status: 422,
      details: { code, cartCoupon: cart.coupon, body: truncate(res.data) },
    });
  }
  return {
    code,
    applied: true,
    cartId: session.cartUuid,
    discount: cart.discount ?? null,
    totals: cart.totals,
    note: "EverShop validates the coupon during the checkout calculation, not at apply time",
  };
}

/* ------------------------------------------------------------------ */
/* Checkout / orders / payment                                         */
/* ------------------------------------------------------------------ */

const ADDRESS_ALIASES = {
  firstName: "first_name",
  lastName: "last_name",
  address1: "address_1",
  address2: "address_2",
  zip: "postcode",
  postalCode: "postal_code",
  phone: "telephone",
  phoneNumber: "telephone",
};

function normalizeAddress(input, label = "address") {
  if (!input || typeof input !== "object") throw new ConfigurationError(`${label} must be an object`);
  const address = { ...input };
  for (const [from, to] of Object.entries(ADDRESS_ALIASES)) {
    if (address[from] !== undefined && address[to] === undefined) address[to] = address[from];
  }
  return address;
}

/** EverShop's cart address shape (see addCartAddress/payloadSchema.json). */
function toEverShopAddress(address) {
  const street = firstDefined(address.address_line_1, address.address1, address.address_1, "");
  const street2 = firstDefined(address.address_line_2, address.address2, address.address_2, "");
  const fullName = firstDefined(
    address.recipient,
    [address.first_name, address.last_name].filter(Boolean).join(" ").trim(),
    address.full_name,
    "",
  );
  const country = String(firstDefined(address.country, address.country_code, "IN")).toUpperCase();
  const shaped = {
    recipient: fullName || null,
    given_name: firstDefined(address.given_name, address.first_name, null),
    family_name: firstDefined(address.family_name, address.last_name, null),
    organization: address.organization ?? null,
    address_line_1: street || null,
    address_line_2: street2 || null,
    address_line_3: address.address_line_3 ?? null,
    dependent_locality: address.dependent_locality ?? null,
    locality: firstDefined(address.locality, address.city, null),
    administrative_area: firstDefined(address.administrative_area, address.state, address.province, null),
    postal_code: firstDefined(address.postal_code, address.postcode, address.zip, null),
    sorting_code: address.sorting_code ?? null,
    country,
    telephone: firstDefined(address.telephone, address.phone, address.phone_number, null),
    extra: address.extra ?? null,
  };
  if (!shaped.address_line_1 || !shaped.locality || !shaped.postal_code) {
    throw new ConfigurationError(
      `${"address"} is missing address_line_1/locality/postal_code`,
      { details: { provided: Object.keys(address) } },
    );
  }
  return shaped;
}

async function resolveAddress(ctx, session, addressId) {
  if (addressId && typeof addressId === "object") return normalizeAddress(addressId);
  if (addressId === undefined || addressId === null || addressId === "") return null;
  const direct = session?.addresses?.[addressId] || ctx?.addresses?.[addressId] || ctx?.state?.addresses?.[addressId];
  if (direct) return normalizeAddress(direct);
  if (typeof ctx?.resolveAddress === "function") {
    const resolved = await ctx.resolveAddress(addressId, session);
    if (resolved) return normalizeAddress(resolved);
  }
  if (session?.accessToken) {
    const data = await graphql(ctx, {
      session,
      query: CUSTOMER_QUERY,
      operation: "checkout",
      family: "checkout",
      step: "resolve-address",
    });
    const found = (data.currentCustomer?.addresses || [])
      .find((address) => String(address.uuid) === String(addressId) || String(address.customerAddressId) === String(addressId));
    if (found) {
      return normalizeAddress({
        first_name: found.givenName,
        last_name: found.familyName,
        address_1: found.addressLine1,
        address_2: found.addressLine2,
        city: found.locality,
        state: found.administrativeArea,
        postcode: found.postalCode,
        country: found.country?.code,
        telephone: found.telephone,
        email: data.currentCustomer?.email,
      });
    }
  }
  throw new ExpectedNegative(`address ${addressId} could not be resolved`, {
    code: "ADDRESS_NOT_FOUND",
    status: 404,
    details: { addressId: String(addressId), sources: ["session.addresses", "ctx.addresses", "ctx.resolveAddress", "customer address book"] },
  });
}

export async function checkout(ctx, session, {
  addressId,
  shippingMethod,
  paymentMethod,
  payment_method,
  email,
  note,
} = {}) {
  hydrateSession(session);
  if (!session) throw new ConfigurationError("checkout requires a session");
  if (!session.cartUuid) {
    throw new ExpectedNegative("checkout requires a non-empty cart in this session", {
      code: "CART_EMPTY",
      status: 400,
    });
  }
  const address = await resolveAddress(ctx, session, addressId);
  if (!address) throw new ConfigurationError("checkout requires an address object or a resolvable addressId");
  const customerEmail = firstDefined(email, session.customer?.email, address.email, ctx.customerEmail);
  if (!customerEmail) {
    throw new ConfigurationError(
      "checkout requires a customer email from the session, the address, or ctx.customerEmail",
    );
  }
  const method = firstDefined(shippingMethod, ctx?.config?.defaultShippingMethod, ctx?.state?.shippingMethodId);
  if (!method) {
    throw new ConfigurationError(
      "checkout requires a shipping method handle (EverShop core method UUID from the seed manifest)",
    );
  }
  const provider = firstDefined(ctx?.config?.shippingProvider, "core");
  const payment = firstDefined(paymentMethod, payment_method, ctx.paymentMethod, "bench_mock");
  const billing = toEverShopAddress(address);
  const shipping = toEverShopAddress(address);

  const res = await request(
    ctx,
    { family: "checkout", operation: "checkout", route: "/api/carts/:cart_id/checkout", step: "place-order" },
    {
      method: "POST",
      path: ROUTES.CART_CHECKOUT(session.cartUuid),
      body: {
        cart_id: session.cartUuid,
        customer: { email: customerEmail },
        shippingAddress: shipping,
        billingAddress: billing,
        shippingMethod: String(method),
        shippingProvider: String(provider),
        paymentMethod: String(payment),
        ...(note ? { note: String(note) } : {}),
      },
      session,
      expected: [200],
      negative: [400, 404],
    },
  );
  const order = res.data?.data || {};
  if (!order.uuid) {
    throw new UnexpectedResponse("EverShop checkout returned no order UUID", {
      details: { body: truncate(res.data) },
    });
  }
  const shaped = shapeOrder(order);
  const checkoutApi = ROUTES.CART_CHECKOUT(session.cartUuid);
  session.orders.set(String(order.uuid), shaped);
  session.cartUuid = null;
  session.cartId = null;
  session.lineId = null;
  return {
    ...shaped,
    orderId: order.uuid,
    orderKey: null,
    paymentMethod: payment,
    shippingMethod: String(method),
    shippingProvider: String(provider),
    checkoutApi,
  };
}

async function readOrder(ctx, session, { orderId, admin = false } = {}) {
  if (!orderId) throw new ConfigurationError("order read requires orderId");
  const data = await graphql(ctx, {
    session,
    admin,
    query: ORDER_QUERY,
    variables: { uuid: String(orderId) },
    operation: "orderRead",
    family: "checkout",
    step: admin ? "admin-read" : "read",
    negative: [400],
  });
  return data.order ? shapeOrder(data.order) : null;
}

export async function orderRead(ctx, session, { orderId } = {}) {
  hydrateSession(session);
  if (!orderId) throw new ConfigurationError("orderRead requires orderId");
  const admin = Boolean(session?.adminAccessToken);
  const order = await readOrder(ctx, session, { orderId, admin });
  if (order) return order;
  if (session?.accessToken) {
    throw new ExpectedNegative(`order ${orderId} was not found for this customer`, {
      code: "ORDER_NOT_FOUND",
      status: 404,
      details: { orderId: String(orderId) },
    });
  }
  throw new CapabilityGap(
    "orderRead",
    "guest order reads need EverShop's tracking token; the adapter never proxies them through admin credentials",
    { orderId: String(orderId) },
  );
}

/* ---------------- Mock gateway (outside the SUT) ---------------- */

function gatewayBase(ctx) {
  return String(
    firstDefined(ctx?.gatewayUrl, ctx?.config?.gatewayUrl, ctx?.env?.BENCH_GATEWAY_URL, "http://127.0.0.1:9099"),
  ).replace(/\/+$/, "");
}

async function gatewayRequest(ctx, meta, { method = "GET", path, body, idempotencyKey } = {}) {
  if (!path) throw new ConfigurationError("gateway path is required");
  tag(ctx, meta);
  const headers = { accept: "application/json" };
  if (body !== undefined) headers["content-type"] = "application/json";
  if (idempotencyKey) headers["idempotency-key"] = idempotencyKey;
  const fetchImpl = ctx.fetch || ctx.http || globalThis.fetch;
  if (typeof fetchImpl !== "function") throw new ConfigurationError("ctx.fetch (or global fetch) is required");
  const init = {
    method,
    headers,
    signal: AbortSignal.timeout(timeoutMs(ctx)),
  };
  if (body !== undefined) init.body = JSON.stringify(body);
  const response = await fetchImpl(`${gatewayBase(ctx)}${path}`, init);
  const text = await response.text();
  let data = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = text;
    }
  }
  return { status: response.status, data, text };
}

function gatewayAmount(order) {
  const total = Number(order?.total ?? order?.grandTotal?.value);
  if (!Number.isFinite(total) || total < 0) return null;
  return Math.round(total * 100);
}

export async function pay(ctx, session, { orderId, amount, adminCapture, paymentMethod } = {}) {
  hydrateSession(session);
  if (!orderId) throw new ConfigurationError("pay requires orderId");
  const admin = Boolean(session?.adminAccessToken);
  const before = await readOrder(ctx, session, { orderId, admin });
  if (!before) {
    throw new ExpectedNegative(`order ${orderId} was not found`, {
      code: "ORDER_NOT_FOUND",
      status: 404,
      details: { orderId: String(orderId) },
    });
  }
  const method = String(paymentMethod || before.paymentMethod || "").toLowerCase();
  if (method === "cod") {
    // Cash on delivery is collected offline. Never charge it and never claim a
    // capture; the order read is the only verification performed.
    return {
      orderId,
      orderNumber: before.orderNumber,
      intent: false,
      captured: false,
      verified: true,
      read: true,
      naReason: "offline_cash_on_delivery",
      "n/a": "offline_cash_on_delivery",
      alreadyPaid: false,
      status: before.status,
      state: before.status ?? null,
      paymentMethod: "cod",
      orderPaymentStatus: before.paymentStatus,
      provider: "cod",
    };
  }
  if (String(before.paymentStatus || "").toLowerCase() === "paid") {
    return {
      orderId,
      orderNumber: before.orderNumber,
      intent: true,
      captured: true,
      verified: true,
      alreadyPaid: true,
      orderPaymentStatus: before.paymentStatus,
      status: before.status,
      provider: "mock-gateway",
    };
  }
  const amountMinor = Number.isFinite(Number(amount))
    ? Math.round(Number(amount) * 100)
    : gatewayAmount(before);
  if (amountMinor === null) {
    throw new CapabilityGap(
      "pay",
      "the order amount is unavailable from the order read and the caller supplied none",
      { orderId: String(orderId) },
    );
  }
  const currency = before.currency || "INR";
  const intentKey = `intent:${orderId}:${amountMinor}:${currency}`;
  const intentRes = await gatewayRequest(
    ctx,
    { family: "checkout", operation: "pay", route: "mock-gateway:/v1/intents", step: "create-intent" },
    {
      method: "POST",
      path: "/v1/intents",
      idempotencyKey: intentKey,
      body: {
        amount_minor: amountMinor,
        currency,
        order_ref: String(orderId),
        idempotency_key: intentKey,
      },
    },
  );
  if (![200, 201].includes(intentRes.status) || !intentRes.data?.id) {
    throw new UnexpectedResponse(`mock gateway intent creation failed (${intentRes.status})`, {
      code: "GATEWAY_ERROR",
      status: intentRes.status,
      details: { body: truncate(intentRes.data) },
    });
  }
  const intent = intentRes.data;
  const confirmKey = `confirm:${orderId}`;
  const confirmRes = await gatewayRequest(
    ctx,
    { family: "checkout", operation: "pay", route: "mock-gateway:/v1/intents/:id/confirm", step: "confirm" },
    {
      method: "POST",
      path: `/v1/intents/${encodeURIComponent(intent.id)}/confirm`,
      idempotencyKey: confirmKey,
      body: { idempotency_key: confirmKey, payment_ref: `evershop:${orderId}` },
    },
  );
  if ([500, 502, 503, 504].includes(confirmRes.status)) {
    return {
      orderId,
      orderNumber: before.orderNumber,
      intent: true,
      intentId: intent.id,
      captured: false,
      gatewayFault: { status: confirmRes.status, body: confirmRes.data },
      orderPaymentStatus: before.paymentStatus,
      verified: true,
      provider: "mock-gateway",
      paymentFallback: "adapter-mediated",
    };
  }
  if (confirmRes.status !== 200) {
    throw new UnexpectedResponse(`mock gateway confirm failed (${confirmRes.status})`, {
      code: "GATEWAY_ERROR",
      status: confirmRes.status,
      details: { body: truncate(confirmRes.data) },
    });
  }
  const captured = confirmRes.data?.status === "succeeded";
  const wantAdminCapture = adminCapture ?? ctx?.config?.adminCapture === true;
  let capture = null;
  if (captured && wantAdminCapture && session?.adminAccessToken) {
    try {
      const res = await request(
        ctx,
        { family: "checkout", operation: "pay", route: "/api/orders/:id/capture", step: "admin-capture" },
        {
          method: "POST",
          path: ROUTES.ORDER_CAPTURE(orderId),
          session,
          auth: "admin",
          expected: [200],
          negative: [400, 404],
        },
      );
      capture = { ok: true, status: res.status, data: res.data?.data ?? res.data };
    } catch (error) {
      capture = { ok: false, code: error.code, status: error.status, message: error.message };
    }
  }
  const after = await readOrder(ctx, session, { orderId, admin }).catch(() => null);
  return {
    orderId,
    orderNumber: before.orderNumber,
    intent: true,
    intentId: intent.id,
    captured,
    gatewayPaymentId: confirmRes.data?.payment_id ?? null,
    gatewayDuplicate: Boolean(confirmRes.data?.duplicate),
    orderPaymentStatus: after?.paymentStatus ?? before.paymentStatus,
    reconciled: Boolean(capture?.ok) || String(after?.paymentStatus || "").toLowerCase() === "paid",
    verified: Boolean(after),
    status: after?.status ?? before.status,
    provider: "mock-gateway",
    paymentFallback: "adapter-mediated",
    ...(capture ? { adminCapture: capture } : {}),
    ...(captured && !capture && !(String(after?.paymentStatus || "").toLowerCase() === "paid")
      ? {
        naReason: "no_customer_capture_endpoint",
        note: "gateway capture succeeded but the EverShop order state was not reconciled; admin capture is opt-in",
      }
      : {}),
  };
}

/* ---------------- Inbound webhook evidence ---------------- */

function gatewayEvents(payload) {
  if (Array.isArray(payload)) return payload;
  if (Array.isArray(payload?.events)) return payload.events;
  if (Array.isArray(payload?.data)) return payload.data;
  return [];
}

function verifyGatewaySignature(event, secret) {
  if (!secret || !event || typeof event !== "object") return false;
  const signature = event.signature;
  if (!signature) return false;
  const { signature: _ignored, ...rest } = event;
  const mac = createHmac("sha256", secret).update(stableStringify(rest)).digest("hex");
  return mac === signature;
}

export async function webhook(ctx, session, { since = 0, deliverTo, secret } = {}) {
  const res = await gatewayRequest(
    ctx,
    { family: "checkout", operation: "webhook", route: "mock-gateway:/v1/events", step: "read-events" },
    { path: `/v1/events?since=${encodeURIComponent(String(since))}` },
  );
  if (res.status !== 200) {
    throw new UnexpectedResponse(`mock gateway events failed (${res.status})`, {
      code: "GATEWAY_ERROR",
      status: res.status,
      details: { body: truncate(res.data) },
    });
  }
  const events = gatewayEvents(res.data);
  const sharedSecret = firstDefined(secret, ctx?.config?.gatewaySecret, ctx?.env?.BENCH_GATEWAY_SECRET);
  const verified = [];
  const unverified = [];
  for (const event of events) {
    if (verifyGatewaySignature(event, sharedSecret)) verified.push(event);
    else unverified.push(event);
  }
  let delivered = 0;
  let deliveryFailures = 0;
  if (deliverTo) {
    for (const event of verified) {
      try {
        await request(
          ctx,
          { family: "checkout", operation: "webhook", route: "bench-delivery", step: "deliver-event" },
          {
            method: "POST",
            path: deliverTo,
            body: event,
            auth: "none",
            headers: { "x-bench-signature": String(event.signature || "") },
            expected: [200, 201, 202, 204],
            negative: [400, 404, 409, 500],
          },
        );
        delivered += 1;
      } catch {
        deliveryFailures += 1;
      }
    }
  }
  return {
    since: Number(since) || 0,
    events: events.length,
    verified: verified.length,
    unverified: unverified.length,
    delivered,
    deliveryFailures,
    engineReconciled: false,
    reason: "EverShop has no inbound payment-webhook endpoint in this stack; the adapter reports verified gateway events and never mutates orders itself",
    orderIds: verified.map((event) => event.order_ref).filter(Boolean),
    session: session ? serializeSession(session) : null,
  };
}

/* ------------------------------------------------------------------ */
/* Admin                                                               */
/* ------------------------------------------------------------------ */

async function ensureAdmin(ctx, session, staff) {
  const handle = hydrateSession(session) || createSession("admin");
  if (handle.adminAccessToken) return handle;
  const email = firstDefined(
    staff?.email,
    staff?.username,
    ctx?.env?.BENCH_ADMIN_EMAIL,
    "benchadmin@example.invalid",
  );
  const password = firstDefined(ctx?.env?.BENCH_STAFF_PASSWORD, ctx?.env?.BENCH_ADMIN_PASSWORD);
  await adminLogin(ctx, handle, { email, password });
  return handle;
}

function adminCollection(ctx, session, { query, variables, operation, step, page, limit }) {
  return graphql(ctx, {
    session,
    admin: true,
    query,
    variables,
    operation,
    family: "admin",
    step,
    page,
    limit,
  });
}

export async function adminOrdersPage(ctx, session, { page, pageSize, cursor } = {}) {
  const paging = cursorPage(cursor, pageSize ?? ctx?.pageSize ?? DEFAULT_PAGE_SIZE);
  const pageNo = page ?? paging.page;
  const limit = pageSize ?? paging.limit;
  const admin = await ensureAdmin(ctx, session);
  const data = await adminCollection(ctx, admin, {
    query: ADMIN_ORDERS_QUERY,
    variables: { filters: paginationFilters(pageNo, limit) },
    operation: "adminOrdersPage",
    step: `page:${pageNo}`,
    page: pageNo,
    limit,
  });
  const collection = data.orders || {};
  return {
    items: (collection.items || []).map(shapeOrder),
    total: Number(collection.total || 0),
    currentPage: pageNo,
    cursor: { page: pageNo, perPage: limit },
  };
}

const ADMIN_RESOURCE_QUERIES = Object.freeze({
  orders: { query: ADMIN_ORDERS_QUERY, collection: "orders" },
  products: { query: ADMIN_PRODUCTS_QUERY, collection: "products" },
  customers: {
    query: `query AdminCustomers($filters:[FilterInput]) { customers(filters:$filters) { items { customerId uuid email fullName status createdAt } total } }`,
    collection: "customers",
  },
  adminUsers: {
    query: `query AdminUsers($filters:[FilterInput]) { adminUsers(filters:$filters) { items { adminUserId uuid email fullName status } total } }`,
    collection: "adminUsers",
  },
});

export async function adminRead(ctx, session, { resource, query, page, pageSize, cursor, staff } = {}) {
  if (!resource) throw new ConfigurationError("adminRead requires resource");
  const name = String(resource).replace(/^\/+|\/+$/g, "").toLowerCase();
  const alias = name === "dashboard" ? "dashboard" : name === "auditlog" || name === "audit_log" ? "auditLog" : name;
  if (alias === "dashboard" || alias === "auditLog") {
    throw new CapabilityGap("adminRead", `EverShop 2.4 has no '${alias}' admin GraphQL resource`);
  }
  if (alias === "coupons") {
    throw new CapabilityGap(
      "adminRead",
      "EverShop's admin GraphQL coupons resolver returns an empty list unless context.user is set by a session cookie; bearer-token auth leaves it unset and the query errors on non-null CouponCollection.total. There is no admin coupon list REST endpoint.",
    );
  }
  const spec = ADMIN_RESOURCE_QUERIES[alias];
  if (!spec) throw new CapabilityGap("adminRead", `unsupported admin resource '${resource}'`);
  const paging = cursorPage(cursor, pageSize ?? ctx?.pageSize ?? DEFAULT_PAGE_SIZE);
  const pageNo = page ?? paging.page;
  const limit = pageSize ?? paging.limit;
  const admin = await ensureAdmin(ctx, session, staff);
  const data = await adminCollection(ctx, admin, {
    query: spec.query,
    variables: { filters: paginationFilters(pageNo, limit) },
    operation: "adminRead",
    step: `${alias}:page:${pageNo}`,
    page: pageNo,
    limit,
  });
  const collection = data[spec.collection] || {};
  return {
    resource: alias,
    items: collection.items || [],
    total: Number(collection.total || 0),
    currentPage: pageNo,
    data: collection,
    ...(query ? { query } : {}),
  };
}

export async function adminMutate(ctx, session, { action, targetId, payload } = {}) {
  if (!action) throw new ConfigurationError("adminMutate requires action");
  const admin = await ensureAdmin(ctx, session);
  const body = payload && typeof payload === "object" ? payload : {};
  switch (action) {
    case "order.cancel": {
      if (!targetId) throw new ConfigurationError("order.cancel requires targetId");
      const res = await request(
        ctx,
        { family: "admin", operation: "adminMutate", route: "/api/orders/:id/cancel", step: action },
        {
          method: "POST",
          path: ROUTES.ORDER_CANCEL(targetId),
          session: admin,
          auth: "admin",
          expected: [200],
          negative: [400, 404],
        },
      );
      return { action, targetId, status: res.status, data: res.data?.data ?? res.data };
    }
    case "order.capture":
      // bench_mock deliberately registers no capture handler, so EverShop's
      // capture pipeline would reject it. Never pretend an offline capture.
      throw new CapabilityGap(
        "adminMutate",
        "the bench_mock payment method registers no capture handler; pay uses the adapter-mediated mock-gateway fallback",
        { action, targetId: targetId ?? null },
      );
    case "order.refund": {
      if (!targetId) throw new ConfigurationError("order.refund requires targetId");
      const amount = firstDefined(body.amount, payload);
      if (amount === undefined) throw new ConfigurationError("order.refund requires payload.amount");
      const res = await request(
        ctx,
        { family: "admin", operation: "adminMutate", route: "/api/orders/:id/refunds", step: action },
        {
          method: "POST",
          path: ROUTES.ORDER_REFUNDS(targetId),
          body: { amount: Number(amount) },
          session: admin,
          auth: "admin",
          expected: [200],
          negative: [400, 404, 409],
        },
      );
      return { action, targetId, status: res.status, data: res.data?.data ?? res.data };
    }
    case "product.update":
    case "product.update_stock": {
      if (!targetId) throw new ConfigurationError(`${action} requires targetId`);
      const product = isNumericId(targetId)
        ? { id: Number(targetId) }
        : await productDetail(ctx, null, { productId: targetId });
      const update = action === "product.update_stock"
        ? {
          qty: Number(firstDefined(body.qty, body.stockQuantity, body.quantity)),
          manage_stock: true,
          stock_availability: Number(firstDefined(body.qty, body.stockQuantity, body.quantity)) > 0,
        }
        : body;
      const res = await request(
        ctx,
        { family: "admin", operation: "adminMutate", route: "/api/products/:id", step: action },
        {
          method: "PATCH",
          // The admin product route takes the product UUID, not the numeric id.
          path: ROUTES.PRODUCT(product.uuid),
          body: update,
          session: admin,
          auth: "admin",
          expected: [200],
          negative: [400, 404],
        },
      );
      return { action, targetId, status: res.status, data: res.data?.data ?? res.data };
    }
    case "coupon.create": {
      const res = await request(
        ctx,
        { family: "admin", operation: "adminMutate", route: "/api/coupons", step: action },
        {
          method: "POST",
          path: ROUTES.COUPONS,
          body,
          session: admin,
          auth: "admin",
          expected: [200],
          negative: [400, 409],
        },
      );
      return { action, targetId: null, status: res.status, data: res.data?.data ?? res.data };
    }
    default:
      throw new CapabilityGap("adminMutate", `unsupported admin action '${action}'`);
  }
}

async function bulkProductPatch(ctx, session, { handles, patch, operation }) {
  const admin = await ensureAdmin(ctx, session);
  const list = unique(Array.isArray(handles) ? handles : handles ? [handles] : []);
  if (!list.length) throw new ConfigurationError(`${operation} requires at least one product handle`);
  const updated = [];
  const failed = [];
  for (const handle of list) {
    try {
      const product = isNumericId(handle)
        ? { id: Number(handle) }
        : await productDetail(ctx, null, { productId: handle });
      const res = await request(
        ctx,
        { family: "admin", operation, route: "/api/products/:id", step: "patch" },
        {
          method: "PATCH",
          // The admin product route takes the product UUID, not the numeric id.
          path: ROUTES.PRODUCT(product.uuid),
          body: patch,
          session: admin,
          auth: "admin",
          expected: [200],
          negative: [400, 404],
        },
      );
      updated.push({ handle, productId: product.id, productUuid: product.uuid, status: res.status });
    } catch (error) {
      failed.push({ handle, code: error.code, status: error.status, message: error.message });
    }
  }
  return {
    requested: list.length,
    updated: updated.length,
    failed: failed.length,
    results: updated,
    failures: failed,
    complete: failed.length === 0,
  };
}

export async function adminBulkPrice(ctx, session, { productIds, skus, handles, price } = {}) {
  const value = Number(price);
  if (!Number.isFinite(value) || value < 0) throw new ConfigurationError("adminBulkPrice requires a non-negative price");
  return bulkProductPatch(ctx, session, {
    handles: handles || productIds || skus,
    patch: { price: value },
    operation: "adminBulkPrice",
  });
}

export async function adminBulkStock(ctx, session, { productIds, skus, handles, qty } = {}) {
  const value = Number(qty);
  if (!Number.isInteger(value) || value < 0) throw new ConfigurationError("adminBulkStock requires a non-negative integer qty");
  return bulkProductPatch(ctx, session, {
    handles: handles || productIds || skus,
    patch: { qty: value, manage_stock: true, stock_availability: value > 0 },
    operation: "adminBulkStock",
  });
}

export async function adminExportCsv(ctx, session, { resource } = {}) {
  void ctx;
  void session;
  throw new CapabilityGap(
    "adminExportCsv",
    `EverShop 2.4 exposes CSV import only; there is no CSV export endpoint for '${resource || "products/orders"}'`,
  );
}

/* ------------------------------------------------------------------ */
/* Race helpers                                                        */
/* ------------------------------------------------------------------ */

function barrier(size) {
  let waiting = size;
  let release;
  const promise = new Promise((resolve) => {
    release = resolve;
  });
  return async () => {
    waiting -= 1;
    if (waiting <= 0) release();
    return promise;
  };
}

function raceSession(base) {
  return createSession(base?.kind || "guest", {
    accessToken: base?.accessToken || null,
    refreshToken: base?.refreshToken || null,
    customer: base?.customer || null,
    addresses: base?.addresses || {},
  });
}

async function stockQty(ctx, sku) {
  const sqlBridge = ctx?.sql || ctx?.runSql || (typeof ctx?.db?.query === "function" ? ctx.db.query.bind(ctx.db) : null);
  if (typeof sqlBridge !== "function") return null;
  try {
    const result = await sqlBridge(
      `SELECT COALESCE(pi.qty, 0) AS n
         FROM product p JOIN product_inventory pi ON pi.product_inventory_product_id = p.product_id
        WHERE p.sku = ${sqlLiteral(String(sku))} LIMIT 1`,
    );
    const rows = Array.isArray(result?.rows) ? result.rows : Array.isArray(result) ? result : [];
    return rows.length ? Number(Object.values(rows[0])[0]) : null;
  } catch {
    return null;
  }
}

function sqlLiteral(value) {
  return `'${String(value).replaceAll("'", "''")}'`;
}

export async function raceOversell(ctx, session, {
  sku,
  contenders = 4,
  qty = 1,
  addressId,
  email,
  shippingMethod,
  paymentMethod,
} = {}) {
  if (!sku) throw new ConfigurationError("raceOversell requires sku");
  const n = Math.max(2, Math.min(64, Number(contenders) || 4));
  const gate = barrier(n);
  const tasks = Array.from({ length: n }, async (_, index) => {
    const contender = raceSession(session);
    try {
      const added = await cartAdd(ctx, contender, { productId: sku, qty });
      await gate();
      const order = await checkout(ctx, contender, {
        addressId,
        email,
        shippingMethod,
        paymentMethod,
      });
      return { index, ok: true, lineId: added.lineId, orderId: order.orderId, orderNumber: order.orderNumber };
    } catch (error) {
      return {
        index,
        ok: false,
        code: error.code || error.name,
        status: error.status,
        expected: Boolean(error.expected),
        message: error.message,
      };
    }
  });
  const results = await Promise.all(tasks);
  const stock = await stockQty(ctx, sku);
  return {
    sku,
    contenders: n,
    qty,
    successes: results.filter((r) => r.ok).length,
    failures: results.filter((r) => !r.ok).length,
    stock,
    oversoldUnits: stock !== null ? Math.max(0, -stock) : null,
    results,
    note: "Barrier-synced checkout wave; EverShop decrements stock when order items are inserted.",
  };
}

export async function raceCoupon(ctx, session, {
  sku,
  coupon,
  contenders = 4,
  qty = 1,
  addressId,
  email,
  shippingMethod,
  paymentMethod,
} = {}) {
  if (!sku || !coupon) throw new ConfigurationError("raceCoupon requires sku and coupon");
  const n = Math.max(2, Math.min(64, Number(contenders) || 4));
  const gate = barrier(n);
  const tasks = Array.from({ length: n }, async (_, index) => {
    const contender = raceSession(session);
    try {
      await cartAdd(ctx, contender, { productId: sku, qty });
      await couponApply(ctx, contender, { code: coupon });
      await gate();
      const order = await checkout(ctx, contender, {
        addressId,
        email,
        shippingMethod,
        paymentMethod,
      });
      return { index, ok: true, orderId: order.orderId, orderNumber: order.orderNumber };
    } catch (error) {
      return {
        index,
        ok: false,
        code: error.code || error.name,
        status: error.status,
        expected: Boolean(error.expected),
        message: error.message,
      };
    }
  });
  const results = await Promise.all(tasks);
  let usedTime = null;
  const sqlBridge = ctx?.sql || ctx?.runSql || (typeof ctx?.db?.query === "function" ? ctx.db.query.bind(ctx.db) : null);
  if (typeof sqlBridge === "function") {
    try {
      const result = await sqlBridge(
        `SELECT used_time AS n FROM coupon WHERE coupon = ${sqlLiteral(String(coupon))} LIMIT 1`,
      );
      const rows = Array.isArray(result?.rows) ? result.rows : Array.isArray(result) ? result : [];
      usedTime = rows.length ? Number(Object.values(rows[0])[0]) : null;
    } catch {
      usedTime = null;
    }
  }
  return {
    coupon,
    contenders: n,
    successes: results.filter((r) => r.ok).length,
    failures: results.filter((r) => !r.ok).length,
    usedTime,
    results,
  };
}

export async function raceDoubleCapture(ctx, session, { orderId, amount, currency = "INR" } = {}) {
  if (!orderId) throw new ConfigurationError("raceDoubleCapture requires orderId");
  const amountMinor = Number.isFinite(Number(amount)) ? Math.round(Number(amount) * 100) : null;
  if (amountMinor === null) throw new ConfigurationError("raceDoubleCapture requires amount");
  const intentKey = `race-intent:${orderId}:${amountMinor}:${currency}`;
  const created = await gatewayRequest(
    ctx,
    { family: "checkout", operation: "raceDoubleCapture", route: "mock-gateway:/v1/intents", step: "create-intent" },
    {
      method: "POST",
      path: "/v1/intents",
      idempotencyKey: intentKey,
      body: { amount_minor: amountMinor, currency, order_ref: String(orderId), idempotency_key: intentKey },
    },
  );
  if (![200, 201].includes(created.status) || !created.data?.id) {
    throw new UnexpectedResponse("mock gateway intent creation failed", {
      code: "GATEWAY_ERROR",
      status: created.status,
      details: { body: truncate(created.data) },
    });
  }
  const confirmKey = `race-confirm:${orderId}`;
  const confirm = () => gatewayRequest(
    ctx,
    { family: "checkout", operation: "raceDoubleCapture", route: "mock-gateway:/v1/intents/:id/confirm", step: "confirm" },
    {
      method: "POST",
      path: `/v1/intents/${encodeURIComponent(created.data.id)}/confirm`,
      idempotencyKey: confirmKey,
      body: { idempotency_key: confirmKey, payment_ref: `evershop:${orderId}` },
    },
  );
  const [a, b] = await Promise.all([confirm(), confirm()]);
  const paymentIds = unique([a.data?.payment_id, b.data?.payment_id].filter(Boolean));
  return {
    orderId,
    intentId: created.data.id,
    responses: [a, b].map((r) => ({ status: r.status, state: r.data?.status, paymentId: r.data?.payment_id, duplicate: r.data?.duplicate })),
    distinctPaymentIds: paymentIds.length,
    doubleCaptured: paymentIds.length > 1,
    idempotent: paymentIds.length <= 1,
    note: "Gateway-side idempotency check; EverShop has no customer capture endpoint to double-call.",
    session: session ? serializeSession(session) : null,
  };
}

export async function fuzz() {
  throw new CapabilityGap(
    "fuzz",
    "harness-owned HTTP fuzzing; the adapter exposes no malformed-operation surface",
  );
}

/* ------------------------------------------------------------------ */
/* Invariants                                                          */
/* ------------------------------------------------------------------ */

function parseInvariantStatements(sqlText) {
  const statements = [];
  const cleaned = String(sqlText || "").replace(/^\s*--(?!\s*@invariant\b).*$/gm, "");
  const marker = /--\s*@invariant\s+([a-z0-9_]+)\s*\r?\n([\s\S]*?);/gi;
  let match;
  while ((match = marker.exec(cleaned)) !== null) {
    const body = match[2]
      .split("\n")
      .filter((line) => !line.trim().startsWith("--"))
      .join("\n")
      .trim();
    if (body) statements.push({ name: match[1], sql: body });
  }
  if (!statements.length) {
    throw new AdapterError("invariants.sql contained no -- @invariant blocks", {
      code: "INVARIANTS_PARSE_ERROR",
    });
  }
  return statements;
}

function firstNumber(result) {
  const rows = Array.isArray(result?.rows)
    ? result.rows
    : Array.isArray(result)
      ? result
      : result && typeof result === "object"
        ? [result]
        : [];
  if (!rows.length) return 0;
  const row = rows[0];
  const value = Array.isArray(row) ? row[0] : row.n ?? Object.values(row)[0];
  return Number(value) || 0;
}

export async function invariants(ctx) {
  const sqlBridge = ctx?.sql || ctx?.runSql || (typeof ctx?.db?.query === "function" ? ctx.db.query.bind(ctx.db) : null);
  if (typeof sqlBridge !== "function") {
    throw new CapabilityGap(
      "invariants",
      "requires ctx.sql(statement) with PostgreSQL access; the REST API cannot count duplicate captures or coupon reuse",
    );
  }
  const sqlText = ctx?.invariantsSql
    || readFileSync(new URL("./invariants.sql", import.meta.url), "utf8");
  const statements = parseInvariantStatements(sqlText);
  const counters = {};
  const errors = {};
  for (const statement of statements) {
    try {
      counters[statement.name] = firstNumber(await sqlBridge(statement.sql));
    } catch (error) {
      if (statement.name === "deadlocks" || statement.name.startsWith("na_")) {
        counters[statement.name] = -1;
        errors[statement.name] = String(error?.message || error);
      } else {
        throw new AdapterError(`invariant '${statement.name}' query failed: ${error.message}`, {
          code: "INVARIANT_QUERY_FAILED",
          details: { invariant: statement.name, sql: statement.sql },
        });
      }
    }
  }
  return {
    negative_stock: counters.negative_stock ?? -1,
    oversold_orders: counters.oversold_orders ?? -1,
    duplicate_captures: counters.duplicate_captures ?? -1,
    coupon_reuse: counters.coupon_reuse ?? -1,
    ...counters,
    ...(Object.keys(errors).length ? { errors } : {}),
  };
}

/* ------------------------------------------------------------------ */
/* Default export                                                      */
/* ------------------------------------------------------------------ */

const adapter = {
  PLATFORM,
  ADAPTER_VERSION,
  CONTRACT_VERSION,
  EVERSHOP_VERSION,
  capabilities,
  init,
  home,
  seed,
  reset,
  login,
  refresh,
  logout,
  profile,
  register,
  forgotPassword,
  catalogList,
  productDetail,
  search,
  cartGet,
  cartAdd,
  cartUpdate,
  cartRemove,
  couponApply,
  checkout,
  pay,
  orderRead,
  webhook,
  adminRead,
  adminMutate,
  adminBulkPrice,
  adminBulkStock,
  adminOrdersPage,
  adminExportCsv,
  raceOversell,
  raceCoupon,
  raceDoubleCapture,
  fuzz,
  invariants,
  createSession,
  serializeSession,
};

export default adapter;
