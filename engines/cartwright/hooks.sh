# Cartwright hooks (sourced by scripts/run.sh and scripts/seed.sh; functions only).
CW_DIR=$ROOT/engines/cartwright
CW_STATE=${CW_STATE:-$CW_DIR/.state}
CW_SNAP=$CW_STATE/snapshot
# the engine under test: Cartwright's main branch at this commit (app/SOURCE), built from its own backend/Dockerfile
CW_COMMIT=$(sed -n 's/^commit //p' "$CW_DIR/app/SOURCE")
CW_REPO=$(sed -n 's/^repo //p' "$CW_DIR/app/SOURCE")
CW_BASE=local/cartwright:${CW_COMMIT:0:7}
CW_IMAGE=local/cartwright-bench:${CW_COMMIT:0:7}
cw_dc() { (cd "$CW_DIR" && GATEWAY_URL="http://$GW_HOST:9099" SUT_CGROUP=${SUT_CGROUP:-} SUT_CPUS=${SUT_CPUS:-2} DATASET_DIR=$(dirname "$DATASET") \
           docker compose -p bench-cartwright -f compose.yml --env-file "$CW_STATE/.env" "$@"); }
cw_env() {   # secrets live in .state/.env, never in the repo; generated once
  mkdir -p "$CW_STATE"; [ -s "$CW_STATE/.env" ] && return 0
  umask 077; { echo "CW_DB_PASSWORD=$(openssl rand -hex 16)"; echo "CW_SECRET_KEY=$(openssl rand -hex 32)"
    echo "CW_TOTP_KEY=$(openssl rand -base64 32 | tr '+/' '-_')"; echo "CW_PROVIDER_SECRET=$(openssl rand -hex 16)"
    echo "CW_WEBHOOK_SECRET=$(openssl rand -hex 32)"; echo "ADMIN_PASSWORD=$(openssl rand -hex 12)"; } > "$CW_STATE/.env"
}
cw_get() { grep "^$1=" "$CW_STATE/.env" | head -1 | cut -d= -f2-; }   # read one value; never source the file in bash
db_psql() { cw_psql; }
cw_psql() { docker exec -i bench-cartwright-db-1 psql -X -At -v ON_ERROR_STOP=1 -U cartwright -d cartwright; }
cw_manage() { docker exec -i bench-cartwright-web-1 python manage.py "$@"; }
cw_wait_up() {
  local i; for i in $(seq 1 ${1:-90}); do ready && return 0; sleep 2; done
  echo "cartwright did not come up" >&2; docker logs --tail 30 bench-cartwright-web-1 >&2; return 1
}
# the source at the pinned commit, fetched once into .state/src (its backend/Dockerfile builds the base image)
cw_source() {
  [ "$(cat "$CW_STATE/src/.commit" 2>/dev/null)" = "$CW_COMMIT" ] && return 0
  rm -rf "$CW_STATE/src.tmp"; mkdir -p "$CW_STATE/src.tmp"
  git -C "$CW_STATE/src.tmp" init -q && git -C "$CW_STATE/src.tmp" fetch -q --depth 1 "$CW_REPO" "$CW_COMMIT" \
    && git -C "$CW_STATE/src.tmp" checkout -q FETCH_HEAD || { echo "cannot fetch $CW_REPO at $CW_COMMIT" >&2; return 1; }
  [ "$(git -C "$CW_STATE/src.tmp" rev-parse HEAD)" = "$CW_COMMIT" ] || { echo "fetched commit differs from $CW_COMMIT" >&2; return 1; }
  echo "$CW_COMMIT" > "$CW_STATE/src.tmp/.commit"
  rm -rf "$CW_STATE/src"; mv "$CW_STATE/src.tmp" "$CW_STATE/src"
}

seed() {   # empty database; Cartwright's release steps (migrate, TOTP backfill); the dataset; snapshot
  cw_env; : > "$CW_STATE/limits.env"
  cw_dc down -v --remove-orphans >/dev/null 2>&1 || true
  cw_dc up -d --wait db redis
  cw_dc run --rm -T --no-deps web python manage.py migrate --noinput >/dev/null
  cw_dc run --rm -T --no-deps web python manage.py backfill_totp_encryption >/dev/null
  cw_dc run --rm -T --no-deps -e ADMIN_PASSWORD="$(cw_get ADMIN_PASSWORD)" web python manage.py bench_seed "/bench-data/$(basename "$DATASET")" \
    > "$CW_STATE/seed_out.json" 2> "$CW_STATE/seed_err.log" || { tail -20 "$CW_STATE/seed_err.log" >&2; return 1; }
  grep -h '^{"bench_seed"' "$CW_STATE/seed_out.json" | tail -1 > "$CW_STATE/seed_result.json"
  [ -s "$CW_STATE/seed_result.json" ] || { echo "seed printed no result line" >&2; return 1; }
  chmod 600 "$CW_STATE"/seed_*
  snapshot
}
snapshot() {
  mkdir -p "$CW_SNAP"
  docker exec bench-cartwright-db-1 sh -c 'pg_dump --format=custom --no-owner -U cartwright cartwright' > "$CW_SNAP/cartwright.dump.tmp"
  [ -s "$CW_SNAP/cartwright.dump.tmp" ] || { echo "empty dump; snapshot not replaced" >&2; return 1; }
  mv "$CW_SNAP/cartwright.dump.tmp" "$CW_SNAP/cartwright.dump"
  counts > "$CW_SNAP/counts.json"
  (cd "$CW_SNAP" && sha256sum cartwright.dump counts.json > SHA256SUMS)
  echo "{\"dataset_sha256\":\"$(cut -d' ' -f1 "$DATASET.sha256")\",\"at\":\"$(date -u +%FT%TZ)\"}" > "$CW_SNAP/meta.json"
}
restore() {
  [ -s "$CW_SNAP/cartwright.dump" ] || { echo "no snapshot: run scripts/seed.sh cartwright" >&2; return 1; }
  (cd "$CW_SNAP" && sha256sum -c --quiet SHA256SUMS) || { echo "snapshot checksum mismatch" >&2; return 1; }
  [ "$(python3 -c "import json;print(json.load(open('$CW_SNAP/meta.json'))['dataset_sha256'])")" = "$(cut -d' ' -f1 "$DATASET.sha256")" ] \
    || { echo "snapshot was seeded from a different dataset" >&2; return 1; }
  cw_dc rm -sf web worker beat >/dev/null 2>&1 || true
  cw_dc up -d --wait db redis
  echo "drop database if exists cartwright with (force);" | docker exec -i bench-cartwright-db-1 psql -X -q -U cartwright -d postgres >/dev/null
  echo "create database cartwright;" | docker exec -i bench-cartwright-db-1 psql -X -q -U cartwright -d postgres >/dev/null
  docker exec -i bench-cartwright-db-1 pg_restore --no-owner -U cartwright -d cartwright < "$CW_SNAP/cartwright.dump"
  echo "create extension if not exists pg_stat_statements; vacuum analyze;" | cw_psql >/dev/null
  docker exec bench-cartwright-redis-1 redis-cli flushall >/dev/null   # broker, cache and throttle state start empty
  [ "$(counts)" = "$(cat "$CW_SNAP/counts.json")" ] || { echo "restored counts differ from snapshot" >&2; return 1; }
}
up() { cw_dc up -d web worker beat; }
down() { cw_dc down --remove-orphans; }
# the catalogue answers, and the Celery worker and beat are running
ready() {
  curl -sf -m 3 'http://127.0.0.1:3000/api/v1/store/products/?page=1' | grep -q '"results"' \
    && [ "$(docker inspect -f '{{.State.Running}}' bench-cartwright-worker-1 2>/dev/null)" = true ] \
    && [ "$(docker inspect -f '{{.State.Running}}' bench-cartwright-beat-1 2>/dev/null)" = true ]
}
counts() {
  echo "select json_build_object('products',(select count(*) from products_products where slug not like 'race-%'),
    'variants',(select count(*) from products_productvariant where sku not like 'RACE-%'),
    'customers',(select count(*) from auth_user where not is_staff),
    'orders',(select count(*) from orders_order where payment_status='captured'),
    'coupons',(select count(*) from orders_coupon),
    'stock_units',(select coalesce(sum(stock),0) from products_productvariant));" | cw_psql
}
handles() {
  echo "select json_build_object(
     'products',(select json_object_agg(slug, json_build_object('id',id::text,'slug',slug)) from products_products),
     'variants',(select json_object_agg(v.sku, json_build_object('id',v.id::text,'parent',v.product_id::text,'name',v.name)) from products_productvariant v),
     'categories',(select json_object_agg(category, json_build_object('id',category,'slug',category)) from (select distinct category from products_products) c));" \
    | cw_psql > "$D/run/idmap_raw.json"
  local trust; trust=$(cw_manage bench_admin_trust) || { echo "cannot trust the admin device" >&2; return 1; }
  python3 - "$DATASET" "$D/run/idmap_raw.json" "$(cw_get ADMIN_PASSWORD)" "$CW_STATE/seed_result.json" "$trust" <<'PY'
import json, sys, os
ds = json.load(open(sys.argv[1])); raw = json.load(open(sys.argv[2])); so = json.load(open(sys.argv[4]))["bench_seed"]
bys = {p["slug"]: p["id"] for p in ds["products"] + ds["race_products"]}
byc = {c["slug"]: c["id"] for c in ds["categories"]}
idm = {"products": {bys[k]: v for k, v in raw["products"].items() if k in bys}, "variants": raw["variants"],
       "categories": {byc[k]: v for k, v in raw["categories"].items() if k in byc}, "customers": {},
       "extra": {"admin_user": so["admin_user"], "admin_password": sys.argv[3], "admin_trust": sys.argv[5], "shipping_method": so["shipping_method"]}}
sys.path.insert(0, os.environ["ROOT"] + "/scripts")
import handles
print(json.dumps(handles.build(ds, idm)))
PY
}
# Backlog = Celery tasks queued (notification outbox drain, shipping bookings, reservation expiry) plus outbox rows not
# yet delivered. The webhook and the shopper's return pay the order inside their own request.
backlog() {
  local q o; q=$(docker exec bench-cartwright-redis-1 redis-cli llen celery 2>/dev/null) || { echo null; return; }
  o=$(echo "select count(*) from common_notificationoutbox where status in ('pending','processing')" | cw_psql 2>/dev/null) || o=0
  echo $(( ${q:-0} + ${o:-0} ))
}
db_info() { echo '{"kind":"pg","container":"bench-cartwright-db-1","user":"cartwright","db":"cartwright"}'; }
# Cartwright's own limiters: adaptive admission control (common/admission.py; 503 + Retry-After) and DRF rate limits per
# client address or user (cart 60/min, checkout 60/min, coupon 10/min, auth 10/min, payment 10/min, webhook 120/min;
# 429 + Retry-After; counted per gunicorn worker, in each process's memory). "on" leaves them as shipped; "off" switches
# admission control off and raises every rate out of reach (Cartwright's own settings), then restarts the app.
CW_RATES="THROTTLE_COUPON_RATE THROTTLE_CART_RATE THROTTLE_CHECKOUT_GUEST_RATE THROTTLE_AUTH_RATE THROTTLE_REGISTER_RATE THROTTLE_USERNAME_PROBE_RATE
  THROTTLE_RECOVERY_RATE THROTTLE_GUEST_RECOVERY_RATE THROTTLE_GUEST_CLAIM_RATE PAYMENT_THROTTLE_RATE THROTTLE_GUEST_PAYMENT_RATE THROTTLE_GUEST_VERIFY_RATE
  THROTTLE_RESTOCK_RATE THROTTLE_RESTOCK_GUEST_RATE THROTTLE_RESTOCK_UNSUBSCRIBE_RATE THROTTLE_WEBHOOK_RATE THROTTLE_TRACKING_RATE THROTTLE_ADMIN_LOGIN_RATE"
limits() {
  local want=$1 f="$CW_STATE/limits.env" r
  if [ "$want" = off ]; then { echo "ADMISSION_ENABLED=false"; for r in $CW_RATES; do echo "$r=1000000/second"; done; } > "$f.new"
  else : > "$f.new"; fi
  if ! cmp -s "$f.new" "$f"; then mv "$f.new" "$f"; cw_dc up -d web worker beat >/dev/null 2>&1 && cw_wait_up 60 >/dev/null || return 1; else rm -f "$f.new"; fi
  [ "$want" = off ] && echo "cartwright: admission control off, every rate limit raised out of reach (limits off)" \
    || echo "cartwright: admission control and rate limits as shipped (limits on)"
}
orders_since() {
  echo "select coalesce(json_agg(json_build_object('id',o.id,'created_at',extract(epoch from o.created_at),
     'paid_at',extract(epoch from o.paid_at),'intent',o.razorpay_payment_id)),'[]')
     from orders_order o where o.created_at >= to_timestamp($1);" | cw_psql
}
invariants() { cw_psql < "$CW_DIR/invariants.sql"; }
roles() { echo '{"bench-cartwright-web-1":"app","bench-cartwright-worker-1":"worker","bench-cartwright-beat-1":"worker","bench-cartwright-db-1":"db","bench-cartwright-redis-1":"cache",
  "bench-edge":"edge","bench-gw":"gateway","bench-k6":"loadgen"}'; }
upstream() { echo 127.0.0.1:3000; }
provenance() {
  python3 - "$CW_IMAGE" "$CW_BASE" "$CW_COMMIT" <<'PY'
import json, subprocess, sys
def dig(i):
    r = subprocess.run(["docker", "image", "inspect", "-f", "{{.Id}}", i], capture_output=True, text=True); return r.stdout.strip() or None
print(json.dumps({"engine": "cartwright", "version": "main at " + sys.argv[3], "build": "engines/cartwright/app over Cartwright's own backend/Dockerfile at that commit",
  "images": {i: dig(i) for i in (sys.argv[1], sys.argv[2], "postgres:17", "redis:8-alpine@sha256:7c001f908c1ff6b7cb87fabf75dce17abea4de0f4a4a1e26d94a43a7c2a4ddb2")}}))
PY
}
# the base image is Cartwright's own Dockerfile at the pinned commit; CARTWRIGHT_BASE_IMAGE names one built elsewhere
build() {
  local base=${CARTWRIGHT_BASE_IMAGE:-$CW_BASE}
  if [ -z "${CARTWRIGHT_BASE_IMAGE:-}" ] && [ "$(docker image inspect -f '{{index .Config.Labels "bench.commit"}}' "$CW_BASE" 2>/dev/null)" != "$CW_COMMIT" ]; then
    cw_source && echo "[build] $CW_BASE from $CW_REPO at ${CW_COMMIT:0:12}" \
      && docker build -q --label "bench.commit=$CW_COMMIT" -t "$CW_BASE" "$CW_STATE/src/backend" >/dev/null || return 1
  fi
  # the bench layer is rebuilt when its files or the base image change
  local h cur; h=$( (cd "$CW_DIR/app" && find . -type f -print | LC_ALL=C sort | xargs sha256sum; docker image inspect -f '{{.Id}}' "$base") | sha256sum | cut -c1-16)
  cur=$(docker image inspect -f '{{index .Config.Labels "bench.src"}}' "$CW_IMAGE" 2>/dev/null || true)
  [ "$cur" = "$h" ] && { echo "[build] $CW_IMAGE is current ($h)"; return 0; }
  echo "[build] $CW_IMAGE from $CW_DIR/app over $base ($h)"
  docker build -q --label "bench.src=$h" --build-arg BASE="$base" -t "$CW_IMAGE" "$CW_DIR/app" >/dev/null
}
