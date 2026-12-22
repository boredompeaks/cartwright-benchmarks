#!/usr/bin/env bash
# Freeze the seeded state: PostgreSQL custom-format dump + media tarball +
# snapshot.json metadata + checksums.
#
# Before dumping, sanitize-seed-state.sql removes payment state that does not
# belong to a seeded historical order (external_reference ORD-2024-*), so a
# snapshot can never contain a stray charged order from a smoke test while
# canonical payment evidence on seeded orders is preserved.
#
# Redis is deliberately not snapshotted: it only holds disposable cache data,
# and reset.sh flushes it. The snapshot is written to SALEOR_SNAPSHOT_DIR
# (default fixtures/.snapshot) and is not committed.
SCRIPT_NAME=snapshot
# shellcheck source=./common.sh
. "$(dirname "${BASH_SOURCE[0]}")/common.sh"

require_cmd pg_dump
require_cmd psql
require_cmd tar
require_cmd sha256sum
require_cmd node
load_db_env

SNAPSHOT="$(snapshot_dir)"
MEDIA="$(media_dir)"
mkdir -p "$SNAPSHOT"

log "sanitizing non-seed payment state before dump"
psql -X -q -v ON_ERROR_STOP=1 -f "$FIXTURES_DIR/sanitize-seed-state.sql"

log "dumping database to $SNAPSHOT/saleor.dump"
pg_dump \
  --format=custom --no-owner --no-privileges \
  --file "$SNAPSHOT/saleor.dump" "$PGDATABASE"

if [ -d "$MEDIA" ]; then
  log "archiving media from $MEDIA"
  tar -czf "$SNAPSHOT/media.tgz" -C "$MEDIA" .
else
  log "media directory $MEDIA does not exist; writing an empty archive"
  tar -czf "$SNAPSHOT/media.tgz" -C "$SNAPSHOT" --files-from /dev/null
fi

log "writing snapshot metadata (dataset hash, seed, counts, profile, file checksums)"
node "$FIXTURES_DIR/snapshot-meta.js" build "$SNAPSHOT"

log "writing checksums"
(
  cd "$SNAPSHOT"
  sha256sum saleor.dump media.tgz snapshot.json > SHA256SUMS
)

log "snapshot complete: $SNAPSHOT"
