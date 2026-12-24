# EverShop 2.4 hooks (sourced by scripts/run.sh and scripts/seed.sh; functions only).
ES_DIR=$ROOT/engines/evershop
ES_STATE=${ES_STATE:-$ES_DIR/.state}
ES_SNAP=$ES_STATE/snapshot
ES_IMAGE=local/evershop-bench:2.4.0
es_dc() { (cd "$ES_DIR" && GATEWAY_URL="http://$GW_HOST:9099" SUT_CGROUP=${SUT_CGROUP:-} DATASET_DIR=$(dirname "$DATASET") \
           docker compose -p bench-evershop -f compose.yml --env-file "$ES_STATE/.env" "$@"); }
es_env() {   # secrets live in .state/.env, never in the repo; generated once
  mkdir -p "$ES_STATE"; [ -s "$ES_STATE/.env" ] && return 0
  umask 077; { echo "EVERSHOP_DB_PASSWORD=$(openssl rand -hex 16)"; echo "ADMIN_PASSWORD=Bx$(openssl rand -hex 10)"
    for k in JWT_ADMIN_SECRET JWT_ADMIN_REFRESH_SECRET JWT_CUSTOMER_SECRET JWT_CUSTOMER_REFRESH_SECRET ORDER_TRACKING_TOKEN_SECRET \
             CART_RECOVERY_TOKEN_SECRET COOKIE_SECRET; do echo "$k=$(openssl rand -hex 32)"; done; } > "$ES_STATE/.env"
}
es_get() { grep "^$1=" "$ES_STATE/.env" | head -1 | cut -d= -f2-; }   # read one value; never source the file in bash
es_psql() { docker exec -i bench-evershop-db-1 psql -X -At -v ON_ERROR_STOP=1 -U evershop -d evershop; }
db_psql() { es_psql; }
es_wait_up() {
  local i; for i in $(seq 1 ${1:-90}); do ready && return 0; sleep 2; done
  echo "evershop did not come up" >&2; docker logs --tail 30 bench-evershop-app-1 >&2; return 1
}
es_events_settle() {   # EverShop's subscriber process works through the event table; wait until it is empty
  local i n; for i in $(seq 1 ${1:-300}); do n=$(backlog); [ "$n" = 0 ] && return 0; sleep 2; done
  echo "events still pending after seeding: $n" >&2; return 1
}

seed() {   # empty database; EverShop's own migrations (run by `evershop start`); its admin CLI; the dataset; snapshot
  es_env
  es_dc down -v --remove-orphans >/dev/null 2>&1 || true
  es_dc up -d --wait db
  es_dc up -d app && es_wait_up && es_dc stop app >/dev/null
  es_dc run --rm -T --no-deps app npm run -s user:create -- --name "Bench Admin" --email admin@bench.example --password "$(es_get ADMIN_PASSWORD)" >/dev/null
  es_dc run --rm -T --no-deps -e ALLOW_CONFIG_MUTATIONS=true -e DATASET=/bench-data/$(basename "$DATASET") app node bench/seed.mjs \
    > "$ES_STATE/seed_out.json" 2> "$ES_STATE/seed_err.log" || { tail -20 "$ES_STATE/seed_err.log" >&2; return 1; }
  grep -h '^{"bench_seed"' "$ES_STATE/seed_out.json" | tail -1 > "$ES_STATE/seed_result.json"; chmod 600 "$ES_STATE"/seed_*
  [ -s "$ES_STATE/seed_result.json" ] || { echo "seed printed no result line" >&2; return 1; }
  es_dc up -d app && es_wait_up && es_events_settle && es_dc stop app >/dev/null
  # EverShop has no stock ledger: keep each product's stock as seeded, for the invariants (invariants.sql)
  echo "create table bench_stock_baseline as select i.product_inventory_product_id product_id, i.qty, p.updated_at
        from product_inventory i join product p on p.product_id = i.product_inventory_product_id;" | es_psql >/dev/null
  snapshot
}
snapshot() {
  mkdir -p "$ES_SNAP"
  docker exec bench-evershop-db-1 sh -c 'pg_dump --format=custom --no-owner -U evershop evershop' > "$ES_SNAP/evershop.dump.tmp"
  [ -s "$ES_SNAP/evershop.dump.tmp" ] || { echo "empty dump; snapshot not replaced" >&2; return 1; }
  mv "$ES_SNAP/evershop.dump.tmp" "$ES_SNAP/evershop.dump"
  counts > "$ES_SNAP/counts.json"
  (cd "$ES_SNAP" && sha256sum evershop.dump counts.json > SHA256SUMS)
  echo "{\"dataset_sha256\":\"$(cut -d' ' -f1 "$DATASET.sha256")\",\"at\":\"$(date -u +%FT%TZ)\"}" > "$ES_SNAP/meta.json"
}
restore() {
  [ -s "$ES_SNAP/evershop.dump" ] || { echo "no snapshot: run scripts/seed.sh evershop" >&2; return 1; }
  (cd "$ES_SNAP" && sha256sum -c --quiet SHA256SUMS) || { echo "snapshot checksum mismatch" >&2; return 1; }
  [ "$(python3 -c "import json;print(json.load(open('$ES_SNAP/meta.json'))['dataset_sha256'])")" = "$(cut -d' ' -f1 "$DATASET.sha256")" ] \
    || { echo "snapshot was seeded from a different dataset" >&2; return 1; }
  es_dc stop app >/dev/null 2>&1 || true
  es_dc up -d --wait db
  echo "select pg_terminate_backend(pid) from pg_stat_activity where datname='evershop' and pid<>pg_backend_pid();" | docker exec -i bench-evershop-db-1 psql -X -q -U evershop -d postgres >/dev/null
  docker exec bench-evershop-db-1 sh -c 'dropdb -U evershop evershop && createdb -U evershop evershop'
  docker exec -i bench-evershop-db-1 pg_restore --no-owner -U evershop -d evershop < "$ES_SNAP/evershop.dump"
  echo "create extension if not exists pg_stat_statements; vacuum analyze;" | es_psql >/dev/null
  [ "$(counts)" = "$(cat "$ES_SNAP/counts.json")" ] || { echo "restored counts differ from snapshot" >&2; return 1; }
}
up() { es_dc up -d app; }
down() { es_dc down --remove-orphans; }
# the app answers GraphQL and its event-subscriber child process is running
ready() {
  curl -sf -m 3 -H 'Content-Type: application/json' -d '{"query":"{ products(filters: [{key: \"limit\", operation: eq, value: \"1\"}]) { total } }"}' \
    http://127.0.0.1:3000/api/graphql | grep -q '"total"' \
    && docker exec bench-evershop-app-1 sh -c 'grep -qs event-manager /proc/[0-9]*/cmdline' 2>/dev/null
}
counts() {
  echo "select json_build_object('products',(select count(*) from product p where p.visibility and p.sku not like 'RACE-%'),
    'variants',(select count(*) from product where sku not like 'RACE-%'),
    'customers',(select count(*) from customer),
    'orders',(select count(*) from \"order\" where placed_at is not null),
    'coupons',(select count(*) from coupon),
    'stock_units',(select coalesce(sum(qty),0)::bigint from product_inventory));" | es_psql
}
handles() {
  { echo "select json_build_object(
     'products',(select json_object_agg(d.url_key,json_build_object('id',p.product_id::text,'uuid',p.uuid::text,'slug',d.url_key))
        from product p join product_description d on d.product_description_product_id=p.product_id where p.visibility),
     'variants',(select json_object_agg(p.sku,json_build_object('id',p.product_id::text,'uuid',p.uuid::text)) from product p),
     'categories',(select json_object_agg(d.url_key,json_build_object('id',c.category_id::text,'uuid',c.uuid::text,'slug',d.url_key))
        from category c join category_description d on d.category_description_category_id=c.category_id));" | es_psql; } > "$D/run/idmap_raw.json"
  python3 - "$DATASET" "$D/run/idmap_raw.json" "$(es_get ADMIN_PASSWORD)" "$ES_STATE/seed_result.json" <<'PY'
import json, sys, os
ds = json.load(open(sys.argv[1])); raw = json.load(open(sys.argv[2])); so = json.load(open(sys.argv[4]))["bench_seed"]
bys = {p["slug"]: p["id"] for p in ds["products"] + ds["race_products"]}
byc = {c["slug"]: c["id"] for c in ds["categories"]}
idm = {"products": {bys[k]: v for k, v in raw["products"].items() if k in bys}, "variants": raw["variants"],
       "categories": {byc[k]: v for k, v in raw["categories"].items() if k in byc}, "customers": {},
       "extra": {"admin_email": "admin@bench.example", "admin_password": sys.argv[3], "shipping_method_uuid": so["shipping_method_uuid"]}}
sys.path.insert(0, os.environ["ROOT"] + "/scripts")
import handles
print(json.dumps(handles.build(ds, idm)))
PY
}
# Backlog = rows in EverShop's event table not yet processed by its subscriber process (order_placed, product and
# inventory events, emails). The webhook pays the order inside its own request, so payment leaves nothing queued.
backlog() { echo "select count(*) from event where status in ('pending','processing')" | es_psql 2>/dev/null || echo null; }
db_info() { echo '{"kind":"pg","container":"bench-evershop-db-1","user":"evershop","db":"evershop"}'; }
limits() { echo "evershop: built-in per-client-IP limiter (express-rate-limit, hardcoded: /api 120 per minute, pages 300 per minute, login and registration pages 8 per 15 minutes); cannot be switched off; requested $1"; }
orders_since() {
  echo "select coalesce(json_agg(json_build_object('id',o.order_id,'created_at',extract(epoch from o.created_at),
     'paid_at',extract(epoch from o.placed_at),
     'intent',(select t.transaction_id from payment_transaction t where t.payment_transaction_order_id=o.order_id and t.transaction_type='online' order by 1 limit 1))),'[]')
     from \"order\" o where o.created_at >= to_timestamp($1);" | es_psql
}
invariants() { es_psql < "$ES_DIR/invariants.sql"; }
roles() { echo '{"bench-evershop-app-1":"app","bench-evershop-db-1":"db","bench-edge":"edge","bench-gw":"gateway","bench-k6":"loadgen"}'; }
upstream() { echo 127.0.0.1:3000; }
provenance() {
  python3 - <<'PY'
import json, subprocess
def dig(i):
    r = subprocess.run(["docker", "image", "inspect", "-f", "{{.Id}}", i], capture_output=True, text=True); return r.stdout.strip() or None
print(json.dumps({"engine": "evershop", "version": "2.4.0", "build": "engines/evershop/app (official image pinned by digest, plus the payment extension)",
  "images": {i: dig(i) for i in ("local/evershop-bench:2.4.0", "postgres:17")}}))
PY
}
build() { app_image_build "$ES_IMAGE" "$ES_DIR/app"; }
