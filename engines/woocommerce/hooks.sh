# WooCommerce 11.4 hooks (sourced by scripts/run.sh and scripts/seed.sh; functions only).
WC_DIR=$ROOT/engines/woocommerce
WC_STATE=${WC_STATE:-$WC_DIR/.state}
WC_SNAP=$WC_STATE/snapshot
WC_IMAGE=local/woocommerce-bench:11.4.1
wc_dc() { (cd "$WC_DIR" && GATEWAY_URL="http://$GW_HOST:9099" SUT_CGROUP=${SUT_CGROUP:-} DATASET_DIR=$(dirname "$DATASET") \
           docker compose -p bench-woocommerce -f compose.yml --env-file "$WC_STATE/.env" "$@"); }
wc_env() {   # secrets live in .state/.env, never in the repo; generated once
  mkdir -p "$WC_STATE"; [ -s "$WC_STATE/.env" ] && return 0
  umask 077; { echo "WC_DB_PASSWORD=$(openssl rand -hex 16)"; echo "WC_DB_ROOT_PASSWORD=$(openssl rand -hex 16)"; echo "ADMIN_PASSWORD=$(openssl rand -hex 12)"
    for k in AUTH_KEY SECURE_AUTH_KEY LOGGED_IN_KEY NONCE_KEY AUTH_SALT SECURE_AUTH_SALT LOGGED_IN_SALT NONCE_SALT; do echo "WP_$k=$(openssl rand -hex 32)"; done
  } > "$WC_STATE/.env"
}
wc_get() { grep "^$1=" "$WC_STATE/.env" | head -1 | cut -d= -f2-; }   # read one value; never source the file in bash
db_mysql() { docker exec -i -e MYSQL_PWD="$(wc_get WC_DB_ROOT_PASSWORD)" bench-woocommerce-db-1 mysql -N -B -uroot wordpress; }
wp() { docker exec -i -e DATASET="${WC_DATASET_IN:-}" bench-woocommerce-web-1 wp --allow-root --path=/var/www/html "$@"; }
wc_wait_up() {
  local i; for i in $(seq 1 ${1:-90}); do ready && return 0; sleep 2; done
  echo "woocommerce did not come up" >&2; docker logs --tail 30 bench-woocommerce-web-1 >&2; return 1
}
# the plugin zips are not in git: fetched from wordpress.org and checked against app/vendor/SOURCES
wc_vendor() {
  local f h u; while read -r f h u; do case "$f" in ''|'#'*) continue;; esac
    [ -s "$WC_DIR/app/vendor/$f" ] || curl -sfL -m 300 -o "$WC_DIR/app/vendor/$f" "$u" || { echo "cannot fetch $u" >&2; return 1; }
    echo "$h  $WC_DIR/app/vendor/$f" | sha256sum -c --quiet - || { echo "$f does not match its pinned sha256" >&2; return 1; }
  done < "$WC_DIR/app/vendor/SOURCES"
}
wc_actions_settle() {   # Action Scheduler jobs (order stats, lookup tables, emails) must be done before a snapshot
  local i n; for i in $(seq 1 ${1:-300}); do n=$(backlog); [ "$n" = 0 ] && return 0; wp action-scheduler run --batch-size=200 --batches=5 >/dev/null 2>&1 || sleep 2; done
  echo "scheduled actions still pending after seeding: $n" >&2; return 1
}

seed() {   # empty database; WordPress install and plugin activation (WooCommerce's own install); the dataset; snapshot
  wc_env
  wc_dc down -v --remove-orphans >/dev/null 2>&1 || true
  wc_dc up -d --wait db redis
  wc_dc up -d web && sleep 5
  local i; for i in $(seq 1 60); do docker exec bench-woocommerce-web-1 test -f /var/www/html/wp-config.php 2>/dev/null && break; sleep 1; done
  wp core install --url=http://127.0.0.1:8080 --title="Bench WooCommerce" --admin_user=admin --admin_password="$(wc_get ADMIN_PASSWORD)" \
     --admin_email=admin@bench.example --skip-email >/dev/null
  wp rewrite structure '/%postname%/' >/dev/null
  wp plugin activate woocommerce redis-cache bench-gateway >/dev/null
  # seeding writes past the object cache (it is flushed at every restore anyway)
  WC_DATASET_IN=/bench-data/$(basename "$DATASET") wp --exec="define('WP_REDIS_DISABLED', true);" eval-file /usr/src/bench/seed.php > "$WC_STATE/seed_out.json" 2> "$WC_STATE/seed_err.log" \
    || { tail -20 "$WC_STATE/seed_err.log" >&2; return 1; }
  grep -h '^{"bench_seed"' "$WC_STATE/seed_out.json" | tail -1 > "$WC_STATE/seed_result.json"
  [ -s "$WC_STATE/seed_result.json" ] || { echo "seed printed no result line" >&2; return 1; }
  # the admin's REST credential: a WordPress application password (stored in .state, never in the repo)
  wp user application-password create admin bench --porcelain > "$WC_STATE/app_password"; chmod 600 "$WC_STATE"/seed_* "$WC_STATE/app_password"
  wc_actions_settle
  # WooCommerce keeps one stock number per variation: keep each one as seeded, for the invariants (invariants.sql)
  # the table is declared first: copying wp_posts' column would copy its zero-date default, which strict mode refuses
  echo "drop table if exists bench_stock_baseline; create table bench_stock_baseline (product_id bigint unsigned primary key, qty bigint not null, modified datetime not null);
        insert into bench_stock_baseline select p.ID, cast(m.meta_value as signed), p.post_modified_gmt
        from wp_posts p join wp_postmeta m on m.post_id=p.ID and m.meta_key='_stock' where p.post_type='product_variation';" | db_mysql
  wc_dc stop web cron >/dev/null
  snapshot
}
snapshot() {
  mkdir -p "$WC_SNAP"
  docker exec -e MYSQL_PWD="$(wc_get WC_DB_ROOT_PASSWORD)" bench-woocommerce-db-1 sh -c 'mysqldump -uroot --single-transaction --routines --triggers --set-gtid-purged=OFF wordpress | gzip -1' > "$WC_SNAP/wordpress.sql.gz.tmp"
  [ -s "$WC_SNAP/wordpress.sql.gz.tmp" ] || { echo "empty dump; snapshot not replaced" >&2; return 1; }
  mv "$WC_SNAP/wordpress.sql.gz.tmp" "$WC_SNAP/wordpress.sql.gz"
  counts > "$WC_SNAP/counts.json"
  (cd "$WC_SNAP" && sha256sum wordpress.sql.gz counts.json > SHA256SUMS)
  echo "{\"dataset_sha256\":\"$(cut -d' ' -f1 "$DATASET.sha256")\",\"at\":\"$(date -u +%FT%TZ)\"}" > "$WC_SNAP/meta.json"
}
restore() {
  [ -s "$WC_SNAP/wordpress.sql.gz" ] || { echo "no snapshot: run scripts/seed.sh woocommerce" >&2; return 1; }
  (cd "$WC_SNAP" && sha256sum -c --quiet SHA256SUMS) || { echo "snapshot checksum mismatch" >&2; return 1; }
  [ "$(python3 -c "import json;print(json.load(open('$WC_SNAP/meta.json'))['dataset_sha256'])")" = "$(cut -d' ' -f1 "$DATASET.sha256")" ] \
    || { echo "snapshot was seeded from a different dataset" >&2; return 1; }
  wc_dc rm -sf web cron >/dev/null 2>&1 || true
  docker volume rm bench-woocommerce_wpfiles >/dev/null 2>&1 || true   # WordPress files come fresh from the image each trial
  wc_dc up -d --wait db redis
  echo "drop database wordpress; create database wordpress;" | db_mysql
  gunzip -c "$WC_SNAP/wordpress.sql.gz" | docker exec -i -e MYSQL_PWD="$(wc_get WC_DB_ROOT_PASSWORD)" bench-woocommerce-db-1 mysql -uroot wordpress
  echo "analyze table wp_posts, wp_postmeta, wp_wc_orders, wp_wc_product_meta_lookup, wp_options;" | db_mysql >/dev/null
  docker exec bench-woocommerce-redis-1 redis-cli flushall >/dev/null   # the object cache must not outlive the database it caches
  [ "$(counts)" = "$(cat "$WC_SNAP/counts.json")" ] || { echo "restored counts differ from snapshot" >&2; return 1; }
}
up() { wc_dc up -d web cron; }
down() { wc_dc down --remove-orphans; }
# the Store API answers, the object cache is connected and the cron runner is running
ready() {
  curl -sf -m 3 'http://127.0.0.1:3000/wp-json/wc/store/v1/products?per_page=1' | grep -q '"id"' \
    && [ "$(docker inspect -f '{{.State.Running}}' bench-woocommerce-cron-1 2>/dev/null)" = true ]
}
counts() {
  echo "select json_object('products',(select count(*) from wp_posts where post_type='product' and post_name not like 'race-%'),
    'variants',(select count(*) from wp_posts v join wp_postmeta s on s.post_id=v.ID and s.meta_key='_sku' where v.post_type='product_variation' and s.meta_value not like 'RACE-%'),
    'customers',(select count(*) from wp_usermeta where meta_key='wp_capabilities' and meta_value like '%customer%'),
    'orders',(select count(*) from wp_wc_orders where type='shop_order' and status in ('wc-processing','wc-completed')),
    'coupons',(select count(*) from wp_posts where post_type='shop_coupon'),
    'stock_units',(select cast(coalesce(sum(cast(meta_value as signed)),0) as signed) from wp_postmeta where meta_key='_stock'));" | db_mysql
}
handles() {
  echo "select json_object(
     'products',(select json_objectagg(post_name, json_object('id',cast(ID as char),'slug',post_name)) from wp_posts where post_type='product'),
     'variants',(select json_objectagg(s.meta_value, json_object('id',cast(v.ID as char),'parent',cast(v.post_parent as char))) from wp_posts v
        join wp_postmeta s on s.post_id=v.ID and s.meta_key='_sku' where v.post_type='product_variation'),
     'categories',(select json_objectagg(t.slug, json_object('id',cast(t.term_id as char),'slug',t.slug)) from wp_terms t
        join wp_term_taxonomy x on x.term_id=t.term_id and x.taxonomy='product_cat'));" | db_mysql > "$D/run/idmap_raw.json"
  python3 - "$DATASET" "$D/run/idmap_raw.json" "$(cat "$WC_STATE/app_password")" "$WC_STATE/seed_result.json" <<'PY'
import json, sys, os
ds = json.load(open(sys.argv[1])); raw = json.load(open(sys.argv[2])); so = json.load(open(sys.argv[4]))["bench_seed"]
bys = {p["slug"]: p["id"] for p in ds["products"] + ds["race_products"]}
byc = {c["slug"]: c["id"] for c in ds["categories"]}
idm = {"products": {bys[k]: v for k, v in raw["products"].items() if k in bys}, "variants": raw["variants"],
       "categories": {byc[k]: v for k, v in raw["categories"].items() if k in byc}, "customers": {},
       "extra": {"admin_user": "admin", "admin_app_password": sys.argv[3], "shipping_rate": so["shipping_rate"]}}
sys.path.insert(0, os.environ["ROOT"] + "/scripts")
import handles
print(json.dumps(handles.build(ds, idm)))
PY
}
# Backlog = Action Scheduler actions due or running (order stats, lookup tables, emails), run by the cron runner.
# The webhook pays the order inside its own request.
# Actions scheduled for later (WooCommerce's recurring housekeeping) are not backlog: only those due now or running.
backlog() { echo "select count(*) from wp_actionscheduler_actions where status='in-progress' or (status='pending' and scheduled_date_gmt <= utc_timestamp())" | db_mysql 2>/dev/null || echo null; }
# no password here: db.json is saved with each run; the sampler uses the container's own root password
db_info() { echo '{"kind":"mysql","container":"bench-woocommerce-db-1","user":"root","db":"wordpress"}'; }
limits() { echo "woocommerce: Store API rate limiting exists and is off by default (left off); requested $1"; }
orders_since() {
  echo "select coalesce(json_arrayagg(json_object('id',o.id,'created_at',unix_timestamp(o.date_created_gmt),
     'paid_at',(select unix_timestamp(min(d.date_paid_gmt)) from wp_wc_order_operational_data d where d.order_id=o.id),
     'intent',o.transaction_id)),json_array())
     from wp_wc_orders o where o.type='shop_order' and o.date_created_gmt >= from_unixtime($1) and o.status not in ('wc-checkout-draft');" | db_mysql
}
invariants() { db_mysql < "$WC_DIR/invariants.sql"; }
roles() { echo '{"bench-woocommerce-web-1":"app","bench-woocommerce-cron-1":"worker","bench-woocommerce-db-1":"db","bench-woocommerce-redis-1":"cache",
  "bench-edge":"edge","bench-gw":"gateway","bench-k6":"loadgen"}'; }
upstream() { echo 127.0.0.1:3000; }
provenance() {
  python3 - <<'PY'
import json, subprocess
def dig(i):
    r = subprocess.run(["docker", "image", "inspect", "-f", "{{.Id}}", i], capture_output=True, text=True); return r.stdout.strip() or None
print(json.dumps({"engine": "woocommerce", "version": "11.4.1 on WordPress 7.2", "build": "engines/woocommerce/app (official image pinned by digest; plugins pinned by sha256)",
  "images": {i: dig(i) for i in ("local/woocommerce-bench:11.4.1", "mysql:8.4.13@sha256:2eefa37102820b382a2655dd5f0d3c237dc9e7101881cf8606f0552b134676ac", "redis:8-alpine")}}))
PY
}
build() { wc_vendor && app_image_build "$WC_IMAGE" "$WC_DIR/app"; }
