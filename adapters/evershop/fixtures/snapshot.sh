#!/usr/bin/env bash
# Snapshot the seeded EverShop stack so trials reset deterministically.
#
# Run on the host from adapters/evershop while db and evershop are up:
#   ./fixtures/snapshot.sh
#   SNAPSHOT_DIR=fixtures/.snapshot-ci ./fixtures/snapshot.sh
#
# Writes fixtures/snapshot/{db.sql.gz,media.tar.gz,manifest.txt}.
# The snapshot contains synthetic data and password hashes; it is disposable
# and never committed.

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
COMPOSE=(docker compose -f compose.yml -f "compose.tier-${TIER}.yml")
SNAP_DIR="${SNAPSHOT_DIR:-fixtures/snapshot}"
mkdir -p "$SNAP_DIR"

if [[ -z "$("${COMPOSE[@]}" ps -q db)" || -z "$("${COMPOSE[@]}" ps -q evershop)" ]]; then
  echo "[snapshot] db and evershop must be running before snapshotting" >&2
  exit 1
fi

psql_scalar() {
  "${COMPOSE[@]}" exec -T -e PGPASSWORD="$POSTGRES_PASSWORD" db \
    psql -q -t -A -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "$1" 2>/dev/null | tr -d '\r' | head -1
}
db_meta() {
  psql_scalar "SELECT value FROM bench_dataset_meta WHERE name = '$1'"
}

echo "==> Dumping PostgreSQL"
"${COMPOSE[@]}" exec -T -e PGPASSWORD="$POSTGRES_PASSWORD" db \
  pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" --no-owner --no-privileges --clean --if-exists \
  | gzip -1 > "$SNAP_DIR/db.sql.gz"

echo "==> Archiving the EverShop media volume"
"${COMPOSE[@]}" exec -T evershop sh -c 'tar -czf - -C /app media' \
  > "$SNAP_DIR/media.tar.gz"

{
  echo "snapshot_at=$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  echo "created_at=$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  echo "engine=evershop"
  echo "evershop_version=${EVERSHOP_VERSION:-2.4.0}"
  echo "postgres_image=postgres:17-alpine@sha256:69bacad2d537e24ac7f3e54cf875c3f0c2e8a985a40db3f63d27ab777748cd67"
  # DB snapshot only: the tuned/oob difference is PostgreSQL/Node configuration,
  # re-applied by the compose overlays, not data.
  echo "bench_profile=profile-neutral"
  echo "dataset_file=dataset.yaml"
  echo "dataset_sha256=$(sha256sum ../../dataset.yaml | awk '{ print $1 }')"
  echo "dataset_spec_sha256=$(db_meta bench_dataset_sha256)"
  echo "dataset_profile=$(db_meta bench_profile)"
  echo "bench_seed=$(db_meta bench_seed)"
  echo "products=$(db_meta products_logical)"
  echo "variants_per_product=$(db_meta variants_per_product)"
  echo "products_physical=$(db_meta products_physical)"
  echo "categories=$(db_meta categories)"
  echo "customers=$(db_meta customers)"
  echo "historical_orders=$(db_meta historical_orders)"
  echo "coupons=$(db_meta coupons)"
  echo "seeder_sha256=$(db_meta bench_seeder_sha256)"
  echo "canonical_media_sha256=$(sha256sum ../../media/bench-product.png | awk '{ print $1 }')"
  echo "db_sha256=$(sha256sum "$SNAP_DIR/db.sql.gz" | awk '{ print $1 }')"
  echo "media_sha256=$(sha256sum "$SNAP_DIR/media.tar.gz" | awk '{ print $1 }')"
} > "$SNAP_DIR/manifest.txt"

echo "==> Snapshot written to $SNAP_DIR"
