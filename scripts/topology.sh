# Topology helpers, sourced by run.sh. local: no isolation (tests only). cgroup: three cpuset-pinned, memory-capped
# cgroups on one host (cgroupfs driver). vm: three hosts; SUT and gateway reached with DOCKER_HOST=ssh://...
TOPO_SUT_CPUS=${TOPO_SUT_CPUS:-}; TOPO_GEN_CPUS=${TOPO_GEN_CPUS:-}; TOPO_GW_CPUS=${TOPO_GW_CPUS:-}
topology_prepare() {
  local tier=$1
  case "$TOPOLOGY" in
    local) export SUT_CGROUP= GEN_CGROUP= GW_CGROUP= SUT_CPUS=$(nproc) ;;
    cgroup)
      local cpus mem; cpus=$(cfg "d['tiers']['$tier']['sut_cpus']"); mem=$(cfg "d['tiers']['$tier']['sut_mem_mb']")
      local n; n=$(nproc)
      [ $((cpus + 2)) -le "$n" ] || die "cgroup topology needs $((cpus + 2)) cores (SUT $cpus + loadgen 1 + gateway 1), host has $n"
      TOPO_SUT_CPUS=${TOPO_SUT_CPUS:-0-$((cpus - 1))}; TOPO_GW_CPUS=${TOPO_GW_CPUS:-$cpus}; TOPO_GEN_CPUS=${TOPO_GEN_CPUS:-$((cpus + 1))-$((n - 1))}
      "$ROOT/scripts/cgroups.sh" setup bench-sut "$TOPO_SUT_CPUS" "$mem" >> "$D/run.log" 2>&1 || die "cgroup setup failed"
      "$ROOT/scripts/cgroups.sh" setup bench-gw "$TOPO_GW_CPUS" "$(cfg "d['gateway']['mem_mb']")" >> "$D/run.log" 2>&1 || die "cgroup setup failed"
      "$ROOT/scripts/cgroups.sh" setup bench-gen "$TOPO_GEN_CPUS" "$(cfg "d['loadgen']['mem_mb']")" >> "$D/run.log" 2>&1 || die "cgroup setup failed"
      export SUT_CGROUP=/bench-sut GW_CGROUP=/bench-gw GEN_CGROUP=/bench-gen SUT_CPUS=$cpus
      echo "{\"sut_cpus\":\"$TOPO_SUT_CPUS\",\"gw_cpus\":\"$TOPO_GW_CPUS\",\"gen_cpus\":\"$TOPO_GEN_CPUS\",\"sut_mem_mb\":$mem}" > "$D/topology.json" ;;
    vm) [ -n "${SUT_DOCKER_HOST:-}" ] && [ -n "${GW_DOCKER_HOST:-}" ] && [ -n "${SUT_HOST:-}" ] && [ -n "${GW_HOST:-}" ] || die "vm topology needs SUT_DOCKER_HOST, GW_DOCKER_HOST (ssh://user@host), SUT_HOST and GW_HOST (private IPs)"
        export SUT_CGROUP= GEN_CGROUP= GW_CGROUP= SUT_CPUS=$(cfg "d['tiers']['$tier']['sut_cpus']") ;;
  esac
}
cg_args() { [ -n "${1:-}" ] && echo "--cgroup-parent=$1"; }
sut_docker() { if [ "$TOPOLOGY" = vm ]; then DOCKER_HOST=$SUT_DOCKER_HOST docker "$@"; else docker "$@"; fi; }
gw_docker() { if [ "$TOPOLOGY" = vm ]; then DOCKER_HOST=$GW_DOCKER_HOST docker "$@"; else docker "$@"; fi; }
GW_HOST=${GW_HOST:-127.0.0.1}
gateway_start() {
  gw_docker rm -f bench-gw >/dev/null 2>&1 || true
  gw_docker build -q -t bench/mock-gateway:local "$ROOT/mock-gateway" >/dev/null
  # shellcheck disable=SC2046
  gw_docker run -d --name bench-gw --network host $(cg_args "$GW_CGROUP") -e PORT=9099 -e MOCK_WEBHOOK_SECRET="${MOCK_WEBHOOK_SECRET:-bench-webhook-secret}" bench/mock-gateway:local >/dev/null
  for i in $(seq 30); do curl -sf "http://$GW_HOST:9099/health" >/dev/null && return 0; sleep 1; done; die "gateway not up"
}
gw_reset() {
  local prof rate seed; prof=${GW_PROFILE:-$(cfg "d['gateway']['profile']")}; rate=$(cfg "d['gateway']['fault_rate']"); seed=$(cfg "d['gateway']['seed']")
  curl -sf -X POST "http://$GW_HOST:9099/v1/admin/reset" -H 'content-type: application/json' \
    -d "{\"seed\":$seed,\"profile\":\"$prof\",\"fault_rate\":${GW_FAULT_RATE:-$rate},\"secret\":\"${MOCK_WEBHOOK_SECRET:-bench-webhook-secret}\",\"client_timeout_ms\":$(( $(cfg "d['loadgen']['client_timeout_s']") * 1000 ))}" > "$D/gateway_config.json"
}
gw_dump() { python3 - "$GW_HOST" <<'PY'
import json, sys, urllib.request
h = sys.argv[1]
ev = json.load(urllib.request.urlopen(f"http://{h}:9099/v1/events")); ev["stats"] = json.load(urllib.request.urlopen(f"http://{h}:9099/v1/stats"))
print(json.dumps(ev))
PY
}
edge_start() {
  local up=$1 m=${EDGE_MODE:-knee}
  export UPSTREAM=$up UPSTREAM_HOST_HEADER=${UPSTREAM_HOST_HEADER:-localhost} LOADGEN_CIDR=${LOADGEN_CIDR:-0.0.0.0/0}
  export EDGE_PER_IP_RPS=${EDGE_PER_IP_RPS:-10} EDGE_GLOBAL_RPS=${EDGE_GLOBAL_RPS:-200} EDGE_GLOBAL_BURST=${EDGE_GLOBAL_BURST:-100} EDGE_MAX_CONNS=${EDGE_MAX_CONNS:-256}
  rm -rf "$D/run/edge"; python3 "$ROOT/scripts/render_edge.py" "$m" "$D/run/edge" > /dev/null
  sut_docker rm -f bench-edge >/dev/null 2>&1 || true
  # shellcheck disable=SC2046
  sut_docker run -d --name bench-edge --network host $(cg_args "$SUT_CGROUP") -v "$D/run/edge/conf.d:/etc/nginx/conf.d:ro" -v "$D/run/edge/bench:/etc/nginx/bench:ro" nginx:1.27-alpine >/dev/null
  for i in $(seq 20); do curl -sf -o /dev/null "http://127.0.0.1:8080/__edge_health" && return 0; sleep 0.5; done
}
k6_run() {
  local d=$1 suite=$2
  docker rm -f bench-k6 >/dev/null 2>&1 || true
  # shellcheck disable=SC2046
  docker run --name bench-k6 --network host -u 0 $(cg_args "$GEN_CGROUP") -v "$ROOT:/bench:ro" -v "$d:/out" \
    -e BENCH_JSON=/out/run/bench.json -e HANDLES=/out/run/handles.json -e BASE_URL="${BASE_URL:-http://${SUT_HOST:-127.0.0.1}:8080}" \
    -e GATEWAY_URL="http://$GW_HOST:9099" -e LADDER="${LADDER:-}" -e PLATEAU_S="$PLATEAU_S" -e WARMUP_S="$WARMUP_S" -e RUN_ID="$RUN_ID" \
    -e CALIBRATION="$( [ -f "$ROOT/engines/$E/calibration.json" ] && echo /bench/engines/$E/calibration.json )" -e RACE_GAP_S="${RACE_GAP_S:-}" -e MAX_VUS="${MAX_VUS:-}" -e BUCKETS="${BUCKETS:-}" -e ADMIN_OPS_PER_MIN="${ADMIN_OPS_PER_MIN:-}" -e DEBUG="${DEBUG:-}" -e SEED="$TRIAL" -e K6_NO_USAGE_REPORT=true \
    grafana/k6:latest run --quiet --out json=/out/k6.json.gz --summary-export=/out/k6_summary.json /out/run/entry.js > "$d/logs/k6.log" 2>&1
}
db_catalog() {
  local k; k=$(python3 -c "import json;print(json.load(open('$D/db.json'))['kind'])"); [ "$k" = none ] && { echo null; return 0; }
  if [ "$k" = pg ]; then db_psql < "$ROOT/common/pg_catalog.sql"; else db_mysql < "$ROOT/common/mysql_catalog.sql"; fi
}
db_reset_statements() {
  local k; k=$(python3 -c "import json;print(json.load(open('$D/db.json'))['kind'])"); [ "$k" = none ] && { echo null; return 0; }
  if [ "$k" = pg ]; then echo "select pg_stat_statements_reset();" | db_psql >/dev/null; else echo "truncate performance_schema.events_statements_summary_by_digest;" | db_mysql >/dev/null; fi
}
db_sample() {
  local f=$D/db.json
  local kind ctr user db pw
  python3 -c "import json,sys;sys.exit(0 if json.load(open('$f'))['kind']=='none' else 1)" && return 0
  read -r kind ctr user db pw < <(python3 -c "import json;d=json.load(open('$f'));print(d['kind'],d['container'],d['user'],d['db'],d.get('password','-'))")
  if [ "$TOPOLOGY" = vm ]; then DOCKER_HOST=$SUT_DOCKER_HOST bash "$ROOT/scripts/dbsample.sh" "$1" "$2" "$kind" "$ctr" "$user" "$db" "${pw#-}"
  else bash "$ROOT/scripts/dbsample.sh" "$1" "$2" "$kind" "$ctr" "$user" "$db" "${pw#-}"; fi
}

# app_image_build IMAGE DIR [BASE]: build an engine's app image from engines/<e>/app, only when its source changed
# (the image carries label bench.src = hash of the app files). With BASE set, Dockerfile.prebuilt layers the same app over
# an image that already holds the pinned node_modules (offline hosts); otherwise Dockerfile installs from the registry.
app_image_build() {
  local img=$1 dir=$2 base=${3:-} h cur
  h=$(cd "$dir" && find . \( -name node_modules -o -path ./.medusa -o -path ./dist \) -prune -o -type f -print | LC_ALL=C sort | xargs sha256sum | sha256sum | cut -c1-16)
  cur=$(docker image inspect -f '{{index .Config.Labels "bench.src"}}' "$img" 2>/dev/null || true)
  [ "$cur" = "$h" ] && { echo "[build] $img is current ($h)"; return 0; }
  echo "[build] $img from $dir ($h)"
  if [ -n "$base" ]; then docker build -q --label "bench.src=$h" --build-arg BASE="$base" -f "$dir/Dockerfile.prebuilt" -t "$img" "$dir" >/dev/null
  else docker build -q --label "bench.src=$h" -t "$img" "$dir" >/dev/null; fi
}
