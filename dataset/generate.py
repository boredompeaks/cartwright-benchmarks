#!/usr/bin/env python3
"""Deterministic generator for the canonical commerce benchmark dataset.

Python 3 standard library only.

The dataset is *index-deterministic*: every id, slug, SKU, order number and
payment id is a pure function of the 1-based canonical index, so the same index
names the same logical object on every platform and across reseeds.  The seed
names the dataset profile and is recorded in the manifest; no random draws are
needed for identity.

Usage:
    python3 dataset/generate.py --out dataset/.generated/canonical.json
    python3 dataset/generate.py --quick --out dataset/.generated/quick.json
    python3 dataset/generate.py --summary-only
    python3 dataset/generate.py --no-orders --out dataset/.generated/no-orders.json
"""

from __future__ import annotations

import argparse
import base64
import hashlib
import hmac
import json
import sys
from decimal import Decimal
from pathlib import Path
from typing import Any, Dict, List, Optional

# ---------------------------------------------------------------------------
# Constants
# ---------------------------------------------------------------------------

SCHEMA = "commerce-bench/dataset/2"
DATASET_NAME = "commerce-bench-canonical"
DEFAULT_SEED = 42

CURRENCY = "INR"
CURRENCY_MINOR_UNITS = 2
BASE_PRICE = "19.99"
SECOND_PRICE = "24.99"

HOT_PRODUCT_COUNT = 200
HOT_STOCK_PER_VARIANT = 10000
COLD_STOCK_PER_VARIANT = 1000000

ZIPF_S = 1.1

STANDARD_SHIPPING = "49.00"

# Public fixture secret.  It is deliberately not a production secret: it only
# derives reproducible TOTP secrets and mock payment ids for the benchmark.
FIXTURE_SECRET = b"cartwright-bench-fixture-secret-v1"

SHIPPING_METHODS = [
    {"code": "bench-standard", "name": "Bench Standard", "amount": "49.00"},
    {"code": "bench-express", "name": "Bench Express", "amount": "149.00"},
    {"code": "bench-economy", "name": "Bench Economy", "amount": "29.00"},
]

CANONICAL_COUNTS: Dict[str, int] = {
    "categories": 50,
    "brands": 200,
    "attributes": 20,
    "products": 2000,
    "variants_per_product": 5,
    "customers": 5000,
    "addresses_per_customer": 2,
    "staff": 64,
    "single_use_coupons": 10,
    "percentage_coupons": 80,
    "fixed_coupons": 10,
    "expired_coupons": 2,
    "historical_orders": 50000,
    "shipping_methods": 3,
}

QUICK_COUNTS: Dict[str, int] = dict(
    CANONICAL_COUNTS,
    products=200,
    customers=100,
    historical_orders=500,
    # 1 + 8 + 1 + 2 = 12 coupons, still covering every coupon role.
    single_use_coupons=1,
    percentage_coupons=8,
    fixed_coupons=1,
    expired_coupons=2,
)


# ---------------------------------------------------------------------------
# Deterministic helpers
# ---------------------------------------------------------------------------


def variant_slot(position: int) -> str:
    """1 -> s, 2 -> l, 3 -> v3, 4 -> v4, ..."""
    if position == 1:
        return "s"
    if position == 2:
        return "l"
    return "v%d" % position


def variant_name(position: int) -> str:
    if position == 1:
        return "Small"
    if position == 2:
        return "Large"
    return "Variant %d" % position


def variant_price(position: int) -> str:
    # Slot 1 is the base price, slot 2 the second price, later slots base again.
    return SECOND_PRICE if position == 2 else BASE_PRICE


def product_slug(index: int) -> str:
    return "bench-product-%05d" % index


def product_name(index: int) -> str:
    return "Bench Product %05d" % index


def variant_sku(product: int, position: int) -> str:
    return "%s-%s" % (product_slug(product), variant_slot(position))


def customer_username(index: int) -> str:
    return "bench-customer-%05d" % index


def staff_username(index: int) -> str:
    return "bench-staff-%04d" % index


def category_name(index: int) -> str:
    return "Bench Category %02d" % index


def brand_name(index: int) -> str:
    return "Bench Brand %03d" % index


def order_number(index: int) -> str:
    # Matches dataset.yaml deterministic_ids.order_number.
    return "ORD-2024-%08X" % index


def gateway_order_id(index: int) -> str:
    return "order_bench_hist_%08d" % index


def payment_id(gateway_id: str, amount: str) -> str:
    digest = hmac.new(
        FIXTURE_SECRET,
        ("%s:%s" % (gateway_id, amount)).encode("utf-8"),
        hashlib.sha256,
    ).hexdigest()
    return "pay_bench_" + digest[:24]


def staff_totp_secret(username: str) -> str:
    digest = hmac.new(
        FIXTURE_SECRET,
        ("staff-totp:%s" % username).encode("utf-8"),
        hashlib.sha256,
    ).digest()
    return base64.b32encode(digest).decode("ascii").rstrip("=")


def money(value: Decimal) -> str:
    return "%s" % value.quantize(Decimal("0.01"))


# ---------------------------------------------------------------------------
# Sections
# ---------------------------------------------------------------------------


def build_categories(count: int) -> List[Dict[str, Any]]:
    return [
        {
            "id": i,
            "slug": "bench-category-%02d" % i,
            "name": category_name(i),
            "is_active": True,
        }
        for i in range(1, count + 1)
    ]


def build_brands(count: int) -> List[Dict[str, Any]]:
    return [
        {
            "id": i,
            "slug": "bench-brand-%03d" % i,
            "name": brand_name(i),
            "is_active": True,
        }
        for i in range(1, count + 1)
    ]


def build_attributes(count: int) -> List[Dict[str, Any]]:
    attributes = []
    for i in range(1, count + 1):
        value_count = 3 + (i % 3)  # 3, 4 or 5 values per definition
        attributes.append(
            {
                "id": i,
                "code": "bench-attribute-%02d" % i,
                "name": "Bench Attribute %02d" % i,
                "type": ("select", "text", "number")[i % 3],
                "values": [
                    {
                        "id": i * 100 + j,
                        "slug": "bench-attribute-%02d-value-%02d" % (i, j),
                        "name": "Bench Value %02d-%02d" % (i, j),
                    }
                    for j in range(1, value_count + 1)
                ],
            }
        )
    return attributes


def build_products(counts: Dict[str, int]) -> List[Dict[str, Any]]:
    products: List[Dict[str, Any]] = []
    categories = counts["categories"]
    brands = counts["brands"]
    variants_per_product = counts["variants_per_product"]
    hot = min(HOT_PRODUCT_COUNT, counts["products"])

    for p in range(1, counts["products"] + 1):
        category_id = ((p - 1) % categories) + 1
        brand_id = ((p - 1) % brands) + 1
        stock = HOT_STOCK_PER_VARIANT if p <= hot else COLD_STOCK_PER_VARIANT
        variants = []
        for position in range(1, variants_per_product + 1):
            variants.append(
                {
                    "id": (p - 1) * variants_per_product + position,
                    "sku": variant_sku(p, position),
                    "name": variant_name(position),
                    "position": position,
                    "price": variant_price(position),
                    "stock": stock,
                    "is_active": True,
                }
            )
        products.append(
            {
                "id": p,
                "slug": product_slug(p),
                "name": product_name(p),
                "category_id": category_id,
                "brand_id": brand_id,
                "is_active": True,
                "tax_class": "standard",
                "variants": variants,
            }
        )
    return products


def build_customers(counts: Dict[str, int]) -> List[Dict[str, Any]]:
    customers = []
    address_count = counts["addresses_per_customer"]
    for c in range(1, counts["customers"] + 1):
        username = customer_username(c)
        addresses = []
        for slot in range(1, address_count + 1):
            addresses.append(
                {
                    "id": (c - 1) * address_count + slot,
                    "slot": slot,
                    "label": "Home" if slot == 1 else ("Work" if slot == 2 else "Address %d" % slot),
                    "line1": "%s Bench Street" % username,
                    "line2": "" if slot == 1 else "Apt %d" % (slot + 1),
                    "city": "Mumbai",
                    "state": "Maharashtra",
                    "postal_code": "400001",
                    "country": "IN",
                    "phone": "9876543210",
                    "is_default": slot == 1,
                }
            )
        customers.append(
            {
                "id": c,
                "username": username,
                "email": "%s@example.invalid" % username,
                "is_active": True,
                "addresses": addresses,
            }
        )
    return customers


def build_staff(counts: Dict[str, int]) -> List[Dict[str, Any]]:
    staff = []
    for s in range(1, counts["staff"] + 1):
        username = staff_username(s)
        staff.append(
            {
                "id": s,
                "username": username,
                "email": "%s@example.invalid" % username,
                "is_staff": True,
                "role": "admin",
                "totp_enabled": True,
                "totp_secret": staff_totp_secret(username),
            }
        )
    return staff


def build_coupons(counts: Dict[str, int]) -> List[Dict[str, Any]]:
    coupons: List[Dict[str, Any]] = []

    for i in range(1, counts["single_use_coupons"] + 1):
        coupons.append(
            {
                "code": "BENCH-ONCE-%02d" % i,
                "role": "single_use",
                "discount_type": "percentage",
                "discount_value": "10.00",
                "usage_limit": 1,
                "expired": False,
            }
        )
    for i in range(1, counts["percentage_coupons"] + 1):
        coupons.append(
            {
                "code": "BENCH-PCT10-%02d" % i,
                "role": "percentage",
                "discount_type": "percentage",
                "discount_value": "10.00",
                "usage_limit": None,
                "expired": False,
            }
        )
    for i in range(1, counts["fixed_coupons"] + 1):
        coupons.append(
            {
                "code": "BENCH-FIXED100-%02d" % i,
                "role": "fixed",
                "discount_type": "fixed",
                "discount_value": "100.00",
                "usage_limit": None,
                "expired": False,
            }
        )
    for i in range(1, counts["expired_coupons"] + 1):
        is_fixed = i % 2 == 0
        coupons.append(
            {
                "code": "BENCH-EXPIRED-%d" % i,
                "role": "expired_fixed" if is_fixed else "expired_percentage",
                "discount_type": "fixed" if is_fixed else "percentage",
                "discount_value": "50.00" if is_fixed else "10.00",
                "usage_limit": None,
                "expired": True,
            }
        )
    return coupons


def build_orders(counts: Dict[str, int]) -> List[Dict[str, Any]]:
    orders: List[Dict[str, Any]] = []
    customers = counts["customers"]
    products = counts["products"]
    variants_per_product = counts["variants_per_product"]
    item_price = Decimal(BASE_PRICE)
    shipping = Decimal(STANDARD_SHIPPING)
    total = money(item_price + shipping)

    for o in range(1, counts["historical_orders"] + 1):
        customer_id = ((o - 1) % customers) + 1
        product_id = ((o - 1) % products) + 1
        variant_id = (product_id - 1) * variants_per_product + 1
        gw_id = gateway_order_id(o)
        orders.append(
            {
                "id": o,
                "order_number": order_number(o),
                "customer_id": customer_id,
                "items": [
                    {
                        "product_id": product_id,
                        "variant_id": variant_id,
                        "sku": variant_sku(product_id, 1),
                        "quantity": 1,
                        "unit_price": BASE_PRICE,
                    }
                ],
                "item_count": 1,
                "status": "delivered",
                "payment_status": "captured",
                "fulfilment_status": "fulfilled",
                "payment_method": "prepaid",
                "shipping_method": "bench-standard",
                "shipping_amount": STANDARD_SHIPPING,
                "total_amount": total,
                "gateway_order_id": gw_id,
                "payment_id": payment_id(gw_id, total),
            }
        )
    return orders


def build_zipf(n: int, s: float) -> Dict[str, Any]:
    """Normalised Zipf(1.1) popularity over n products.

    ``cumulative[k-1]`` is P(popularity rank <= k) and ``weights`` are the
    normalised per-rank probabilities.  Both are rounded to 12 decimals so the
    block stays compact and byte-stable.
    """
    raw = [1.0 / (k ** s) for k in range(1, n + 1)]
    normalization = sum(raw)
    cumulative = []
    weights = []
    acc = 0.0
    for value in raw:
        weight = value / normalization
        acc += weight
        weights.append(round(weight, 12))
        cumulative.append(round(acc, 12))
    if cumulative:
        cumulative[-1] = 1.0
    return {
        "s": s,
        "n": n,
        "normalization": round(normalization, 12),
        "weights": weights,
        "cumulative": cumulative,
    }


# ---------------------------------------------------------------------------
# Assembly
# ---------------------------------------------------------------------------


def serialize(value: Any) -> str:
    """Canonical JSON text: stable key order, no whitespace, ASCII only."""
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=True)


def build_dataset(
    counts: Optional[Dict[str, int]] = None,
    seed: int = DEFAULT_SEED,
    include_orders: bool = True,
    profile: Optional[str] = None,
) -> Dict[str, Any]:
    counts = dict(CANONICAL_COUNTS if counts is None else counts)
    if profile is None:
        profile = "canonical" if counts == CANONICAL_COUNTS else "custom"

    products = build_products(counts)
    customers = build_customers(counts)
    orders = build_orders(counts) if include_orders else []

    payload: Dict[str, Any] = {
        "meta": {
            "schema": SCHEMA,
            "name": DATASET_NAME,
            "seed": seed,
            "currency": CURRENCY,
            "currency_minor_units": CURRENCY_MINOR_UNITS,
            "prices": {
                "base": BASE_PRICE,
                "second_variant": SECOND_PRICE,
                "prices_include_tax": True,
            },
            "hot_product_count": min(HOT_PRODUCT_COUNT, counts["products"]),
            "hot_stock_per_variant": HOT_STOCK_PER_VARIANT,
            "cold_stock_per_variant": COLD_STOCK_PER_VARIANT,
            "identity": "index-deterministic; seed names the profile only",
            "timestamps": "omitted; adapters stamp seed-time dates",
        },
        "categories": build_categories(counts["categories"]),
        "brands": build_brands(counts["brands"]),
        "attributes": build_attributes(counts["attributes"]),
        "products": products,
        "customers": customers,
        "staff": build_staff(counts),
        "coupons": build_coupons(counts),
        "shipping_methods": [dict(method) for method in SHIPPING_METHODS],
        "orders": orders,
        "zipf": build_zipf(counts["products"], ZIPF_S),
    }

    content = payload
    digest = hashlib.sha256(serialize(content).encode("utf-8")).hexdigest()

    manifest = {
        "schema": SCHEMA,
        "name": DATASET_NAME,
        "profile": profile,
        "seed": seed,
        "currency": CURRENCY,
        "zipf_s": ZIPF_S,
        "sha256": digest,
        "counts": {
            "categories": len(payload["categories"]),
            "brands": len(payload["brands"]),
            "attributes": len(payload["attributes"]),
            "products": len(payload["products"]),
            "variants": sum(len(p["variants"]) for p in payload["products"]),
            "customers": len(payload["customers"]),
            "addresses": sum(len(c["addresses"]) for c in payload["customers"]),
            "staff": len(payload["staff"]),
            "coupons": len(payload["coupons"]),
            "shipping_methods": len(payload["shipping_methods"]),
            "historical_orders": len(payload["orders"]),
        },
        "orders_omitted": not include_orders,
    }
    payload["manifest"] = manifest
    return payload


# ---------------------------------------------------------------------------
# CLI
# ---------------------------------------------------------------------------


def default_output_path() -> Path:
    return Path(__file__).resolve().parent / ".generated" / "canonical.json"


def parse_args(argv: Optional[List[str]] = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Generate the deterministic commerce benchmark dataset."
    )
    parser.add_argument(
        "--out",
        default=str(default_output_path()),
        help="output JSON path (default: dataset/.generated/canonical.json)",
    )
    parser.add_argument("--seed", type=int, default=DEFAULT_SEED, help="dataset profile seed")
    parser.add_argument(
        "--quick",
        action="store_true",
        help="small smoke profile (products 200, customers 100, orders 500, coupons 12)",
    )
    parser.add_argument(
        "--no-orders",
        action="store_true",
        help="omit the historical orders",
    )
    parser.add_argument(
        "--summary-only",
        action="store_true",
        help="print the manifest only, write nothing, and skip orders",
    )
    return parser.parse_args(argv)


def main(argv: Optional[List[str]] = None) -> int:
    args = parse_args(argv)
    counts = QUICK_COUNTS if args.quick else CANONICAL_COUNTS
    include_orders = not (args.no_orders or args.summary_only)

    payload = build_dataset(
        counts=counts,
        seed=args.seed,
        include_orders=include_orders,
        profile="quick" if args.quick else "canonical",
    )

    if not args.summary_only:
        out = Path(args.out)
        out.parent.mkdir(parents=True, exist_ok=True)
        out.write_text(serialize(payload) + "\n", encoding="utf-8")

    print(json.dumps(payload["manifest"], indent=2, sort_keys=True))
    return 0


if __name__ == "__main__":
    sys.exit(main())
