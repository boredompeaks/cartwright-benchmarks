#!/usr/bin/env bash
# Restore the seeded snapshot between benchmark runs.
#
# Run on the host from adapters/woocommerce:
#   ./fixtures/reset.sh
#   SNAPSHOT_DIR=fixtures/.snapshot-ci ./fixtures/reset.sh
#   BENCH_PROFILE=tuned BENCH_ALLOW_PROFILE_CONVERSION=1 ./fixtures/reset.sh
#
# What it does:
#   1. verifies the snapshot manifest (profile, versions, sha256 hashes), and
#      fails loudly on a checksum mismatch or an unverifiable/missing snapshot;
#   2. fails loudly when the snapshot's recorded profile differs from the
#      requested/running profile unless BENCH_ALLOW_PROFILE_CONVERSION=1 is set;
#   3. restores MySQL + wp-content, re-applies local access values from .env,
#      then APPLIES the requested profile configuration (object-cache drop-in,
#      DISABLE_WP_CRON, WP_MEMORY_LIMIT) so an oob snapshot can run tuned and
#      vice versa without silently inheriting the other profile's settings;
#   4. records the restored snapshot metadata/hash in
#      fixtures/.snapshot-restore.json and emits BENCH_SNAPSHOT_METADATA=.
# mu-plugins are bind-mounted read-only and are therefore not restored.
# No silent reseed happens here: a missing snapshot is a hard failure.

set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."

preset_deploy_profile="${BENCH_DEPLOY_PROFILE:-}"
preset_profile="${BENCH_PROFILE:-}"
if [[ -f .env ]]; then
	set -a
	# shellcheck disable=SC1091
	source .env
	set +a
fi
# Environment overrides on the command line win over .env (source would
# otherwise overwrite them with the oob defaults).
[[ -n "$preset_deploy_profile" ]] && BENCH_DEPLOY_PROFILE="$preset_deploy_profile"
[[ -n "$preset_profile" ]] && BENCH_PROFILE="$preset_profile"

# A CI snapshot is the only snapshot present in a fresh checkout; use it when
# the caller did not choose one explicitly.
if [[ -z "${SNAPSHOT_DIR:-}" ]]; then
	if [[ -f fixtures/snapshot/db.sql.gz ]]; then
		SNAPSHOT_DIR=fixtures/snapshot
	elif [[ -f fixtures/.snapshot-ci/db.sql.gz ]]; then
		SNAPSHOT_DIR=fixtures/.snapshot-ci
	else
		SNAPSHOT_DIR=fixtures/snapshot
	fi
fi
SNAP_DIR="$SNAPSHOT_DIR"
MANIFEST="$SNAP_DIR/manifest.txt"

if [[ ! -f "$SNAP_DIR/db.sql.gz" || ! -f "$SNAP_DIR/wp-content.tar.gz" ]]; then
	echo "missing snapshot in $SNAP_DIR; run fixtures/snapshot.sh first" >&2
	exit 1
fi
if [[ ! -f "$MANIFEST" ]]; then
	echo "[reset] missing $MANIFEST; refusing an unverifiable snapshot" >&2
	exit 1
fi

manifest_value() {
	awk -F= -v k="$1" '$1 == k { print substr($0, length(k) + 2); exit }' "$MANIFEST"
}

verify_sha() {
	local file=$1 expected=$2 label=$3 actual
	if [[ -z "$expected" ]]; then
		echo "[reset] manifest.txt has no sha256 for $label; refusing an unverifiable snapshot" >&2
		exit 1
	fi
	actual="$(sha256sum "$file" | awk '{ print $1 }')"
	if [[ "$actual" != "$expected" ]]; then
		echo "[reset] $label checksum mismatch: manifest=$expected actual=$actual" >&2
		exit 1
	fi
}

SNAPSHOT_PROFILE="$(manifest_value bench_profile)"
if [[ -z "$SNAPSHOT_PROFILE" ]]; then
	echo "[reset] manifest.txt does not record bench_profile; refusing an unverifiable snapshot" >&2
	exit 1
fi
DB_SHA="$(manifest_value db_sha256)"
WP_SHA="$(manifest_value wp_content_sha256)"
verify_sha "$SNAP_DIR/db.sql.gz" "$DB_SHA" "db.sql.gz"
verify_sha "$SNAP_DIR/wp-content.tar.gz" "$WP_SHA" "wp-content.tar.gz"

MANIFEST_WC="$(manifest_value woocommerce_version)"
MANIFEST_WP="$(manifest_value wordpress_version)"
if [[ -z "$MANIFEST_WC" || -z "$MANIFEST_WP" ]]; then
	echo "[reset] manifest.txt does not record WooCommerce/WordPress versions; refusing an unverifiable snapshot" >&2
	exit 1
fi
if [[ -n "${WOOCOMMERCE_VERSION:-}" && "$MANIFEST_WC" != "$WOOCOMMERCE_VERSION" ]]; then
	echo "[reset] snapshot WooCommerce version '$MANIFEST_WC' != configured '$WOOCOMMERCE_VERSION'" >&2
	exit 1
fi
if [[ -n "${WORDPRESS_VERSION:-}" && "$MANIFEST_WP" != "$WORDPRESS_VERSION" ]]; then
	echo "[reset] snapshot WordPress version '$MANIFEST_WP' != configured '$WORDPRESS_VERSION'" >&2
	exit 1
fi

# A snapshot from a different dataset spec or seed must never be restored
# silently: the run would measure a workload it did not ask for.
DATASET_SHA="$(manifest_value dataset_sha256)"
SNAPSHOT_SEED="$(manifest_value bench_seed)"
SNAPSHOT_SPEC="$(manifest_value dataset_spec_sha256)"
if [[ -z "$DATASET_SHA" || -z "$SNAPSHOT_SEED" || -z "$SNAPSHOT_SPEC" ]]; then
	echo "[reset] manifest.txt does not record dataset hash/seed/spec; refusing an unverifiable snapshot" >&2
	exit 1
fi
CURRENT_DATASET_SHA="$(sha256sum ../../dataset.yaml | awk '{ print $1 }')"
if [[ "$CURRENT_DATASET_SHA" != "$DATASET_SHA" ]]; then
	echo "[reset] snapshot was built from dataset.yaml sha256=$DATASET_SHA, current is $CURRENT_DATASET_SHA" >&2
	echo "[reset] rebuild the snapshot from the current dataset spec" >&2
	exit 1
fi
if [[ -n "${BENCH_SEED:-}" && "$BENCH_SEED" != "$SNAPSHOT_SEED" ]]; then
	echo "[reset] requested BENCH_SEED=$BENCH_SEED != snapshot seed $SNAPSHOT_SEED" >&2
	exit 1
fi

REQUESTED_PROFILE="${BENCH_DEPLOY_PROFILE:-${BENCH_PROFILE:-oob}}"
case "$REQUESTED_PROFILE" in
	oob|tuned) ;;
	*)
		echo "[reset] invalid deployment profile '$REQUESTED_PROFILE' (expected oob or tuned)" >&2
		exit 1
		;;
esac

# The running web container is authoritative when it exposes which profile was
# started (tuned mounts zz-bench-tuned.conf). This also makes a stale
# BENCH_PROFILE in the caller's environment impossible to misuse silently.
RUNNING_PROFILE=""
if docker compose -f compose.yml exec -T web test -f /etc/apache2/conf-enabled/zz-bench-tuned.conf >/dev/null 2>&1; then
	RUNNING_PROFILE="tuned"
elif docker compose -f compose.yml exec -T web test -f /var/www/html/wp-config.php >/dev/null 2>&1; then
	RUNNING_PROFILE="oob"
fi
if [[ -n "$RUNNING_PROFILE" && "$RUNNING_PROFILE" != "$REQUESTED_PROFILE" ]]; then
	echo "==> [reset] WARN: requested profile '$REQUESTED_PROFILE' differs from running stack profile '$RUNNING_PROFILE'; using running stack profile" >&2
fi
PROFILE="${RUNNING_PROFILE:-$REQUESTED_PROFILE}"
case "$PROFILE" in
	oob|tuned) ;;
	*)
		echo "[reset] cannot determine deployment profile (expected oob or tuned)" >&2
		exit 1
		;;
esac

CONVERTED="false"
if [[ "$SNAPSHOT_PROFILE" != "$PROFILE" && "$SNAPSHOT_PROFILE" != "profile-neutral" ]]; then
	if [[ "${BENCH_ALLOW_PROFILE_CONVERSION:-0}" != "1" ]]; then
		echo "[reset] snapshot profile '$SNAPSHOT_PROFILE' != requested profile '$PROFILE'; refusing a silent cross-profile restore." >&2
		echo "[reset] use a matching/profile-neutral snapshot or set BENCH_ALLOW_PROFILE_CONVERSION=1 to re-apply profile configuration after restore." >&2
		exit 1
	fi
	echo "==> [reset] profile mismatch: snapshot='$SNAPSHOT_PROFILE' requested='$PROFILE'; explicitly converting and re-applying profile config" >&2
	CONVERTED="true"
elif [[ "$SNAPSHOT_PROFILE" == "profile-neutral" && "$PROFILE" != "profile-neutral" ]]; then
	echo "==> [reset] profile-neutral snapshot; applying '$PROFILE' profile config after restore" >&2
fi

COMPOSE=(docker compose -f compose.yml)
if [[ "$PROFILE" == "tuned" ]]; then
	COMPOSE+=(-f compose.tuned.yml --profile tuned)
fi
COMPOSE_TOOLS=("${COMPOSE[@]}" --profile tools)

if ! "${COMPOSE[@]}" exec -T web test -f /var/www/html/wp-config.php >/dev/null 2>&1; then
	echo "[reset] WordPress core is not installed in the web volume; install pinned core/plugins once before restoring a snapshot" >&2
	exit 1
fi

echo "==> Restoring MySQL"
gunzip -c "$SNAP_DIR/db.sql.gz" | "${COMPOSE[@]}" exec -T db sh -c \
	'exec mysql -uroot -p"$MYSQL_ROOT_PASSWORD" "$MYSQL_DATABASE"'

echo "==> Restoring wp-content"
"${COMPOSE[@]}" exec -T web sh -c \
	'rm -rf /var/www/html/wp-content/uploads /var/www/html/wp-content/object-cache.php'
"${COMPOSE[@]}" exec -T web sh -c \
	'tar -C /var/www/html/wp-content -xzf -' < "$SNAP_DIR/wp-content.tar.gz"
"${COMPOSE[@]}" exec -T web sh -c \
	'chown -R www-data:www-data /var/www/html/wp-content/uploads'

# The snapshot was taken on another host with ephemeral CI secrets, and
# wp-content does not carry .htaccess. Re-apply the values from .env so the
# restored stack is usable: rewrite rules (REST Authorization), the admin and
# customer passwords, the REST consumer key, and fixtures/handles.json.
echo "==> Re-applying local access values"
"${COMPOSE_TOOLS[@]}" run --rm -T cli rewrite flush --hard >/dev/null 2>&1 || true
"${COMPOSE_TOOLS[@]}" run --rm -T cli user update "${WOO_ADMIN_USER:-benchadmin}" \
	--user_pass="$WOO_ADMIN_PASSWORD" >/dev/null
customer_hash="$("${COMPOSE_TOOLS[@]}" run --rm -T cli eval \
	'echo wp_hash_password(getenv("BENCH_CUSTOMER_PASSWORD"));' 2>/dev/null | tr -d '\r\n')"
if [[ -n "$customer_hash" ]]; then
	printf "UPDATE wp_users SET user_pass='%s' WHERE ID IN (SELECT user_id FROM wp_usermeta WHERE meta_key='wp_capabilities' AND meta_value LIKE '%%customer%%');\nDELETE FROM wp_woocommerce_api_keys;\n" "$customer_hash" \
		| "${COMPOSE[@]}" exec -T db sh -c 'exec mysql -uroot -p"$MYSQL_ROOT_PASSWORD" "$MYSQL_DATABASE"' 2>/dev/null
fi
"${COMPOSE_TOOLS[@]}" run --rm -T cli eval-file /bench/fixtures/create-api-key.php >/dev/null

# Re-apply the deployment profile configuration. The snapshot is restored from
# a profile-neutral database/upload archive; the object-cache drop-in and
# WP-Cron mode are runtime settings, never profile-specific snapshot state.
echo "==> Applying profile configuration ($PROFILE)"
if [[ "$PROFILE" == "tuned" ]]; then
	"${COMPOSE_TOOLS[@]}" run --rm -T cli config set DISABLE_WP_CRON true --raw >/dev/null
	"${COMPOSE_TOOLS[@]}" run --rm -T cli config set WP_MEMORY_LIMIT 512M >/dev/null
	"${COMPOSE_TOOLS[@]}" run --rm -T cli redis enable >/dev/null
else
	"${COMPOSE_TOOLS[@]}" run --rm -T cli config set DISABLE_WP_CRON false --raw >/dev/null
	"${COMPOSE_TOOLS[@]}" run --rm -T cli config set WP_MEMORY_LIMIT 256M >/dev/null
	"${COMPOSE_TOOLS[@]}" run --rm -T cli redis disable >/dev/null 2>&1 || true
	"${COMPOSE[@]}" exec -T web rm -f /var/www/html/wp-content/object-cache.php >/dev/null 2>&1 || true
fi

# The snapshot may predate the COD gateway setting. Enable it again so the
# cod_order journey has a real no-capture payment path.
"${COMPOSE_TOOLS[@]}" run --rm -T cli option update woocommerce_cod_settings --format=json \
	'{"enabled":"yes","title":"Cash on delivery","description":"Pay with cash on delivery.","instructions":"Synthetic benchmark gateway: no money moves."}' \
	>/dev/null 2>&1 || true
# The benchmark-only mock-gateway bridge is mounted from the adapter tree and
# may be missing from an older snapshot's active_plugins option.
"${COMPOSE_TOOLS[@]}" run --rm -T cli plugin activate bench-payment >/dev/null 2>&1 || true
"${COMPOSE_TOOLS[@]}" run --rm -T cli option update woocommerce_bench_gateway_settings --format=json \
	'{"enabled":"yes","title":"Bench mock gateway","description":"Local deterministic mock gateway (benchmark only)."}' \
	>/dev/null 2>&1 || true

if "${COMPOSE[@]}" exec -T web test -f /var/www/html/wp-content/uploads/bench/manifest.json; then
	# The pools are read back from the restored database, so a snapshot taken
	# before pools existed still yields per-VU identities without new users.
	pools_line="$("${COMPOSE_TOOLS[@]}" run --rm -T cli eval-file /bench/fixtures/pools.php 2>/dev/null | grep -o 'BENCH_POOLS=.*' | tail -1 || true)"
	if [[ -n "$pools_line" ]]; then
		"${COMPOSE[@]}" exec -T web cat /var/www/html/wp-content/uploads/bench/manifest.json \
			| jq -c --argjson pools "${pools_line#BENCH_POOLS=}" \
				'{version:1, platform:"woocommerce", handles:.handles} + $pools' > fixtures/handles.json
	else
		"${COMPOSE[@]}" exec -T web cat /var/www/html/wp-content/uploads/bench/manifest.json \
			| jq -c '{version:1, platform:"woocommerce", handles:.handles}' > fixtures/handles.json
	fi
	chmod 600 fixtures/handles.json
	echo "==> Wrote fixtures/handles.json (mode 600)"
fi

echo "==> Flushing caches"
"${COMPOSE[@]}" exec -T redis redis-cli FLUSHALL >/dev/null
"${COMPOSE_TOOLS[@]}" run --rm -T cli cache flush >/dev/null 2>&1 || true

# Verify the restored database really is the dataset the snapshot records.
db_scalar() {
	"${COMPOSE[@]}" exec -T db sh -c \
		"mysql -N -B -uroot -p\"\$MYSQL_ROOT_PASSWORD\" \"\$MYSQL_DATABASE\" -e \"$1\"" 2>/dev/null | tr -d '\r' | head -1
}
verify_count() {
	local key=$1 query=$2 expected actual
	expected="$(manifest_value "$key")"
	[[ -z "$expected" ]] && return 0
	actual="$(db_scalar "$query")"
	if [[ "$actual" != "$expected" ]]; then
		echo "[reset] $key mismatch after restore: manifest=$expected database=$actual" >&2
		exit 1
	fi
}
verify_count products "SELECT COUNT(*) FROM wp_posts WHERE post_type='product' AND post_status='publish'"
verify_count product_variations "SELECT COUNT(*) FROM wp_posts WHERE post_type='product_variation' AND post_status='publish'"
verify_count hot_products "SELECT COUNT(*) FROM wp_postmeta m JOIN wp_posts p ON p.ID=m.post_id WHERE m.meta_key='_bench_hot' AND m.meta_value='yes' AND p.post_type='product'"
verify_count customers "SELECT COUNT(*) FROM wp_usermeta WHERE meta_key='wp_capabilities' AND meta_value LIKE '%customer%'"
verify_count historical_orders "SELECT COUNT(*) FROM wp_wc_orders o JOIN wp_wc_order_operational_data od ON od.order_id=o.id WHERE od.created_via='bench'"
verify_count categories "SELECT COUNT(*) FROM wp_term_taxonomy WHERE taxonomy='product_cat'"
verify_count coupons "SELECT COUNT(*) FROM wp_posts WHERE post_type='shop_coupon' AND post_status='publish'"
verify_count coupons_active "SELECT COUNT(*) FROM wp_posts p LEFT JOIN wp_postmeta pm ON pm.post_id=p.ID AND pm.meta_key='_date_expires' WHERE p.post_type='shop_coupon' AND p.post_status='publish' AND (pm.meta_value IS NULL OR pm.meta_value='' OR CAST(pm.meta_value AS SIGNED) > UNIX_TIMESTAMP())"
verify_count coupons_expired "SELECT COUNT(*) FROM wp_posts p JOIN wp_postmeta pm ON pm.post_id=p.ID AND pm.meta_key='_date_expires' WHERE p.post_type='shop_coupon' AND p.post_status='publish' AND pm.meta_value<>'' AND CAST(pm.meta_value AS SIGNED) <= UNIX_TIMESTAMP()"
verify_count administrators "SELECT COUNT(DISTINCT user_id) FROM wp_usermeta WHERE meta_key='wp_capabilities' AND meta_value LIKE '%administrator%'"
verify_count stock_baseline_rows "SELECT COUNT(*) FROM wp_bench_stock_baseline"
RESTORED_SEED="$(db_scalar "SELECT option_value FROM wp_options WHERE option_name='bench_dataset_seed' LIMIT 1")"
if [[ -n "$RESTORED_SEED" && "$RESTORED_SEED" != "$SNAPSHOT_SEED" ]]; then
	echo "[reset] restored database seed $RESTORED_SEED != snapshot seed $SNAPSHOT_SEED" >&2
	exit 1
fi

RESTORED_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
METADATA="$(jq -n \
	--arg snapshot_dir "$SNAP_DIR" \
	--arg snapshot_profile "$SNAPSHOT_PROFILE" \
	--arg requested_profile "$REQUESTED_PROFILE" \
	--arg effective_profile "$PROFILE" \
	--arg converted "$CONVERTED" \
	--arg woocommerce_version "$(manifest_value woocommerce_version)" \
	--arg wordpress_version "$(manifest_value wordpress_version)" \
	--arg db_sha256 "$DB_SHA" \
	--arg wp_content_sha256 "$WP_SHA" \
	--arg dataset_file_sha256 "$DATASET_SHA" \
	--arg dataset_spec_sha256 "$SNAPSHOT_SPEC" \
	--arg bench_seed "$SNAPSHOT_SEED" \
	--arg restored_at "$RESTORED_AT" \
	'{platform:"woocommerce", snapshot_dir:$snapshot_dir, snapshot_profile:$snapshot_profile, requested_profile:$requested_profile, effective_profile:$effective_profile, converted:($converted=="true"), woocommerce_version:$woocommerce_version, wordpress_version:$wordpress_version, db_sha256:$db_sha256, wp_content_sha256:$wp_content_sha256, dataset_file_sha256:$dataset_file_sha256, dataset_spec_sha256:$dataset_spec_sha256, bench_seed:$bench_seed, restored_at:$restored_at}')"
printf '%s\n' "$METADATA" > fixtures/.snapshot-restore.json
echo "BENCH_SNAPSHOT_METADATA=$METADATA"

echo "==> Reset complete ($SNAP_DIR, profile=$PROFILE)"
