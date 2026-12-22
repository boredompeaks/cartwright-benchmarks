#!/usr/bin/env bash
# Load the canonical dataset into a running Vendure stack.
#
# Idempotent by natural key (product slug, customer email, coupon code,
# historical order code). FORCE_SEED=1 re-runs the API phase; the SQL phase
# skips rows that already exist.
#
# Requires the stack from ../compose.yml to be running. This script does not
# start or stop it (see ../README.md).
#
# Dataset source: task-brief/METHODOLOGY profile by default, or
# BENCH_DATASET_FILE=../../dataset.yaml. BENCH_* overrides always win.
set -euo pipefail

ADAPTER_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ADAPTER_DIR"

# shellcheck source=common.sh
. "$ADAPTER_DIR/fixtures/common.sh"
load_env

require_cmd node
if ! service_running postgres; then
  die "postgres is not running. Deploy the stack first (README.md)."
fi
if ! service_running vendure-server; then
  die "vendure-server is not running. Deploy the stack first (README.md)."
fi

echo "== seeding Vendure =="
node "$ADAPTER_DIR/fixtures/seed.js" "$@"

echo "== deriving identity pools =="
"$ADAPTER_DIR/fixtures/handles.sh"

echo "seed complete: $ADAPTER_DIR/fixtures/.seed.json"
