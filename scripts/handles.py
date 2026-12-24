#!/usr/bin/env python3
"""Builds the k6 handles file in the contract shape from the canonical dataset plus an engine id map.
  handles.py identity DATASET            (ids = dataset ids; harness self-test)
  handles.py build DATASET IDMAP_JSON    (IDMAP: {"products":{dsid:{id,slug,...}}, "variants":{sku:{id,...}},
                                           "categories":{dsid:{id,slug}}, "customers":{email:{id}}, "extra":{...}})
Products come in Zipf rank order. The last ADMIN_POOL products are the admin pool: bulk stock writes go there and
checkout traffic never buys them, so the stock ledger invariant stays exact."""
import json, sys
ADMIN_POOL = 100

def build(ds, idm):
    P = {p["id"]: p for p in ds["products"]}
    miss = []
    def prod(pid, p):
        e = idm["products"].get(pid) if idm else {"id": pid, "slug": p["slug"]}
        if e is None: miss.append(pid); return None
        vs = []
        for v in p["variants"]:
            ev = idm["variants"].get(v["sku"]) if idm else {"id": v["sku"]}
            if ev is None: miss.append(v["sku"]); continue
            vs.append({"sku": v["sku"], "price_minor": v["price_minor"], **ev, "product_id": e["id"]})
        return {"key": pid, "name": p["name"], **e, "variants": vs}
    products = [x for x in (prod(pid, P[pid]) for pid in ds["hot_rank"]) if x]
    race = [x for x in (prod(p["id"], p) for p in ds["race_products"]) if x]
    cats = []
    for c in ds["categories"][10:]:
        e = idm["categories"].get(c["id"]) if idm else {"id": c["id"], "slug": c["slug"]}
        if e: cats.append({"key": c["id"], **e})
    cust = []
    for c in ds["customers"][:2000]:
        e = idm["customers"].get(c["email"], {}) if idm else {"id": c["id"]}
        cust.append({**{k: c[k] for k in ("email", "password", "first_name", "last_name", "phone", "address")}, **e})
    n_pool = min(ADMIN_POOL, max(2, len(products) // 20))   # 100 at full scale; 5 % of products on a small smoke dataset
    pool = products[-n_pool:]
    out = {"products": products, "race": [v for p in race for v in p["variants"]], "race_products": race, "categories": cats,
           "customers": cust, "coupons": {"multi": [c["code"] for c in ds["coupons"] if not c["usage_limit"]],
                                          "single": [c["code"] for c in ds["coupons"] if c["usage_limit"]]},
           "search_terms": ds["search_terms"], "admin_pool_size": n_pool,
           "admin_pool_variants": [v for p in pool for v in p["variants"]], "extra": (idm or {}).get("extra", {})}
    if miss: sys.stderr.write(f"handles: {len(miss)} dataset items have no engine id, e.g. {miss[:5]}\n")
    if len(products) < 0.98 * len(ds["hot_rank"]): sys.exit("handles: more than 2% of products missing in the engine")
    return out

if __name__ == "__main__":
    ds = json.load(open(sys.argv[2]))
    idm = None if sys.argv[1] == "identity" else json.load(open(sys.argv[3]) if sys.argv[3] != "-" else sys.stdin)
    json.dump(build(ds, idm), sys.stdout)
