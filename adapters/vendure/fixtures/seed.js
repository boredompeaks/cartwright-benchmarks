#!/usr/bin/env node
'use strict';

/**
 * Canonical dataset seeder for the Vendure benchmark stack.
 *
 * Two phases, both idempotent by natural key:
 *
 *   1. Admin API: collections (categories), products + 5 variants each,
 *      customers, staff administrators, promotions/coupons, shipping/payment
 *      method if the default populate did not create them.
 *   2. SQL (psql): historical orders + order lines + settled payments, and the
 *      adapter-owned bench_stock_baseline used by the oversold invariant.
 *
 * Direct SQL is used for history because replaying 50k storefront checkouts
 * would take hours and would mutate live stock. The SQL phase introspects
 * information_schema and refuses to guess: an unmapped NOT NULL column aborts
 * with its name instead of writing a fabricated value.
 *
 * Dataset source: task-brief/METHODOLOGY profile by default, or
 * BENCH_DATASET_FILE=../../dataset.yaml. BENCH_* overrides always win.
 *
 * Zero npm dependencies (Node >= 20, global fetch + psql on the host or via
 * docker compose exec).
 */

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const adapter = require('../adapter.js');

const ADAPTER_DIR = path.resolve(__dirname, '..');
const SEED_META_FILE = path.join(__dirname, '.seed.json');
const CONCURRENCY = Math.max(1, Number(process.env.BENCH_SEED_CONCURRENCY || 4));

class SeedError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = 'SeedError';
    this.details = details;
  }
}

function loadEnvFile(file) {
  if (!fs.existsSync(file)) return {};
  const env = {};
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    if (!line || /^\s*#/.test(line)) continue;
    const match = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (match) env[match[1]] = match[2].replace(/^['"]|['"]$/g, '');
  }
  return env;
}

const env = { ...loadEnvFile(path.join(ADAPTER_DIR, '.env')), ...process.env };
if (!env.VENDURE_DATABASE_URL && !env.DATABASE_URL && env.BENCH_PSQL_VIA_DOCKER === undefined) {
  env.BENCH_PSQL_VIA_DOCKER = '1';
}
const config = adapter.resolveConfig({ env });
const { dataset, datasetHash, datasetSource } = adapter.resolveDataset({ env });
const dryRun = env.BENCH_SEED_DRY_RUN === '1';
const scope = env.BENCH_SEED_SCOPE || 'all';
const seedId = env.BENCH_SEED_ID || 'bench-v1';
const customerPassword = env.BENCH_CUSTOMER_PASSWORD || env.VENDURE_CUSTOMER_PASSWORD || 'bench-Pw-9A!';
const staffPassword = env.BENCH_STAFF_PASSWORD || env.VENDURE_STAFF_PASSWORD || env.BENCH_ADMIN_PASSWORD || '';
const adminUsername = env.BENCH_ADMIN_USERNAME || env.VENDURE_ADMIN_USERNAME || env.SUPERADMIN_USERNAME || 'superadmin';
const adminPassword = env.BENCH_ADMIN_PASSWORD || env.VENDURE_ADMIN_PASSWORD || env.SUPERADMIN_PASSWORD || '';
const currency = 'INR';
const basePrice = 1999;
const secondPrice = 2499;
const shippingPrice = 4900;
const orderTotal = basePrice + shippingPrice;

const summary = {
  schema: 'cartwright-benchmarks/vendure-seed/1',
  seed_id: seedId,
  created_at: new Date().toISOString(),
  verification: 'static-only',
  dataset: { ...dataset },
  datasetHash,
  datasetSource,
  vendureVersion: adapter.vendureVersion,
  phases: {},
  counts: {},
  warnings: [],
  fallbackColumns: {},
};

let channelToken = env.CHANNEL_TOKEN || '';
const adminSession = { token: null };

function log(message, fields) {
  console.log(`[seed] ${message}${fields ? ` ${JSON.stringify(fields)}` : ''}`);
}

function warn(message, fields) {
  summary.warnings.push(`${message}${fields ? ` ${JSON.stringify(fields)}` : ''}`);
  console.warn(`[seed] WARNING ${message}${fields ? ` ${JSON.stringify(fields)}` : ''}`);
}

function pad(value, width) {
  return String(value).padStart(width, '0');
}

async function pool(items, limit, worker) {
  const results = new Array(items.length);
  let cursor = 0;
  const runners = Array.from({ length: Math.min(Math.max(1, limit), items.length) }, async () => {
    while (true) {
      const index = cursor;
      cursor += 1;
      if (index >= items.length) return;
      results[index] = await worker(items[index], index);
    }
  });
  await Promise.all(runners);
  return results;
}

/* ------------------------------------------------------------------------- */
/* GraphQL transport                                                         */
/* ------------------------------------------------------------------------- */

async function gql(query, variables = {}, options = {}) {
  const api = options.api || 'admin';
  const url = api === 'admin' ? config.adminApiUrl : config.shopApiUrl;
  const session = options.session || (api === 'admin' ? adminSession : null);
  const headers = { 'content-type': 'application/json' };
  if (session && session.token) headers.authorization = `Bearer ${session.token}`;
  if (channelToken) headers['vendure-token'] = channelToken;
  const response = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify({ query, variables }),
  });
  const token = response.headers.get('vendure-auth-token');
  if (token && session) session.token = token;
  const json = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new SeedError(`${options.operation || 'graphql'} failed with HTTP ${response.status}`, { body: json });
  }
  if (json.errors && json.errors.length) {
    throw new SeedError(`${options.operation || 'graphql'}: ${json.errors.map((error) => error.message).join('; ')}`, {
      errors: json.errors,
    });
  }
  return json.data;
}

function errorResult(payload, operation) {
  if (payload && payload.errorCode) {
    throw new SeedError(`${operation}: ${payload.errorCode} ${payload.message || ''}`.trim(), { payload });
  }
  return payload;
}

/* ------------------------------------------------------------------------- */
/* Queries and mutations                                                     */
/* ------------------------------------------------------------------------- */

const G = {
  LOGIN: `mutation SeedLogin($username: String!, $password: String!) {
    login(username: $username, password: $password) {
      ... on CurrentUser { id identifier }
      ... on ErrorResult { errorCode message }
    }
  }`,
  CHANNELS: `query SeedChannels { channels { items { id code token currencyCode pricesIncludeTax
    defaultTaxZone { id name } defaultShippingZone { id name } } } }`,
  ZONES: `query SeedZones { zones { items { id name } } }`,
  CREATE_ZONE: `mutation SeedCreateZone($input: CreateZoneInput!) {
    createZone(input: $input) { id name }
  }`,
  TAX_RATES: `query SeedTaxRates { taxRates { items { id name value enabled zone { id } category { id } } } }`,
  CREATE_TAX_RATE: `mutation SeedCreateTaxRate($input: CreateTaxRateInput!) {
    createTaxRate(input: $input) { id name value }
  }`,
  UPDATE_CHANNEL: `mutation SeedUpdateChannel($input: UpdateChannelInput!) {
    updateChannel(input: $input) {
      ... on Channel { id code defaultTaxZone { id name } defaultShippingZone { id name } }
      ... on ErrorResult { errorCode message }
    }
  }`,
  TAX_CATEGORIES: `query SeedTaxCategories { taxCategories { items { id name isDefault } } }`,
  CREATE_TAX_CATEGORY: `mutation SeedCreateTaxCategory($input: CreateTaxCategoryInput!) {
    createTaxCategory(input: $input) { id name }
  }`,
  SHIPPING_METHODS: `query SeedShippingMethods { shippingMethods(options: { take: 50 }) { items { id code name } } }`,
  FULFILLMENT_HANDLERS: `query SeedFulfillmentHandlers { fulfillmentHandlers { code } }`,
  CREATE_SHIPPING_METHOD: `mutation SeedCreateShippingMethod($input: CreateShippingMethodInput!) {
    createShippingMethod(input: $input) { id code name }
  }`,
  PAYMENT_METHODS: `query SeedPaymentMethods { paymentMethods(options: { take: 50 }) { items { id code name enabled } } }`,
  CREATE_PAYMENT_METHOD: `mutation SeedCreatePaymentMethod($input: CreatePaymentMethodInput!) {
    createPaymentMethod(input: $input) { id code name enabled }
  }`,
  COLLECTIONS: `query SeedCollections($options: CollectionListOptions) {
    collections(options: $options) { totalItems items { id name slug } }
  }`,
  CREATE_COLLECTION: `mutation SeedCreateCollection($input: CreateCollectionInput!) {
    createCollection(input: $input) { id name slug }
  }`,
  COLLECTION_ADD_PRODUCTS: `mutation SeedCollectionAddProducts($collectionId: ID!, $productIds: [ID!]!) {
    collectionAddProducts(collectionId: $collectionId, productIds: $productIds) { id name }
  }`,
  PRODUCTS: `query SeedProducts($options: ProductListOptions) {
    products(options: $options) { totalItems items { id name slug } }
  }`,
  CREATE_OPTION_GROUP: `mutation SeedCreateOptionGroup($input: CreateProductOptionGroupInput!) {
    createProductOptionGroup(input: $input) { id code options { id code name } }
  }`,
  CREATE_PRODUCT: `mutation SeedCreateProduct($input: CreateProductInput!) {
    createProduct(input: $input) { id name slug }
  }`,
  ADD_OPTION_GROUP_TO_PRODUCT: `mutation SeedAddOptionGroupToProduct($productId: ID!, $optionGroupId: ID!) {
    addOptionGroupToProduct(productId: $productId, optionGroupId: $optionGroupId) { id }
  }`,
  CREATE_VARIANTS: `mutation SeedCreateVariants($input: [CreateProductVariantInput!]!) {
    createProductVariants(input: $input) { id sku price stockOnHand }
  }`,
  CUSTOMERS: `query SeedCustomers($options: CustomerListOptions) {
    customers(options: $options) { totalItems items { id emailAddress } }
  }`,
  CREATE_CUSTOMER: `mutation SeedCreateCustomer($input: CreateCustomerInput!, $password: String) {
    createCustomer(input: $input, password: $password) {
      ... on Customer { id emailAddress firstName lastName }
      ... on ErrorResult { errorCode message }
    }
  }`,
  ROLES: `query SeedRoles { roles(options: { take: 100 }) { items { id code description } } }`,
  CREATE_ADMINISTRATOR: `mutation SeedCreateAdministrator($input: CreateAdministratorInput!) {
    createAdministrator(input: $input) { id emailAddress firstName lastName }
  }`,
  PROMOTIONS: `query SeedPromotions($options: PromotionListOptions) {
    promotions(options: $options) { totalItems items { id name couponCode enabled usageLimit } }
  }`,
  CREATE_PROMOTION: `mutation SeedCreatePromotion($input: CreatePromotionInput!) {
    createPromotion(input: $input) {
      ... on Promotion { id name couponCode enabled usageLimit }
      ... on ErrorResult { errorCode message }
    }
  }`,
};

/* ------------------------------------------------------------------------- */
/* API phase                                                                 */
/* ------------------------------------------------------------------------- */

async function loginAdmin() {
  if (!adminPassword) throw new SeedError('BENCH_ADMIN_PASSWORD (or SUPERADMIN_PASSWORD) is required for seeding');
  const data = await gql(G.LOGIN, { username: adminUsername, password: adminPassword }, {
    session: adminSession,
    operation: 'adminLogin',
  });
  const payload = data.login;
  if (payload.errorCode) throw new SeedError(`admin login failed: ${payload.errorCode} ${payload.message || ''}`);
  if (!adminSession.token) throw new SeedError('admin login returned no vendure-auth-token (authOptions.tokenMethod must allow bearer)');
  log('admin login ok', { identifier: payload.identifier });
}

async function selectChannel() {
  const data = await gql(G.CHANNELS, {}, { operation: 'channels' });
  const channels = data.channels?.items || [];
  if (!channels.length) throw new SeedError('Vendure has no channel; bootstrap did not populate the database');
  const wanted = env.CHANNEL_TOKEN ? channels.find((channel) => channel.token === env.CHANNEL_TOKEN) : null;
  const channel = wanted || channels.find((entry) => entry.code === 'bench') || channels[0];
  if (!channelToken) channelToken = channel.token;
  log('channel selected', { code: channel.code, currency: channel.currencyCode });
  return channel;
}

async function paginate(query, key, options = {}, pageSize = 500) {
  const items = [];
  let skip = 0;
  while (true) {
    const data = await gql(query, { options: { ...options, take: pageSize, skip } }, { operation: key });
    const page = data[key];
    items.push(...(page.items || []));
    if (!page || !page.items || page.items.length < pageSize) break;
    skip += pageSize;
  }
  return items;
}

async function ensureTaxCategory() {
  const data = await gql(G.TAX_CATEGORIES, {}, { operation: 'taxCategories' });
  const existing = data.taxCategories.items || [];
  if (existing.length) return (existing.find((entry) => entry.isDefault) || existing[0]).id;
  const created = await gql(G.CREATE_TAX_CATEGORY, {
    input: { name: 'Bench Standard', isDefault: true },
  }, { operation: 'createTaxCategory' });
  return created.createTaxCategory.id;
}

/**
 * Vendure's bootstrap creates a bare default channel without a tax zone, and
 * creating a product variant fails with error.no-active-tax-zone unless the
 * channel has one. Ensure a zone exists, give it an explicit 0% rate for the
 * benchmark tax category, and assign it to the channel for tax and shipping.
 */
async function ensureTaxZone(channel, taxCategoryId) {
  const zoneData = await gql(G.ZONES, {}, { operation: 'zones' });
  const zones = zoneData.zones?.items || [];
  let zone = channel.defaultTaxZone || zones.find((entry) => entry.name === 'Bench Zone') || zones[0];
  if (!zone) {
    const created = await gql(G.CREATE_ZONE, { input: { name: 'Bench Zone' } }, { operation: 'createZone' });
    zone = created.createZone;
    log('tax zone created', { id: zone.id, name: zone.name });
  }

  const rateData = await gql(G.TAX_RATES, {}, { operation: 'taxRates' });
  const rates = rateData.taxRates?.items || [];
  const hasRate = rates.some((rate) => rate.zone?.id === zone.id && rate.category?.id === taxCategoryId);
  if (!hasRate) {
    const created = await gql(G.CREATE_TAX_RATE, {
      input: { name: 'Bench Zero Tax', enabled: true, value: 0, categoryId: taxCategoryId, zoneId: zone.id },
    }, { operation: 'createTaxRate' });
    log('tax rate created', { id: created.createTaxRate.id, value: created.createTaxRate.value });
  }

  const missing = {};
  if (!channel.defaultTaxZone) missing.defaultTaxZoneId = zone.id;
  if (!channel.defaultShippingZone) missing.defaultShippingZoneId = zone.id;
  if (Object.keys(missing).length) {
    const result = await gql(G.UPDATE_CHANNEL, { input: { id: channel.id, ...missing } }, { operation: 'updateChannel' });
    const payload = result.updateChannel;
    if (payload.errorCode) throw new SeedError(`updateChannel: ${payload.errorCode} ${payload.message}`);
    log('channel zones assigned', {
      zone: zone.name,
      defaultTaxZone: payload.defaultTaxZone?.name,
      defaultShippingZone: payload.defaultShippingZone?.name,
    });
  }
  return zone;
}

async function ensureShippingMethod() {
  const data = await gql(G.SHIPPING_METHODS, {}, { operation: 'shippingMethods' });
  if ((data.shippingMethods.items || []).length) return data.shippingMethods.items[0];
  try {
    const handlers = (await gql(G.FULFILLMENT_HANDLERS, {}, { operation: 'fulfillmentHandlers' })).fulfillmentHandlers;
    const created = await gql(G.CREATE_SHIPPING_METHOD, {
      input: {
        code: 'bench-standard',
        fulfillmentHandler: handlers[0].code,
        translations: [{ languageCode: 'en', name: 'Bench Standard', description: 'Flat benchmark shipping' }],
        checker: { code: 'default-shipping-eligibility-checker', arguments: [] },
        calculator: {
          code: 'default-shipping-calculator',
          arguments: [
            { name: 'rate', value: String(shippingPrice) },
            { name: 'taxRate', value: '0' },
          ],
        },
      },
    }, { operation: 'createShippingMethod' });
    log('shipping method created', { code: created.createShippingMethod.code });
    return created.createShippingMethod;
  } catch (error) {
    warn('shipping method creation failed; checkout will use whatever Vendure populate created', { error: error.message });
    return null;
  }
}

async function ensurePaymentMethod() {
  const data = await gql(G.PAYMENT_METHODS, {}, { operation: 'paymentMethods' });
  const existing = (data.paymentMethods.items || []).find((entry) => entry.code === config.paymentMethodCode);
  if (existing) return existing;
  try {
    const created = await gql(G.CREATE_PAYMENT_METHOD, {
      input: {
        code: config.paymentMethodCode,
        enabled: true,
        translations: [{ languageCode: 'en', name: 'Bench Mock Gateway', description: 'Benchmark-only mock gateway' }],
        handler: {
          code: config.paymentMethodCode,
          arguments: [
            { name: 'gatewayUrl', value: config.gatewayUrl || 'http://127.0.0.1:9099' },
            { name: 'webhookSecret', value: config.gatewaySecret || 'mock-gateway-secret' },
          ],
        },
      },
    }, { operation: 'createPaymentMethod' });
    log('payment method created', { code: created.createPaymentMethod.code });
    return created.createPaymentMethod;
  } catch (error) {
    warn('payment method creation failed; pay will report an ineligible-method gap until it exists', { error: error.message });
    return null;
  }
}

async function ensureCollections() {
  const wanted = Math.max(1, Number(dataset.categories));
  const existing = new Map();
  for (const collection of await paginate(G.COLLECTIONS, 'collections', {}, 200)) {
    existing.set(collection.slug, collection);
  }
  const created = [];
  for (let index = 1; index <= wanted; index += 1) {
    const slug = `bench-category-${pad(index, 2)}`;
    if (existing.has(slug)) {
      created.push(existing.get(slug));
      continue;
    }
    const data = await gql(G.CREATE_COLLECTION, {
      input: {
        translations: [{
          languageCode: 'en',
          name: `Bench Category ${pad(index, 2)}`,
          slug,
          description: `Canonical benchmark category ${index}`,
        }],
        filters: [],
      },
    }, { operation: 'createCollection' });
    created.push(data.createCollection);
    existing.set(slug, data.createCollection);
  }
  log('collections ready', { count: created.length });
  return created;
}

function optionSlots(count) {
  const slots = [];
  for (let slot = 1; slot <= count; slot += 1) {
    const code = slot === 1 ? 's' : slot === 2 ? 'l' : `v${slot}`;
    const name = slot === 1 ? 'Small' : slot === 2 ? 'Large' : `Variant ${slot}`;
    slots.push({ slot, code, name });
  }
  return slots;
}

async function seedProducts(collections, taxCategoryId) {
  const wanted = Math.max(1, Number(dataset.products));
  const existing = new Set((await paginate(G.PRODUCTS, 'products', {}, 500)).map((product) => product.slug));
  const variantsPerProduct = Math.max(1, Number(dataset.variantsPerProduct));
  const slots = optionSlots(variantsPerProduct);
  let created = 0;
  let skipped = 0;
  let collectionFailures = 0;

  const indexes = Array.from({ length: wanted }, (_unused, index) => index + 1);
  await pool(indexes, CONCURRENCY, async (index) => {
    const slug = `bench-product-${pad(index, 5)}`;
    if (existing.has(slug)) {
      skipped += 1;
      return;
    }
    const hot = index <= Number(dataset.hotProducts);
    const stock = hot ? Number(dataset.hotStock) : Number(dataset.coldStock);
    const group = await gql(G.CREATE_OPTION_GROUP, {
      input: {
        code: `bench-size-${pad(index, 5)}`,
        translations: [{ languageCode: 'en', name: 'Size' }],
        options: slots.map((entry) => ({
          code: entry.code,
          translations: [{ languageCode: 'en', name: entry.name }],
        })),
      },
    }, { operation: 'createProductOptionGroup' });
    const optionGroup = group.createProductOptionGroup;
    const productData = await gql(G.CREATE_PRODUCT, {
      input: {
        translations: [{
          languageCode: 'en',
          name: `Bench Product ${pad(index, 5)}`,
          slug,
          description: `Canonical benchmark product ${index}`,
        }],
      },
    }, { operation: 'createProduct' });
    const product = productData.createProduct;
    await gql(G.ADD_OPTION_GROUP_TO_PRODUCT, {
      productId: product.id,
      optionGroupId: optionGroup.id,
    }, { operation: 'addOptionGroupToProduct' });
    await gql(G.CREATE_VARIANTS, {
      input: slots.map((entry) => ({
        productId: product.id,
        sku: `bench-product-${pad(index, 5)}-${entry.code}`,
        translations: [{ languageCode: 'en', name: entry.name }],
        optionIds: [optionGroup.options[entry.slot - 1].id],
        price: entry.slot === 1 ? basePrice : entry.slot === 2 ? secondPrice : basePrice,
        stockOnHand: stock,
        taxCategoryId,
        trackInventory: 'INHERIT',
      })),
    }, { operation: 'createProductVariants' });
    const collection = collections[(index - 1) % collections.length];
    try {
      await gql(G.COLLECTION_ADD_PRODUCTS, { collectionId: collection.id, productIds: [product.id] }, {
        operation: 'collectionAddProducts',
      });
    } catch (error) {
      collectionFailures += 1;
      if (collectionFailures <= 3) warn('collectionAddProducts failed', { product: slug, error: error.message });
    }
    created += 1;
    if (created % 100 === 0) log('products seeded', { created, skipped });
  });
  summary.counts.productsCreated = created;
  summary.counts.productsSkipped = skipped;
  summary.counts.collectionAssignFailures = collectionFailures;
  log('products phase done', { created, skipped, collectionFailures });
}

async function seedCustomers() {
  const wanted = Math.max(1, Number(dataset.customers));
  const existing = new Set((await paginate(G.CUSTOMERS, 'customers', {}, 500)).map((customer) => customer.emailAddress));
  let created = 0;
  let skipped = 0;
  await pool(Array.from({ length: wanted }, (_unused, index) => index + 1), CONCURRENCY, async (index) => {
    const email = `bench-customer-${pad(index, 5)}@example.invalid`;
    if (existing.has(email)) {
      skipped += 1;
      return;
    }
    const data = await gql(G.CREATE_CUSTOMER, {
      input: {
        emailAddress: email,
        firstName: 'Bench',
        lastName: `Customer ${pad(index, 5)}`,
        phoneNumber: '9876543210',
      },
      password: customerPassword,
    }, { operation: 'createCustomer' });
    const result = data.createCustomer;
    if (result.errorCode) {
      if (result.errorCode === 'EMAIL_ADDRESS_CONFLICT') {
        skipped += 1;
        return;
      }
      throw new SeedError(`createCustomer: ${result.errorCode} ${result.message}`);
    }
    created += 1;
    if (created % 500 === 0) log('customers seeded', { created, skipped });
  });
  summary.counts.customersCreated = created;
  summary.counts.customersSkipped = skipped;
  log('customers phase done', { created, skipped });
}

async function seedStaff() {
  const rolesData = await gql(G.ROLES, {}, { operation: 'roles' });
  const roles = rolesData.roles.items || [];
  const role = roles.find((entry) => entry.code === 'superadmin') || roles[0];
  if (!role) throw new SeedError('Vendure has no role to assign to staff identities');
  if (!staffPassword) throw new SeedError('BENCH_STAFF_PASSWORD is required to create staff administrators');
  const wanted = Math.max(1, Number(dataset.staffIdentities));
  let created = 0;
  let skipped = 0;
  for (let index = 1; index <= wanted; index += 1) {
    const email = `bench-staff-${pad(index, 4)}@example.invalid`;
    try {
      await gql(G.CREATE_ADMINISTRATOR, {
        input: {
          firstName: 'Bench',
          lastName: `Staff ${pad(index, 4)}`,
          emailAddress: email,
          password: staffPassword,
          roleIds: [role.id],
        },
      }, { operation: 'createAdministrator' });
      created += 1;
    } catch (error) {
      if (/already|duplicate|exists/i.test(error.message)) {
        skipped += 1;
        continue;
      }
      throw error;
    }
  }
  summary.counts.staffCreated = created;
  summary.counts.staffSkipped = skipped;
  log('staff phase done', { created, skipped });
}

function couponPlan() {
  const active = Math.max(0, Number(dataset.coupons));
  const expired = Math.max(0, Number(dataset.expiredCoupons));
  // Canonical scheme (dataset.yaml coupon_scheme):
  //   10 single-use 10% (BENCH-ONCE-01..10)
  //   80 percentage 10% (BENCH-PCT10-01..80)
  //   10 fixed 100 (BENCH-FIXED100-01..10)
  //  2 expired (BENCH-EXPIRED-1..2)
  // Small override counts keep the same proportions, never zero groups.
  const singleUse = active === 0 ? 0 : Math.max(1, Math.min(active, Math.round(active * 0.1)));
  const fixed = active - singleUse === 0 ? 0 : Math.max(1, Math.min(active - singleUse, Math.round(active * 0.1)));
  const percentage = active - singleUse - fixed;
  const plan = [];
  for (let index = 1; index <= singleUse; index += 1) {
    plan.push({
      code: `BENCH-ONCE-${pad(index, 2)}`,
      name: `Bench single-use coupon ${pad(index, 2)}`,
      percentage: true,
      discount: '10',
      usageLimit: 1,
      expired: false,
    });
  }
  for (let index = 1; index <= percentage; index += 1) {
    plan.push({
      code: `BENCH-PCT10-${pad(index, 2)}`,
      name: `Bench percentage coupon ${pad(index, 2)}`,
      percentage: true,
      discount: '10',
      usageLimit: null,
      expired: false,
    });
  }
  for (let index = 1; index <= fixed; index += 1) {
    plan.push({
      code: `BENCH-FIXED100-${pad(index, 2)}`,
      name: `Bench fixed coupon ${pad(index, 2)}`,
      percentage: false,
      discount: '100',
      usageLimit: null,
      expired: false,
    });
  }
  for (let index = 1; index <= expired; index += 1) {
    plan.push({
      code: `BENCH-EXPIRED-${index}`,
      name: `Bench expired coupon ${index}`,
      percentage: index % 2 === 1,
      discount: index % 2 === 1 ? '10' : '50',
      usageLimit: null,
      expired: true,
    });
  }
  return plan;
}

async function seedPromotions() {
  const plan = couponPlan();
  const existing = new Set(
    (await paginate(G.PROMOTIONS, 'promotions', {}, 100))
      .map((promotion) => promotion.couponCode)
      .filter(Boolean),
  );
  let created = 0;
  let skipped = 0;
  for (const coupon of plan) {
    if (existing.has(coupon.code)) {
      skipped += 1;
      continue;
    }
    const data = await gql(G.CREATE_PROMOTION, {
      input: {
        enabled: true,
        translations: [{ languageCode: 'en', name: coupon.name, description: coupon.name }],
        couponCode: coupon.code,
        startsAt: '2020-01-01T00:00:00.000Z',
        endsAt: coupon.expired ? '2020-01-02T00:00:00.000Z' : null,
        usageLimit: coupon.usageLimit,
        perCustomerUsageLimit: null,
        conditions: [],
        actions: [{
          code: coupon.percentage ? 'order_percentage_discount' : 'order_fixed_discount',
          arguments: [{ name: 'discount', value: coupon.discount }],
        }],
      },
    }, { operation: 'createPromotion' });
    const result = data.createPromotion;
    if (result.errorCode) throw new SeedError(`createPromotion: ${result.errorCode} ${result.message}`);
    created += 1;
  }
  summary.counts.promotionsCreated = created;
  summary.counts.promotionsSkipped = skipped;
  summary.counts.couponsActive = plan.filter((entry) => !entry.expired).length;
  summary.counts.couponsExpired = plan.filter((entry) => entry.expired).length;
  log('promotions phase done', { created, skipped });
}

/* ------------------------------------------------------------------------- */
/* SQL phase                                                                 */
/* ------------------------------------------------------------------------- */

function psql(sql) {
  const args = ['-X', '-q', '-A', '-t', '-v', 'ON_ERROR_STOP=1', '-c', sql];
  if (env.BENCH_PSQL_VIA_DOCKER === '1') {
    return execFileSync('docker', [
      'compose', '-f', path.join(ADAPTER_DIR, 'compose.yml'), 'exec', '-T', 'postgres',
      'psql', '-U', env.POSTGRES_USER || 'vendure', '-d', env.POSTGRES_DB || 'vendure', ...args,
    ], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  }
  const url = env.VENDURE_DATABASE_URL || env.DATABASE_URL;
  if (!url) throw new SeedError('VENDURE_DATABASE_URL is required for the SQL phase (or BENCH_PSQL_VIA_DOCKER=1)');
  return execFileSync('psql', [url, ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
}

function psqlJson(sql) {
  const output = psql(sql).trim();
  return output ? JSON.parse(output) : null;
}

function columnsOf(table) {
  return psqlJson(
    `SELECT coalesce(json_agg(x), '[]') FROM (
       SELECT column_name, data_type, is_nullable, column_default, is_identity
       FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = '${table}'
       ORDER BY ordinal_position
     ) x`,
  );
}

function quoted(column) {
  return `"${column}"`;
}

/** Neutral value for an unmapped NOT NULL column, or null (abort). */
function fallbackFor(column) {
  const name = String(column.column_name).toLowerCase();
  const type = String(column.data_type || '').toLowerCase();
  if (name === 'createdat' || name === 'updatedat') return 'now()';
  if (name === 'deletedat') return 'NULL';
  if (type === 'boolean') return 'false';
  if (type === 'jsonb' || type === 'json') return `'{}'`;
  if (/smallint|integer|bigint|numeric|real|double/.test(type)) return '0';
  if (type.includes('timestamp') || type === 'date') return 'now()';
  if (type.includes('character') || type === 'text') return `''`;
  return null;
}

/**
 * Build a parameterised INSERT ... SELECT over generate_series.
 *
 * mapping values are SQL expressions; they may reference `src.g` (the series
 * value) for order rows, or `src.o` for rows derived from existing orders.
 */
function buildInsert({ table, columns, mapping, from, label }) {
  const insertColumns = [];
  const expressions = [];
  const fallbacks = [];
  for (const column of columns) {
    const name = column.column_name;
    const required = column.is_nullable === 'NO' && !column.column_default && column.is_identity !== 'YES';
    if (mapping[name] !== undefined) {
      insertColumns.push(name);
      expressions.push(mapping[name]);
      continue;
    }
    if (!required) continue;
    const fallback = fallbackFor(column);
    if (fallback === null) {
      throw new SeedError(
        `${label}: required column ${table}.${name} (${column.data_type}) has no mapping. ` +
        'Refusing to fabricate a value; add it to the seeder mapping.',
        { column: name, table },
      );
    }
    insertColumns.push(name);
    expressions.push(fallback);
    fallbacks.push(`${table}.${name}=${fallback}`);
  }
  if (fallbacks.length) summary.fallbackColumns[table] = fallbacks;
  return `INSERT INTO ${quoted(table)} (${insertColumns.map(quoted).join(', ')})\nSELECT ${expressions.join(',\n  ')}\n${from}`;
}

function tableExists(table) {
  return psql(`SELECT to_regclass('public.${table}') IS NOT NULL`).trim() === 't';
}

function seedHistoricalOrdersSql() {
  const wanted = Math.max(0, Number(dataset.historicalOrders));
  if (!wanted) {
    log('historical orders skipped (count 0)');
    return;
  }
  if (!tableExists('order') || !tableExists('order_line') || !tableExists('payment')) {
    throw new SeedError('Vendure order/order_line/payment tables are missing; run migrations first');
  }
  const orderColumns = columnsOf('order');
  const lineColumns = columnsOf('order_line');
  const paymentColumns = columnsOf('payment');

  const orderMapping = {
    id: `nextval(pg_get_serial_sequence('"order"', 'id'))`,
    code: `'ORD-2024-' || upper(lpad(to_hex(src.g), 8, '0'))`,
    state: `'OrderCompleted'`,
    active: `false`,
    orderPlacedAt: `now() - interval '30 days'`,
    totalQuantity: `1`,
    subTotal: String(basePrice),
    subTotalWithTax: String(basePrice),
    shipping: String(shippingPrice),
    shippingWithTax: String(shippingPrice),
    total: String(orderTotal),
    totalWithTax: String(orderTotal),
    currencyCode: `'${currency}'`,
    customerId: `(SELECT id FROM customer ORDER BY id LIMIT 1 OFFSET ((src.g - 1) % GREATEST((SELECT count(*) FROM customer), 1)))`,
  };
  const orderInsert = buildInsert({
    table: 'order',
    columns: orderColumns,
    mapping: orderMapping,
    from: `FROM generate_series(1, ${wanted}) AS src(g)
WHERE NOT EXISTS (SELECT 1 FROM "order" o WHERE o.code LIKE 'ORD-2024-%')`,
    label: 'historical orders',
  });

  const lineMapping = {
    id: `nextval(pg_get_serial_sequence('order_line', 'id'))`,
    orderId: `src.o.id`,
    productVariantId: `(SELECT id FROM product_variant ORDER BY id LIMIT 1 OFFSET ((src.o.id) % GREATEST((SELECT count(*) FROM product_variant), 1)))`,
    quantity: `1`,
    listPrice: String(basePrice),
    listPriceIncludesTax: `true`,
    unitPrice: String(basePrice),
    unitPriceWithTax: String(basePrice),
    linePrice: String(basePrice),
    linePriceWithTax: String(basePrice),
  };
  const lineInsert = buildInsert({
    table: 'order_line',
    columns: lineColumns,
    mapping: lineMapping,
    from: `FROM "order" src(o)
WHERE src.o.code LIKE 'ORD-2024-%'
  AND NOT EXISTS (SELECT 1 FROM order_line ol WHERE ol."orderId" = src.o.id)`,
    label: 'historical order lines',
  });

  const paymentMapping = {
    id: `nextval(pg_get_serial_sequence('payment', 'id'))`,
    orderId: `src.o.id`,
    amount: `(src.o."subTotalWithTax" + src.o."shippingWithTax")`,
    state: `'Settled'`,
    method: `'${config.paymentMethodCode}'`,
    transactionId: `'bench_hist_' || src.o.code`,
    metadata: `'{"bench":"historical"}'`,
    errorMessage: `NULL`,
  };
  const paymentInsert = buildInsert({
    table: 'payment',
    columns: paymentColumns,
    mapping: paymentMapping,
    from: `FROM "order" src(o)
WHERE src.o.code LIKE 'ORD-2024-%'
  AND NOT EXISTS (SELECT 1 FROM payment p WHERE p."orderId" = src.o.id)`,
    label: 'historical payments',
  });

  const baseline = `
CREATE TABLE IF NOT EXISTS bench_stock_baseline (
  variant_id integer PRIMARY KEY,
  initial_stock bigint NOT NULL
);
INSERT INTO bench_stock_baseline (variant_id, initial_stock)
SELECT pv.id, COALESCE(SUM(sl."stockOnHand"), 0)::bigint
FROM product_variant pv
LEFT JOIN stock_level sl ON sl."productVariantId" = pv.id
GROUP BY pv.id
ON CONFLICT (variant_id) DO NOTHING;`;

  const sql = ['BEGIN;', orderInsert + ';', lineInsert + ';', paymentInsert + ';', baseline, 'COMMIT;'].join('\n');
  if (dryRun) {
    log('historical order SQL (dry run)', { bytes: Buffer.byteLength(sql) });
    console.log(sql);
    return;
  }
  psql(sql);
  const counts = psqlJson(`SELECT json_build_object(
    'orders', (SELECT count(*) FROM "order" WHERE code LIKE 'ORD-2024-%'),
    'orderLines', (SELECT count(*) FROM order_line ol JOIN "order" o ON o.id = ol."orderId" WHERE o.code LIKE 'ORD-2024-%'),
    'payments', (SELECT count(*) FROM payment p JOIN "order" o ON o.id = p."orderId" WHERE o.code LIKE 'ORD-2024-%'),
    'baselineVariants', (SELECT count(*) FROM bench_stock_baseline)
  )`);
  summary.counts.historical = counts;
  log('historical orders phase done', counts);
}

function databaseCounts() {
  try {
    return psqlJson(`SELECT json_build_object(
      'products', (SELECT count(*) FROM product WHERE "deletedAt" IS NULL),
      'variants', (SELECT count(*) FROM product_variant WHERE "deletedAt" IS NULL),
      'customers', (SELECT count(*) FROM customer WHERE "deletedAt" IS NULL),
      'promotions', (SELECT count(*) FROM promotion WHERE "deletedAt" IS NULL),
      'orders', (SELECT count(*) FROM "order"),
      'shippingMethods', (SELECT count(*) FROM shipping_method)
    )`);
  } catch (error) {
    summary.warnings.push(`database counts unavailable: ${error.message}`);
    return null;
  }
}

/* ------------------------------------------------------------------------- */
/* Main                                                                      */
/* ------------------------------------------------------------------------- */

async function main() {
  log('dataset resolved', { source: datasetSource, seed: dataset.seed, hash: datasetHash.slice(0, 12) });
  log('effective counts', {
    products: dataset.products,
    variantsPerProduct: dataset.variantsPerProduct,
    categories: dataset.categories,
    customers: dataset.customers,
    historicalOrders: dataset.historicalOrders,
    coupons: dataset.coupons,
    expiredCoupons: dataset.expiredCoupons,
  });

  if (dryRun) {
    log('dry run: no API call and no SQL executed');
    summary.phases = { api: 'dry-run', sql: 'dry-run' };
    summary.counts = {
      planned: {
        products: dataset.products,
        variants: dataset.products * dataset.variantsPerProduct,
        categories: dataset.categories,
        customers: dataset.customers,
        staff: dataset.staffIdentities,
        coupons: dataset.coupons + dataset.expiredCoupons,
        historicalOrders: dataset.historicalOrders,
      },
    };
    console.log(JSON.stringify(summary, null, 2));
    return;
  }

  if (scope === 'all' || scope === 'api') {
    await loginAdmin();
    const channel = await selectChannel();
    const taxCategoryId = await ensureTaxCategory();
    await ensureTaxZone(channel, taxCategoryId);
    await ensureShippingMethod();
    await ensurePaymentMethod();
    const collections = await ensureCollections();
    await seedProducts(collections, taxCategoryId);
    await seedCustomers();
    await seedStaff();
    await seedPromotions();
    summary.phases.api = 'done';
  } else {
    log('API phase skipped', { scope });
  }

  if (scope === 'all' || scope === 'sql') {
    seedHistoricalOrdersSql();
    summary.phases.sql = 'done';
  } else {
    log('SQL phase skipped', { scope });
  }

  summary.counts.database = databaseCounts();
  summary.verification = 'static-only';
  fs.writeFileSync(SEED_META_FILE, `${JSON.stringify(summary, null, 2)}\n`, { mode: 0o600 });
  log('seed summary written', { file: SEED_META_FILE, warnings: summary.warnings.length });
}

if (require.main === module) {
  main().catch((error) => {
    console.error(`[seed] FAILED: ${error.message}`);
    if (error.details && Object.keys(error.details).length) console.error(JSON.stringify(error.details, null, 2));
    process.exit(1);
  });
}

module.exports = { buildInsert, fallbackFor, couponPlan, SeedError };
