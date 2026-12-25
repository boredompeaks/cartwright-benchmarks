#!/usr/bin/env python3
"""Plans and runs a full campaign in a balanced order, so warm caches, host drift and time of day hit every engine alike.
  drive.py plan  --engines saleor,medusa,... --tier a --mode knee [--trials 3]   -> prints the order
  drive.py probe ENGINE --tier a --mode knee      -> short ladder, writes engines/ENGINE/probe-<tier>-<mode>.json with the knee guess
  drive.py run   --engines ... --tier a --mode knee [--trials 3]   -> the whole benchmark, no hand steps:
                 prepare (dataset, image, seed, contract) -> probe -> calibrate -> calibrated probe -> trials -> races -> report
Order: trial t visits engines forward on odd t and backward on even t (ABBA), so each engine's mean position is the same."""
import argparse, json, os, subprocess, sys, yaml
ROOT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..")
CFG = yaml.safe_load(open(os.path.join(ROOT, "bench.yaml")))

def order(engines, trials):
    out = []
    for t in range(1, trials + 1):
        seq = engines if t % 2 else list(reversed(engines))
        out += [(e, t) for e in seq]
    return out

def sh(env, *args):
    print("+", " ".join(args), flush=True)
    return subprocess.call(list(args), env={**os.environ, **env}, cwd=ROOT)

def probe(e, tier, mode, rid=None):
    P = CFG["protocol"]; lad = ",".join(str(x) for x in P["probe_ladder"])
    rid = rid or f"probe-{e}-{tier}-{mode}"
    sh({"LADDER": lad, "PLATEAU_S": str(P["probe_plateau_s"]), "WARMUP_S": "30", "RUN_ID": rid, "RESULTS": os.path.join(ROOT, "results", "_probes")},
       "bash", "scripts/run.sh", e, tier, mode, "0", "funnel")
    return os.path.join(ROOT, "results", "_probes", rid)

def calibrated_ladder(e, tier, mode):
    """Probe once to measure requests per iteration, write calibration.json, probe again with it (repeating while it drifts), and take the measured
    ladder from the calibrated probe. Stops if the calibrated probe is invalid (the harness, not the engine, failed)."""
    d1 = probe(e, tier, mode, f"probe-{e}-{tier}-{mode}-uncal")
    # A stateful journey's requests per iteration depend on how far each virtual user gets through its session (a first
    # step can cost more than a later one), and that depends on the offered rates, which the calibration sets. So the
    # calibration is a fixed point: if the calibrated probe drifts from it, calibrate again from that probe (at most twice).
    # The same holds for a bucket with few journeys per probe (admin: a handful of operations, 1 to 20 requests each), whose
    # measured size is noisy: so a calibrated probe that fails the mix gate or drifts is calibrated again from all the
    # probes so far, pooled. A probe that fails for any other reason stops the run.
    done = [d1]
    for attempt in range(3):
        if sh({}, "python3", "scripts/calibrate.py", *done, e): sys.exit(f"calibration failed for {e}")
        d2 = probe(e, tier, mode, f"probe-{e}-{tier}-{mode}" + (f"-r{attempt}" if attempt else ""))
        m = json.load(open(os.path.join(d2, "metrics.json")))
        why = m.get("invalid_reasons") or []
        harness = why and all(r.startswith(("calibration drift", "realized mix off")) for r in why)
        if m.get("valid") or not harness or attempt == 2: break
        print(f"[drive] {e}: {why}; calibrating again from {len(done) + 1} probes pooled", flush=True)
        done.append(d2)
    if not m.get("valid"): sys.exit(f"calibrated probe for {e} is invalid: {m.get('invalid_reasons')} ({d2})")
    P = CFG["protocol"]
    # no step held: the knee is below the probe's first step, so the measured ladder is centred on half of it
    k = m.get("knee_offered_rps") or P["probe_ladder"][0] / 2
    # measured ladder: the step below the probe knee, the knee, and the next step up (each a full plateau)
    ladder = [round(k * 0.75, 1), round(k, 1), round(k * 1.5, 1)]
    json.dump({"probe_run": os.path.basename(d2), "probe_knee": k, "ladder": ladder},
              open(os.path.join(ROOT, "engines", e, f"probe-{tier}-{mode}.json"), "w"), indent=1)
    return ladder

def dataset_path():
    sc = str(os.environ.get("SCALE") or CFG["dataset"]["scale"])
    name = "canonical.json" if float(sc) == 1.0 else f"canonical-s{sc}.json"
    return os.environ.get("DATASET") or os.path.join(ROOT, "dataset", ".generated", name)

def main():
    os.environ["DATASET"] = dataset_path()   # prepare.sh generates it if missing; every run uses the same frozen file
    a = argparse.ArgumentParser(); a.add_argument("cmd"); a.add_argument("engine", nargs="?")
    a.add_argument("--engines", default=""); a.add_argument("--tier", default="a"); a.add_argument("--mode", default="knee")
    a.add_argument("--trials", type=int, default=CFG["protocol"]["trials"]); o = a.parse_args()
    es = [x for x in o.engines.split(",") if x]
    if o.cmd == "plan":
        for e, t in order(es, o.trials): print(f"trial {t}: {e}")
    elif o.cmd == "probe": print(calibrated_ladder(o.engine, o.tier, o.mode))
    elif o.cmd == "admin-fixed":
        # not gated: each engine prepared, then admin alone at the same operations per minute, then the report
        P = CFG["protocol"]
        for e in es:
            if sh({}, "bash", "scripts/prepare.sh", e, o.tier, o.mode): sys.exit(f"prepare failed for {e}")
        for e in es:
            sh({"LADDER": "1", "PLATEAU_S": os.environ.get("PLATEAU_S", str(P["plateau_s"]))}, "bash", "scripts/run.sh", e, o.tier, o.mode, "1", "admin_fixed")
        sh({}, "python3", "scripts/report.py", "aggregate", "results", "report")
    elif o.cmd == "run":
        import time; started = time.time(); lad = {}
        for e in es:
            if sh({}, "bash", "scripts/prepare.sh", e, o.tier, o.mode): sys.exit(f"prepare failed for {e}")
            lad[e] = calibrated_ladder(e, o.tier, o.mode)
        for e, t in order(es, o.trials):
            sh({"LADDER": ",".join(map(str, lad[e]))}, "bash", "scripts/run.sh", e, o.tier, o.mode, str(t), "funnel")
        for e in es: sh({}, "bash", "scripts/run.sh", e, o.tier, o.mode, "1", "races")
        sh({}, "python3", "scripts/report.py", "aggregate", "results", "report")
        bad = []
        for r in sorted(os.listdir(os.path.join(ROOT, "results"))):
            m = os.path.join(ROOT, "results", r, "metrics.json")
            if os.path.exists(m) and os.path.getmtime(m) >= started and not json.load(open(m)).get("valid", True): bad.append(r)
        print("invalid runs in this campaign (re-run them before publishing):", ", ".join(bad) if bad else "none")
        sys.exit(1 if bad else 0)

if __name__ == "__main__":
    main()
