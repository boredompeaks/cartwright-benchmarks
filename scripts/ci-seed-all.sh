#!/usr/bin/env bash
# Dispatch every per-engine seed workflow in parallel.
# Usage: scripts/ci-seed-all.sh [engine ...]
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
ENGINES=("$@")
if [ "${#ENGINES[@]}" -eq 0 ]; then
  ENGINES=(cartwright saleor medusa vendure evershop woocommerce)
fi
for engine in "${ENGINES[@]}"; do
  wf="seed-${engine}.yml"
  if [ ! -f ".github/workflows/${wf}" ]; then
    echo "skip ${engine}: .github/workflows/${wf} missing" >&2
    continue
  fi
  echo "dispatch ${wf}"
  gh workflow run "${wf}" --ref "$(git rev-parse --abbrev-ref HEAD)"
done
echo "dispatched ${#ENGINES[@]} seed workflow(s); check with: gh run list --limit 20"
