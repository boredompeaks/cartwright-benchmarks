#!/usr/bin/env bash
# prepare.sh ENGINE [TIER MODE] — everything an engine needs before measured runs, with no hand steps:
#   1. the canonical dataset at bench.yaml's scale (generated once, frozen by its sha256)
#   2. the engine image (rebuilt only when engines/ENGINE/app changes)
#   3. the seeded snapshot (re-seeded only when the dataset or the image changed)
#   4. the adapter contract test against the live stack (stops here if it fails)
# Env: SCALE (dataset scale, default bench.yaml dataset.scale), TOPOLOGY (default cgroup).
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/.." && pwd); E=$1; TIER=${2:-a}; MODE=${3:-knee}
cfg() { python3 -c "import yaml,sys;d=yaml.safe_load(open('$ROOT/bench.yaml'));print(eval(sys.argv[1],{},{'d':d}))" "$1"; }
die() { echo "FATAL: $*" >&2; exit 1; }
SCALE=${SCALE:-$(cfg "d['dataset']['scale']")}
NAME=$( [ "$SCALE" = 1.0 ] || [ "$SCALE" = 1 ] && echo canonical.json || echo "canonical-s$SCALE.json")
export DATASET=${DATASET:-$ROOT/dataset/.generated/$NAME}
[ -s "$DATASET" ] && [ -s "$DATASET.sha256" ] || python3 "$ROOT/dataset/generate.py" --scale "$SCALE" --out "$DATASET"
[ -s "$DATASET" ] || die "dataset $DATASET was not generated"
export ROOT E TOPOLOGY=local SUT_CGROUP= D=$(mktemp -d); mkdir -p "$D/run"
. "$ROOT/scripts/topology.sh"; . "$ROOT/engines/$E/hooks.sh"
for f in build seed snapshot restore up down ready counts handles backlog db_info limits orders_since invariants roles upstream provenance; do
  declare -F "$f" >/dev/null || die "adapter $E does not implement $f()"
done
echo "[prepare] $E: dataset $(basename "$DATASET") ($(cut -c1-12 "$DATASET.sha256"))"
build
M=$ROOT/engines/$E/.state/snapshot/meta.json
fresh=$(python3 - "$M" "$DATASET.sha256" "$(provenance)" <<'PY'
import json, os, sys
if not os.path.exists(sys.argv[1]): print("no snapshot"); sys.exit()
m = json.load(open(sys.argv[1])); want = open(sys.argv[2]).read().split()[0]; imgs = json.loads(sys.argv[3]).get("images", {})
if m.get("dataset_sha256") != want: print("dataset changed")
elif m.get("images") != imgs: print("engine image changed")
else: print("ok")
PY
)
if [ "$fresh" != ok ]; then echo "[prepare] seeding ($fresh)"; bash "$ROOT/scripts/seed.sh" "$E" "$DATASET"; else echo "[prepare] snapshot is current"; fi
RID=contract-$E-$(date -u +%Y%m%dT%H%M%SZ)
RUN_ID=$RID TOPOLOGY=${TOPOLOGY_RUN:-local} bash "$ROOT/scripts/run.sh" "$E" "$TIER" "$MODE" 0 contract >/dev/null 2>&1 || true
R=${RESULTS:-$ROOT/results}/$RID
python3 - "$R" <<'PY' || die "adapter contract failed: $R"
import json, sys
m = json.load(open(sys.argv[1] + "/metrics.json")) if __import__("os").path.exists(sys.argv[1] + "/metrics.json") else {}
g = json.load(open(sys.argv[1] + "/gates.json"))
bad = g.get("invalid", [])
print("[prepare] contract:", "passes" if not bad else "; ".join(bad))
sys.exit(1 if bad else 0)
PY
