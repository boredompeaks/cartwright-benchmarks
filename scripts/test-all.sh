#!/usr/bin/env bash
# Rolling static/unit test suite. No Docker stacks, no load, no cgroups.
# Usage: scripts/test-all.sh [--quiet]
set -uo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
fail=0
run() {
  local name="$1"; shift
  echo "== ${name} =="
  if "$@"; then echo "PASS ${name}"; else echo "FAIL ${name}"; fail=1; fi
}
run harness bash -c 'cd harness && node --test test/*.test.js >/tmp/opencode/test-harness.log 2>&1; rc=$?; tail -6 /tmp/opencode/test-harness.log; exit $rc'
run runner bash -c 'cd runner && node --test test/*.test.js >/tmp/opencode/test-runner.log 2>&1; rc=$?; tail -6 /tmp/opencode/test-runner.log; exit $rc'
for e in cartwright saleor medusa woocommerce vendure evershop; do
  run "adapter-${e}" bash -c "cd adapters/${e} && node --test *.test.js >/tmp/opencode/test-${e}.log 2>&1; rc=\$?; tail -6 /tmp/opencode/test-${e}.log; exit \$rc"
done
run dataset python3 -m unittest discover -s dataset/tests
run report python3 scripts/test_report.py
run gateway npm test --prefix mock-gateway
run validate make validate
exit "$fail"
