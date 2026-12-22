#!/usr/bin/env bash
# Idempotent canonical dataset load for the Cartwright stack.
#
# Prerequisites: the stack is up (docker compose up -d) and .env is filled.
# Steps:
#   1. apply migrations
#   2. load fixtures/seed.py through `manage.py shell` (ORM bulk writes):
#      products/variants, customers/addresses, staff+TOTP, coupons, shipping,
#      historical orders, captured payment events
#   3. write fixtures/handles.json (mode 0600) and fixtures/dataset-metadata.json
#
# Counts and the fixed seed come from the environment (defaults are the
# canonical dataset mirrored in socket.json / adapter.js; the quick-validation
# overrides live in .env.example). The seed is idempotent on the benchmark
# marker set: an existing dataset with matching counts is skipped;
# BENCH_FORCE_SEED=1 deletes and recreates the marked rows. A mismatched
# existing dataset is refused loudly. Run fixtures/snapshot.sh afterwards.
SCRIPT_NAME=seed
# shellcheck source=./common.sh
. "$(dirname "${BASH_SOURCE[0]}")/common.sh"

require_var POSTGRES_PASSWORD
require_var BENCH_CUSTOMER_PASSWORD
require_var BENCH_STAFF_PASSWORD
require_var BENCH_STAFF_TOTP_SECRET
require_cmd docker
require_cmd node

wait_for_backend

profile="$(dataset_profile)"
log "applying migrations"
compose exec -T backend python manage.py migrate --noinput

log "loading the canonical dataset (profile=$profile, bulk ORM writes via manage.py shell)"
seed_log="$(mktemp)"
meta_tmp="$(mktemp)"
trap 'rm -f "$seed_log" "$meta_tmp"' EXIT
# Keep the BENCH_HANDLES marker (which carries fixture credentials such as
# the staff TOTP pool) and the dataset metadata marker out of the console log;
# both are captured in seed_log and written to the files below.
compose exec -T \
  -e BENCH_CUSTOMER_PASSWORD \
  -e BENCH_STAFF_PASSWORD \
  -e BENCH_STAFF_TOTP_SECRET \
  -e BENCH_STAFF_USERNAME \
  -e "BENCH_SEED=${BENCH_SEED:-42}" \
  -e "BENCH_PRODUCT_COUNT=${BENCH_PRODUCT_COUNT:-2000}" \
  -e "BENCH_VARIANTS_PER_PRODUCT=${BENCH_VARIANTS_PER_PRODUCT:-5}" \
  -e "BENCH_CATEGORY_COUNT=${BENCH_CATEGORY_COUNT:-50}" \
  -e "BENCH_HOT_PRODUCT_COUNT=${BENCH_HOT_PRODUCT_COUNT:-200}" \
  -e "BENCH_COLD_STOCK=${BENCH_COLD_STOCK:-1000000}" \
  -e "BENCH_HOT_STOCK=${BENCH_HOT_STOCK:-100000}" \
  -e "BENCH_CUSTOMER_COUNT=${BENCH_CUSTOMER_COUNT:-5000}" \
  -e "BENCH_ADDRESSES_PER_CUSTOMER=${BENCH_ADDRESSES_PER_CUSTOMER:-2}" \
  -e "BENCH_HISTORICAL_ORDER_COUNT=${BENCH_HISTORICAL_ORDER_COUNT:-50000}" \
  -e "BENCH_STAFF_POOL_SIZE=${BENCH_STAFF_POOL_SIZE:-64}" \
  -e "BENCH_CUSTOMER_POOL_SIZE=${BENCH_CUSTOMER_POOL_SIZE:-512}" \
  -e "BENCH_PRODUCT_POOL_SIZE=${BENCH_PRODUCT_POOL_SIZE:-1000}" \
  -e "BENCH_COUPON_ONCE_COUNT=${BENCH_COUPON_ONCE_COUNT:-10}" \
  -e "BENCH_COUPON_PERCENT_COUNT=${BENCH_COUPON_PERCENT_COUNT:-80}" \
  -e "BENCH_COUPON_FIXED_COUNT=${BENCH_COUPON_FIXED_COUNT:-10}" \
  -e "BENCH_COUPON_EXPIRED_COUNT=${BENCH_COUPON_EXPIRED_COUNT:-2}" \
  -e "BENCH_DATASET_PROFILE=${profile}" \
  -e "BENCH_MEDIA_FILE=${BENCH_MEDIA_FILE:-/opt/bench-media/bench-product.png}" \
  -e "BENCH_FORCE_SEED=${BENCH_FORCE_SEED:-0}" \
  backend python manage.py shell < "$FIXTURES_DIR/seed.py" \
  | tee "$seed_log" | grep -v -e '^BENCH_HANDLES=' -e '^BENCH_DATASET_META='

handles_line="$(grep -o 'BENCH_HANDLES=.*' "$seed_log" | tail -1 || true)"
[ -n "$handles_line" ] || die "seed did not emit BENCH_HANDLES"
umask 077
printf '%s\n' "${handles_line#BENCH_HANDLES=}" > "$HANDLES_FILE"
chmod 600 "$HANDLES_FILE"
log "wrote fixtures/handles.json (mode 600)"

meta_line="$(grep -o 'BENCH_DATASET_META=.*' "$seed_log" | tail -1 || true)"
[ -n "$meta_line" ] || die "seed did not emit BENCH_DATASET_META"
printf '%s' "${meta_line#BENCH_DATASET_META=}" > "$meta_tmp"
node "$FIXTURES_DIR/metadata.js" write \
  --marker "$meta_tmp" \
  --out "$DATASET_METADATA_FILE" \
  --profile "$profile" >/dev/null
log "wrote fixtures/dataset-metadata.json (seed/counts/profile/media hash)"

log "seed complete - run fixtures/snapshot.sh to freeze this state"
