#!/usr/bin/env python3
"""netcheck.py OUT_JSON EDGE_HOST EDGE_PORT [SSH_TARGET ...]
RTT: 300 TCP connects from the load generator to the SUT edge (connect time ~ one round trip).
Clock skew: for each ssh target, 7 samples of the remote clock against the local midpoint; the sample with the
shortest round trip wins, and its half round trip is the error bound."""
import json, socket, subprocess, sys, time
out, host, port, targets = sys.argv[1], sys.argv[2], int(sys.argv[3]), sys.argv[4:]
rtt = []
for _ in range(300):
    t = time.perf_counter()
    try:
        s = socket.create_connection((host, port), timeout=2); rtt.append((time.perf_counter() - t) * 1000); s.close()
    except OSError: pass
    time.sleep(0.005)
rtt.sort()
q = lambda p: round(rtt[int(p * (len(rtt) - 1))], 3) if rtt else None
res = {"rtt_ms": {"n": len(rtt), "p50": q(.5), "p95": q(.95), "max": q(1)}, "clock_skew_ms": {}}
for tgt in targets:
    best = None
    for _ in range(7):
        t0 = time.time()
        try: r = float(subprocess.check_output(["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=5", tgt, "date +%s.%N"], text=True).strip())
        except Exception: continue
        t1 = time.time(); off = (r - (t0 + t1) / 2) * 1000; bound = (t1 - t0) * 500
        if best is None or bound < best["bound_ms"]: best = {"offset_ms": round(off, 2), "bound_ms": round(bound, 2)}
    res["clock_skew_ms"][tgt] = best
json.dump(res, open(out, "w"), indent=1); print(json.dumps(res))
