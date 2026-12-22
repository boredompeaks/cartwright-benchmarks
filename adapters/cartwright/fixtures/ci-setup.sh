#!/usr/bin/env bash
# Prepare an ephemeral adapter .env for CI seeding.
#
# Starts from .env.example (so every documented knob keeps its default),
# replaces the __SET_AT_INTEGRATION__ placeholders with throwaway secrets and
# mirrors the seeded identities into the CARTWRIGHT_* login variables.
#
# Idempotent: an existing .env is left untouched and the script exits 0.
# Set CI_FORCE_ENV=1 to regenerate it. CI_ENV_PATH writes somewhere else
# (used by tests so the developer's working .env is never overwritten).
set -euo pipefail

ADAPTER_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
EXAMPLE="$ADAPTER_DIR/.env.example"
ENV_FILE="${CI_ENV_PATH:-$ADAPTER_DIR/.env}"

log() { printf '[cartwright/ci-setup] %s\n' "$*" >&2; }

if [ -f "$ENV_FILE" ] && [ "${CI_FORCE_ENV:-0}" != "1" ]; then
  log "$ENV_FILE exists; leaving it unchanged (CI_FORCE_ENV=1 to regenerate)"
  exit 0
fi

[ -f "$EXAMPLE" ] || {
  log "ERROR: missing $EXAMPLE"
  exit 1
}
command -v openssl >/dev/null 2>&1 || {
  log "ERROR: openssl is required to generate secrets"
  exit 1
}
command -v python3 >/dev/null 2>&1 || {
  log "ERROR: python3 is required to generate keys"
  exit 1
}

umask 077
mkdir -p "$(dirname "$ENV_FILE")"
tmp="$(mktemp "${ENV_FILE}.tmp.XXXXXX")"
trap 'rm -f "$tmp"' EXIT

# Parse .env.example into an ordered key -> value map. Comments and blank
# lines are dropped; the last assignment for a key wins.
declare -A defaults=()
keys=()
while IFS= read -r line || [ -n "$line" ]; do
  line="${line%$'\r'}"
  case "$line" in
    '' | '#'*) continue ;;
  esac
  key="${line%%=*}"
  value="${line#*=}"
  [[ "$key" =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]] || continue
  if [ -z "${defaults[$key]+x}" ]; then
    keys+=("$key")
  fi
  defaults["$key"]="$value"
done <"$EXAMPLE"

rand_hex() { openssl rand -hex "$1"; }

postgres_password="$(rand_hex 16)"
django_secret="$(rand_hex 32)"
staff_password="$(rand_hex 16)"
customer_password="$(rand_hex 16)"
# Fernet key = urlsafe-base64 of exactly 32 random bytes.
totp_encryption_key="$(python3 -c 'import base64,secrets; print(base64.urlsafe_b64encode(secrets.token_bytes(32)).decode())')"
# RFC 6238 secret: base32 of 20 random bytes, no padding.
staff_totp_secret="$(python3 -c 'import base64,secrets; print(base64.b32encode(secrets.token_bytes(20)).decode().rstrip("="))')"

defaults[POSTGRES_PASSWORD]="$postgres_password"
defaults[DJANGO_SECRET_KEY]="$django_secret"
defaults[TOTP_ENCRYPTION_KEY]="$totp_encryption_key"

# Seeded identities and the adapter-side mirrors must agree.
defaults[BENCH_STAFF_USERNAME]="bench-staff"
defaults[BENCH_STAFF_PASSWORD]="$staff_password"
defaults[BENCH_STAFF_TOTP_SECRET]="$staff_totp_secret"
defaults[BENCH_CUSTOMER_PASSWORD]="$customer_password"
defaults[CARTWRIGHT_STAFF_USERNAME]="bench-staff"
defaults[CARTWRIGHT_STAFF_PASSWORD]="$staff_password"
defaults[CARTWRIGHT_STAFF_TOTP_SECRET]="$staff_totp_secret"
defaults[CARTWRIGHT_CUSTOMER_USERNAME]="bench-customer-00001"
defaults[CARTWRIGHT_CUSTOMER_PASSWORD]="$customer_password"

# Keep the runtime database URL consistent with the stack password.
database_url="${defaults[CARTWRIGHT_DATABASE_URL]:-}"
defaults[CARTWRIGHT_DATABASE_URL]="${database_url//__SET_AT_INTEGRATION__/$postgres_password}"

# make seed-ci uploads fixtures/.snapshot-ci, but common.sh sources .env after
# the Makefile exports its SNAPSHOT_DIR aliases. Point .env at the CI snapshot
# directory so the artifact upload finds it.
defaults[CARTWRIGHT_SNAPSHOT_DIR]="${SNAPSHOT_DIR:-${CARTWRIGHT_SNAPSHOT_DIR:-fixtures/.snapshot-ci}}"

# Resolve the Cartwright checkout. In a fresh CI checkout the sibling source
# is usually absent; keep an absolute path and warn rather than guessing.
source_dir="${CARTWRIGHT_SOURCE_DIR:-}"
if [ -z "$source_dir" ]; then
  candidates=("$ADAPTER_DIR/../../../cartwright")
  if [ -n "${GITHUB_WORKSPACE:-}" ]; then
    candidates+=("$GITHUB_WORKSPACE/cartwright")
  fi
  for candidate in "${candidates[@]}"; do
    if [ -d "$candidate/backend" ]; then
      source_dir="$candidate"
      break
    fi
  done
fi
[ -n "$source_dir" ] || source_dir="$ADAPTER_DIR/../../../cartwright"
source_dir="$(realpath -m "$source_dir")"
defaults[CARTWRIGHT_SOURCE_DIR]="$source_dir"
defaults[CARTWRIGHT_IMAGE]="${CARTWRIGHT_IMAGE:-${defaults[CARTWRIGHT_IMAGE]:-cartwright-backend:bench}}"

# The gateway secret must be non-empty or the Razorpay webhook answers 503;
# keep both names identical so forwarded events verify.
gateway_url="${MOCK_GATEWAY_URL:-${defaults[MOCK_GATEWAY_URL]:-http://127.0.0.1:9099}}"
webhook_secret="${MOCK_WEBHOOK_SECRET:-${defaults[MOCK_WEBHOOK_SECRET]:-mock-gateway-secret}}"
defaults[MOCK_GATEWAY_URL]="$gateway_url"
defaults[MOCK_WEBHOOK_SECRET]="$webhook_secret"
defaults[RAZORPAY_WEBHOOK_SECRET]="$webhook_secret"

# Per-VU client IP simulation is the benchmark default.
defaults[BENCH_SIMULATE_CLIENT_IPS]="${BENCH_SIMULATE_CLIENT_IPS:-${defaults[BENCH_SIMULATE_CLIENT_IPS]:-1}}"

# Safety net for any placeholder added to .env.example later: never ship a
# literal placeholder in the generated file.
for key in "${keys[@]}"; do
  if [[ "${defaults[$key]}" == *__SET_AT_INTEGRATION__* ]]; then
    log "WARNING: no dedicated generator for $key; using a random value"
    defaults["$key"]="${defaults[$key]//__SET_AT_INTEGRATION__/$(rand_hex 16)}"
  fi
done

{
  printf '# Ephemeral CI configuration generated by fixtures/ci-setup.sh.\n'
  printf '# Throwaway credentials only; never commit this file.\n'
  for key in "${keys[@]}"; do
    printf '%s=%s\n' "$key" "${defaults[$key]}"
  done
} >"$tmp"

chmod 600 "$tmp"
mv -f "$tmp" "$ENV_FILE"
trap - EXIT

if [ ! -d "$source_dir/backend" ]; then
  log "WARNING: Cartwright source not found at $source_dir/backend; compose cannot build the backend image."
  log "         Check out the pinned source there or set CARTWRIGHT_SOURCE_DIR/CARTWRIGHT_IMAGE."
fi

log "wrote $ENV_FILE (mode 600)"
