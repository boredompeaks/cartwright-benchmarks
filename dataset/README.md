# Canonical dataset generator

`generate.py` is the source of truth for the logical benchmark dataset. It
emits one deterministic JSON document; adapters map that document into their
own schemas. Python 3 standard library only.

## Usage

```bash
# Canonical profile (seed 42, ~50k historical orders)
python3 dataset/generate.py --out dataset/.generated/canonical.json

# Fast smoke profile (200 products, 100 customers, 500 orders, 12 coupons)
python3 dataset/generate.py --quick --out dataset/.generated/quick.json

# Skip the 50k orders (much faster, useful for schema work)
python3 dataset/generate.py --no-orders --out dataset/.generated/no-orders.json

# Print only the manifest, write nothing (implies --no-orders)
python3 dataset/generate.py --summary-only

# Explicit seed (recorded in the manifest; identity stays index-deterministic)
python3 dataset/generate.py --seed 42 --out dataset/.generated/canonical.json
```

The manifest is printed to stdout. `dataset/.generated/` is git-ignored.

## Canonical counts

| Entity | Count |
|---|---:|
| categories | 50 |
| brands | 200 |
| attribute definitions | 20 (3-5 values each) |
| products | 2,000 |
| variants per product | 5 (10,000 variants) |
| customers | 5,000 (2 addresses each) |
| staff identities | 64 |
| coupons | 102 (10 single-use, 80 percentage, 10 fixed, 2 expired) |
| shipping methods | 3 |
| historical orders | 50,000 |

`--quick` overrides products=200, customers=100, historical orders=500 and
coupons=12 (1 single-use, 8 percentage, 1 fixed, 2 expired). Everything else
keeps its canonical count.

## Deterministic identity

Identity is a pure function of the 1-based index, so the same index names the
same logical object on every platform:

- Product: slug `bench-product-00001`, name `Bench Product 00001`,
  category `((product - 1) mod 50) + 1`, brand `((product - 1) mod 200) + 1`.
- Variant SKUs: `bench-product-00001-s`, `-l`, `-v3`, `-v4`, `-v5`.
  Variant prices are `19.99` (slot 1), `24.99` (slot 2), `19.99` (later slots).
- Customer: `bench-customer-00001` / `bench-customer-00001@example.invalid`.
- Staff: `bench-staff-0001` with a per-identity HMAC-derived TOTP secret.
- Historical order: `ORD-2024-00000001` (`ORD-2024-{index:08X}`),
  gateway id `order_bench_hist_00000001`, and an HMAC-derived `payment_id`.

Products 1-200 are "hot" (10,000 stock per variant); the rest are cold
(1,000,000 per variant). Historical orders have one item, quantity 1,
`delivered` / `captured` / `fulfilled`, standard shipping, and total `68.99`
(19.99 + 49.00).

## JSON shape

Top-level keys: `meta`, `categories`, `brands`, `attributes`, `products`,
`customers`, `staff`, `coupons`, `shipping_methods`, `orders`, `zipf`,
`manifest`.

- Money is exact two-decimal **text**, never a float.
- No timestamps are emitted; adapters stamp dates from their seed time.
- `zipf` contains `s`, `n`, `normalization`, normalised `weights` and
  `cumulative` probabilities over the products (Zipf s=1.1).
- `manifest` contains the profile, seed, currency and entity counts plus
  `sha256`, the SHA-256 of the canonical JSON of the document **without** the
  manifest key. Recompute by removing `manifest`, serialising with sorted keys
  and `separators=(",", ":")`, and hashing the UTF-8 bytes.
- JSON is written with sorted keys and compact separators, so the same inputs
  produce byte-identical output.

## Notes / ambiguity

- `docs/METHODOLOGY.md` says "100 coupons"; the coupon scheme specified for
  this generator is 10 single-use + 80 percentage + 10 fixed + 2 expired = 102.
- `dataset.yaml` has a different seed (20261217) and downscale counts. This
  generator uses the canonical seed 42 and the counts above; `dataset.yaml` is
  owned separately.
