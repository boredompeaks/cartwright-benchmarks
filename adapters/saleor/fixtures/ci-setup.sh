#!/usr/bin/env bash
# Generate an ephemeral .env for CI seeding, based on .env.example.
#
# Runs from adapters/saleor (the CI workflow executes ./fixtures/ci-setup.sh).
# Secrets are random per run and never leave the runner.
#
#   CI_ENV_PATH    where to write .env (default: <adapter>/.env)
#   CI_FORCE_ENV   set to 1 to overwrite an existing file
#   SNAPSHOT_DIR   snapshot target (default: fixtures/.snapshot-ci)
#
# Idempotent: an existing .env is left untouched unless CI_FORCE_ENV=1.
set -euo pipefail

ADAPTER_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ENV_EXAMPLE="$ADAPTER_DIR/.env.example"
ENV_PATH="${CI_ENV_PATH:-$ADAPTER_DIR/.env}"

log() { printf '[saleor/ci-setup] %s\n' "$*" >&2; }

if [ -f "$ENV_PATH" ] && [ "${CI_FORCE_ENV:-0}" != "1" ]; then
  log "$ENV_PATH already exists; leaving it untouched (CI_FORCE_ENV=1 to regenerate)"
  exit 0
fi

[ -f "$ENV_EXAMPLE" ] || { log "ERROR: missing $ENV_EXAMPLE"; exit 1; }
command -v openssl >/dev/null 2>&1 || { log "ERROR: openssl is required"; exit 1; }

mkdir -p "$(dirname "$ENV_PATH")"
umask 077
TMP_ENV="$(mktemp "${ENV_PATH}.XXXXXX")"
trap 'rm -f "$TMP_ENV"' EXIT

cp "$ENV_EXAMPLE" "$TMP_ENV"

# Replace "KEY=..." (the first active occurrence) or append it. Values pass
# through the environment so awk never reinterprets backslashes in the RSA PEM.
set_var() {
  local key="$1" value="$2" next="${TMP_ENV}.new"
  SET_KEY="$key" SET_VAL="$value" awk '
    BEGIN { key = ENVIRON["SET_KEY"]; val = ENVIRON["SET_VAL"]; done = 0 }
    {
      if (!done && index($0, key "=") == 1) { print key "=" val; done = 1 }
      else print
    }
    END { if (!done) print key "=" val }
  ' "$TMP_ENV" > "$next"
  mv "$next" "$TMP_ENV"
}

# Hex-only secrets: safe in URLs and shell without quoting/encoding surprises.
# Runtime secrets stay random per CI run: they are never baked into seeded rows
# or the handle manifest.
SECRET_KEY="$(openssl rand -hex 32)"
DB_PASSWORD="$(openssl rand -hex 16)"

# Fixture identities are baked into the seeded DB (password hashes) and the
# handle manifest, so CI and local runs must use the same values or a CI
# snapshot restored locally cannot log in. Canonical values come from the
# local adapters/saleor/.env; keep them in sync with it.
ADMIN_PASSWORD="262e5226ffb6631fdf0fd60820e43213"
CUSTOMER_PASSWORD="7a3b5fd4c9c005028bba531b91d4efcf"
STAFF_PASSWORD="0c337c2b9e8706669b292f0a"

# 2048-bit RSA JWT signing key. compose.yml needs it on one line: store the
# PEM with \n escapes inside double quotes, which Compose expands back to
# real newlines when it interpolates the environment.
RSA_PEM="$(openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:2048 2>/dev/null)"
RSA_ONE_LINE="$(printf '%s\n' "$RSA_PEM" | awk 'BEGIN { ORS = "" } NR > 1 { printf "\\n" } { printf "%s", $0 }')"
RSA_VALUE="\"$RSA_ONE_LINE\""

SNAPSHOT="${SNAPSHOT_DIR:-fixtures/.snapshot-ci}"

set_var SALEOR_SECRET_KEY "$SECRET_KEY"
set_var SALEOR_DB_PASSWORD "$DB_PASSWORD"
set_var RSA_PRIVATE_KEY "$RSA_VALUE"
set_var SALEOR_ADMIN_PASSWORD "$ADMIN_PASSWORD"
set_var SALEOR_CUSTOMER_PASSWORD "$CUSTOMER_PASSWORD"
set_var SALEOR_STAFF_PASSWORD "$STAFF_PASSWORD"
set_var SALEOR_DATABASE_URL "postgres://saleor:${DB_PASSWORD}@127.0.0.1:5432/saleor"
set_var SALEOR_CACHE_URL "redis://127.0.0.1:6379/1"
set_var SALEOR_SNAPSHOT_DIR "$SNAPSHOT"
set_var MOCK_GATEWAY_URL "http://127.0.0.1:9099"
set_var BENCH_STAFF_POOL_SIZE "64"
set_var BENCH_CUSTOMER_POOL_SIZE "512"
set_var BENCH_PRODUCT_POOL_SIZE "1000"
set_var SALEOR_API_URL "http://127.0.0.1:8000/graphql/"
# CI seeding attaches the shared media URL via productMediaCreate(mediaUrl),
# which Saleor's SSRF guard rejects for localhost/private URLs. Skip media in
# seeding; the benchmark parity table records the media gap explicitly.
set_var SALEOR_SEED_IMAGES "${SALEOR_SEED_IMAGES:-false}"

chmod 600 "$TMP_ENV"
mv "$TMP_ENV" "$ENV_PATH"
trap - EXIT

log "wrote ephemeral configuration to $ENV_PATH"
