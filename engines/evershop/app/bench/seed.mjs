// EverShop 2.4 seed: the canonical dataset through EverShop's own services (the ones its admin API and its import
// module call), on a database that `evershop start` has migrated. Store configuration that the admin API writes with a
// plain insert (tax rate, shipping zone and method, settings) is written with the same insert. Historical orders go
// through EverShop's importOrder (no second stock deduction, no order_created event, coupon use counted).
// Run in /app: node bench/seed.mjs  (DATASET=/bench-data/<file>). Prints one {"bench_seed": ...} line at the end.
import { readFileSync } from 'node:fs';
import { insert, insertOnUpdate, select } from '@evershop/postgres-query-builder';
import { pool } from '@evershop/evershop/lib/postgres';
import { createAttribute, createCategory, createProduct, createVariantGroup, addVariantItem } from '@evershop/evershop/catalog/services';
import { createCustomer, createCustomerAddress } from '@evershop/evershop/customer/services';
import { createCoupon } from '@evershop/evershop/promotion/services';
import { importOrder } from '@evershop/evershop/oms/services';

const EV = '/app/node_modules/@evershop/evershop/dist';
const { headlessBoot } = await import(`${EV}/bin/lib/bootstrap/headlessBoot.js`);
const { default: createCoreShippingRate } = await import(`${EV}/modules/checkout/services/shipping/core/createCoreShippingRate.js`);
await headlessBoot({ context: { command: 'seed', env: 'production', process: 'main' }, refreshSettings: true, loadRoutes: true });

const ds = JSON.parse(readFileSync(process.env.DATASET, 'utf8'));
const t0 = Date.now();
const log = (m) => process.stderr.write(`[seed ${((Date.now() - t0) / 1000).toFixed(0)}s] ${m}\n`);
const rupees = (minor) => (minor / 100).toFixed(2);
const TAX = ds.meta.tax_rate_pct;
// run fn over items, n at a time (each service call is its own transaction)
async function each(items, n, fn) {
  let i = 0; const out = new Array(items.length);
  await Promise.all(Array.from({ length: n }, async () => { while (i < items.length) { const k = i++; out[k] = await fn(items[k], k); } }));
  return out;
}

// store settings (saveSetting writes these rows), GST on the default tax class, shipping zone India with a flat rate
const settings = { storeName: 'Bench EverShop', storeCurrency: ds.meta.currency, storeCountry: 'IN', storeProvince: 'IN-MH',
  storeCity: 'Mumbai', storePostalCode: '400001', storeLanguage: 'en', priceIncludingTax: '0', allowGuestCheckout: '1' };
for (const [name, value] of Object.entries(settings)) await insertOnUpdate('setting', ['name']).given({ name, value, is_json: false }).execute(pool);
// the migration leaves one rate on the default class (0 %, every country); it becomes GST for India, as an admin edits it
await pool.query(`update tax_rate set name = 'GST', country = 'IN', administrative_area = '*', postal_code = '*', rate = $1
  where tax_class_id = 1 and priority = 0`, [TAX]);
const zone = await insert('shipping_zone').given({ name: 'India' }).execute(pool);
await insert('shipping_zone_country').given({ zone_id: zone.insertId, country: 'IN' }).execute(pool);
await insert('shipping_zone_provider').given({ zone_id: zone.insertId, provider_code: 'core', is_enabled: true }).execute(pool);
const method = await insert('core_shipping_method').given({ name: 'Standard', is_enabled: true, sort_order: 0 }).execute(pool);
await createCoreShippingRate({ method_id: method.insertId, zone_id: zone.insertId, is_enabled: true, cost: rupees(ds.meta.shipping_flat_minor) });
const shippingMethod = await select().from('core_shipping_method').where('core_shipping_method_id', '=', method.insertId).load(pool);
log('settings, tax, shipping');

// attributes: size (the variant axis) and brand, both select attributes in the default attribute group
const sizes = [...new Set([...ds.products, ...ds.race_products].flatMap((p) => p.variants.map((v) => v.option.size)))];
const sizeA = await createAttribute({ attribute_code: 'size', attribute_name: 'Size', type: 'select', is_required: 0, display_on_frontend: 1,
  is_filterable: 1, groups: [1], options: sizes.map((s) => ({ option_text: s })) }, {});
const brandA = await createAttribute({ attribute_code: 'brand', attribute_name: 'Brand', type: 'select', is_required: 0, display_on_frontend: 1,
  is_filterable: 1, groups: [1], options: ds.brands.map((b) => ({ option_text: b.name })) }, {});
const opts = async (code) => Object.fromEntries((await pool.query(`select o.option_text, o.attribute_option_id from attribute_option o
  join attribute a on a.attribute_id = o.attribute_id where a.attribute_code = $1`, [code])).rows.map((r) => [r.option_text, String(r.attribute_option_id)]));
const sizeOpt = await opts('size'); const brandOpt = await opts('brand');
log(`attributes size=${sizes.length} brand=${ds.brands.length} (${sizeA.attribute_id}, ${brandA.attribute_id})`);

// categories, parents first
const depth = (c, by) => (c.parent ? 1 + depth(by[c.parent], by) : 0);
const catBy = Object.fromEntries(ds.categories.map((c) => [c.id, c]));
const catId = {};
for (const c of [...ds.categories].sort((a, b) => depth(a, catBy) - depth(b, catBy))) {
  const r = await createCategory({ name: c.name, url_key: c.slug, status: 1, description: [], meta_title: c.name, meta_description: c.name,
    parent_id: c.parent ? catId[c.parent] : null }, {});
  catId[c.id] = r.category_id;
}
log(`categories ${ds.categories.length}`);

// products: every variant is an EverShop product (its own sku, price and stock), joined in a variant group on size.
// The first variant carries the product's slug and is the one shown in listings, as EverShop's admin does it.
const brandName = Object.fromEntries(ds.brands.map((b) => [b.id, b.name]));
const variantIds = {};
await each([...ds.products, ...ds.race_products], 6, async (p) => {
  const uuids = [];
  for (const [k, v] of p.variants.entries()) {
    const row = await createProduct({ name: p.name, url_key: k === 0 ? p.slug : `${p.slug}-${v.sku.toLowerCase()}`, status: p.active ? 1 : 0, sku: v.sku,
      price: rupees(v.price_minor), weight: (v.weight_g / 1000).toFixed(2), qty: v.stock, manage_stock: 1, stock_availability: 1, tax_class: 1,
      visibility: k === 0 ? 1 : 0, group_id: 1, package_id: 1, category_id: catId[p.category], meta_title: p.name, meta_description: p.description,
      description: [{ id: 'd1', size: 1, columns: [{ id: 'c1', size: 1, data: { blocks: [{ type: 'paragraph', data: { text: p.description } }] } }] }],
      attributes: [{ attribute_code: 'size', value: sizeOpt[v.option.size] }, { attribute_code: 'brand', value: brandOpt[brandName[p.brand]] }] }, {});
    variantIds[v.sku] = { id: Number(row.product_id), uuid: String(row.uuid) };
    uuids.push(String(row.uuid));
  }
  if (uuids.length > 1) {
    const { group } = await createVariantGroup({ attribute_group_id: 1, attribute_codes: ['size'] });
    for (const u of uuids) await addVariantItem(String(group.uuid), u);
  }
});
log(`products ${ds.products.length + ds.race_products.length}, variants ${Object.keys(variantIds).length}`);

// customers with their address (one bcrypt hash each, as the storefront's registration makes them)
const custId = {};
await each(ds.customers, 8, async (c) => {
  const row = await createCustomer({ email: c.email, password: c.password, full_name: `${c.first_name} ${c.last_name}`, status: 1 }, {});
  await createCustomerAddress(String(row.uuid), { recipient: `${c.first_name} ${c.last_name}`, telephone: c.phone, address_line_1: c.address.line1,
    locality: c.address.city, administrative_area: `IN-${c.address.state}`, country: 'IN', postal_code: c.address.postal_code, is_default: 1 }, {});
  custId[c.id] = { id: Number(row.customer_id), email: c.email, name: `${c.first_name} ${c.last_name}`, address: c.address, phone: c.phone };
});
log(`customers ${ds.customers.length}`);

// createCoupon inserts what it is given, so the coupon carries the condition objects the admin form always sends (its
// validators read them), and a limit that does not apply is left out
for (const c of ds.coupons) {
  await createCoupon({ coupon: c.code, status: 1, description: c.code,
    discount_type: c.type === 'percent' ? 'percentage_discount_to_entire_order' : 'fixed_discount_to_entire_order',
    discount_amount: c.type === 'percent' ? String(c.value) : rupees(c.value), free_shipping: 0,
    condition: { order_total: c.min_order_minor ? rupees(c.min_order_minor) : '', order_qty: '', required_products: [] },
    user_condition: { groups: [], emails: [] },
    ...(c.usage_limit ? { max_uses_time_per_coupon: String(c.usage_limit) } : {}),
    end_date: c.expires_at.slice(0, 10) }, {});
}
log(`coupons ${ds.coupons.length}`);

// historical orders: paid and delivered, through importOrder (stock is not taken again; the order_created event is not written)
const prodName = Object.fromEntries([...ds.products, ...ds.race_products].flatMap((p) => p.variants.map((v) => [v.sku, p.name])));
await each(ds.orders, 8, async (o) => {
  const cu = custId[o.customer];
  const addr = { recipient: cu.name, telephone: cu.phone, address_line_1: cu.address.line1, locality: cu.address.city,
    administrative_area: `IN-${cu.address.state}`, country: 'IN', postal_code: cu.address.postal_code };
  await importOrder({ orderNumber: `HIST-${o.id.slice(2)}`, createdAt: o.created_at, currency: ds.meta.currency, customer: { id: cu.id, email: cu.email, fullName: cu.name },
    items: o.lines.map((l) => ({ sku: l.sku, productId: variantIds[l.sku].id, name: prodName[l.sku], qty: l.qty, price: Number(rupees(l.unit_price_minor)), taxPercent: TAX })),
    shippingAddress: addr, billingAddress: addr,
    shipping: { methodName: shippingMethod.name, feeExclTax: Number(rupees(o.shipping_minor)), feeInclTax: Number(rupees(o.shipping_minor)), taxAmount: 0 },
    paymentMethod: 'bench_gateway', paymentMethodName: 'Bench gateway', paymentStatus: 'bench_captured', shipmentStatus: 'delivered',
    transactions: [{ transactionId: `hist-${o.id}`, type: 'capture', amount: Number(rupees(o.total_minor)), paymentAction: 'Automatic', createdAt: o.created_at }] });
});
log(`orders ${ds.orders.length}`);

console.log(JSON.stringify({ bench_seed: { shipping_method_uuid: String(shippingMethod.uuid), shipping_method_name: shippingMethod.name,
  variants: Object.keys(variantIds).length, customers: Object.keys(custId).length, seconds: Math.round((Date.now() - t0) / 1000) } }));
await pool.end();
process.exit(0);
