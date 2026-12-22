#!/usr/bin/env bash
# Idempotent dataset load for the canonical dataset (dataset.yaml).
#
# Prerequisites: the stack is up (docker compose up -d) and .env is filled.
# Steps:
#   1. apply migrations
#   2. ensure the benchmark admin account
#   3. seed the dataset through the Admin GraphQL API (adapter.js seed)
#   4. assign the benchmark password to seeded customers (Django shell: the
#      Admin GraphQL API has no password field)
#
# The seed is idempotent by natural keys (product slug, customer email,
# shipping method name, voucher code) and records a dataset hash in channel
# metadata. Run fixtures/snapshot.sh afterwards to freeze the seed state.
SCRIPT_NAME=seed
# shellcheck source=./common.sh
. "$(dirname "${BASH_SOURCE[0]}")/common.sh"

# A verified snapshot exists: seeding re-uploads up to 2k product images
# (hours of work) and would diverge from the frozen, checksummed state. Use
# fixtures/reset.sh instead. BENCH_FORCE_SEED=1 is the explicit override for
# the one case that needs it: rebuilding the snapshot after a dataset change.
SNAPSHOT="$(snapshot_dir)"
if [ -f "$SNAPSHOT/saleor.dump" ] && [ "${BENCH_FORCE_SEED:-0}" != "1" ]; then
  die "a snapshot already exists at $SNAPSHOT; use fixtures/reset.sh (restore) instead of seeding. Set BENCH_FORCE_SEED=1 only to rebuild it."
fi

require_var SALEOR_API_URL
require_var SALEOR_ADMIN_EMAIL
require_var SALEOR_ADMIN_PASSWORD
require_var SALEOR_CUSTOMER_PASSWORD
require_cmd node

log "applying migrations"
compose exec -T api python3 manage.py migrate --noinput

# Readiness probe only (not a benchmark operation): wait until the API answers
# a trivial GraphQL query before running the dataset seed.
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

log "ensuring admin account $SALEOR_ADMIN_EMAIL"
compose exec -T \
  -e SALEOR_ADMIN_EMAIL \
  -e SALEOR_ADMIN_PASSWORD \
  api python3 manage.py shell -c '
import os
from django.apps import apps
from django.contrib.auth import get_user_model
User = get_user_model()
email = os.environ["SALEOR_ADMIN_EMAIL"]
user, created = User.objects.get_or_create(email=email)
user.is_staff = True
user.is_superuser = True
user.is_active = True
user.is_confirmed = True
user.set_password(os.environ["SALEOR_ADMIN_PASSWORD"])
user.save()
# The admin API filters orders by the channels a user can reach through its
# groups. A group without channel restriction grants every channel.
Group = apps.get_model("account", "Group")
group, _ = Group.objects.get_or_create(name="Bench Admin")
if group.restricted_access_to_channels:
    group.restricted_access_to_channels = False
    group.save()
user.groups.add(group)
state = "created" if created else "updated"
print(f"admin {email} {state}")
'

log "seeding dataset"
node "$ADAPTER_DIR/adapter.js" dataset
node "$ADAPTER_DIR/adapter.js" seed

log "writing the handle manifest from the seeded database"
"$FIXTURES_DIR/handles.sh"

log "creating the canonical per-VU staff identity pool"
compose exec -T \
  -e SALEOR_ADMIN_PASSWORD \
  -e SALEOR_STAFF_PASSWORD \
  -e BENCH_STAFF_POOL_SIZE \
  api python3 manage.py shell -c '
import os
from django.apps import apps
from django.contrib.auth import get_user_model
User = get_user_model()
Group = apps.get_model("account", "Group")
group, _ = Group.objects.get_or_create(name="Bench Admin")
if group.restricted_access_to_channels:
    group.restricted_access_to_channels = False
    group.save()
password = os.environ.get("SALEOR_STAFF_PASSWORD") or os.environ["SALEOR_ADMIN_PASSWORD"]
count = int(os.environ.get("BENCH_STAFF_POOL_SIZE") or 64)
created = updated = 0
for index in range(count):
    email = f"bench-staff-{index + 1:04d}@example.invalid"
    user, was_created = User.objects.get_or_create(email=email)
    user.is_staff = True
    user.is_active = True
    user.is_confirmed = True
    user.set_password(password)
    user.save()
    user.groups.add(group)
    if was_created:
        created += 1
    else:
        updated += 1
print(f"staff identities {count}: {created} created, {updated} updated")
# No TOTP/2FA in Saleor 3.23; the identities are per-VU email+password staff
# accounts. The harness staffPool TOTP field is a declared limitation.
'

log "assigning benchmark password to seeded customers"
compose exec -T \
  -e SALEOR_CUSTOMER_PASSWORD \
  -e SALEOR_CUSTOMER_POOL_SIZE \
  -e BENCH_CUSTOMER_POOL_SIZE \
  -e BENCH_CUSTOMER_COUNT \
  api python3 manage.py shell -c '
import os
from django.contrib.auth import get_user_model
from django.contrib.auth.hashers import make_password
User = get_user_model()
password = os.environ["SALEOR_CUSTOMER_PASSWORD"]
updated = User.objects.filter(email__startswith="bench-customer-").update(password=make_password(password), is_confirmed=True, is_active=True)
print(f"updated {updated} customer passwords")
# The harness assigns one customer per VU from the handle manifest; fewer
# accounts than the pool would either starve VUs or force identity reuse.
requested = int(os.environ.get("SALEOR_CUSTOMER_POOL_SIZE") or os.environ.get("BENCH_CUSTOMER_POOL_SIZE") or 512)
customers = int(os.environ.get("BENCH_CUSTOMER_COUNT") or 5000)
pool = min(requested, customers)
if updated < pool:
    raise SystemExit(f"only {updated} bench-customer-* accounts updated; the per-VU customer pool needs at least {pool}")
'

log "seed complete - run fixtures/snapshot.sh to freeze this state"
