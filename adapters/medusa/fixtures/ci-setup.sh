#!/usr/bin/env bash
# Prepare adapters/medusa/.env for a fresh checkout (CI or local).
#
# Copies .env.example and replaces every __SET_AT_INTEGRATION__ placeholder
# with a fresh ephemeral hex secret (PostgreSQL password, JWT/cookie secrets,
# admin/staff/customer passwords, benchmark payment seam token). The file is
# written mode 600.
#
# Idempotent: an existing .env is left untouched unless CI_FORCE_ENV=1.
# CI_ENV_PATH overrides the output path so tests can generate into a temp file
# without touching a developer's local .env.
#
# This only prepares configuration; it never starts the stack.
set -euo pipefail

ADAPTER_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ENV_EXAMPLE="$ADAPTER_DIR/.env.example"
ENV_PATH="${CI_ENV_PATH:-$ADAPTER_DIR/.env}"
FORCE="${CI_FORCE_ENV:-0}"

die() { echo "ci-setup.sh: $*" >&2; exit 1; }

[[ -f "$ENV_EXAMPLE" ]] || die "missing $ENV_EXAMPLE"

if [[ -e "$ENV_PATH" && "$FORCE" != "1" ]]; then
  echo "ci-setup.sh: $ENV_PATH already exists; leaving it untouched (CI_FORCE_ENV=1 to regenerate)"
  exit 0
fi

rand_hex() {
  local bytes="$1"
  if command -v openssl >/dev/null 2>&1; then
    openssl rand -hex "$bytes"
  elif command -v node >/dev/null 2>&1; then
    node -e 'process.stdout.write(require("crypto").randomBytes(+process.argv[1]).toString("hex"))' "$bytes"
  else
    od -An -N "$bytes" -tx1 /dev/urandom | tr -d ' \n'
  fi
}

# Fixture identities are baked into the seeded DB (password hashes) and the
# handle manifest. They must match the local adapters/medusa/.env values so a
# CI snapshot restored locally can log in; only runtime secrets are random.
# The local .env has no BENCH_STAFF_PASSWORD, so seed.sh falls back to
# BENCH_ADMIN_PASSWORD; emit that same value explicitly.
FIXED_ADMIN_PASSWORD="cada9128923252da2b3eb5fbcc0008a1c63f3b2a"
FIXED_STAFF_PASSWORD="cada9128923252da2b3eb5fbcc0008a1c63f3b2a"
FIXED_CUSTOMER_PASSWORD="620c6fa286939d85db1eb6ea906b51be8aa134f8"

# Distinct secret per placeholder; passwords stay hex so no shell quoting or
# Medusa password-policy surprises.
secret_for() {
  case "$1" in
    POSTGRES_PASSWORD) rand_hex 24 ;;
    JWT_SECRET | COOKIE_SECRET | BENCH_PAYMENT_SEAM_TOKEN) rand_hex 32 ;;
    BENCH_ADMIN_PASSWORD) printf '%s' "$FIXED_ADMIN_PASSWORD" ;;
    BENCH_STAFF_PASSWORD) printf '%s' "$FIXED_STAFF_PASSWORD" ;;
    BENCH_CUSTOMER_PASSWORD) printf '%s' "$FIXED_CUSTOMER_PASSWORD" ;;
    *) rand_hex 32 ;;
  esac
}

umask 077
tmp="$(mktemp "${ENV_PATH}.XXXXXX")"
trap 'rm -f "$tmp"' EXIT

while IFS= read -r line || [[ -n "$line" ]]; do
  if [[ "$line" =~ ^([A-Za-z_][A-Za-z0-9_]*)=__SET_AT_INTEGRATION__$ ]]; then
    key="${BASH_REMATCH[1]}"
    printf '%s=%s\n' "$key" "$(secret_for "$key")"
  else
    printf '%s\n' "$line"
  fi
done < "$ENV_EXAMPLE" > "$tmp"

# Snapshot destination: only pin it when the caller already asked for one
# (Makefile seed-ci exports MEDUSA_SNAPSHOT_DIR); otherwise snapshot.sh keeps
# its fixtures/.snapshots/$BENCH_SEED_ID default.
if [[ -n "${MEDUSA_SNAPSHOT_DIR:-}" || -n "${SNAPSHOT_DIR:-}" ]]; then
  printf 'MEDUSA_SNAPSHOT_DIR=%s\n' "${MEDUSA_SNAPSHOT_DIR:-$SNAPSHOT_DIR}" >> "$tmp"
fi

if grep -Eq '^[A-Za-z_][A-Za-z0-9_]*=__SET_AT_INTEGRATION__$' "$tmp"; then
  die "unfilled __SET_AT_INTEGRATION__ placeholder remains"
fi

mv "$tmp" "$ENV_PATH"
trap - EXIT
chmod 600 "$ENV_PATH"
echo "ci-setup.sh: wrote $ENV_PATH (mode 600) with ephemeral secrets"
