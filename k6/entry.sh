#!/usr/bin/env bash
# entry.sh SUITE ENGINE_K6_PATH > entry.js   (k6 needs static imports; this ties a suite to an adapter)
set -euo pipefail
suite=$1 adapter=$2 lib=$(cd "$(dirname "$0")" && pwd)
cat <<JS
import A from '${adapter}';
import { suite } from '${lib}/${suite}.js';
const s = suite(A);
export const options = s.options;
export function setup() { return s.setup ? s.setup() : {}; }
$(for f in browse cart checkout auth webhook fuzz admin last_units single_use_coupon double_submit double_capture restock_vs_buy; do echo "export function $f(d) { if (s.$f) return s.$f(d); }"; done)
export default function (d) { if (s.default) return s.default(d); }
export function handleSummary(d) { return s.handleSummary ? s.handleSummary(d) : { stdout: '' }; }
JS
