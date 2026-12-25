#!/usr/bin/env bash
# End-to-end self-test on the fake engine. Proves the whole pipeline and that planted defects are caught.
# ~12 minutes. Exits non-zero on any failed expectation.
set -uo pipefail
ROOT=$(cd "$(dirname "$0")/.." && pwd); OUT=${OUT:-/tmp/cwb-e2e-$$}; mkdir -p "$OUT"
export TOPOLOGY=local IDLE_S=2 COOLDOWN_S=10 RESULTS=$OUT
unset DATASET SCALE   # the fake engine restores the full canonical dataset; a smoke-scale DATASET left in the shell would fail its count check
fail=0
expect() { local d=$1 py=$2 msg=$3; if python3 -c "import json,sys;m=json.load(open('$d/metrics.json'));sys.exit(0 if ($py) else 1)"; then echo "PASS $msg"; else echo "FAIL $msg ($d)"; fail=1; fi; }
last() { ls -d "$OUT"/_fake-*"$1"* | tail -1; }

# calibrate first, as make bench does: an uncalibrated run measures requests per iteration, then the measured run uses them
rm -f "$ROOT/engines/_fake/calibration.json"
LADDER=20,40 PLATEAU_S=30 WARMUP_S=10 RUN_ID=e2e-calib bash "$ROOT/scripts/run.sh" _fake a knee 0 funnel >/dev/null 2>&1
python3 "$ROOT/scripts/calibrate.py" "$OUT/e2e-calib" _fake >/dev/null && echo "PASS calibration written" || { echo "FAIL calibration"; fail=1; }
LADDER=20,40 PLATEAU_S=30 WARMUP_S=10 RUN_ID=e2e-funnel bash "$ROOT/scripts/run.sh" _fake a knee 1 funnel >/dev/null 2>&1
D=$OUT/e2e-funnel
expect "$D" "m['valid']" "clean funnel run is valid"
expect "$D" "all(s['aggregate']['n'] > 0 for s in m['stages'])" "every plateau has traffic"
# A 20 s step holds about 35 cart journeys, so one bucket's share has a sampling SD of 3-4 points: a fixed 2-point check
# here can fail with nothing wrong (3.9 points on a valid Dec 25 run). Check the bench's own noise-aware mix gate, plus a coarse bound
# that a broken mix (a bucket missing or doubled) cannot pass.
expect "$D" "not any('mix' in r for r in m.get('invalid_reasons', [])) and m['stages'][-1]['mix_max_dev_pp'] < 8" "realized mix passes the mix gate"
expect "$D" "all(v == 0 for k, v in m['invariants'].items() if k not in ('orders_total','orders_paid'))" "invariants clean"
expect "$D" "m['window']['paid_orders'] > 0" "orders were placed and paid"
expect "$D" "'webhook' in m['stages'][0]['by_cls'] and m['stages'][0]['by_cls']['webhook']['n'] > 0" "webhooks delivered and measured"

RUN_ID=e2e-contract bash "$ROOT/scripts/run.sh" _fake a knee 0 contract >/dev/null 2>&1
grep -q '^0$' "$OUT/e2e-contract/k6_exit" && echo "PASS reference adapter passes the contract" || { echo "FAIL contract ($OUT/e2e-contract/logs/k6.log)"; fail=1; }

RACE_GAP_S=45 RUN_ID=e2e-races bash "$ROOT/scripts/run.sh" _fake a knee 1 races >/dev/null 2>&1
D=$OUT/e2e-races
expect "$D" "m['races'].get('last_units:won') == 5" "last units: exactly 5 winners for 5 units"
expect "$D" "m['races'].get('single_use_coupon:won', 0) <= 1" "single-use coupon used at most once"
expect "$D" "m['invariants']['duplicate_orders_per_cart'] == 0 and m['invariants']['duplicate_captures'] == 0" "no double orders or captures"
expect "$D" "m['races'].get('restock_vs_buy:restocked') == 1 and 5 <= m['races'].get('restock_vs_buy:won', 0) <= 15" "restock during a buy wave: sales within initial + restock"
expect "$D" "m['invariants']['negative_stock_rows'] == 0 and m['invariants']['ledger_mismatch_rows'] == 0" "stock ledger holds with an admin restock in the middle"

FAKE_BUGS=oversell,coupon,double_capture RACE_GAP_S=45 RUN_ID=e2e-bugs bash "$ROOT/scripts/run.sh" _fake a knee 1 races >/dev/null 2>&1
D=$OUT/e2e-bugs
expect "$D" "m['invariants']['oversold_units'] > 0 and m['invariants']['negative_stock_rows'] > 0" "planted oversell is caught"
expect "$D" "m['invariants']['coupon_overburns'] > 0" "planted coupon over-burn is caught"
expect "$D" "m['invariants']['duplicate_captures'] > 0" "planted double capture is caught"

FAKE_BUGS=leak BUCKETS=fuzz,checkout LADDER=20 PLATEAU_S=40 WARMUP_S=5 RUN_ID=e2e-leak bash "$ROOT/scripts/run.sh" _fake a knee 1 funnel >/dev/null 2>&1
expect "$OUT/e2e-leak" "m['stages'][0]['by_cls']['fuzzer']['leak'] > 0" "planted 5xx/stack-trace leak on bad input is caught"

python3 "$ROOT/scripts/report.py" aggregate "$OUT" "$OUT/_report" >/dev/null && [ -s "$OUT/_report/REPORT.md" ] && echo "PASS aggregate report renders" || { echo "FAIL aggregate"; fail=1; }
echo "results in $OUT"; exit $fail
