#!/usr/bin/env bash
# Generate an ephemeral .env for CI seeding (make seed-ci ENGINE=vendure).
#
# The seed-snapshots workflow runs this before `make seed-ci`. Values come from
# ../.env.example, with every __SET_AT_INTEGRATION__ placeholder replaced by a
# fresh hex secret and a few CI-specific overrides (see the end of the file).
#
# Knobs:
#   CI_ENV_PATH   write somewhere other than adapters/vendure/.env (tests)
#   CI_FORCE_ENV  set to 1 to overwrite an existing file; otherwise the file is
#                 left untouched (idempotent)
#   SNAPSHOT_DIR  snapshot destination (default fixtures/.snapshot-ci, which is
#                 what the workflow uploads)
#   VENDURE_PORT  app port (default 3000)
#
# The result is mode 0600 and is gitignored. These are throwaway CI secrets,
# not a production secret store.
set -euo pipefail

ADAPTER_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TEMPLATE="$ADAPTER_DIR/.env.example"
OUT="${CI_ENV_PATH:-$ADAPTER_DIR/.env}"

[[ -f "$TEMPLATE" ]] || { echo "ci-setup: missing template $TEMPLATE" >&2; exit 1; }

if [[ -e "$OUT" && "${CI_FORCE_ENV:-0}" != "1" ]]; then
  echo "ci-setup: $OUT exists; leaving it untouched (set CI_FORCE_ENV=1 to regenerate)"
  exit 0
fi

# Hex only: safe in .env values, compose interpolation and shell sourcing.
hex() {
  local bytes="$1"
  if command -v openssl >/dev/null 2>&1; then
    openssl rand -hex "$bytes"
  elif [[ -r /dev/urandom ]] && command -v od >/dev/null 2>&1; then
    od -An -tx1 -N "$bytes" /dev/urandom | tr -d ' \n'
  else
    echo "ci-setup: need openssl or /dev/urandom+od to generate hex secrets" >&2
    return 1
  fi
}

# Runtime secrets stay random per CI run: they are never baked into seeded
# rows or the handle manifest.
POSTGRES_PASSWORD="$(hex 24)"
COOKIE_SECRET="$(hex 32)"

# Fixture identities are baked into the seeded DB (password hashes) and the
# handle manifest; CI and local runs must use identical values or a CI
# snapshot restored locally cannot log in. These deterministic values also
# live in .env.example for local setup without ci-setup.
SUPERADMIN_PASSWORD="d4c9b2e6f1a83705c2e9b4d7a0f63185"
STAFF_PASSWORD="8a2f5c1e9d4b7063f2a8c5e1d9b40736"
CUSTOMER_PASSWORD="6e1b9d3f7a2c5408b9e3f6a1d4c87205"
# The payment method row stores this secret, so a restored snapshot must see
# the same value as the local mock gateway/template default.
WEBHOOK_SECRET="mock-gateway-secret"

# The bootstrap superadmin is created from SUPERADMIN_USERNAME, so the seeder
# must log in as the same identifier (BENCH_ADMIN_USERNAME) with the same
# password. Keep this in sync with the template instead of hardcoding it.
SUPERADMIN_USERNAME="$(sed -n 's/^SUPERADMIN_USERNAME=//p' "$TEMPLATE" | head -n 1)"
SUPERADMIN_USERNAME="${SUPERADMIN_USERNAME:-superadmin}"

VENDURE_PORT="${VENDURE_PORT:-3000}"
APP_URL="http://127.0.0.1:$VENDURE_PORT"
SNAPSHOT_PATH="${SNAPSHOT_DIR:-fixtures/.snapshot-ci}"

umask 077
out_dir="$(dirname "$OUT")"
mkdir -p "$out_dir"
tmp="$(mktemp "$out_dir/.env.ci.XXXXXX")"
trap 'rm -f "$tmp"' EXIT

while IFS= read -r line || [[ -n "$line" ]]; do
  case "$line" in
    POSTGRES_PASSWORD=*) line="POSTGRES_PASSWORD=$POSTGRES_PASSWORD" ;;
    COOKIE_SECRET=*) line="COOKIE_SECRET=$COOKIE_SECRET" ;;
    SUPERADMIN_PASSWORD=*) line="SUPERADMIN_PASSWORD=$SUPERADMIN_PASSWORD" ;;
    BENCH_ADMIN_USERNAME=*) line="BENCH_ADMIN_USERNAME=$SUPERADMIN_USERNAME" ;;
    BENCH_ADMIN_PASSWORD=*) line="BENCH_ADMIN_PASSWORD=$SUPERADMIN_PASSWORD" ;;
    BENCH_STAFF_PASSWORD=*) line="BENCH_STAFF_PASSWORD=$STAFF_PASSWORD" ;;
    BENCH_CUSTOMER_PASSWORD=*) line="BENCH_CUSTOMER_PASSWORD=$CUSTOMER_PASSWORD" ;;
    MOCK_WEBHOOK_SECRET=*) line="MOCK_WEBHOOK_SECRET=$WEBHOOK_SECRET" ;;
    VENDURE_PORT=*) line="VENDURE_PORT=$VENDURE_PORT" ;;
    VENDURE_URL=*) line="VENDURE_URL=$APP_URL" ;;
    # The stack does not publish PostgreSQL on the host; seed.sh then selects
    # `docker compose exec postgres psql` (BENCH_PSQL_VIA_DOCKER=1 below).
    VENDURE_DATABASE_URL=*) line="VENDURE_DATABASE_URL=" ;;
    VENDURE_SNAPSHOT_DIR=*) line="VENDURE_SNAPSHOT_DIR=$SNAPSHOT_PATH" ;;
    *) ;;
  esac
  printf '%s\n' "$line"
done < "$TEMPLATE" > "$tmp"

{
  printf '\n'
  printf '# --- CI overrides ----------------------------------------------------------\n'
  printf '# PostgreSQL is not published to the host; run psql through compose exec.\n'
  printf 'BENCH_PSQL_VIA_DOCKER=1\n'
  printf '# Host-side alias for the shared mock gateway (seed-ci does not start it).\n'
  printf 'MOCK_GATEWAY_URL=http://127.0.0.1:9099\n'
} >> "$tmp"

if grep -q '__SET_AT_INTEGRATION__' "$tmp"; then
  echo "ci-setup: template placeholders remain after generation:" >&2
  grep -n '__SET_AT_INTEGRATION__' "$tmp" >&2
  exit 1
fi

chmod 600 "$tmp"
mv -f "$tmp" "$OUT"
trap - EXIT
echo "ci-setup: wrote $OUT"
