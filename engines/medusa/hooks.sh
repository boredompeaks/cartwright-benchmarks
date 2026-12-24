# Medusa 2.24 hooks (sourced by scripts/run.sh and scripts/seed.sh; functions only).
MD_DIR=$ROOT/engines/medusa
MD_STATE=${MD_STATE:-$MD_DIR/.state}
MD_SNAP=$MD_STATE/snapshot
md_dc() { (cd "$MD_DIR" && GATEWAY_URL="http://$GW_HOST:9099" SUT_CGROUP=${SUT_CGROUP:-} DATASET_DIR=$(dirname "$DATASET") \
           docker compose -p bench-medusa -f compose.yml --env-file "$MD_STATE/.env" "$@"); }
md_env() {   # secrets live in .state/.env, never in the repo; generated once
  mkdir -p "$MD_STATE"; [ -s "$MD_STATE/.env" ] && return 0
  umask 077; cat > "$MD_STATE/.env" <<ENV
MEDUSA_DB_PASSWORD=$(openssl rand -hex 16)
JWT_SECRET=$(openssl rand -hex 32)
COOKIE_SECRET=$(openssl rand -hex 32)
ADMIN_EMAIL=admin@bench.example
ADMIN_PASSWORD=$(openssl rand -hex 12)
ENV
}
md_get() { grep "^$1=" "$MD_STATE/.env" | head -1 | cut -d= -f2-; }   # read one value; never source the file in bash
md_psql() { docker exec -i bench-medusa-db-1 psql -X -At -v ON_ERROR_STOP=1 -U medusa -d medusa; }
db_psql() { md_psql; }
md_seed_out() { grep -h '^{"publishable_key"' "$MD_STATE/seed_out.json" | tail -1; }   # Medusa logs after the script's own line

seed() {   # fresh database, Medusa's own migrations, canonical dataset through Medusa's workflows, snapshot
  md_env
  md_dc down -v --remove-orphans >/dev/null 2>&1 || true
  md_dc up -d --wait db redis
  md_dc run --rm -T --no-deps server npx medusa db:migrate >/dev/null
  md_dc run --rm -T --no-deps -e DATASET=/bench-data/$(basename "$DATASET") -e ADMIN_EMAIL="$(md_get ADMIN_EMAIL)" \
     -e ADMIN_PASSWORD="$(md_get ADMIN_PASSWORD)" server npx medusa exec ./src/scripts/seed.js > "$MD_STATE/seed_out.json"
  chmod 600 "$MD_STATE/seed_out.json"
  md_seed_out > "$MD_STATE/seed_result.json"; chmod 600 "$MD_STATE/seed_result.json"
  [ -s "$MD_STATE/seed_result.json" ] || { echo "seed printed no result line" >&2; return 1; }
  snapshot
}
snapshot() {
  mkdir -p "$MD_SNAP"
  docker exec bench-medusa-db-1 sh -c 'pg_dump --format=custom --no-owner -U medusa medusa' > "$MD_SNAP/medusa.dump.tmp"
  [ -s "$MD_SNAP/medusa.dump.tmp" ] || { echo "empty dump; snapshot not replaced" >&2; return 1; }
  mv "$MD_SNAP/medusa.dump.tmp" "$MD_SNAP/medusa.dump"
  counts > "$MD_SNAP/counts.json"
  (cd "$MD_SNAP" && sha256sum medusa.dump counts.json > SHA256SUMS)
  echo "{\"dataset_sha256\":\"$(cut -d' ' -f1 "$DATASET.sha256")\",\"at\":\"$(date -u +%FT%TZ)\"}" > "$MD_SNAP/meta.json"
}
restore() {
  [ -s "$MD_SNAP/medusa.dump" ] || { echo "no snapshot: run scripts/seed.sh medusa" >&2; return 1; }
  (cd "$MD_SNAP" && sha256sum -c --quiet SHA256SUMS) || { echo "snapshot checksum mismatch" >&2; return 1; }
  [ "$(python3 -c "import json;print(json.load(open('$MD_SNAP/meta.json'))['dataset_sha256'])")" = "$(cut -d' ' -f1 "$DATASET.sha256")" ] \
    || { echo "snapshot was seeded from a different dataset" >&2; return 1; }
  md_dc stop server worker >/dev/null 2>&1 || true
  md_dc up -d --wait db redis
  echo "select pg_terminate_backend(pid) from pg_stat_activity where datname='medusa' and pid<>pg_backend_pid();" | docker exec -i bench-medusa-db-1 psql -X -q -U medusa -d postgres >/dev/null
  docker exec bench-medusa-db-1 sh -c 'dropdb -U medusa medusa && createdb -U medusa medusa'
  docker exec -i bench-medusa-db-1 pg_restore --no-owner -U medusa -d medusa < "$MD_SNAP/medusa.dump"
  echo "create extension if not exists pg_stat_statements; vacuum analyze;" | md_psql >/dev/null
  docker exec bench-medusa-redis-1 redis-cli flushall >/dev/null
  [ "$(counts)" = "$(cat "$MD_SNAP/counts.json")" ] || { echo "restored counts differ from snapshot" >&2; return 1; }
}
up() { md_dc up -d server worker; }
down() { md_dc down --remove-orphans; }
ready() {
  local k; k=$(python3 -c "import json;print(json.load(open('$MD_STATE/seed_result.json'))['publishable_key'])")
  curl -sf -m 3 -H "x-publishable-api-key: $k" 'http://127.0.0.1:9000/store/products?limit=1' | grep -q '"products"' \
    && curl -sf -m 2 http://127.0.0.1:9001/health >/dev/null
}
counts() {
  echo "select json_build_object('products',(select count(*) from product where deleted_at is null and handle not like 'race-%'),
    'variants',(select count(*) from product_variant where deleted_at is null and sku not like 'RACE-%'),
    'customers',(select count(*) from customer where deleted_at is null and has_account),
    'orders',(select count(*) from \"order\" where deleted_at is null),
    'coupons',(select count(*) from promotion where deleted_at is null and code is not null),
    'stock_units',(select coalesce(sum(stocked_quantity),0)::bigint from inventory_level where deleted_at is null));" | md_psql
}
handles() {
  { echo "select json_build_object(
     'products',(select json_object_agg(p.handle,json_build_object('id',p.id,'slug',p.handle)) from product p where p.deleted_at is null),
     'variants',(select json_object_agg(v.sku,json_build_object('id',v.id)) from product_variant v where v.deleted_at is null),
     'categories',(select json_object_agg(c.handle,json_build_object('id',c.id,'slug',c.handle)) from product_category c where c.deleted_at is null),
     'inventory',(select json_object_agg(i.sku,i.id) from inventory_item i where i.deleted_at is null));" | md_psql; } > "$D/run/idmap_raw.json"
  python3 - "$DATASET" "$D/run/idmap_raw.json" "$(md_get ADMIN_EMAIL)" "$(md_get ADMIN_PASSWORD)" "$MD_STATE/seed_result.json" <<'PY'
import json, sys, os
ds = json.load(open(sys.argv[1])); raw = json.load(open(sys.argv[2])); so = json.load(open(sys.argv[5]))
bys = {p["slug"]: p["id"] for p in ds["products"] + ds["race_products"]}
byc = {c["slug"]: c["id"] for c in ds["categories"]}
var = {k: {**v, "inventory_item_id": raw["inventory"].get(k)} for k, v in raw["variants"].items()}
idm = {"products": {bys[k]: v for k, v in raw["products"].items() if k in bys}, "variants": var,
       "categories": {byc[k]: v for k, v in raw["categories"].items() if k in byc}, "customers": {},
       "extra": {"publishable_key": so["publishable_key"], "region_id": so["region_id"], "location_id": so["location_id"],
                 "shipping_option_id": so["shipping_option_id"], "admin_email": sys.argv[3], "admin_password": sys.argv[4]}}
sys.path.insert(0, os.environ["ROOT"] + "/scripts")
import handles
print(json.dumps(handles.build(ds, idm)))
PY
}
# Backlog = jobs waiting in Medusa's BullMQ queues (event bus and workflow engine) + paid carts not yet turned into orders
# (the webhook path completes them asynchronously in the worker).
backlog() {
  local q p
  # waiting/active/prioritized jobs, plus delayed ones that are not the next run of a repeatable job (workflows-cleaner)
  q=$(docker exec bench-medusa-redis-1 sh -c 'n=0; for k in $(redis-cli --scan --pattern "bull:*:id"); do b=${k%:id};
      w=$(redis-cli llen $b:wait); a=$(redis-cli llen $b:active); p=$(redis-cli zcard $b:prioritized); d=$(redis-cli zcard $b:delayed); r=$(redis-cli zcard $b:repeat);
      d=$((d - r)); [ $d -lt 0 ] && d=0; n=$((n + w + a + p + d)); done; echo $n' 2>/dev/null) || { echo null; return; }
  p=$(echo "select count(*) from payment_session s join cart_payment_collection cp on cp.payment_collection_id=s.payment_collection_id
            join cart c on c.id=cp.cart_id where s.deleted_at is null and c.completed_at is null and s.data->>'intent_id' is not null
            and exists (select 1 from payment p where p.payment_session_id=s.id and p.captured_at is not null)" | md_psql 2>/dev/null) || { echo null; return; }
  echo $(( q + p ))
}
db_info() { echo '{"kind":"pg","container":"bench-medusa-db-1","user":"medusa","db":"medusa"}'; }
limits() { echo "medusa: no native API rate limiter or admission control; requested $1"; }
orders_since() {
  echo "select coalesce(json_agg(json_build_object('id',o.id,'created_at',extract(epoch from o.created_at),
     'paid_at',(select extract(epoch from min(p.captured_at)) from order_payment_collection op join payment p on p.payment_collection_id=op.payment_collection_id
                where op.order_id=o.id),
     'intent',(select s.data->>'intent_id' from order_payment_collection op join payment_session s on s.payment_collection_id=op.payment_collection_id
                where op.order_id=o.id order by s.created_at limit 1))),'[]')
     from \"order\" o where o.created_at >= to_timestamp($1);" | md_psql
}
invariants() { md_psql < "$MD_DIR/invariants.sql"; }
roles() { echo '{"bench-medusa-server-1":"app","bench-medusa-worker-1":"worker","bench-medusa-db-1":"db","bench-medusa-redis-1":"cache",
  "bench-edge":"edge","bench-gw":"gateway","bench-k6":"loadgen"}'; }
upstream() { echo 127.0.0.1:9000; }
provenance() {
  python3 - <<'PY'
import json, subprocess
def dig(i):
    r = subprocess.run(["docker", "image", "inspect", "-f", "{{.Id}}", i], capture_output=True, text=True); return r.stdout.strip() or None
print(json.dumps({"engine": "medusa", "version": "2.24.3", "build": "engines/medusa/app (package-lock.json pins every dependency)",
  "images": {i: dig(i) for i in ("local/medusa-bench:2.24.3", "postgres:17", "redis:8-alpine")}}))
PY
}
build() { app_image_build local/medusa-bench:2.24.3 "$MD_DIR/app" "${MEDUSA_BASE_IMAGE:-}"; }
