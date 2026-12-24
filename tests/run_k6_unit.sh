#!/usr/bin/env bash
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/.." && pwd); T=$(mktemp -d)
python3 -c "import yaml,json;json.dump(yaml.safe_load(open('$ROOT/bench.yaml')),open('$T/bench.json','w'))"
python3 "$ROOT/scripts/handles.py" identity "$ROOT/dataset/.generated/canonical.json" > "$T/handles.json"
docker run --rm -u 0 -v "$ROOT:/bench:ro" -v "$T:/t:ro" -e BENCH_JSON=/t/bench.json -e HANDLES=/t/handles.json -e K6_NO_USAGE_REPORT=true grafana/k6:latest run --quiet /bench/tests/k6_unit.js 2>&1 | grep -E "✓|✗|checks|ERRO" ; rm -rf "$T"
