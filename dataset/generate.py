#!/usr/bin/env python3
"""Deterministic canonical dataset. Same seed -> byte-identical JSON on any machine (stdlib only).
Usage: generate.py [--seed 42] [--out .generated/canonical.json] [--scale 1.0]"""
import argparse, hashlib, json, math, os, random, datetime as dt

FIRST = "Aarav Vivaan Aditya Vihaan Arjun Sai Reyansh Krishna Ishaan Shaurya Ananya Diya Aadhya Saanvi Pari Myra Ira Anika Navya Kiara".split()
LAST = "Sharma Verma Iyer Nair Reddy Patel Shah Mehta Gupta Singh Kapoor Rao Das Bose Menon Pillai Joshi Kulkarni Desai Malhotra".split()
CITIES = [("Mumbai", "MH", "400001"), ("Pune", "MH", "411001"), ("Bengaluru", "KA", "560001"), ("Chennai", "TN", "600001"),
          ("Hyderabad", "TG", "500001"), ("Delhi", "DL", "110001"), ("Kolkata", "WB", "700001"), ("Ahmedabad", "GJ", "380001")]
NOUNS = "Kurta Saree Shirt Dupatta Jacket Sneaker Sandal Tote Wallet Watch Lamp Mug Bottle Cushion Rug Planter Notebook Pen Candle Soap".split()
ADJ = "Indigo Saffron Teal Ivory Charcoal Rose Mint Ochre Maroon Sand Slate Olive Coral Plum Pearl Rust Jade Amber Onyx Lilac".split()
SIZES = ["S", "M", "L", "XL", "XXL"]

def build(seed=42, scale=1.0):
    r = random.Random(seed)
    n = lambda x: max(1, int(round(x * scale)))
    NP, NC, NB, NCU, NO, NCO = n(2000), 50, 200, n(5000), n(50000), 100
    epoch = dt.datetime(2026, 1, 1, tzinfo=dt.timezone.utc)
    cats = []
    for i in range(NC):
        parent = None if i < 10 else f"cat-{(i % 10) + 1:03d}"
        cats.append({"id": f"cat-{i+1:03d}", "slug": f"category-{i+1:03d}", "name": f"Category {i+1:03d}", "parent": parent})
    brands = [{"id": f"brand-{i+1:03d}", "slug": f"brand-{i+1:03d}", "name": f"Brand {i+1:03d}"} for i in range(NB)]
    products = []
    for i in range(NP):
        base = r.randrange(29900, 999900, 100)
        pid = f"p-{i+1:05d}"
        active = r.random() >= 0.01                       # 1 % inactive: must be unpurchasable everywhere
        variants = []
        for j, sz in enumerate(SIZES):
            variants.append({"sku": f"SKU-{i+1:05d}-{sz}", "option": {"size": sz},
                             "price_minor": base + j * 5000, "stock": 100000, "weight_g": 200 + 50 * j})
        products.append({"id": pid, "slug": f"product-{i+1:05d}", "name": f"{r.choice(ADJ)} {r.choice(NOUNS)} {i+1:05d}",
                         "description": f"Benchmark product {i+1}.", "category": cats[10 + (i % (NC - 10))]["id"],
                         "brand": brands[i % NB]["id"], "active": active, "variants": variants})
    # race SKUs: low stock, never touched by funnel traffic
    race = []
    for k in range(10):
        race.append({"id": f"race-{k+1:02d}", "slug": f"race-product-{k+1:02d}", "name": f"Race Item {k+1:02d}",
                     "description": "Race-wave target.", "category": cats[10]["id"], "brand": brands[0]["id"], "active": True,
                     "variants": [{"sku": f"RACE-{k+1:02d}", "option": {"size": "M"}, "price_minor": 49900, "stock": 5, "weight_g": 200}]})
    hot = [p["id"] for p in products if p["active"]]
    r.shuffle(hot)                                         # Zipf rank order, so hot items are not just low ids
    customers = []
    for i in range(NCU):
        city, state, pin = CITIES[i % len(CITIES)]
        fn, ln = FIRST[r.randrange(len(FIRST))], LAST[r.randrange(len(LAST))]
        customers.append({"id": f"c-{i+1:05d}", "email": f"customer{i+1:05d}@bench.example", "first_name": fn, "last_name": ln,
                          "password": "Bench-Pass-2026!", "phone": f"+9198{r.randrange(10**7, 10**8)}",
                          "address": {"line1": f"{r.randrange(1, 999)} MG Road", "city": city, "state": state,
                                      "postal_code": pin, "country": "IN"}})
    coupons = []
    for i in range(NCO):
        single = i < 10
        coupons.append({"code": f"BENCH{i+1:03d}" if not single else f"ONCE{i+1:03d}",
                        "type": "percent" if i % 2 == 0 else "fixed", "value": 10 if i % 2 == 0 else 10000,
                        "usage_limit": 1 if single else None, "min_order_minor": 0,
                        "expires_at": (epoch + dt.timedelta(days=730)).isoformat()})
    # historical orders: Zipf-skewed lines, spread over 2026
    w = [1 / math.pow(k + 1, 1.1) for k in range(len(hot))]
    cum, t = [], 0.0
    for x in w: t += x; cum.append(t)
    def zipf():
        u = r.random() * t; lo, hi = 0, len(cum) - 1
        while lo < hi:
            mid = (lo + hi) // 2
            if cum[mid] < u: lo = mid + 1
            else: hi = mid
        return lo
    pidx = {p["id"]: p for p in products}
    orders = []
    for i in range(NO):
        lines = []
        for _ in range(1 + int(r.random() ** 2 * 4)):
            p = pidx[hot[zipf()]]; v = p["variants"][r.randrange(5)]
            lines.append({"sku": v["sku"], "qty": 1 + int(r.random() ** 3 * 3), "unit_price_minor": v["price_minor"]})
        sub = sum(l["qty"] * l["unit_price_minor"] for l in lines)
        orders.append({"id": f"o-{i+1:06d}", "customer": customers[r.randrange(NCU)]["id"],
                       "created_at": (epoch + dt.timedelta(seconds=r.randrange(0, 350 * 86400))).isoformat(),
                       "status": "completed", "lines": lines, "subtotal_minor": sub,
                       "tax_minor": sub * 18 // 100, "shipping_minor": 4900, "total_minor": sub + sub * 18 // 100 + 4900})
    search_terms = sorted({p["name"].split()[1].lower() for p in products} | {p["name"].split()[0].lower() for p in products})
    return {
        "meta": {"seed": seed, "scale": scale, "schema": 2, "currency": "INR", "tax_rate_pct": 18, "shipping_flat_minor": 4900,
                 "zipf_s": 1.1, "counts": {"categories": NC, "brands": NB, "products": NP, "variants": NP * 5,
                 "race_products": len(race), "customers": NCU, "orders": NO, "coupons": NCO, "single_use_coupons": 10}},
        "categories": cats, "brands": brands, "products": products, "race_products": race, "hot_rank": hot,
        "customers": customers, "coupons": coupons, "orders": orders, "search_terms": search_terms,
    }

def main():
    a = argparse.ArgumentParser(); a.add_argument("--seed", type=int, default=42); a.add_argument("--scale", type=float, default=1.0)
    a.add_argument("--out", default=os.path.join(os.path.dirname(os.path.abspath(__file__)), ".generated", "canonical.json"))
    o = a.parse_args()
    data = build(o.seed, o.scale)
    blob = json.dumps(data, sort_keys=True, separators=(",", ":")).encode()
    os.makedirs(os.path.dirname(o.out), exist_ok=True)
    open(o.out, "wb").write(blob)
    h = hashlib.sha256(blob).hexdigest()
    open(o.out + ".sha256", "w").write(f"{h}  {os.path.basename(o.out)}\n")
    print(json.dumps({"out": o.out, "sha256": h, **data["meta"]["counts"]}))

if __name__ == "__main__":
    main()
