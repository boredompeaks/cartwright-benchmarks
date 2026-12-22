#!/usr/bin/env bash
# Seed the canonical commerce-bench dataset into the EverShop stack.
#
# Run on the host from adapters/evershop after PostgreSQL and EverShop are up:
#   ./fixtures/seed.sh
#   BENCH_PROFILE=tuned ./fixtures/seed.sh
#   BENCH_TIER=b ./fixtures/seed.sh
#
# Snapshot-first: refuses to reseed while a snapshot exists unless
# BENCH_ALLOW_RESEED=1. A second run with the same dataset hash is a no-op.
#
# Direct SQL is used because the canonical dataset is bulk data and EverShop
# has no import API for every entity. The SQL follows EverShop 2.4.0's real
# schema and uses its own evershop.importing convention for historical orders.

set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."

preset_profile="${BENCH_PROFILE:-}"
preset_tier="${BENCH_TIER:-}"
if [[ -f .env ]]; then
  set -a
  # shellcheck disable=SC1091
  source .env
  set +a
fi
[[ -n "$preset_profile" ]] && BENCH_PROFILE="$preset_profile"
[[ -n "$preset_tier" ]] && BENCH_TIER="$preset_tier"

PROFILE="${BENCH_DEPLOY_PROFILE:-${BENCH_PROFILE:-oob}}"
case "$PROFILE" in
  oob | tuned) ;;
  *)
    echo "[seed] invalid deployment profile '$PROFILE' (expected oob or tuned)" >&2
    exit 1
    ;;
esac
TIER="$(printf '%s' "${BENCH_TIER:-a}" | tr '[:upper:]' '[:lower:]')"
case "$TIER" in
  a | b) ;;
  *)
    echo "[seed] invalid tier '$TIER' (expected a or b)" >&2
    exit 1
    ;;
esac

SNAP_DIR="${SNAPSHOT_DIR:-fixtures/snapshot}"
if [[ -f "$SNAP_DIR/db.sql.gz" && "${BENCH_ALLOW_RESEED:-0}" != "1" ]]; then
  echo "[seed] snapshot already exists at $SNAP_DIR; refusing to reseed." >&2
  echo "[seed] restore with fixtures/reset.sh, or set BENCH_ALLOW_RESEED=1 for a deliberate fresh seed." >&2
  exit 1
fi

COMPOSE=(docker compose -f compose.yml -f "compose.tier-${TIER}.yml")
[[ "$PROFILE" == "tuned" ]] && COMPOSE+=(-f compose.tuned.yml)

: "${POSTGRES_DB:=evershop}"
: "${POSTGRES_USER:=evershop}"
: "${POSTGRES_PASSWORD:?set POSTGRES_PASSWORD in .env}"
: "${BENCH_CUSTOMER_PASSWORD:?set BENCH_CUSTOMER_PASSWORD in .env}"
: "${BENCH_STAFF_PASSWORD:?set BENCH_STAFF_PASSWORD in .env}"
: "${BENCH_ADMIN_PASSWORD:?set BENCH_ADMIN_PASSWORD in .env}"
: "${BENCH_ADMIN_EMAIL:=benchadmin@example.invalid}"

echo "==> Waiting for PostgreSQL"
for _ in $(seq 1 60); do
  if "${COMPOSE[@]}" exec -T db pg_isready -U "$POSTGRES_USER" -d "$POSTGRES_DB" >/dev/null 2>&1; then
    break
  fi
  sleep 2
done
if ! "${COMPOSE[@]}" exec -T db pg_isready -U "$POSTGRES_USER" -d "$POSTGRES_DB" >/dev/null 2>&1; then
  echo "[seed] PostgreSQL is not ready; start the db service first" >&2
  exit 1
fi

echo "==> Reading canonical dataset counts"
eval "$(node fixtures/dataset.mjs --shell)"
SEEDER_SHA="$(sha256sum fixtures/seed.sql | awk '{ print $1 }')"

psql_run() {
  "${COMPOSE[@]}" exec -T -e PGPASSWORD="$POSTGRES_PASSWORD" db \
    psql -q -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" "$@"
}

psql_scalar() {
  psql_run -t -A -c "$1" 2>/dev/null | tr -d '\r' | head -1
}

echo "==> Waiting for EverShop migrations"
for _ in $(seq 1 90); do
  if [[ "$(psql_scalar "SELECT to_regclass('public.\"order\"') IS NOT NULL AND to_regclass('public.product') IS NOT NULL")" == "t" ]]; then
    break
  fi
  sleep 2
done
if [[ "$(psql_scalar "SELECT to_regclass('public.\"order\"') IS NOT NULL AND to_regclass('public.product') IS NOT NULL")" != "t" ]]; then
  echo "[seed] EverShop schema was not migrated in time (table \"order\"/product missing)" >&2
  exit 1
fi

existing_sha=""
if [[ "$(psql_scalar "SELECT to_regclass('public.bench_dataset_meta') IS NOT NULL")" == "t" ]]; then
  existing_sha="$(psql_scalar "SELECT value FROM bench_dataset_meta WHERE name = 'bench_dataset_sha256'")"
fi
if [[ "$existing_sha" == "$BENCH_DATASET_SHA256" && "${BENCH_ALLOW_RESEED:-0}" != "1" ]]; then
  echo "==> Dataset already seeded (sha256=$BENCH_DATASET_SHA256); refreshing handles only."
else
  echo "==> Seeding EverShop (profile=$PROFILE tier=$TIER seed=$BENCH_SEED)"
  psql_run \
    -v seed="$BENCH_SEED" \
    -v products="$PRODUCTS" \
    -v variants="$VARIANTS" \
    -v categories="$CATEGORIES" \
    -v hot_products="$HOT_PRODUCTS" \
    -v cold_stock="$COLD_STOCK" \
    -v hot_stock="$HOT_STOCK" \
    -v customers="$CUSTOMERS" \
    -v addresses="$ADDRESSES_PER_CUSTOMER" \
    -v orders="$HISTORICAL_ORDERS" \
    -v staff_pool="$STAFF_POOL" \
    -v admin_email="$BENCH_ADMIN_EMAIL" \
    -v customer_password="$BENCH_CUSTOMER_PASSWORD" \
    -v staff_password="$BENCH_STAFF_PASSWORD" \
    -v admin_password="$BENCH_ADMIN_PASSWORD" \
    -v dataset_sha="$BENCH_DATASET_SHA256" \
    -v seeder_sha="$SEEDER_SHA" \
    -v profile="$BENCH_PROFILE_DATASET" \
    < fixtures/seed.sql
fi

echo "==> Staging the canonical media file"
if "${COMPOSE[@]}" ps -q evershop | grep -q .; then
  "${COMPOSE[@]}" exec -T evershop sh -c 'mkdir -p /app/media/products && cat > /app/media/products/bench-product.png' \
    < ../../media/bench-product.png
else
  "${COMPOSE[@]}" run --rm --no-deps -T --entrypoint sh evershop \
    -c 'mkdir -p /app/media/products && cat > /app/media/products/bench-product.png' \
    < ../../media/bench-product.png
fi

echo "==> Writing fixtures/handles.json"
tmp_handles="$(mktemp)"
trap 'rm -f "$tmp_handles"' EXIT
psql_run -t -A \
  -v product_pool="$PRODUCT_POOL" \
  -v customer_pool="$CUSTOMER_POOL" \
  -v staff_pool="$STAFF_POOL" \
  -v hot_products="$HOT_PRODUCTS" \
  < fixtures/handles.sql > "$tmp_handles"
# shellcheck disable=SC2016 # the JS is single-quoted on purpose
node -e '
const fs = require("fs");
const text = fs.readFileSync(process.argv[1], "utf8").trim();
const manifest = JSON.parse(text);
if (manifest.platform !== "evershop") throw new Error("handle manifest platform mismatch");
for (const key of ["product","order","address","shippingMethod","coupon"]) {
  if (!manifest.handles?.[key]) throw new Error(`handle manifest is missing ${key}`);
}
process.stdout.write(JSON.stringify(manifest) + "\n");
' "$tmp_handles" > fixtures/handles.json
chmod 600 fixtures/handles.json

echo "==> Seed complete"
echo "    products=$PRODUCTS variants/product=$VARIANTS customers=$CUSTOMERS orders=$HISTORICAL_ORDERS"
echo "BENCH_HANDLES=$(cat fixtures/handles.json)"
