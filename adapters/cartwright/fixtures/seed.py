"""Canonical commerce-bench dataset for Cartwright.

Executed through ``manage.py shell`` by fixtures/seed.sh:

    docker compose exec -T backend python manage.py shell < fixtures/seed.py

It uses the ORM directly (bulk writes), so it needs no HTTP surface and no
management command in the Cartwright checkout. Passwords and the staff TOTP
secret arrive through the environment, never through argv or the file.

The logical dataset is the canonical benchmark spec mirrored in
``socket.json`` (and owned by the benchmark core's dataset document). Every
count can be overridden for a quick validation seed through the environment
variables below (defaults are the canonical full counts):

    BENCH_SEED                        42
    BENCH_PRODUCT_COUNT               2000
    BENCH_VARIANTS_PER_PRODUCT        5
    BENCH_CATEGORY_COUNT              50
    BENCH_HOT_PRODUCT_COUNT           200
    BENCH_COLD_STOCK                  1000000
    BENCH_HOT_STOCK                   100000
    BENCH_CUSTOMER_COUNT              5000
    BENCH_ADDRESSES_PER_CUSTOMER      2
    BENCH_HISTORICAL_ORDER_COUNT      50000
    BENCH_STAFF_POOL_SIZE             64
    BENCH_CUSTOMER_POOL_SIZE          512
    BENCH_PRODUCT_POOL_SIZE           1000
    BENCH_COUPON_ONCE_COUNT           10
    BENCH_COUPON_PERCENT_COUNT        80
    BENCH_COUPON_FIXED_COUNT          10
    BENCH_COUPON_EXPIRED_COUNT        2

Identity is index-deterministic (IDs, slugs, SKUs, usernames, order numbers,
payment ids and TOTP secrets are pure functions of the canonical index), so
the same seed/counts produce the same logical dataset and the recorded fixed
seed names the profile. No RNG draw is needed.

The seed is idempotent on the benchmark marker set (``bench-`` prefixes):
an existing complete seed with matching counts is skipped;
BENCH_FORCE_SEED=1 deletes the marked rows first and recreates them. A
mismatched existing dataset is refused loudly instead of silently accepted.
"""

import base64
import hashlib
import hmac
import json
import os
from datetime import timedelta
from decimal import Decimal
from pathlib import Path

from django.conf import settings
from django.contrib.auth.hashers import make_password
from django.contrib.auth.models import Group, User
from django.db import connection
from django.utils import timezone

from accounts.models import Address, TOTPDevice
from cart.models import Cart
from orders.models import Coupon, Order, OrderItem, PaymentEvent, Refund, ReturnRequest
from products.models import Product, ProductVariant, StockMovement
from shipping.models import ShippingMethod, ShippingRate

PRODUCT_PREFIX = "bench-product-"
CUSTOMER_PREFIX = "bench-customer-"
STAFF_PREFIX = "bench-staff-"
HISTORICAL_PREFIX = "ORD-2024-"

DATASET_SCHEMA = "commerce-bench/dataset/2"
MEDIA_SHA256 = "c414cd0e204de974f73753c7e28d7638e7b3691bb8b1a2bab6b25bb7fed7ce77"
MEDIA_BYTES = 70
IMAGE_RELATIVE_PATH = "products/bench-product.png"

PRICE = Decimal("19.99")
SECOND_PRICE = Decimal("24.99")
CURRENCY = "INR"
STANDARD_SHIPPING = Decimal("49.00")


def env_positive_int(name, default):
    raw = os.environ.get(name)
    if raw is None or raw == "":
        return int(default)
    try:
        value = int(raw)
    except (TypeError, ValueError):
        raise SystemExit(f"[seed] {name} must be a positive integer, got {raw!r}")
    if value <= 0:
        raise SystemExit(f"[seed] {name} must be a positive integer, got {raw!r}")
    return value


BENCH_SEED = env_positive_int("BENCH_SEED", 42)
PRODUCT_COUNT = env_positive_int("BENCH_PRODUCT_COUNT", 2000)
VARIANTS_PER_PRODUCT = env_positive_int("BENCH_VARIANTS_PER_PRODUCT", 5)
CATEGORY_COUNT = env_positive_int("BENCH_CATEGORY_COUNT", 50)
HOT_PRODUCT_COUNT = env_positive_int("BENCH_HOT_PRODUCT_COUNT", 200)
if HOT_PRODUCT_COUNT > PRODUCT_COUNT:
    raise SystemExit(
        f"[seed] BENCH_HOT_PRODUCT_COUNT ({HOT_PRODUCT_COUNT}) must not exceed "
        f"BENCH_PRODUCT_COUNT ({PRODUCT_COUNT})"
    )
COLD_STOCK = env_positive_int("BENCH_COLD_STOCK", 1_000_000)
HOT_STOCK = env_positive_int("BENCH_HOT_STOCK", 100_000)
CUSTOMER_COUNT = env_positive_int("BENCH_CUSTOMER_COUNT", 5000)
ADDRESSES_PER_CUSTOMER = env_positive_int("BENCH_ADDRESSES_PER_CUSTOMER", 2)
HISTORICAL_ORDER_COUNT = env_positive_int("BENCH_HISTORICAL_ORDER_COUNT", 50000)
STAFF_POOL_SIZE = env_positive_int("BENCH_STAFF_POOL_SIZE", 64)
CUSTOMER_POOL_SIZE = min(env_positive_int("BENCH_CUSTOMER_POOL_SIZE", 512), CUSTOMER_COUNT)
PRODUCT_POOL_SIZE = min(env_positive_int("BENCH_PRODUCT_POOL_SIZE", 1000), PRODUCT_COUNT)
# Coupon composition: 10 single-use + 80 percentage + 10 fixed active, plus 2
# expired. The legacy BENCH-ONCE / BENCH-PCT10 / BENCH-FIXED100 handles map to
# the first coupon of each group (see collect_handles).
COUPON_ONCE_COUNT = env_positive_int("BENCH_COUPON_ONCE_COUNT", 10)
COUPON_PERCENT_COUNT = env_positive_int("BENCH_COUPON_PERCENT_COUNT", 80)
COUPON_FIXED_COUNT = env_positive_int("BENCH_COUPON_FIXED_COUNT", 10)
COUPON_EXPIRED_COUNT = env_positive_int("BENCH_COUPON_EXPIRED_COUNT", 2)
COUPON_ACTIVE_COUNT = COUPON_ONCE_COUNT + COUPON_PERCENT_COUNT + COUPON_FIXED_COUNT
DATASET_PROFILE = os.environ.get("BENCH_DATASET_PROFILE") or "canonical"

STAFF_PASSWORD = os.environ.get("BENCH_STAFF_PASSWORD", "")
STAFF_TOTP_SECRET = os.environ.get("BENCH_STAFF_TOTP_SECRET", "")
CUSTOMER_PASSWORD = os.environ.get("BENCH_CUSTOMER_PASSWORD", "")

COUNTS = {
    "categories": CATEGORY_COUNT,
    "products": PRODUCT_COUNT,
    "hot_products": HOT_PRODUCT_COUNT,
    "variants_per_product": VARIANTS_PER_PRODUCT,
    "customers": CUSTOMER_COUNT,
    "addresses_per_customer": ADDRESSES_PER_CUSTOMER,
    "historical_orders": HISTORICAL_ORDER_COUNT,
    "coupons_once": COUPON_ONCE_COUNT,
    "coupons_percent": COUPON_PERCENT_COUNT,
    "coupons_fixed": COUPON_FIXED_COUNT,
    "coupons_expired": COUPON_EXPIRED_COUNT,
}

BENCH_MEDIA_FILE = Path(os.environ.get("BENCH_MEDIA_FILE", "/opt/bench-media/bench-product.png"))
BENCH_IMAGE_PNG = None

# Public fixture constant shared with fixtures/bench_fake_payment.py and
# adapter.js; not a secret. It makes the historical payment ids readable by the
# local fake provider, so admin refund probes on seeded orders are meaningful.
FAKE_PAYMENT_KEY = b"commerce-bench-fake-payment-v1"


def fake_payment_id(gateway_order_id, amount_minor, currency):
    base = f"pay_bench_{gateway_order_id}_{amount_minor}_{currency.upper()}"
    signature = hmac.new(
        FAKE_PAYMENT_KEY, f"payment:{base}".encode("utf-8"), hashlib.sha256
    ).hexdigest()[:8]
    return f"{base}_{signature}"


def load_media():
    """Read and hash-check the canonical shared media file."""
    global BENCH_IMAGE_PNG
    if not BENCH_MEDIA_FILE.exists():
        raise SystemExit(
            f"[seed] canonical media file is missing: {BENCH_MEDIA_FILE} "
            "(mount ../../media at /opt/bench-media or set BENCH_MEDIA_FILE)"
        )
    raw = BENCH_MEDIA_FILE.read_bytes()
    digest = hashlib.sha256(raw).hexdigest()
    if len(raw) != MEDIA_BYTES or digest != MEDIA_SHA256:
        raise SystemExit(
            "[seed] canonical media mismatch: "
            f"{BENCH_MEDIA_FILE} is {len(raw)} bytes sha256={digest}; "
            f"expected {MEDIA_BYTES} bytes sha256={MEDIA_SHA256} (media/MANIFEST.json)"
        )
    BENCH_IMAGE_PNG = raw


def staff_usernames():
    return [f"{STAFF_PREFIX}{index:04d}" for index in range(1, STAFF_POOL_SIZE + 1)]


def derive_staff_totp_secret(username):
    """Unique, deterministic TOTP secret per pool identity.

    Derived from the base fixture secret so a reseed is reproducible without
    storing STAFF_POOL_SIZE independent secrets in the environment. The
    adapter never derives: it receives the exact secret through the handle
    manifest.
    """
    digest = hmac.new(
        STAFF_TOTP_SECRET.encode("utf-8"),
        f"staff-totp:{username}".encode("utf-8"),
        hashlib.sha256,
    ).digest()
    return base64.b32encode(digest).decode("ascii").rstrip("=")


def log(message):
    print(f"[seed] {message}", flush=True)


def force_requested():
    return os.environ.get("BENCH_FORCE_SEED", "0").strip().lower() in ("1", "true", "yes", "on")


def category_for(index):
    return f"Bench Category {((index - 1) % CATEGORY_COUNT) + 1:02d}"


def variant_name(slot):
    if slot == 0:
        return "Small"
    if slot == 1:
        return "Large"
    return f"Variant {slot + 1}"


def variant_suffix(slot):
    if slot == 0:
        return "s"
    if slot == 1:
        return "l"
    return f"v{slot + 1}"


def variant_price(slot):
    return SECOND_PRICE if slot == 1 else PRICE


def stock_for_product(index):
    return HOT_STOCK if index <= HOT_PRODUCT_COUNT else COLD_STOCK


def cleanup():
    """Delete only the benchmark-marked rows, in FK-safe order."""
    log("BENCH_FORCE_SEED=1: removing the marked dataset")
    PaymentEvent.objects.filter(event_id__startswith="bench-hist-").delete()
    Refund.objects.filter(order__user__username__startswith=CUSTOMER_PREFIX).delete()
    ReturnRequest.objects.filter(order__user__username__startswith=CUSTOMER_PREFIX).delete()
    Order.objects.filter(user__username__startswith=CUSTOMER_PREFIX).delete()
    Order.objects.filter(guest_email__startswith="bench-guest-").delete()
    Cart.objects.filter(user__username__startswith=CUSTOMER_PREFIX).delete()
    StockMovement.objects.filter(product__slug__startswith=PRODUCT_PREFIX).delete()
    Product.objects.filter(slug__startswith=PRODUCT_PREFIX).delete()
    Coupon.objects.filter(code__startswith="BENCH-").delete()
    Address.objects.filter(user__username__startswith=CUSTOMER_PREFIX).delete()
    User.objects.filter(username__startswith=CUSTOMER_PREFIX).delete()
    TOTPDevice.objects.filter(user__username__startswith=STAFF_PREFIX).delete()
    User.objects.filter(username__startswith=STAFF_PREFIX).delete()
    legacy_staff = os.environ.get("BENCH_STAFF_USERNAME") or "bench-staff"
    if legacy_staff.startswith("bench-") and not legacy_staff.startswith(STAFF_PREFIX):
        TOTPDevice.objects.filter(user__username=legacy_staff).delete()
        User.objects.filter(username=legacy_staff).delete()
    ShippingMethod.objects.filter(code__startswith="bench-").delete()


def existing_counts():
    """Actual benchmark-marked row counts, used for idempotency checks."""
    return {
        "products": Product.objects.filter(slug__startswith=PRODUCT_PREFIX).count(),
        "variants": ProductVariant.objects.filter(
            product__slug__startswith=PRODUCT_PREFIX
        ).count(),
        "customers": User.objects.filter(username__startswith=CUSTOMER_PREFIX).count(),
        "addresses": Address.objects.filter(
            user__username__startswith=CUSTOMER_PREFIX
        ).count(),
        "historical_orders": Order.objects.filter(
            order_number__startswith=HISTORICAL_PREFIX
        ).count(),
        "staff": User.objects.filter(username__startswith=STAFF_PREFIX).count(),
        "coupons": Coupon.objects.filter(code__startswith="BENCH-").count(),
    }


def verify_existing_counts():
    expected = {
        "products": PRODUCT_COUNT,
        "variants": PRODUCT_COUNT * VARIANTS_PER_PRODUCT,
        "customers": CUSTOMER_COUNT,
        "addresses": CUSTOMER_COUNT * ADDRESSES_PER_CUSTOMER,
        "historical_orders": HISTORICAL_ORDER_COUNT,
        "staff": STAFF_POOL_SIZE,
        "coupons": COUPON_ACTIVE_COUNT + COUPON_EXPIRED_COUNT,
    }
    actual = existing_counts()
    mismatches = [
        f"{key}={actual[key]} (expected {expected[key]})"
        for key in expected
        if actual[key] != expected[key]
    ]
    if mismatches:
        raise SystemExit(
            "[seed] existing benchmark dataset does not match the requested counts: "
            + ", ".join(mismatches)
            + "; run with BENCH_FORCE_SEED=1 to recreate it (or restore a matching snapshot)."
        )


def seed_products():
    media_dir = Path(settings.MEDIA_ROOT) / "products"
    media_dir.mkdir(parents=True, exist_ok=True)
    (Path(settings.MEDIA_ROOT) / IMAGE_RELATIVE_PATH).write_bytes(BENCH_IMAGE_PNG)

    products = []
    for index in range(1, PRODUCT_COUNT + 1):
        stock = stock_for_product(index)
        products.append(
            Product(
                # Explicit pk == canonical index: the adapter can map a numeric
                # productId (1 -> bench-product-00001) and the ids are stable
                # across reseeds. The sequence is advanced after the insert.
                id=index,
                name=f"Bench Product {index:05d}",
                slug=f"{PRODUCT_PREFIX}{index:05d}",
                description=(
                    f"Synthetic benchmark product {index:05d}; "
                    f"category {((index - 1) % CATEGORY_COUNT) + 1:02d}."
                ),
                price=PRICE,
                size=100 + (index % 10),
                stock=stock * VARIANTS_PER_PRODUCT,
                category=category_for(index),
                is_active=True,
                image=IMAGE_RELATIVE_PATH,
            )
        )
    Product.objects.bulk_create(products, batch_size=1000)
    if connection.vendor == "postgresql":
        with connection.cursor() as cursor:
            cursor.execute(
                "SELECT setval(pg_get_serial_sequence('products_products', 'id'), "
                "(SELECT GREATEST(COALESCE(MAX(id), 1), %s) FROM products_products), true)",
                [PRODUCT_COUNT],
            )
    stored = {
        product.slug: product
        for product in Product.objects.filter(slug__startswith=PRODUCT_PREFIX)
    }

    variants = []
    next_variant_id = 1
    for index in range(1, PRODUCT_COUNT + 1):
        product = stored[f"{PRODUCT_PREFIX}{index:05d}"]
        stock = stock_for_product(index)
        for slot in range(VARIANTS_PER_PRODUCT):
            variants.append(
                ProductVariant(
                    id=next_variant_id,
                    product=product,
                    name=variant_name(slot),
                    sku=f"{product.slug}-{variant_suffix(slot)}",
                    price=variant_price(slot),
                    stock=stock,
                    is_active=True,
                    position=slot,
                )
            )
            next_variant_id += 1
    ProductVariant.objects.bulk_create(variants, batch_size=1000)
    if connection.vendor == "postgresql":
        max_variant_id = PRODUCT_COUNT * VARIANTS_PER_PRODUCT
        with connection.cursor() as cursor:
            cursor.execute(
                "SELECT setval(pg_get_serial_sequence('products_productvariant', 'id'), "
                "(SELECT GREATEST(COALESCE(MAX(id), 1), %s) FROM products_productvariant), true)",
                [max_variant_id],
            )
    log(f"products: {len(stored)} with {len(variants)} variants")
    return stored


def seed_customers():
    if not CUSTOMER_PASSWORD:
        raise SystemExit("[seed] BENCH_CUSTOMER_PASSWORD is required")
    # One hash reused by every synthetic account: the password is a fixture,
    # and hashing thousands of rows separately would only slow the seed down.
    password_hash = make_password(CUSTOMER_PASSWORD)
    users = [
        User(
            username=f"{CUSTOMER_PREFIX}{index:05d}",
            email=f"{CUSTOMER_PREFIX}{index:05d}@example.invalid",
            password=password_hash,
            is_active=True,
        )
        for index in range(1, CUSTOMER_COUNT + 1)
    ]
    User.objects.bulk_create(users, batch_size=1000)
    stored = {
        user.username: user
        for user in User.objects.filter(username__startswith=CUSTOMER_PREFIX)
    }

    addresses = []
    for index in range(1, CUSTOMER_COUNT + 1):
        user = stored[f"{CUSTOMER_PREFIX}{index:05d}"]
        for slot in range(ADDRESSES_PER_CUSTOMER):
            addresses.append(
                Address(
                    user=user,
                    label="Home" if slot == 0 else ("Work" if slot == 1 else f"Address {slot + 1}"),
                    line1=f"{index} Bench Street",
                    line2="" if slot == 0 else f"Apt {slot + 1}",
                    city="Mumbai",
                    state="Maharashtra",
                    postal_code="400001",
                    country="IN",
                    phone="9876543210",
                    is_default=slot == 0,
                )
            )
    Address.objects.bulk_create(addresses, batch_size=1000)
    log(f"customers: {len(stored)} with {len(addresses)} addresses")
    return stored


def seed_staff():
    if not STAFF_PASSWORD or not STAFF_TOTP_SECRET:
        raise SystemExit(
            "[seed] BENCH_STAFF_PASSWORD and BENCH_STAFF_TOTP_SECRET are required"
        )
    group, _ = Group.objects.get_or_create(name="admin")
    # One fixture password for the whole pool; hash it once.
    password_hash = make_password(STAFF_PASSWORD)
    usernames = staff_usernames()
    for username in usernames:
        staff, _ = User.objects.get_or_create(username=username)
        staff.email = f"{username}@example.invalid"
        staff.is_staff = True
        staff.is_active = True
        staff.password = password_hash
        staff.save(update_fields=["email", "is_staff", "is_active", "password"])
        staff.groups.add(group)
    stored = {user.username: user for user in User.objects.filter(username__in=usernames)}
    now = timezone.now()
    for username in usernames:
        TOTPDevice.objects.update_or_create(
            user=stored[username],
            defaults={
                "secret": derive_staff_totp_secret(username),
                "enabled": True,
                "confirmed_at": now,
                "last_used_counter": None,
            },
        )
    log(f"staff: {len(usernames)} admin identities with TOTP enrolled")
    return stored[usernames[0]]


def staff_pool_entries():
    """Username + enrolled TOTP secret for every seeded staff identity."""
    users = list(User.objects.filter(username__startswith=STAFF_PREFIX).order_by("username"))
    devices = {
        device.user_id: device
        for device in TOTPDevice.objects.filter(user__in=users, enabled=True)
    }
    entries = []
    for user in users:
        device = devices.get(user.id)
        if device:
            entries.append({"username": user.username, "totpSecret": device.secret})
    return entries


def customer_pool_entries():
    """Username, email and id for the first CUSTOMER_POOL_SIZE seeded customers.

    The harness assigns pool entry n to VU n (1-based) and fails closed for a
    VU past the end (no login) rather than reusing another VU's account.
    """
    return [
        {"username": user.username, "email": user.email, "id": user.id}
        for user in User.objects.filter(username__startswith=CUSTOMER_PREFIX)
        .order_by("username")[:CUSTOMER_POOL_SIZE]
    ]


def coupon_specs():
    """Deterministic coupon composition mirrored by socket.json.

    Group prefixes are stable so the legacy handles can map to the first entry
    of each group: BENCH-ONCE -> BENCH-ONCE-01, BENCH-PCT10 -> BENCH-PCT10-01,
    BENCH-FIXED100 -> BENCH-FIXED100-01.
    """
    specs = []
    for index in range(1, COUPON_ONCE_COUNT + 1):
        specs.append(
            {
                "code": f"BENCH-ONCE-{index:02d}",
                "role": "single_use",
                "discount_type": "percentage",
                "discount_value": Decimal("10.00"),
                "usage_limit": 1,
                "expired": False,
            }
        )
    for index in range(1, COUPON_PERCENT_COUNT + 1):
        specs.append(
            {
                "code": f"BENCH-PCT10-{index:02d}",
                "role": "percentage",
                "discount_type": "percentage",
                "discount_value": Decimal("10.00"),
                "usage_limit": None,
                "expired": False,
            }
        )
    for index in range(1, COUPON_FIXED_COUNT + 1):
        specs.append(
            {
                "code": f"BENCH-FIXED100-{index:02d}",
                "role": "fixed",
                "discount_type": "fixed",
                "discount_value": Decimal("100.00"),
                "usage_limit": None,
                "expired": False,
            }
        )
    for index in range(1, COUPON_EXPIRED_COUNT + 1):
        fixed = index % 2 == 0
        specs.append(
            {
                "code": f"BENCH-EXPIRED-{index}",
                "role": "expired_fixed" if fixed else "expired_percentage",
                "discount_type": "fixed" if fixed else "percentage",
                "discount_value": Decimal("50.00") if fixed else Decimal("10.00"),
                "usage_limit": None,
                "expired": True,
            }
        )
    return specs


def seed_coupons():
    now = timezone.now()
    rows = []
    for spec in coupon_specs():
        rows.append(
            Coupon(
                code=spec["code"],
                discount_type=spec["discount_type"],
                discount_value=spec["discount_value"],
                active=True,
                valid_from=now - timedelta(days=30) if spec["expired"] else now,
                valid_until=now - timedelta(days=1) if spec["expired"] else now + timedelta(days=30),
                usage_limit=spec["usage_limit"],
            )
        )
    Coupon.objects.bulk_create(rows, batch_size=1000)
    log(
        f"coupons: {COUPON_ACTIVE_COUNT} active "
        f"({COUPON_ONCE_COUNT} single-use, {COUPON_PERCENT_COUNT} percentage, "
        f"{COUPON_FIXED_COUNT} fixed) + {COUPON_EXPIRED_COUNT} expired"
    )


def seed_shipping():
    methods = {}
    for code, name, amount in (
        ("bench-standard", "Bench Standard", Decimal("49.00")),
        ("bench-express", "Bench Express", Decimal("149.00")),
        ("bench-economy", "Bench Economy", Decimal("29.00")),
    ):
        method, _ = ShippingMethod.objects.get_or_create(
            code=code, defaults={"name": name, "description": "commerce-bench synthetic"}
        )
        ShippingRate.objects.get_or_create(
            method=method,
            region="",
            postal_code_prefix="",
            defaults={"amount": amount},
        )
        methods[code] = method
    log("shipping: 3 methods with national rates")
    return methods


def seed_historical_orders(customers, products, shipping_methods):
    now = timezone.now()
    orders = []
    for index in range(1, HISTORICAL_ORDER_COUNT + 1):
        customer = customers[
            f"{CUSTOMER_PREFIX}{((index - 1) % CUSTOMER_COUNT) + 1:05d}"
        ]
        amount_minor = int((PRICE + STANDARD_SHIPPING) * 100)
        gateway_order_id = f"order_bench_hist_{index:08d}"
        orders.append(
            Order(
                user=customer,
                guest_email="",
                guest_token=None,
                full_name=f"Bench Customer {((index - 1) % CUSTOMER_COUNT) + 1:05d}",
                phone="9876543210",
                address=f"{((index - 1) % CUSTOMER_COUNT) + 1} Bench Street",
                city="Mumbai",
                state="Maharashtra",
                pincode="400001",
                status="delivered",
                payment_status="captured",
                fulfilment_status="fulfilled",
                payment_method="prepaid",
                total_amount=PRICE + STANDARD_SHIPPING,
                discount_amount=Decimal("0.00"),
                shipping_amount=STANDARD_SHIPPING,
                shipping_method=shipping_methods["bench-standard"],
                shipping_method_code="bench-standard",
                currency=CURRENCY,
                order_number=f"{HISTORICAL_PREFIX}{index:08X}",
                razorpay_order_id=gateway_order_id,
                razorpay_order_minor_units=amount_minor,
                razorpay_payment_id=fake_payment_id(
                    gateway_order_id, amount_minor, CURRENCY
                ),
                paid_at=now,
                fulfilled_at=now,
                shipped_at=now,
                delivered_at=now,
            )
        )
    Order.objects.bulk_create(orders, batch_size=500)
    stored_orders = list(
        Order.objects.filter(order_number__startswith=HISTORICAL_PREFIX).order_by("id")
    )

    variants = {}
    for variant in ProductVariant.objects.filter(
        product__slug__startswith=PRODUCT_PREFIX
    ).order_by("product_id", "position", "id"):
        variants.setdefault(variant.product_id, []).append(variant)

    items = []
    events = []
    for index, order in enumerate(stored_orders, start=1):
        product_index = ((index - 1) % PRODUCT_COUNT) + 1
        product = products[f"{PRODUCT_PREFIX}{product_index:05d}"]
        variant = variants[product.id][0]
        items.append(
            OrderItem(
                order=order,
                product=product,
                variant=variant,
                product_name=product.name,
                sku=variant.sku,
                variant_name=variant.name,
                price=variant.price,
                quantity=1,
                subtotal=variant.price,
                currency=CURRENCY,
            )
        )
        events.append(
            PaymentEvent(
                event_id=f"bench-hist-{index:05d}",
                dedup_key=f"bench-hist-dedup-{index:05d}",
                event_type="payment.captured",
                order=order,
                gateway_payment_id=order.razorpay_payment_id,
                amount=order.total_amount,
                payload={"source": "bench-seed", "order_number": order.order_number},
                outcome="applied",
            )
        )
    OrderItem.objects.bulk_create(items, batch_size=1000)
    PaymentEvent.objects.bulk_create(events, batch_size=1000)
    log(f"historical orders: {len(stored_orders)} with items and captured events")


def collect_handles():
    """Canonical handle -> real Cartwright object for the harness manifest."""
    products = list(
        Product.objects.filter(slug__startswith=PRODUCT_PREFIX).order_by("id")[:PRODUCT_POOL_SIZE]
    )
    product = products[0] if products else None
    order = Order.objects.filter(order_number__startswith=HISTORICAL_PREFIX).order_by("id").first()
    address = Address.objects.filter(user__username__startswith=CUSTOMER_PREFIX).order_by("id").first()
    shipping = ShippingMethod.objects.filter(code="bench-standard").first()
    once = list(Coupon.objects.filter(code__startswith="BENCH-ONCE-").order_by("code"))
    percent = list(Coupon.objects.filter(code__startswith="BENCH-PCT10-").order_by("code"))
    fixed = list(Coupon.objects.filter(code__startswith="BENCH-FIXED100-").order_by("code"))
    coupon = once[0] if once else None
    coupon_percent = percent[0] if percent else None
    coupon_fixed = fixed[0] if fixed else None

    def entry(value, **extra):
        if value in (None, ""):
            return None
        return {"handle": str(value), **extra}

    address_entry = None
    if address is not None:
        customer_index = address.user.username.rsplit("-", 1)[-1]
        address_entry = entry(
            address.id,
            address={
                "label": address.label,
                "line1": address.line1,
                "line2": address.line2,
                "city": address.city,
                "state": address.state,
                "postal_code": address.postal_code,
                "country": address.country,
                "phone": address.phone,
                "full_name": f"Bench Customer {customer_index}",
            },
        )

    return {
        "version": 1,
        "platform": "cartwright",
        "handles": {
            # Cartwright is already 1-based: bench-product-00001 is the first.
            "product": entry(product.slug if product else None, id=product.id if product else None),
            "hotProduct": entry(product.slug if product else None, id=product.id if product else None),
            "order": entry(order.id if order else None, number=order.order_number if order else None),
            "address": address_entry,
            "shippingMethod": entry(shipping.code if shipping else None),
            # First coupon of each group; the legacy code is kept as an alias
            # field so older consumers can map BENCH-ONCE -> BENCH-ONCE-01.
            "coupon": entry(coupon.code if coupon else None, legacyAlias="BENCH-ONCE"),
            "couponPercent": entry(coupon_percent.code if coupon_percent else None, legacyAlias="BENCH-PCT10"),
            "couponFixed": entry(coupon_fixed.code if coupon_fixed else None, legacyAlias="BENCH-FIXED100"),
        },
        # Legacy alias -> first concrete coupon of the group.
        "couponAliases": {
            "BENCH-ONCE": coupon.code if coupon else None,
            "BENCH-PCT10": coupon_percent.code if coupon_percent else None,
            "BENCH-FIXED100": coupon_fixed.code if coupon_fixed else None,
        },
        # Cold product catalogue, bounded by BENCH_PRODUCT_POOL_SIZE. The
        # harness dedupes and validates it; `product`/`hotProduct` stay for
        # compatibility with older manifests. Each entry carries the numeric
        # id first so handleOf() resolves the bare numeric productDetail path.
        "productPool": [{"id": item.id, "slug": item.slug} for item in products],
        # One TOTP identity per admin-capable VU, indexed by VU id.
        "staffPool": staff_pool_entries(),
        # One customer identity per VU, indexed by VU id (same ordering rule).
        "customerPool": customer_pool_entries(),
    }


def dataset_metadata():
    return {
        "schema": "commerce-bench/dataset-seed/1",
        "dataset_schema": DATASET_SCHEMA,
        "platform": "cartwright",
        "seed": BENCH_SEED,
        "profile": DATASET_PROFILE,
        "id_scheme_version": 1,
        "currency": CURRENCY,
        "prices": {"base": str(PRICE), "second_variant": str(SECOND_PRICE)},
        "counts": {
            "categories": CATEGORY_COUNT,
            "products": PRODUCT_COUNT,
            "hot_products": HOT_PRODUCT_COUNT,
            "variants_per_product": VARIANTS_PER_PRODUCT,
            "variants": PRODUCT_COUNT * VARIANTS_PER_PRODUCT,
            "cold_stock_per_variant": COLD_STOCK,
            "hot_stock_per_variant": HOT_STOCK,
            "customers": CUSTOMER_COUNT,
            "addresses_per_customer": ADDRESSES_PER_CUSTOMER,
            "addresses": CUSTOMER_COUNT * ADDRESSES_PER_CUSTOMER,
            "historical_orders": HISTORICAL_ORDER_COUNT,
            "staff_pool_size": STAFF_POOL_SIZE,
            "customer_pool_size": CUSTOMER_POOL_SIZE,
            "product_pool_size": PRODUCT_POOL_SIZE,
            "coupons": COUPON_ACTIVE_COUNT,
            "coupons_once": COUPON_ONCE_COUNT,
            "coupons_percent": COUPON_PERCENT_COUNT,
            "coupons_fixed": COUPON_FIXED_COUNT,
            "coupons_expired": COUPON_EXPIRED_COUNT,
            "shipping_methods": 3,
            "tax_classes": 2,
        },
        "env": {
            "BENCH_SEED": BENCH_SEED,
            "BENCH_PRODUCT_COUNT": PRODUCT_COUNT,
            "BENCH_VARIANTS_PER_PRODUCT": VARIANTS_PER_PRODUCT,
            "BENCH_CATEGORY_COUNT": CATEGORY_COUNT,
            "BENCH_HOT_PRODUCT_COUNT": HOT_PRODUCT_COUNT,
            "BENCH_COLD_STOCK": COLD_STOCK,
            "BENCH_HOT_STOCK": HOT_STOCK,
            "BENCH_CUSTOMER_COUNT": CUSTOMER_COUNT,
            "BENCH_ADDRESSES_PER_CUSTOMER": ADDRESSES_PER_CUSTOMER,
            "BENCH_HISTORICAL_ORDER_COUNT": HISTORICAL_ORDER_COUNT,
            "BENCH_STAFF_POOL_SIZE": STAFF_POOL_SIZE,
            "BENCH_CUSTOMER_POOL_SIZE": CUSTOMER_POOL_SIZE,
            "BENCH_PRODUCT_POOL_SIZE": PRODUCT_POOL_SIZE,
            "BENCH_COUPON_ONCE_COUNT": COUPON_ONCE_COUNT,
            "BENCH_COUPON_PERCENT_COUNT": COUPON_PERCENT_COUNT,
            "BENCH_COUPON_FIXED_COUNT": COUPON_FIXED_COUNT,
            "BENCH_COUPON_EXPIRED_COUNT": COUPON_EXPIRED_COUNT,
        },
        "media": {
            "path": IMAGE_RELATIVE_PATH,
            "source": str(BENCH_MEDIA_FILE),
            "bytes": len(BENCH_IMAGE_PNG),
            "sha256": hashlib.sha256(BENCH_IMAGE_PNG).hexdigest(),
        },
    }


def emit_handles():
    # seed.sh captures this marker and writes fixtures/handles.json (mode 0600).
    print("BENCH_HANDLES=" + json.dumps(collect_handles(), sort_keys=True))


def emit_metadata():
    # seed.sh captures this marker and writes fixtures/dataset-metadata.json.
    print("BENCH_DATASET_META=" + json.dumps(dataset_metadata(), sort_keys=True))


def main():
    # Validate every required fixture input before writing anything, so a
    # missing value cannot leave a half-seeded database behind.
    missing = [
        name
        for name, value in (
            ("BENCH_CUSTOMER_PASSWORD", CUSTOMER_PASSWORD),
            ("BENCH_STAFF_PASSWORD", STAFF_PASSWORD),
            ("BENCH_STAFF_TOTP_SECRET", STAFF_TOTP_SECRET),
        )
        if not value
    ]
    if missing:
        raise SystemExit(f"[seed] missing required environment: {', '.join(missing)}")
    load_media()

    existing = Product.objects.filter(slug__startswith=PRODUCT_PREFIX).count()
    if existing and not force_requested():
        verify_existing_counts()
        log(f"dataset already present ({existing} products, counts match); set BENCH_FORCE_SEED=1 to recreate")
        emit_handles()
        emit_metadata()
        return
    if existing:
        cleanup()

    conflicts = (
        Product.objects.exclude(slug__startswith=PRODUCT_PREFIX)
        .filter(id__lte=PRODUCT_COUNT)
        .count()
    )
    if conflicts:
        raise SystemExit(
            "[seed] refusing: "
            f"{conflicts} non-benchmark product(s) occupy ids 1..{PRODUCT_COUNT}; "
            "use a dedicated benchmark database (or reset the snapshot first)."
        )
    variant_conflicts = (
        ProductVariant.objects.exclude(product__slug__startswith=PRODUCT_PREFIX)
        .filter(id__lte=PRODUCT_COUNT * VARIANTS_PER_PRODUCT)
        .count()
    )
    if variant_conflicts:
        raise SystemExit(
            "[seed] refusing: "
            f"{variant_conflicts} non-benchmark variant(s) occupy ids 1..{PRODUCT_COUNT * VARIANTS_PER_PRODUCT}; "
            "use a dedicated benchmark database (or reset the snapshot first)."
        )

    products = seed_products()
    customers = seed_customers()
    seed_staff()
    seed_coupons()
    shipping = seed_shipping()
    seed_historical_orders(customers, products, shipping)
    emit_handles()
    emit_metadata()
    log(
        f"done seed={BENCH_SEED} profile={DATASET_PROFILE} "
        f"products={PRODUCT_COUNT}x{VARIANTS_PER_PRODUCT} customers={CUSTOMER_COUNT} "
        f"orders={HISTORICAL_ORDER_COUNT} staff_pool={STAFF_POOL_SIZE} "
        f"coupons={COUPON_ACTIVE_COUNT}+{COUPON_EXPIRED_COUNT} expired"
    )


main()
