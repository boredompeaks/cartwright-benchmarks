#!/usr/bin/env bash
# Restore the seeded EverShop snapshot between benchmark runs.
#
# Run on the host from adapters/evershop:
#   ./fixtures/reset.sh
#   SNAPSHOT_DIR=fixtures/.snapshot-ci ./fixtures/reset.sh
#
# What it does:
#   1. verifies the snapshot manifest (hashes, versions, dataset hash, seed);
#   2. stops the app while PostgreSQL is restored (a --clean dump drops objects);
#   3. restores the DB and the media volume, clearing sessions via the restore;
#   4. restarts the app only if it was running;
#   5. records fixtures/.snapshot-restore.json and prints
#      BENCH_SNAPSHOT_METADATA=<json>.
#
# A missing, corrupt or mismatched snapshot is a hard failure. There is no
# silent reseed.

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
TIER="$(printf '%s' "${BENCH_TIER:-a}" | tr '[:upper:]' '[:lower:]')"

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

: "${POSTGRES_DB:=evershop}"
: "${POSTGRES_USER:=evershop}"
: "${POSTGRES_PASSWORD:?set POSTGRES_PASSWORD in .env}"

if [[ ! -f "$SNAP_DIR/db.sql.gz" || ! -f "$SNAP_DIR/media.tar.gz" ]]; then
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
    echo "[reset] manifest has no sha256 for $label; refusing an unverifiable snapshot" >&2
    exit 1
  fi
  actual="$(sha256sum "$file" | awk '{ print $1 }')"
  if [[ "$actual" != "$expected" ]]; then
    echo "[reset] $label checksum mismatch: manifest=$expected actual=$actual" >&2
    exit 1
  fi
}

verify_sha "$SNAP_DIR/db.sql.gz" "$(manifest_value db_sha256)" "db.sql.gz"
verify_sha "$SNAP_DIR/media.tar.gz" "$(manifest_value media_sha256)" "media.tar.gz"

SNAPSHOT_PROFILE="$(manifest_value bench_profile)"
if [[ -z "$SNAPSHOT_PROFILE" ]]; then
  echo "[reset] manifest does not record bench_profile; refusing an unverifiable snapshot" >&2
  exit 1
fi
if [[ "$SNAPSHOT_PROFILE" != "profile-neutral" && "$SNAPSHOT_PROFILE" != "$PROFILE" ]]; then
  if [[ "${BENCH_ALLOW_PROFILE_CONVERSION:-0}" != "1" ]]; then
    echo "[reset] snapshot profile '$SNAPSHOT_PROFILE' != requested '$PROFILE'; refusing a silent cross-profile restore" >&2
    exit 1
  fi
fi

MANIFEST_VERSION="$(manifest_value evershop_version)"
if [[ -z "$MANIFEST_VERSION" ]]; then
  echo "[reset] manifest does not record the EverShop version; refusing an unverifiable snapshot" >&2
  exit 1
fi
if [[ -n "${EVERSHOP_VERSION:-}" && "$MANIFEST_VERSION" != "$EVERSHOP_VERSION" ]]; then
  echo "[reset] snapshot EverShop $MANIFEST_VERSION != configured $EVERSHOP_VERSION" >&2
  exit 1
fi

CURRENT_DATASET_SHA="$(sha256sum ../../dataset.yaml | awk '{ print $1 }')"
SNAPSHOT_DATASET_SHA="$(manifest_value dataset_sha256)"
SNAPSHOT_SEED="$(manifest_value bench_seed)"
SNAPSHOT_SPEC="$(manifest_value dataset_spec_sha256)"
if [[ -z "$SNAPSHOT_DATASET_SHA" || -z "$SNAPSHOT_SEED" || -z "$SNAPSHOT_SPEC" ]]; then
  echo "[reset] manifest does not record dataset hash/seed/spec; refusing an unverifiable snapshot" >&2
  exit 1
fi
if [[ "$CURRENT_DATASET_SHA" != "$SNAPSHOT_DATASET_SHA" ]]; then
  echo "[reset] snapshot dataset.yaml sha256=$SNAPSHOT_DATASET_SHA, current=$CURRENT_DATASET_SHA" >&2
  echo "[reset] rebuild the snapshot from the current dataset spec" >&2
  exit 1
fi
if [[ -n "${BENCH_SEED:-}" && "$BENCH_SEED" != "$SNAPSHOT_SEED" ]]; then
  echo "[reset] requested BENCH_SEED=$BENCH_SEED != snapshot seed $SNAPSHOT_SEED" >&2
  exit 1
fi

# Counts are part of the snapshot identity too: the run must not silently
# restore a differently sized dataset (the dataset hash already covers this,
# but an explicit count check gives a readable failure).
eval "$(node fixtures/dataset.mjs --shell)"
for pair in \
  "products:$PRODUCTS" \
  "variants_per_product:$VARIANTS" \
  "categories:$CATEGORIES" \
  "customers:$CUSTOMERS" \
  "historical_orders:$HISTORICAL_ORDERS"; do
  key="${pair%%:*}"
  wanted="${pair#*:}"
  got="$(manifest_value "$key")"
  if [[ -n "$got" && "$got" != "$wanted" ]]; then
    echo "[reset] snapshot $key=$got != requested $wanted" >&2
    exit 1
  fi
done

COMPOSE=(docker compose -f compose.yml -f "compose.tier-${TIER}.yml")
[[ "$PROFILE" == "tuned" ]] && COMPOSE+=(-f compose.tuned.yml)

if [[ -z "$("${COMPOSE[@]}" ps -q db)" ]]; then
  echo "[reset] the db service is not running" >&2
  exit 1
fi

APP_WAS_RUNNING=0
if [[ -n "$("${COMPOSE[@]}" ps -q evershop)" ]]; then
  APP_WAS_RUNNING=1
  echo "==> Stopping the app during restore"
  "${COMPOSE[@]}" stop evershop >/dev/null
fi

cleanup() {
  if [[ "$APP_WAS_RUNNING" == "1" ]]; then
    "${COMPOSE[@]}" start evershop >/dev/null || true
  fi
}
trap cleanup EXIT

echo "==> Restoring PostgreSQL"
"${COMPOSE[@]}" exec -T -e PGPASSWORD="$POSTGRES_PASSWORD" db \
  psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" \
  -c "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid();" \
  >/dev/null
gunzip -c "$SNAP_DIR/db.sql.gz" \
  | "${COMPOSE[@]}" exec -T -e PGPASSWORD="$POSTGRES_PASSWORD" db \
      psql -q -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" >/dev/null

echo "==> Restoring the media volume"
"${COMPOSE[@]}" run --rm --no-deps -T --entrypoint sh evershop \
  -c 'rm -rf /app/media/* && tar -xzf - -C /app' \
  < "$SNAP_DIR/media.tar.gz"

# Handles are derived from the restored rows, never stored in the snapshot:
# rebuilding them here keeps a restore from leaving a stale manifest behind.
echo "==> Regenerating the handle manifest from the restored database"
./fixtures/handles.sh

METADATA="$(node -e '
const fs = require("fs");
const manifest = Object.fromEntries(
  fs.readFileSync(process.argv[1], "utf8").trim().split(/\r?\n/)
    .filter((line) => line.includes("="))
    .map((line) => { const i = line.indexOf("="); return [line.slice(0, i), line.slice(i + 1)]; })
);
const out = {
  snapshot_dir: process.argv[2],
  evershop_version: manifest.evershop_version,
  bench_seed: manifest.bench_seed,
  dataset_profile: manifest.dataset_profile,
  dataset_spec_sha256: manifest.dataset_spec_sha256,
  products: Number(manifest.products || 0),
  customers: Number(manifest.customers || 0),
  historical_orders: Number(manifest.historical_orders || 0),
  restored_at: new Date().toISOString()
};
process.stdout.write(JSON.stringify(out));
' "$MANIFEST" "$SNAP_DIR")"

printf '%s\n' "$METADATA" > fixtures/.snapshot-restore.json
chmod 600 fixtures/.snapshot-restore.json
echo "==> Restore complete from $SNAP_DIR"
echo "BENCH_SNAPSHOT_METADATA=$METADATA"
