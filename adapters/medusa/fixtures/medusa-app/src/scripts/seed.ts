/**
 * Canonical benchmark dataset for Medusa.
 *
 * Run with:  npx medusa exec ./src/scripts/seed.ts
 *
 * The logical counts come from the canonical profile in CANONICAL_DATASET
 * (seed 42) and, when BENCH_DATASET_FILE points at commerce-bench/dataset.yaml,
 * from that file (parsed tolerantly as text so both strict YAML and the older
 * Markdown table work); BENCH_* overrides always win. Everything
 * is synthetic and uses the non-routable domain bench.invalid. No email,
 * payment or carrier call leaves the local providers: notifications stay local
 * and checkout uses the benchmark mock-gateway provider when it is registered.
 *
 * Idempotency: the store metadata key `bench_seed_id` records the seed that is
 * loaded. Re-running with the same BENCH_SEED_ID is a no-op unless FORCE_SEED=1.
 * reset.sh restores a pg_dump snapshot; seed --force is the fallback.
 */

import { ExecArgs } from "@medusajs/framework/types"
import {
  ContainerRegistrationKeys,
  Modules,
  ProductStatus,
} from "@medusajs/framework/utils"
import {
  batchLinkProductsToCategoryWorkflow,
  batchLinksWorkflow,
  createApiKeysWorkflow,
  createCustomerAccountWorkflow,
  createInventoryLevelsWorkflow,
  createProductsWorkflow,
  createPromotionsWorkflow,
  createRegionsWorkflow,
  createSalesChannelsWorkflow,
  createShippingOptionsWorkflow,
  createStockLocationsWorkflow,
  linkSalesChannelsToApiKeyWorkflow,
  linkSalesChannelsToStockLocationWorkflow,
  uploadFilesWorkflow,
} from "@medusajs/medusa/core-flows"
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs"
import { createHash } from "node:crypto"

const SEED_ID = process.env.BENCH_SEED_ID || "bench-v1"
// dataset.yaml is the single source of truth for the logical dataset. Compose
// mounts it at /bench/dataset.yaml; BENCH_DATASET_FILE can point elsewhere and
// BENCH_* overrides always win.
const DATASET_FILE =
  process.env.BENCH_DATASET_FILE || process.env.DATASET_FILE || "/bench/dataset.yaml"
const CUSTOMER_PASSWORD = process.env.BENCH_CUSTOMER_PASSWORD || "bench-customer-password"
const RESULT_FILE = process.env.BENCH_SEED_RESULT_FILE || "/app/.bench/seed.json"
const FORCE = process.env.FORCE_SEED === "1"

/* ------------------------------------------------------------------ */
/* Deterministic helpers                                               */
/* ------------------------------------------------------------------ */

function mulberry32(seed: number) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const DEFAULT_DATASET_SEED = 42

// Canonical benchmark dataset (mirrors harness/src/dataset.js CANONICAL_DATASET):
// 2000 products x 5 variants, 50 categories, 5000 customers, 50000 historical
// orders, 102 coupons (100 active + 2 expired), 64 staff identities.
const CANONICAL_DATASET: Record<string, number> = {
  categories: 50,
  products: 2000,
  hotProducts: 200,
  variantsPerProduct: 5,
  coldStock: 1000000,
  hotStock: 100000,
  productImages: 1,
  customers: 5000,
  staffIdentities: 64,
  addressesPerCustomer: 2,
  customerPoolSize: 512,
  productPoolSize: 1000,
  coupons: 102,
  historicalOrders: 50000,
  shippingMethods: 3,
  taxClasses: 2,
  seed: DEFAULT_DATASET_SEED,
}

const DATASET_ENV_KEYS: Record<string, string[]> = {
  products: ["BENCH_PRODUCT_COUNT", "BENCH_PRODUCTS"],
  variantsPerProduct: ["BENCH_VARIANTS_PER_PRODUCT"],
  categories: ["BENCH_CATEGORY_COUNT", "BENCH_CATEGORIES"],
  customers: ["BENCH_CUSTOMER_COUNT", "BENCH_CUSTOMERS"],
  addressesPerCustomer: ["BENCH_ADDRESSES_PER_CUSTOMER"],
  historicalOrders: ["BENCH_HISTORICAL_ORDER_COUNT", "BENCH_HISTORICAL_ORDERS"],
  staffIdentities: ["BENCH_STAFF_POOL_SIZE"],
  hotProducts: ["BENCH_HOT_PRODUCT_COUNT", "BENCH_HOT_PRODUCTS"],
  coupons: ["BENCH_COUPON_COUNT", "BENCH_COUPONS"],
  customerPoolSize: ["BENCH_CUSTOMER_POOL_SIZE"],
  productPoolSize: ["BENCH_PRODUCT_POOL_SIZE"],
  shippingMethods: ["BENCH_SHIPPING_METHOD_COUNT"],
  taxClasses: ["BENCH_TAX_CLASS_COUNT"],
  coldStock: ["BENCH_COLD_STOCK"],
  hotStock: ["BENCH_HOT_STOCK"],
  seed: ["BENCH_SEED", "BENCH_DATASET_SEED", "BENCH_RANDOM_SEED"],
}

function parseDataset(text: string): Record<string, number> {
  const fromFile: Record<string, number> = {}
  const labels: Record<string, string> = {
    Categories: "categories",
    Products: "products",
    "Variants per product": "variantsPerProduct",
    "Stock per cold variant": "coldStock",
    "Hot SKU stock": "hotStock",
    "Product images": "productImages",
    Customers: "customers",
    "Staff/admin identities": "staffIdentities",
    "Staff identities": "staffIdentities",
    "Hot products": "hotProducts",
    "Addresses per customer": "addressesPerCustomer",
    Addresses: "addressesPerCustomer",
    Coupons: "coupons",
    "Historical orders": "historicalOrders",
    "Shipping methods": "shippingMethods",
    "Tax classes/rates": "taxClasses",
    "Tax classes": "taxClasses",
    "Customer pool size": "customerPoolSize",
    "Product pool size": "productPoolSize",
  }
  const lowerLabels: Record<string, string> = {}
  for (const [label, key] of Object.entries(labels)) lowerLabels[label.toLowerCase()] = key
  for (const line of text.split("\n")) {
    const trimmed = line.trim()
    if (trimmed.startsWith("|")) {
      const cells = trimmed.split("|").map((c) => c.trim())
      if (cells.length < 4) continue
      const label = cells[1]
      const key = labels[label] || lowerLabels[String(label || "").toLowerCase()]
      if (!key) continue
      // Cells are prose ("100,000 per variant", "2 per customer"): take the
      // leading number instead of stripping separators from the whole string.
      const match = String(cells[2]).replace(/,/g, "").match(/-?\d+/)
      const n = match ? Number(match[0]) : NaN
      if (Number.isFinite(n)) fromFile[key] = n
      if (key === "products") {
        const hot = String(cells[3] || "").match(/([\d,]+)\s+hot products/i)
        if (hot) fromFile.hotProducts = Number(hot[1].replace(/,/g, ""))
      }
      continue
    }
    const yamlMatch = trimmed.match(/^([A-Za-z_][A-Za-z0-9_]*)\s*:\s*(-?\d[\d,]*)\s*$/)
    if (yamlMatch) {
      const normalized = yamlMatch[1].replace(/([a-z])([A-Z])/g, "$1 $2").replace(/[_-]+/g, " ").toLowerCase()
      const key = lowerLabels[normalized] || lowerLabels[yamlMatch[1].toLowerCase()]
      if (key) fromFile[key] = Number(yamlMatch[2].replace(/,/g, ""))
    }
    const seedLine = trimmed.match(/^seed\s*:\s*(\d+)/i)
    if (seedLine) fromFile.seed = Number(seedLine[1])
  }
  const proseSeed = text.match(/Fixed random seed[^\n]*?(\d{4,})/i)
  if (proseSeed && fromFile.seed === undefined) fromFile.seed = Number(proseSeed[1])

  const overrides: Record<string, number> = {}
  for (const [key, names] of Object.entries(DATASET_ENV_KEYS)) {
    for (const name of names) {
      const raw = process.env[name]
      if (raw === undefined || raw === null || raw === "") continue
      const value = Number(raw)
      if (!Number.isFinite(value) || value < 0) {
        throw new Error(`dataset override ${name} must be a non-negative number, got ${raw}`)
      }
      overrides[key] = Math.trunc(value)
      break
    }
  }
  const counts: Record<string, number> = { ...CANONICAL_DATASET, ...fromFile, ...overrides }
  if (overrides.products !== undefined && overrides.hotProducts === undefined
      && counts.products !== CANONICAL_DATASET.products) {
    counts.hotProducts = Math.min(
      counts.products,
      Math.max(1, Math.round((counts.products * CANONICAL_DATASET.hotProducts) / CANONICAL_DATASET.products)),
    )
  }
  if (counts.products < 1) throw new Error("dataset products must be >= 1")
  if (counts.variantsPerProduct < 1) throw new Error("dataset variantsPerProduct must be >= 1")
  if (counts.hotProducts > counts.products) throw new Error("dataset hotProducts cannot exceed products")
  if (!Number.isFinite(counts.seed)) throw new Error("dataset seed must be a fixed numeric seed")
  const canonical: Record<string, number> = {}
  for (const key of Object.keys(CANONICAL_DATASET)) canonical[key] = counts[key]
  return canonical
}

function datasetHash(dataset: Record<string, number>) {
  return createHash("sha256").update(JSON.stringify(dataset)).digest("hex")
}

// dataset.yaml v2 price/tax/currency: INR, variant slot 1 = 19.99, slot 2 =
// 24.99, further slots = base 19.99; prices include 0% standard tax.
function priceCents(productIndex: number, variantIndex: number) {
  return variantIndex === 1 ? 2499 : 1999
}

function historicalAmountCents(index: number) {
  // base 19.99 + standard shipping 49.00 = 68.99
  return 6899
}

const VARIANT_NAMES = ["Small", "Large"]
const VARIANT_SLOTS = ["s", "l"]
function variantSlot(variantIndex: number) {
  return VARIANT_SLOTS[variantIndex] || `v${variantIndex + 1}`
}
function variantSizeLabels(count: number) {
  return Array.from({ length: count }, (_, i) => VARIANT_NAMES[i] || `Variant ${i + 1}`)
}
function pad5(value: number) {
  return String(value).padStart(5, "0")
}

async function inBatches<T>(items: T[], size: number, fn: (batch: T[], index: number) => Promise<void>) {
  for (let i = 0; i < items.length; i += size) {
    await fn(items.slice(i, i + size), i / size)
  }
}

async function withConcurrency<T>(items: T[], concurrency: number, fn: (item: T, index: number) => Promise<void>) {
  let next = 0
  const workers = Array.from({ length: concurrency }, async () => {
    while (next < items.length) {
      const index = next++
      await fn(items[index], index)
    }
  })
  await Promise.all(workers)
}

/* ------------------------------------------------------------------ */
/* Main                                                               */
/* ------------------------------------------------------------------ */

export default async function seed({ container }: ExecArgs) {
  const logger = container.resolve(ContainerRegistrationKeys.LOGGER)
  const query = container.resolve(ContainerRegistrationKeys.QUERY)
  const storeModule = container.resolve(Modules.STORE)
  const regionModule = container.resolve(Modules.REGION)
  const salesChannelModule = container.resolve(Modules.SALES_CHANNEL)
  const stockLocationModule = container.resolve(Modules.STOCK_LOCATION)
  const fulfillmentModule = container.resolve(Modules.FULFILLMENT)
  const productModule = container.resolve(Modules.PRODUCT)
  const customerModule = container.resolve(Modules.CUSTOMER)
  const promotionModule = container.resolve(Modules.PROMOTION)
  const authModule = container.resolve(Modules.AUTH)
  const apiKeyModule = container.resolve(Modules.API_KEY)
  const orderModule = container.resolve(Modules.ORDER)
  const inventoryModule = container.resolve(Modules.INVENTORY)
  const paymentModule = container.resolve(Modules.PAYMENT)

  // Prefer the benchmark mock-gateway provider when it is registered; the
  // provider id is pp_<identifier>_<config id>. An explicit env value wins.
  const resolvePaymentProviderId = async () => {
    if (process.env.BENCH_PAYMENT_PROVIDER) return process.env.BENCH_PAYMENT_PROVIDER
    const providers = await paymentModule.listPaymentProviders({})
    const gateway = providers.find((provider: any) => String(provider.id).includes("mock-gateway"))
    return gateway?.id || "pp_system_default"
  }
  const paymentProviderId = await resolvePaymentProviderId()

  const collectHandles = async () => {
    const [product] = await productModule.listProducts({ handle: ["bench-product-00001"] }, { take: 1 })
    const [order] = await orderModule.listOrders({}, { take: 1 })
    const addressEmail = process.env.BENCH_CUSTOMER_HANDLE_EMAIL || "bench-customer-00001@example.invalid"
    let [customer] = await customerModule.listCustomers(
      { email: addressEmail },
      { take: 1, relations: ["addresses"] },
    )
    if (!customer) {
      // Existing snapshots seeded before the canonical email pattern used
      // customer0@bench.invalid; pick the first login-capable customer by
      // email so the handle belongs to the VU-1 pool identity (handles.sh uses
      // ORDER BY email too).
      const candidates = await customerModule.listCustomers(
        { has_account: true },
        { take: 100, relations: ["addresses"] } as any,
      )
      customer = candidates
        .filter((row: any) => row?.email)
        .sort((a: any, b: any) => String(a.email).localeCompare(String(b.email)))[0]
    }
    const [shipping] = await fulfillmentModule.listShippingOptions({ name: "Bench Standard" }, { take: 1 })
    const address = customer?.addresses?.[0]
    return {
      // Canonical bench-product-00001 is the first logical product (1-based).
      product: { handle: product?.id, id: product?.id, slug: "bench-product-00001" },
      hotProduct: { handle: product?.id, id: product?.id, slug: "bench-product-00001" },
      order: { handle: order?.id, id: order?.id, displayId: order?.display_id },
      address: {
        handle: address?.id,
        id: address?.id,
        // The Store API cart update wants address fields, not a customer
        // address id. Guest checkout has no session to look them up later.
        ...(address ? {
          address: {
            first_name: address.first_name,
            last_name: address.last_name,
            address_1: address.address_1,
            address_2: address.address_2,
            city: address.city,
            country_code: address.country_code,
            province: address.province,
            postal_code: address.postal_code,
            phone: address.phone,
          },
        } : {}),
      },
      shippingMethod: { handle: shipping?.id, id: shipping?.id, name: shipping?.name },
      // Canonical codes first; the legacy alias handles stay descriptive and
      // are resolved to these codes by adapter.js.
      coupon: { handle: "BENCH-ONCE-01", legacy_alias: "BENCH-ONCE" },
      couponPercent: { handle: "BENCH-PCT10-01", legacy_alias: "BENCH-PCT10" },
    }
  }

  if (!existsSync(DATASET_FILE)) {
    throw new Error(`canonical dataset file not found: ${DATASET_FILE} (mount dataset.yaml or set BENCH_DATASET_FILE)`)
  }
  const datasetText = readFileSync(DATASET_FILE, "utf8")
  const ds = parseDataset(datasetText)
  const dsHash = datasetHash(ds)
  const dsSpecHash = createHash("sha256").update(datasetText).digest("hex")
  const rand = mulberry32(ds.seed)
  logger.info(`[bench-seed] parsed dataset: ${JSON.stringify(ds)} seed=${ds.seed} hash=${dsHash} spec=${dsSpecHash}`)

  const regionName = process.env.BENCH_REGION_NAME || "Bench Region"
  const channelName = process.env.BENCH_SALES_CHANNEL || "Bench Channel"
  const locationName = process.env.BENCH_STOCK_LOCATION || "Bench Warehouse"

  const [store] = await storeModule.listStores()
  if (store?.metadata?.bench_seed_id === SEED_ID && !FORCE) {
    logger.info(`[bench-seed] seed ${SEED_ID} already loaded; skipping (FORCE_SEED=1 to reload)`)
    const [savedRegion] = await regionModule.listRegions({ name: regionName })
    const [savedChannel] = await salesChannelModule.listSalesChannels({ name: channelName })
    const [savedLocation] = await stockLocationModule.listStockLocations({ name: locationName })
    const [savedKey] = await apiKeyModule.listApiKeys({ title: "Bench Storefront" })
    await writeResult(container, {
      skipped: true,
      seed_id: SEED_ID,
      publishable_key: savedKey?.token,
      region_id: savedRegion?.id,
      sales_channel_id: savedChannel?.id,
      stock_location_id: savedLocation?.id,
      payment_provider_id: paymentProviderId,
      dataset: ds,
      dataset_hash: dsHash,
      dataset_spec_hash: dsSpecHash,
      seed: ds.seed,
      counts: ds,
      handles: await collectHandles(),
    })
    return
  }

  /* --- store configuration ---------------------------------------- */

  let [region] = await regionModule.listRegions({ name: regionName })
  if (!region) {
    const { result } = await createRegionsWorkflow(container).run({
      input: {
        regions: [
          {
            name: regionName,
            currency_code: "inr",
            countries: ["in"],
            payment_providers: [paymentProviderId],
          },
        ],
      },
    })
    region = result[0]
  }

  let [salesChannel] = await salesChannelModule.listSalesChannels({ name: channelName })
  if (!salesChannel) {
    const { result } = await createSalesChannelsWorkflow(container).run({
      input: { salesChannelsData: [{ name: channelName }] },
    })
    salesChannel = result[0]
  }

  let [stockLocation] = await stockLocationModule.listStockLocations({ name: locationName })
  if (!stockLocation) {
    const { result } = await createStockLocationsWorkflow(container).run({
      input: {
        locations: [
          {
            name: locationName,
            address: {
              address_1: "1 Bench Street",
              city: "Mumbai",
              country_code: "in",
              postal_code: "400001",
            },
          },
        ],
      },
    })
    stockLocation = result[0]
  }

  // Inventory is only sellable when the sales channel and the stock location
  // are linked; without it cart line additions fail with
  // "Sales channel ... is not associated with any stock location".
  const { data: locationChannels } = await query.graph({
    entity: "stock_location",
    fields: ["id", "sales_channels.id"],
    filters: { id: stockLocation.id },
  })
  const hasSalesChannel = (locationChannels?.[0]?.sales_channels || [])
    .some((channel: any) => channel.id === salesChannel.id)
  if (!hasSalesChannel) {
    await linkSalesChannelsToStockLocationWorkflow(container).run({
      input: { id: stockLocation.id, add: [salesChannel.id] },
    })
  }

  // A stock location only serves providers linked to it. The default manual
  // provider is required before a shipping option can reference it.
  const { data: locationProviders } = await query.graph({
    entity: "stock_location",
    fields: ["id", "fulfillment_providers.id"],
    filters: { id: stockLocation.id },
  })
  const hasManualProvider = (locationProviders?.[0]?.fulfillment_providers || [])
    .some((provider: any) => provider.id === "manual_manual")
  if (!hasManualProvider) {
    await batchLinksWorkflow(container).run({
      input: {
        create: [
          {
            [Modules.STOCK_LOCATION]: { stock_location_id: stockLocation.id },
            [Modules.FULFILLMENT]: { fulfillment_provider_id: "manual_manual" },
          },
        ],
      },
    })
  }

  let [shippingProfile] = await fulfillmentModule.listShippingProfiles({ type: "default" })
  if (!shippingProfile) {
    const profiles = await fulfillmentModule.createShippingProfiles([{ name: "Default Shipping Profile", type: "default" }])
    shippingProfile = profiles[0]
  }

  let [fulfillmentSet] = await fulfillmentModule.listFulfillmentSets({ name: "Bench Fulfillment" })
  if (!fulfillmentSet) {
    const sets = await fulfillmentModule.createFulfillmentSets([
      {
        name: "Bench Fulfillment",
        type: "shipping",
        service_zones: [
          {
            name: "Bench US",
            geo_zones: [{ type: "country", country_code: "in" }],
          },
        ],
      },
    ])
    fulfillmentSet = sets[0]
  }

  // A fulfillment set is only reachable through a stock location that is
  // linked to it; shipping-option validation walks
  // service_zone -> fulfillment_set -> locations.
  const { data: locationSets } = await query.graph({
    entity: "stock_location",
    fields: ["id", "fulfillment_sets.id"],
    filters: { id: stockLocation.id },
  })
  const hasFulfillmentSet = (locationSets?.[0]?.fulfillment_sets || [])
    .some((set: any) => set.id === fulfillmentSet.id)
  if (!hasFulfillmentSet) {
    const remoteLink = container.resolve(ContainerRegistrationKeys.LINK)
    await remoteLink.create([
      {
        [Modules.STOCK_LOCATION]: { stock_location_id: stockLocation.id },
        [Modules.FULFILLMENT]: { fulfillment_set_id: fulfillmentSet.id },
      },
    ])
  }

  const { data: serviceZones } = await query.graph({
    entity: "service_zone",
    fields: ["id"],
    filters: { fulfillment_set_id: fulfillmentSet.id },
  })
  const serviceZoneId = serviceZones?.[0]?.id
  if (!serviceZoneId) throw new Error("fulfillment set has no service zone")

  const shippingOptionIds: string[] = []
  const shippingNames = ["Bench Standard", "Bench Express", "Bench Economy"]
  const shippingCodes = ["bench-standard", "bench-express", "bench-economy"]
  // dataset.yaml v2 shipping_rule: INR 49.00 / 149.00 / 29.00.
  const shippingPrices = [4900, 14900, 2900]
  for (let i = 0; i < ds.shippingMethods; i++) {
    const name = shippingNames[i % shippingNames.length]
    let [option] = await fulfillmentModule.listShippingOptions({ name })
    if (!option) {
      const { result } = await createShippingOptionsWorkflow(container).run({
        // The 2.24 workflow takes the shipping option array directly.
        input: [
          {
            name,
            price_type: "flat",
            service_zone_id: serviceZoneId,
            shipping_profile_id: shippingProfile.id,
            // Registered provider id in the fulfillment_provider table.
            provider_id: "manual_manual",
            type: { label: name, description: `${name} synthetic shipping`, code: shippingCodes[i % shippingCodes.length] },
            prices: [{ currency_code: "inr", amount: shippingPrices[i % shippingPrices.length] }],
          },
        ] as any,
      })
      option = result[0]
    }
    shippingOptionIds.push(option.id)
  }

  /* --- categories -------------------------------------------------- */

  const existingCategories = await productModule.listProductCategories({}, { take: 1 })
  if (existingCategories.length === 0) {
    // 3-level tree whose node count equals the canonical category count. For
    // the canonical 50 this is 2 top / 6 mid / 42 leaf.
    const total = Math.max(1, ds.categories)
    const topCount = total >= 10 ? 2 : Math.min(2, total)
    const midCount = total >= 8 ? 6 : Math.max(0, Math.min(6, total - topCount))
    const leafCount = Math.max(0, total - topCount - midCount)
    const top = await productModule.createProductCategories(
      Array.from({ length: topCount }, (_, i) => ({
        // dataset.yaml deterministic_ids.category_name: Bench Category NN.
        name: `Bench Category ${String(i + 1).padStart(2, "0")}`,
        handle: `bench-category-${i}`,
        is_active: true,
        is_internal: false,
        rank: i,
      }))
    )
    const mid = midCount > 0 ? await productModule.createProductCategories(
      Array.from({ length: midCount }, (_, i) => ({
        name: `Bench Category ${String(topCount + i + 1).padStart(2, "0")}`,
        handle: `bench-subcategory-${i}`,
        is_active: true,
        is_internal: false,
        rank: i,
        parent_category_id: top[i % top.length].id,
      }))
    ) : []
    if (leafCount > 0) {
      await productModule.createProductCategories(
        Array.from({ length: leafCount }, (_, i) => ({
          name: `Bench Category ${String(topCount + midCount + i + 1).padStart(2, "0")}`,
          handle: `bench-leaf-${i}`,
          is_active: true,
          is_internal: false,
          rank: i,
          parent_category_id: (mid.length ? mid : top)[i % (mid.length || top.length)].id,
        }))
      )
    }
  }

  /* --- products + variants + inventory ----------------------------- */

  const existingProducts = await productModule.listProducts({}, { take: 1 })
  const variants: { id: string; sku: string; productId: string }[] = []

  if (existingProducts.length === 0) {
    /* One canonical image shared by every platform (media/bench-product.png).
       Upload it through Medusa's file module so the URL is served by the API. */
    const mediaFile = process.env.BENCH_MEDIA_FILE || "/bench/media/bench-product.png"
    if (!existsSync(mediaFile)) throw new Error(`canonical media file not found: ${mediaFile}`)
    const { result: uploadedMedia } = await uploadFilesWorkflow(container).run({
      input: {
        files: [
          {
            filename: "bench-product.png",
            mimeType: "image/png",
            content: readFileSync(mediaFile).toString("base64"),
            access: "public",
          },
        ],
      },
    })
    const productMediaUrl = uploadedMedia?.[0]?.url
    if (!productMediaUrl) throw new Error("file module did not return a product image URL")

    const productIds: string[] = []
    const sizes = variantSizeLabels(ds.variantsPerProduct)
    await inBatches(Array.from({ length: ds.products }, (_, i) => i), 100, async (batch) => {
      const { result } = await createProductsWorkflow(container).run({
        input: {
          products: batch.map((i) => ({
            title: `Bench Product ${pad5(i + 1)}`,
            handle: `bench-product-${pad5(i + 1)}`,
            status: ProductStatus.PUBLISHED,
            description: `Synthetic benchmark product ${i}`,
            shipping_profile_id: shippingProfile.id,
            thumbnail: productMediaUrl,
            images: [{ url: productMediaUrl }],
            sales_channels: [{ id: salesChannel.id }],
            options: [{ title: "Size", values: sizes }],
            metadata: { bench_id: `product-${i}`, bench_hot: i < ds.hotProducts },
            variants: sizes.map((size, v) => ({
              title: size,
              sku: `bench-product-${pad5(i + 1)}-${variantSlot(v)}`,
              manage_inventory: true,
              allow_backorder: false,
              options: { Size: size },
              prices: [{ currency_code: "inr", amount: priceCents(i, v) }],
              metadata: { bench_id: `variant-${i}-${v}`, bench_hot: i < ds.hotProducts },
            })),
          })),
        },
      })
      for (const product of result) {
        productIds.push(product.id)
        for (const variant of product.variants || []) {
          variants.push({ id: variant.id, sku: variant.sku, productId: product.id })
        }
      }
      logger.info(`[bench-seed] products ${productIds.length}/${ds.products}`)
    })

  } else {
    const { data } = await query.graph({
      entity: "variant",
      fields: ["id", "sku", "product_id"],
      filters: { product: { handle: Array.from({ length: ds.products }, (_, i) => `bench-product-${pad5(i + 1)}`) } },
      pagination: { take: ds.products * ds.variantsPerProduct },
    })
    for (const v of data) variants.push({ id: v.id, sku: v.sku, productId: v.product_id })
  }

  // Resolve the auto-created inventory items and stock the location. This runs
  // for both a fresh and an existing catalog so a partially seeded database is
  // repaired instead of silently keeping zero stock.
  const inventoryRows: { variant_id: string; sku: string; inventory_item_id: string }[] = []
  await inBatches(variants.map((v) => v.id), 500, async (ids) => {
    const { data } = await query.graph({
      entity: "variant",
      fields: ["id", "sku", "inventory_items.inventory_item_id"],
      filters: { id: ids },
    })
    for (const v of data) {
      for (const ii of v.inventory_items || []) {
        inventoryRows.push({ variant_id: v.id, sku: v.sku, inventory_item_id: ii.inventory_item_id })
      }
    }
  })

  const existingLevels = await inventoryModule.listInventoryLevels(
    { location_id: stockLocation.id },
    { select: ["id", "inventory_item_id", "stocked_quantity"] }
  )
  const levelByItem = new Map(existingLevels.map((level: any) => [level.inventory_item_id, level]))
  const expectedStock = (sku: string) => {
    const productIndex = Number((sku || "").split("-")[1])
    // 1-based product index: products 1..hotProducts are hot.
    const hot = Number.isFinite(productIndex) && productIndex >= 1 && productIndex <= ds.hotProducts
    return hot ? ds.hotStock : ds.coldStock
  }
  const levels: any[] = []
  const updates: any[] = []
  for (const row of inventoryRows) {
    const expected = expectedStock(row.sku)
    const existing: any = levelByItem.get(row.inventory_item_id)
    if (!existing) {
      levels.push({ inventory_item_id: row.inventory_item_id, location_id: stockLocation.id, stocked_quantity: expected })
    } else if (Number(existing.stocked_quantity) !== expected) {
      updates.push({
        id: existing.id,
        inventory_item_id: existing.inventory_item_id,
        location_id: stockLocation.id,
        stocked_quantity: expected,
      })
    }
  }

  await inBatches(levels, 500, async (batch) => {
    await createInventoryLevelsWorkflow(container).run({ input: { inventory_levels: batch } })
  })
  await inBatches(updates, 500, async (batch) => {
    await inventoryModule.updateInventoryLevels(batch)
  })
  logger.info(`[bench-seed] inventory levels ${levels.length} new, ${updates.length} restocked, ${levelByItem.size} existing`)

  /* --- customers (login-capable) ----------------------------------- */

  const existingCustomers = await customerModule.listCustomers({}, { take: 1 })
  if (existingCustomers.length === 0) {
    await withConcurrency(Array.from({ length: ds.customers }, (_, i) => i), 10, async (i) => {
      // Same synthetic customer identity pattern as the Saleor seeder.
      const email = `bench-customer-${pad5(i + 1)}@example.invalid`
      const auth = await authModule.register("emailpass", {
        url: process.env.BENCH_PUBLIC_URL || "http://medusa-api:9000",
        headers: {},
        query: {},
        protocol: "http",
        body: { email, password: CUSTOMER_PASSWORD },
      } as any)
      const authIdentityId = auth?.authIdentity?.id
      if (!authIdentityId) throw new Error(`auth register failed for ${email}: ${JSON.stringify(auth)}`)
      await createCustomerAccountWorkflow(container).run({
        input: {
          authIdentityId,
          customerData: {
            email,
            first_name: `Bench`,
            last_name: `Customer ${pad5(i + 1)}`,
            has_account: true,
            metadata: { bench_id: `customer-${i}` },
            addresses: Array.from({ length: ds.addressesPerCustomer }, (_, a) => ({
              address_name: `Bench ${i}-${a}`,
              is_default_shipping: a === 0,
              is_default_billing: a === 0,
              first_name: "Bench",
              last_name: `Customer ${pad5(i + 1)}`,
              address_1: `${pad5(i + 1)} Bench Street`,
              address_2: a === 0 ? "" : `Apt ${a + 1}`,
              city: "Mumbai",
              country_code: "in",
              province: "Maharashtra",
              postal_code: "400001",
              phone: "9876543210",
            })),
          },
        },
      })
      if (i % 500 === 0) logger.info(`[bench-seed] customers ${i}/${ds.customers}`)
    })
  }

  /* --- promotions -------------------------------------------------- */

  // Canonical coupon set: 100 active (10 single-use BENCH-ONCE-01..10,
  // 80 percentage BENCH-PCT10-01..80, 10 fixed BENCH-FIXED100-01..10) plus
  // 2 expired (BENCH-EXPIRED-1/2). The legacy alias handles BENCH-ONCE,
  // BENCH-PCT10 and BENCH-FIXED100 resolve to the first code of each group in
  // adapter.js; no extra promotion rows are created for them.
  const couponDefs: any[] = []
  const couponComposition = (total: number) => {
    if (total >= 102) return { single: 10, percentage: 80, fixed: 10, expired: 2 }
    const expired = Math.min(2, Math.max(0, total - 3))
    const active = Math.max(3, total - expired)
    const single = Math.max(1, Math.round(active / 10))
    const fixed = Math.max(1, Math.round(active / 10))
    return { single, percentage: Math.max(1, active - single - fixed), fixed, expired }
  }
  const composition = couponComposition(Number(ds.coupons))
  for (let i = 1; i <= composition.single; i += 1) {
    couponDefs.push({ code: `BENCH-ONCE-${String(i).padStart(2, "0")}`, limit: 1, value: 10, status: "active", meta: { bench_kind: "single_use" } })
  }
  for (let i = 1; i <= composition.percentage; i += 1) {
    couponDefs.push({ code: `BENCH-PCT10-${String(i).padStart(2, "0")}`, limit: null, value: 10, status: "active", meta: { bench_kind: "percentage" } })
  }
  for (let i = 1; i <= composition.fixed; i += 1) {
    couponDefs.push({ code: `BENCH-FIXED100-${String(i).padStart(2, "0")}`, limit: null, value: 10000, status: "active", type: "fixed", meta: { bench_kind: "fixed" } })
  }
  for (let i = 1; i <= composition.expired; i += 1) {
    const isFixed = i % 2 === 0
    couponDefs.push({
      code: `BENCH-EXPIRED-${i}`,
      limit: null,
      value: isFixed ? 5000 : 10,
      status: "inactive",
      type: isFixed ? "fixed" : undefined,
      meta: { bench_kind: isFixed ? "expired_fixed" : "expired_percentage" },
    })
  }
  const promotionCodes = couponDefs.map((d) => d.code)
  const existingPromotions = await promotionModule.listPromotions(
    { code: promotionCodes },
    { take: promotionCodes.length },
  )
  const existingCodes = new Set(existingPromotions.map((p: any) => p.code))
  const missing = couponDefs.filter((d) => !existingCodes.has(d.code))
  if (missing.length) {
    await createPromotionsWorkflow(container).run({
      input: {
        promotionsData: missing.map((d) => ({
          code: d.code,
          type: "standard",
          status: d.status,
          is_automatic: false,
          limit: d.limit,
          metadata: d.meta,
          application_method: {
            type: d.type === "fixed" ? "fixed" : "percentage",
            target_type: "order",
            allocation: "across",
            value: d.value,
            currency_code: "inr",
          },
        })) as any,
      },
    })
  }
  logger.info(`[bench-seed] promotions ${missing.length} created, ${existingCodes.size} already existed`)

  /* --- historical orders (read fixtures) --------------------------- */

  const existingOrders = await orderModule.listOrders({}, { take: 1 })
  if (existingOrders.length === 0) {
    const customerList = (await customerModule.listCustomers({}, { take: ds.customers, select: ["id", "email"] }))
      .slice()
      .sort((a: any, b: any) => String(a.email).localeCompare(String(b.email)))
    const { data: variantRows } = await query.graph({
      entity: "variant",
      fields: ["id", "title", "product_id"],
      pagination: { take: ds.variantsPerProduct * ds.products },
    })
    // dataset.yaml historical_order_rule: product index = ((order-1) mod
    // products)+1, first variant (Small). Order the products by their 1-based
    // handle and pick each product's first variant.
    const orderedProducts = (await productModule.listProducts({}, {
      take: ds.products,
      select: ["id", "handle"],
    } as any))
      .slice()
      .sort((a: any, b: any) => String(a.handle).localeCompare(String(b.handle)))
    const firstVariantByProduct = new Map<string, string>()
    for (const row of variantRows) {
      if (!firstVariantByProduct.has(row.product_id)) firstVariantByProduct.set(row.product_id, row.id)
    }
    const firstVariants = orderedProducts
      .map((product: any) => ({ productId: product.id, variantId: firstVariantByProduct.get(product.id) }))
      .filter((entry: any) => entry.variantId)
    if (!firstVariants.length) throw new Error("cannot seed historical orders without a first variant per product")

    await inBatches(Array.from({ length: ds.historicalOrders }, (_, i) => i), 100, async (batch) => {
      await orderModule.createOrders(
        batch.map((i) => {
          const customer = customerList[i % customerList.length]
          const variantEntry = firstVariants[i % firstVariants.length]
          const variant = { id: variantEntry.variantId, product_id: variantEntry.productId, title: `Small` }
          const amount = priceCents(i, 0)
          return {
            region_id: region.id,
            customer_id: customer.id,
            sales_channel_id: salesChannel.id,
            email: customer.email,
            currency_code: "inr",
            // Canonical historical order fixture (dataset.yaml v2): one line
            // item qty 1 at 19.99 INR, order total 68.99 (incl 49.00 standard
            // shipping), completed/delivered state. No payment/capture rows are
            // seeded here (declared normalisation gap in PARITY.md).
            status: "completed",
            metadata: { bench_historical: true, bench_order_index: i },
            items: [
              {
                title: variant.title || `Bench item ${i}`,
                variant_id: variant.id,
                product_id: variant.product_id,
                quantity: 1,
                unit_price: priceCents(i, 0),
                is_tax_inclusive: false,
                requires_shipping: true,
                subtotal: amount,
                total: amount,
                tax_total: 0,
                original_total: amount,
                original_subtotal: amount,
                original_tax_total: 0,
                discount_total: 0,
                raw_unit_price: { value: `${amount}`, currency_code: "inr" },
                raw_total: { value: `${amount}`, currency_code: "inr" },
                raw_subtotal: { value: `${amount}`, currency_code: "inr" },
                raw_tax_total: { value: "0", currency_code: "inr" },
                raw_original_total: { value: `${amount}`, currency_code: "inr" },
                raw_original_subtotal: { value: `${amount}`, currency_code: "inr" },
                raw_original_tax_total: { value: "0", currency_code: "inr" },
                raw_discount_total: { value: "0", currency_code: "inr" },
              },
            ],
            summary: {
              // Line total is 19.99; order total includes 49.00 standard shipping = 68.99.
              total: historicalAmountCents(i),
              subtotal: amount,
              tax_total: 0,
              original_total: historicalAmountCents(i),
              original_subtotal: amount,
              original_tax_total: 0,
              discount_total: 0,
            },
          } as any
        })
      )
      logger.info(`[bench-seed] historical orders ${Math.min(batch[batch.length - 1] + 1, ds.historicalOrders)}`)
    })
  }

  /* --- product <-> category links ---------------------------------- */

  // The canonical dataset has 50 categories and 2,000 products, but the
  // product creation workflow does not assign categories. Fill
  // product_category_product deterministically and evenly: product index
  // modulo category count, with both sides ordered by (tree level, numeric
  // handle suffix) / numeric suffix. 2,000 / 50 = 40 products per category.
  // Idempotent: existing links are read first, so a re-run only adds what is
  // missing.
  {
    const levelOf = (handle: string) =>
      handle.startsWith("bench-category-") ? 0 : handle.startsWith("bench-subcategory-") ? 1 : 2
    const suffixOf = (handle: string) => Number((handle.match(/(\d+)$/) || [])[1] || 0)
    const categories = (await productModule.listProductCategories({}, { take: 100 }))
      .slice()
      .sort((a: any, b: any) => levelOf(a.handle) - levelOf(b.handle) || suffixOf(a.handle) - suffixOf(b.handle))
    const products = (await productModule.listProducts({}, {
      select: ["id", "handle"],
      relations: ["categories"],
      take: ds.products,
    } as any))
      .slice()
      .sort((a: any, b: any) => suffixOf(a.handle) - suffixOf(b.handle))
    const count = categories.length || 1
    const already = new Map<string, Set<string>>()
    for (const product of products) {
      for (const category of (product as any).categories || []) {
        if (!already.has(category.id)) already.set(category.id, new Set())
        already.get(category.id)!.add(product.id)
      }
    }
    let linked = 0
    for (let index = 0; index < categories.length; index += 1) {
      const category: any = categories[index]
      const known = already.get(category.id) || new Set<string>()
      const add = products
        .filter((_: any, productIndex: number) => productIndex % count === index)
        .map((product: any) => product.id)
        .filter((id: string) => !known.has(id))
      if (!add.length) continue
      await inBatches(add, 100, async (batch) => {
        await batchLinkProductsToCategoryWorkflow(container).run({
          input: { id: category.id, add: batch },
        })
      })
      linked += add.length
      logger.info(`[bench-seed] category ${category.handle}: linked ${add.length}`)
    }
    logger.info(`[bench-seed] product-category links: ${linked} new`)
  }

  /* --- publishable key --------------------------------------------- */

  let [apiKey] = await apiKeyModule.listApiKeys({ title: "Bench Storefront" })
  if (!apiKey) {
    const { result } = await createApiKeysWorkflow(container).run({
      input: { api_keys: [{ title: "Bench Storefront", type: "publishable", created_by: "" }] },
    })
    apiKey = result[0]
    await linkSalesChannelsToApiKeyWorkflow(container).run({
      input: { id: apiKey.id, add: [salesChannel.id] },
    })
  }

  await storeModule.updateStores(store.id, { metadata: { ...(store.metadata || {}), bench_seed_id: SEED_ID } })

  const result = {
    seed_id: SEED_ID,
    publishable_key: apiKey.token,
    region_id: region.id,
    sales_channel_id: salesChannel.id,
    stock_location_id: stockLocation.id,
    shipping_option_ids: shippingOptionIds,
    payment_provider_id: paymentProviderId,
    dataset: ds,
    dataset_hash: dsHash,
    dataset_spec_hash: dsSpecHash,
    seed: ds.seed,
    counts: ds,
    media_uploaded_once: true,
    handles: await collectHandles(),
  }
  await writeResult(container, result)
  logger.info(`[bench-seed] done: ${JSON.stringify({ ...result, publishable_key: "redacted" })}`)
}

async function writeResult(container: any, result: any) {
  const logger = container.resolve(ContainerRegistrationKeys.LOGGER)
  const dir = RESULT_FILE.includes("/") ? RESULT_FILE.slice(0, RESULT_FILE.lastIndexOf("/")) : "."
  mkdirSync(dir, { recursive: true })
  writeFileSync(RESULT_FILE, JSON.stringify(result, null, 2))
  // Human-readable summary stays redacted; the machine marker is a plain
  // stdout line (not a JSON log message) so seed.sh can parse it verbatim.
  const redacted = { ...result, ...(result.publishable_key ? { publishable_key: "redacted" } : {}) }
  logger.info(`[bench-seed] result ${JSON.stringify(redacted)}`)
  process.stdout.write(`BENCH_SEED_RESULT=${JSON.stringify(result)}\n`)
}
