/**
 * WooCommerce adapter for commerce-bench.
 *
 * Maps the benchmark's business operations onto WooCommerce 11.x /
 * WordPress 7.x. Customer-facing traffic uses the Store API
 * (`/wp-json/wc/store/v1/...`); administrative traffic uses the
 * WooCommerce REST API v3 (`/wp-json/wc/v3/...`) with a consumer
 * key/secret supplied by the runner.
 *
 * The adapter never reads credentials from files and never logs them.
 * Every HTTP request goes through `request()` and is tagged with
 * `platform`, `family`, `operation`, `route` and `step`.
 *
 * Runtime: Node.js >= 20 (global fetch, AbortSignal.timeout).
 *
 * @module adapters/woocommerce/adapter
 */

import { readFileSync } from "node:fs";

export const PLATFORM = "woocommerce";
export const CONTRACT_VERSION = "1";
export const DEFAULT_TIMEOUT_MS = 30_000;

/**
 * Canonical dataset this adapter is written for (dataset.yaml is the shared
 * source of truth; the values are mirrored here so the adapter, seeder and
 * socket manifest can be checked against each other without a live stack).
 *
 * Identity is index-deterministic. The legacy coupon aliases (BENCH-ONCE,
 * BENCH-PCT10, BENCH-FIXED100) map to the first coupon of each group.
 */
export const CANONICAL_DATASET = Object.freeze({
  seed: 42,
  categories: 50,
  products: 2000,
  variantsPerProduct: 5,
  hotProducts: 200,
  hotStock: 100000,
  coldStock: 1000000,
  customers: 5000,
  addressesPerCustomer: 2,
  historicalOrders: 50000,
  staffIdentities: 64,
  customerPoolSize: 512,
  productPoolSize: 1000,
  activeCoupons: 100,
  expiredCoupons: 2,
  coupons: 102,
  couponGroups: Object.freeze({ singleUse: 10, percent: 80, fixed: 10 }),
  shippingMethods: 3,
  taxClasses: 2,
});

/**
 * Declared capability manifest, exported so the harness dispatcher can see an
 * explicit gap instead of treating an implemented-but-declared-N/A operation
 * as undeclared. The JSON file stays the single source of truth.
 */
export const capabilities = Object.freeze(
  JSON.parse(readFileSync(new URL("./capabilities.json", import.meta.url), "utf8")),
);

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

/** The platform cannot perform this operation or cannot do it fairly. */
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
  }
}

/** A 4xx the benchmark deliberately provoked (out of stock, bad coupon, ...). */
export class ExpectedNegative extends AdapterError {
  constructor(message, { code = "EXPECTED_NEGATIVE", status, details } = {}) {
    super(message, { code, status, details });
    this.expected = true;
  }
}

/** A 4xx/5xx the adapter did not expect, or any 5xx. */
export class UnexpectedResponse extends AdapterError {
  constructor(message, { code = "UNEXPECTED_RESPONSE", status, details, retryable = false, cause } = {}) {
    super(message, { code, status, details, retryable, cause });
  }
}

/** Bad adapter configuration (missing target, credentials, tagger, ...). */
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
  const url = ctx?.baseUrl || ctx?.url;
  if (!url) throw new ConfigurationError("ctx.baseUrl is required");
  return String(url).replace(/\/+$/, "");
}

function timeoutMs(ctx) {
  const ms = Number(ctx?.requestTimeoutMs ?? DEFAULT_TIMEOUT_MS);
  if (!Number.isFinite(ms) || ms <= 0) {
    throw new ConfigurationError("ctx.requestTimeoutMs must be a positive number");
  }
  return ms;
}

/**
 * Contract rule: every HTTP request carries platform, family, operation,
 * route and step. Missing tags are a configuration bug, not a no-op.
 */
function tag(ctx, meta) {
  if (typeof ctx?.tag !== "function") {
    throw new ConfigurationError("ctx.tag(meta) is required so every HTTP request is tagged");
  }
  for (const key of ["family", "operation", "route", "step"]) {
    if (!meta?.[key]) throw new ConfigurationError(`request tag is missing '${key}'`);
  }
  ctx.tag({ platform: PLATFORM, ...meta });
}

function joinUrl(root, path) {
  if (/^https?:\/\//i.test(path)) return path;
  return `${root}${path.startsWith("/") ? "" : "/"}${path}`;
}

function encodeQuery(query) {
  if (!query) return "";
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined || value === null) continue;
    if (Array.isArray(value)) value.forEach((v) => params.append(key, String(v)));
    else params.set(key, String(value));
  }
  return params.toString();
}

function adminCredentials(ctx) {
  const key =
    ctx?.admin?.consumerKey ??
    ctx?.consumerKey ??
    ctx?.credentials?.consumerKey ??
    ctx?.credentials?.adminKey;
  const secret =
    ctx?.admin?.consumerSecret ??
    ctx?.consumerSecret ??
    ctx?.credentials?.consumerSecret ??
    ctx?.credentials?.adminSecret;
  if (!key || !secret) {
    throw new ConfigurationError(
      "admin operations require a WooCommerce REST consumer key/secret " +
        "(ctx.admin.consumerKey/consumerSecret, supplied from the environment)",
    );
  }
  return { key: String(key), secret: String(secret) };
}

function hasAdminCredentials(ctx) {
  return Boolean(
    (ctx?.admin?.consumerKey || ctx?.consumerKey || ctx?.credentials?.consumerKey) &&
      (ctx?.admin?.consumerSecret ||
        ctx?.consumerSecret ||
        ctx?.credentials?.consumerSecret),
  );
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

/* ------------------------------------------------------------------ */
/* Sessions and cookies                                                */
/* ------------------------------------------------------------------ */

/** JSON-safe session handle: cookies/orders are plain objects on the wire. */
export function createSession(kind = "guest", extra = {}) {
  return {
    kind,
    cookies: {},
    nonce: null,
    cartToken: null,
    user: null,
    orders: {},
    ...extra,
  };
}

function hydrateSession(session) {
  if (!session) return null;
  if (!(session.cookies instanceof Map)) {
    session.cookies = new Map(Object.entries(session.cookies || {}));
  }
  if (!(session.orders instanceof Map)) {
    session.orders = new Map(Object.entries(session.orders || {}));
  }
  return session;
}

export function serializeSession(session) {
  hydrateSession(session);
  return {
    ...session,
    cookies: Object.fromEntries(session.cookies),
    orders: Object.fromEntries(session.orders),
  };
}

function cookieHeader(session) {
  if (!session?.cookies) return "";
  const entries = session.cookies instanceof Map
    ? [...session.cookies]
    : Object.entries(session.cookies);
  return entries.map(([name, value]) => `${name}=${value}`).join("; ");
}

function splitSetCookieFallback(raw) {
  // Node < 20 fallback. Expires contains a comma, so split only when the
  // next chunk looks like a new cookie name.
  return raw.split(/,(?=\s*[!#$%&'*+.\^_`|~0-9A-Za-z-]+=)/g);
}

function absorbResponse(session, response) {
  if (!session) return;
  hydrateSession(session);
  let cookies = [];
  if (typeof response.headers.getSetCookie === "function") {
    cookies = response.headers.getSetCookie();
  } else {
    const raw = response.headers.get("set-cookie");
    if (raw) cookies = splitSetCookieFallback(raw);
  }
  for (const cookie of cookies) {
    const pair = cookie.split(";", 1)[0];
    const eq = pair.indexOf("=");
    if (eq > 0) {
      session.cookies.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
    }
  }
  const nonce = response.headers.get("nonce");
  if (nonce) session.nonce = nonce;
  const cartToken = response.headers.get("cart-token");
  if (cartToken) session.cartToken = cartToken;
}

function isStorePath(path) {
  return path.startsWith("/wp-json/wc/store/") || path.startsWith("/?rest_route=/wc/store/");
}

/* ------------------------------------------------------------------ */
/* HTTP core                                                           */
/* ------------------------------------------------------------------ */

/**
 * Perform one tagged HTTP request.
 *
 * @param {object} ctx
 * @param {{family:string, operation:string, route:string, step:string}} meta
 * @param {object} options
 */
async function request(ctx, meta, options = {}) {
  requireObject(ctx, "ctx");
  const {
    method = "GET",
    path,
    query,
    body,
    session,
    admin = false,
    headers = {},
    expected = [200],
    negative = [],
    form = false,
  } = options;
  if (!path) throw new ConfigurationError("request path is required");

  tag(ctx, meta);
  hydrateSession(session);

  const url = joinUrl(baseUrl(ctx), path) + (query ? `?${encodeQuery(query)}` : "");
  const requestHeaders = {
    accept: "application/json",
    "user-agent": ctx.userAgent || `commerce-bench/${PLATFORM}`,
    ...headers,
  };

  if (admin) {
    const { key, secret } = adminCredentials(ctx);
    requestHeaders.authorization = `Basic ${Buffer.from(`${key}:${secret}`).toString("base64")}`;
  }
  // Admin REST requests authenticate with the consumer key/secret. Sending a
  // customer's WordPress cookies as well makes core resolve that customer
  // first, and WooCommerce then skips Basic auth entirely (401 on writes).
  if (session && !admin) {
    const cookies = cookieHeader(session);
    if (cookies) requestHeaders.cookie = cookies;
    if (isStorePath(path)) {
      if (session.nonce) requestHeaders.nonce = session.nonce;
      if (session.cartToken) requestHeaders["cart-token"] = session.cartToken;
    }
  }
  if (body !== undefined) {
    requestHeaders["content-type"] = form
      ? "application/x-www-form-urlencoded"
      : "application/json";
  }

  const init = {
    method,
    headers: requestHeaders,
    redirect: "manual",
    signal: AbortSignal.timeout(timeoutMs(ctx)),
  };
  if (body !== undefined) {
    init.body = form ? new URLSearchParams(body).toString() : JSON.stringify(body);
  }

  const fetchImpl = ctx.fetch || globalThis.fetch;
  let response;
  try {
    response = await fetchImpl(url, init);
  } catch (error) {
    const abbreviated = error?.name === "TimeoutError" || error?.name === "AbortError"
      || /timeout/i.test(String(error?.message || ""));
    throw new AdapterError(
      `network error on ${method} ${path}: ${abbreviated ? `request timed out after ${timeoutMs(ctx)}ms` : error.message}`,
      {
        code: abbreviated ? "TIMEOUT" : "NETWORK_ERROR",
        name: undefined,
        retryable: true,
        cause: error,
        details: { method, path, cause: error.name, timeoutMs: abbreviated ? timeoutMs(ctx) : undefined },
      },
    );
  }

  absorbResponse(session, response);
  const text = await response.text();
  let data = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = text;
    }
  }

  const result = {
    status: response.status,
    method,
    url,
    headers: response.headers,
    data,
    text,
  };

  if (!expected.includes(response.status)) {
    const apiCode = data && typeof data === "object" ? data.code : undefined;
    const apiMessage = data && typeof data === "object" ? data.message : undefined;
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

/** Prime the Store API nonce / cart token for a session. */
async function ensureStoreContext(ctx, session, meta) {
  hydrateSession(session);
  if (!session) throw new ConfigurationError("a session is required for Store API operations");
  if (session.nonce || session.cartToken) return;
  await request(
    ctx,
    { ...meta, route: "/wc/store/v1/cart", step: `${meta.step}:prime` },
    { path: "/wp-json/wc/store/v1/cart", session, expected: [200] },
  );
  if (!session.nonce && !session.cartToken) {
    throw new UnexpectedResponse("Store API returned neither a Nonce nor a Cart-Token", {
      code: "STORE_API_NO_TOKEN",
      details: { session: session.kind },
    });
  }
}

/* ------------------------------------------------------------------ */
/* Lifecycle                                                           */
/* ------------------------------------------------------------------ */

export async function init(ctx) {
  requireObject(ctx, "ctx");
  if (typeof ctx.tag !== "function") {
    throw new ConfigurationError("ctx.tag(meta) is required so every HTTP request is tagged");
  }
  baseUrl(ctx); // validate early

  const probe = await request(
    ctx,
    { family: "platform", operation: "init", route: "/wp-json/", step: "namespaces" },
    { path: "/wp-json/", expected: [200] },
  );
  const namespaces = Array.isArray(probe.data?.namespaces) ? probe.data.namespaces : [];
  const hasStore = namespaces.some((ns) => ns === "wc/store" || ns.startsWith("wc/store/"));
  const hasRestV3 = namespaces.includes("wc/v3");
  if (!hasStore) {
    throw new ConfigurationError(
      "WooCommerce Store API namespace not found at /wp-json/; is WooCommerce activated?",
      { details: { namespaces: namespaces.slice(0, 50) } },
    );
  }

  const guest = hydrateSession(ctx.guestSession || createSession("guest"));
  await ensureStoreContext(ctx, guest, {
    family: "catalog_reads",
    operation: "init",
    route: "/wc/store/v1/cart",
    step: "prime",
  });

  let adminProbe = null;
  if (hasAdminCredentials(ctx)) {
    const adminSession = hydrateSession(ctx.adminSession || createSession("admin"));
    const res = await request(
      ctx,
      { family: "admin", operation: "init", route: "/wc/v3/orders", step: "probe" },
      {
        path: "/wp-json/wc/v3/orders",
        query: { per_page: 1 },
        session: adminSession,
        admin: true,
        expected: [200],
        negative: [401, 403],
      },
    );
    adminProbe = { status: res.status };
  }

  return {
    platform: PLATFORM,
    contractVersion: CONTRACT_VERSION,
    baseUrl: baseUrl(ctx),
    storeApi: true,
    restApiV3: hasRestV3,
    adminAuth: adminProbe ? "consumer-key" : "not-probed",
    paymentMethod: ctx.paymentMethod || "bench_gateway",
    userAgent: ctx.userAgent || `commerce-bench/${PLATFORM}`,
  };
}

function fixtureContext(ctx) {
  requireObject(ctx, "ctx");
  const fixturesDir = ctx.fixturesDir || new URL("./fixtures/", import.meta.url).pathname;
  if (typeof ctx.exec !== "function") {
    throw new CapabilityGap(
      "seed/reset",
      "requires ctx.exec(command, args, options) to run the WP-CLI fixture scripts",
    );
  }
  return { fixturesDir, exec: ctx.exec };
}

function deploymentProfile(ctx, fallback = "oob") {
  const candidates = [
    ctx?.profile,
    ctx?.env?.BENCH_DEPLOY_PROFILE,
    ctx?.env?.BENCH_PROFILE,
    fallback,
  ];
  for (const candidate of candidates) {
    const value = String(candidate || "").toLowerCase();
    if (value === "oob" || value === "tuned") return value;
  }
  return fallback;
}

export async function seed(ctx) {
  const { fixturesDir, exec } = fixtureContext(ctx);
  const profile = deploymentProfile(ctx, "oob");
  const result = await exec("bash", [`${fixturesDir}/seed.sh`], {
    env: { ...(ctx.env || {}), BENCH_PROFILE: profile },
    cwd: fixturesDir,
  });
  if (result?.exitCode) {
    throw new AdapterError(`seed.sh failed with exit code ${result.exitCode}`, {
      code: "SEED_FAILED",
      details: { stdout: truncate(result.stdout), stderr: truncate(result.stderr) },
    });
  }
  return { seeded: true, script: "fixtures/seed.sh", profile };
}

export async function reset(ctx) {
  const { fixturesDir, exec } = fixtureContext(ctx);
  const profile = deploymentProfile(ctx, "oob");
  // The runner explicitly asks for this deployment profile; reset.sh verifies
  // the snapshot hash/metadata, then re-applies the requested profile's object
  // cache/WP-CRON config. Without this explicit flag a mismatched snapshot
  // profile is a hard failure rather than a silent restore.
  const result = await exec("bash", [`${fixturesDir}/reset.sh`], {
    env: {
      ...(ctx.env || {}),
      BENCH_PROFILE: profile,
      BENCH_ALLOW_PROFILE_CONVERSION: "1",
    },
    cwd: fixturesDir,
  });
  if (result?.exitCode) {
    throw new AdapterError(`reset.sh failed with exit code ${result.exitCode}`, {
      code: "RESET_FAILED",
      details: { stdout: truncate(result.stdout), stderr: truncate(result.stderr) },
    });
  }
  const metadataLine = String(result?.stdout || "").split(/\r?\n/)
    .filter((line) => line.startsWith("BENCH_SNAPSHOT_METADATA=")).pop();
  let metadata = null;
  if (metadataLine) {
    try { metadata = JSON.parse(metadataLine.slice("BENCH_SNAPSHOT_METADATA=".length)); } catch { metadata = null; }
  }
  return { reset: true, script: "fixtures/reset.sh", profile, metadata };
}

/* ------------------------------------------------------------------ */
/* Auth                                                                */
/* ------------------------------------------------------------------ */

export async function login(ctx, { user } = {}) {
  if (!user) throw new ConfigurationError("login(ctx, {user}) requires a user descriptor");

  if (user.guest || user.kind === "guest") {
    const session = createSession("guest", { user: { login: "guest", role: "guest" } });
    await ensureStoreContext(ctx, session, {
      family: "auth",
      operation: "login",
      route: "/wc/store/v1/cart",
      step: "guest-prime",
    });
    return serializeSession(session);
  }

  // WordPress authenticates with user_login (wp-login.php also accepts the
  // account email), not an email-only identity. Prefer the explicit login.
  const username = user.login || user.username || user.email;
  if (!username) {
    throw new ConfigurationError(
      "login requires user.login (WordPress user_login) or user.username",
    );
  }
  const env = ctx.env || {};
  const adminLogin = env.WOO_ADMIN_USER;
  // Staff/admin logins are WordPress cookie sessions. There is no TOTP second
  // factor (any totpSecret in the handle manifest is a schema placeholder that
  // this adapter never reads), and the administrator password comes from the
  // environment rather than the shared customer fixture password.
  const isAdmin = user.role === "admin"
    || user.role === "staff"
    || Boolean(adminLogin && username === adminLogin);
  const password = isAdmin && env.WOO_ADMIN_PASSWORD ? env.WOO_ADMIN_PASSWORD : user.password;
  if (!password) {
    throw new ConfigurationError("login requires user.password");
  }

  const session = createSession(isAdmin ? "admin" : "customer", {
    user: {
      login: username,
      email: user.email || null,
      role: isAdmin ? "admin" : (user.role || "customer"),
    },
  });
  hydrateSession(session);
  session.cookies.set("wordpress_test_cookie", "WP Cookie check");

  const res = await request(
    ctx,
    { family: "auth", operation: "login", route: "/wp-login.php", step: "submit-credentials" },
    {
      method: "POST",
      path: "/wp-login.php",
      form: true,
      session,
      expected: [200, 302],
      body: {
        log: username,
        pwd: password,
        "wp-submit": "Log In",
        redirect_to: `${baseUrl(ctx)}/wp-admin/`,
        testcookie: "1",
      },
    },
  );

  const loggedIn = [...session.cookies.keys()].some((name) =>
    name.startsWith("wordpress_logged_in_"),
  );
  if (!loggedIn || /login_error/i.test(String(res.text))) {
    throw new ExpectedNegative("invalid WordPress credentials", {
      code: "INVALID_CREDENTIALS",
      status: res.status,
      details: { login: username },
    });
  }

  await ensureStoreContext(ctx, session, {
    family: "auth",
    operation: "login",
    route: "/wc/store/v1/cart",
    step: "prime",
  });
  return serializeSession(session);
}

export async function logout(ctx, session) {
  hydrateSession(session);
  if (!session) return { loggedOut: true, serverSide: false };

  let serverSide = false;
  try {
    const profile = await request(
      ctx,
      { family: "auth", operation: "logout", route: "/wp-admin/profile.php", step: "read-nonce" },
      { path: "/wp-admin/profile.php", session, expected: [200], negative: [302, 403] },
    );
    const match = String(profile.text).match(
      /wp-login\.php\?action=logout(?:&amp;|&)_wpnonce=([A-Za-z0-9]+)/,
    );
    if (match) {
      await request(
        ctx,
        { family: "auth", operation: "logout", route: "/wp-login.php", step: "logout" },
        {
          path: "/wp-login.php",
          query: { action: "logout", _wpnonce: match[1] },
          session,
          expected: [200, 302],
          negative: [403],
        },
      );
      serverSide = true;
    }
  } catch (error) {
    if (!(error instanceof ExpectedNegative)) throw error;
  }

  session.cookies.clear();
  session.nonce = null;
  session.cartToken = null;
  return { loggedOut: true, serverSide };
}

/**
 * Extra: renew the Store API Nonce / Cart-Token without re-authenticating.
 *
 * This is a cart nonce renewal, NOT an authentication token rotation: the
 * WordPress login cookie is the session, and no workload operation refreshes
 * or replays on its own (one attempt per step, no hidden 401 retry).
 */
export async function refresh(ctx, session) {
  hydrateSession(session);
  if (!session) throw new ConfigurationError("refresh requires a session");
  await request(
    ctx,
    { family: "auth", operation: "refresh", route: "/wc/store/v1/cart", step: "refresh" },
    { path: "/wp-json/wc/store/v1/cart", session, expected: [200] },
  );
  return serializeSession(session);
}

/**
 * Matrix auth operation with no honest implementation here: WordPress'
 * registration flow emails the generated password, and outbound mail is
 * disabled. The dataset already provides 5,000 synthetic customers.
 */
export async function register(ctx, { user } = {}) {
  void ctx;
  void user;
  throw new CapabilityGap(
    "register",
    "WordPress registration delivers the generated password by email, which this benchmark disables; use the seeded synthetic customers",
  );
}

/** Matrix operation with no honest implementation while outbound mail is disabled. */
export async function forgotPassword(ctx, { user } = {}) {
  void ctx;
  void user;
  throw new CapabilityGap(
    "forgotPassword",
    "WooCommerce/WordPress password reset depends on email delivery, which this benchmark disables",
  );
}

/* ------------------------------------------------------------------ */
/* Catalog                                                             */
/* ------------------------------------------------------------------ */

function shapeProduct(product) {
  if (!product || typeof product !== "object") return product;
  return {
    id: product.id,
    name: product.name,
    slug: product.slug,
    sku: product.sku,
    type: product.type,
    price: product.prices?.price,
    regularPrice: product.prices?.regular_price,
    currency: product.prices?.currency_code,
    stockStatus: product.is_in_stock ? "in-stock" : "out-of-stock",
    isInStock: product.is_in_stock,
    lowStockRemaining: product.low_stock_remaining ?? null,
    categoryIds: product.categories?.map((c) => c.id) ?? [],
    variationIds: Array.isArray(product.variations)
      ? product.variations.map((v) => (typeof v === "object" ? v.id : v))
      : [],
  };
}

export async function catalogList(ctx, session, { cursor } = {}) {
  const page = typeof cursor === "string" ? Number(cursor) : cursor?.page ?? 1;
  const perPage = cursor?.perPage ?? ctx.pageSize ?? 20;
  const res = await request(
    ctx,
    {
      family: "catalog_reads",
      operation: "catalogList",
      route: "/wc/store/v1/products",
      step: `page:${page}`,
    },
    {
      path: "/wp-json/wc/store/v1/products",
      query: { per_page: perPage, page, orderby: "id", order: "asc" },
      session,
      expected: [200],
      negative: [400],
    },
  );
  const items = (Array.isArray(res.data) ? res.data : []).map(shapeProduct);
  const totalPages = Number(res.headers.get("x-wp-totalpages") || 0);
  return {
    items,
    cursor: { page, perPage },
    nextCursor:
      totalPages > 0 && page < totalPages ? { page: page + 1, perPage } : null,
    total: Number(res.headers.get("x-wp-total") || 0),
  };
}

export async function productDetail(ctx, session, { productId } = {}) {
  if (productId === undefined || productId === null) {
    throw new ConfigurationError("productDetail requires productId");
  }
  const res = await request(
    ctx,
    {
      family: "catalog_reads",
      operation: "productDetail",
      route: "/wc/store/v1/products/:id",
      step: "read",
    },
    {
      path: `/wp-json/wc/store/v1/products/${encodeURIComponent(productId)}`,
      session,
      expected: [200],
      negative: [404],
    },
  );
  return shapeProduct(res.data);
}

export async function search(ctx, session, { query } = {}) {
  if (!query) throw new ConfigurationError("search requires a non-empty query");
  const res = await request(
    ctx,
    {
      family: "catalog_reads",
      operation: "search",
      route: "/wc/store/v1/products",
      step: "search",
    },
    {
      path: "/wp-json/wc/store/v1/products",
      query: {
        search: query,
        per_page: ctx.pageSize ?? 20,
      },
      session,
      expected: [200],
      negative: [400],
    },
  );
  return {
    query,
    items: (Array.isArray(res.data) ? res.data : []).map(shapeProduct),
    total: Number(res.headers.get("x-wp-total") || 0),
  };
}

/* ------------------------------------------------------------------ */
/* Cart                                                                */
/* ------------------------------------------------------------------ */

function cartLine(cart, productId) {
  const items = Array.isArray(cart?.items) ? cart.items : [];
  return (
    items.find((item) => Number(item.id) === Number(productId)) ||
    items.find((item) => Number(item.variation_id) === Number(productId)) ||
    null
  );
}

function shapeCart(cart) {
  if (!cart || typeof cart !== "object") return cart;
  return {
    itemCount: cart.items_count,
    items: (cart.items || []).map((item) => ({
      lineId: item.key,
      productId: item.id,
      variationId: item.variation_id || 0,
      quantity: item.quantity,
      name: item.name,
      price: item.prices?.price,
    })),
    coupons: (cart.coupons || []).map((c) => c.code),
    totals: cart.totals?.total_price,
    needsShipping: cart.needs_shipping,
  };
}

async function cartPost(ctx, session, { operation, route, path, body, step, negative = [400, 409] }) {
  await ensureStoreContext(ctx, session, {
    family: "cart",
    operation,
    route,
    step,
  });
  const res = await request(
    ctx,
    { family: "cart", operation, route, step },
    { method: "POST", path, body, session, expected: [200, 201], negative },
  );
  return res.data;
}

/**
 * The Store API adds variations by id but rejects a variable parent with
 * "Missing attributes for variable product". Resolve the first variation once
 * per session/product so every product in the canonical dataset (all have
 * `variantsPerProduct` variations) is purchasable.
 */
async function purchasableProductId(ctx, session, productId) {
  if (!session) {
    throw new ConfigurationError("cartAdd requires a session so a variable product can be resolved explicitly");
  }
  if (productId === undefined || productId === null) {
    throw new ConfigurationError("cartAdd requires productId");
  }
  if (!(session.variationFor instanceof Map)) session.variationFor = new Map(Object.entries(session.variationFor || {}));
  const key = String(productId);
  if (session.variationFor.has(key)) return session.variationFor.get(key);
  const res = await request(
    ctx,
    { family: "cart", operation: "cartAdd", route: "/wc/store/v1/products/:id", step: "resolve-variation" },
    {
      path: `/wp-json/wc/store/v1/products/${encodeURIComponent(productId)}`,
      session,
      expected: [200],
      negative: [404],
    },
  );
  const product = res.data;
  let resolved = productId;
  if (product?.type === "variable") {
    if (!Array.isArray(product.variations) || product.variations.length === 0) {
      throw new ExpectedNegative(
        `variable product ${productId} exposes no purchasable variation`,
        {
          code: "NO_VARIATIONS",
          status: 404,
          details: { productId: String(productId) },
        },
      );
    }
    resolved = product.variations[0].id;
  }
  session.variationFor.set(key, resolved);
  return resolved;
}

export async function cartAdd(ctx, session, { productId, qty = 1 } = {}) {
  if (productId === undefined || productId === null) {
    throw new ConfigurationError("cartAdd requires productId");
  }
  const purchasableId = await purchasableProductId(ctx, session, productId);
  const cart = await cartPost(ctx, session, {
    operation: "cartAdd",
    route: "/wc/store/v1/cart/add-item",
    path: "/wp-json/wc/store/v1/cart/add-item",
    body: { id: purchasableId, quantity: qty },
    step: "add",
  });
  const line = cartLine(cart, purchasableId) || cartLine(cart, productId);
  if (!line) {
    throw new ExpectedNegative(
      `WooCommerce accepted the cart add for product ${productId} but the cart response contains no matching line`,
      {
        code: "LINE_NOT_RESOLVED",
        status: 200,
        details: { productId: String(productId), purchasableId: String(purchasableId) },
      },
    );
  }
  return {
    lineId: line.key,
    lineResolved: true,
    ...shapeCart(cart),
  };
}

export async function cartUpdate(ctx, session, { lineId, qty } = {}) {
  if (!lineId) throw new ConfigurationError("cartUpdate requires lineId");
  if (qty === undefined) throw new ConfigurationError("cartUpdate requires qty");
  const cart = await cartPost(ctx, session, {
    operation: "cartUpdate",
    route: "/wc/store/v1/cart/update-item",
    path: "/wp-json/wc/store/v1/cart/update-item",
    body: { key: lineId, quantity: qty },
    step: "update",
  });
  return shapeCart(cart);
}

export async function cartRemove(ctx, session, { lineId } = {}) {
  if (!lineId) throw new ConfigurationError("cartRemove requires lineId");
  const cart = await cartPost(ctx, session, {
    operation: "cartRemove",
    route: "/wc/store/v1/cart/remove-item",
    path: "/wp-json/wc/store/v1/cart/remove-item",
    body: { key: lineId },
    step: "remove",
  });
  return shapeCart(cart);
}

export async function couponApply(ctx, session, { code } = {}) {
  if (!code) throw new ConfigurationError("couponApply requires code");
  const cart = await cartPost(ctx, session, {
    operation: "couponApply",
    route: "/wc/store/v1/cart/apply-coupon",
    path: "/wp-json/wc/store/v1/cart/apply-coupon",
    body: { code },
    step: "apply",
  });
  const applied = (cart?.coupons || []).some(
    (c) => String(c.code).toLowerCase() === String(code).toLowerCase(),
  );
  if (!applied) {
    throw new ExpectedNegative(`WooCommerce did not apply coupon ${code}`, {
      code: "COUPON_NOT_APPLIED",
      status: 422,
      details: { code },
    });
  }
  return {
    code,
    applied: true,
    ...shapeCart(cart),
  };
}

/* ------------------------------------------------------------------ */
/* Checkout, payment, orders                                           */
/* ------------------------------------------------------------------ */

const ADDRESS_ALIASES = {
  firstName: "first_name",
  lastName: "last_name",
  address1: "address_1",
  address2: "address_2",
  zip: "postcode",
  postalCode: "postcode",
  phoneNumber: "phone",
};

function normalizeAddress(input, label = "address") {
  if (!input || typeof input !== "object") {
    throw new ConfigurationError(`${label} must be an object`);
  }
  const address = { ...input };
  for (const [from, to] of Object.entries(ADDRESS_ALIASES)) {
    if (address[from] !== undefined && address[to] === undefined) address[to] = address[from];
  }
  for (const field of [
    "first_name",
    "last_name",
    "address_1",
    "city",
    "state",
    "postcode",
    "country",
  ]) {
    if (!address[field]) throw new ConfigurationError(`${label} is missing '${field}'`);
  }
  return address;
}

/**
 * Resolve an addressId to a flat address, or to the seed's nested
 * `{billing, shipping}` pair. The manifest stores both sides; collapsing it to
 * billing here would silently ship to the wrong address.
 */
function resolveAddress(ctx, session, addressId) {
  const raw = (candidate) => {
    if (!candidate) return null;
    if (candidate.billing || candidate.shipping) {
      return {
        billing: candidate.billing ? normalizeAddress(candidate.billing, "billing address") : null,
        shipping: candidate.shipping ? normalizeAddress(candidate.shipping, "shipping address") : null,
      };
    }
    return { billing: normalizeAddress(candidate), shipping: null };
  };
  if (addressId && typeof addressId === "object") return raw(addressId);
  const candidates = [
    session?.addresses?.[addressId],
    ctx?.addresses?.[addressId],
  ];
  for (const candidate of candidates) {
    if (candidate) return raw(candidate);
  }
  if (addressId && typeof ctx?.resolveAddress === "function") {
    const resolved = ctx.resolveAddress(addressId, session);
    if (resolved) return raw(resolved);
  }
  if (addressId) {
    throw new ExpectedNegative(`address ${addressId} could not be resolved`, {
      code: "ADDRESS_NOT_FOUND",
      status: 404,
      details: {
        addressId: String(addressId),
        sources: ["session.addresses", "ctx.addresses", "ctx.resolveAddress"],
      },
    });
  }
  throw new ConfigurationError(
    "checkout requires an address object or an addressId present in ctx.addresses " +
      "(the seed manifest exports sample addresses)",
  );
}

function pickShippingRate(pkg, wanted) {
  const rates = Array.isArray(pkg?.shipping_rates) ? pkg.shipping_rates : [];
  if (!rates.length) return null;
  if (!wanted) return null;
  return rates.find(
    (rate) =>
      rate.rate_id === wanted ||
      rate.name === wanted ||
      rate.method_id === wanted,
  ) || null;
}

/**
 * The shared mock gateway injects deterministic latency and a 3% fault
 * schedule. WooCommerce reaches it through the benchmark-only
 * `bench_gateway` payment plugin mounted from `adapters/woocommerce/payment/`,
 * so the adapter only reports the requested rate; it never manufactures a
 * captured state.
 */
function paymentFaultDeclaration(ctx) {
  const rate = Number(ctx?.env?.BENCH_PAYMENT_FAULT_RATE ?? ctx?.env?.MOCK_FAULT_RATE ?? 0);
  if (!Number.isFinite(rate) || rate <= 0) return undefined;
  return {
    status: "gateway-injected",
    requestedRate: rate,
    reason: "the shared mock gateway injects deterministic faults; the bench_gateway plugin propagates them and never reports a failed confirm as captured",
  };
}

export async function checkout(ctx, session, {
  addressId, shippingMethod, paymentMethod, payment_method,
} = {}) {
  hydrateSession(session);
  if (!session) throw new ConfigurationError("checkout requires a session");
  // A journey step's params are merged into this argument object, so an
  // explicit payment_method wins over the adapter default. An unavailable
  // gateway is rejected by WooCommerce; it is never silently swapped.
  const method = paymentMethod || payment_method || ctx.paymentMethod || "bench_gateway";
  await ensureStoreContext(ctx, session, {
    family: "checkout",
    operation: "checkout",
    route: "/wc/store/v1/checkout",
    step: "prepare",
  });

  const address = resolveAddress(ctx, session, addressId);
  if (!address.billing) {
    throw new ConfigurationError("checkout requires a billing address");
  }
  const billingAddress = address.billing;
  // When the seed/manifest supplies only one side, shipping equals billing;
  // that is a real supplied address, not a synthetic fallback.
  const shippingAddress = address.shipping || billingAddress;

  // Never invent an email: use the address identity, an explicit harness
  // customerEmail, or the signed-in session's email. Missing identity fails.
  const email = billingAddress.email
    || ctx.customerEmail
    || session?.user?.email
    || null;
  if (!email) {
    throw new ConfigurationError(
      "checkout requires a billing email from the address, ctx.customerEmail, or the signed-in session",
    );
  }
  const billing = { ...billingAddress, email };
  const shipping = {
    ...shippingAddress,
    email: shippingAddress.email || billing.email,
  };

  await request(
    ctx,
    {
      family: "checkout",
      operation: "checkout",
      route: "/wc/store/v1/cart/update-customer",
      step: "update-customer",
    },
    {
      method: "POST",
      path: "/wp-json/wc/store/v1/cart/update-customer",
      body: { billing_address: billing, shipping_address: shipping },
      session,
      expected: [200],
      negative: [400],
    },
  );

  const cartRes = await request(
    ctx,
    {
      family: "checkout",
      operation: "checkout",
      route: "/wc/store/v1/cart",
      step: "read-shipping-rates",
    },
    { path: "/wp-json/wc/store/v1/cart", session, expected: [200] },
  );
  const packages = Array.isArray(cartRes.data?.shipping_rates) ? cartRes.data.shipping_rates : [];
  let selectedRate = null;
  for (const pkg of packages) {
    const rate = pickShippingRate(pkg, shippingMethod);
    if (!rate) continue;
    await request(
      ctx,
      {
        family: "checkout",
        operation: "checkout",
        route: "/wc/store/v1/cart/select-shipping-rate",
        step: "select-shipping-rate",
      },
      {
        method: "POST",
        path: "/wp-json/wc/store/v1/cart/select-shipping-rate",
        body: { package_id: pkg.package_id, rate_id: rate.rate_id },
        session,
        expected: [200],
        negative: [400],
      },
    );
    selectedRate = rate;
  }
  if (packages.length && !selectedRate) {
    throw new ExpectedNegative(
      `shipping method ${shippingMethod || "(none)"} is not offered for this cart`,
      {
        code: "SHIPPING_METHOD_NOT_FOUND",
        status: 404,
        details: { shippingMethod: shippingMethod || null },
      },
    );
  }

  const res = await request(
    ctx,
    {
      family: "checkout",
      operation: "checkout",
      route: "/wc/store/v1/checkout",
      step: "place-order",
    },
    {
      method: "POST",
      path: "/wp-json/wc/store/v1/checkout",
      body: {
        billing_address: billing,
        shipping_address: shipping,
        payment_method: method,
        payment_data: [],
        customer_note: "commerce-bench",
      },
      session,
      expected: [200, 201],
      negative: [400, 402, 409],
    },
  );

  const data = res.data || {};
  const paymentStatus = data.payment_result?.payment_status ?? null;
  const captured = method !== "cod" && paymentStatus === "success";
  const order = {
    orderId: data.order_id ?? null,
    orderNumber: data.order_number ?? (data.order_id !== undefined && data.order_id !== null ? String(data.order_id) : null),
    orderKey: data.order_key ?? null,
    state: data.status ?? null,
    status: data.status ?? null,
    paymentState: method === "cod" ? "pending" : (paymentStatus || null),
    paymentStatus,
    captured: method === "cod" ? false : captured,
    paymentMethod: method,
    billingEmail: billing.email,
    billingAddress: billing,
    shippingAddress: shipping,
    selectedShippingRate: selectedRate ? selectedRate.rate_id : null,
  };
  const paymentFault = paymentFaultDeclaration(ctx);
  if (paymentFault) order.paymentFault = paymentFault;
  if (order.orderId) session.orders.set(String(order.orderId), order);
  return order;
}

function shapeOrder(order, meta = {}) {
  if (!order || typeof order !== "object") return order;
  return {
    orderId: order.id ?? order.order_id,
    orderNumber: order.number ?? (order.id !== undefined ? String(order.id) : null),
    status: order.status,
    state: order.status ?? null,
    key: order.order_key ?? null,
    total: order.totals?.total_price ?? order.total,
    currency: order.totals?.currency_code ?? order.currency,
    dateCreated: order.date_created,
    datePaid: order.date_paid ?? null,
    transactionId: order.transaction_id ?? null,
    paymentMethod: order.payment_method ?? null,
    customerId: order.customer_id,
    billing: order.billing_address ?? order.billing,
    shipping: order.shipping_address ?? order.shipping,
    ...meta,
  };
}

/**
 * Read one order. The Store API path is the customer/storefront path and
 * requires the order key captured at checkout. Only the public orderRead
 * operation may fall back to REST v3 (an admin identity read, disclosed via
 * `readVia`); pay never does.
 */
export async function orderRead(ctx, session, {
  orderId, orderKey, billingEmail, allowAdmin = true,
} = {}) {
  if (orderId === undefined || orderId === null || orderId === "") {
    throw new ConfigurationError("orderRead requires orderId");
  }
  hydrateSession(session);
  const known = session?.orders?.get(String(orderId)) || ctx?.orders?.[orderId];
  const key = orderKey || known?.orderKey || ctx.orderKey;
  const email = billingEmail || known?.billingEmail || ctx.customerEmail || session?.user?.email;
  if (key) {
    const res = await request(
      ctx,
      {
        family: "checkout",
        operation: "orderRead",
        route: "/wc/store/v1/order/:id",
        step: "read",
      },
      {
        path: `/wp-json/wc/store/v1/order/${encodeURIComponent(orderId)}`,
        query: { key, billing_email: email },
        session,
        expected: [200],
        negative: [404],
      },
    );
    return shapeOrder(res.data, {
      readVia: "store-api",
      identity: session?.kind === "customer" ? "customer" : (session?.kind || "guest"),
    });
  }

  if (!allowAdmin || session?.kind !== "admin") {
    throw new CapabilityGap(
      "orderRead",
      "the customer Store API order read requires the order key captured at checkout; " +
        "a guest/customer order is never read through admin credentials",
      { orderId: String(orderId) },
    );
  }

  const res = await request(
    ctx,
    {
      family: "checkout",
      operation: "orderRead",
      route: "/wc/v3/orders/:id",
      step: "admin-read",
    },
    {
      path: `/wp-json/wc/v3/orders/${encodeURIComponent(orderId)}`,
      admin: true,
      expected: [200],
      negative: [404],
    },
  );
  return shapeOrder(res.data, {
    readVia: "admin-rest-v3",
    identity: "admin",
    adminProxy: true,
    note: "Store API order read needs the order key and billing email; this fallback is an admin REST read, not a guest/customer API",
  });
}

export async function pay(ctx, session, { orderId, orderKey, billingEmail } = {}) {
  if (orderId === undefined || orderId === null || orderId === "") {
    throw new ConfigurationError("pay requires orderId");
  }
  hydrateSession(session);

  // Idempotency: a paid order is never captured twice, and the customer path
  // never touches admin credentials. Read through the Store API only.
  const current = await orderRead(ctx, session, {
    orderId, orderKey, billingEmail, allowAdmin: false,
  });
  const known = session?.orders?.get(String(orderId));
  const knownPaymentMethod = current.paymentMethod
    || known?.paymentMethod
    || "";
  const provider = knownPaymentMethod || ctx.paymentMethod || "bench_gateway";

  // Cash on delivery has no online capture. Never charge it; report the honest
  // captured:false with the read verification that was actually performed.
  if (String(knownPaymentMethod).toLowerCase() === "cod") {
    return {
      orderId,
      orderNumber: current.orderNumber,
      intent: true,
      captured: false,
      verified: true,
      read: true,
      naReason: "offline_cash_on_delivery",
      "n/a": "offline_cash_on_delivery",
      alreadyPaid: false,
      status: current.status,
      state: current.status ?? null,
      provider: "cod",
      paymentMethod: "cod",
      readVia: "store-api",
      ...(paymentFaultDeclaration(ctx) ? { paymentFault: paymentFaultDeclaration(ctx) } : {}),
    };
  }

  if (["processing", "completed"].includes(String(current.status))) {
    // The bench_gateway plugin captures during checkout only after the mock
    // gateway confirms. This is the platform's synchronous capture equivalent,
    // not a skipped step, so report it captured and verified rather than
    // "not captured".
    return {
      orderId,
      orderNumber: current.orderNumber,
      intent: true,
      captured: true,
      verified: true,
      read: true,
      alreadyPaid: true,
      status: current.status,
      state: current.status ?? null,
      transactionId: current.transactionId,
      provider,
      paymentMethod: knownPaymentMethod || provider,
      readVia: "store-api",
      ...(paymentFaultDeclaration(ctx) ? { paymentFault: paymentFaultDeclaration(ctx) } : {}),
    };
  }

  const key = orderKey || known?.orderKey || ctx.orderKey;
  const email = billingEmail || known?.billingEmail || ctx.customerEmail || session?.user?.email;
  if (!key) {
    throw new CapabilityGap(
      "pay",
      "pay needs the order key captured by checkout to process payment through the Store API; " +
        "admin credentials are never used as a customer payment path",
      { orderId: String(orderId) },
    );
  }
  const billing = known?.billingAddress || current.billing;
  const shipping = known?.shippingAddress || current.shipping || billing;
  if (!billing || !shipping) {
    throw new ConfigurationError(
      "pay could not resolve the order's billing/shipping address",
    );
  }

  await ensureStoreContext(ctx, session, {
    family: "checkout",
    operation: "pay",
    route: "/wc/store/v1/checkout/:id",
    step: "prepare",
  });
  const res = await request(
    ctx,
    {
      family: "checkout",
      operation: "pay",
      route: "/wc/store/v1/checkout/:id",
      step: "process-payment",
    },
    {
      method: "POST",
      path: `/wp-json/wc/store/v1/checkout/${encodeURIComponent(orderId)}`,
      body: {
        key,
        billing_email: email,
        billing_address: billing,
        shipping_address: shipping,
        payment_method: knownPaymentMethod || provider,
        payment_data: [],
      },
      session,
      expected: [200],
      negative: [400, 402, 409],
    },
  );
  const data = res.data || {};
  const captured = data.payment_result?.payment_status === "success";
  // Verify by reading the order back: the payment result alone is not proof
  // that the order transitioned. Store API only.
  const after = await orderRead(ctx, session, {
    orderId, orderKey: key, billingEmail: email, allowAdmin: false,
  });
  return {
    orderId,
    orderNumber: after.orderNumber ?? current.orderNumber,
    intent: true,
    captured,
    verified: captured && !["pending", "failed", "cancelled"].includes(String(after.status)),
    read: true,
    alreadyPaid: false,
    status: after.status ?? data.status,
    state: after.status ?? data.status ?? null,
    paymentResult: data.payment_result,
    provider,
    paymentMethod: knownPaymentMethod || provider,
    readVia: "store-api",
    ...(paymentFaultDeclaration(ctx) ? { paymentFault: paymentFaultDeclaration(ctx) } : {}),
  };
}

/* ------------------------------------------------------------------ */
/* Admin                                                               */
/* ------------------------------------------------------------------ */

// Journey resource names that do not exist verbatim in the WooCommerce REST
// API. `auditLog` maps to null: there is no audit-log resource, and returning
// orders instead would be a fake success.
const ADMIN_READ_ALIASES = Object.freeze({
  dashboard: "reports/sales",
  auditlog: null,
  audit_log: null,
});
const ADMIN_READ_ALLOWED = Object.freeze([
  "orders", "products", "customers", "coupons",
  "reports/sales", "reports/orders/totals", "reports/products/totals",
  "reports/customers/totals",
]);

function resolveAdminReadResource(resource) {
  const raw = String(resource).replace(/^\/+|\/+$/g, "");
  const lower = raw.toLowerCase();
  const alias = Object.prototype.hasOwnProperty.call(ADMIN_READ_ALIASES, lower)
    ? ADMIN_READ_ALIASES[lower]
    : raw;
  if (alias === null) {
    throw new CapabilityGap(
      "adminRead",
      `WooCommerce core has no '${raw}' REST resource (no audit log)`,
    );
  }
  const top = alias.split("/")[0];
  if (!ADMIN_READ_ALLOWED.includes(alias) && !ADMIN_READ_ALLOWED.includes(top)) {
    throw new CapabilityGap("adminRead", `unsupported WooCommerce REST resource '${raw}'`);
  }
  return alias;
}

export async function adminRead(ctx, session, { resource, query, first } = {}) {
  if (!resource) throw new ConfigurationError("adminRead requires resource");
  const safe = resolveAdminReadResource(resource);
  const pageQuery = { ...(query || {}) };
  if (first !== undefined && pageQuery.per_page === undefined) pageQuery.per_page = first;
  const res = await request(
    ctx,
    { family: "admin", operation: "adminRead", route: `/wc/v3/${safe}`, step: "read" },
    {
      path: `/wp-json/wc/v3/${safe}`,
      query: pageQuery,
      session,
      admin: true,
      expected: [200],
      negative: [400, 404],
    },
  );
  return {
    resource: safe,
    status: res.status,
    data: res.data,
    total: Number(res.headers.get("x-wp-total") || 0),
    totalPages: Number(res.headers.get("x-wp-totalpages") || 0),
  };
}

function adminMutationPlan(action, targetId, payload) {
  switch (action) {
    case "order.cancel":
      // Closest equivalent of the shared admin mutation: WooCommerce has no
      // dedicated cancel route, so the order status becomes "cancelled".
      return {
        method: "PUT",
        path: `/wp-json/wc/v3/orders/${encodeURIComponent(targetId)}`,
        route: "/wc/v3/orders/:id",
        body: { status: "cancelled" },
      };
    case "order.fulfill":
      // Honest limitation: WooCommerce has no dedicated fulfilment object in
      // core REST; this is only a status update to completed.
      return {
        method: "PUT",
        path: `/wp-json/wc/v3/orders/${encodeURIComponent(targetId)}`,
        route: "/wc/v3/orders/:id",
        body: { status: "completed" },
      };
    case "order.update_status":
      return {
        method: "PUT",
        path: `/wp-json/wc/v3/orders/${encodeURIComponent(targetId)}`,
        route: "/wc/v3/orders/:id",
        body: { status: payload?.status ?? payload },
      };
    case "order.add_note":
      return {
        method: "POST",
        path: `/wp-json/wc/v3/orders/${encodeURIComponent(targetId)}/notes`,
        route: "/wc/v3/orders/:id/notes",
        body: { note: payload?.note ?? "commerce-bench" },
      };
    case "product.create":
      return {
        method: "POST",
        path: "/wp-json/wc/v3/products",
        route: "/wc/v3/products",
        body: payload || {},
      };
    case "product.update":
      return {
        method: "PUT",
        path: `/wp-json/wc/v3/products/${encodeURIComponent(targetId)}`,
        route: "/wc/v3/products/:id",
        body: payload || {},
      };
    case "product.delete":
      return {
        method: "DELETE",
        path: `/wp-json/wc/v3/products/${encodeURIComponent(targetId)}`,
        route: "/wc/v3/products/:id",
        body: undefined,
      };
    case "product.update_stock":
      return {
        method: "PUT",
        path: `/wp-json/wc/v3/products/${encodeURIComponent(targetId)}`,
        route: "/wc/v3/products/:id",
        body: { stock_quantity: payload?.stockQuantity ?? payload },
      };
    case "customer.update":
      return {
        method: "PUT",
        path: `/wp-json/wc/v3/customers/${encodeURIComponent(targetId)}`,
        route: "/wc/v3/customers/:id",
        body: payload || {},
      };
    case "coupon.create":
      return {
        method: "POST",
        path: "/wp-json/wc/v3/coupons",
        route: "/wc/v3/coupons",
        body: payload || {},
      };
    default:
      throw new CapabilityGap("adminMutate", `unsupported admin action '${action}'`);
  }
}

/**
 * Refunds are a two-call action (read the amount when the caller did not give
 * one, then create the refund). WooCommerce records the refund as a child
 * `shop_order_refund`, so the invariant counters can see it.
 */
async function refundOrder(ctx, session, { targetId, payload } = {}) {
  if (targetId === undefined || targetId === null || targetId === "") {
    throw new ExpectedNegative("order.refund requires targetId", {
      code: "TARGET_ID_REQUIRED",
      status: 400,
      details: { action: "order.refund" },
    });
  }
  const objectPayload = payload && typeof payload === "object" ? payload : {};
  let amount = objectPayload.amount ?? (typeof payload === "number" || typeof payload === "string" ? payload : undefined);
  const reason = objectPayload.reason;
  if (amount === undefined || amount === null || amount === "") {
    const order = await request(
      ctx,
      { family: "admin", operation: "adminMutate", route: "/wc/v3/orders/:id", step: "order.refund:read" },
      {
        path: `/wp-json/wc/v3/orders/${encodeURIComponent(targetId)}`,
        session,
        admin: true,
        expected: [200],
        negative: [404],
      },
    );
    amount = order.data?.total;
  }
  if (amount === undefined || amount === null || amount === "") {
    throw new ConfigurationError("order.refund could not determine the refund amount");
  }
  const res = await request(
    ctx,
    { family: "admin", operation: "adminMutate", route: "/wc/v3/orders/:id/refunds", step: "order.refund" },
    {
      method: "POST",
      path: `/wp-json/wc/v3/orders/${encodeURIComponent(targetId)}/refunds`,
      body: { amount: String(amount), ...(reason ? { reason: String(reason) } : {}) },
      session,
      admin: true,
      expected: [200, 201],
      negative: [400, 404, 409],
    },
  );
  return { action: "order.refund", targetId, status: res.status, data: res.data };
}

export async function adminMutate(ctx, session, { action, targetId, payload } = {}) {
  if (!action) throw new ConfigurationError("adminMutate requires action");
  if (action === "order.refund") return refundOrder(ctx, session, { targetId, payload });
  if (String(action).startsWith("order.") && (targetId === undefined || targetId === null || targetId === "")) {
    throw new ExpectedNegative(`admin action ${action} requires targetId (order id)`, {
      code: "TARGET_ID_REQUIRED",
      status: 400,
      details: { action },
    });
  }
  const plan = adminMutationPlan(action, targetId, payload);
  const res = await request(
    ctx,
    { family: "admin", operation: "adminMutate", route: plan.route, step: action },
    {
      method: plan.method,
      path: plan.path,
      body: plan.body,
      session,
      admin: true,
      expected: [200, 201],
      negative: [400, 404, 409],
    },
  );
  return {
    action,
    targetId: targetId ?? null,
    status: res.status,
    data: res.data,
    semantics: action === "order.fulfill"
      ? "status update to completed; WooCommerce core has no fulfilment object"
      : undefined,
  };
}

/* ------------------------------------------------------------------ */
/* Admin bulk / paged / export operations                              */
/* ------------------------------------------------------------------ */

function bulkUpdates(input, operation) {
  const updates = Array.isArray(input)
    ? input
    : Array.isArray(input?.updates)
      ? input.updates
      : null;
  if (!updates || updates.length === 0) {
    throw new ConfigurationError(`${operation} requires a non-empty updates array`);
  }
  return updates.map((entry) => {
    if (!entry || entry.id === undefined || entry.id === null || entry.id === "") {
      throw new ConfigurationError(`${operation} update entries require id`);
    }
    return { ...entry, id: Number(entry.id) };
  });
}

/**
 * Bulk price update through the native WooCommerce batch endpoint.
 * `updates` entries are `{id, regular_price|price, sale_price?}`.
 */
export async function adminBulkPrice(ctx, session, input = {}) {
  const updates = bulkUpdates(input, "adminBulkPrice").map((entry) => {
    const price = entry.regular_price ?? entry.price;
    if (price === undefined || price === null || price === "") {
      throw new ConfigurationError("adminBulkPrice update entries require regular_price or price");
    }
    return {
      id: entry.id,
      regular_price: String(price),
      ...(entry.sale_price !== undefined ? { sale_price: String(entry.sale_price) } : {}),
    };
  });
  const res = await request(
    ctx,
    { family: "admin", operation: "adminBulkPrice", route: "/wc/v3/products/batch", step: "batch-price" },
    {
      method: "POST",
      path: "/wp-json/wc/v3/products/batch",
      body: { update: updates },
      session,
      admin: true,
      expected: [200],
      negative: [400, 404],
    },
  );
  return {
    operation: "adminBulkPrice",
    requested: updates.length,
    updated: Array.isArray(res.data?.update) ? res.data.update.length : 0,
    data: res.data,
  };
}

/**
 * Bulk stock update. Parent/simple products go through `products/batch`;
 * `variations` groups (`{productId, updates:[{id, stock_quantity}]}`) go
 * through the nested variation batch endpoint, one request per parent.
 */
export async function adminBulkStock(ctx, session, input = {}) {
  const results = [];
  const productUpdates = input?.updates ? bulkUpdates(input, "adminBulkStock") : [];
  if (productUpdates.length) {
    const updates = productUpdates.map((entry) => {
      const quantity = entry.stock_quantity ?? entry.quantity;
      if (quantity === undefined || quantity === null || quantity === "") {
        throw new ConfigurationError("adminBulkStock update entries require stock_quantity or quantity");
      }
      return { id: entry.id, manage_stock: true, stock_quantity: Number(quantity) };
    });
    const res = await request(
      ctx,
      { family: "admin", operation: "adminBulkStock", route: "/wc/v3/products/batch", step: "batch-stock" },
      {
        method: "POST",
        path: "/wp-json/wc/v3/products/batch",
        body: { update: updates },
        session,
        admin: true,
        expected: [200],
        negative: [400, 404],
      },
    );
    results.push({
      target: "products",
      requested: updates.length,
      updated: Array.isArray(res.data?.update) ? res.data.update.length : 0,
      data: res.data,
    });
  }
  for (const group of Array.isArray(input?.variations) ? input.variations : []) {
    if (!group || group.productId === undefined) {
      throw new ConfigurationError("adminBulkStock variation groups require productId");
    }
    const updates = bulkUpdates(group, "adminBulkStock").map((entry) => {
      const quantity = entry.stock_quantity ?? entry.quantity;
      if (quantity === undefined || quantity === null || quantity === "") {
        throw new ConfigurationError("adminBulkStock variation entries require stock_quantity or quantity");
      }
      return { id: entry.id, manage_stock: true, stock_quantity: Number(quantity) };
    });
    const res = await request(
      ctx,
      {
        family: "admin",
        operation: "adminBulkStock",
        route: "/wc/v3/products/:id/variations/batch",
        step: "batch-variation-stock",
      },
      {
        method: "POST",
        path: `/wp-json/wc/v3/products/${encodeURIComponent(group.productId)}/variations/batch`,
        body: { update: updates },
        session,
        admin: true,
        expected: [200],
        negative: [400, 404],
      },
    );
    results.push({
      target: "variations",
      productId: group.productId,
      requested: updates.length,
      updated: Array.isArray(res.data?.update) ? res.data.update.length : 0,
      data: res.data,
    });
  }
  if (!results.length) {
    throw new ConfigurationError("adminBulkStock requires updates and/or variations groups");
  }
  return { operation: "adminBulkStock", batches: results };
}

/** One page of the native admin orders list (REST v3, newest first by default). */
async function fetchOrdersPage(ctx, session, {
  page = 1, perPage = 20, status, customer, orderby = "date", order = "desc", operation = "adminOrdersPage",
} = {}) {
  const res = await request(
    ctx,
    { family: "admin", operation, route: "/wc/v3/orders", step: `page:${page}` },
    {
      path: "/wp-json/wc/v3/orders",
      query: { page, per_page: perPage, status, customer, orderby, order },
      session,
      admin: true,
      expected: [200],
      negative: [400],
    },
  );
  return {
    page: Number(page),
    perPage: Number(perPage),
    orders: (Array.isArray(res.data) ? res.data : []).map((entry) => shapeOrder(entry)),
    total: Number(res.headers.get("x-wp-total") || 0),
    totalPages: Number(res.headers.get("x-wp-totalpages") || 0),
  };
}

export async function adminOrdersPage(ctx, session, options = {}) {
  return fetchOrdersPage(ctx, session, { ...options, operation: "adminOrdersPage" });
}

function csvField(value) {
  if (value === undefined || value === null) return "";
  const text = String(value);
  return /[",\n\r]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

/**
 * CSV export. WooCommerce's own CSV exporter is an admin-UI Analytics tool
 * with no REST endpoint, so the adapter serializes the REST v3 orders feed and
 * labels that provenance; it never claims to be the platform exporter.
 */
export async function adminExportCsv(ctx, session, { page = 1, perPage = 100, status, orderby = "date", order = "desc" } = {}) {
  const paged = await fetchOrdersPage(ctx, session, {
    page, perPage, status, orderby, order, operation: "adminExportCsv",
  });
  const columns = [
    "order_id", "order_number", "status", "currency", "total",
    "date_created", "date_paid", "payment_method", "transaction_id", "customer_id",
  ];
  const rows = paged.orders.map((entry) => [
    entry.orderId, entry.orderNumber, entry.status, entry.currency, entry.total,
    entry.dateCreated, entry.datePaid, entry.paymentMethod, entry.transactionId, entry.customerId,
  ]);
  const csv = [columns, ...rows]
    .map((row) => row.map(csvField).join(","))
    .join("\n");
  return {
    format: "csv",
    source: "adapter-serialized:/wc/v3/orders",
    platform_exporter: false,
    note: "WooCommerce's CSV exporter is an admin Analytics UI action without a REST endpoint; this CSV comes from the REST orders feed.",
    columns,
    rows: rows.length,
    page: paged.page,
    total: paged.total,
    csv,
  };
}

/* ------------------------------------------------------------------ */
/* Invariants                                                          */
/* ------------------------------------------------------------------ */

function tablePrefix(ctx) {
  const prefix = ctx.tablePrefix || "wp_";
  if (!/^[A-Za-z0-9_]+$/.test(prefix)) {
    throw new ConfigurationError(`invalid table prefix '${prefix}'`);
  }
  return prefix;
}

function parseInvariantStatements(sql, prefix) {
  const statements = [];
  // Strip ordinary comment lines before matching, so a semicolon or arrow in
  // prose cannot terminate a block early; the -- @invariant markers stay.
  const cleaned = String(sql || '').replace(/^\s*--(?!\s*@invariant\b).*$/gm, '');
  const marker = /--\s*@invariant\s+([a-z0-9_]+)\s*\r?\n([\s\S]*?);/gi;
  let match;
  while ((match = marker.exec(cleaned)) !== null) {
    const body = match[2]
      .split("\n")
      .filter((line) => !line.trim().startsWith("--"))
      .join("\n")
      .replaceAll("{{prefix}}", prefix)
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
  if (typeof ctx?.sql !== "function") {
    throw new CapabilityGap(
      "invariants",
      "requires ctx.sql(statement) with MySQL access; the REST API cannot count duplicate captures or coupon reuse",
    );
  }
  const sqlText = readFileSync(new URL("./invariants.sql", import.meta.url), "utf8");
  const statements = parseInvariantStatements(sqlText, tablePrefix(ctx));

  const canonical = [
    "negative_stock",
    "oversold_orders",
    "duplicate_captures",
    "coupon_reuse",
    "deadlocks",
  ];
  const counters = Object.fromEntries(canonical.map((name) => [name, 0]));
  const errors = {};
  // METHODOLOGY names differ from the verdict schema's required keys for two
  // checks; the same number is reported under both names.
  const aliases = {
    oversold_orders: "oversold_units",
    coupon_reuse: "coupon_over_burns",
  };
  // These counters may legitimately be unreadable (performance_schema off, no
  // gateway fault rows yet). The N/A sentinel is -1, never a reassuring zero.
  const naTolerant = new Set(["deadlocks", "webhook_recovery"]);

  for (const statement of statements) {
    try {
      counters[statement.name] = firstNumber(await ctx.sql(statement.sql));
    } catch (error) {
      if (naTolerant.has(statement.name)) {
        // N/A sentinel -1 (schemas/verdict.schema.json), never a reassuring
        // zero: performance_schema may be disabled or unreadable.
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
  for (const [schemaName, blockName] of Object.entries(aliases)) {
    if (counters[blockName] !== undefined) counters[schemaName] = counters[blockName];
  }

  // Every @invariant block is returned, not only the five canonical counters:
  // the extra payment/order-state counters are evidence even when a consumer
  // of the verdict schema only reads the canonical ones.
  return {
    ...counters,
    ...(Object.keys(errors).length ? { errors } : {}),
  };
}

/* ------------------------------------------------------------------ */
/* Default export                                                      */
/* ------------------------------------------------------------------ */

const adapter = {
  PLATFORM,
  CONTRACT_VERSION,
  CANONICAL_DATASET,
  capabilities,
  init,
  seed,
  reset,
  login,
  logout,
  refresh,
  register,
  forgotPassword,
  catalogList,
  productDetail,
  search,
  cartAdd,
  cartUpdate,
  cartRemove,
  couponApply,
  checkout,
  pay,
  orderRead,
  adminRead,
  adminMutate,
  adminBulkPrice,
  adminBulkStock,
  adminOrdersPage,
  adminExportCsv,
  invariants,
  createSession,
  serializeSession,
};

export default adapter;
