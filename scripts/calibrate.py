#!/usr/bin/env python3
"""calibrate.py RUN_DIR [RUN_DIR ...] ENGINE  — writes engines/ENGINE/calibration.json (requests per iteration, per bucket)
from one or more probe runs, so each bucket's arrival rate yields the spec's request share for that adapter. With several
runs the counts are pooled (requests over iterations, summed), so a bucket with few journeys per probe (admin) is measured
on all of them. Committed with the adapter; shown in Table E."""
import json, os, sys
*runs, engine = sys.argv[1:]
ms = [json.load(open(os.path.join(r, "metrics.json"))) for r in runs]
cal = {}
for b in {b for m in ms for b in m["req_per_iter"]}:
    pooled = [m["req_iter_counts"][b] for m in ms if b in (m.get("req_iter_counts") or {})]
    if len(pooled) == len([m for m in ms if b in m["req_per_iter"]]) and sum(i for _, i in pooled):
        cal[b] = round(sum(r for r, _ in pooled) / sum(i for _, i in pooled), 3)
    else:   # runs from before the counts were recorded: the latest run's ratio
        cal[b] = [m["req_per_iter"][b] for m in ms if b in m["req_per_iter"]][-1]
p = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "engines", engine, "calibration.json")
json.dump({**cal, "_from_run": "+".join(m["run"] for m in ms)}, open(p, "w"), indent=1)
print(open(p).read())
