#!/usr/bin/env bash
# Shared helpers for Vendure fixture scripts.
# shellcheck shell=bash

ADAPTER_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
COMPOSE_FILE="$ADAPTER_DIR/compose.yml"

load_env() {
  if [[ -f "$ADAPTER_DIR/.env" ]]; then
    set -a
    # shellcheck disable=SC1091
    . "$ADAPTER_DIR/.env"
    set +a
  fi
  : "${POSTGRES_USER:=vendure}"
  : "${POSTGRES_DB:=vendure}"
  : "${BENCH_SEED_ID:=bench-v1}"
  : "${VENDURE_SNAPSHOT_DIR:=$ADAPTER_DIR/fixtures/.snapshots/$BENCH_SEED_ID}"
  : "${VENDURE_URL:=http://127.0.0.1:3000}"
  export POSTGRES_USER POSTGRES_DB BENCH_SEED_ID VENDURE_SNAPSHOT_DIR VENDURE_URL
  if [[ -n "${VENDURE_DATABASE_URL:-}" ]]; then export VENDURE_DATABASE_URL; fi
  # The compose stack does not publish PostgreSQL to the host, so default to
  # running psql through `docker compose exec` unless a host URL is provided.
  if [[ -z "${VENDURE_DATABASE_URL:-}" ]]; then
    export BENCH_PSQL_VIA_DOCKER="${BENCH_PSQL_VIA_DOCKER:-1}"
  fi
}

die() {
  echo "$(basename "${BASH_SOURCE[1]:-fixture}"): $*" >&2
  exit 1
}

require_cmd() {
  command -v "$1" >/dev/null 2>&1 || die "required command '$1' is not installed"
}

compose() {
  docker compose -f "$COMPOSE_FILE" "$@"
}

service_running() {
  compose ps --status running --services 2>/dev/null | grep -qx "$1"
}
