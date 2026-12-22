#!/usr/bin/env bash
# Generate an ephemeral .env for CI seeding from .env.example.
#
#   ./fixtures/ci-setup.sh
#   CI_ENV_PATH=/tmp/evershop-ci.env ./fixtures/ci-setup.sh
#   CI_FORCE_ENV=1 ./fixtures/ci-setup.sh    # regenerate over an existing file
#
# Every __SET_AT_INTEGRATION__ placeholder becomes a fresh hex secret: 16 bytes
# for passwords (bcrypt-safe, far below its 72-byte limit) and 32 bytes for the
# cookie/JWT signing secrets. The result is mode 600 and never committed (see
# .gitignore). Re-running is a no-op unless CI_FORCE_ENV=1.

set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."

ENV_PATH="${CI_ENV_PATH:-.env}"
TEMPLATE=".env.example"

if [[ ! -f "$TEMPLATE" ]]; then
  echo "[ci-setup] missing $TEMPLATE" >&2
  exit 1
fi

if [[ -e "$ENV_PATH" && "${CI_FORCE_ENV:-0}" != "1" ]]; then
  echo "[ci-setup] $ENV_PATH already exists; leaving it untouched (CI_FORCE_ENV=1 to regenerate)"
  exit 0
fi

hex() {
  local bytes=$1
  if command -v openssl >/dev/null 2>&1; then
    openssl rand -hex "$bytes"
  else
    od -An -N "$bytes" -tx1 /dev/urandom | tr -d ' \n'
  fi
}

secret_for() {
  case "$1" in
    *_PASSWORD) hex 16 ;;
    *) hex 32 ;;
  esac
}

env_dir="$(dirname "$ENV_PATH")"
mkdir -p "$env_dir"
tmp="$(mktemp "$env_dir/.env.ci.XXXXXX")"
trap 'rm -f "$tmp"' EXIT

while IFS= read -r line || [[ -n "$line" ]]; do
  if [[ "$line" == *=* && "${line:0:1}" != "#" ]]; then
    key="${line%%=*}"
    value="${line#*=}"
    if [[ "$value" == "__SET_AT_INTEGRATION__" ]]; then
      line="$key=$(secret_for "$key")"
    fi
  fi
  printf '%s\n' "$line"
done < "$TEMPLATE" > "$tmp"

# Snapshot destination: keep an explicit caller value, otherwise the Makefile
# default (fixtures/.snapshot-ci) applies. Writing a value unconditionally would
# shadow `make seed-ci SNAPSHOT_DIR=...` because seed.sh sources .env.
if [[ -n "${SNAPSHOT_DIR:-}" ]]; then
  printf 'SNAPSHOT_DIR=%s\n' "$SNAPSHOT_DIR" >> "$tmp"
fi

chmod 600 "$tmp"
mv -f "$tmp" "$ENV_PATH"
trap - EXIT
echo "[ci-setup] wrote $ENV_PATH with ephemeral secrets (mode 600)"
