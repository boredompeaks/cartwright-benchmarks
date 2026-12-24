#!/usr/bin/env python3
"""calibrate.py RUN_DIR ENGINE  — writes engines/ENGINE/calibration.json (requests per iteration, per bucket) from a probe run,
so each bucket's arrival rate yields the spec's request share for that adapter. Committed with the adapter; shown in Table E."""
import json, os, sys
m = json.load(open(os.path.join(sys.argv[1], "metrics.json")))
p = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "engines", sys.argv[2], "calibration.json")
json.dump({**m["req_per_iter"], "_from_run": m["run"]}, open(p, "w"), indent=1)
print(open(p).read())
