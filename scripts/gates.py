#!/usr/bin/env python3
"""Validity gates. gates.py pre|post RUN_DIR DATASET. Appends reasons to RUN_DIR/gates.json; a run with any reason is INVALID.
INVALID means the harness, not the engine, failed. Slowness, errors and dropped iterations are results, never gates."""
import csv, json, os, sys

def load(p, d=None):
    return json.load(open(p)) if os.path.exists(p) and os.path.getsize(p) else d

def cpus_of(spec):
    n = 0
    for part in str(spec).split(","):
        a, _, b = part.partition("-"); n += int(b or a) - int(a) + 1
    return n

def main():
    phase, d, ds = sys.argv[1], sys.argv[2], sys.argv[3]
    g = load(os.path.join(d, "gates.json"), {"invalid": [], "checks": {}})
    bad = g["invalid"]; chk = g["checks"]
    canon = json.load(open(ds))["meta"]["counts"]
    if phase == "pre":
        c = load(os.path.join(d, "counts_before.json"), {}) or {}
        want = {"products": canon["products"], "variants": canon["variants"], "customers": canon["customers"], "orders": canon["orders"], "coupons": canon["coupons"]}
        diff = {k: (c.get(k), v) for k, v in want.items() if c.get(k) is not None and int(c[k]) != v}
        missing = [k for k in want if c.get(k) is None]
        chk["counts"] = {"got": c, "want": want}
        if diff: bad.append("restored counts differ from the canonical dataset: " + json.dumps(diff))
        if missing: bad.append("adapter counts() missing keys: " + ",".join(missing))
    else:
        b = load(os.path.join(d, "backlog_start.json"), {}) or {}
        if b.get("backlog_at_start") not in (0, None): bad.append(f"background backlog {b['backlog_at_start']} at window start")
        if b.get("backlog_at_start") is None: bad.append("adapter backlog() returned no number")
        # the adapter contract, checked on every run: hook outputs must have their declared shape
        inv = load(os.path.join(d, "invariants.json"), {}) or {}
        need = ["negative_stock_rows", "oversold_units", "duplicate_captures", "coupon_overburns", "orphan_reservations",
                "ledger_mismatch_rows", "duplicate_orders_per_cart"]
        miss = [k for k in need if not isinstance(inv.get(k), int)]
        if miss: bad.append("adapter invariants() missing or non-integer keys: " + ",".join(miss))
        h = load(os.path.join(d, "run", "handles.json"), {}) or {}
        hm = [k for k in ("products", "categories", "customers", "coupons", "search_terms", "race", "admin_pool_variants") if not h.get(k)]
        if not isinstance(h.get("extra"), dict): hm.append("extra")
        if not hm and not all(p.get("variants") and all(v.get("id") for v in p["variants"]) for p in h["products"]): hm.append("products[].variants[].id")
        if hm: bad.append("adapter handles() missing: " + ",".join(hm))
        topo = load(os.path.join(d, "topology.json"))
        if topo and os.path.exists(os.path.join(d, "stats.csv")):
            ncpu = cpus_of(topo["gen_cpus"]); rows = [r for r in csv.DictReader(open(os.path.join(d, "stats.csv"))) if r["role"] == "loadgen"]
            hot, worst, prev = 0, 0, None
            for r in rows:
                if prev:
                    dt = float(r["ts"]) - float(prev["ts"]); u = (int(r["cpu_ns"]) - int(prev["cpu_ns"])) / 1e9 / dt / ncpu if dt > 0 else 0
                    hot = hot + 1 if u > 0.8 else 0; worst = max(worst, hot)
                prev = r
            chk["loadgen_cpu_hot_seconds"] = worst
            if worst > 10: bad.append(f"load generator above 80% CPU for {worst} s in a row")
            if rows and int(rows[-1]["oom_kill"] or 0) > int(rows[0]["oom_kill"] or 0): bad.append("load generator OOM-killed")
        ex = open(os.path.join(d, "k6_exit")).read().strip() if os.path.exists(os.path.join(d, "k6_exit")) else "missing"
        if ex not in ("0", "99"): bad.append(f"k6 exit {ex}")
        man0 = load(os.path.join(d, "manifest.json"), {}) or {}
        if man0.get("suite") == "contract" and ex != "0": bad.append("adapter contract checks failed (see logs/k6.log)")
        gw = load(os.path.join(d, "gateway_events.json"), {}) or {}
        known = {i["id"] for i in gw.get("intents", [])}
        orders = load(os.path.join(d, "orders.json"), []) or []
        lost = [o["intent"] for o in orders if o.get("intent") and o["intent"] not in known]
        chk["orders_with_unknown_intent"] = len(lost)
        if lost: bad.append(f"{len(lost)} engine payments reference intents the gateway never created (wrong gateway or reset mid-run)")
        net = load(os.path.join(d, "net.json")); man = load(os.path.join(d, "manifest.json"), {}) or {}
        chk["net"] = net
        if man.get("topology") == "vm":
            if not net or not net["rtt_ms"]["n"]: bad.append("RTT to the SUT could not be measured")
            elif net["rtt_ms"]["p95"] > 1.0: bad.append(f"RTT p95 {net['rtt_ms']['p95']} ms > 1 ms between load generator and SUT")
            for h, sk in (net or {}).get("clock_skew_ms", {}).items():
                if sk is None: bad.append(f"clock skew to {h} could not be measured")
                elif abs(sk["offset_ms"]) - sk["bound_ms"] > 50: bad.append(f"clock skew to {h} {sk['offset_ms']} ms (> 50 ms)")
        if os.path.exists(os.path.join(d, "fatal")): bad.append("run aborted: " + open(os.path.join(d, "fatal")).read().strip())
    json.dump(g, open(os.path.join(d, "gates.json"), "w"), indent=1)
    print(json.dumps({"phase": phase, "invalid": bad}))

if __name__ == "__main__":
    main()
