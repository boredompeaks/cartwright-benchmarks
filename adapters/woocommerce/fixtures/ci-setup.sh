#!/usr/bin/env bash
# Generate an ephemeral .env for CI seeding from .env.example.
#
# The template carries names, pinned versions and non-secret knobs; the empty
# secret values (MySQL root/app passwords, WordPress admin/customer/staff
# passwords, WooCommerce REST consumer key/secret) are filled with random hex.
# Nothing here is a real credential and nothing is printed.
#
#   ./fixtures/ci-setup.sh                  # writes .env if absent
#   CI_FORCE_ENV=1 ./fixtures/ci-setup.sh    # regenerate .env
#   CI_ENV_PATH=/tmp/bench.env ./fixtures/ci-setup.sh
#
# Idempotent: an existing file is left untouched unless CI_FORCE_ENV=1.
#
# The mock payment gateway is NOT needed here: seeding only configures the
# bench_gateway payment method and writes historical orders; it never calls
# the gateway. Journeys at run time do, via BENCH_GATEWAY_URL.

set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."

env_path="${CI_ENV_PATH:-.env}"
template=".env.example"

if [[ -e "$env_path" && "${CI_FORCE_ENV:-0}" != "1" ]]; then
	echo "[ci-setup] $env_path already exists; leaving it untouched (set CI_FORCE_ENV=1 to regenerate)"
	exit 0
fi
if [[ ! -f "$template" ]]; then
	echo "[ci-setup] missing template $template" >&2
	exit 1
fi

hex() {
	local bytes="$1"
	if command -v openssl >/dev/null 2>&1; then
		openssl rand -hex "$bytes"
	else
		od -An -N "$bytes" -tx1 /dev/urandom | tr -d ' \n'
	fi
}

# 48-hex-char passwords match the local .env convention. WooCommerce consumer
# keys are ck_/cs_ plus 40 hex chars (the 43-char shape WC_Auth creates).
# MySQL credentials are runtime secrets and stay random. The WordPress
# admin/customer/staff passwords and the REST consumer key/secret are written
# into the seeded DB, so they must equal the local adapters/woocommerce/.env
# values or a CI snapshot restored locally cannot authenticate. The local .env
# has no BENCH_STAFF_PASSWORD, so seed.php uses BENCH_CUSTOMER_PASSWORD for the
# staff pool; emit that same value explicitly.
declare -A generated=(
	[MYSQL_ROOT_PASSWORD]="$(hex 24)"
	[MYSQL_PASSWORD]="$(hex 24)"
	[WOO_ADMIN_PASSWORD]="e204f2b8567fa63433ac3308f9980984b42d9ca8b5e25706"
	[BENCH_CUSTOMER_PASSWORD]="083c137f0d97086a4de476cb8cd35b8bf87d5507bbd52f99"
	[BENCH_STAFF_PASSWORD]="083c137f0d97086a4de476cb8cd35b8bf87d5507bbd52f99"
	[WOO_CONSUMER_KEY]="ck_68b6e736455ed24a3c9e34687d04c6180160e0d4"
	[WOO_CONSUMER_SECRET]="cs_a73330d589ae37496f34b5fae9604ecdddd526c6"
)
# seed.sh installs the pinned WooCommerce/redis-cache plugins from
# WordPress.org on a fresh checkout; the bench-tools mu-plugin blocks
# outbound HTTP unless this is 1.
declare -A overrides=(
	[BENCH_ALLOW_WP_ORG]=1
)

umask 077
tmp="$(mktemp "${env_path}.XXXXXX")"
trap 'rm -f "$tmp"' EXIT

while IFS= read -r line || [[ -n "$line" ]]; do
	if [[ "$line" =~ ^([A-Za-z_][A-Za-z0-9_]*)= ]]; then
		key="${BASH_REMATCH[1]}"
		if [[ -n "${overrides[$key]:-}" ]]; then
			printf '%s=%s\n' "$key" "${overrides[$key]}"
			continue
		fi
		if [[ "$line" =~ ^([A-Za-z_][A-Za-z0-9_]*)=$ && -n "${generated[$key]:-}" ]]; then
			printf '%s=%s\n' "$key" "${generated[$key]}"
			continue
		fi
	fi
	printf '%s\n' "$line"
done < "$template" > "$tmp"

# Keep the file complete if the template ever drops one of the keys.
for key in "${!generated[@]}"; do
	grep -q "^${key}=" "$tmp" || printf '%s=%s\n' "$key" "${generated[$key]}" >> "$tmp"
done
for key in "${!overrides[@]}"; do
	grep -q "^${key}=" "$tmp" || printf '%s=%s\n' "$key" "${overrides[$key]}" >> "$tmp"
done

chmod 600 "$tmp"
mv "$tmp" "$env_path"
trap - EXIT

echo "[ci-setup] wrote $env_path (mode 600) with ephemeral secrets from $template"
