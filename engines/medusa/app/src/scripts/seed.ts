/**
 * Load the canonical dataset into Medusa 2.24 through Medusa's own workflows and module services (no SQL).
 * Run: medusa exec ./src/scripts/seed.ts   with DATASET=/bench-data/<file>.json, ADMIN_EMAIL, ADMIN_PASSWORD.
 * Prints one JSON line at the end: {publishable_key, region_id, sales_channel_id, location_id, shipping_option_id}.
 */
import { readFileSync } from "node:fs"
import type { ExecArgs } from "@medusajs/framework/types"
import { ContainerRegistrationKeys, Modules, ProductStatus } from "@medusajs/framework/utils"
import {
  createApiKeysWorkflow, createInventoryLevelsWorkflow, createProductCategoriesWorkflow, createProductsWorkflow,
  createPromotionsWorkflow, createRegionsWorkflow, createShippingOptionsWorkflow, createShippingProfilesWorkflow,
  createStockLocationsWorkflow, createTaxRegionsWorkflow, linkSalesChannelsToApiKeyWorkflow,
  linkSalesChannelsToStockLocationWorkflow, updateStoresWorkflow, createCampaignsWorkflow,
} from "@medusajs/medusa/core-flows"

const STATES: Record<string, string> = { MH: "Maharashtra", KA: "Karnataka", TN: "Tamil Nadu", TG: "Telangana", DL: "Delhi", WB: "West Bengal", GJ: "Gujarat" }
const major = (m: number) => m / 100
const chunks = <T,>(a: T[], n: number) => Array.from({ length: Math.ceil(a.length / n) }, (_, i) => a.slice(i * n, i * n + n))

export default async function seed({ container }: ExecArgs) {
  const log = (m: string) => console.error(`[seed] ${new Date().toISOString()} ${m}`)
  const ds = JSON.parse(readFileSync(process.env.DATASET as string, "utf8"))
  const query = container.resolve(ContainerRegistrationKeys.QUERY)
  const link = container.resolve(ContainerRegistrationKeys.LINK)
  const sc = container.resolve(Modules.SALES_CHANNEL)
  const store = container.resolve(Modules.STORE)
  const fulfillment = container.resolve(Modules.FULFILLMENT)
  const auth = container.resolve(Modules.AUTH)
  const customers = container.resolve(Modules.CUSTOMER)
  const users = container.resolve(Modules.USER)
  const orders = container.resolve(Modules.ORDER)

  // store, sales channel, publishable key
  const [st] = await store.listStores()
  const [channel] = await sc.listSalesChannels({ name: "Default Sales Channel" })
  await updateStoresWorkflow(container).run({ input: { selector: { id: st.id }, update: {
    supported_currencies: [{ currency_code: "inr", is_default: true }], default_sales_channel_id: channel.id } } })
  const { result: [key] } = await createApiKeysWorkflow(container).run({ input: { api_keys: [{ title: "bench storefront", type: "publishable", created_by: "" }] } })
  await linkSalesChannelsToApiKeyWorkflow(container).run({ input: { id: key.id, add: [channel.id] } })

  // region with the gateway as its only payment provider; GST 18% (prices exclude tax)
  const { result: [region] } = await createRegionsWorkflow(container).run({ input: { regions: [{
    name: "India", currency_code: "inr", countries: ["in"], payment_providers: ["pp_bench-gateway_gateway"], automatic_taxes: true }] } })
  await createTaxRegionsWorkflow(container).run({ input: [{ country_code: "in", provider_id: "tp_system",
    default_tax_rate: { rate: ds.meta.tax_rate_pct, code: "GST", name: "GST" } }] })
  log("store, region, tax")

  // one warehouse, flat shipping
  const { result: [loc] } = await createStockLocationsWorkflow(container).run({ input: { locations: [{ name: "bench-wh",
    address: { address_1: "1 Bench Road", city: "Mumbai", country_code: "IN", postal_code: "400001" } }] } })
  await linkSalesChannelsToStockLocationWorkflow(container).run({ input: { id: loc.id, add: [channel.id] } })
  await link.create({ [Modules.STOCK_LOCATION]: { stock_location_id: loc.id }, [Modules.FULFILLMENT]: { fulfillment_provider_id: "manual_manual" } })
  const existing = await fulfillment.listShippingProfiles({ type: "default" })
  const profile = existing[0] ?? (await createShippingProfilesWorkflow(container).run({ input: { data: [{ name: "Default", type: "default" }] } })).result[0]
  const fset = await fulfillment.createFulfillmentSets({ name: "bench shipping", type: "shipping",
    service_zones: [{ name: "India", geo_zones: [{ country_code: "in", type: "country" }] }] })
  await link.create({ [Modules.STOCK_LOCATION]: { stock_location_id: loc.id }, [Modules.FULFILLMENT]: { fulfillment_set_id: fset.id } })
  const { result: [ship] } = await createShippingOptionsWorkflow(container).run({ input: [{
    name: "Standard", price_type: "flat", provider_id: "manual_manual", service_zone_id: fset.service_zones[0].id,
    shipping_profile_id: profile.id, type: { label: "Standard", description: "Flat rate", code: "standard" },
    prices: [{ currency_code: "inr", amount: major(ds.meta.shipping_flat_minor) }, { region_id: region.id, amount: major(ds.meta.shipping_flat_minor) }],
    rules: [{ attribute: "enabled_in_store", value: "true", operator: "eq" }, { attribute: "is_return", value: "false", operator: "eq" }] }] })
  log("warehouse, shipping")

  // categories, parents first
  const catId: Record<string, string> = {}
  for (const level of [ds.categories.filter((c: any) => !c.parent), ds.categories.filter((c: any) => c.parent)]) {
    const { result } = await createProductCategoriesWorkflow(container).run({ input: { product_categories: level.map((c: any) => ({
      name: c.name, handle: c.slug, is_active: true, parent_category_id: c.parent ? catId[c.parent] : null, metadata: { bench_id: c.id } })) } })
    for (const r of result) catId[(r.metadata as any).bench_id] = r.id
  }
  log(`categories ${Object.keys(catId).length}`)

  // products and variants, with inventory managed at the one warehouse
  const brand: Record<string, string> = Object.fromEntries(ds.brands.map((b: any) => [b.id, b.name]))
  const all = [...ds.products, ...ds.race_products]
  const stock: { sku: string; qty: number }[] = []
  for (const batch of chunks(all, 50)) {
    await createProductsWorkflow(container).run({ input: { products: batch.map((p: any) => ({
      title: p.name, handle: p.slug, description: p.description, status: p.active ? ProductStatus.PUBLISHED : ProductStatus.DRAFT,
      category_ids: [catId[p.category]], shipping_profile_id: profile.id, sales_channels: [{ id: channel.id }],
      metadata: { bench_id: p.id, brand: brand[p.brand] },
      options: [{ title: "Size", values: p.variants.map((v: any) => v.option.size) }],
      variants: p.variants.map((v: any) => {
        stock.push({ sku: v.sku, qty: v.stock })
        return { title: v.option.size, sku: v.sku, options: { Size: v.option.size }, weight: v.weight_g, manage_inventory: true,
          prices: [{ currency_code: "inr", amount: major(v.price_minor) }] }
      }) })) } })
  }
  const { data: items } = await query.graph({ entity: "inventory_item", fields: ["id", "sku"], filters: { sku: stock.map((s) => s.sku) } })
  const inv: Record<string, string> = Object.fromEntries(items.map((i: any) => [i.sku, i.id]))
  for (const batch of chunks(stock, 500)) {
    await createInventoryLevelsWorkflow(container).run({ input: { inventory_levels: batch.map((s) => ({
      inventory_item_id: inv[s.sku], location_id: loc.id, stocked_quantity: s.qty })) } })
  }
  log(`products ${all.length}, variants ${stock.length}`)

  // customers: one emailpass identity each; the shared password is hashed once with Medusa's own provider
  const one = await (auth as any).register("emailpass", { body: { email: "hash-probe@bench.invalid", password: ds.customers[0].password } })
  const probe = await auth.retrieveAuthIdentity(one.authIdentity.id, { relations: ["provider_identities"] })
  const hash = (probe.provider_identities![0].provider_metadata as any).password
  await auth.deleteAuthIdentities([probe.id])
  for (const batch of chunks(ds.customers, 500)) {
    const made = await customers.createCustomers(batch.map((c: any) => ({ email: c.email, first_name: c.first_name, last_name: c.last_name,
      phone: c.phone, has_account: true, metadata: { bench_id: c.id },
      addresses: [{ first_name: c.first_name, last_name: c.last_name, address_1: c.address.line1, city: c.address.city, country_code: "in",
        postal_code: c.address.postal_code, province: STATES[c.address.state], phone: c.phone, is_default_shipping: true, is_default_billing: true }] })))
    await auth.createAuthIdentities(made.map((m: any) => ({ app_metadata: { customer_id: m.id },
      provider_identities: [{ provider: "emailpass", entity_id: m.email, provider_metadata: { password: hash } }] })))
  }
  log(`customers ${ds.customers.length}`)

  // admin user
  const [admin] = await users.createUsers([{ email: process.env.ADMIN_EMAIL!, first_name: "Bench", last_name: "Admin" }])
  await (auth as any).register("emailpass", { body: { email: process.env.ADMIN_EMAIL, password: process.env.ADMIN_PASSWORD } })
    .then(async (r: any) => auth.updateAuthIdentities([{ id: r.authIdentity.id, app_metadata: { user_id: admin.id } }]))

  // coupons: order-level promotions; a usage limit becomes a campaign budget, as Medusa models it
  for (const c of ds.coupons) {
    let campaign_id: string | undefined
    if (c.usage_limit) {
      const { result: [cp] } = await createCampaignsWorkflow(container).run({ input: { campaignsData: [{ name: c.code, campaign_identifier: c.code,
        budget: { type: "usage", limit: c.usage_limit } }] } })
      campaign_id = cp.id
    }
    await createPromotionsWorkflow(container).run({ input: { promotionsData: [{ code: c.code, type: "standard", status: "active", is_automatic: false,
      campaign_id, application_method: c.type === "percent"
        ? { type: "percentage", target_type: "order", allocation: "across", value: c.value }
        : { type: "fixed", target_type: "order", allocation: "across", value: major(c.value), currency_code: "inr" } }] } })
  }
  log(`coupons ${ds.coupons.length}`)

  // historical orders, through the order module (a workflow per order would be the storefront path, not a data import)
  const { data: vs } = await query.graph({ entity: "product_variant", fields: ["id", "sku", "title", "product_id", "product.title"], filters: { sku: stock.map((s) => s.sku) } })
  const vby: Record<string, any> = Object.fromEntries(vs.map((v: any) => [v.sku, v]))
  const cust = await customers.listCustomers({}, { take: ds.customers.length + 10, select: ["id", "email", "metadata"] })
  const cby: Record<string, any> = Object.fromEntries(cust.map((c: any) => [c.metadata?.bench_id, c]))
  const cmeta: Record<string, any> = Object.fromEntries(ds.customers.map((c: any) => [c.id, c]))
  for (const batch of chunks(ds.orders, 250)) {
    await orders.createOrders(batch.map((o: any) => {
      const c = cby[o.customer]; const cm = cmeta[o.customer]
      const addr = { first_name: cm.first_name, last_name: cm.last_name, address_1: cm.address.line1, city: cm.address.city, country_code: "in",
        postal_code: cm.address.postal_code, province: STATES[cm.address.state], phone: cm.phone }
      return { region_id: region.id, sales_channel_id: channel.id, currency_code: "inr", email: c.email, customer_id: c.id, status: "completed",
        created_at: new Date(o.created_at), metadata: { bench_id: o.id }, shipping_address: addr, billing_address: addr,
        items: o.lines.map((l: any) => { const v = vby[l.sku]; return { title: v.product.title, subtitle: v.title, variant_id: v.id, product_id: v.product_id,
          variant_sku: l.sku, quantity: l.qty, unit_price: major(l.unit_price_minor), tax_lines: [{ rate: ds.meta.tax_rate_pct, code: "GST" }] } }),
        shipping_methods: [{ name: "Standard", amount: major(o.shipping_minor), shipping_option_id: ship.id, tax_lines: [{ rate: ds.meta.tax_rate_pct, code: "GST" }] }] }
    }) as any)
  }
  log(`orders ${ds.orders.length}`)

  process.stdout.write(JSON.stringify({ publishable_key: key.token, region_id: region.id, sales_channel_id: channel.id,
    location_id: loc.id, shipping_option_id: ship.id }) + "\n")
}
