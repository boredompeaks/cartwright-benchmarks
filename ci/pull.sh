#!/usr/bin/env bash
# pull.sh USER@HOST ENGINE [REPO_DIR_ON_HOST]: run from your machine. The host downloads the artifact straight from
# GitHub through a short-lived signed URL, so no GitHub token is ever put on it.
set -euo pipefail
HOST=$1 E=$2 DIR=${3:-commerce-loadbench}; R=boredompeaks/cartwright-benchmarks
KEY=${SEED_KEY_FILE:-$HOME/.config/joy/seed_key}
id=$(gh api "repos/$R/actions/artifacts?name=seed-$E&per_page=1" --jq '.artifacts[0].id')
[ -n "$id" ] && [ "$id" != null ] || { echo "no artifact for $E" >&2; exit 1; }
url=$(curl -sS -o /dev/null -w '%{redirect_url}' -H @<(printf 'Authorization: Bearer %s' "$(gh auth token)") \
  "https://api.github.com/repos/$R/actions/artifacts/$id/zip")
[ -n "$url" ] || { echo "no download URL" >&2; exit 1; }
# first line of stdin is the URL, second the key: neither appears in the host's process list
printf '%s\n%s\n' "$url" "$(cat "$KEY")" | ssh "$HOST" "set -euo pipefail; read -r url; read -r SEED_KEY; export SEED_KEY
  mkdir -p $DIR/.pull && cd $DIR && printf 'url = \"%s\"\n' \"\$url\" | curl -sSfL -K - -o .pull/a.zip
  unzip -oq .pull/a.zip -d .pull && zstd -dcq .pull/images.tar.zst | docker load -q
  openssl enc -d -aes-256-ctr -pbkdf2 -pass env:SEED_KEY < .pull/state.enc | tar -x && rm -rf .pull"
