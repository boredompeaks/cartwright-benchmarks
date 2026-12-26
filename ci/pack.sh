#!/usr/bin/env bash
# pack.sh ENGINE: out/images.tar.zst (the exact images) and out/state.enc (snapshot and secrets, encrypted: the repo is public).
set -euo pipefail
E=$1; export ROOT=$(cd "$(dirname "$0")/.." && pwd) E TOPOLOGY=local SUT_CGROUP= D=$(mktemp -d)
export DATASET=$ROOT/dataset/.generated/canonical.json
[ -n "${SEED_KEY:-}" ] || { echo "SEED_KEY is not set" >&2; exit 1; }
[ -s "$ROOT/engines/$E/.state/snapshot/meta.json" ] || { echo "no snapshot; nothing to pack"; exit 0; }
. "$ROOT/scripts/topology.sh"; . "$ROOT/engines/$E/hooks.sh"
mapfile -t images < <(provenance | python3 -c 'import json,sys;print("\n".join(json.load(sys.stdin)["images"]))')
[ "$E" = cartwright ] && images+=("$CW_BASE")
mkdir -p "$ROOT/out"; cd "$ROOT"
docker save "${images[@]}" | zstd -T0 -q -o out/images.tar.zst
sudo tar -c --exclude="engines/$E/.state/src" "engines/$E/.state" dataset/.generated \
  | openssl enc -aes-256-ctr -pbkdf2 -pass env:SEED_KEY > out/state.enc
ls -lh out
