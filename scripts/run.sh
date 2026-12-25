#!/usr/bin/env bash
# One trial:  run.sh ENGINE TIER MODE TRIAL SUITE        (SUITE: funnel | races | fuzzer | admin_bulk)
# Env: LADDER (total req/s per plateau, comma list; required for funnel/fuzzer/admin_bulk), PLATEAU_S, WARMUP_S, COOLDOWN_S,
#      TOPOLOGY=local|cgroup|vm, SUT_SSH / GW_SSH (vm), KEEP=1 (leave stack up), RESULTS (default results/)
set -euo pipefail
# The body is a function so bash parses the whole file before running it (editing a running script is then safe).
main() {
# one trial at a time per host: container names are fixed, and parallel trials would share CPUs anyway
exec 9>/tmp/commerce-loadbench.lock; flock -n 9 || { echo "another trial is running on this host" >&2; exit 3; }
ROOT=$(cd "$(dirname "$0")/.." && pwd)
E=$1 TIER=$2 MODE=$3 TRIAL=$4 SUITE=${5:-funnel}
TOPOLOGY=${TOPOLOGY:-cgroup}
cfg() { python3 -c "import yaml,sys;d=yaml.safe_load(open('$ROOT/bench.yaml'));print(eval(sys.argv[1],{},{'d':d}))" "$1"; }
PLATEAU_S=${PLATEAU_S:-$(cfg "d['protocol']['plateau_s']")}
WARMUP_S=${WARMUP_S:-$(cfg "d['protocol']['warmup_s']")}
COOLDOWN_S=${COOLDOWN_S:-$(cfg "d['protocol']['cooldown_s']")}
RAMP_S=$(cfg "d['protocol']['ramp_s']")
IDLE_S=${IDLE_S:-15}
RUN_ID=${RUN_ID:-$E-$TIER-$MODE-$SUITE-t$TRIAL-$(date -u +%Y%m%dT%H%M%SZ)}
RESULTS=${RESULTS:-$ROOT/results}
D=$RESULTS/$RUN_ID; mkdir -p "$D/run" "$D/logs"
log() { echo "[$(date -u +%H:%M:%S)] $*" | tee -a "$D/run.log" >&2; }
die() { log "FATAL: $*"; echo "$*" >> "$D/fatal"; exit 1; }
python3 -c "import yaml,json;json.dump(yaml.safe_load(open('$ROOT/bench.yaml')),open('$D/run/bench.json','w'))"
DATASET=$(realpath "${DATASET:-$ROOT/dataset/.generated/canonical.json}")
[ -s "$DATASET" ] || die "dataset missing: run make dataset"
export ROOT D E TIER MODE TRIAL SUITE DATASET RUN_ID TOPOLOGY

# shellcheck source=/dev/null
. "$ROOT/scripts/topology.sh"
# shellcheck source=/dev/null
. "$ROOT/engines/$E/hooks.sh"
for f in up down ready restore counts handles backlog db_info limits orders_since invariants roles upstream provenance; do
  declare -F "$f" >/dev/null || die "adapter $E does not implement $f()"
done

PIDS=()
cleanup() {
  for p in "${PIDS[@]:-}"; do [ -n "$p" ] && kill "$p" 2>/dev/null || true; done
  docker rm -f bench-edge bench-gw bench-k6 >/dev/null 2>&1 || true
  if [ "${KEEP:-0}" != 1 ]; then down >> "$D/logs/down.log" 2>&1 || true; fi
}
trap cleanup EXIT

log "run $RUN_ID topology=$TOPOLOGY ladder=${LADDER:-} plateau=$PLATEAU_S warmup=$WARMUP_S"
topology_prepare "$TIER"

log "restore snapshot"; restore >> "$D/logs/restore.log" 2>&1 || die "restore failed (see logs/restore.log)"
log "up"; up >> "$D/logs/up.log" 2>&1 || die "up failed"
for i in $(seq 150); do ready && break; sleep 2; [ "$i" = 150 ] && die "not ready in 300 s"; done
case "$MODE" in knee|defense-edge) limits off ;; defense-native) limits on ;; *) die "unknown MODE $MODE" ;; esac >> "$D/logs/limits.log" 2>&1 || die "limits switch failed"

counts > "$D/counts_before.json" || die "counts failed"
python3 "$ROOT/scripts/gates.py" pre "$D" "$DATASET" || true
for i in $(seq 60); do b=$(backlog); [ "${b:-1}" = 0 ] && break; sleep 2; done
echo "{\"backlog_at_start\": ${b:-null}}" > "$D/backlog_start.json"
handles > "$D/run/handles.json" || die "handles failed"
provenance > "$D/provenance.json" || true

log "gateway + edge"
gateway_start
gw_reset
EDGE_MODE=$MODE edge_start "$(upstream)"
curl -sf -o /dev/null "http://${SUT_HOST:-127.0.0.1}:8080/__edge_health" || die "edge not answering"
# network gates: RTT loadgen -> SUT edge, and clock skew of the SUT and gateway hosts (vm topology)
python3 "$ROOT/scripts/netcheck.py" "$D/net.json" "${SUT_HOST:-127.0.0.1}" 8080 ${SUT_DOCKER_HOST:+${SUT_DOCKER_HOST#ssh://}} ${GW_DOCKER_HOST:+${GW_DOCKER_HOST#ssh://}} >> "$D/run.log" 2>&1 || log "netcheck failed"

db_info > "$D/db.json"
db_catalog > "$D/catalog_before.json" || log "catalog_before failed"
db_reset_statements || true

t_start=$(date +%s)
n_steps=$(echo "${LADDER:-x}" | tr ',' '\n' | wc -l)
if [ "$SUITE" = contract ]; then K6_S=300; elif [ "$SUITE" = races ]; then K6_S=$(( 5 * ${RACE_GAP_S:-150} + 120 )); else K6_S=$(( WARMUP_S + n_steps * PLATEAU_S + 30 )); fi
DUR=$(( IDLE_S + K6_S + COOLDOWN_S + 30 ))
python3 "$ROOT/scripts/collect.py" "$D" "$DUR" "$(roles)" & PIDS+=($!)
db_sample "$D/dbact.csv" "$DUR" & PIDS+=($!)
log "idle ${IDLE_S}s"; sleep "$IDLE_S"

log "k6 $SUITE"
"$ROOT/k6/entry.sh" "$SUITE" "/bench/engines/$E/k6.js" | sed "s#$ROOT#/bench#g" > "$D/run/entry.js"
set +e
k6_run "$D" "$SUITE"; echo $? > "$D/k6_exit"
set -e
log "k6 exit $(cat "$D/k6_exit")"

log "cooldown ${COOLDOWN_S}s"; sleep "$COOLDOWN_S"
# end drain: up to 180 s, long enough for engines that finish paid checkouts on a timer (Saleor: delay + beat tick)
for i in $(seq 90); do b=$(backlog); [ "${b:-1}" = 0 ] && break; sleep 2; done
echo "{\"backlog_at_end\": ${b:-null}}" > "$D/backlog_end.json"
db_catalog > "$D/catalog_after.json" || log "catalog_after failed"
gw_dump > "$D/gateway_events.json"
orders_since "$t_start" > "$D/orders.json" || log "orders_since failed"
invariants > "$D/invariants.json" || log "invariants failed"
counts > "$D/counts_after.json" || true
for c in $(python3 -c "import json,sys;print(' '.join(json.loads(sys.argv[1])))" "$(roles)"); do docker logs --tail 300 "$c" > "$D/logs/$c.log" 2>&1 || true; done
for p in "${PIDS[@]}"; do kill "$p" 2>/dev/null || true; wait "$p" 2>/dev/null || true; done; PIDS=()   # collectors stop with the run

python3 - "$D" "$RUN_ID" "$E" "$TIER" "$MODE" "$TRIAL" "$SUITE" "${LADDER:-}" "$PLATEAU_S" "$WARMUP_S" "$RAMP_S" "$TOPOLOGY" "$t_start" <<'PY'
import json, sys, os, platform, subprocess
d, rid, e, tier, mode, trial, suite, ladder, plat, warm, ramp, topo, t0 = sys.argv[1:]
man = {"run": rid, "buckets": os.environ.get("BUCKETS") or {"admin_fixed": "admin", "admin_bulk": "admin", "fuzzer": "fuzz"}.get(suite, "all"), "engine": e, "tier": tier, "mode": mode, "trial": int(trial), "suite": suite,
       "ladder": [float(x) for x in ladder.split(",") if x], "plateau_s": int(plat), "warmup_s": int(warm), "ramp_s": int(ramp),
       "topology": topo, "t_start": int(t0), "bench": json.load(open(os.path.join(d, "run/bench.json"))),
       "dataset": {"path": os.environ["DATASET"], "sha256": open(os.environ["DATASET"] + ".sha256").read().split()[0],
                   "scale": json.load(open(os.environ["DATASET"]))["meta"]["scale"], "counts": json.load(open(os.environ["DATASET"]))["meta"]["counts"]},
       "db_kind": json.load(open(os.path.join(d, "db.json"))).get("kind", "pg"),
       "admin_ops_per_min": (os.environ.get("ADMIN_OPS_PER_MIN") or ("30" if suite == "admin_fixed" else None)),
       "calibration": (json.load(open(os.path.join(os.environ["ROOT"], "engines", e, "calibration.json")))
                       if os.path.exists(os.path.join(os.environ["ROOT"], "engines", e, "calibration.json")) else None),
       "provenance": {**(json.load(open(os.path.join(d, "provenance.json"))) if os.path.getsize(os.path.join(d, "provenance.json")) else {}),
                      "kernel": platform.release(), "host": platform.node(), "harness_git": subprocess.run(["git", "-C", os.path.dirname(d), "rev-parse", "HEAD"], capture_output=True, text=True).stdout.strip() or None}}
json.dump(man, open(os.path.join(d, "manifest.json"), "w"), indent=1)
PY
python3 "$ROOT/scripts/gates.py" post "$D" "$DATASET" || true
python3 "$ROOT/scripts/report.py" run "$D" | tee -a "$D/run.log"
log "done $D"
}
main "$@"
