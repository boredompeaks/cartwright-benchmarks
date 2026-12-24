# Vendure 3.6 hooks (sourced by scripts/run.sh and scripts/seed.sh; functions only).
VD_DIR=$ROOT/engines/vendure
VD_STATE=${VD_STATE:-$VD_DIR/.state}
VD_SNAP=$VD_STATE/snapshot
vd_dc() { (cd "$VD_DIR" && GATEWAY_URL="http://$GW_HOST:9099" SUT_CGROUP=${SUT_CGROUP:-} DATASET_DIR=$(dirname "$DATASET") \
           docker compose -p bench-vendure -f compose.yml --env-file "$VD_STATE/.env" "$@"); }
vd_env() {   # secrets live in .state/.env, never in the repo; generated once
  mkdir -p "$VD_STATE"; [ -s "$VD_STATE/.env" ] && return 0
  umask 077; cat > "$VD_STATE/.env" <<ENV
VENDURE_DB_PASSWORD=$(openssl rand -hex 16)
SUPERADMIN_PASSWORD=$(openssl rand -hex 12)
COOKIE_SECRET=$(openssl rand -hex 32)
ENV
}
vd_get() { grep "^$1=" "$VD_STATE/.env" | head -1 | cut -d= -f2-; }   # read one value; never source the file in bash
vd_psql() { docker exec -i bench-vendure-db-1 psql -X -At -v ON_ERROR_STOP=1 -U vendure -d vendure; }
db_psql() { vd_psql; }

seed() {   # empty database, Vendure's own schema (TypeORM sync of its entities, seed step only), canonical dataset, snapshot
  vd_env
  vd_dc down -v --remove-orphans >/dev/null 2>&1 || true
  vd_dc up -d --wait db
  vd_dc run --rm -T --no-deps -e DB_SYNCHRONIZE=1 -e DATASET=/bench-data/$(basename "$DATASET") server node dist/seed.js > "$VD_STATE/seed_out.json"
  grep -h '^{"bench_seed"' "$VD_STATE/seed_out.json" | tail -1 > "$VD_STATE/seed_result.json"; chmod 600 "$VD_STATE/seed_out.json" "$VD_STATE/seed_result.json"
  [ -s "$VD_STATE/seed_result.json" ] || { echo "seed printed no result line" >&2; return 1; }
  [ "$(echo "select count(*) from job_record where state<>'COMPLETED'" | vd_psql)" = 0 ] || { echo "seed left unfinished jobs" >&2; return 1; }
  snapshot
}
snapshot() {
  mkdir -p "$VD_SNAP"
  docker exec bench-vendure-db-1 sh -c 'pg_dump --format=custom --no-owner -U vendure vendure' > "$VD_SNAP/vendure.dump.tmp"
  [ -s "$VD_SNAP/vendure.dump.tmp" ] || { echo "empty dump; snapshot not replaced" >&2; return 1; }
  mv "$VD_SNAP/vendure.dump.tmp" "$VD_SNAP/vendure.dump"
  counts > "$VD_SNAP/counts.json"
  (cd "$VD_SNAP" && sha256sum vendure.dump counts.json > SHA256SUMS)
  echo "{\"dataset_sha256\":\"$(cut -d' ' -f1 "$DATASET.sha256")\",\"at\":\"$(date -u +%FT%TZ)\"}" > "$VD_SNAP/meta.json"
}
restore() {
  [ -s "$VD_SNAP/vendure.dump" ] || { echo "no snapshot: run scripts/seed.sh vendure" >&2; return 1; }
  (cd "$VD_SNAP" && sha256sum -c --quiet SHA256SUMS) || { echo "snapshot checksum mismatch" >&2; return 1; }
  [ "$(python3 -c "import json;print(json.load(open('$VD_SNAP/meta.json'))['dataset_sha256'])")" = "$(cut -d' ' -f1 "$DATASET.sha256")" ] \
    || { echo "snapshot was seeded from a different dataset" >&2; return 1; }
  vd_dc stop server worker >/dev/null 2>&1 || true
  vd_dc up -d --wait db
  echo "select pg_terminate_backend(pid) from pg_stat_activity where datname='vendure' and pid<>pg_backend_pid();" | docker exec -i bench-vendure-db-1 psql -X -q -U vendure -d postgres >/dev/null
  docker exec bench-vendure-db-1 sh -c 'dropdb -U vendure vendure && createdb -U vendure vendure'
  docker exec -i bench-vendure-db-1 pg_restore --no-owner -U vendure -d vendure < "$VD_SNAP/vendure.dump"
  echo "create extension if not exists pg_stat_statements; vacuum analyze;" | vd_psql >/dev/null
  [ "$(counts)" = "$(cat "$VD_SNAP/counts.json")" ] || { echo "restored counts differ from snapshot" >&2; return 1; }
}
up() { vd_dc up -d server worker; }
down() { vd_dc down --remove-orphans; }
ready() {
  curl -sf -m 3 -H 'Content-Type: application/json' -d '{"query":"{ products(options:{take:1}) { totalItems } }"}' http://127.0.0.1:3000/shop-api | grep -q totalItems \
    && [ "$(docker inspect -f '{{.State.Running}}' bench-vendure-worker-1 2>/dev/null)" = true ]
}
counts() {
  echo "select json_build_object('products',(select count(*) from product p join product_translation t on t.\"baseId\"=p.id where p.\"deletedAt\" is null and t.slug not like 'race-%'),
    'variants',(select count(*) from product_variant where \"deletedAt\" is null and sku not like 'RACE-%'),
    'customers',(select count(*) from customer where \"deletedAt\" is null),
    'orders',(select count(*) from \"order\" where active=false),
    'coupons',(select count(*) from promotion where \"deletedAt\" is null and \"couponCode\" is not null),
    'stock_units',(select coalesce(sum(\"stockOnHand\"),0)::bigint from stock_level));" | vd_psql
}
handles() {
  { echo "select json_build_object(
     'products',(select json_object_agg(t.slug,json_build_object('id',p.id::text,'slug',t.slug)) from product p join product_translation t on t.\"baseId\"=p.id where p.\"deletedAt\" is null),
     'variants',(select json_object_agg(v.sku,json_build_object('id',v.id::text)) from product_variant v where v.\"deletedAt\" is null),
     'categories',(select json_object_agg(t.slug,json_build_object('id',c.id::text,'slug',t.slug)) from collection c join collection_translation t on t.\"baseId\"=c.id where not c.\"isRoot\"));" | vd_psql; } > "$D/run/idmap_raw.json"
  python3 - "$DATASET" "$D/run/idmap_raw.json" "$(vd_get SUPERADMIN_PASSWORD)" "$VD_STATE/seed_result.json" <<'PY'
import json, sys, os
ds = json.load(open(sys.argv[1])); raw = json.load(open(sys.argv[2])); so = json.load(open(sys.argv[4]))["bench_seed"]
bys = {p["slug"]: p["id"] for p in ds["products"] + ds["race_products"]}
byc = {c["slug"]: c["id"] for c in ds["categories"]}
idm = {"products": {bys[k]: v for k, v in raw["products"].items() if k in bys}, "variants": raw["variants"],
       "categories": {byc[k]: v for k, v in raw["categories"].items() if k in byc}, "customers": {},
       "extra": {"admin_email": "superadmin", "admin_password": sys.argv[3], "stock_location_id": str(so["stock_location_id"]),
                 "shipping_method_id": str(so["shipping_method_id"])}}
sys.path.insert(0, os.environ["ROOT"] + "/scripts")
import handles
print(json.dumps(handles.build(ds, idm)))
PY
}
# Backlog = job_record rows not yet done (Vendure's database job queue: search index, collection filters, emails).
# The webhook settles a payment inside its own request, so it leaves nothing queued; the gateway retries a failure.
backlog() { echo "select count(*) from job_record where state in ('PENDING','RUNNING','RETRYING')" | vd_psql 2>/dev/null || echo null; }
db_info() { echo '{"kind":"pg","container":"bench-vendure-db-1","user":"vendure","db":"vendure"}'; }
limits() { echo "vendure: no native API rate limiter or admission control; requested $1"; }
orders_since() {
  echo "select coalesce(json_agg(json_build_object('id',o.id,'created_at',extract(epoch from o.\"orderPlacedAt\"),
     'paid_at',(select extract(epoch from min(p.\"updatedAt\")) from payment p where p.\"orderId\"=o.id and p.state='Settled'),
     'intent',(select p.\"transactionId\" from payment p where p.\"orderId\"=o.id and p.state='Settled' order by p.id limit 1))),'[]')
     from \"order\" o where o.\"orderPlacedAt\" >= to_timestamp($1);" | vd_psql
}
invariants() { vd_psql < "$VD_DIR/invariants.sql"; }
roles() { echo '{"bench-vendure-server-1":"app","bench-vendure-worker-1":"worker","bench-vendure-db-1":"db",
  "bench-edge":"edge","bench-gw":"gateway","bench-k6":"loadgen"}'; }
upstream() { echo 127.0.0.1:3000; }
provenance() {
  python3 - <<'PY'
import json, subprocess
def dig(i):
    r = subprocess.run(["docker", "image", "inspect", "-f", "{{.Id}}", i], capture_output=True, text=True); return r.stdout.strip() or None
print(json.dumps({"engine": "vendure", "version": "3.6.0", "build": "engines/vendure/app (package.json pins exact versions)",
  "images": {i: dig(i) for i in ("local/vendure-bench:3.6.0", "postgres:17")}}))
PY
}
build() { app_image_build local/vendure-bench:3.6.0 "$VD_DIR/app" "${VENDURE_BASE_IMAGE:-}"; }
