#!/usr/bin/env bash
# Enrich fixtures/handles.json with the identity pools, the product pool and
# the cart address.
#
# The snapshot already contains the seeded product/customer/admin rows, so this
# script only READS them: it never creates a product or user and never touches
# media. Run it after seed.sh or after reset.sh has restored the snapshot (both
# call it).
#
# Output shape (harness/src/handles.js):
#   {version, platform, handles, productPool:[{id,slug}],
#    customerPool:[{email,id}], staffPool:[]}
#
# The serialized manifest must stay under BENCH_HANDLE_MANIFEST_MAX_BYTES
# (128 KiB, the exec limit shared with BENCH_HANDLES_JSON). The product pool is
# filled first; the customer pool is reduced to fit.
#
# staffPool is intentionally empty in the harness shape: Medusa admin auth is
# email+password with no TOTP provider in this stack, so the Cartwright shape
# {username,totpSecret} cannot be represented honestly. The seeded 64
# staff identities are published as staffIdentities evidence; the harness
# validator's mandatory TOTP secret is a declared limitation (admin-auth and
# the staff pool are excluded from comparative scoring until the harness
# accepts an optional TOTP field).
set -euo pipefail

ADAPTER_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ADAPTER_DIR"

if [[ -f .env ]]; then
  set -a
  # shellcheck disable=SC1091
  . ./.env
  set +a
fi

: "${POSTGRES_USER:=medusa}"
: "${POSTGRES_DB:=medusa}"
: "${BENCH_PRODUCT_POOL_SIZE:=1000}"
: "${BENCH_CUSTOMER_POOL_SIZE:=512}"
: "${BENCH_STAFF_POOL_SIZE:=64}"
: "${BENCH_HANDLE_MANIFEST_MAX_BYTES:=131072}"

HANDLES_FILE="fixtures/handles.json"

if ! docker compose ps --status running --services | grep -qx 'postgres'; then
  echo "handles.sh: postgres is not running; cannot derive the pools" >&2
  exit 2
fi

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

if [[ ! -f "$HANDLES_FILE" ]]; then
  if [[ -f fixtures/.seed.json ]]; then
    echo "handles.sh: deriving base handles from fixtures/.seed.json" >&2
    node -e '
      const fs = require("fs");
      const seed = JSON.parse(fs.readFileSync("fixtures/.seed.json", "utf8"));
      if (!seed.handles) process.exit(1);
      fs.writeFileSync("fixtures/handles.json", JSON.stringify({ version: 1, platform: "medusa", handles: seed.handles }, null, 2) + "\n", { mode: 0o600 });
    '
  else
    # A restored snapshot has every seeded row but not fixtures/.seed.json
    # (that file belongs to the seed run and is not part of the snapshot).
    # Reconstruct the base handles from the database instead of demanding a
    # re-seed, so reset.sh works on a fresh checkout.
    echo "handles.sh: reconstructing base handles from the restored database" >&2
    canonical_email="${BENCH_CUSTOMER_HANDLE_EMAIL:-bench-customer-00001@example.invalid}"
    address_id="$(
      docker compose exec -T postgres psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -tAc \
        "SELECT a.id FROM customer c JOIN customer_address a ON a.customer_id = c.id
         WHERE c.deleted_at IS NULL AND a.deleted_at IS NULL AND c.email = '${canonical_email}'
         ORDER BY a.created_at LIMIT 1" | tr -d '[:space:]'
    )"
    if [[ -z "$address_id" ]]; then
      address_id="$(
        docker compose exec -T postgres psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -tAc \
          "SELECT a.id FROM customer c JOIN customer_address a ON a.customer_id = c.id
           WHERE c.deleted_at IS NULL AND a.deleted_at IS NULL AND c.has_account IS NOT FALSE
           ORDER BY c.email, a.created_at LIMIT 1" | tr -d '[:space:]'
      )"
    fi
    {
      docker compose exec -T postgres psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -At -F $'\t' -c \
        "SELECT 'product', id, handle FROM product WHERE deleted_at IS NULL AND handle = 'bench-product-00001' LIMIT 1"
      docker compose exec -T postgres psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -At -F $'\t' -c \
        "SELECT 'order', id, display_id FROM \"order\" ORDER BY created_at LIMIT 1"
      docker compose exec -T postgres psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -At -F $'\t' -c \
        "SELECT 'shipping', id, name FROM shipping_option WHERE deleted_at IS NULL AND name = 'Bench Standard' LIMIT 1"
      if [[ -n "$address_id" ]]; then printf 'address\t%s\n' "$address_id"; fi
    } > "$work/base-rows.tsv"
    if ! BASE_ROWS_FILE="$work/base-rows.tsv" node "$ADAPTER_DIR/fixtures/handles-build.js" base > "$HANDLES_FILE"; then
      rm -f "$HANDLES_FILE"
      echo "handles.sh: could not reconstruct the base handles from the restored database" >&2
      exit 2
    fi
    chmod 600 "$HANDLES_FILE"
  fi
fi
if [[ ! -f "$HANDLES_FILE" ]]; then
  echo "handles.sh: could not derive fixtures/handles.json from the seed result or the database" >&2
  exit 2
fi

# One row per login-capable customer. The pool is assigned one identity per VU
# (harness/src/session.js), so duplicates would make two VUs share account state.
docker compose exec -T postgres psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -At -F $'\t' -c \
  "SELECT id, email FROM customer
   WHERE deleted_at IS NULL AND email IS NOT NULL AND has_account IS NOT FALSE
   ORDER BY email
   LIMIT ${BENCH_CUSTOMER_POOL_SIZE}" > "$work/customers.tsv"

# The existing seeded catalogue, never a new product. `id` is what the Medusa
# adapter addresses; the handle travels as descriptive `slug`.
docker compose exec -T postgres psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -At -F $'\t' -c \
  "SELECT id, handle FROM product
   WHERE deleted_at IS NULL
   ORDER BY handle
   LIMIT ${BENCH_PRODUCT_POOL_SIZE}" > "$work/products.tsv"

# The cart address handle must resolve to a full address object: guest checkout
# has no customer session to read addresses from.
address_handle="$(node -e 'const m=require("./fixtures/handles.json"); const a=(m.handles||{}).address; process.stdout.write(String((a&&(a.handle||a.id))||""))')"
: > "$work/address.tsv"
if [[ -n "$address_handle" ]]; then
  # psql only expands :'var' for input read from stdin or a script, not for -c.
  # Feed the query through a heredoc so -v addr=... is actually substituted.
  docker compose exec -T postgres psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -At -F $'\t' \
    -v addr="$address_handle" -v ON_ERROR_STOP=1 > "$work/address.tsv" <<'SQL'
SELECT company, first_name, last_name, address_1, address_2, city, country_code, province, postal_code, phone
FROM customer_address WHERE id = :'addr' AND deleted_at IS NULL LIMIT 1;
SQL
fi

# Seeded per-VU staff identities (email + shared staff password in env). They
# are evidence for the staff pool; staffPool itself stays [] because Medusa has
# no TOTP and the harness validator requires a totpSecret per entry.
docker compose exec -T postgres psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -At -F $'\t' -c \
  "SELECT email FROM \"user\"
   WHERE deleted_at IS NULL AND email LIKE 'bench-staff-%'
   ORDER BY email
   LIMIT ${BENCH_STAFF_POOL_SIZE}" > "$work/staff.tsv"

HANDLES_FILE="$HANDLES_FILE" \
CUSTOMERS_FILE="$work/customers.tsv" \
PRODUCTS_FILE="$work/products.tsv" \
ADDRESS_FILE="$work/address.tsv" \
STAFF_FILE="$work/staff.tsv" \
  node "$ADAPTER_DIR/fixtures/handles-build.js"
