# Saleor adapter, shell side. Sourced by scripts/run.sh and scripts/seed.sh.
SA_DIR=$ROOT/engines/saleor
SA_STATE=${SA_STATE:-$SA_DIR/.state}
SA_SNAP=$SA_STATE/snapshot
sa_dc() { (cd "$SA_DIR" && STATE_DIR=$SA_STATE GATEWAY_URL="http://$GW_HOST:9099" SUT_CGROUP=${SUT_CGROUP:-} DATASET_DIR=$(dirname "$DATASET") \
           docker compose -p bench-saleor -f compose.yml --env-file "$SA_STATE/.env" "$@"); }
sa_env() {   # secrets live in .state/.env, never in the repo; generated once
  mkdir -p "$SA_STATE"
  [ -s "$SA_STATE/.env" ] && return 0
  local key; key=$(openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:2048 2>/dev/null | awk 'BEGIN{ORS=""} NR>1{printf "\\n"} {printf "%s",$0}')
  umask 077; cat > "$SA_STATE/.env" <<ENV
SALEOR_SECRET_KEY=$(openssl rand -hex 32)
SALEOR_DB_PASSWORD=$(openssl rand -hex 16)
RSA_PRIVATE_KEY="$key"
ADMIN_EMAIL=admin@bench.example
ADMIN_PASSWORD=$(openssl rand -hex 12)
ENV
}
sa_get() { grep "^$1=" "$SA_STATE/.env" | head -1 | cut -d= -f2-; }   # read one value; never source the file in bash
sa_psql() { docker exec -i bench-saleor-db-1 psql -X -At -v ON_ERROR_STOP=1 -U saleor -d saleor; }
db_psql() { sa_psql; }

seed() {   # fresh database, migrate, load the canonical dataset, snapshot
  sa_env
  sa_dc down -v --remove-orphans >/dev/null 2>&1 || true
  sa_dc up -d --wait db redis
  sa_dc run --rm -T api python3 manage.py migrate --noinput >/dev/null
  sa_dc run --rm -T -e DATASET=/bench-data/$(basename "$DATASET") -e ADMIN_EMAIL="$(sa_get ADMIN_EMAIL)" -e ADMIN_PASSWORD="$(sa_get ADMIN_PASSWORD)" \
     -e APP_URL=http://127.0.0.1:3001 api sh -c 'python3 manage.py shell < /bench-seed/seed.py' > "$SA_STATE/seed_out.json"
  python3 -c "import json;d=json.loads(open('$SA_STATE/seed_out.json').read().strip().splitlines()[-1]);open('$SA_STATE/app_token','w').write(d['app_token'])"
  chmod 600 "$SA_STATE/app_token" "$SA_STATE/seed_out.json"
  snapshot
}
snapshot() {
  mkdir -p "$SA_SNAP"
  docker exec bench-saleor-db-1 sh -c 'pg_dump --format=custom --no-owner -U saleor saleor' > "$SA_SNAP/saleor.dump.tmp"
  [ -s "$SA_SNAP/saleor.dump.tmp" ] || { echo "empty dump; snapshot not replaced" >&2; return 1; }
  mv "$SA_SNAP/saleor.dump.tmp" "$SA_SNAP/saleor.dump"
  counts > "$SA_SNAP/counts.json"
  (cd "$SA_SNAP" && sha256sum saleor.dump counts.json > SHA256SUMS)
  echo "{\"dataset_sha256\":\"$(cut -d' ' -f1 "$DATASET.sha256")\",\"at\":\"$(date -u +%FT%TZ)\"}" > "$SA_SNAP/meta.json"
}
restore() {
  [ -s "$SA_SNAP/saleor.dump" ] || { echo "no snapshot: run scripts/seed.sh saleor" >&2; return 1; }
  (cd "$SA_SNAP" && sha256sum -c --quiet SHA256SUMS) || { echo "snapshot checksum mismatch" >&2; return 1; }
  [ "$(python3 -c "import json;print(json.load(open('$SA_SNAP/meta.json'))['dataset_sha256'])")" = "$(cut -d' ' -f1 "$DATASET.sha256")" ] \
    || { echo "snapshot was seeded from a different dataset" >&2; return 1; }
  sa_dc stop api worker scheduler payment-app >/dev/null 2>&1 || true
  sa_dc up -d --wait db redis
  echo "select pg_terminate_backend(pid) from pg_stat_activity where datname='saleor' and pid<>pg_backend_pid();" | docker exec -i bench-saleor-db-1 psql -X -q -U saleor -d postgres >/dev/null
  docker exec bench-saleor-db-1 sh -c 'dropdb -U saleor saleor && createdb -U saleor saleor'
  docker exec -i bench-saleor-db-1 pg_restore --no-owner -U saleor -d saleor < "$SA_SNAP/saleor.dump"
  echo "create extension if not exists pg_stat_statements; vacuum analyze;" | sa_psql >/dev/null
  docker exec bench-saleor-redis-1 redis-cli flushall >/dev/null
  [ "$(counts)" = "$(cat "$SA_SNAP/counts.json")" ] || { echo "restored counts differ from snapshot" >&2; return 1; }
}
up() { sa_dc up -d api worker scheduler payment-app; }
down() { sa_dc down --remove-orphans; }
ready() {
  curl -sf -m 3 -H 'Content-Type: application/json' -d '{"query":"{ shop { name } }"}' http://127.0.0.1:8000/graphql/ | grep -q '"name"' \
    && curl -sf -m 2 http://127.0.0.1:3001/health >/dev/null
}
counts() {
  echo "select json_build_object('products',(select count(*) from product_product where slug not like 'race-%'),
    'variants',(select count(*) from product_productvariant where sku not like 'RACE-%'),
    'customers',(select count(*) from account_user where not is_staff),'orders',(select count(*) from order_order),
    'coupons',(select count(*) from discount_vouchercode),'stock_units',(select sum(quantity) from warehouse_stock));" | sa_psql
}
handles() {
  { echo "select json_build_object(
     'products',(select json_object_agg(p.slug,json_build_object('id',encode(convert_to('Product:'||p.id,'utf8'),'base64'),'slug',p.slug)) from product_product p),
     'variants',(select json_object_agg(v.sku,json_build_object('id',encode(convert_to('ProductVariant:'||v.id,'utf8'),'base64'),
        'listing_id',(select encode(convert_to('ProductVariantChannelListing:'||l.id,'utf8'),'base64') from product_productvariantchannellisting l where l.variant_id=v.id limit 1))) from product_productvariant v),
     'categories',(select json_object_agg(c.slug,json_build_object('id',encode(convert_to('Category:'||c.id,'utf8'),'base64'),'slug',c.slug)) from product_category c),
     'customers','{}'::json,
     'warehouse_id',(select encode(convert_to('Warehouse:'||id,'utf8'),'base64') from warehouse_warehouse where slug='bench-wh'),
     'channel_id',(select encode(convert_to('Channel:'||id,'utf8'),'base64') from channel_channel where slug='default-channel'));" | sa_psql; } > "$D/run/idmap_raw.json"
  python3 - "$DATASET" "$D/run/idmap_raw.json" "$(sa_get ADMIN_EMAIL)" "$(sa_get ADMIN_PASSWORD)" "$SA_STATE/seed_out.json" <<'PY'
import json, subprocess, sys
ds = json.load(open(sys.argv[1])); raw = json.load(open(sys.argv[2]))
bys = {p["slug"]: p["id"] for p in ds["products"] + ds["race_products"]}
byc = {c["slug"]: c["id"] for c in ds["categories"]}
idm = {"products": {bys[k]: v for k, v in raw["products"].items() if k in bys}, "variants": raw["variants"],
       "categories": {byc[k]: v for k, v in raw["categories"].items() if k in byc}, "customers": {},
       "extra": {"channel": "default-channel", "admin_email": sys.argv[3], "admin_password": sys.argv[4],
                 "warehouse_id": raw["warehouse_id"], "channel_id": raw["channel_id"],
                 "app_id": json.loads(open(sys.argv[5]).read().strip().splitlines()[-1])["app_id"]}}
sys.path.insert(0, __import__("os").environ["ROOT"] + "/scripts")
import handles
print(json.dumps(handles.build(ds, idm)))
PY
}
# Backlog = queued Celery tasks + fully paid checkouts that Saleor has not turned into orders yet. The second part matters:
# with automatically_complete_fully_paid_checkouts, Saleor's beat checks once a minute and completes a checkout only after
# automatic_completion_delay (1 min), so a payment that lands near the window end needs up to ~2 min after it. Without this
# term the run tore the stack down first and reported "charged, no order" (Saleor smoke, pi_00000035; it completed later).
backlog() {
  local q p; q=$(docker exec bench-saleor-redis-1 redis-cli -n 0 llen celery 2>/dev/null) || { echo null; return; }
  p=$(echo "select count(*) from checkout_checkout c where c.charge_status in ('full','overcharged') and c.completing_started_at is null
            and not exists (select 1 from order_order o where o.checkout_token=c.token::text)" | sa_psql -tA 2>/dev/null) || { echo null; return; }
  echo $(( q + p ))
}
db_info() { echo '{"kind":"pg","container":"bench-saleor-db-1","user":"saleor","db":"saleor"}'; }
limits() { echo "saleor: no native API rate limiter (login attempt delay stays on in every mode); requested $1"; }
orders_since() {
  echo "select coalesce(json_agg(json_build_object('id',o.id,'created_at',extract(epoch from o.created_at),
     'paid_at',(select extract(epoch from min(e.created_at)) from payment_transactionevent e join payment_transactionitem t on t.id=e.transaction_id
                where t.order_id=o.id and e.type='charge_success'),
     'intent',(select t.psp_reference from payment_transactionitem t where t.order_id=o.id order by t.id limit 1))),'[]')
     from order_order o where o.created_at >= to_timestamp($1);" | sa_psql
}
invariants() { sa_psql < "$SA_DIR/invariants.sql"; }
roles() { echo '{"bench-saleor-api-1":"app","bench-saleor-payment-app-1":"app","bench-saleor-worker-1":"worker","bench-saleor-scheduler-1":"worker",
  "bench-saleor-db-1":"db","bench-saleor-redis-1":"cache","bench-edge":"edge","bench-gw":"gateway","bench-k6":"loadgen"}'; }
upstream() { echo 127.0.0.1:8000; }
provenance() {
  python3 - <<'PY'
import json, subprocess
def dig(i):
    r = subprocess.run(["docker", "image", "inspect", "-f", "{{.Id}}", i], capture_output=True, text=True); return r.stdout.strip() or None
print(json.dumps({"engine": "saleor", "version": "3.23.55", "build": "local image built from the 3.23.55 tag source",
  "images": {i: dig(i) for i in ("local/saleor:3.23.55", "postgres:17", "redis:8-alpine", "node:22-alpine")}}))
PY
}
# Saleor's image is upstream's own Dockerfile at the 3.23.55 tag (ghcr.io images were unreachable when this was written;
# set SALEOR_IMAGE_SOURCE to a local checkout of the tag on an offline host)
build() {
  docker image inspect local/saleor:3.23.55 >/dev/null 2>&1 && { echo "[build] local/saleor:3.23.55 is present"; return 0; }
  docker build -q -t local/saleor:3.23.55 "${SALEOR_IMAGE_SOURCE:-https://github.com/saleor/saleor.git#3.23.55}" >/dev/null
}
