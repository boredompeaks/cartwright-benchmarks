# Adapter contract, shell side, for the fake engine (harness self-test). Real adapters follow this file's shape.
FAKE_PORT=${FAKE_PORT:-8081}
up() {
  sut_docker rm -f bench-fake-app >/dev/null 2>&1 || true
  # shellcheck disable=SC2046
  sut_docker run -d --name bench-fake-app --network host $(cg_args "$SUT_CGROUP") -v "$ROOT:/bench:ro" -w /bench \
    -e DATASET=/bench/dataset/.generated/canonical.json -e PORT=$FAKE_PORT -e GATEWAY_URL=http://$GW_HOST:9099 \
    -e SELF_URL=http://127.0.0.1:$FAKE_PORT -e FAKE_BUGS="${FAKE_BUGS:-}" node:22-alpine node engines/_fake/server.js >/dev/null
}
down() { sut_docker rm -f bench-fake-app >/dev/null 2>&1 || true; }
ready() { curl -sf "http://127.0.0.1:$FAKE_PORT/health" >/dev/null; }
restore() { down; }                         # state is in memory; a fresh container is a fresh snapshot
counts() { curl -sf "http://127.0.0.1:$FAKE_PORT/__counts"; }
handles() { python3 "$ROOT/scripts/handles.py" identity "$DATASET"; }
backlog() { echo 0; }
db_info() { echo '{"kind":"none"}'; }
limits() { echo "fake engine has no native limiter ($1)"; }
orders_since() { curl -sf "http://127.0.0.1:$FAKE_PORT/__orders"; }
invariants() { curl -sf "http://127.0.0.1:$FAKE_PORT/__invariants"; }
roles() { echo '{"bench-fake-app":"app","bench-edge":"edge","bench-gw":"gateway","bench-k6":"loadgen"}'; }
upstream() { echo "127.0.0.1:$FAKE_PORT"; }
provenance() { echo "{\"engine\":\"fake\",\"image\":\"node:22-alpine\",\"digest\":\"$(docker image inspect -f '{{index .RepoDigests 0}}' node:22-alpine 2>/dev/null)\"}"; }
build() { :; }   # runs a stock node image
