#!/usr/bin/env bash
# Snapshot the seeded WooCommerce stack so runs reset deterministically.
#
# Run on the host from adapters/woocommerce while the stack is up:
#   ./fixtures/snapshot.sh
#
# Writes fixtures/snapshot/{db.sql.gz,wp-content.tar.gz,manifest.txt}.
# The snapshot contains synthetic data and password hashes; treat it as
# disposable and never commit it.

set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."

preset_profile="${BENCH_PROFILE:-}"
if [[ -f .env ]]; then
	set -a
	# shellcheck disable=SC1091
	source .env
	set +a
fi
[[ -n "$preset_profile" ]] && BENCH_PROFILE="$preset_profile"
PROFILE="${BENCH_DEPLOY_PROFILE:-${BENCH_PROFILE:-oob}}"
case "$PROFILE" in
	oob|tuned) ;;
	*)
		echo "[snapshot] invalid deployment profile '$PROFILE'" >&2
		exit 1
		;;
esac

SNAP_DIR="${SNAPSHOT_DIR:-fixtures/snapshot}"
COMPOSE=(docker compose -f compose.yml)
mkdir -p "$SNAP_DIR"

if [[ -z "$("${COMPOSE[@]}" ps -q db)" || -z "$("${COMPOSE[@]}" ps -q web)" ]]; then
	echo "db and web must be running before snapshotting" >&2
	exit 1
fi

echo "==> Dumping MySQL"
"${COMPOSE[@]}" exec -T db sh -c \
	'exec mysqldump --single-transaction --quick --skip-lock-tables --no-tablespaces --routines --triggers --events -uroot -p"$MYSQL_ROOT_PASSWORD" "$MYSQL_DATABASE"' \
	| gzip -1 > "$SNAP_DIR/db.sql.gz"

echo "==> Archiving wp-content (uploads only; profile runtime config is re-applied by reset)"
"${COMPOSE[@]}" exec -T web sh -c \
	'cd /var/www/html/wp-content && tar -czf - uploads' \
	> "$SNAP_DIR/wp-content.tar.gz"

# Counts/seed come from the restored database, never from the caller's
# environment: a snapshot must describe what was actually seeded.
db_scalar() {
	"${COMPOSE[@]}" exec -T db sh -c \
		"mysql -N -B -uroot -p\"\$MYSQL_ROOT_PASSWORD\" \"\$MYSQL_DATABASE\" -e \"$1\"" 2>/dev/null | tr -d '\r' | head -1
}
db_option() {
	db_scalar "SELECT option_value FROM wp_options WHERE option_name='$1' LIMIT 1"
}
{
	echo "snapshot_at=$(date -u +%Y-%m-%dT%H:%M:%SZ)"
	echo "created_at=$(date -u +%Y-%m-%dT%H:%M:%SZ)"
	echo "woocommerce_version=${WOOCOMMERCE_VERSION:-11.4.1}"
	echo "wordpress_version=${WORDPRESS_VERSION:-7.2}"
	# The archive carries only DB + uploads; object-cache/DISABLE_WP_CRON are
	# runtime profile settings re-applied by reset.sh, so the snapshot is
	# profile-neutral rather than tied to the profile it was captured under.
	echo "bench_profile=profile-neutral"
	echo "dataset_file=dataset.yaml"
	# Keys runner/manifest.js reads: dataset_sha256, dataset_spec_sha256, seed,
	# profile, created_at and the logical row counts below.
	echo "dataset_sha256=$(sha256sum ../../dataset.yaml | awk '{ print $1 }')"
	# Canonical dataset spec hash (runner reads dataset_spec_hash); the seeder's
	# own summary hash stays alongside it for provenance.
	echo "dataset_spec_hash=$(sha256sum ../../dataset.yaml | awk '{ print $1 }')"
	echo "dataset_spec_sha256=$(db_option bench_dataset_spec_sha256)"
	echo "dataset_profile=$(db_option bench_dataset_profile)"
	# One shared seed env name; the value is read back from the seeded database.
	echo "bench_seed=$(db_option bench_dataset_seed)"
	echo "products=$(db_scalar "SELECT COUNT(*) FROM wp_posts WHERE post_type='product' AND post_status='publish'")"
	echo "product_variations=$(db_scalar "SELECT COUNT(*) FROM wp_posts WHERE post_type='product_variation' AND post_status='publish'")"
	echo "hot_products=$(db_scalar "SELECT COUNT(*) FROM wp_postmeta m JOIN wp_posts p ON p.ID=m.post_id WHERE m.meta_key='_bench_hot' AND m.meta_value='yes' AND p.post_type='product'")"
	echo "customers=$(db_scalar "SELECT COUNT(*) FROM wp_usermeta WHERE meta_key='wp_capabilities' AND meta_value LIKE '%customer%'")"
	# created_via lives in wc_order_operational_data, not wc_orders.
	echo "historical_orders=$(db_scalar "SELECT COUNT(*) FROM wp_wc_orders o JOIN wp_wc_order_operational_data od ON od.order_id=o.id WHERE od.created_via='bench'")"
	echo "categories=$(db_scalar "SELECT COUNT(*) FROM wp_term_taxonomy WHERE taxonomy='product_cat'")"
	echo "coupons=$(db_scalar "SELECT COUNT(*) FROM wp_posts WHERE post_type='shop_coupon' AND post_status='publish'")"
	echo "coupons_active=$(db_scalar "SELECT COUNT(*) FROM wp_posts p LEFT JOIN wp_postmeta pm ON pm.post_id=p.ID AND pm.meta_key='_date_expires' WHERE p.post_type='shop_coupon' AND p.post_status='publish' AND (pm.meta_value IS NULL OR pm.meta_value='' OR CAST(pm.meta_value AS SIGNED) > UNIX_TIMESTAMP())")"
	echo "coupons_expired=$(db_scalar "SELECT COUNT(*) FROM wp_posts p JOIN wp_postmeta pm ON pm.post_id=p.ID AND pm.meta_key='_date_expires' WHERE p.post_type='shop_coupon' AND p.post_status='publish' AND pm.meta_value<>'' AND CAST(pm.meta_value AS SIGNED) <= UNIX_TIMESTAMP()")"
	echo "administrators=$(db_scalar "SELECT COUNT(DISTINCT user_id) FROM wp_usermeta WHERE meta_key='wp_capabilities' AND meta_value LIKE '%administrator%'")"
	echo "stock_baseline_rows=$(db_scalar "SELECT COUNT(*) FROM wp_bench_stock_baseline")"
	echo "bench_gateway_events=$(db_scalar "SELECT COUNT(*) FROM wp_bench_gateway_events")"
	echo "seeder_sha256=$(sha256sum fixtures/seed.php | awk '{ print $1 }')"
	echo "canonical_media_sha256=$(sha256sum ../../media/bench-product.png | awk '{ print $1 }')"
	echo "db_sha256=$(sha256sum "$SNAP_DIR/db.sql.gz" | awk '{print $1}')"
	echo "wp_content_sha256=$(sha256sum "$SNAP_DIR/wp-content.tar.gz" | awk '{print $1}')"
} > "$SNAP_DIR/manifest.txt"

echo "==> Snapshot written to $SNAP_DIR"
