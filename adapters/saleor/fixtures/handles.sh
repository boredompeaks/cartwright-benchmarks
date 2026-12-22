#!/usr/bin/env bash
# Regenerate fixtures/handles.json from the running Saleor database.
#
# A snapshot restores data only; handles (GraphQL ids, identity pools, coupon
# codes) are derived values, so they must be rebuilt after every restore
# instead of trusted from a stale file. Called by fixtures/reset.sh and
# fixtures/seed.sh; the runner then exports the manifest as BENCH_HANDLES_JSON.
#
# The adapter does read-only lookups through the Admin GraphQL API (nothing is
# created or updated) and fails loudly when a canonical handle is missing.
#
# Run on the host from adapters/saleor while the API is up:
#   ./fixtures/handles.sh

SCRIPT_NAME=handles
# shellcheck source=./common.sh
. "$(dirname "${BASH_SOURCE[0]}")/common.sh"

require_var SALEOR_API_URL
require_cmd node

# Readiness probe only (not a benchmark operation): the adapter needs the API
# to answer GraphQL before it can resolve any handle.
log "waiting for the API at $SALEOR_API_URL"
api_ready() {
  node -e '
    fetch(process.env.SALEOR_API_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ query: "{ shop { name } }" }),
    }).then((response) => process.exit(response.ok ? 0 : 1)).catch(() => process.exit(1));
  '
}
for _ in $(seq 1 90); do
  api_ready && break
  sleep 2
done
api_ready || die "API did not become ready at $SALEOR_API_URL"

BENCH_HANDLES_OUT="$FIXTURES_DIR/handles.json" node "$ADAPTER_DIR/adapter.js" handles >/dev/null
chmod 600 "$FIXTURES_DIR/handles.json"
log "wrote fixtures/handles.json"
