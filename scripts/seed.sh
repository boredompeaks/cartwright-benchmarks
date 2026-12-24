#!/usr/bin/env bash
# seed.sh ENGINE [DATASET]  — fresh database, load the canonical dataset through the engine, snapshot it.
# Seeding runs without resource limits (it is not measured). Every trial restores this snapshot.
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/.." && pwd); E=$1
export ROOT E DATASET=$(realpath "${2:-${DATASET:-$ROOT/dataset/.generated/canonical.json}}") TOPOLOGY=local SUT_CGROUP=
[ -s "$DATASET" ] && [ -s "$DATASET.sha256" ] || { echo "dataset missing: make dataset" >&2; exit 1; }
D=$(mktemp -d); export D; mkdir -p "$D/run"
die() { echo "FATAL: $*" >&2; exit 1; }
cfg() { python3 -c "import yaml,sys;d=yaml.safe_load(open('$ROOT/bench.yaml'));print(eval(sys.argv[1],{},{'d':d}))" "$1"; }
. "$ROOT/scripts/topology.sh"
. "$ROOT/engines/$E/hooks.sh"
declare -F seed >/dev/null || die "adapter $E has no seed()"
echo "[seed] $E from $(basename "$DATASET") ($(cut -c1-12 "$DATASET.sha256"))"
seed
counts
# the snapshot records which images it was seeded with, so prepare.sh re-seeds when an engine image changes
S=$ROOT/engines/$E/.state/snapshot/meta.json
[ -f "$S" ] && python3 - "$S" "$(provenance)" <<'PY'
import json, sys
m = json.load(open(sys.argv[1])); m["images"] = json.loads(sys.argv[2]).get("images", {}); json.dump(m, open(sys.argv[1], "w"))
PY
echo "[seed] snapshot written"
