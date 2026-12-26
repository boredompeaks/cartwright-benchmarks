/**
 * Load the canonical dataset into Vendure 3.6 through Vendure's own services (and its TypeORM entities for the
 * historical-order import and the shared password hash). Run on an empty database with DB_SYNCHRONIZE=1:
 *   node dist/seed.js     DATASET=/bench-data/<file>.json
 * Prints one JSON line: {"bench_seed": {...ids}}. Waits for collection filters and the search index to finish.
 */
import { readFileSync } from 'node:fs';
import {
  bootstrapWorker, ChannelService, CollectionService, CountryService, CurrencyCode, CustomerService, Customer, FacetService,
  FacetValueService, JobQueueService, LanguageCode, NativeAuthenticationMethod, Order, OrderLine, PaymentMethodService,
  ProductOptionGroupService, ProductOptionService, ProductService, ProductVariantService, PromotionService, RequestContextService, SearchService,
  ShippingLine, ShippingMethodService, StockLocationService, TaxCategoryService, TaxRateService, TransactionalConnection, User,
  ZoneService, Channel,
} from '@vendure/core';
import { config } from './vendure-config';

const en = LanguageCode.en;
const STATES: Record<string, string> = { MH: 'Maharashtra', KA: 'Karnataka', TN: 'Tamil Nadu', TG: 'Telangana', DL: 'Delhi', WB: 'West Bengal', GJ: 'Gujarat' };
const log = (m: string) => console.error(`[seed] ${new Date().toISOString()} ${m}`);
const chunks = (a: any[], n: number): any[][] => Array.from({ length: Math.ceil(a.length / n) }, (_, i) => a.slice(i * n, i * n + n));

async function main() {
  const ds = JSON.parse(readFileSync(process.env.DATASET as string, 'utf8'));
  const worker = await bootstrapWorker({ ...config, dbConnectionOptions: { ...config.dbConnectionOptions, synchronize: true } });
  await worker.startJobQueue();   // collection filters and the search index are built by jobs
  const { app } = worker;
  const g = <T,>(t: new (...a: any[]) => T) => app.get(t);
  const ctx = await g(RequestContextService).create({ apiType: 'admin' });
  const conn = g(TransactionalConnection);

  // country, zone, channel (INR, prices exclude tax), GST 18%
  const india = await g(CountryService).create(ctx, { code: 'IN', enabled: true, translations: [{ languageCode: en, name: 'India' }] });
  const zone = await g(ZoneService).create(ctx, { name: 'India', memberIds: [india.id] });
  const ch = await g(ChannelService).getDefaultChannel(ctx);
  await g(ChannelService).update(ctx, { id: ch.id, defaultTaxZoneId: zone.id, defaultShippingZoneId: zone.id, pricesIncludeTax: false,
    defaultCurrencyCode: CurrencyCode.INR, availableCurrencyCodes: [CurrencyCode.INR], defaultLanguageCode: en });
  const ctxc = await g(RequestContextService).create({ apiType: 'admin', channelOrToken: await g(ChannelService).getDefaultChannel(ctx) });
  const taxCat = await g(TaxCategoryService).create(ctxc, { name: 'Standard', isDefault: true });
  await g(TaxRateService).create(ctxc, { name: 'GST 18%', enabled: true, value: ds.meta.tax_rate_pct, categoryId: taxCat.id, zoneId: zone.id });
  const ship = await g(ShippingMethodService).create(ctxc, { code: 'standard', fulfillmentHandler: 'manual-fulfillment',
    checker: { code: 'default-shipping-eligibility-checker', arguments: [{ name: 'orderMinimum', value: '0' }] },
    calculator: { code: 'default-shipping-calculator', arguments: [{ name: 'rate', value: String(ds.meta.shipping_flat_minor) },
      { name: 'includesTax', value: 'exclude' }, { name: 'taxRate', value: String(ds.meta.tax_rate_pct) }] },
    translations: [{ languageCode: en, name: 'Standard', description: 'Flat rate' }] });
  await g(PaymentMethodService).create(ctxc, { code: 'bench-gateway', enabled: true, handler: { code: 'bench-gateway', arguments: [] },
    translations: [{ languageCode: en, name: 'Bench gateway' }] });
  const loc = await g(StockLocationService).defaultStockLocation(ctxc);
  log('channel, tax, shipping, payment');

  // facets: category (a product carries its category and every ancestor, so a parent collection holds its subtree) + brand
  const catF = await g(FacetService).create(ctxc, { code: 'category', isPrivate: false, translations: [{ languageCode: en, name: 'Category' }] });
  const brandF = await g(FacetService).create(ctxc, { code: 'brand', isPrivate: false, translations: [{ languageCode: en, name: 'Brand' }] });
  const fv: Record<string, any> = {};
  for (const c of ds.categories) fv[c.id] = await g(FacetValueService).create(ctxc, catF, { code: c.slug, translations: [{ languageCode: en, name: c.name }] });
  const bv: Record<string, any> = {};
  for (const b of ds.brands) bv[b.id] = await g(FacetValueService).create(ctxc, brandF, { code: b.slug, translations: [{ languageCode: en, name: b.name }] });
  const parent: Record<string, string | null> = Object.fromEntries(ds.categories.map((c: any) => [c.id, c.parent]));
  const lineage = (id: string) => { const out = []; for (let x: string | null = id; x; x = parent[x]) out.push(x); return out; };
  const col: Record<string, any> = {};
  for (const level of [ds.categories.filter((c: any) => !c.parent), ds.categories.filter((c: any) => c.parent)]) {
    for (const c of level) {
      col[c.id] = await g(CollectionService).create(ctxc, { isPrivate: false, inheritFilters: false, parentId: c.parent ? col[c.parent].id : undefined,
        filters: [{ code: 'facet-value-filter', arguments: [{ name: 'facetValueIds', value: JSON.stringify([String(fv[c.id].id)]) }, { name: 'containsAny', value: 'true' }] }],
        translations: [{ languageCode: en, name: c.name, slug: c.slug, description: '' }] });
    }
  }
  log(`facets, collections ${ds.categories.length}`);

  // products, one Size option group each, variants with stock at the default location
  const all = [...ds.products, ...ds.race_products];
  for (const p of all) {
    const prod = await g(ProductService).create(ctxc, { enabled: p.active, facetValueIds: [...lineage(p.category).map((x) => fv[x].id), bv[p.brand].id],
      translations: [{ languageCode: en, name: p.name, slug: p.slug, description: p.description }] });
    const grp = await g(ProductOptionGroupService).create(ctxc, { code: `${p.slug}-size`, translations: [{ languageCode: en, name: 'Size' }] });
    const opt: Record<string, any> = {};
    for (const v of p.variants) {
      const o = await g(ProductOptionService).create(ctxc, grp, { code: v.option.size.toLowerCase(), translations: [{ languageCode: en, name: v.option.size }] });
      opt[o.code] = o.id;
    }
    await g(ProductService).addOptionGroupToProduct(ctxc, prod.id, grp.id);
    await g(ProductVariantService).create(ctxc, p.variants.map((v: any) => ({ productId: prod.id, sku: v.sku, price: v.price_minor, taxCategoryId: taxCat.id,
      optionIds: [opt[v.option.size.toLowerCase()]], trackInventory: 'TRUE' as any, stockLevels: [{ stockLocationId: loc.id, stockOnHand: v.stock }],
      translations: [{ languageCode: en, name: `${p.name} ${v.option.size}` }] })));
  }
  log(`products ${all.length}`);

  // customers: Vendure's own registration for the first, then the same bcrypt hash (one shared password in the dataset)
  const first = ds.customers[0];
  const c0: any = await g(CustomerService).create(ctxc, { emailAddress: first.email, firstName: first.first_name, lastName: first.last_name, phoneNumber: first.phone }, first.password);
  const users = conn.rawConnection.getRepository(User);
  const auths = conn.rawConnection.getRepository(NativeAuthenticationMethod);
  const u0 = await users.findOne({ where: { identifier: first.email }, relations: ['authenticationMethods'] });
  const hash = (await auths.findOne({ where: { identifier: first.email }, select: ['id', 'passwordHash'] as any }))!.passwordHash;
  const addr = (c: any) => ({ fullName: `${c.first_name} ${c.last_name}`, streetLine1: c.address.line1, city: c.address.city, postalCode: c.address.postal_code,
    countryCode: 'IN', province: STATES[c.address.state], phoneNumber: c.phone, defaultShippingAddress: true, defaultBillingAddress: true });
  await g(CustomerService).createAddress(ctxc, c0.id, addr(first));
  for (const c of ds.customers.slice(1)) {
    const cu: any = await g(CustomerService).create(ctxc, { emailAddress: c.email, firstName: c.first_name, lastName: c.last_name, phoneNumber: c.phone });
    await auths.update({ identifier: c.email }, { passwordHash: hash });
    await users.update({ identifier: c.email }, { verified: true });
    await g(CustomerService).createAddress(ctxc, cu.id, addr(c));
  }
  void u0;
  log(`customers ${ds.customers.length}`);

  // coupons
  for (const c of ds.coupons) {
    await g(PromotionService).createPromotion(ctxc, { enabled: true, couponCode: c.code, usageLimit: c.usage_limit ?? undefined, endsAt: new Date(c.expires_at),
      conditions: [], translations: [{ languageCode: en, name: c.code }],
      actions: [c.type === 'percent' ? { code: 'order_percentage_discount', arguments: [{ name: 'discount', value: String(c.value) }] }
                                     : { code: 'order_fixed_discount', arguments: [{ name: 'discount', value: String(c.value) }] }] } as any);
  }
  log(`coupons ${ds.coupons.length}`);

  // historical orders as Vendure entities (state Delivered), totals from the dataset
  const vrow = await conn.rawConnection.query(`select id, sku from product_variant where "deletedAt" is null`);
  const vid: Record<string, number> = Object.fromEntries(vrow.map((r: any) => [r.sku, r.id]));
  const crow = await conn.rawConnection.query(`select id, "emailAddress" from customer`);
  const cid: Record<string, number> = Object.fromEntries(crow.map((r: any) => [r.emailAddress, r.id]));
  const cby: Record<string, any> = Object.fromEntries(ds.customers.map((c: any) => [c.id, c]));
  const chan = await conn.rawConnection.getRepository(Channel).findOneOrFail({ where: { id: ch.id } });
  let n = 0;
  for (const batch of chunks(ds.orders, 200)) {
    await conn.rawConnection.transaction(async (em) => {
      for (const o of batch) {
        const cu = cby[o.customer]; const a = addr(cu); const sa = { fullName: a.fullName, streetLine1: a.streetLine1, city: a.city, postalCode: a.postalCode, countryCode: 'IN', country: 'India', province: a.province, phoneNumber: a.phoneNumber };
        const ord = em.create(Order, { code: `H${o.id.slice(2).toUpperCase()}`, state: 'Delivered', active: false, orderPlacedAt: new Date(o.created_at),
          createdAt: new Date(o.created_at), customer: { id: cid[cu.email] } as Customer, currencyCode: CurrencyCode.INR, subTotal: o.subtotal_minor,
          subTotalWithTax: o.subtotal_minor + o.tax_minor - Math.round(o.shipping_minor * ds.meta.tax_rate_pct / 100), shipping: o.shipping_minor,
          shippingWithTax: o.shipping_minor + Math.round(o.shipping_minor * ds.meta.tax_rate_pct / 100), couponCodes: [], shippingAddress: sa, billingAddress: sa,
          taxZoneId: zone.id, channels: [chan], customFields: {}, type: 'Regular' as any } as any);
        await em.save(ord);
        await em.save(ShippingLine, em.create(ShippingLine, { order: ord, shippingMethodId: ship.id, listPrice: o.shipping_minor, listPriceIncludesTax: false,
          adjustments: [], taxLines: [{ taxRate: ds.meta.tax_rate_pct, description: 'GST' }] } as any));
        for (const l of o.lines) {
          await em.save(OrderLine, em.create(OrderLine, { order: ord, productVariant: { id: vid[l.sku] } as any, taxCategory: { id: taxCat.id } as any, quantity: l.qty,
            orderPlacedQuantity: l.qty, listPrice: l.unit_price_minor, listPriceIncludesTax: false, initialListPrice: l.unit_price_minor, adjustments: [],
            taxLines: [{ taxRate: ds.meta.tax_rate_pct, description: 'GST' }], sellerChannelId: ch.id, customFields: {} } as any));
        }
        n++;
      }
    });
  }
  log(`orders ${n}`);

  // collection contents and the search index are built by jobs: run them now and wait, so the snapshot holds them
  await g(SearchService).reindex(ctxc);
  const jq = g(JobQueueService);
  for (let i = 0; i < 3 * 3600; i++) {   // a full-scale seed queues over 14,000 jobs
    const r = await conn.rawConnection.query(`select count(*)::int n from job_record where state in ('PENDING','RUNNING','RETRYING')`);
    if (r[0].n === 0 && i > 3) break;
    if (i % 30 === 0) log(`waiting for ${r[0].n} jobs`);
    await new Promise((s) => setTimeout(s, 1000));
  }
  void jq;
  const left = await conn.rawConnection.query(`select count(*)::int n from job_record where state <> 'COMPLETED'`);
  log(`jobs settled, not completed: ${left[0].n}`);
  process.stdout.write(JSON.stringify({ bench_seed: { channel_token: ch.token, stock_location_id: loc.id, shipping_method_id: ship.id, tax_category_id: taxCat.id } }) + '\n');
  await app.close();
  process.exit(0);
}
main().catch((e) => { console.error(e); process.exit(1); });
