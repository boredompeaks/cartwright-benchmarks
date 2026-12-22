/**
 * Build the Medusa handle manifest from rows already in the database.
 *
 * Pure function + tiny CLI (used by fixtures/handles.sh). It never creates a
 * product or user and never touches media: the caller reads rows with psql and
 * passes them here. Keeping it pure lets adapter.test.js validate the pool and
 * the 128 KiB budget without a running stack.
 */

import { readFileSync, writeFileSync, chmodSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

export const DEFAULT_HANDLE_MANIFEST_MAX_BYTES = 128 * 1024
export const DEFAULT_PRODUCT_POOL_SIZE = 1000
export const DEFAULT_CUSTOMER_POOL_SIZE = 512

function handleValue(entry) {
  if (entry === undefined || entry === null) return null
  if (typeof entry === 'string' || typeof entry === 'number') return String(entry)
  for (const key of ['handle', 'id', 'slug', 'sku', 'code']) {
    const value = entry[key]
    if (value !== undefined && value !== null && String(value).trim() !== '') return String(value)
  }
  return null
}

function parseAddress(line) {
  if (!line) return null
  const [company, first_name, last_name, address_1, address_2, city, country_code, province, postal_code, phone] = line.split('\t')
  return {
    ...(company ? { company } : {}),
    first_name, last_name, address_1, address_2,
    city, country_code, province, postal_code, phone,
  }
}

function serialized(manifest) {
  return JSON.stringify(manifest)
}

/**
 * Merge DB rows into a manifest.
 *
 * Product entries are compact `{id, slug}` objects; `id` is authoritative (the
 * Medusa adapter addresses products by id). The canonical `product` and
 * `hotProduct` handles are always kept and deduped. If the serialized manifest
 * exceeds `maxBytes`, the customer pool shrinks first, then the product pool.
 */
export function buildHandleManifest({
  base = {},
  customers = [],
  products = [],
  staff = [],
  addressLine = '',
  productCap = DEFAULT_PRODUCT_POOL_SIZE,
  customerCap = DEFAULT_CUSTOMER_POOL_SIZE,
  staffCap = 64,
  maxBytes = DEFAULT_HANDLE_MANIFEST_MAX_BYTES,
} = {}) {
  const handles = { ...(base.handles && typeof base.handles === 'object' ? base.handles : base) }
  const address = parseAddress(addressLine)
  if (address) handles.address = { ...(handles.address || {}), address }

  const canonical = [handles.product, handles.hotProduct]
    .map((entry) => {
      const id = handleValue(entry)
      if (!id) return null
      return { id, ...(entry && typeof entry === 'object' && entry.slug ? { slug: String(entry.slug) } : {}) }
    })
    .filter(Boolean)
  const seen = new Set()
  const allProductEntries = []
  const pushProduct = (entry) => {
    const id = handleValue(entry)
    if (!id || seen.has(id)) return
    seen.add(id)
    allProductEntries.push(entry)
  }
  // Canonical handles first so they survive any later truncation.
  for (const entry of canonical) pushProduct(entry)
  for (const row of products) {
    if (!row || !row.id) continue
    pushProduct({ id: String(row.id), ...(row.handle ? { slug: String(row.handle) } : {}) })
  }

  const productAvailable = allProductEntries.length
  const customerAvailable = customers.length
  let productCount = Math.min(Math.max(0, Number(productCap) || 0), productAvailable)
  let customerCount = Math.min(Math.max(0, Number(customerCap) || 0), customerAvailable)

  const staffIdentities = staff
    .map((value) => (typeof value === 'string' ? value.trim() : String(value?.email || value?.username || '').trim()))
    .filter(Boolean)
    .slice(0, Math.max(0, Number(staffCap) || 0))
    .map((email) => ({ username: email, email }))

  const compose = () => ({
    version: 1,
    platform: 'medusa',
    handles,
    productPool: allProductEntries.slice(0, productCount),
    customerPool: customers.slice(0, customerCount).map((row) => ({ email: row.email, id: row.id })),
    // No TOTP provider in this stack, so no fake totpSecret entries. The
    // seeded staff pool is carried as staffIdentities evidence (declared).
    staffPool: [],
    ...(staffIdentities.length ? { staffIdentities } : {}),
  })

  let manifest = compose()
  let bytes = Buffer.byteLength(serialized(manifest))
  while (bytes > maxBytes) {
    if (customerCount > 0) {
      // Estimate bytes per customer so a large overrun converges in a few
      // passes instead of one entry at a time.
      const perCustomer = Math.max(1, (bytes - maxBytes) / customerCount)
      const drop = Math.min(customerCount, Math.max(1, Math.ceil((bytes - maxBytes) / perCustomer)))
      customerCount -= drop
    } else if (productCount > 1) {
      productCount -= 1
    } else if (staffIdentities.length > 0) {
      staffIdentities.pop()
    } else {
      break
    }
    manifest = compose()
    bytes = Buffer.byteLength(serialized(manifest))
  }

  return {
    manifest,
    stats: {
      bytes,
      maxBytes,
      productPool: manifest.productPool.length,
      productAvailable,
      productCap: Number(productCap) || 0,
      customerPool: manifest.customerPool.length,
      customerAvailable,
      customerCap: Number(customerCap) || 0,
      staffPool: manifest.staffIdentities ? manifest.staffIdentities.length : 0,
      staffAvailable: staff.length,
      staffCap: Number(staffCap) || 0,
      fits: bytes <= maxBytes,
    },
  }
}

function readTsv(path) {
  if (!path) return []
  return readFileSync(path, 'utf8').split('\n').filter(Boolean)
}

function isMain() {
  return process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href
}

if (isMain()) {
  const file = process.env.HANDLES_FILE
  if (!file) {
    console.error('handles-build: HANDLES_FILE is required')
    process.exit(2)
  }
  const base = JSON.parse(readFileSync(file, 'utf8'))
  const customers = readTsv(process.env.CUSTOMERS_FILE).map((line) => {
    const [id, email] = line.split('\t')
    return { email, id }
  })
  const products = readTsv(process.env.PRODUCTS_FILE).map((line) => {
    const [id, handle] = line.split('\t')
    return { id, handle }
  })
  const addressLine = readTsv(process.env.ADDRESS_FILE)[0] || ''
  const staff = readTsv(process.env.STAFF_FILE).map((line) => line.split('\t')[0]).filter(Boolean)
  const { manifest, stats } = buildHandleManifest({
    base,
    customers,
    products,
    staff,
    addressLine,
    productCap: Number(process.env.BENCH_PRODUCT_POOL_SIZE || DEFAULT_PRODUCT_POOL_SIZE),
    customerCap: Number(process.env.BENCH_CUSTOMER_POOL_SIZE || DEFAULT_CUSTOMER_POOL_SIZE),
    staffCap: Number(process.env.BENCH_STAFF_POOL_SIZE || 64),
    maxBytes: Number(process.env.BENCH_HANDLE_MANIFEST_MAX_BYTES || DEFAULT_HANDLE_MANIFEST_MAX_BYTES),
  })
  writeFileSync(file, `${serialized(manifest)}\n`, { mode: 0o600 })
  chmodSync(file, 0o600)
  console.log(
    `handles.sh: productPool ${stats.productPool}/${stats.productAvailable}`
    + ` (cap ${stats.productCap}), customerPool ${stats.customerPool}/${stats.customerAvailable}`
    + ` (cap ${stats.customerCap}), staffIdentities ${stats.staffPool}/${stats.staffAvailable}`
    + `, ${stats.bytes} bytes (max ${stats.maxBytes})`,
  )
  if (!stats.fits) {
    console.error('handles.sh: manifest still exceeds the byte budget; reduce the caps or handle sizes')
    process.exit(3)
  }
}
