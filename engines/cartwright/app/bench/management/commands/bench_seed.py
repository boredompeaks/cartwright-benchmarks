"""manage.py bench_seed DATASET.json: the benchmark's canonical dataset, through Cartwright's own models and services.

Catalogue: one Product per dataset product (category = the dataset category's slug), one ProductVariant per variant
(name = its size, SKU, own price), stock opened through Product.adjust_stock so the stock ledger (StockMovement) holds
every unit from the first one. Customers: Django users (username = email) with their address. Coupons: Coupon rows.
Tax: IN-GST policies with rate rows (IGST 18% across India, CGST 9% + SGST 9% within the seller's state), prices exclusive,
shipping not taxed. Shipping: Cartwright's seed_shipping_methods (standard at the dataset's flat rate). Historical orders:
delivered and paid, amounts as the dataset has them; their stock was taken when they were placed, so no movement.
A staff user with the catalogue, inventory and support roles (no privileged role, so no TOTP) runs the admin API.
Prints one JSON line with what the k6 adapter needs.
"""
import json
import os
import time
from datetime import date
from decimal import Decimal

from django.contrib.auth.models import User
from django.core.management import call_command
from django.core.management.base import BaseCommand
from django.db import transaction
from django.utils.dateparse import parse_datetime

from accounts.models import Address, TOTPDevice
from common import totp
from django.utils import timezone
from common.roles import ROLE_CATALOGUE, ROLE_INVENTORY, ROLE_SUPPORT, sync_role_groups
from orders.models import Coupon, Order, OrderItem
from orders.state import fulfilment_for_status, payment_for_status
from products.models import Product, ProductVariant
from shipping.models import ShippingMethod
from tax.models import TaxPolicy, TaxRate

D2 = Decimal("0.01")


def money(minor):
    return (Decimal(minor) / 100).quantize(D2)


def phone(p):
    return "".join(ch for ch in p if ch.isdigit())[-12:]


class Command(BaseCommand):
    help = "Seed the benchmark dataset"

    def add_arguments(self, parser):
        parser.add_argument("dataset")

    def log(self, t0, msg):
        self.stderr.write(f"[seed {int(time.time() - t0)}s] {msg}")

    def handle(self, *args, **o):
        t0 = time.time()
        ds = json.load(open(o["dataset"]))
        cats = {c["id"]: c["slug"] for c in ds["categories"]}
        tax_pct = Decimal(ds["meta"]["tax_rate_pct"])
        seller = os.environ.get("TAX_SELLER_JURISDICTION", "IN-MH")

        self.log(t0, "tax, shipping")
        with transaction.atomic():
            country = TaxPolicy.objects.create(regime="IN-GST", code="bench-in", version="1", place_of_supply="IN",
                                               seller_jurisdiction=seller, currency="INR", inclusive=False,
                                               shipping_taxability="never", price_display="exclusive",
                                               effective_from=date(2020, 1, 1))
            TaxRate.objects.create(policy=country, tax_kind="igst", rate=tax_pct, applies_to=["merchandise"])
            local = TaxPolicy.objects.create(regime="IN-GST", code="bench-in-local", version="1", place_of_supply=seller,
                                             seller_jurisdiction=seller, currency="INR", inclusive=False,
                                             shipping_taxability="never", price_display="exclusive",
                                             effective_from=date(2020, 1, 1))
            for kind in ("cgst", "sgst"):
                TaxRate.objects.create(policy=local, tax_kind=kind, rate=tax_pct / 2, applies_to=["merchandise"])
        call_command("seed_shipping_methods", standard_amount=str(money(ds["meta"]["shipping_flat_minor"])))
        standard = ShippingMethod.objects.get(code="standard")

        self.log(t0, "catalogue")
        variant_by_sku = {}
        for p in ds["products"] + ds["race_products"]:
            with transaction.atomic():
                prod = Product.objects.create(name=p["name"], slug=p["slug"], description=p["description"],
                                              price=money(min(v["price_minor"] for v in p["variants"])), size=1,
                                              weight_grams=p["variants"][0]["weight_g"], category=cats[p["category"]],
                                              is_active=p.get("active", True))
                vs = []
                for i, v in enumerate(p["variants"]):
                    vs.append(ProductVariant.objects.create(product=prod, name=v["option"]["size"], sku=v["sku"],
                                                            price=money(v["price_minor"]), position=i,
                                                            weight_grams=v["weight_g"], stock=0))
                for v, dv in zip(vs, p["variants"]):
                    if dv["stock"]:
                        prod.adjust_stock(None, dv["stock"], "restock", "bench seed: opening stock", variant=v)
                    variant_by_sku[dv["sku"]] = (prod, v)
        self.log(t0, f"products {len(ds['products']) + len(ds['race_products'])}, variants {len(variant_by_sku)}")

        users = {}
        for c in ds["customers"]:
            u = User.objects.create_user(username=c["email"], email=c["email"], password=c["password"],
                                         first_name=c["first_name"], last_name=c["last_name"])
            a = c["address"]
            Address.objects.create(user=u, line1=a["line1"], city=a["city"], state=a["state"], postal_code=a["postal_code"],
                                   country=a["country"], phone=phone(c["phone"]), is_default=True)
            users[c["id"]] = (u, c)
        self.log(t0, f"customers {len(users)}")

        for c in ds["coupons"]:
            percent = c["type"] == "percent"
            Coupon.objects.create(code=c["code"], discount_type="percentage" if percent else "fixed",
                                  discount_value=Decimal(c["value"]) if percent else money(c["value"]),
                                  minimum_order_amount=money(c.get("min_order_minor", 0)),
                                  valid_from=parse_datetime("2020-01-01T00:00:00+00:00"),
                                  valid_until=parse_datetime(c["expires_at"]), usage_limit=c.get("usage_limit"))
        self.log(t0, f"coupons {len(ds['coupons'])}")

        status = "delivered"
        for n, h in enumerate(ds["orders"], 1):
            u, c = users[h["customer"]]
            a = c["address"]
            with transaction.atomic():
                order = Order.objects.create(
                    user=u, idempotency_key=f"hist-{h['id']}", order_number=f"HIST-{n:06d}", status=status,
                    payment_status=payment_for_status(status), fulfilment_status=fulfilment_for_status(status),
                    full_name=f"{c['first_name']} {c['last_name']}", phone=phone(c["phone"]), address=a["line1"],
                    city=a["city"], state=a["state"], pincode=a["postal_code"], shipping_method=standard,
                    shipping_method_code="standard", shipping_amount=money(h["shipping_minor"]),
                    discount_amount=Decimal("0.00"), tax_amount=money(h["tax_minor"]), tax_inclusive=False,
                    total_amount=money(h["total_minor"]), currency="INR", razorpay_payment_id=f"hist-{h['id']}")
                for ln in h["lines"]:
                    prod, v = variant_by_sku[ln["sku"]]
                    OrderItem.objects.create(order=order, product=prod, variant=v, product_name=prod.name,
                                             variant_name=v.name, sku=v.sku, price=money(ln["unit_price_minor"]),
                                             quantity=ln["qty"], subtotal=money(ln["unit_price_minor"] * ln["qty"]),
                                             currency="INR")
                at = parse_datetime(h["created_at"])
                Order.objects.filter(pk=order.pk).update(created_at=at, paid_at=at, delivered_at=at)
            if n % 500 == 0:
                self.log(t0, f"orders {n}")
        self.log(t0, f"orders {len(ds['orders'])}")

        groups = sync_role_groups()
        staff = User.objects.create_user(username="bench-admin", email="bench-admin@bench.example",
                                         password=os.environ["ADMIN_PASSWORD"], is_staff=True)
        staff.groups.add(groups[ROLE_CATALOGUE], groups[ROLE_INVENTORY], groups[ROLE_SUPPORT])
        # Cartwright requires a second factor for every staff login: an enrolled, confirmed TOTP device. Each run then
        # marks this device trusted (bench_admin_trust), as an operator's own browser would be after one MFA login.
        TOTPDevice.objects.create(user=staff, secret=totp.generate_secret(), enabled=True, confirmed_at=timezone.now())
        self.stdout.write(json.dumps({"bench_seed": {"admin_user": "bench-admin", "shipping_method": "standard",
                                                     "seconds": int(time.time() - t0)}}))
