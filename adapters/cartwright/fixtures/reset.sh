#!/usr/bin/env bash
# Restore the seed snapshot: verified checksums + PostgreSQL dump + media
# archive + matching handle manifest + Redis flush.
#
# Requires a snapshot produced by fixtures/snapshot.sh. It NEVER reseeds and
# never invents a dataset: a missing snapshot, missing metadata, bad checksum,
# changed dataset.yaml spec, or mismatched profile/seed/counts is a hard
# failure before anything is stopped or restored.
# BENCH_STOP_SERVICES=1 (default) stops backend/worker/beat during the restore
# so they do not reconnect mid-restore; they are started again afterwards.
SCRIPT_NAME=reset
# shellcheck source=./common.sh
. "$(dirname "${BASH_SOURCE[0]}")/common.sh"

require_var POSTGRES_PASSWORD
require_cmd docker
require_cmd node
SNAPSHOT="$(snapshot_dir)"
[ -f "$SNAPSHOT/cartwright.dump" ] || die "no snapshot at $SNAPSHOT/cartwright.dump - run fixtures/snapshot.sh first"
[ -f "$SNAPSHOT/media.tgz" ] || die "no media archive at $SNAPSHOT/media.tgz - run fixtures/snapshot.sh first"
[ -f "$SNAPSHOT/metadata.json" ] || die "no snapshot metadata at $SNAPSHOT/metadata.json - run fixtures/snapshot.sh first"
[ -f "$SNAPSHOT/handles.json" ] || die "no snapshot handle manifest at $SNAPSHOT/handles.json - run fixtures/snapshot.sh first"

log "verifying snapshot metadata, checksums, profile, seed and counts"
node "$FIXTURES_DIR/metadata.js" verify --snapshot "$SNAPSHOT" >/dev/null

stopped=0
if [ "${BENCH_STOP_SERVICES:-1}" = "1" ]; then
  log "stopping backend/worker/beat during restore"
  if compose stop backend worker beat >/dev/null 2>&1; then
    stopped=1
  fi
fi

if [ "$stopped" = "1" ]; then
  trap 'log "starting backend/worker/beat"; compose start backend worker beat >/dev/null 2>&1 || true' EXIT
fi

log "terminating other database sessions"
compose exec -T db psql \
  -U "${POSTGRES_USER:-cartwright}" \
  -d "${POSTGRES_DB:-cartwright_store}" \
  -X -q -v ON_ERROR_STOP=1 \
  -c "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid();" \
  >/dev/null

log "restoring database from $SNAPSHOT/cartwright.dump"
compose exec -T db pg_restore \
  --clean --if-exists --no-owner --no-privileges --single-transaction \
  -U "${POSTGRES_USER:-cartwright}" \
  -d "${POSTGRES_DB:-cartwright_store}" \
  < "$SNAPSHOT/cartwright.dump"

log "restoring the snapshot handle manifest"
umask 077
cp "$SNAPSHOT/handles.json" "$HANDLES_FILE"
chmod 600 "$HANDLES_FILE"
umask 022

log "restoring media"
compose run --rm --no-deps -T backend \
  sh -c 'find /app/media -mindepth 1 -delete && tar -xzf - -C /app/media' \
  < "$SNAPSHOT/media.tgz"

log "flushing Redis"
compose exec -T redis redis-cli FLUSHALL >/dev/null

log "reset complete (verified snapshot restored; no reseed)"
