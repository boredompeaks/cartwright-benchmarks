#!/usr/bin/env python3
"""Every published number comes from here, computed from raw files only.
  report.py run RUN_DIR            -> RUN_DIR/metrics.json
  report.py aggregate RESULTS_DIR OUT_DIR  -> tables.json, REPORT.md, table_*.csv"""
import csv, datetime as dt, gzip, json, math, os, statistics as st, sys
from collections import defaultdict

ROOT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..")
FAIL = ("fail", "fail_leak", "fail_500")
KNEE_EXCLUDES = {"fuzz"}   # fixed reporting rule (owner, Dec 24), not a per-run setting: fuzz 5xx are findings, not capacity



def wh_shed(w):
    st = w.get("status") or 0
    return not w.get("bad_signature") and (st == 429 or (st == 503 and w.get("retry_after") is not None))


def undelivered(wh, deliveries):
    """Events first sent in this window that no later attempt delivered (bad-signature sends excluded)."""
    ok = {d.get("event_id") for d in deliveries if 200 <= (d.get("status") or 0) < 300}
    sent = {w.get("event_id") for w in wh if not w.get("attempt") and not w.get("bad_signature")}
    return None if None in sent else len(sent - ok)      # records without event ids cannot be followed

def load_yaml(p):
    import yaml
    return yaml.safe_load(open(p))

def ts(s):
    return dt.datetime.fromisoformat(s.replace("Z", "+00:00")).timestamp()

def pct(xs, p):
    if not xs: return None
    xs = sorted(xs); k = (len(xs) - 1) * p; f = math.floor(k); c = math.ceil(k)
    return xs[f] if f == c else xs[f] + (xs[c] - xs[f]) * (k - f)

def jload(p, default=None):
    if not os.path.exists(p) or not os.path.getsize(p): return default
    with open(p) as f:
        try: return json.load(f)
        except json.JSONDecodeError: return default

def jsave(o, p):
    with open(p, "w") as f: json.dump(o, f, indent=1, default=str)

def read_k6(path):
    """yields (metric, epoch, value, tags) for Point lines"""
    op = gzip.open if path.endswith(".gz") else open
    with op(path, "rt") as f:
        for line in f:
            if '"Point"' not in line: continue
            o = json.loads(line); d = o["data"]
            yield o["metric"], ts(d["time"]), d["value"], d.get("tags") or {}

def stages_of(man, t0):
    ramp = man["ramp_s"]; t = t0 + man["warmup_s"]; out = []
    for i, r in enumerate(man["ladder"]):
        out.append({"step": i, "offered_rps": r, "start": t + ramp, "end": t + man["plateau_s"]}); t += man["plateau_s"]
    return out

def summarize(reqs, dropped, dur):
    """reqs: list of (lat_ms, outcome, bucket). dropped: dropped iterations count."""
    n = len(reqs); oc = defaultdict(int)
    for _, o, _ in reqs: oc[o] += 1
    lats = [l for l, _, _ in reqs]
    tot = n + dropped
    return {"n": n, "rps": round(n / dur, 3) if dur else None, "ok_rps": round(oc["ok"] / dur, 3) if dur else None,
            "p50": pct(lats, .5), "p95": pct(lats, .95), "p99": pct(lats, .99), "p999": pct(lats, .999),
            "ok_pct": 100 * oc["ok"] / tot if tot else None, "rejected_pct": 100 * oc["rejected"] / tot if tot else None,
            "shed_pct": 100 * oc["shed"] / tot if tot else None,
            "true_fail_pct": 100 * (oc["fail"] + oc["fail_leak"] + oc["fail_500"] + dropped) / tot if tot else None,
            "unexpected_4xx_pct": 100 * oc["fail_4xx"] / tot if tot else None,
            "leak": oc["fail_leak"], "fuzz_500": oc["fail_500"], "dropped": dropped, "dropped_pct": 100 * dropped / tot if tot else None}

# A percentile is judged only when at least 5 samples lie beyond it (p95: n >= 100, p99: n >= 500). Below that it is the
# largest sample or two, so one slow admin request at 2 req/s would decide the knee. Failure and drop rates are always judged.
MIN_N = {"p95": 100, "p99": 500}

def passes(s, slo):
    n = s.get("n") or 0
    if s["p95"] is None: return False
    p95_ok = n < MIN_N["p95"] or s["p95"] <= slo["p95_ms"]
    p99_ok = n < MIN_N["p99"] or s["p99"] <= slo["p99_ms"]
    return p95_ok and p99_ok and s["true_fail_pct"] < slo["true_fail_pct"] and s["dropped_pct"] < slo["dropped_pct"]

def res_window(rows, a, b, ncpu):
    """per role: cpu % of one core (avg, peak 1s), rss peak MB, mem peak MB, oom kills"""
    by = defaultdict(list)
    for r in rows:
        if a <= r["ts"] <= b: by[r["unit"]].append(r)
    role = defaultdict(lambda: {"cpu_avg": 0.0, "cpu_peak": 0.0, "rss_peak_mb": 0.0, "mem_peak_mb": 0.0, "oom": 0})
    tot_rss = defaultdict(float)
    for u, xs in by.items():
        xs.sort(key=lambda r: r["ts"]); R = role[xs[0]["role"]]
        if len(xs) > 1:
            span = xs[-1]["ts"] - xs[0]["ts"]
            R["cpu_avg"] += 100 * (xs[-1]["cpu_ns"] - xs[0]["cpu_ns"]) / 1e9 / span if span else 0
            peak = max(100 * (y["cpu_ns"] - x["cpu_ns"]) / 1e9 / max(y["ts"] - x["ts"], 1e-3) for x, y in zip(xs, xs[1:]))
            R["cpu_peak"] = max(R["cpu_peak"], peak)
        R["rss_peak_mb"] += max(x["rss_bytes"] for x in xs) / 2**20
        R["mem_peak_mb"] += max(x["mem_bytes"] for x in xs) / 2**20
        R["oom"] += xs[-1]["oom_kill"] - xs[0]["oom_kill"]
        for x in xs:
            if R is not None and xs[0]["role"] in ("app", "worker", "db", "cache"): tot_rss[round(x["ts"])] += x["rss_bytes"] / 2**20
    out = {k: {kk: round(vv, 1) for kk, vv in v.items()} for k, v in role.items()}
    out["sut_total_rss_peak_mb"] = round(max(tot_rss.values()), 1) if tot_rss else None
    return out

def read_stats(p):
    if not os.path.exists(p): return []
    out = []
    for r in csv.DictReader(open(p)):
        out.append({"ts": float(r["ts"]), "unit": r["unit"], "role": r["role"], "cpu_ns": int(r["cpu_ns"]),
                    "mem_bytes": int(r["mem_bytes"]), "rss_bytes": int(r["rss_bytes"]), "oom_kill": int(r["oom_kill"] or 0)})
    return out

def db_diff(b, a, kind, orders):
    if not b or not a: return None
    k = 1000 / orders if orders else None
    if kind == "mysql":
        S0, S1 = b["status"], a["status"]; d = lambda n: int(S1.get(n, 0)) - int(S0.get(n, 0))
        rr, rd = d("Innodb_buffer_pool_read_requests"), d("Innodb_buffer_pool_reads")
        out = {"engine": "mysql", "ins": d("Innodb_rows_inserted"), "upd": d("Innodb_rows_updated"), "del": d("Innodb_rows_deleted"),
               "full_scan_rows": d("Handler_read_rnd_next"), "select_scan": d("Select_scan"),
               "cache_hit_pct": 100 * (rr - rd) / rr if rr else None, "wal_bytes": d("Innodb_os_log_written"),
               "lock_wait_ms_engine": d("Innodb_row_lock_time"), "deadlocks": (a.get("deadlocks") or 0) - (b.get("deadlocks") or 0),
               "rollbacks": d("Com_rollback"), "dead_tuples": None, "autovacuum": None}
    else:
        T0 = {t["t"]: t for t in b["tables"]}; ins = upd = dl = 0; hit = rd = 0; av = 0; hot = []
        for t in a["tables"]:
            o = T0.get(t["t"]);
            if not o: continue
            di = {x: t[x] - o[x] for x in ("ins", "upd", "del", "seq_scan", "idx_scan", "heap_hit", "heap_read", "autovacuum", "seq_tup_read")}
            ins += di["ins"]; upd += di["upd"]; dl += di["del"]; hit += di["heap_hit"]; rd += di["heap_read"]; av += di["autovacuum"]
            if di["seq_scan"] > 100 and di["seq_scan"] > di["idx_scan"] and t["live"] > 1000:
                hot.append({"table": t["t"], "seq_scan": di["seq_scan"], "idx_scan": di["idx_scan"], "seq_tup_read": di["seq_tup_read"]})
        dead = sum(t["dead"] for t in a["tables"])
        out = {"engine": "pg", "ins": ins, "upd": upd, "del": dl, "dead_tuples": dead, "autovacuum": av,
               "cache_hit_pct": 100 * hit / (hit + rd) if hit + rd else None, "seq_scan_flags": sorted(hot, key=lambda x: -x["seq_scan"])[:5],
               "wal_bytes": (a["wal"]["wal_bytes"] - b["wal"]["wal_bytes"]) if a.get("wal") else None,
               "deadlocks": a["db"]["deadlocks"] - b["db"]["deadlocks"], "rollbacks": a["db"]["xact_rollback"] - b["db"]["xact_rollback"],
               "conflicts": a["db"]["conflicts"] - b["db"]["conflicts"], "settings": a.get("settings")}
    S0 = {s["q"]: s for s in (b.get("statements") or [])}; slow = []
    for s in a.get("statements") or []:
        o = S0.get(s["q"], {"calls": 0, "total_exec_time": 0}); calls = s["calls"] - o["calls"]
        if calls > 0:
            mean = (s["total_exec_time"] - o["total_exec_time"]) / calls
            if mean > 50: slow.append({"q": s["q"][:160], "calls": calls, "mean_ms": round(mean, 1)})
    out["slow_queries_gt50ms"] = len(slow); out["slow_top3"] = sorted(slow, key=lambda x: -x["mean_ms"] * x["calls"])[:3]
    for x in ("ins", "upd", "del"): out[x + "_per_1k_orders"] = round(out[x] * k, 1) if k else None
    out["wal_bytes_per_1k_orders"] = round(out["wal_bytes"] * k) if k and out.get("wal_bytes") is not None else None
    return out

def recovery(gw, orders):
    """share of fault-injected, confirmed intents that the engine marked paid within 60 s of the confirm"""
    if not gw: return None
    paid = {o.get("intent"): o.get("paid_at") for o in orders if o.get("intent")}
    first_ok = {}
    for e in gw.get("events", []):
        if e["type"] == "payment_intent.succeeded": first_ok.setdefault(e["data"]["intent_id"], e["created"] / 1000)
    faulty = [i for i in gw.get("intents", []) if i.get("fault") and i["status"] == "succeeded"]
    if not faulty: return {"faulted": 0, "recovered": 0, "rate_pct": None}
    rec = sum(1 for i in faulty if paid.get(i["id"]) and first_ok.get(i["id"]) and paid[i["id"]] - first_ok[i["id"]] <= 60 + 15)
    by = defaultdict(lambda: [0, 0])
    for i in faulty:
        by[i["fault"]][0] += 1
        if paid.get(i["id"]) and first_ok.get(i["id"]) and paid[i["id"]] - first_ok[i["id"]] <= 75: by[i["fault"]][1] += 1
    return {"faulted": len(faulty), "recovered": rec, "rate_pct": round(100 * rec / len(faulty), 2), "by_fault": dict(by)}

def run(d):
    man = jload(os.path.join(d, "manifest.json")); cfg = man["bench"]
    k6p = os.path.join(d, "k6.json.gz")
    pts = defaultdict(list); drops = []; t0 = None; races = defaultdict(int); iters = defaultdict(float); empties = []; iter_pts = []; admin_iter = []; jreq = []; jops = defaultdict(float)
    for m, t, v, tags in read_k6(k6p):
        t0 = t if t0 is None or t < t0 else t0
        if m == "lat": pts[tags.get("svc", "internal")].append((t, v, tags.get("outcome"), tags.get("bucket"), tags.get("cls")))
        elif m == "dropped_iterations": drops.append((t, v, tags.get("scenario")))
        elif m == "race_outcomes": races[(tags.get("race"), tags.get("result"))] += v
        elif m == "iterations": iters[tags.get("scenario")] += v; iter_pts.append((t, v, tags.get("scenario")))
        elif m == "webhook_replay_empty": empties.append(t)
        elif m == "iteration_duration" and tags.get("scenario") == "admin": admin_iter.append((t, v))
        elif m == "journey_requests": jreq.append((t, v, tags.get("bucket"), tags.get("op")))
        elif m == "journey_ops": jops[(tags.get("bucket"), tags.get("op"))] += v
    out = {"run": os.path.basename(d), "ladder": man.get("ladder"), "buckets": man.get("buckets") or "all", "engine": man["engine"], "tier": man["tier"], "mode": man["mode"], "trial": man["trial"],
           "suite": man.get("suite", "funnel"), "valid": True, "invalid_reasons": []}
    gates = jload(os.path.join(d, "gates.json"), {})
    if gates.get("invalid"): out["valid"] = False; out["invalid_reasons"] = gates["invalid"]
    out["k6_exit"] = int(open(os.path.join(d, "k6_exit")).read().strip()) if os.path.exists(os.path.join(d, "k6_exit")) else None
    if out["k6_exit"] not in (0, 99, None):                    # 99 = thresholds crossed, which is a result, not a harness failure
        out["valid"] = False; out["invalid_reasons"].append(f"k6 exit {out['k6_exit']}")
    orders = jload(os.path.join(d, "orders.json"), []) or []
    gw = jload(os.path.join(d, "gateway_events.json"))
    stats = read_stats(os.path.join(d, "stats.csv")); ncpu = (jload(os.path.join(d, "collect_meta.json"), {}) or {}).get("ncpu", 1)
    if out["suite"] == "contract":
        out["contract"] = (jload(os.path.join(d, "k6_summary.json"), {}) or {}).get("root_group", {})
        jsave(out, os.path.join(d, "metrics.json")); return out
    if out["suite"] == "races":
        out["races"] = {f"{k[0]}:{k[1]}": int(v) for k, v in sorted(races.items())}
        out["invariants"] = jload(os.path.join(d, "invariants.json"))
        jsave(out, os.path.join(d, "metrics.json")); return out
    stages = stages_of(man, t0)
    slo = cfg["slo"]; out["stages"] = []
    deliveries = (gw or {}).get("deliveries", [])
    for s in stages:
        a, b = s["start"], s["end"]; dur = b - a
        sel = [x for x in pts["internal"] if a <= x[0] < b]
        drop = sum(v for t, v, _ in drops if a <= t < b)
        agg = summarize([(x[1], x[2], x[3]) for x in sel], drop, dur)
        by_cls = {}
        for c in sorted({x[4] for x in sel}):
            by_cls[c] = summarize([(x[1], x[2], x[3]) for x in sel if x[4] == c], 0, dur)
        gsel = [x for x in pts["gateway"] if a <= x[0] < b and x[4] == "payment_gateway"]
        by_cls["payment_gateway"] = summarize([(x[1], x[2], x[3]) for x in gsel], 0, dur)
        wh = [w for w in deliveries if a <= w["at"] / 1000 < b]
        first = [w for w in wh if not w.get("attempt")]          # retries are the gateway re-sending, not new traffic
        by_cls["webhook"] = {"n": len(wh), "first_attempts": len(first), "retries": len(wh) - len(first),
                             "retry_pct": 100 * (len(wh) - len(first)) / len(wh) if wh else None, "rps": round(len(wh) / dur, 3), "p50": pct([w["ms"] for w in wh], .5), "p95": pct([w["ms"] for w in wh], .95),
                             "p99": pct([w["ms"] for w in wh], .99), "p999": pct([w["ms"] for w in wh], .999),
                             # a refusal under load (429, or 503 with Retry-After) is shed, as for any request; the gateway retries it.
                             # Deliveries recorded before Dec 25 carry no retry_after, so their 503s stay failures (the strict reading).
                             "shed_pct": 100 * sum(1 for w in wh if wh_shed(w)) / len(wh) if wh else None,
                             "true_fail_pct": 100 * sum(1 for w in wh if not (200 <= (w["status"] or 0) < 300) and not w.get("bad_signature") and not wh_shed(w)) / len(wh) if wh else None,
                             # events whose payment never reached the engine by the end of the run, after every retry
                             "undelivered": undelivered(wh, deliveries),
                             "rejected_pct": 100 * sum(1 for w in wh if w.get("bad_signature") and 400 <= (w["status"] or 0) < 500) / len(wh) if wh else None}
        # Mix = requests the workload asked for: engine requests, the shopper's gateway confirm, and FIRST webhook deliveries.
        # Organic payment webhooks belong to checkout, replays to the webhook bucket; retries are excluded so an engine that
        # answers 5xx under load (and so draws retries) cannot move its own mix or fail the gate.
        mix = defaultdict(int)
        for x in sel: mix[x[3]] += 1
        mix["checkout"] += len(gsel)
        mix["webhook"] = sum(1 for w in first if w.get("replay")); mix["checkout"] += sum(1 for w in first if not w.get("replay"))
        tot = sum(mix.values())
        mix_pct = {k: round(100 * v / tot, 2) for k, v in mix.items()} if tot else {}
        empty = sum(1 for t in empties if a <= t < b)
        # replays need paid intents to exist; while the gateway has none (short warm-up) the webhook share is a harness
        # artefact, so that bucket is left out of this plateau's gate and the plateau says so
        mix_dev = max([abs(mix_pct.get(k, 0) - 100 * v) for k, v in cfg["mix"].items() if not (k == "webhook" and empty)] or [0])
        od = [o for o in orders if a <= (o.get("created_at") or 0) < b]
        paid = [o for o in od if o.get("paid_at")]
        # Headline knee (owner's decision, fixed rule KNEE_EXCLUDES): the SLO is judged on all traffic except the listed
        # buckets (fuzz), so hostile-input 5xx are reported as correctness findings (Tables A and D), not as capacity.
        # The spec's original rule (all traffic) is kept beside it as passes_slo_all / knee_all_traffic_rps.
        ex = KNEE_EXCLUDES
        agg_k = summarize([(x[1], x[2], x[3]) for x in sel if x[3] not in ex], drop, dur)
        s.update({"aggregate": agg_k, "aggregate_all": agg, "passes_slo_all": passes(agg, slo), "webhook_replays_empty": empty,
                  "by_cls": by_cls, "passes_slo": passes(agg_k, slo), "mix_pct": mix_pct, "mix_max_dev_pp": round(mix_dev, 2),
                  "orders_per_min_db": round(60 * len(od) / dur, 2), "paid_orders_per_min_db": round(60 * len(paid) / dur, 2),
                  "resources": res_window(stats, a, b, ncpu)})
        # counters logged on every step (owner, Dec 24): the admin load in requests and in operations, and how many requests
        # each percentile was judged on, so a small-sample p99 (like a 68-request step) is visible in the record
        s["counters"] = {"admin_requests": sum(1 for x in sel if x[3] == "admin"),
                         "admin_ops": sum(v for t, v, sc in iter_pts if sc == "admin" and a <= t < b),
                         "admin_op_ms": {"p50": pct([v for t, v in admin_iter if a <= t < b], .5), "p95": pct([v for t, v in admin_iter if a <= t < b], .95)},
                         "p99_sample_count": agg_k["n"], "p95_judged": agg_k["n"] >= MIN_N["p95"], "p99_judged": agg_k["n"] >= MIN_N["p99"]}
        out["stages"].append(s)
    knee = None
    for s in out["stages"]:
        if s["passes_slo"]: knee = s
        else: break
    # requests per iteration, measured on the steps the engine held: past the knee journeys abort early and the ratio
    # would describe the overload, not the adapter. Same counting rule as the mix above, so calibration closes the loop.
    held = [(s["start"], s["end"]) for s in out["stages"] if s["passes_slo"]] or [(s["start"], s["end"]) for s in out["stages"]] or [(-1e18, 1e18)]
    inw = lambda t: any(a <= t <= b for a, b in held)
    reqs = defaultdict(int); its = defaultdict(float)
    for x in pts["internal"] + pts["gateway"]:
        if x[4] not in ("barrier", "webhook_trigger") and inw(x[0]): reqs[x[3]] += 1
    reqs["checkout"] += sum(1 for w in deliveries if not w.get("attempt") and not w.get("replay") and inw(w.get("at", 0) / 1000))
    for t, v, sc in iter_pts:
        if inw(t): its[sc] += v
    out["req_per_iter"] = {b: round(reqs[b] / its[b], 3) for b in its if its[b] and b != "webhook"}
    out["req_iter_counts"] = {b: [reqs[b], its[b]] for b in its if its[b] and b != "webhook"}   # lets calibrate.py pool probes
    # A bucket whose journeys name their kind (admin): a probe completes only a handful of its journeys on the held steps, so
    # the ratio above is mostly luck in which kinds came up. Its size is instead each kind's share of all the bucket's
    # journeys in the probe (the kind is drawn at random, whatever the load) times that kind's mean size on the held steps
    # (on every step if the held steps have fewer than 3 of it: a kind's size does not depend on the load unless it aborts).
    # The shares come from journey_ops, counted when the kind is chosen: a long kind (a 20-request batch) that outlasts an
    # overloaded step never records its size, so counting finished journeys would under-count it.
    kinds = defaultdict(list)
    for t, v, b, op in jreq:
        if op: kinds[b].append((t, v, op))
    for b, js in kinds.items():
        starts = {op: c for (bb, op), c in jops.items() if bb == b}
        n = sum(starts.values()) or len(js); est = 0.0; w = 0.0
        for op in {o for _, _, o in js} | set(starts):
            al = [v for _, v, o in js if o == op]; hd = [v for t, v, o in js if o == op and inw(t)]
            sz = hd if len(hd) >= 3 else al
            if not sz: continue   # a kind that never finished cannot be sized: the mean is over the kinds that did
            f = starts.get(op, len(al)) / n; est += f * (sum(sz) / len(sz)); w += f
        if w: est /= w
        out["req_per_iter"][b] = round(est, 3); out["req_iter_counts"][b] = [est * n, n]
    out["knee_offered_rps"] = knee["offered_rps"] if knee else None
    out["counters"] = {k: sum(s["counters"][k] for s in out["stages"]) for k in ("admin_requests", "admin_ops")}
    out["counters"]["p99_sample_count_min_step"] = min((s["counters"]["p99_sample_count"] for s in out["stages"]), default=0)
    out["counters"]["steps_with_p99_not_judged"] = sum(1 for s in out["stages"] if not s["counters"]["p99_judged"])
    kn = None
    for s in out["stages"]:
        if s["passes_slo_all"]: kn = s
        else: break
    out["knee_all_traffic_rps"] = kn["offered_rps"] if kn else None     # the spec's original rule, fuzz 5xx included
    # fuzz findings are counted only on steps the engine still held (headline SLO met): a timeout while it is collapsing
    # under load is a capacity result, already in the knee, not a correctness finding about hostile input
    held = [s for s in out["stages"] if s["passes_slo"]] or out["stages"][:1]
    fz = [x for x in pts["internal"] if x[3] == "fuzz" and any(s["start"] - man["ramp_s"] <= x[0] <= s["end"] for s in held)]
    # fail_500: a 5xx with nothing internal in the body (runs before Dec 25 recorded these as fail_leak); leaks: a stack
    # trace, SQL or error internals in the body, whatever the status; fail_timeout: no answer
    out["fuzz_findings"] = {"requests": len(fz), "fail_timeout": sum(1 for x in fz if x[2] == "fail"),
                            "fail_500": sum(1 for x in fz if x[2] == "fail_500"), "leaks": sum(1 for x in fz if x[2] == "fail_leak")}
    out["knee_step"] = knee["step"] if knee else None
    # The mix gate is judged over the whole window's sustained plateaus (dropped < 1 %): a bucket with few, large
    # operations (Saleor's 20-request bulk price) is noisy per plateau but must land on its share over the window.
    # Under overload buckets drop unevenly, and that is a result, not a harness fault.
    # Only steps the engine held (headline SLO met) count: past the knee, slow journeys finish fewer requests per bucket, so
    # the realized mix drifts because of the engine, which is a result (smoke: Medusa at 2x its knee), not a harness fault.
    # The same holds for an engine that sheds (its own limiter or admission control, in a defense mode): a journey stops
    # at the refused request, so steps with 1 % or more shed are the engine's result too, not a harness fault.
    sus = [s for s in out["stages"] if s["aggregate"]["n"] > 100 and s["aggregate"]["dropped_pct"] < 1 and s["passes_slo"]
           and (s["aggregate"]["shed_pct"] or 0) < 1] \
          or [s for s in out["stages"][:1] if s["aggregate"]["n"] > 100]
    tot = defaultdict(float)
    for s in sus:
        n = s["aggregate"]["n"]
        for k, v in s["mix_pct"].items(): tot[k] += v * n
    T = sum(tot.values())
    out["window_mix_pct"] = {k: round(100 * v / T, 2) for k, v in tot.items()} if T else {}
    empty_any = any(s["webhook_replays_empty"] for s in sus)
    out["window_mix_max_dev_pp"] = round(max([abs(out["window_mix_pct"].get(k, 0) - 100 * v) for k, v in cfg["mix"].items()
                                             if not (k == "webhook" and empty_any)] or [0]), 2) if T else None
    # A bucket whose journey is many requests (checkout ~9, cart ~3) arrives in few, large units, so its share has sampling
    # noise: with n journeys its sd is about share/sqrt(n). Single-request buckets absorb the noise of the clustered ones in
    # proportion to their share. A bucket fails only if it is off by more than 2 pp AND by more than 3 sd: off by sampling
    # alone is not a harness fault; off because calibration or the scheduler is wrong is.
    win = [(s["start"], s["end"]) for s in sus]
    nit = defaultdict(float)
    for t, v, sc in iter_pts:
        if any(a <= t <= b for a, b in win): nit[sc] += v
    rpi = {k: (tot.get(k, 0) / 100) / nit[k] if nit.get(k) else 1 for k in cfg["mix"]}
    # Journeys differ in size (an admin operation is 1 request or a 100-SKU batch), so a share made of few, uneven units is
    # noisier than its mean size suggests. Under the planned mix a bucket's requests are a compound Poisson sum: lam journeys
    # expected (share x requests / requests per journey), each of size X, so the share's variance is share^2 *
    # E[X^2] / (E[X]^2 * lam). E[X^2]/E[X]^2 comes from the journey sizes recorded in the window (journey_requests); a run
    # without them uses 1 (every journey the same size). lam uses the calibration the run was driven with.
    s1, s2, nj = defaultdict(float), defaultdict(float), defaultdict(int)
    for t, v, b, *_ in jreq:
        if any(a <= t <= c for a, c in win): s1[b] += v; s2[b] += v * v; nj[b] += 1
    cal0 = man.get("calibration") or {}
    def rel_var(k):   # variance of the bucket's share, divided by share^2
        r = cal0.get(k) or rpi[k] or 1
        lam = cfg["mix"][k] * (T / 100) / r
        ratio = nj[k] * s2[k] / (s1[k] ** 2) if s1.get(k) else 1
        return ratio / lam if lam > 0 else 0
    clustered = [k for k in cfg["mix"] if rpi[k] > 1.5]
    var_c = sum((cfg["mix"][k] ** 2) * rel_var(k) for k in clustered)
    p_u = sum(v for k, v in cfg["mix"].items() if k not in clustered) or 1
    sd = {}
    for k, v in cfg["mix"].items():
        own = v * v * rel_var(k)
        sd[k] = 100 * ((own if k in clustered else own + (v / p_u) ** 2 * var_c) ** 0.5)
    out["window_mix_sd_pp"] = {k: round(x, 2) for k, x in sd.items()}
    off = [k for k, v in cfg["mix"].items() if T and out["buckets"] == "all" and not (k == "webhook" and empty_any)
           and abs(out["window_mix_pct"].get(k, 0) - 100 * v) > max(cfg["mix_tolerance_pp"], 3 * sd[k])]
    # calibration drift: the run's own requests per journey against the calibration it was driven with. A gap over 15 % in a
    # bucket with 30+ journeys means the offered mix was wrong (stale calibration, a changed adapter), a harness fault.
    cal = man.get("calibration") or {}
    # Journey length varies (a cart session is roughly geometric), so both the calibration and this run carry sampling
    # error: sd of a mean of n journeys ~ sqrt(r(r-1)/n). Drift = more than 15 % AND more than 3 sd of the difference.
    def drifted(k):
        r, n = cal[k], nit.get(k, 0)
        if n < 30: return False
        return abs(rpi[k] - r) > max(0.15 * r, 3 * (2 * r * max(r - 1, 0) / n) ** 0.5)
    drift = [k for k in cfg["mix"] if k in cal and drifted(k)] if out["buckets"] == "all" else []   # single-bucket runs are diagnostics
    out["calibration_drift"] = {k: {"calibrated": cal[k], "measured": round(rpi[k], 3)} for k in drift}
    if drift:
        out["valid"] = False
        out["invalid_reasons"].append("calibration drift (re-calibrate): " + ", ".join(f"{k} {round(rpi[k], 2)} vs {cal[k]} requests per journey" for k in drift))
    if off:
        out["mix_warning"] = "realized mix off by more than 2 pp and 3 sd of sampling noise: " + ", ".join(
            f"{k} {out['window_mix_pct'].get(k, 0)}% vs {round(100 * cfg['mix'][k], 1)}% (sd {round(sd[k], 2)})" for k in off)
        out["valid"] = False; out["invalid_reasons"].append(out["mix_warning"])
    # idle: samples before k6 start
    idle = [r for r in stats if r["ts"] < t0 - 1]
    out["idle"] = res_window(idle, -1, t0, ncpu) if idle else None
    w0, w1 = stages[0]["start"] - man["ramp_s"], stages[-1]["end"]
    out["window"] = {"resources": res_window(stats, w0, w1, ncpu)}
    act = [r for r in csv.DictReader(open(os.path.join(d, "dbact.csv")))] if os.path.exists(os.path.join(d, "dbact.csv")) else []
    actw = [r for r in act if w0 <= float(r["ts"]) <= w1]
    if actw:
        tc = [int(r["total"]) for r in actw]
        out["window"]["db_conns"] = {"avg": round(st.mean(tc), 1), "peak": max(tc)}
        out["window"]["lock_wait_ms_sampled"] = 1000 * sum(int(r["lock_waiting"] or 0) for r in actw)
    wo = [o for o in orders if w0 <= (o.get("created_at") or 0) <= w1]
    out["window"]["orders"] = len(wo); out["window"]["paid_orders"] = sum(1 for o in wo if o.get("paid_at"))
    out["db"] = db_diff(jload(os.path.join(d, "catalog_before.json")), jload(os.path.join(d, "catalog_after.json")), man.get("db_kind", "pg"), len(wo))
    out["db_kind"] = man.get("db_kind", "pg")
    out["invariants"] = jload(os.path.join(d, "invariants.json"))
    out["webhook_recovery"] = recovery(gw, orders)
    out["gateway_stats"] = (gw or {}).get("stats")
    jsave(out, os.path.join(d, "metrics.json"))
    return out

# ---------------- aggregation across trials -----------------
def agg(vals):
    v = [x for x in vals if x is not None]
    return {"median": st.median(v), "min": min(v), "max": max(v), "n": len(v)} if v else None

def fmt(a, nd=0):
    if not a: return "—"
    f = lambda x: f"{x:.{nd}f}"
    return f(a["median"]) if a["min"] == a["max"] else f"{f(a['median'])} ({f(a['min'])}–{f(a['max'])})"

def aggregate(results, outdir):
    cfg = load_yaml(os.path.join(ROOT, "bench.yaml")); prices = load_yaml(os.path.join(ROOT, "prices.yaml")) if os.path.exists(os.path.join(ROOT, "prices.yaml")) else {}
    runs = []; invalid = []
    for n in sorted(os.listdir(results)):
        p = os.path.join(results, n, "metrics.json")
        if not os.path.exists(p): continue
        m = jload(p)
        (runs if m["valid"] else invalid).append(m)
    groups = defaultdict(list)
    for m in runs:
        # trials are only comparable with the same ladder and the same buckets
        if m["suite"] == "funnel": groups[(m["engine"], m["tier"], m["mode"], tuple(m.get("ladder", [])), m.get("buckets") or "all")].append(m)
    races = defaultdict(list)
    for m in runs:
        if m["suite"] == "races": races[(m["engine"], m["tier"])].append(m)
    T = {"A": [], "B": [], "C": [], "D": [], "E": {}, "F": []}
    for (e, tier, mode, ladder, buckets), ms in sorted(groups.items()):
        key = {"engine": e, "tier": tier, "mode": mode, "trials": len(ms), "ladder": list(ladder), "buckets": buckets}
        kneeR = agg([m["knee_offered_rps"] for m in ms])
        # the conservative knee: highest step every trial passed; numbers are medians at that step
        kstep = min([m["knee_step"] for m in ms if m["knee_step"] is not None], default=None)
        if any(m["knee_step"] is None for m in ms): kstep = None          # a trial that passed no step has no knee
        at = [m["stages"][kstep] for m in ms] if kstep is not None else []
        classes = sorted({c for s in at for c in s["by_cls"]}) + ["aggregate"]
        for c in classes:
            rows = [(s["aggregate"] if c == "aggregate" else s["by_cls"].get(c)) for s in at]; rows = [r for r in rows if r]
            if not rows: continue
            T["A"].append({**key, "class": c, "knee_offered_rps": kneeR, "knee_all_traffic_rps": agg([m.get("knee_all_traffic_rps") for m in ms]), "sustained_rps": agg([r.get("rps") for r in rows]),
                           "orders_per_min": agg([s["paid_orders_per_min_db"] for s in at]) if c == "aggregate" else None,
                           **{q: agg([r.get(q) for r in rows]) for q in ("p50", "p95", "p99", "p999", "rejected_pct", "shed_pct", "true_fail_pct", "unexpected_4xx_pct")}})
        res = [s["resources"] for s in at]
        tot_peak = agg([m["window"]["resources"].get("sut_total_rss_peak_mb") for m in ms])
        opm = agg([s["paid_orders_per_min_db"] for s in at])
        eff = agg([s["paid_orders_per_min_db"] / (s["resources"]["sut_total_rss_peak_mb"] / 1024) for s in at if s["resources"].get("sut_total_rss_peak_mb")])
        price = ((prices or {}).get("tiers") or {}).get(tier, {}).get("monthly_usd")
        cost100k = None
        if price and opm and opm["median"]:
            cost100k = round(price / (opm["median"] * 60 * 24 * 30) * 100000, 2)
        T["B"].append({**key, "idle_rss_mb": agg([(m["idle"] or {}).get("sut_total_rss_peak_mb") for m in ms]),
                       **{f"peak_rss_{r}_mb": agg([m["window"]["resources"].get(r, {}).get("rss_peak_mb") for m in ms]) for r in ("app", "worker", "cache", "db")},
                       "peak_rss_total_mb": tot_peak,
                       "cpu_avg_pct_core": agg([sum(v.get("cpu_avg", 0) for k, v in r.items() if k in ("app", "worker", "db", "cache")) for r in res]),
                       "cpu_peak_pct_core": agg([sum(v.get("cpu_peak", 0) for k, v in r.items() if k in ("app", "worker", "db", "cache")) for r in res]),
                       "db_conns_avg": agg([m["window"].get("db_conns", {}).get("avg") for m in ms]),
                       "db_conns_peak": agg([m["window"].get("db_conns", {}).get("peak") for m in ms]),
                       "db_max_connections": ((ms[0].get("db") or {}).get("settings") or {}).get("max_connections"),
                       "wal_bytes_per_1k_orders": agg([(m["db"] or {}).get("wal_bytes_per_1k_orders") for m in ms]),
                       "db_kind": ms[0].get("db_kind", "pg"),   # PostgreSQL WAL and MySQL redo bytes are not comparable
                       "orders_per_min_per_gb": eff, "monthly_usd": price, "cost_per_100k_orders_usd": cost100k,
                       "oom_kills": sum(sum(v.get("oom", 0) for k, v in m["window"]["resources"].items() if isinstance(v, dict)) for m in ms)})
        dbs = [m["db"] or {} for m in ms]
        T["C"].append({**key, "db_engine": dbs[0].get("engine"), **{x: agg([d.get(x) for d in dbs]) for x in
                       ("ins", "upd", "del", "ins_per_1k_orders", "upd_per_1k_orders", "del_per_1k_orders", "dead_tuples", "autovacuum",
                        "cache_hit_pct", "deadlocks", "rollbacks", "conflicts", "slow_queries_gt50ms")},
                       "lock_wait_ms": agg([m["window"].get("lock_wait_ms_sampled") for m in ms]),
                       "seq_scan_flags": dbs[0].get("seq_scan_flags"), "slow_top3": dbs[0].get("slow_top3")})
        inv = [m.get("invariants") or {} for m in ms]
        rc = races.get((e, tier), [])
        T["D"].append({**key, **{k: max([i.get(k, 0) or 0 for i in inv] + [((r.get("invariants") or {}).get(k, 0) or 0) for r in rc])
                       for k in ("negative_stock_rows", "oversold_units", "duplicate_captures", "coupon_overburns", "orphan_reservations",
                                 "ledger_mismatch_rows", "duplicate_orders_per_cart")},
                       "webhook_recovery_pct": agg([(m.get("webhook_recovery") or {}).get("rate_pct") for m in ms]),
                       "fuzz_500": max(((m.get("fuzz_findings") or {}).get("fail_500", 0) + (m.get("fuzz_findings") or {}).get("fail_timeout", (m.get("fuzz_findings") or {}).get("fail_5xx_or_timeout", 0))) for m in ms),
                       "fuzz_leaks": max(((m.get("fuzz_findings") or {}).get("leaks", 0)) for m in ms),
                       "race_runs": len(rc), "race_outcomes": rc[0].get("races") if rc else None})
    # E: provenance + parity gaps + "where it lost"
    # fixed-work admin check (not gated): same admin operations per minute on every engine, latency and errors side by side
    T["F"] = []
    for m in runs:
        if m["suite"] != "admin_fixed": continue
        for s in m.get("stages", []):
            ag = s.get("aggregate_all") or s.get("aggregate") or {}
            T["F"].append({"engine": m["engine"], "tier": m["tier"], "run": m["run"], "ops_per_min": (jload(os.path.join(results, m["run"], "manifest.json"), {}) or {}).get("admin_ops_per_min"),
                           "admin_ops": (s.get("counters") or {}).get("admin_ops"), "admin_requests": (s.get("counters") or {}).get("admin_requests"),
                           "op_p50": ((s.get("counters") or {}).get("admin_op_ms") or {}).get("p50"), "op_p95": ((s.get("counters") or {}).get("admin_op_ms") or {}).get("p95"),
                           "p50": ag.get("p50"), "p95": ag.get("p95"), "p99": ag.get("p99"), "true_fail_pct": ag.get("true_fail_pct"),
                           "unexpected_4xx_pct": ag.get("unexpected_4xx_pct"),
                           "harness_problems": [r for r in m.get("invalid_reasons", []) if "mix" not in r]})
    T["E"]["runs"] = [{"run": m["run"], "engine": m["engine"], "tier": m["tier"], "mode": m["mode"], "suite": m["suite"], "trial": m["trial"],
                       "topology": (jload(os.path.join(results, m["run"], "manifest.json"), {}) or {}).get("topology"),
                       "dataset_scale": (jload(os.path.join(results, m["run"], "manifest.json"), {}) or {}).get("dataset", {}).get("scale"),
                       "net": (jload(os.path.join(results, m["run"], "gates.json"), {}) or {}).get("checks", {}).get("net"),
                       "counters": m.get("counters"), "step_counters": [s.get("counters") for s in m.get("stages", [])]} for m in runs]
    T["E"]["invalid_runs"] = [{"run": m["run"], "reasons": m["invalid_reasons"]} for m in invalid]
    T["E"]["manifests"] = {m["run"]: jload(os.path.join(results, m["run"], "manifest.json"), {}).get("provenance") for m in runs}
    gaps = {}
    for e in {m["engine"] for m in runs}:
        y = os.path.join(ROOT, "engines", e, "engine.yaml")
        if os.path.exists(y): gaps[e] = load_yaml(y).get("parity_gaps", [])
    T["E"]["parity_gaps"] = gaps
    T["E"]["leaders"] = leaders(T)
    os.makedirs(outdir, exist_ok=True)
    jsave(T, os.path.join(outdir, "tables.json"))
    open(os.path.join(outdir, "REPORT.md"), "w").write(markdown(T, cfg))
    return T

def leaders(T):
    """For each metric, tier and mode: every engine's median, best first. No engine is favoured; a reader can rank any one."""
    out = []
    lower_better = {"p95": "A", "p99": "A", "peak_rss_total_mb": "B", "idle_rss_mb": "B", "wal_bytes_per_1k_orders": "B"}
    higher_better = {"orders_per_min_per_gb": "B", "knee_offered_rps": "A"}
    for metric, tab in {**lower_better, **higher_better}.items():
        rows = [r for r in T[tab] if r.get(metric) and (tab != "A" or r["class"] == "aggregate")]
        # write-ahead bytes are ranked only among engines on the same database: PostgreSQL WAL and MySQL redo differ in kind
        grp = (lambda r: r.get("db_kind", "pg")) if metric == "wal_bytes_per_1k_orders" else (lambda r: None)
        for tier_mode, g in sorted({((r["tier"], r["mode"]), grp(r)) for r in rows}, key=str):
            rr = {r["engine"]: r[metric]["median"] for r in rows
                  if (r["tier"], r["mode"]) == tier_mode and grp(r) == g and r[metric].get("median") is not None}
            if len(rr) < 2: continue
            ranked = sorted(rr.items(), key=lambda kv: kv[1], reverse=metric in higher_better)
            out.append({"metric": metric + (f" [{g}]" if g else ""), "tier": tier_mode[0], "mode": tier_mode[1],
                        "better": "lower" if metric in lower_better else "higher", "ranked": [{"engine": e, "value": v} for e, v in ranked]})
    return out

def markdown(T, cfg):
    L = ["# Results", ""]
    topos = sorted({(r.get("topology") or "unknown") for r in T["E"]["runs"]})
    scales = sorted({str(r.get("dataset_scale")) for r in T["E"]["runs"]})
    if scales != ["1.0"]:
        L += [f"> **Smoke data:** dataset scale {', '.join(scales)} (full scale is 1.0). These numbers only show that the harness and adapter work.", ""]
    # A person signs off the first VM run by committing vm-validation.json ({"run": ..., "reviewed_by": ..., "date": ...});
    # it is a record of review, not a setting, so it lives beside the code and not in bench.yaml.
    vm_ok = os.path.exists(os.path.join(ROOT, "vm-validation.json"))
    if topos != ["vm"] or not vm_ok:
        why = "single-host or local runs" if topos != ["vm"] else "the VM harness has not been validated yet (no reviewed vm-validation.json)"
        L += [f"> **Harness validity check, not for publication:** {why}. Topologies in these results: {', '.join(topos)}.", ""]
    L += ["Generated by scripts/report.py from raw files. Values: median (min–max) over valid trials.", ""]
    def table(title, rows, cols):
        L.extend([f"## {title}", "", "| " + " | ".join(h for h, _, _ in cols) + " |", "|" + "---|" * len(cols)])
        for r in rows:
            L.append("| " + " | ".join((fmt(r.get(k), nd) if isinstance(r.get(k), dict) or r.get(k) is None else str(r.get(k))) for _, k, nd in cols) + " |")
        L.append("")
    table("Table A: throughput and latency at the knee", T["A"], [("Engine", "engine", 0), ("Tier", "tier", 0), ("Mode", "mode", 0), ("Class", "class", 0),
          ("Knee (offered req/s, excl. fuzz)", "knee_offered_rps", 0), ("Knee, spec rule incl. fuzz", "knee_all_traffic_rps", 0), ("Sustained req/s", "sustained_rps", 1), ("Orders/min (DB, paid)", "orders_per_min", 1),
          ("p50", "p50", 0), ("p95", "p95", 0), ("p99", "p99", 0), ("p99.9", "p999", 0), ("Rejects %", "rejected_pct", 2), ("Shed %", "shed_pct", 2), ("True fail %", "true_fail_pct", 2), ("Unexpected 4xx %", "unexpected_4xx_pct", 2)])
    table("Table B: unit economics", T["B"], [("Engine", "engine", 0), ("Tier", "tier", 0), ("Mode", "mode", 0), ("Idle RSS MB", "idle_rss_mb", 0),
          ("App", "peak_rss_app_mb", 0), ("Worker", "peak_rss_worker_mb", 0), ("Cache", "peak_rss_cache_mb", 0), ("DB", "peak_rss_db_mb", 0), ("Total peak", "peak_rss_total_mb", 0),
          ("CPU avg %core", "cpu_avg_pct_core", 0), ("CPU peak %core", "cpu_peak_pct_core", 0), ("Conns avg", "db_conns_avg", 0), ("Conns peak", "db_conns_peak", 0),
          ("max_connections", "db_max_connections", 0), ("Database", "db_kind", 0), ("WAL/redo B per 1k orders", "wal_bytes_per_1k_orders", 0), ("Orders/min per GB", "orders_per_min_per_gb", 1),
          ("$/month", "monthly_usd", 0), ("$ per 100k orders", "cost_per_100k_orders_usd", 2), ("OOM kills", "oom_kills", 0)])
    table("Table C: database health (window diff)", T["C"], [("Engine", "engine", 0), ("Tier", "tier", 0), ("Mode", "mode", 0), ("DB", "db_engine", 0),
          ("ins/1k orders", "ins_per_1k_orders", 0), ("upd/1k", "upd_per_1k_orders", 0), ("del/1k", "del_per_1k_orders", 0), ("Dead tuples", "dead_tuples", 0),
          ("Autovacuums", "autovacuum", 0), ("Heap hit %", "cache_hit_pct", 2), ("Lock wait ms", "lock_wait_ms", 0), ("Deadlocks", "deadlocks", 0),
          ("Rollbacks", "rollbacks", 0), ("Slow >50ms", "slow_queries_gt50ms", 0)])
    table("Table D: correctness (worst trial; must all be 0)", T["D"], [("Engine", "engine", 0), ("Tier", "tier", 0), ("Mode", "mode", 0),
          ("Negative stock", "negative_stock_rows", 0), ("Oversold units", "oversold_units", 0), ("Duplicate captures", "duplicate_captures", 0),
          ("Coupon over-burns", "coupon_overburns", 0), ("Orphan reservations", "orphan_reservations", 0), ("Ledger mismatch", "ledger_mismatch_rows", 0),
          ("Dup orders/cart", "duplicate_orders_per_cart", 0), ("Fuzz 5xx/timeouts", "fuzz_500", 0), ("Fuzz leaks", "fuzz_leaks", 0), ("Webhook recovery %", "webhook_recovery_pct", 1), ("Race runs", "race_runs", 0)])
    if T.get("F"):
        L += ["## Fixed-work admin check (not gated)", "", "Admin alone, the same operations per minute on every engine (the gated tables keep admin at 2 % of requests).", "",
              "| Engine | Tier | Ops/min | Admin ops | Admin requests | Per operation p50 | Per operation p95 | Per request p50 | Per request p95 | Per request p99 | True fail % | Unexpected 4xx % | Harness problems |", "|---|---|---|---|---|---|---|---|---|---|---|---|---|"]
        f = lambda v: "—" if v is None else (f"{v:.0f}" if isinstance(v, float) else str(v))
        for r in T["F"]:
            L.append(f"| {r['engine']} | {r['tier']} | {f(r['ops_per_min'])} | {f(r['admin_ops'])} | {f(r['admin_requests'])} | {f(r.get('op_p50'))} | {f(r.get('op_p95'))} | {f(r['p50'])} | {f(r['p95'])} | {f(r['p99'])} | "
                     f"{'—' if r['true_fail_pct'] is None else round(r['true_fail_pct'], 2)} | {'—' if r['unexpected_4xx_pct'] is None else round(r['unexpected_4xx_pct'], 2)} | {'; '.join(r['harness_problems']) or 'none'} |")
        L.append("")
    L += ["## Table E: methodology", "", f"Invalid runs (excluded): {len(T['E']['invalid_runs'])}", ""]
    for r in T["E"]["invalid_runs"]: L.append(f"- {r['run']}: {'; '.join(r['reasons'])}")
    L += ["", "Counters per run (admin load in requests and operations; smallest step sample behind p99):", "",
          "| Run | Admin requests | Admin ops | Smallest step n | Steps with p99 not judged (n < 500) |", "|---|---|---|---|---|"]
    for r in T["E"]["runs"]:
        c = r.get("counters") or {}
        if c: L.append(f"| {r['run']} | {c.get('admin_requests')} | {c.get('admin_ops')} | {c.get('p99_sample_count_min_step')} | {c.get('steps_with_p99_not_judged')} |")
    L += ["", "Parity gaps declared by each adapter:", ""]
    for e, g in sorted(T["E"]["parity_gaps"].items()):
        for x in g: L.append(f"- {e}: {x}")
    L += ["", "Engines ranked per metric (generated; medians over valid trials):", ""]
    for w in T["E"]["leaders"]:
        L.append(f"- {w['metric']} ({w['tier']}/{w['mode']}, {w['better']} is better): " + ", ".join(f"{x['engine']} {x['value']:.1f}" for x in w["ranked"]))
    if not T["E"]["leaders"]: L.append("- (fewer than two engines with results for any metric)")
    return "\n".join(L) + "\n"

if __name__ == "__main__":
    if sys.argv[1] == "run": print(json.dumps({k: v for k, v in run(sys.argv[2]).items() if k in ("run", "valid", "knee_offered_rps", "invalid_reasons", "mix_warning")}))
    elif sys.argv[1] == "aggregate": aggregate(sys.argv[2], sys.argv[3]); print("ok")
