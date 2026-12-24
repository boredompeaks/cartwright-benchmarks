# Saleor seed: loads the canonical dataset through Saleor's own models (ORM), inside the api container:
#   python3 manage.py shell < /bench-seed/seed.py      env: DATASET, ADMIN_EMAIL, ADMIN_PASSWORD, APP_URL
# Every engine gets the same data; this file only translates it into Saleor's schema. It prints one JSON line.
import json, os, sys, time, base64, datetime as dt
from decimal import Decimal as D
from django.db import transaction, connection
from django.contrib.auth.hashers import make_password
from django.utils.text import slugify
from saleor.channel.models import Channel
from saleor.tax.models import TaxConfiguration, TaxClassCountryRate
from saleor.account.models import User, Address, Group
from saleor.warehouse.models import Warehouse, Stock
from saleor.shipping.models import ShippingZone, ShippingMethod, ShippingMethodChannelListing
from saleor.product.models import (ProductType, Category, Product, ProductVariant, ProductChannelListing, ProductVariantChannelListing)
from saleor.attribute.models import Attribute, AttributeValue, AttributeProduct, AssignedProductAttributeValue
from saleor.discount.models import Voucher, VoucherCode, VoucherChannelListing
from saleor.order.models import Order, OrderLine
from saleor.app.models import App, AppToken
from saleor.webhook.models import Webhook, WebhookEvent
from saleor.permission.models import Permission

T0 = time.time()
ds = json.load(open(os.environ["DATASET"]))
STATES = {"MH": "Maharashtra", "KA": "Karnataka", "TN": "Tamil Nadu", "TG": "Telangana", "DL": "Delhi", "WB": "West Bengal", "GJ": "Gujarat"}
def gid(t, pk): return base64.b64encode(f"{t}:{pk}".encode()).decode()
def amt(minor): return D(minor) / 100
def fields(model): return {f.name for f in model._meta.concrete_fields} | {f.attname for f in model._meta.concrete_fields}
_warned = set()
def only(model, kw):
    f = fields(model); drop = sorted(k for k in kw if k not in f)
    if drop and model.__name__ not in _warned:
        _warned.add(model.__name__); print(f"[seed] {model.__name__}: not in this Saleor version, skipped: {drop}", file=sys.stderr)
    return {k: v for k, v in kw.items() if k in f}
def log(*a): print("[seed]", *a, f"{time.time() - T0:.0f}s", file=sys.stderr, flush=True)

with transaction.atomic():
    ch, _ = Channel.objects.update_or_create(slug="default-channel", defaults=only(Channel, dict(
        name="Bench INR", currency_code="INR", is_active=True, default_country="IN",
        order_mark_as_paid_strategy="transaction_flow", default_transaction_flow_strategy="charge",
        automatically_confirm_all_new_orders=True, allow_unpaid_orders=False,
        automatically_complete_fully_paid_checkouts=True, automatic_completion_delay=1)))   # minutes: backstop for shoppers who pay but never complete
    Channel.objects.exclude(pk=ch.pk).delete()
    tc, _ = TaxConfiguration.objects.get_or_create(channel=ch)
    for k, v in dict(charge_taxes=True, tax_calculation_strategy="FLAT_RATES", prices_entered_with_tax=False, display_gross_prices=True).items():
        if k in fields(TaxConfiguration): setattr(tc, k, v)
    tc.save()
    TaxClassCountryRate.objects.update_or_create(country="IN", tax_class=None, defaults={"rate": D(ds["meta"]["tax_rate_pct"])})
    wa = Address.objects.create(first_name="Bench", last_name="Warehouse", street_address_1="1 MG Road", city="MUMBAI", postal_code="400001", country="IN", country_area="Maharashtra")
    wh = Warehouse.objects.create(**only(Warehouse, dict(name="Bench WH", slug="bench-wh", address=wa, email="wh@bench.example")))
    Warehouse.objects.exclude(pk=wh.pk).delete()                 # migrations create a "Default Warehouse"
    ch.warehouses.add(wh) if hasattr(ch, "warehouses") else wh.channels.add(ch)
    zone = ShippingZone.objects.create(name="India", countries=["IN"])
    zone.warehouses.add(wh); zone.channels.add(ch)
    sm = ShippingMethod.objects.create(**only(ShippingMethod, dict(name="Flat", type="price", shipping_zone=zone, minimum_order_weight=0)))
    ShippingMethodChannelListing.objects.create(shipping_method=sm, channel=ch, currency="INR", price_amount=amt(ds["meta"]["shipping_flat_minor"]), minimum_order_price_amount=D(0))
    log("channel, tax, warehouse, shipping")

    brand = Attribute.objects.create(**only(Attribute, dict(slug="brand", name="Brand", type="PRODUCT_TYPE", input_type="dropdown")))
    bv = {b["id"]: v for b, v in zip(ds["brands"], AttributeValue.objects.bulk_create([AttributeValue(attribute=brand, name=b["name"], slug=b["slug"], sort_order=i) for i, b in enumerate(ds["brands"])]))}
    pt = ProductType.objects.create(**only(ProductType, dict(name="Bench", slug="bench", has_variants=True, is_shipping_required=True, kind="normal")))
    AttributeProduct.objects.create(attribute=brand, product_type=pt)
    cats = {}
    for c in ds["categories"]:
        cats[c["id"]] = Category.objects.create(name=c["name"], slug=c["slug"], parent=cats.get(c["parent"]))
    log("attributes, categories")

    now = dt.datetime.now(dt.timezone.utc)
    allp = ds["products"] + ds["race_products"]
    prods = Product.objects.bulk_create([Product(**only(Product, dict(name=p["name"], slug=p["slug"], product_type=pt, category=cats[p["category"]],
        description={"blocks": [{"type": "paragraph", "data": {"text": p["description"]}}]}, search_index_dirty=True))) for p in allp], batch_size=1000)
    pmap = dict(zip([p["id"] for p in allp], prods))
    ProductChannelListing.objects.bulk_create([ProductChannelListing(**only(ProductChannelListing, dict(product=pmap[p["id"]], channel=ch, currency="INR",
        is_published=p["active"], published_at=now, visible_in_listings=p["active"], available_for_purchase_at=now if p["active"] else None,
        discounted_price_amount=amt(min(v["price_minor"] for v in p["variants"]))))) for p in allp], batch_size=1000)
    AssignedProductAttributeValue.objects.bulk_create([AssignedProductAttributeValue(value=bv[p["brand"]], product=pmap[p["id"]]) for p in allp], batch_size=2000)
    vrows = [(p, v) for p in allp for v in p["variants"]]
    vars_ = ProductVariant.objects.bulk_create([ProductVariant(**only(ProductVariant, dict(product=pmap[p["id"]], sku=v["sku"], name=v["option"]["size"],
        track_inventory=True, sort_order=i))) for i, (p, v) in enumerate(vrows)], batch_size=2000)
    vmap = {v["sku"]: o for (p, v), o in zip(vrows, vars_)}
    ProductVariantChannelListing.objects.bulk_create([ProductVariantChannelListing(**only(ProductVariantChannelListing, dict(variant=vmap[v["sku"]], channel=ch,
        currency="INR", price_amount=amt(v["price_minor"]), discounted_price_amount=amt(v["price_minor"]), cost_price_amount=None))) for p, v in vrows], batch_size=2000)
    Stock.objects.bulk_create([Stock(warehouse=wh, product_variant=vmap[v["sku"]], quantity=v["stock"], quantity_allocated=0) for p, v in vrows], batch_size=2000)
    for p in prods: p.default_variant_id = None
    log(f"{len(prods)} products, {len(vars_)} variants")

    pw = make_password(ds["customers"][0]["password"])     # one PBKDF2 hash, valid for every customer (same password)
    addrs = Address.objects.bulk_create([Address(first_name=c["first_name"], last_name=c["last_name"], street_address_1=c["address"]["line1"],
        city=c["address"]["city"].upper(), postal_code=c["address"]["postal_code"], country="IN", country_area=STATES[c["address"]["state"]],
        phone=c["phone"]) for c in ds["customers"]], batch_size=2000)
    users = User.objects.bulk_create([User(**only(User, dict(email=c["email"], first_name=c["first_name"], last_name=c["last_name"], is_active=True,
        password=pw, default_billing_address=a, default_shipping_address=a, is_confirmed=True))) for c, a in zip(ds["customers"], addrs)], batch_size=2000)
    User.addresses.through.objects.bulk_create([User.addresses.through(user_id=u.pk, address_id=a.pk) for u, a in zip(users, addrs)], batch_size=2000)
    umap = {c["id"]: u for c, u in zip(ds["customers"], users)}
    admin = User.objects.create(email=os.environ["ADMIN_EMAIL"], is_staff=True, is_superuser=True, is_active=True, password=make_password(os.environ["ADMIN_PASSWORD"]))
    # staff see orders only in channels their permission groups grant (3.14+), so the admin gets an unrestricted group
    grp = Group.objects.create(name="Bench admins", restricted_access_to_channels=False)
    grp.permissions.set(Permission.objects.all()); admin.groups.add(grp)
    log(f"{len(users)} customers + admin")

    for c in ds["coupons"]:
        v = Voucher.objects.create(**only(Voucher, dict(name=c["code"], type="entire_order", discount_value_type="percentage" if c["type"] == "percent" else "fixed",
            usage_limit=c["usage_limit"], single_use=False, apply_once_per_customer=False, end_date=dt.datetime.fromisoformat(c["expires_at"]))))
        VoucherCode.objects.create(voucher=v, code=c["code"])
        VoucherChannelListing.objects.create(voucher=v, channel=ch, currency="INR", discount_value=D(c["value"]) if c["type"] == "percent" else amt(c["value"]), min_spent_amount=D(0))
    log("vouchers")

    vprice = {v["sku"]: v["price_minor"] for p, v in vrows}
    ship = amt(ds["meta"]["shipping_flat_minor"])
    B = 2000
    for i in range(0, len(ds["orders"]), B):
        chunk = ds["orders"][i:i + B]
        objs = []
        for o in chunk:
            u = umap[o["customer"]]; tot = amt(o["total_minor"]); net = amt(o["subtotal_minor"] + o["shipping_minor"]); sub = amt(o["subtotal_minor"])
            objs.append(Order(**only(Order, dict(channel=ch, currency="INR", user=u, user_email=u.email, status="fulfilled", origin="checkout",
                created_at=dt.datetime.fromisoformat(o["created_at"]), lines_count=len(o["lines"]), shipping_method=sm, shipping_method_name="Flat",
                billing_address_id=u.default_billing_address_id, shipping_address_id=u.default_shipping_address_id,
                total_net_amount=net, total_gross_amount=tot, undiscounted_total_net_amount=net, undiscounted_total_gross_amount=tot,
                subtotal_net_amount=sub, subtotal_gross_amount=amt(o["subtotal_minor"] + o["tax_minor"]),
                shipping_price_net_amount=ship, shipping_price_gross_amount=ship, base_shipping_price_amount=ship, undiscounted_base_shipping_price_amount=ship,
                total_charged_amount=tot, charge_status="full", authorize_status="full", should_refresh_prices=False))))
        objs = Order.objects.bulk_create(objs)
        lines = []
        for o, ob in zip(chunk, objs):
            for l in o["lines"]:
                v = vmap[l["sku"]]; up = amt(l["unit_price_minor"]); upg = up * D("1.18")
                lines.append(OrderLine(**only(OrderLine, dict(order=ob, variant=v, product_name=l["sku"], variant_name=v.name,
                    product_sku=l["sku"], product_variant_id=gid("ProductVariant", v.pk), is_shipping_required=True, is_gift_card=False,
                    quantity=l["qty"], quantity_fulfilled=l["qty"], currency="INR",
                    unit_price_net_amount=up, unit_price_gross_amount=upg, total_price_net_amount=up * l["qty"], total_price_gross_amount=upg * l["qty"],
                    undiscounted_unit_price_net_amount=up, undiscounted_unit_price_gross_amount=upg,
                    undiscounted_total_price_net_amount=up * l["qty"], undiscounted_total_price_gross_amount=upg * l["qty"],
                    base_unit_price_amount=up, undiscounted_base_unit_price_amount=up, tax_rate=D("0.18")))))
        OrderLine.objects.bulk_create(lines, batch_size=5000)
        log(f"orders {i + len(chunk)}/{len(ds['orders'])}")

    app = App.objects.create(**only(App, dict(name="bench-payments", identifier="bench.payments", is_active=True)))
    app.permissions.add(Permission.objects.get(codename="handle_payments"))
    _, raw = AppToken.objects.create(app=app, name="bench")
    url = os.environ.get("APP_URL", "http://127.0.0.1:3001") + "/saleor"
    sub_init = ("subscription { event { ... on TransactionInitializeSession { action { amount currency actionType } "
                "transaction { id pspReference } sourceObject { __typename ... on Checkout { id } ... on Order { id } } idempotencyKey data } } }")
    sub_proc = ("subscription { event { ... on TransactionProcessSession { action { amount currency actionType } "
                "transaction { id pspReference } sourceObject { __typename ... on Checkout { id } ... on Order { id } } data } } }")
    for name, ev, q in (("init", "transaction_initialize_session", sub_init), ("process", "transaction_process_session", sub_proc)):
        w = Webhook.objects.create(**only(Webhook, dict(app=app, name=name, target_url=url, is_active=True, subscription_query=q)))
        WebhookEvent.objects.create(webhook=w, event_type=ev)
    log("payment app")

from saleor.product.search import update_products_search_vector
ids = list(Product.objects.values_list("id", flat=True))
for i in range(0, len(ids), 500): update_products_search_vector(ids[i:i + 500])
log("search vectors")
print(json.dumps({"app_token": raw, "app_id": gid("App", app.pk), "channel": "default-channel", "admin": os.environ["ADMIN_EMAIL"]}))
