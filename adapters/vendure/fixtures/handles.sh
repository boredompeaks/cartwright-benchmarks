#!/usr/bin/env bash
# Derive fixtures/handles.json from the restored Vendure rows.
# Never creates products, customers, addresses or media.
set -euo pipefail

ADAPTER_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ADAPTER_DIR"

# shellcheck source=common.sh
. "$ADAPTER_DIR/fixtures/common.sh"
load_env

require_cmd node
node "$ADAPTER_DIR/fixtures/handles.js"
