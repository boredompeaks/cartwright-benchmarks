#!/usr/bin/env bash
# Freeze the seeded state: PostgreSQL custom-format dump + media tarball +
# handle manifest + dataset metadata + checksums.
#
# Redis is deliberately not snapshotted: it holds disposable cache data and
# the transient Celery queue (the durable notification copy is the database
# outbox), and reset.sh flushes it. The snapshot is written to
# CARTWRIGHT_SNAPSHOT_DIR (default fixtures/.snapshot) and is not committed.
# It fails loudly if no seeded dataset metadata exists.
SCRIPT_NAME=snapshot
# shellcheck source=./common.sh
. "$(dirname "${BASH_SOURCE[0]}")/common.sh"

require_var POSTGRES_PASSWORD
require_cmd sha256sum
require_cmd docker
require_cmd node

SNAPSHOT="$(snapshot_dir)"
[ -f "$DATASET_METADATA_FILE" ] || die "no dataset metadata at $DATASET_METADATA_FILE - run fixtures/seed.sh first"
[ -f "$HANDLES_FILE" ] || die "no handle manifest at $HANDLES_FILE - run fixtures/seed.sh first"
mkdir -p "$SNAPSHOT"

log "dumping database to $SNAPSHOT/cartwright.dump"
compose exec -T db pg_dump \
  -U "${POSTGRES_USER:-cartwright}" \
  -d "${POSTGRES_DB:-cartwright_store}" \
  --format=custom --no-owner --no-privileges \
  > "$SNAPSHOT/cartwright.dump"
[ -s "$SNAPSHOT/cartwright.dump" ] || die "pg_dump produced an empty dump"

log "archiving media from the backend media volume"
compose run --rm --no-deps -T backend \
  tar -czf - -C /app/media . > "$SNAPSHOT/media.tgz"
[ -s "$SNAPSHOT/media.tgz" ] || die "media archive is empty"

log "writing metadata, handle manifest, snapshot hash and SHA256SUMS checksums"
node "$FIXTURES_DIR/metadata.js" snapshot \
  --snapshot "$SNAPSHOT" \
  --metadata "$DATASET_METADATA_FILE" \
  --handles "$HANDLES_FILE"

log "snapshot complete (media + DB + metadata + SHA256SUMS): $SNAPSHOT"
