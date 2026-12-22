#!/usr/bin/env bash
# Regenerate fixtures/handles.json from the running EverShop database.
#
# A snapshot restores data only; handles (SKUs, UUIDs, identity pools) are
# derived values, so they must be rebuilt after every restore instead of being
# trusted from a stale file. Called by fixtures/reset.sh and fixtures/seed.sh;
# the runner then exports the manifest as BENCH_HANDLES_JSON.
#
# Run on the host from adapters/evershop while db is up:
#   ./fixtures/handles.sh

set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."

if [[ -f .env ]]; then
  set -a
  # shellcheck disable=SC1091
  source .env
  set +a
fi

: "${POSTGRES_DB:=evershop}"
: "${POSTGRES_USER:=evershop}"
: "${POSTGRES_PASSWORD:?set POSTGRES_PASSWORD in .env}"

TIER="$(printf '%s' "${BENCH_TIER:-a}" | tr '[:upper:]' '[:lower:]')"
PROFILE="${BENCH_DEPLOY_PROFILE:-${BENCH_PROFILE:-oob}}"
COMPOSE=(docker compose -f compose.yml -f "compose.tier-${TIER}.yml")
[[ "$PROFILE" == "tuned" ]] && COMPOSE+=(-f compose.tuned.yml)

if [[ -z "$("${COMPOSE[@]}" ps -q db)" ]]; then
  echo "[handles] the db service is not running" >&2
  exit 1
fi

eval "$(node fixtures/dataset.mjs --shell)"
tmp_handles="$(mktemp)"
trap 'rm -f "$tmp_handles"' EXIT
"${COMPOSE[@]}" exec -T -e PGPASSWORD="$POSTGRES_PASSWORD" db \
  psql -q -v ON_ERROR_STOP=1 -t -A -U "$POSTGRES_USER" -d "$POSTGRES_DB" \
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
for (const key of ["product", "order", "address", "shippingMethod", "coupon"]) {
  if (!manifest.handles?.[key]) throw new Error(`handle manifest is missing ${key}`);
}
process.stdout.write(JSON.stringify(manifest) + "\n");
' "$tmp_handles" > fixtures/handles.json
chmod 600 fixtures/handles.json
echo "[handles] wrote fixtures/handles.json"
