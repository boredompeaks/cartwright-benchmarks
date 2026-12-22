#!/usr/bin/env bash
# Snapshot the seeded Vendure database for repeatable resets.
# Run with no load and after seed.sh has completed.
#
# The snapshot contains the database dump and metadata only. Redis is a cache
# in this stack: reset.sh flushes it instead of restoring it.
set -euo pipefail

ADAPTER_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ADAPTER_DIR"

# shellcheck source=common.sh
. "$ADAPTER_DIR/fixtures/common.sh"
load_env
# The snapshot carries credentials and customer rows.
umask 077

require_cmd node
require_cmd sha256sum
SNAP_DIR="$VENDURE_SNAPSHOT_DIR"
mkdir -p "$SNAP_DIR"

service_running postgres || die "postgres is not running"
service_running redis || die "redis is not running"
service_running vendure-server || die "vendure-server is not running"

echo "== dumping database =="
compose exec -T postgres pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Fc > "$SNAP_DIR/db.dump"

echo "== recording redis provenance =="
compose exec -T redis redis-cli DBSIZE | tr -d '[:space:]' > "$SNAP_DIR/redis_dbsize"
compose exec -T redis redis-cli INFO server | grep -E '^redis_version:' > "$SNAP_DIR/redis_version" || true

echo "== recording metadata =="
node "$ADAPTER_DIR/fixtures/snapshot-meta.js" build "$SNAP_DIR"

( cd "$SNAP_DIR" && sha256sum db.dump snapshot.json redis_dbsize > SHA256SUMS )

echo "snapshot written to $SNAP_DIR"
ls -lh "$SNAP_DIR"
