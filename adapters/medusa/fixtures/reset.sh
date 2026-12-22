#!/usr/bin/env bash
# Restore the seeded snapshot. NEVER falls back to a re-seed: a missing
# snapshot, missing metadata, missing checksums or a dataset/profile mismatch
# is a loud failure (seeding takes minutes of CPU and would change the dataset
# mid-protocol).
set -euo pipefail

ADAPTER_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ADAPTER_DIR"

if [[ -f .env ]]; then
  set -a
  # shellcheck disable=SC1091
  . ./.env
  set +a
fi

: "${POSTGRES_USER:=medusa}"
: "${POSTGRES_DB:=medusa}"
: "${BENCH_SEED_ID:=bench-v1}"
: "${MEDUSA_SNAPSHOT_DIR:=$ADAPTER_DIR/fixtures/.snapshots/$BENCH_SEED_ID}"

die() { echo "reset.sh: $*" >&2; exit 1; }

[[ -d "$MEDUSA_SNAPSHOT_DIR" ]] || die "no snapshot directory at $MEDUSA_SNAPSHOT_DIR; run the fixture seed and fixtures/snapshot.sh first (reset never re-seeds)"
[[ -f "$MEDUSA_SNAPSHOT_DIR/db.dump" ]] || die "no db.dump at $MEDUSA_SNAPSHOT_DIR; run fixtures/snapshot.sh first (reset never re-seeds)"
[[ -f "$MEDUSA_SNAPSHOT_DIR/uploads.tar" ]] || die "no uploads.tar at $MEDUSA_SNAPSHOT_DIR; run fixtures/snapshot.sh first (reset never re-seeds)"
[[ -f "$MEDUSA_SNAPSHOT_DIR/snapshot.json" ]] || die "no snapshot.json at $MEDUSA_SNAPSHOT_DIR; rebuild the snapshot with fixtures/snapshot.sh"
[[ -f "$MEDUSA_SNAPSHOT_DIR/SHA256SUMS" ]] || die "no SHA256SUMS at $MEDUSA_SNAPSHOT_DIR; refusing an unverified restore"
command -v node >/dev/null 2>&1 || die "node is required to validate snapshot metadata"

echo "== validating snapshot metadata (dataset hash, seed, profile) =="
node "$ADAPTER_DIR/fixtures/snapshot-meta.js" validate "$MEDUSA_SNAPSHOT_DIR" \
  || die "snapshot metadata does not match this run (dataset/profile mismatch)"

if [[ "${BENCH_VERIFY_SNAPSHOT:-1}" == "1" ]] && command -v sha256sum >/dev/null 2>&1; then
  echo "== verifying snapshot checksums =="
  ( cd "$MEDUSA_SNAPSHOT_DIR" && sha256sum -c SHA256SUMS ) || die "snapshot checksum mismatch in $MEDUSA_SNAPSHOT_DIR"
fi

if ! docker compose ps --status running --services | grep -qx 'postgres'; then
  die "postgres is not running"
fi
if ! docker compose ps --status running --services | grep -qx 'medusa-api'; then
  die "medusa-api is not running (needed to restore uploads)"
fi

# The app reconnects immediately after pg_terminate_backend, so dropdb races
# against it. Stop the app services for the restore (like the other adapters)
# and start them again before the uploads restore.
echo "== stopping medusa-api/worker during restore =="
docker compose stop medusa-api medusa-worker >/dev/null
trap 'docker compose start medusa-api medusa-worker >/dev/null 2>&1 || true' EXIT

echo "== terminating connections =="
docker compose exec -T postgres psql -U "$POSTGRES_USER" -d postgres -v ON_ERROR_STOP=1 -c \
  "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '${POSTGRES_DB}' AND pid <> pg_backend_pid()" >/dev/null

echo "== recreating database =="
docker compose exec -T postgres dropdb -U "$POSTGRES_USER" --if-exists "$POSTGRES_DB"
docker compose exec -T postgres createdb -U "$POSTGRES_USER" "$POSTGRES_DB"

echo "== restoring dump =="
docker compose exec -T postgres pg_restore -U "$POSTGRES_USER" -d "$POSTGRES_DB" --clean --if-exists --no-owner < "$MEDUSA_SNAPSHOT_DIR/db.dump"

# pg_dump does not carry planner statistics, so a restored database starts with
# none and the planner can pick pathological nested-loop plans until
# autovacuum gets around to analyzing it (minutes later, non-deterministically).
# Analyze deterministically before any measured run.
echo "== analyzing restored database =="
docker compose exec -T postgres psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -v ON_ERROR_STOP=1 -c "ANALYZE" >/dev/null

echo "== flushing redis =="
docker compose exec -T redis redis-cli FLUSHALL >/dev/null

echo "== starting medusa-api/worker =="
docker compose start medusa-api medusa-worker >/dev/null
trap - EXIT

echo "== restoring uploads =="
docker compose exec -T medusa-api tar -C /app/static -xf - < "$MEDUSA_SNAPSHOT_DIR/uploads.tar"

# The restored DB already has the users; derive the pool from it instead of
# creating identities or regenerating media.
"$ADAPTER_DIR/fixtures/handles.sh"

echo "reset complete from $MEDUSA_SNAPSHOT_DIR"
