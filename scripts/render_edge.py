#!/usr/bin/env python3
"""render_edge.py MODE OUT_DIR  — renders edge/<mode>.conf.template + common.inc with ${VAR} from env. Fails on a missing var."""
import os, re, sys
mode, out = sys.argv[1], sys.argv[2]
src = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "edge")
tpl = "knee" if mode in ("knee", "defense-native") else "defense"
def sub(t):
    def f(m):
        if m.group(1) not in os.environ: sys.exit(f"render_edge: ${m.group(1)} not set")
        return os.environ[m.group(1)]
    return re.sub(r"\$\{(\w+)\}", f, t)
os.makedirs(os.path.join(out, "conf.d"), exist_ok=True); os.makedirs(os.path.join(out, "bench"), exist_ok=True)
open(os.path.join(out, "conf.d", "default.conf"), "w").write(sub(open(os.path.join(src, tpl + ".conf.template")).read()))
open(os.path.join(out, "bench", "common.inc"), "w").write(sub(open(os.path.join(src, "common.inc")).read()))
print(tpl)
