#!/usr/bin/env bash
# Restore the verified seed snapshot: database dump + media archive + Redis flush.
#
# Requires a snapshot produced by fixtures/snapshot.sh. Database and Redis work
# runs through the containers' own clients (no host psql/pg_restore/redis-cli
# needed).
#
# Fail-fast contract:
#   * snapshot.json, SHA256SUMS, saleor.dump and media.tgz are all required;
#   * snapshot.json must match the configured dataset (counts + fixed seed +
#     dataset hash) and run profile;
#   * checksums are verified before any destructive step;
#   * media is restored inside the app container; there is no host-side
#     destructive fallback. If Docker/compose is unavailable the reset fails
#     instead of deleting/rewriting host files;
#   * it never re-seeds and never regenerates media.
#
# BENCH_STOP_SERVICES=1 (default) stops api/worker/scheduler while restoring so
# they do not reconnect mid-restore; they are started again afterwards.
SCRIPT_NAME=reset
# shellcheck source=./common.sh
. "$(dirname "${BASH_SOURCE[0]}")/common.sh"

require_cmd sha256sum
require_cmd tar
require_cmd node
require_cmd docker
SNAPSHOT="$(snapshot_dir)"
[ -f "$SNAPSHOT/saleor.dump" ] || die "no snapshot at $SNAPSHOT/saleor.dump - run fixtures/snapshot.sh first"
[ -f "$SNAPSHOT/media.tgz" ] || die "no media archive at $SNAPSHOT/media.tgz - refusing to reseed images (that takes hours)"
[ -f "$SNAPSHOT/snapshot.json" ] || die "no snapshot metadata at $SNAPSHOT/snapshot.json - rebuild the snapshot with fixtures/snapshot.sh"
[ -f "$SNAPSHOT/SHA256SUMS" ] || die "no SHA256SUMS at $SNAPSHOT/SHA256SUMS - refusing an unverified restore"

log "verifying snapshot metadata (dataset hash, seed, profile)"
node "$FIXTURES_DIR/snapshot-meta.js" validate "$SNAPSHOT" \
  || die "snapshot metadata does not match this run (dataset/profile mismatch in $SNAPSHOT)"

if [ "${BENCH_VERIFY_SNAPSHOT:-1}" = "1" ]; then
  log "verifying snapshot checksums"
  ( cd "$SNAPSHOT" && sha256sum -c SHA256SUMS ) || die "snapshot checksum mismatch in $SNAPSHOT"
fi

# Validate the media archive can be listed before deleting anything.
tar -tzf "$SNAPSHOT/media.tgz" >/dev/null || die "media archive $SNAPSHOT/media.tgz is corrupt"

stopped=0
if [ "${BENCH_STOP_SERVICES:-1}" = "1" ]; then
  log "stopping api/worker/scheduler during restore"
  compose stop api worker scheduler >/dev/null || die "could not stop api/worker/scheduler before restore"
  stopped=1
fi

# All database work runs inside the db container: the host needs no psql or
# pg_restore and the database credentials never leave the container.
db_psql() {
  compose exec -T db sh -lc \
    'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -X -q -v ON_ERROR_STOP=1 "$@"' sh "$@"
}

restore() {
  log "terminating other database sessions"
  db_psql -c \
    "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid();" >/dev/null

  log "restoring database from $SNAPSHOT/saleor.dump"
  compose exec -T db sh -lc \
    'pg_restore --clean --if-exists --no-owner --no-privileges --single-transaction -U "$POSTGRES_USER" --dbname "$POSTGRES_DB"' \
    < "$SNAPSHOT/saleor.dump"

  log "removing stray non-seed payment state (sanitize-seed-state.sql)"
  db_psql < "$FIXTURES_DIR/sanitize-seed-state.sql"

  # A restore leaves planner statistics stale; the Medusa smoke showed
  # catastrophic plans without them. Refresh statistics before the next run.
  log "analyzing restored database"
  db_psql -c "ANALYZE;" >/dev/null

  # Assert the restored snapshot really carries the canonical cardinality
  # recorded in snapshot.json (counts are never hardcoded here).
  log "asserting restored dataset counts"
  local expected actual
  expected="$(node -e '
    const meta = require(process.argv[1]);
    const d = meta.dataset || {};
    process.stdout.write([d.products, d.customers, d.historicalOrders, Number(d.coupons || 0), d.staffIdentities].join(" "));
  ' "$SNAPSHOT/snapshot.json")"
  actual="$(db_psql -t -A -F ' ' -c "
    SELECT (SELECT count(*) FROM product_product),
           (SELECT count(*) FROM account_user WHERE email LIKE 'bench-customer-%'),
           (SELECT count(*) FROM order_order WHERE external_reference LIKE 'ORD-2024-%'),
           (SELECT count(*) FROM discount_vouchercode
             WHERE code ~ '^BENCH-(ONCE|PCT10|FIXED100)-[0-9]{2}$'
                OR code IN ('BENCH-EXPIRED-1', 'BENCH-EXPIRED-2')),
           (SELECT count(*) FROM account_user WHERE email LIKE 'bench-staff-%');
  ")"
  if [ "$expected" != "$actual" ]; then
    die "restored counts '$actual' != snapshot metadata '$expected' (products customers orders coupons staff)"
  fi

  log "restoring media inside the app container (no host fallback)"
  if ! compose run --rm --no-deps -T --entrypoint sh api -c 'find /app/media -mindepth 1 -delete' >/dev/null; then
    die "could not clear /app/media inside the api container; refusing a host-side destructive fallback"
  fi
  compose run --rm --no-deps -T --entrypoint sh api -c 'tar -xzf - -C /app/media' < "$SNAPSHOT/media.tgz" \
    || die "could not restore media archive inside the api container"

  if [ -n "${SALEOR_CACHE_URL:-}" ]; then
    log "flushing Redis cache"
    compose exec -T redis redis-cli FLUSHALL >/dev/null || die "could not flush Redis cache"
  fi
}

if [ "$stopped" = "1" ]; then
  trap 'log "starting api/worker/scheduler"; compose start api worker scheduler >/dev/null 2>&1 || true' EXIT
fi
restore

# The EXIT trap is the failure path; on success start the services explicitly
# so the handle regeneration below runs against a live API.
if [ "$stopped" = "1" ]; then
  trap - EXIT
  log "starting api/worker/scheduler"
  compose start api worker scheduler >/dev/null || die "could not start api/worker/scheduler after restore"
fi

# A snapshot restores rows only: handles (ids, identity pools, coupon codes)
# are derived, so rebuild the manifest instead of trusting a stale file.
log "regenerating the handle manifest from the restored database"
"$FIXTURES_DIR/handles.sh"

log "reset complete"
