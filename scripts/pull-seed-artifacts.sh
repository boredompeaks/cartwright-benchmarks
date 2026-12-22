#!/usr/bin/env bash
# Download the latest successful seed snapshot artifact for each engine.
# Usage: scripts/pull-seed-artifacts.sh [engine ...]
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
ENGINES=("$@")
if [ "${#ENGINES[@]}" -eq 0 ]; then
  ENGINES=(cartwright saleor medusa vendure evershop woocommerce)
fi
for engine in "${ENGINES[@]}"; do
  wf="seed-${engine}.yml"
  run_id="$(gh run list --workflow "${wf}" --status success --limit 1 --json databaseId --jq '.[0].databaseId // empty')"
  if [ -z "${run_id}" ]; then
    echo "skip ${engine}: no successful run for ${wf}" >&2
    continue
  fi
  dest="adapters/${engine}/fixtures/.snapshot-ci"
  rm -rf "${dest}"
  mkdir -p "${dest}"
  echo "download ${engine} snapshot from run ${run_id}"
  gh run download "${run_id}" -n "${engine}-seed-snapshot" -D "${dest}"
  echo "  -> ${dest}"
done
