#!/usr/bin/env bash
# Restore the seeded Vendure snapshot. NEVER falls back to a re-seed.
#
# Fail-fast: missing snapshot, missing metadata, missing checksums or a
# dataset/profile mismatch abort before any database change. A restore takes
# seconds; a re-seed takes many minutes and would change the dataset mid-run.
set -euo pipefail

ADAPTER_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ADAPTER_DIR"

# shellcheck source=common.sh
. "$ADAPTER_DIR/fixtures/common.sh"
load_env

SNAP_DIR="$VENDURE_SNAPSHOT_DIR"

[[ -d "$SNAP_DIR" ]] || die "no snapshot directory at $SNAP_DIR; run seed.sh + snapshot.sh first (reset never re-seeds)"
[[ -f "$SNAP_DIR/db.dump" ]] || die "no db.dump in $SNAP_DIR; run snapshot.sh first"
[[ -f "$SNAP_DIR/snapshot.json" ]] || die "no snapshot.json in $SNAP_DIR; rebuild with snapshot.sh"
[[ -f "$SNAP_DIR/SHA256SUMS" ]] || die "no SHA256SUMS in $SNAP_DIR; refusing an unverified restore"
require_cmd node

echo "== validating snapshot metadata (dataset hash, seed, profile) =="
node "$ADAPTER_DIR/fixtures/snapshot-meta.js" validate "$SNAP_DIR" \
  || die "snapshot metadata does not match this run; refusing to restore"

if [[ "${BENCH_VERIFY_SNAPSHOT:-1}" == "1" ]]; then
  echo "== verifying snapshot checksums =="
  ( cd "$SNAP_DIR" && sha256sum -c SHA256SUMS ) || die "snapshot checksum mismatch in $SNAP_DIR"
fi

service_running postgres || die "postgres is not running"
service_running redis || die "redis is not running"

echo "== stopping Vendure during restore =="
compose stop vendure-server vendure-worker >/dev/null
trap 'compose start vendure-server vendure-worker >/dev/null 2>&1 || true' EXIT

echo "== terminating connections =="
compose exec -T postgres psql -U "$POSTGRES_USER" -d postgres -v ON_ERROR_STOP=1 -c \
  "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '${POSTGRES_DB}' AND pid <> pg_backend_pid()" >/dev/null

echo "== recreating database =="
compose exec -T postgres dropdb -U "$POSTGRES_USER" --if-exists "$POSTGRES_DB"
compose exec -T postgres createdb -U "$POSTGRES_USER" "$POSTGRES_DB"

echo "== restoring dump =="
compose exec -T postgres pg_restore -U "$POSTGRES_USER" -d "$POSTGRES_DB" --clean --if-exists --no-owner < "$SNAP_DIR/db.dump"

echo "== analyzing restored database =="
compose exec -T postgres psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -v ON_ERROR_STOP=1 -c "ANALYZE" >/dev/null

echo "== applying benchmark reference rows missing from the snapshot =="
compose exec -T postgres psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -v ON_ERROR_STOP=1 -q \
  < "$ADAPTER_DIR/fixtures/reference-data.sql" >/dev/null

echo "== flushing redis =="
compose exec -T redis redis-cli FLUSHALL >/dev/null

echo "== starting Vendure =="
compose start vendure-server vendure-worker >/dev/null
trap - EXIT

echo "== re-deriving identity pools from restored rows =="
"$ADAPTER_DIR/fixtures/handles.sh"

echo "reset complete from $SNAP_DIR"
