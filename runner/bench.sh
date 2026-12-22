#!/usr/bin/env bash
# bench.sh - sequential stack orchestration and tooling entry point.
#
# One platform stack at a time, always behind the shared Nginx overlay and
# inside the SUT parent cgroup. Refuses to deploy while another bench stack
# or a k6 process is running.
#
# Usage:
#   bench.sh up <platform> [--profile oob|tuned|capacity] [--no-build] [--dry-run]
#   bench.sh down <platform> [--dry-run]
#   bench.sh status [platform]
#   bench.sh dataset <platform> <seed|snapshot|reset> [--dry-run]
#   bench.sh plan [plan.js options]
#   bench.sh run --plan FILE [--k6-script FILE] [--label LABEL] [--dry-run]
#   bench.sh collect <collect.js subcommand...>
#   bench.sh manifest <manifest.js options...>
#   bench.sh verdict <verdict.js subcommand...>
#   bench.sh report <report.js options...>
#
# Nothing here is executed by the authoring task: this is tooling only.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=./lib/common.sh
# shellcheck disable=SC1091
. "$SCRIPT_DIR/lib/common.sh"
# shellcheck source=./lib/compose.sh
# shellcheck disable=SC1091
. "$SCRIPT_DIR/lib/compose.sh"

STATE_FILE="$STATE_DIR/current.env"

# Gunicorn sizing is compose-time environment, not k6 environment. Capture the
# operator's values before adapter .env files are sourced so the host value
# wins; unset keeps the adapter compose defaults (3 workers x 4 threads).
HOST_GUNICORN_WORKERS="${GUNICORN_WORKERS:-}"
HOST_GUNICORN_THREADS="${GUNICORN_THREADS:-}"

# Exports the Gunicorn sizing for docker compose interpolation. Called after
# load_adapter_env so an adapter .env cannot silently override a sweep cell.
export_gunicorn_env() {
  export GUNICORN_WORKERS="${HOST_GUNICORN_WORKERS:-3}"
  export GUNICORN_THREADS="${HOST_GUNICORN_THREADS:-4}"
}

# Optional operator compose overlay, layered after the adapter profile and the
# shared Nginx overlay. The Gunicorn sweep uses it to make GUNICORN_* win even
# when compose.tuned.yml pins literal values. Colon-separated paths.
apply_extra_compose() {
  local extra="${BENCH_EXTRA_COMPOSE_FILE:-}" file
  local -a files=()
  [[ -n "$extra" ]] || return 0
  IFS=':' read -r -a files <<< "$extra"
  for file in "${files[@]}"; do
    [[ -n "$file" ]] || continue
    [[ -f "$file" ]] || die "BENCH_EXTRA_COMPOSE_FILE not found: $file"
    COMPOSE_CMD+=(-f "$file")
  done
}

# --------------------------------------------------------------------------
# run status.json lifecycle
# --------------------------------------------------------------------------
# Every actual run directory gets a status.json: state is one of
# complete|invalid|aborted|smoke|diagnostic with reasons[], checks{} and
# errors[] (message + stack/reason). A placeholder invalid status is written
# the moment a run directory is created, so a crashed driver can never leave
# an empty or failed run without a status. The final write happens after all
# collectors and the chaos/driver/load-delivery checks.
STATUS_CHECKS_JSON='{}'
STATUS_REASONS=()
STATUS_ERRORS=()
STATUS_RUN_JSON='{}'
STATUS_FAILED=0
STATUS_ACTIVE_DIR=""
STATUS_FINAL=0
STATUS_EXTRA_JSON='{}'
ACTIVE_STEP_INDEX=""
SAMPLER_PID=""
SAMPLER_START_EPOCH=""
SAMPLER_STOP_EPOCH=""

status_reset_accumulators() {
  STATUS_CHECKS_JSON='{}'
  STATUS_REASONS=()
  STATUS_ERRORS=()
  STATUS_RUN_JSON='{}'
  STATUS_FAILED=0
  STATUS_EXTRA_JSON='{}'
}

add_status_check() {
  local name=$1 ok=$2 detail=${3:-}
  local flag=false
  if [[ "$ok" == "1" || "$ok" == "true" ]]; then flag=true; fi
  if [[ "$flag" != "true" ]]; then STATUS_FAILED=1; fi
  STATUS_CHECKS_JSON="$(jq -c --arg n "$name" --argjson ok "$flag" --arg d "$detail" \
    '. + {($n): {ok: $ok, detail: $d}}' <<<"$STATUS_CHECKS_JSON")"
}

# Non-fatal warning check (schema status "warn"). Never clears or sets
# STATUS_FAILED; warnings are explicit caveats, not passes.
add_status_warn() {
  local name=$1 detail=${2:-}
  STATUS_CHECKS_JSON="$(jq -c --arg n "$name" --arg d "$detail" \
    '. + {($n): {ok: true, status: "warn", detail: $d}}' <<<"$STATUS_CHECKS_JSON")"
}

add_status_reason() {
  local text
  text="$(printf '%s' "$1" | tr '\r\n' '  ' | cut -c1-2000)"
  [[ -n "$text" ]] && STATUS_REASONS+=("$text")
}

add_status_error() {
  local code=$1 message=$2 stack=${3:-}
  local msg stackval
  msg="$(printf '%s' "$message" | cut -c1-4000)"
  stackval="$(printf '%s' "$stack" | cut -c1-8000)"
  STATUS_ERRORS+=("$(jq -cn --arg c "$code" --arg m "$msg" --arg s "$stackval" \
    '{code: $c, message: $m, stack: (if $s == "" then null else $s end)}')")
}

status_lists_json() {
  local kind=$1 item json='[]'
  if [[ "$kind" == "reasons" ]]; then
    for item in "${STATUS_REASONS[@]:-}"; do
      [[ -n "$item" ]] && json="$(jq -c --arg v "$item" '. + [$v]' <<<"$json")"
    done
  else
    for item in "${STATUS_ERRORS[@]:-}"; do
      [[ -n "$item" ]] && json="$(jq -c --argjson v "$item" '. + [$v]' <<<"$json")"
    done
  fi
  printf '%s' "$json"
}

write_run_status() {
  local state=$1 run_dir=$2 extra=${3:-} mode=${4:-}
  [[ -n "$extra" ]] || extra='{}'
  local reasons_json errors_json spec reset_flag=()
  [[ "$mode" == "reset" ]] && reset_flag=(--reset)
  reasons_json="$(status_lists_json reasons)"
  errors_json="$(status_lists_json errors)"
  spec="$run_dir/.status-spec.json"
  if jq -cn \
    --arg state "$state" \
    --argjson checks "$STATUS_CHECKS_JSON" \
    --argjson reasons "$reasons_json" \
    --argjson errors "$errors_json" \
    --argjson run "$STATUS_RUN_JSON" \
    --argjson extra "$extra" \
    '{state: $state, reasons: $reasons, checks: $checks, errors: $errors, run: $run} + $extra' > "$spec"; then
    if ! node "$SCRIPT_DIR/manifest.js" status --run-dir "$run_dir" --spec "$spec" "${reset_flag[@]}"; then
      warn "manifest.js status failed; writing minimal schema-valid status.json"
      jq '{schema: "commerce-bench/status/1", run_id: $run_id, state: .state,
        reason: ((.reasons // [])[0] // null), reasons: (.reasons // []),
        platform: (.run.platform // "unknown"),
        profile: (.run.deployment_profile // .run.profile // "oob"),
        run_profile: (.run.run_profile // null), phase: (.run.phase // "unknown"),
        generated_at: (now | todate), no_workload: false, quality_issues: [],
        checks: ((.checks // {}) | to_entries | map({name: .key,
          status: (if .value.ok then "pass" else "fail" end),
          detail: (.value.detail // null),
          reason: (if .value.ok then null else (.value.detail // "failed") end)})),
        errors: (.errors // []),
        run: (.run // null)}
        + (del(.state, .reasons, .checks, .errors, .run))' \
        --arg run_id "$(basename "$run_dir")" "$spec" > "$run_dir/status.json" || true
    fi
    rm -f "$spec"
  else
    warn "could not build status spec"
  fi
}

# verdict.json and status.json must never disagree: after the driver writes a
# status, copy that single status document into verdict.json.status when a
# verdict exists.
sync_verdict_status() {
  local run_dir=$1
  [[ -s "$run_dir/verdict.json" && -s "$run_dir/status.json" ]] || return 0
  local tmp
  tmp="$(mktemp)"
  if jq --slurpfile s "$run_dir/status.json" '.status = $s[0]' "$run_dir/verdict.json" > "$tmp" 2>/dev/null; then
    mv "$tmp" "$run_dir/verdict.json"
  else
    rm -f "$tmp"
    warn "could not sync verdict.json.status with status.json"
  fi
}

fail_active_run() {
  local code=$1 message=$2 stack=${3:-}
  add_status_error "$code" "$message" "$stack"
  add_status_reason "$message"
  if [[ -n "${STATUS_ACTIVE_DIR:-}" && "${STATUS_FINAL:-0}" != "1" ]]; then
    write_run_status invalid "$STATUS_ACTIVE_DIR" "${STATUS_EXTRA_JSON:-{\}}" || true
    STATUS_FINAL=1
  fi
  cleanup_run_runtime || true
  die "$message"
}

on_driver_exit() {
  local rc=$?
  if [[ -n "${STATUS_ACTIVE_DIR:-}" && "${STATUS_FINAL:-0}" != "1" ]]; then
    add_status_error "driver_exit" \
      "bench.sh exited (code $rc) before the final status was written; last command: ${BASH_COMMAND:-unknown}" \
      "${BASH_COMMAND:-}"
    add_status_reason "driver exited unexpectedly before final status (exit $rc)"
    write_run_status invalid "$STATUS_ACTIVE_DIR" "${STATUS_EXTRA_JSON:-{\}}" || true
    STATUS_FINAL=1
  fi
  cleanup_run_runtime || true
}

on_driver_signal() {
  local sig=$1
  if [[ -n "${STATUS_ACTIVE_DIR:-}" && "${STATUS_FINAL:-0}" != "1" ]]; then
    add_status_error "aborted" "bench.sh interrupted by signal $sig during step ${ACTIVE_STEP_INDEX:-?}" "signal=$sig"
    add_status_reason "run aborted by signal $sig"
    write_run_status aborted "$STATUS_ACTIVE_DIR" "${STATUS_EXTRA_JSON:-{\}}" || true
    STATUS_FINAL=1
  fi
  cleanup_run_runtime || true
  exit "$sig"
}

resolve_run_kind() {
  local phase=$1 profile=$2 run_profile=$3 label=$4 explicit=${5:-}
  if [[ -n "$explicit" ]]; then
    printf '%s' "$explicit"
    return 0
  fi
  local haystack="${label:-} ${phase:-}"
  if [[ "${haystack,,}" == *smoke* ]]; then
    printf 'smoke'
  elif [[ "${haystack,,}" == *diag* || "${profile:-}" == "capacity" \
    || "${run_profile:-}" == "saturation" || "${run_profile:-}" == "capacity" ]]; then
    printf 'diagnostic'
  else
    printf 'complete'
  fi
}

# Adapter .env loading for a run step. Values are never printed. Operator
# values present before bench.sh started win over the adapter file; plan-derived
# knobs are applied afterwards and win over both. Keys loaded from a previous
# platform's file are cleared between steps so one adapter's environment can
# never leak into another platform's run or manifest.
declare -A ORIGINAL_KEY_PRESENT=()
declare -A ORIGINAL_KEY_VALUE=()
PREVIOUS_ADAPTER_KEYS=()

clear_adapter_env_for_run() {
  local key
  for key in "${PREVIOUS_ADAPTER_KEYS[@]:-}"; do
    [[ -n "$key" ]] || continue
    if [[ "${ORIGINAL_KEY_PRESENT[$key]:-0}" == "1" ]]; then
      export "$key=${ORIGINAL_KEY_VALUE[$key]}"
    else
      unset "$key" 2>/dev/null || true
    fi
  done
  PREVIOUS_ADAPTER_KEYS=()
}

load_adapter_env_for_run() {
  local platform=$1
  local env_file
  env_file="$(adapter_dir "$platform")/.env"
  local -a keys=()
  local key
  if [[ -f "$env_file" ]]; then
    while IFS= read -r key; do
      [[ -n "$key" ]] || continue
      keys+=("$key")
      if [[ -z "${ORIGINAL_KEY_PRESENT[$key]+x}" ]]; then
        if [[ -v "$key" ]]; then
          ORIGINAL_KEY_PRESENT["$key"]=1
          ORIGINAL_KEY_VALUE["$key"]="${!key}"
        else
          ORIGINAL_KEY_PRESENT["$key"]=0
        fi
      fi
    done < <(sed -nE 's/^[[:space:]]*(export[[:space:]]+)?([A-Za-z_][A-Za-z0-9_]*)=.*/\2/p' "$env_file")
    set -a
    # shellcheck disable=SC1090
    . "$env_file"
    set +a
    log "loaded adapter environment from adapters/$platform/.env (values not printed)"
  else
    warn "adapters/$platform/.env not found; relying on exported environment"
  fi
  # Operator-supplied values win over the adapter file.
  for key in "${keys[@]}"; do
    if [[ "${ORIGINAL_KEY_PRESENT[$key]:-0}" == "1" ]]; then
      export "$key=${ORIGINAL_KEY_VALUE[$key]}"
    fi
  done
  PREVIOUS_ADAPTER_KEYS=("${keys[@]}")
}

usage() {
  sed -n '2,22p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
}

write_state() {
  local platform=$1 profile=$2
  mkdir -p "$STATE_DIR"
  {
    printf 'platform=%s\n' "$platform"
    printf 'profile=%s\n' "$profile"
    printf 'project=bench-%s\n' "$platform"
    printf 'started_at=%s\n' "$(utc_now)"
  } > "$STATE_FILE"
}

read_state() {
  STATE_PLATFORM=""
  STATE_PROFILE=""
  if [[ -f "$STATE_FILE" ]]; then
    # shellcheck disable=SC1090
    . "$STATE_FILE"
    STATE_PLATFORM="${platform:-}"
    STATE_PROFILE="${profile:-}"
  fi
}

clear_state_if() {
  local platform=$1
  read_state
  if [[ "$STATE_PLATFORM" == "$platform" ]]; then
    rm -f "$STATE_FILE"
  fi
}

parse_common_flags() {
  PROFILE="oob"
  DRY_RUN=0
  NO_BUILD=0
  local args=()
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --profile) PROFILE="${2:?--profile needs oob, tuned or capacity}"; shift 2 ;;
      --no-build) NO_BUILD=1; shift ;;
      --dry-run) DRY_RUN=1; shift ;;
      *) args+=("$1"); shift ;;
    esac
  done
  case "$PROFILE" in oob|tuned|capacity) ;; *) die "invalid profile '$PROFILE' (oob|tuned|capacity)" ;; esac
  set -- "${args[@]}"
  if [[ $# -gt 0 ]]; then
    PLATFORM="$1"; shift
  fi
}

# --------------------------------------------------------------------------
# up / down / status
# --------------------------------------------------------------------------

cmd_up() {
  parse_common_flags "$@"
  [[ -n "${PLATFORM:-}" ]] || die "usage: bench.sh up <platform> [--profile oob|tuned|capacity]"
  require_adapter "$PLATFORM"
  load_adapter_env "$PLATFORM"
  export_gunicorn_env
  prepare_stack_env "$PLATFORM" "$PROFILE"
  build_compose_cmd "$PLATFORM" "$PROFILE"
  apply_extra_compose

  if [[ "$DRY_RUN" == "1" ]]; then
    local dry_build=(--build)
    [[ "$NO_BUILD" == "1" ]] && dry_build=()
    printf '[dry-run] GUNICORN_WORKERS=%s GUNICORN_THREADS=%s\n' "$GUNICORN_WORKERS" "$GUNICORN_THREADS"
    printf '[dry-run] %s\n' "$SCRIPT_DIR/stack_cgroup.sh ensure $PLATFORM"
    printf '[dry-run] audit resolved compose isolation (cgroup_parent=%s, memory <= the selected tier (A 4 GiB / B 8 GiB) including nginx, loopback-only db/redis ports)\n' "$BENCH_SUT_CGROUP"
    printf '[dry-run] %s\n' "$(compose_string up -d "${dry_build[@]}")"
    printf '[dry-run] %s\n' "$(compose_string restart nginx)"
    printf '[dry-run] wait for healthy services (bench-%s)\n' "$PLATFORM"
    return 0
  fi

  acquire_lock
  assert_exclusive "$PLATFORM"
  require_cmd docker
  require_cmd jq
  "$SCRIPT_DIR/stack_cgroup.sh" ensure "$PLATFORM"
  audit_compose_isolation "$PLATFORM" "$PROFILE"

  local build_flag=(--build)
  [[ "$NO_BUILD" == "1" ]] && build_flag=()
  log "deploying bench-$PLATFORM ($PROFILE profile) with the shared Nginx overlay"
  compose up -d "${build_flag[@]}"
  # App services may have been recreated with new container addresses; the
  # shared proxy resolves its upstream once at startup, so restart it or it
  # keeps proxying to a stale IP (502s that still look "healthy" to Nginx).
  compose restart nginx >/dev/null
  wait_for_healthy "$PLATFORM"
  write_state "$PLATFORM" "$PROFILE"
  log "bench-$PLATFORM is up (k6 target: http://127.0.0.1:${BENCH_NGINX_PORT:-8080})"
}

cmd_down() {
  parse_common_flags "$@"
  [[ -n "${PLATFORM:-}" ]] || die "usage: bench.sh down <platform>"
  require_platform "$PLATFORM"
  if platform_adapter_present "$PLATFORM"; then
    load_adapter_env "$PLATFORM"
    export_gunicorn_env
    prepare_stack_env "$PLATFORM" "$PROFILE"
    build_compose_cmd "$PLATFORM" "$PROFILE"
    apply_extra_compose
  fi

  if [[ "$DRY_RUN" == "1" ]]; then
    printf '[dry-run] docker compose ... down --remove-orphans (bench-%s)\n' "$PLATFORM"
    printf '[dry-run] %s\n' "$SCRIPT_DIR/stack_cgroup.sh remove $PLATFORM"
    return 0
  fi

  acquire_lock
  assert_no_load
  require_cmd docker
  if platform_adapter_present "$PLATFORM"; then
    compose down --remove-orphans
  else
    warn "no adapter for $PLATFORM; nothing to stop"
  fi
  "$SCRIPT_DIR/stack_cgroup.sh" remove "$PLATFORM" || warn "cgroup not removed (still in use?)"
  clear_state_if "$PLATFORM"
  log "bench-$PLATFORM is down"
}

cmd_status() {
  local platform="${1:-}"
  printf '== running bench stacks ==\n'
  local projects
  projects="$(running_bench_projects || true)"
  if [[ -z "$projects" ]]; then
    printf 'none\n'
  else
    printf '%s\n' "$projects"
  fi
  printf '\n== k6 generator ==\n'
  if running_k6; then
    pgrep -a -x k6 || true
  else
    printf 'not running\n'
  fi

  if [[ -z "$platform" ]]; then
    read_state
    platform="$STATE_PLATFORM"
    if [[ -n "$platform" ]]; then
      printf '\n== current state ==\n'
      printf 'platform=%s profile=%s\n' "$STATE_PLATFORM" "$STATE_PROFILE"
    fi
  fi
  [[ -n "$platform" ]] || return 0

  printf '\n== cgroup: %s ==\n' "${BENCH_SUT_CGROUP:-${BENCH_CGROUP_PARENT:-bench.slice}}"
  "$SCRIPT_DIR/stack_cgroup.sh" status "$platform" || true

  if platform_adapter_present "$platform"; then
    printf '\n== compose: bench-%s ==\n' "$platform"
    if [[ -f "$(adapter_dir "$platform")/.env" ]]; then
      load_adapter_env "$platform"
    fi
    export_gunicorn_env
    prepare_stack_env "$platform" "${BENCH_PROFILE:-oob}"
    build_compose_cmd "$platform" "${BENCH_PROFILE:-oob}"
    apply_extra_compose
    compose ps || warn "could not read compose status (missing .env values?)"
  else
    printf '\n== compose: bench-%s ==\nno adapter\n' "$platform"
  fi
}

# --------------------------------------------------------------------------
# dataset lifecycle
# --------------------------------------------------------------------------

cmd_dataset() {
  local platform="" action="" dry=0
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --dry-run) dry=1; shift ;;
      *) if [[ -z "$platform" ]]; then platform=$1
         elif [[ -z "$action" ]]; then action=$1
         else die "unexpected argument: $1"; fi
         shift ;;
    esac
  done
  [[ -n "$platform" && -n "$action" ]] || die "usage: bench.sh dataset <platform> <seed|snapshot|reset>"
  case "$action" in seed|snapshot|reset) ;; *) die "invalid dataset action '$action'" ;; esac
  require_adapter "$platform"
  local script
  script="$(adapter_dir "$platform")/fixtures/$action.sh"
  [[ -f "$script" ]] || na "adapters/$platform/fixtures/$action.sh is not implemented"

  load_adapter_env "$platform"
  export_gunicorn_env
  # Fixture scripts run compose directly, so they need the same cgroup parent
  # (bench.slice) that `up` used; otherwise the compose default is not a slice.
  prepare_stack_env "$platform" "${BENCH_PROFILE:-oob}"
  if [[ "$dry" == "1" ]]; then
    printf '[dry-run] (cd adapters/%s && bash fixtures/%s.sh)\n' "$platform" "$action"
    return 0
  fi
  acquire_lock
  assert_exclusive "$platform"
  compose_project_running "$platform" || die "bench-$platform is not running; run: bench.sh up $platform"
  log "dataset $action for $platform"
  ( cd "$(adapter_dir "$platform")" && bash "fixtures/$action.sh" )
  if [[ "$action" == "reset" ]]; then
    # reset stops and starts backend/worker/beat, and Docker can hand the
    # restarted containers a new address. The shared proxy resolves its
    # upstream once at startup, so refresh it or every request in the measured
    # window is a 502 against the stale IP.
    build_compose_cmd "$platform" "${BENCH_PROFILE:-oob}"
    apply_extra_compose
    compose restart nginx >/dev/null || warn "could not restart nginx after reset"
    # The application also takes time to accept requests after the restart;
    # starting the measured window before it is healthy produces a burst of
    # 502s that are startup noise, not benchmark results.
    wait_for_healthy "$platform"
  fi
}

# --------------------------------------------------------------------------
# run driver
# --------------------------------------------------------------------------

run_cmd() {
  if [[ "${RUN_DRY_RUN:-0}" == "1" ]]; then
    printf '[dry-run]'
    printf ' %q' "$@"
    printf '\n'
  else
    "$@"
  fi
}

# Export a BENCH_* knob for this step, or unset it so the previous step's value
# never leaks into the next k6 invocation.
set_or_unset_env() {
  local key=$1 value=$2
  if [[ -n "$value" ]]; then
    export "$key=$value"
  else
    unset "$key"
  fi
}

# Redis evidence is a single post-run snapshot (collect.js redis: INFO all,
# MEMORY STATS, SLOWLOG, CLIENT LIST, LATENCY). It is not polled. If a future
# interval-driven capture is added, it must run at a phase boundary or no more
# often than every 30s: Redis is single-threaded and INFO all + CLIENT LIST
# under a high client count can perturb the SUT.
assert_redis_capture_cadence() {
  local interval="${BENCH_REDIS_INTERVAL:-}"
  [[ -n "$interval" ]] || return 0
  if [[ "$interval" == "phase" || "$interval" == "phase-boundary" ]]; then
    return 0
  fi
  [[ "$interval" =~ ^[0-9]+$ ]] \
    || die "BENCH_REDIS_INTERVAL must be seconds or 'phase' (got '$interval')"
  (( interval >= 30 )) \
    || die "BENCH_REDIS_INTERVAL=$interval is too aggressive; Redis capture must be phase-boundary or >=30s"
}

# --------------------------------------------------------------------------
# chaos timeline (runner/chaos.sh)
# --------------------------------------------------------------------------

# Materialize the timeline for one step into the run directory.
#   fault_windows from the plan step wins, then BENCH_CHAOS=1 with
#   BENCH_CHAOS_TIMELINE. BENCH_CHAOS=0 disables both.
prepare_chaos_timeline() {
  local windows=$1 run_dir=$2 enabled="${BENCH_CHAOS:-auto}" source="" ext target
  CHAOS_TIMELINE=""
  if [[ "$enabled" == "0" ]]; then
    if [[ -n "$windows" && "$windows" != "[]" && "$windows" != "null" ]] || [[ -n "${BENCH_CHAOS_TIMELINE:-}" ]]; then
      log "chaos disabled by BENCH_CHAOS=0 for step $idx"
    fi
    return 0
  fi
  if [[ -n "$windows" && "$windows" != "[]" && "$windows" != "null" ]]; then
    target="$run_dir/chaos-timeline.json"
    if [[ "$RUN_DRY_RUN" == "1" ]]; then
      # shellcheck disable=SC2016  # the jq program is intentionally literal
      printf '[dry-run] jq -n --argjson events %q %q > %q\n' \
        "$windows" '{version: 1, source: "matrix.yaml run_profiles", events: $events}' "$target"
    else
      jq -n --argjson events "$windows" \
        '{version: 1, source: "matrix.yaml run_profiles", events: $events}' > "$target"
    fi
    CHAOS_TIMELINE="$target"
  elif [[ "$enabled" == "1" && -n "${BENCH_CHAOS_TIMELINE:-}" ]]; then
    source="$BENCH_CHAOS_TIMELINE"
    [[ -f "$source" ]] || die "BENCH_CHAOS_TIMELINE not found: $source"
    ext="${source##*.}"
    [[ "$ext" == "$source" ]] && ext="yaml"
    target="$run_dir/chaos-timeline.$ext"
    run_cmd cp "$source" "$target"
    CHAOS_TIMELINE="$target"
  fi
}

# Start the timeline in the background immediately before k6. It waits for
# the k6 anchor file so timeline t=0 is the actual k6 start, not script start.
CHAOS_EXIT_STATUS=0
CHAOS_ANCHOR_FILE=""
start_chaos() {
  local run_dir=$1
  CHAOS_EXIT_STATUS=0
  CHAOS_ANCHOR_FILE=""
  [[ -n "$CHAOS_TIMELINE" ]] || return 0
  CHAOS_ANCHOR_FILE="$run_dir/k6-anchor.epoch"
  rm -f "$CHAOS_ANCHOR_FILE"
  if [[ "$RUN_DRY_RUN" == "1" ]]; then
    printf '[dry-run] %q --run-dir %q --timeline %q --anchor-file %q > %q 2>&1 &\n' \
      "$SCRIPT_DIR/chaos.sh" "$run_dir" "$CHAOS_TIMELINE" "$CHAOS_ANCHOR_FILE" "$run_dir/chaos.log"
    return 0
  fi
  "$SCRIPT_DIR/chaos.sh" --run-dir "$run_dir" --timeline "$CHAOS_TIMELINE" \
    --anchor-file "$CHAOS_ANCHOR_FILE" > "$run_dir/chaos.log" 2>&1 &
  CHAOS_PID=$!
  log "chaos started (pid $CHAOS_PID) timeline=$CHAOS_TIMELINE anchor=$CHAOS_ANCHOR_FILE"
}

# Wait for chaos after k6 (success or failure). On a k6 failure the timeline
# is terminated first so its trap restores netem/containers immediately.
wait_chaos() {
  local k6_failed=$1 status=0
  if [[ "$RUN_DRY_RUN" == "1" ]]; then
    [[ -n "$CHAOS_TIMELINE" ]] && printf '[dry-run] wait for chaos (terminate first on k6 failure=%s)\n' "$k6_failed"
    return 0
  fi
  [[ -n "$CHAOS_PID" ]] || return 0
  if [[ "$k6_failed" == "1" ]]; then
    kill -TERM "$CHAOS_PID" 2>/dev/null || true
  fi
  wait "$CHAOS_PID" || status=$?
  CHAOS_EXIT_STATUS="$status"
  CHAOS_PID=""
  if [[ "$status" == "0" ]]; then
    log "chaos finished"
  elif [[ "$k6_failed" == "1" && ( "$status" == "143" || "$status" == "130" ) ]]; then
    log "chaos terminated after k6 failure; its trap restored netem/containers"
  else
    warn "chaos exited $status; see $run_dir/chaos.jsonl, chaos.status.json and chaos.log"
  fi
}

start_sampler() {
  local run_dir=$1 platform=$2 duration=$3 start_epoch=${4:-}
  local log="$run_dir/commands/resources.log"
  if [[ "$RUN_DRY_RUN" == "1" ]]; then
    printf '[dry-run] node runner/collect.js resources --run-dir %q --platform %q --duration %q --interval 1 & (started at k6 start, stopped after k6 exit)\n' \
      "$run_dir" "$platform" "$duration"
    return 0
  fi
  node "$SCRIPT_DIR/collect.js" resources --run-dir "$run_dir" --platform "$platform" \
    --duration "$duration" --interval 1 > "$log" 2>&1 &
  SAMPLER_PID=$!
  # The recorded window is exactly the k6 window. The sampler process is
  # launched immediately before the k6 container, so its samples cover the
  # same interval and are never diluted by warm-up.
  SAMPLER_START_EPOCH="${start_epoch:-$(date +%s)}"
}

stop_sampler() {
  local rc=0 stop_epoch=${1:-}
  if [[ -n "${SAMPLER_PID:-}" ]]; then
    kill -TERM "$SAMPLER_PID" 2>/dev/null || true
    wait "$SAMPLER_PID" || rc=$?
    SAMPLER_STOP_EPOCH="${stop_epoch:-$(date +%s)}"
    SAMPLER_PID=""
    if ((rc != 0)); then
      warn "resource sampler exited $rc; see $run_dir/commands/resources.log"
    fi
  fi
}

# EXIT/INT/TERM cleanup while k6 is running: never leave a chaos process (or
# its netem / stopped containers), the adapter driver or the sampler behind.
cleanup_run_runtime() {
  local chaos_pid="${CHAOS_PID:-}"
  CHAOS_PID=""
  if [[ -n "$chaos_pid" ]]; then
    kill -TERM "$chaos_pid" 2>/dev/null || true
    wait "$chaos_pid" 2>/dev/null || true
  fi
  stop_sampler || true
  stop_adapter_driver || true
}

# --------------------------------------------------------------------------
# adapter driver (runner/adapter-driver.js)
# --------------------------------------------------------------------------
# k6 cannot load Node adapters, so real-platform runs talk to a small local
# HTTP service. It runs in its own container pinned to the generator slice
# (benchgen.slice) with host networking, so its CPU is counted in the
# generator budget (never uncounted on the host) and k6 reaches it on
# loopback. Adapter secrets stay in the driver container via --env-file; they
# are never sourced into the runner shell or printed. bench.sh starts it just
# before k6 and stops it afterwards (including on failure or interrupt).
DRIVER_HOST="${ADAPTER_DRIVER_HOST:-127.0.0.1}"
DRIVER_PORT="${ADAPTER_DRIVER_PORT:-9090}"
DRIVER_PID=""
DRIVER_CONTAINER=""
DRIVER_ERROR=""
K6_CONTAINER_NAME=""
DRIVER_IMAGE="${BENCH_DRIVER_IMAGE:-node:22-alpine@sha256:1314fb30ec37592d5845e5a160d522c0e680972aa534549940b8d73bde88481a}"
# Background chaos timeline for the current step, if any.
CHAOS_PID=""
CHAOS_TIMELINE=""

driver_url() {
  printf 'http://%s:%s/dispatch' "$DRIVER_HOST" "$DRIVER_PORT"
}

record_driver_placement() {
  local run_dir=$1 platform=$2 mode=$3 container=$4 image=$5 image_id=$6 cgroup_path=$7 verified=$8 pid=$9 detail=${10:-}
  local generator="${BENCH_GENERATOR_CGROUP:-benchgen.slice}"
  jq -n \
    --arg platform "$platform" --arg mode "$mode" --arg container "$container" \
    --arg image "$image" --arg image_id "$image_id" \
    --arg cgroup_parent "$generator" --arg host_cgroup "$cgroup_path" \
    --argjson verified "$verified" --arg pid "$pid" --arg detail "$detail" \
    --arg started_at "$(utc_now)" \
    '{schema: "commerce-bench/driver-placement/1", platform: $platform,
      mode: $mode, container: (if $container == "" then null else $container end),
      image: (if $image == "" then null else $image end),
      image_id: (if $image_id == "" then null else $image_id end),
      cgroup_parent: (if $host_cgroup == "" then null else $cgroup_parent end),
      host_cgroup: (if $host_cgroup == "" then null else $host_cgroup end),
      verified: $verified,
      pid: (if $pid == "" then null else ($pid | tonumber? // $pid) end),
      cpu_accounted_in: (if ($verified and $mode == "container") then $cgroup_parent else null end),
      out_of_budget: ($verified | not),
      detail: $detail, started_at: $started_at}' > "$run_dir/driver-placement.json"
}

start_adapter_driver() {
  local platform=$1 run_dir=${2:-}
  DRIVER_ERROR=""
  if [[ "$platform" == "mock" ]]; then
    unset ADAPTER_DRIVER_URL
    if [[ -n "$run_dir" && "${RUN_DRY_RUN:-0}" != "1" ]]; then
      record_driver_placement "$run_dir" "$platform" "none" "" "" "" "" true "" "mock platform needs no adapter driver"
    fi
    return 0
  fi
  stop_adapter_driver
  if [[ "${RUN_DRY_RUN:-0}" == "1" ]]; then
    printf '[dry-run] docker run --rm --name bench-driver-%s-$$ --cgroup-parent %s --cgroupns=host --network host --user %s:%s --env-file adapters/%s/.env -v repo:repo:ro -v <run-dir>:<run-dir>:rw %s node runner/adapter-driver.js --platform %s --host %s --port %s &\n' \
      "$platform" "${BENCH_GENERATOR_CGROUP:-benchgen.slice}" "$(id -u)" "$(id -g)" "$platform" \
      "$DRIVER_IMAGE" "$platform" "$DRIVER_HOST" "$DRIVER_PORT"
    ADAPTER_DRIVER_URL="$(driver_url)"
    export ADAPTER_DRIVER_URL
    return 0
  fi
  require_cmd docker
  local env_file
  env_file="$(adapter_dir "$platform")/.env"
  [[ -f "$env_file" ]] || DRIVER_ERROR="adapters/$platform/.env not found for adapter-driver container"
  if [[ -n "$DRIVER_ERROR" ]]; then return 1; fi
  if ! docker image inspect "$DRIVER_IMAGE" >/dev/null 2>&1; then
    DRIVER_ERROR="adapter-driver image '$DRIVER_IMAGE' is not present locally (set BENCH_DRIVER_IMAGE; no pull is attempted)"
    return 1
  fi
  local image_id
  image_id="$(docker image inspect --format '{{.Id}}' "$DRIVER_IMAGE" 2>/dev/null || true)"
  DRIVER_CONTAINER="bench-driver-${platform}-$$"
  local base_url="${BENCH_BASE_URL:-http://127.0.0.1:${BENCH_NGINX_PORT:-8080}}"
  local -a cmd=(
    docker run --rm --name "$DRIVER_CONTAINER"
    --cgroup-parent "${BENCH_GENERATOR_CGROUP:-benchgen.slice}"
    --cgroupns=host
    --network host
    --user "$(id -u):$(id -g)"
    -e HOME=/tmp
    --env-file "$env_file"
    -e "ADAPTER_DRIVER_PLATFORM=$platform"
    -e "ADAPTER_DRIVER_HOST=$DRIVER_HOST"
    -e "ADAPTER_DRIVER_PORT=$DRIVER_PORT"
    -e "BENCH_BASE_URL=$base_url"
    -e "BENCH_DEPLOY_PROFILE=${BENCH_DEPLOY_PROFILE:-}"
    -e "BENCH_RUN_DIR=${run_dir:-}"
    -v "$REPO_ROOT:$REPO_ROOT:ro"
  )
  if [[ -n "$run_dir" ]]; then
    cmd+=(-v "$run_dir:$run_dir:rw")
  fi
  # Forward the effective non-secret BENCH_* values from the runner without
  # printing them; --env-file above already supplied the adapter-specific set.
  local key
  while IFS= read -r key; do
    [[ -n "$key" ]] || continue
    cmd+=(-e "$key")
  done < <(env | awk -F= '/^BENCH_/ {print $1}')
  cmd+=(-w "$REPO_ROOT" "$DRIVER_IMAGE" node "$SCRIPT_DIR/adapter-driver.js" --platform "$platform" --host "$DRIVER_HOST" --port "$DRIVER_PORT")
  local log_file="${run_dir:-$RESULTS_DIR}/adapter-driver.log"
  if [[ -n "$run_dir" ]]; then
    mkdir -p "$run_dir/commands"
    log_file="$run_dir/commands/adapter-driver.log"
  fi
  "${cmd[@]}" > "$log_file" 2>&1 &
  DRIVER_PID=$!
  ADAPTER_DRIVER_URL="$(driver_url)"
  export ADAPTER_DRIVER_URL
  local _ ready=0
  for _ in $(seq 1 200); do
    if (exec 3<>"/dev/tcp/$DRIVER_HOST/$DRIVER_PORT") 2>/dev/null; then
      ready=1
      break
    fi
    if ! kill -0 "$DRIVER_PID" 2>/dev/null; then
      break
    fi
    sleep 0.1
  done
  if [[ "$ready" != "1" ]]; then
    local tail_text
    tail_text="$(tail -n 20 "$log_file" 2>/dev/null || true)"
    DRIVER_ERROR="adapter-driver container did not become ready on $DRIVER_HOST:$DRIVER_PORT; log tail: $tail_text"
    stop_adapter_driver
    return 1
  fi
  # Prove the driver is inside the generator slice by reading the host view of
  # its init process cgroup; an out-of-budget driver is a preflight failure.
  local pid cgroup_view expected_scope verified=false
  pid="$(docker inspect -f '{{.State.Pid}}' "$DRIVER_CONTAINER" 2>/dev/null || true)"
  cgroup_view=""
  if [[ -n "$pid" && "$pid" != "0" && -r "/proc/$pid/cgroup" ]]; then
    cgroup_view="$(cat "/proc/$pid/cgroup" 2>/dev/null || true)"
  fi
  expected_scope="${BENCH_GENERATOR_CGROUP:-benchgen.slice}"
  if [[ "$cgroup_view" == *"/${expected_scope}/"* ]]; then
    verified=true
  fi
  if [[ -n "$run_dir" ]]; then
    record_driver_placement "$run_dir" "$platform" "container" "$DRIVER_CONTAINER" "$DRIVER_IMAGE" "$image_id" "$cgroup_view" "$verified" "$pid" \
      "adapter-driver runs in $expected_scope; CPU is counted in the generator budget"
  fi
  if [[ "$verified" != "true" ]]; then
    DRIVER_ERROR="adapter-driver container is not inside ${expected_scope} (host cgroup: ${cgroup_view:-unavailable}); refusing uncounted driver"
    stop_adapter_driver
    return 1
  fi
  return 0
}

stop_adapter_driver() {
  if [[ -n "${DRIVER_CONTAINER:-}" ]]; then
    if [[ "${RUN_DRY_RUN:-0}" == "1" ]]; then
      printf '[dry-run] docker stop %s (adapter driver)\n' "$DRIVER_CONTAINER"
    else
      local timeout_s=10
      if [[ -n "${ADAPTER_DRIVER_SHUTDOWN_TIMEOUT_MS:-}" ]]; then
        timeout_s=$(( (ADAPTER_DRIVER_SHUTDOWN_TIMEOUT_MS + 999) / 1000 ))
      fi
      docker stop --time "$timeout_s" "$DRIVER_CONTAINER" >/dev/null 2>&1 || true
      [[ -n "${DRIVER_PID:-}" ]] && wait "$DRIVER_PID" 2>/dev/null || true
    fi
    DRIVER_CONTAINER=""
    DRIVER_PID=""
  elif [[ -n "${DRIVER_PID:-}" ]]; then
    if [[ "${RUN_DRY_RUN:-0}" == "1" ]]; then
      printf '[dry-run] stop adapter driver (pid %s)\n' "$DRIVER_PID"
    else
      kill -TERM "$DRIVER_PID" 2>/dev/null || true
      local _
      for _ in $(seq 1 100); do
        kill -0 "$DRIVER_PID" 2>/dev/null || break
        sleep 0.1
      done
      kill -KILL "$DRIVER_PID" 2>/dev/null || true
      wait "$DRIVER_PID" 2>/dev/null || true
    fi
    DRIVER_PID=""
  fi
  unset ADAPTER_DRIVER_URL
}

# k6 runs in a pinned container, not on the host, so the generator can be
# placed in benchgen.slice with --cgroup-parent. Only non-secret BENCH_*
# variables are forwarded; adapter credentials stay in the host shell.
K6_FORWARD_ENV=(
  PLATFORM
  BENCH_BASE_URL BENCH_PROFILE BENCH_DEPLOY_PROFILE
  BENCH_PHASE BENCH_FAMILY BENCH_FAMILIES BENCH_RUN_ID BENCH_SEED BENCH_DATASET_SEED
  BENCH_RAMP_FROM BENCH_RAMP_TO BENCH_RAMP_DURATION BENCH_RAMP_STEP BENCH_RAMP_MODE
  BENCH_WARMUP_DURATION BENCH_WARMUP_FROM BENCH_WARMUP_TO
  BENCH_SOAK_DURATION BENCH_COOLDOWN_DURATION BENCH_RATE_TIME_UNIT
  BENCH_WEIGHT_MIN BENCH_WEIGHT_MAX BENCH_RESHUFFLE
  BENCH_BURST_PROB BENCH_LULL_PROB BENCH_THINK_MIN BENCH_THINK_MAX
  BENCH_PRE_VUS BENCH_MAX_VUS BENCH_STEP_DURATION BENCH_RUN_DIR
  BENCH_SUMMARY_PATH BENCH_FUZZ_SEED BENCH_FUZZ_MAX_BODY BENCH_FUZZ_PER_OP BENCH_FUZZ_ROUTES
  BENCH_HANDLES_JSON BENCH_CUSTOMER_EMAIL BENCH_CUSTOMER_PASSWORD
  BENCH_CUSTOMER_USERNAME BENCH_CUSTOMER_LOGIN
  BENCH_SIMULATE_CLIENT_IPS BENCH_SIMULATE_CLIENT_IP_CIDR
  BENCH_SIMULATE_CLIENT_IP_POOL_SIZE BENCH_SIMULATE_CLIENT_IP_REAL_IP
  BENCH_RUN_PROFILE BENCH_ABORT_ON_SLO
  BENCH_JOURNEY_PROFILE BENCH_JOURNEY_ABANDON_SCALE BENCH_JOURNEY_SAFETY_FACTOR
  BENCH_JOURNEY_OBSERVED_SESSION_S BENCH_JOURNEY_SERVICE_P95_MS
  BENCH_JOURNEY_SERVICE_SIGMA BENCH_JOURNEY_SERVICE_TAIL_WEIGHT
  BENCH_JOURNEY_BRANCH_DEFAULT BENCH_GUEST_CHECKOUT BENCH_GUEST_CHECKOUT_CAPABILITY
  BENCH_PRODUCT_POOL_SIZE BENCH_SIGNED_IN_SHARE
  BENCH_PAYMENT_FAULT_RATE BENCH_PAYMENT_FAULT_SEED
  BENCH_FLASH_PROB BENCH_FLASH_MULTIPLIER BENCH_FLASH_DURATION BENCH_FLASH_FAMILY_BIAS
  ADAPTER_DRIVER_URL
)

k6_image() {
  # Pinned by digest: a floating tag would silently change the generator
  # between runs. BENCH_K6_IMAGE stays overridable for an explicit pin.
  printf '%s' "${BENCH_K6_IMAGE:-grafana/k6@sha256:3d8e5c7f1d53ec59408c2ffbd9943602a0985ffcbd4a2430ec00f3ffca89796e}"
}

# Raw per-sample k6 JSON export feeds the per-step knee pipeline
# (collect.js buckets it into steps.json). It is ON by default and can be
# disabled explicitly with BENCH_K6_JSON_OUT=0; the effective value is exported
# so manifest.js records it in the run inputs.
ensure_k6_json_out_env() {
  local value="${BENCH_K6_JSON_OUT:-1}"
  case "${value,,}" in
    0|false|no|off) value=0 ;;
    *) value=1 ;;
  esac
  export BENCH_K6_JSON_OUT="$value"
}

# abort_on_slo is opt-in: only an explicit 1/true lets a crossed k6 threshold
# fail the k6 process. Otherwise thresholds stay in the summary for post-hoc
# per-plateau evaluation and must not abort a completed ramp.
abort_on_slo_enabled() {
  case "${BENCH_ABORT_ON_SLO:-0}" in
    1|true) return 0 ;;
    *) return 1 ;;
  esac
}

run_k6_container() {
  local summary=$1 script=$2
  local image name generator
  image="$(k6_image)"
  generator="${BENCH_GENERATOR_CGROUP:-benchgen.slice}"
  name="bench-k6-${PLATFORM:-run}-$$"
  K6_CONTAINER_NAME="$name"
  local -a env_args=() mounts=() cmd=() k6_args=() key parent
  k6_args=(run --summary-export "$summary")
  # k6 thresholds are evaluated post hoc per plateau; only a step that asks for
  # abort_on_slo=true should let a crossed threshold fail the k6 process. The
  # BENCH_K6_NO_THRESHOLDS=1 smoke/validation switch still forces them off.
  if [[ "${BENCH_K6_NO_THRESHOLDS:-0}" == "1" ]] || ! abort_on_slo_enabled; then
    k6_args+=(--no-thresholds)
  fi
  # Capacity/knee analysis needs the full per-sample JSON export (harness/cli/
  # analyze.js reads JSON lines, not the summary). It is ON by default so the
  # per-step knee pipeline can run on real runs; BENCH_K6_JSON_OUT=0 is the
  # explicit opt-out. Written beside the summary as k6.json.
  ensure_k6_json_out_env
  if [[ "$BENCH_K6_JSON_OUT" == "1" ]]; then
    k6_args+=(--out "json=$(dirname "$summary")/k6.json")
  fi
  for key in "${K6_FORWARD_ENV[@]}"; do
    [[ -n "${!key:-}" ]] && env_args+=(-e "$key")
  done
  for parent in "$(dirname "$summary")" "$(dirname "$script")"; do
    case "$parent" in
      "$REPO_ROOT"|"$REPO_ROOT"/*) ;;
      *) mounts+=(-v "$parent:$parent") ;;
    esac
  done
  cmd=(
    docker run --rm --name "$name"
    --cgroup-parent "$generator"
    --cgroupns=host
    --network host
    --user "$(id -u):$(id -g)"
    -e HOME=/tmp
    -v "$REPO_ROOT:$REPO_ROOT"
    "${mounts[@]}"
    -w "$REPO_ROOT"
    "${env_args[@]}"
    "$image" "${k6_args[@]}" "$script"
  )
  if [[ "${RUN_DRY_RUN:-0}" == "1" ]]; then
    printf '[dry-run]'
    printf ' %q' "${cmd[@]}"
    printf '\n'
    return 0
  fi
  require_cmd docker
  docker image inspect "$image" >/dev/null 2>&1 \
    || die "k6 container image '$image' is not present locally (set BENCH_K6_IMAGE; no pull is attempted)"
  "${cmd[@]}"
}

run_logged() {
  local name=$1
  shift
  local log="$STATUS_ACTIVE_DIR/commands/${name}.log"
  local rc=0
  if [[ "$RUN_DRY_RUN" == "1" ]]; then
    run_cmd "$@"
    return 0
  fi
  mkdir -p "$STATUS_ACTIVE_DIR/commands"
  "$@" > "$log" 2>&1 || rc=$?
  if ((rc != 0)); then
    warn "command '$name' failed (exit $rc); log: $log"
    tail -n 20 "$log" >&2 || true
  fi
  return "$rc"
}

run_required() {
  local name=$1
  shift
  local rc=0
  run_logged "$name" "$@" || rc=$?
  if ((rc != 0)); then
    local tail_text
    tail_text="$(tail -n 40 "$STATUS_ACTIVE_DIR/commands/${name}.log" 2>/dev/null || true)"
    add_status_check "$name" false "exit $rc; see commands/${name}.log"
    fail_active_run "required:$name" "required step '$name' failed (exit $rc)" "$tail_text"
  fi
  add_status_check "$name" true "ok"
}

run_collector() {
  local name=$1
  shift
  local rc=0
  run_logged "$name" "$@" || rc=$?
  if ((rc != 0)); then
    local tail_text
    tail_text="$(tail -n 40 "$STATUS_ACTIVE_DIR/commands/${name}.log" 2>/dev/null || true)"
    add_status_check "$name" false "exit $rc; see commands/${name}.log"
    add_status_error "collector:$name" "collector '$name' failed (exit $rc)" "$tail_text"
    add_status_reason "collector failed: $name (exit $rc)"
  else
    add_status_check "$name" true "ok"
  fi
  return 0
}

check_file_nonempty() {
  local name=$1 file=$2
  if [[ -s "$file" ]]; then
    add_status_check "$name" true "$(basename "$file") bytes=$(wc -c < "$file" | tr -d ' ')"
  else
    add_status_check "$name" false "missing or empty: $(basename "$file")"
    add_status_reason "missing or empty artifact: $(basename "$file")"
    add_status_error "artifact:$name" "missing or empty artifact: $file" "$(basename "$file")"
  fi
}

# Schedule-affecting shell knobs that K6_FORWARD_ENV would otherwise forward
# silently. The plan is the source of truth: refuse them unless the operator
# explicitly allows the override, which is then recorded and still checked
# against the harness schedule hash after the run.
SCHEDULE_OVERRIDE_KEYS=(
  BENCH_RAMP_FROM BENCH_RAMP_TO BENCH_RAMP_DURATION BENCH_RAMP_STEP BENCH_RAMP_MODE
  BENCH_WEIGHT_MIN BENCH_WEIGHT_MAX BENCH_RESHUFFLE BENCH_MAX_VUS BENCH_PRE_VUS
  BENCH_FUZZ_SEED BENCH_RATE_TIME_UNIT
  BENCH_THINK_MIN BENCH_THINK_MAX BENCH_BURST_PROB BENCH_LULL_PROB
  BENCH_WARMUP_DURATION BENCH_WARMUP_FROM BENCH_WARMUP_TO
  BENCH_SOAK_DURATION BENCH_COOLDOWN_DURATION
)
SCHEDULE_OVERRIDES=""

schedule_override_list() {
  local key
  for key in "${SCHEDULE_OVERRIDE_KEYS[@]}"; do
    [[ -n "${!key:-}" ]] && printf '%s=%s\n' "$key" "${!key}"
  done
  return 0
}

guard_schedule_overrides() {
  local list
  list="$(schedule_override_list | paste -sd ',' -)"
  if [[ -z "$list" ]]; then
    SCHEDULE_OVERRIDES=""
    return 0
  fi
  if [[ "${BENCH_ALLOW_SCHEDULE_OVERRIDE:-0}" != "1" ]]; then
    die "refusing schedule-affecting shell overrides ($list); unset them or set BENCH_ALLOW_SCHEDULE_OVERRIDE=1 to record them explicitly (the plan/harness schedule hash is still enforced)"
  fi
  SCHEDULE_OVERRIDES="$list"
  export BENCH_SCHEDULE_OVERRIDES="$list"
}

# abort_on_slo=true is meaningless when k6 thresholds are disabled. Refuse the
# combination unless the operator explicitly overrides it; the override is
# recorded in status.json.
ABORT_NO_THRESHOLDS_EXPLICIT=0
check_abort_on_slo_thresholds() {
  local abort=$1 idx=$2
  ABORT_NO_THRESHOLDS_EXPLICIT=0
  [[ "$abort" == "1" && "${BENCH_K6_NO_THRESHOLDS:-0}" == "1" ]] || return 0
  if [[ "${BENCH_ALLOW_NO_THRESHOLDS:-0}" == "1" ]]; then
    ABORT_NO_THRESHOLDS_EXPLICIT=1
    return 0
  fi
  die "step $idx has abort_on_slo=true but BENCH_K6_NO_THRESHOLDS=1 would silently neutralize it; unset BENCH_K6_NO_THRESHOLDS or set BENCH_ALLOW_NO_THRESHOLDS=1 to override explicitly (recorded)"
}

# Comparative plateau modes find a knee from per-plateau SLO gates instead of
# aborting on the aggregate. Dropped arrivals at over-capacity plateaus are
# expected there: the plateau's dropped_iterations<1% gate decides, so drops
# must not invalidate the whole run.
is_plateau_comparative_mode() {
  local planned_mode=$1 abort=$2 run_kind=${3:-complete}
  [[ "$run_kind" == "complete" ]] || return 1
  [[ "$abort" == "0" ]] || return 1
  [[ "$planned_mode" == "knee" || "$planned_mode" == "defense" ]]
}

# Classify open-loop load delivery. An absent/non-numeric drops metric is
# unverifiable (never a pass); only an explicit zero is a clean delivery.
classify_load_delivery() {
  local dropped=$1 harness=$2
  case "$dropped" in
    ''|null|-1) printf 'unverifiable'; return 0 ;;
  esac
  [[ "$dropped" =~ ^[0-9]+([.][0-9]+)?$ ]] || { printf 'non_numeric'; return 0; }
  if ! jq -en --argjson d "$dropped" '$d <= 0' >/dev/null 2>&1; then
    printf 'dropped'; return 0
  fi
  if [[ "$harness" != "null" && -n "$harness" ]]; then
    [[ "$harness" =~ ^[0-9]+([.][0-9]+)?$ ]] || { printf 'unverifiable'; return 0; }
    if ! jq -en --argjson h "$harness" '$h <= 0' >/dev/null 2>&1; then
      printf 'dropped'; return 0
    fi
  fi
  printf 'ok'
}

# BENCH_THROTTLES=off layers an adapter overlay that was removed from the
# comparative protocol. Diagnostic/capacity runs may use it; a comparative run
# needs an explicit, recorded override. Any active throttle-off without an
# explicit override is still surfaced as a status warning.
THROTTLE_OFF_EXPLICIT=0
guard_throttle_off() {
  local profile=$1 run_kind=$2 planned_mode=${3:-}
  THROTTLE_OFF_EXPLICIT=0
  export BENCH_THROTTLE_OFF_ALLOWED=0
  export BENCH_THROTTLE_OFF_POLICY="none"
  [[ "${BENCH_THROTTLES:-}" == "off" ]] || return 0
  if [[ "$profile" == "capacity" || "$run_kind" == "diagnostic" || "$run_kind" == "smoke" ]]; then
    export BENCH_THROTTLE_OFF_ALLOWED=1
    export BENCH_THROTTLE_OFF_POLICY="non_comparative_run"
    return 0
  fi
  # A knee-mode plan step deliberately disables the native limiters for the
  # open-model ramp. That is the planned comparative protocol, not an
  # unexpected override, so it needs no explicit-override warning.
  if [[ "$planned_mode" == "knee" ]]; then
    export BENCH_THROTTLE_OFF_ALLOWED=1
    export BENCH_THROTTLE_OFF_POLICY="plan_mode_knee"
    return 0
  fi
  if [[ "${BENCH_ALLOW_THROTTLE_OFF:-0}" == "1" ]]; then
    THROTTLE_OFF_EXPLICIT=1
    export BENCH_THROTTLE_OFF_ALLOWED=1
    export BENCH_THROTTLE_OFF_POLICY="explicit_override"
    return 0
  fi
  die "refusing BENCH_THROTTLES=off for a comparative run ($run_kind); throttle-off was removed from the comparative protocol. Set BENCH_ALLOW_THROTTLE_OFF=1 to override explicitly (recorded), or use a diagnostic/capacity run."
}

# True when throttle-off is active but was not part of the planned run (e.g. a
# diagnostic/smoke/capacity run or an explicit override). Planned knee steps
# are excluded: their throttle-off is the comparative protocol itself.
throttle_off_active_without_override() {
  [[ "${BENCH_THROTTLES:-}" == "off" ]] || return 1
  [[ "${BENCH_THROTTLE_OFF_POLICY:-none}" == "plan_mode_knee" ]] && return 1
  [[ "${THROTTLE_OFF_EXPLICIT:-0}" != "1" ]]
}

cmd_run() {
  local plan_file="" k6_script="${BENCH_K6_SCRIPT:-}" run_label="${BENCH_RUN_LABEL:-}" run_kind_override="${BENCH_RUN_KIND:-}"
  RUN_DRY_RUN=0
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --plan) plan_file="${2:?--plan needs a file}"; shift 2 ;;
      --k6-script) k6_script="${2:?--k6-script needs a file}"; shift 2 ;;
      --label) run_label="${2:?--label needs a value}"; shift 2 ;;
      --run-kind) run_kind_override="${2:?--run-kind needs complete|smoke|diagnostic}"; shift 2 ;;
      --dry-run) RUN_DRY_RUN=1; shift ;;
      *) die "unexpected argument: $1" ;;
    esac
  done
  if [[ -n "$run_label" && ! "$run_label" =~ ^[A-Za-z0-9._-]+$ ]]; then
    die "invalid --label '$run_label' (use letters, digits, dot, underscore, dash)"
  fi
  case "$run_kind_override" in
    ""|complete|smoke|diagnostic) ;;
    *) die "invalid --run-kind '$run_kind_override' (complete|smoke|diagnostic)" ;;
  esac
  [[ -n "$plan_file" ]] || die "usage: bench.sh run --plan FILE [--k6-script FILE] [--label LABEL] [--run-kind KIND] [--dry-run]"
  [[ -f "$plan_file" ]] || die "plan not found: $plan_file"
  # The Redis collector is a single snapshot; this guards a future interval
  # capture against perturbing single-threaded Redis.
  assert_redis_capture_cadence
  require_cmd jq
  guard_schedule_overrides
  ensure_client_ip_env "${BENCH_DEPLOY_PROFILE:-}"
  if [[ -n "$k6_script" && -f "$k6_script" ]]; then
    k6_script="$(cd "$(dirname "$k6_script")" && pwd)/$(basename "$k6_script")"
  fi
  if [[ "$RUN_DRY_RUN" == "0" ]]; then
    [[ -n "$k6_script" ]] || die "no k6 script: harness/ is absent; pass --k6-script FILE"
    [[ -f "$k6_script" ]] || die "k6 script not found: $k6_script"
    require_cmd docker
    require_cmd node
  fi

  local plan_seed=""
  plan_seed="$(jq -r '.seed // empty' "$plan_file")"
  if [[ -n "$plan_seed" && ! "$plan_seed" =~ ^[0-9]+$ ]]; then
    die "plan seed must be an integer (got '$plan_seed')"
  fi
  local cooldown warmup
  cooldown="$(jq -r '.cooldown_seconds // 60' "$plan_file")"
  warmup="$(jq -r '.warmup_seconds // 60' "$plan_file")"

  if [[ "$RUN_DRY_RUN" == "0" ]]; then
    trap 'on_driver_exit' EXIT
    trap 'on_driver_signal 130' INT
    trap 'on_driver_signal 143' TERM
  fi

  local current_platform="" current_profile="" current_chaos_compose="" current_tier="" row
  local idx phase platform profile rep status duration families run_profile step_ramp abort_slo
  local journey abandon pay_rate pay_seed flash_prob flash_mult flash_dur fault_windows step_seed
  local tier mode
  while IFS= read -r row; do
    # Unit separator, not tab: IFS whitespace would collapse the empty optional
    # fields and shift the payment/flash knobs into the wrong variables.
    IFS=$'\x1f' read -r idx phase platform profile rep status duration families run_profile step_ramp abort_slo \
      journey abandon pay_rate pay_seed flash_prob flash_mult flash_dur fault_windows step_seed tier mode <<< "$row"
    if [[ "$status" != "ready" ]]; then
      log "step $idx: SKIP $platform/$profile/$phase (blocked: no adapter)"
      continue
    fi
    # Resolve the run kind before deploying: throttle-off may only be layered
    # for a diagnostic/capacity run or with an explicit, recorded override.
    local step_run_kind
    step_run_kind="$(resolve_run_kind "$phase" "$profile" "$run_profile" "$run_label" "$run_kind_override")"
    # Restore any adapter .env keys first so they cannot overwrite the plan's
    # tier/mode settings below.
    clear_adapter_env_for_run
    # Tier and mode are first-class plan fields. Tier is a cgroup write on the
    # SUT slice (A = 2 vCPU/4 GiB, B = 4 vCPU/8 GiB, no swap); the generator
    # stays outside it. Knee mode disables native limiters for the open-model
    # ramp, defense keeps them on for the same schedule.
    export BENCH_TIER="${tier:-A}"
    export BENCH_MODE="${mode:-defense}"
    if [[ "${mode:-defense}" == "knee" ]]; then
      export BENCH_THROTTLES=off
      export BENCH_ALLOW_THROTTLE_OFF=1
    else
      unset BENCH_THROTTLES BENCH_ALLOW_THROTTLE_OFF
    fi
    guard_throttle_off "$profile" "$step_run_kind" "${mode:-defense}"
    if [[ "$BENCH_TIER" != "$current_tier" ]]; then
      run_cmd "$SCRIPT_DIR/stack_cgroup.sh" ensure "$platform"
      current_tier="$BENCH_TIER"
    fi
    # A chaos step needs the database container to have NET_ADMIN. The overlay
    # is layered only for that step; if the stack was brought up without it
    # (or a later step does not need chaos), re-up so compose recreates the
    # affected service with the right capability set.
    local step_wants_chaos=0
    if [[ "${BENCH_CHAOS:-auto}" != "0" ]]; then
      if [[ -n "$fault_windows" && "$fault_windows" != "[]" && "$fault_windows" != "null" ]]; then
        step_wants_chaos=1
      elif [[ "${BENCH_CHAOS:-auto}" == "1" && -n "${BENCH_CHAOS_TIMELINE:-}" ]]; then
        step_wants_chaos=1
      fi
    fi
    export BENCH_CHAOS_COMPOSE="$step_wants_chaos"
    if [[ "$platform" != "$current_platform" || "$profile" != "$current_profile" \
      || "$step_wants_chaos" != "$current_chaos_compose" ]]; then
      if [[ -n "$current_platform" ]]; then
        run_cmd "$0" down "$current_platform"
      fi
      local -a up_flags=()
      [[ "${BENCH_NO_BUILD:-0}" == "1" ]] && up_flags+=(--no-build)
      run_cmd "$0" up "$platform" --profile "$profile" "${up_flags[@]}"
      current_platform="$platform"
      current_profile="$profile"
      current_chaos_compose="$step_wants_chaos"
    fi

    run_cmd "$0" dataset "$platform" reset

    # pg_stat_statements is a per-database extension: a snapshot restore can
    # drop it. Recreate it for the explicit capacity evidence path only.
    if [[ "${BENCH_PG_STAT_STATEMENTS:-0}" == "1" && "$platform" == "cartwright" ]]; then
      # cmd_run normally only shells out to `bench.sh up/dataset`; rebuild the
      # compose argv here for the one-off extension statement.
      prepare_stack_env "$platform" "$profile"
      build_compose_cmd "$platform" "$profile"
      apply_extra_compose
      local pgstat_sql='CREATE EXTENSION IF NOT EXISTS pg_stat_statements'
      if [[ "$RUN_DRY_RUN" == "1" ]]; then
        printf '[dry-run] %s\n' "$(compose_string exec -T db sh -lc "psql -U \"\$POSTGRES_USER\" -d \"\$POSTGRES_DB\" -c \"$pgstat_sql\"")"
      else
        compose exec -T db sh -lc \
          "psql -U \"\$POSTGRES_USER\" -d \"\$POSTGRES_DB\" -c \"$pgstat_sql\"" >/dev/null \
          || warn "could not create pg_stat_statements; pg-stat evidence will be partial"
      fi
    fi

    # Canonical handles are resolved from the seed manifest the adapter wrote
    # (adapters/<platform>/fixtures/handles.json). The harness never sends a
    # literal platform id.
    local handles_file
    handles_file="$(adapter_dir "$platform")/fixtures/handles.json"
    if [[ -f "$handles_file" ]]; then
      BENCH_HANDLES_JSON="$(jq -c . "$handles_file")"
      export BENCH_HANDLES_JSON
    else
      unset BENCH_HANDLES_JSON
    fi

    local run_dir run_kind seed seed_source
    run_dir="$RESULTS_DIR/$(date -u '+%Y%m%dT%H%M%SZ')__${phase}__${platform}__${profile}__r${rep}"
    [[ -n "$run_label" ]] && run_dir+="__${run_label}"
    run_kind="$step_run_kind"
    if [[ -n "$step_seed" && ! "$step_seed" =~ ^[0-9]+$ ]]; then
      die "step $idx seed must be an integer (got '$step_seed')"
    fi
    if [[ -n "$step_seed" ]]; then
      seed="$step_seed"
      seed_source="plan_step"
    elif [[ -n "$plan_seed" ]]; then
      seed="$plan_seed"
      seed_source="plan"
    elif [[ -n "${BENCH_SEED:-}" ]]; then
      seed="$BENCH_SEED"
      seed_source="env"
    else
      seed=""
      seed_source="harness_default"
    fi
    run_cmd mkdir -p "$run_dir"

    local plan_schedule_hash
    plan_schedule_hash="$(jq -r --argjson i "$idx" \
      '.steps[] | select(.index == $i) | .schedule_hash // empty' "$plan_file")"
    if [[ "$RUN_DRY_RUN" == "1" ]]; then
      if [[ -n "$plan_schedule_hash" ]]; then
        printf '[dry-run] plan schedule_hash=%s (the harness summary schedule hash must match)\n' "$plan_schedule_hash"
      else
        printf '[dry-run] WARNING: plan step %s has no schedule_hash; a real run would fail schedule verification\n' "$idx" >&2
      fi
    fi

    if [[ "$RUN_DRY_RUN" == "0" ]]; then
      status_reset_accumulators
      STATUS_RUN_JSON="$(jq -cn \
        --arg platform "$platform" --arg profile "$profile" --arg phase "$phase" \
        --arg run_profile "$run_profile" --arg label "$run_label" --arg run_kind "$run_kind" \
        --arg seed "$seed" --arg seed_source "$seed_source" \
        --argjson repetition "$rep" --argjson step "$idx" \
        '{platform: $platform, deployment_profile: $profile, profile: $profile,
          phase: $phase, run_profile: (if $run_profile == "" then null else $run_profile end),
          label: (if $label == "" then null else $label end), run_kind: $run_kind,
          seed: (if $seed == "" then null else ($seed | tonumber? // $seed) end),
          seed_source: $seed_source, repetition: $repetition, step_index: $step}')"
      STATUS_ACTIVE_DIR="$run_dir"
      STATUS_FINAL=0
      ACTIVE_STEP_INDEX="$idx"
      # Placeholder: a crashed/interrupted driver must never leave a run dir
      # without status.json or looking complete.
      add_status_reason "run initialized: bench.sh has not completed yet (placeholder); an interrupted or crashed run is never marked complete"
      write_run_status invalid "$run_dir" '{}' reset
      STATUS_REASONS=()
      STATUS_ERRORS=()
      STATUS_CHECKS_JSON='{}'
      STATUS_FAILED=0
      mkdir -p "$run_dir/commands"
      load_adapter_env_for_run "$platform"
    fi

    # Adapter .env files can also carry schedule knobs; re-check after loading.
    # The client-IP policy is resolved here so k6, the driver and the manifest
    # all see the same effective values.
    ensure_client_ip_env "$profile"
    ensure_k6_json_out_env
    guard_schedule_overrides
    check_abort_on_slo_thresholds "$abort_slo" "$idx"
    if [[ "$RUN_DRY_RUN" == "1" ]]; then
      [[ -n "$SCHEDULE_OVERRIDES" ]] && printf '[dry-run] schedule overrides explicitly allowed and recorded: %s\n' "$SCHEDULE_OVERRIDES" >&2
      [[ "$ABORT_NO_THRESHOLDS_EXPLICIT" == "1" ]] && printf '[dry-run] WARNING: abort_on_slo=true with BENCH_K6_NO_THRESHOLDS=1 explicitly allowed by BENCH_ALLOW_NO_THRESHOLDS=1\n' >&2
      [[ "$THROTTLE_OFF_EXPLICIT" == "1" ]] && printf '[dry-run] WARNING: BENCH_THROTTLES=off explicitly allowed for a comparative run by BENCH_ALLOW_THROTTLE_OFF=1\n' >&2
      if throttle_off_active_without_override; then
        printf '[dry-run] WARNING: BENCH_THROTTLES=off active without an explicit override (policy=%s); this is not comparative evidence\n' "$BENCH_THROTTLE_OFF_POLICY" >&2
      fi
    else
      if [[ -n "$SCHEDULE_OVERRIDES" ]]; then
        add_status_warn schedule_overrides "explicitly allowed shell schedule overrides: $SCHEDULE_OVERRIDES"
        add_status_reason "schedule-affecting shell overrides were explicitly allowed: $SCHEDULE_OVERRIDES"
      fi
      if [[ "$ABORT_NO_THRESHOLDS_EXPLICIT" == "1" ]]; then
        add_status_warn abort_on_slo_thresholds "abort_on_slo=true but thresholds disabled; explicitly allowed by BENCH_ALLOW_NO_THRESHOLDS=1"
        add_status_reason "abort_on_slo was neutralized by BENCH_K6_NO_THRESHOLDS=1 (explicit override)"
      fi
      if [[ "$THROTTLE_OFF_EXPLICIT" == "1" ]]; then
        add_status_warn throttle_off "BENCH_THROTTLES=off allowed in a comparative run by BENCH_ALLOW_THROTTLE_OFF=1"
        add_status_reason "throttle-off overlay was explicitly allowed in a comparative run"
      elif throttle_off_active_without_override; then
        add_status_warn throttle_off "BENCH_THROTTLES=off active without an explicit override (policy=$BENCH_THROTTLE_OFF_POLICY, run=$run_kind, profile=$profile); results are not comparative evidence"
        add_status_reason "throttle-off overlay was active without an explicit override (policy=$BENCH_THROTTLE_OFF_POLICY, run=$run_kind, profile=$profile)"
      fi
    fi

    # BENCH_PROFILE is the matrix ramp profile (full_ramp/focused_ramp/
    # capacity_ramp/...), not the deployment profile (oob/tuned/capacity),
    # which is BENCH_DEPLOY_PROFILE. A run profile carries its own ramp
    # profile on the plan step; older plans have no such column.
    local k6_profile="$step_ramp"
    if [[ -z "$k6_profile" ]]; then
      case "$phase" in
        combined_full|combined_survey) k6_profile="full_ramp" ;;
        checkout_admin_focus) k6_profile="focused_ramp" ;;
        capacity_knee) k6_profile="capacity_ramp" ;;
      esac
    fi
    local abort_value=""
    [[ "$abort_slo" == "1" ]] && abort_value=1
    set_or_unset_env BENCH_PROFILE "$k6_profile"
    set_or_unset_env BENCH_RUN_PROFILE "$run_profile"
    set_or_unset_env BENCH_ABORT_ON_SLO "$abort_value"
    set_or_unset_env BENCH_JOURNEY_PROFILE "$journey"
    set_or_unset_env BENCH_JOURNEY_ABANDON_SCALE "$abandon"
    set_or_unset_env BENCH_PAYMENT_FAULT_RATE "$pay_rate"
    set_or_unset_env BENCH_PAYMENT_FAULT_SEED "$pay_seed"
    set_or_unset_env BENCH_FLASH_PROB "$flash_prob"
    set_or_unset_env BENCH_FLASH_MULTIPLIER "$flash_mult"
    set_or_unset_env BENCH_FLASH_DURATION "$flash_dur"
    if [[ -n "$seed" && "$seed_source" != "harness_default" ]]; then
      export BENCH_SEED="$seed"
    elif [[ "$seed_source" == "harness_default" ]]; then
      # Never let a shell/env BENCH_SEED leak into the harness seed.
      unset BENCH_SEED
    fi
    export BENCH_DEPLOY_PROFILE="$profile" BENCH_PHASE="$phase"
    export PLATFORM="$platform" BENCH_PLATFORM="$platform"
    export BENCH_FAMILIES="$families" BENCH_RUN_DIR="$run_dir" BENCH_STEP_DURATION="$duration"
    export BENCH_SUMMARY_PATH="$run_dir/harness-summary.json"
    export BENCH_BASE_URL="http://127.0.0.1:${BENCH_NGINX_PORT:-8080}"

    local manifest_args=(--run-dir "$run_dir" --platform "$platform" --profile "$profile" \
      --phase "$phase" --families "$families" --plan "$plan_file" --seed "$seed" \
      --run-profile "$run_profile" --label "$run_label" \
      --db-before "$run_dir/db-before.json" --cgroup-verify "$run_dir/cgroup-verify.json")
    [[ -n "$k6_script" ]] && manifest_args+=(--k6-script "$k6_script")

    if [[ "$RUN_DRY_RUN" == "1" ]]; then
      printf '[dry-run] %q %q %q %q %q %q %q\n' "$SCRIPT_DIR/stack_cgroup.sh" verify "$platform" --json --containers --json-out "$run_dir/cgroup-verify.json"
      run_cmd node "$SCRIPT_DIR/manifest.js" "${manifest_args[@]}"
      run_cmd node "$SCRIPT_DIR/collect.js" init --run-dir "$run_dir" \
        --platform "$platform" --profile "$profile" --phase "$phase" --families "$families" --duration "$duration"
      run_cmd node "$SCRIPT_DIR/collect.js" db --run-dir "$run_dir" --platform "$platform" --label before
      prepare_chaos_timeline "$fault_windows" "$run_dir"
      printf '[dry-run] sleep %q (pre-k6 settle; resource sampler starts at k6 start)\n' "$warmup"
      start_adapter_driver "$platform" "$run_dir"
      start_chaos "$run_dir"
      printf '[dry-run] write k6 anchor epoch to %q immediately before docker run\n' "$run_dir/k6-anchor.epoch"
      start_sampler "$run_dir" "$platform" "$((duration + warmup + 3600))"
      run_k6_container "$run_dir/k6-summary.raw.json" "${k6_script:-harness/k6/ramp.js}"
      stop_sampler
      stop_adapter_driver
      wait_chaos 0
      run_cmd node "$SCRIPT_DIR/collect.js" containers --run-dir "$run_dir" --platform "$platform" --once
      run_cmd node "$SCRIPT_DIR/collect.js" redis --run-dir "$run_dir" --platform "$platform"
      run_cmd node "$SCRIPT_DIR/collect.js" logs --run-dir "$run_dir" --platform "$platform"
      run_cmd node "$SCRIPT_DIR/collect.js" db --run-dir "$run_dir" --platform "$platform" --label after
      if [[ "${BENCH_PG_STAT_STATEMENTS:-0}" == "1" ]]; then
        run_cmd node "$SCRIPT_DIR/collect.js" pg-stat --run-dir "$run_dir" --platform "$platform"
      fi
      run_cmd node "$SCRIPT_DIR/collect.js" nginx --run-dir "$run_dir" --platform "$platform" --tail all --max-bytes 0
      run_cmd node "$SCRIPT_DIR/collect.js" k6 --run-dir "$run_dir" --summary "$run_dir/k6-summary.raw.json"
      run_cmd node "$SCRIPT_DIR/collect.js" oracles --run-dir "$run_dir" --platform "$platform"
      run_cmd node "$SCRIPT_DIR/collect.js" invariants --run-dir "$run_dir" --platform "$platform"
      run_cmd node "$SCRIPT_DIR/verdict.js" build --run-dir "$run_dir"
      run_cmd node "$SCRIPT_DIR/report.js" --run-dir "$run_dir" --out-dir "$run_dir"
      log "cooldown ${cooldown}s"
      run_cmd sleep "$cooldown"
      continue
    fi

    # --- real run: status lifecycle, preflight verification ---------------
    run_required collect_init node "$SCRIPT_DIR/collect.js" init --run-dir "$run_dir" \
      --platform "$platform" --profile "$profile" --phase "$phase" --families "$families" --duration "$duration"

    local cg_rc=0
    run_logged cgroup_verify "$SCRIPT_DIR/stack_cgroup.sh" verify "$platform" --json --containers \
      --json-out "$run_dir/cgroup-verify.json" || cg_rc=$?
    if ((cg_rc != 0)) || [[ ! -s "$run_dir/cgroup-verify.json" ]] \
      || [[ "$(jq -r '.ok // false' "$run_dir/cgroup-verify.json" 2>/dev/null || echo false)" != "true" ]]; then
      local cg_detail
      cg_detail="$(jq -c '[.slices[]? | {label, ok, actual}] // []' "$run_dir/cgroup-verify.json" 2>/dev/null || true)"
      add_status_check cgroup_verify false "stack_cgroup.sh verify failed (exit $cg_rc): $cg_detail"
      fail_active_run "cgroup_verify" "cgroup verification failed; refusing to run without the selected tier (A 2 vCPU/4 GiB or B 4 vCPU/8 GiB)/no-swap SUT slice and generator slice" "$cg_detail"
    fi
    add_status_check cgroup_verify true \
      "stack_cgroup.sh verify ok: $(jq -c '[.slices[] | {label, ok, cpu_max: .actual.cpu_max, memory_max: .actual.memory_max, memory_swap_max: .actual.memory_swap_max}] + [{label: "containers", ok: (.containers.ok // false), checked: (.containers.checked // false), expected: (.containers.expected_slice // null), count: ((.containers.items // []) | length)}]' "$run_dir/cgroup-verify.json" 2>/dev/null || true)"

    run_required db_before node "$SCRIPT_DIR/collect.js" db --run-dir "$run_dir" \
      --platform "$platform" --label before

    run_required manifest node "$SCRIPT_DIR/manifest.js" "${manifest_args[@]}"
    local provenance_ok git_dirty missing_reasons
    provenance_ok="$(jq -r '.provenance.complete // false' "$run_dir/manifest.json" 2>/dev/null || echo false)"
    missing_reasons="$(jq -r '(.provenance.missing // []) | join("; ")' "$run_dir/manifest.json" 2>/dev/null || echo 'manifest unreadable')"
    git_dirty="$(jq -r 'if .git.dirty == null then true else .git.dirty end' "$run_dir/manifest.json" 2>/dev/null || echo true)"
    add_status_check provenance "$provenance_ok" \
      "missing: ${missing_reasons:-none}; git=$(jq -r '.git.sha // "unknown"' "$run_dir/manifest.json" 2>/dev/null || true)"
    if [[ "$provenance_ok" != "true" ]]; then
      fail_active_run "provenance" "manifest provenance incomplete: $missing_reasons" "$missing_reasons"
    fi
    if [[ "$git_dirty" == "false" ]]; then
      add_status_check git_clean true \
        "sha=$(jq -r '.git.sha // "unknown"' "$run_dir/manifest.json") branch=$(jq -r '.git.branch // "unknown"' "$run_dir/manifest.json") dirty=false status_sha256=$(jq -r '.git.status_sha256 // "unknown"' "$run_dir/manifest.json")"
    elif [[ "${BENCH_ALLOW_DIRTY:-0}" == "1" && ( "$run_kind" == "smoke" || "$run_kind" == "diagnostic" ) ]]; then
      add_status_warn git_clean \
        "DIRTY working tree allowed by explicit BENCH_ALLOW_DIRTY=1 for non-citable $run_kind run; sha=$(jq -r '.git.sha // "unknown"' "$run_dir/manifest.json") branch=$(jq -r '.git.branch // "unknown"' "$run_dir/manifest.json") status_sha256=$(jq -r '.git.status_sha256 // "unknown"' "$run_dir/manifest.json")"
      add_status_reason "working tree is dirty (explicit BENCH_ALLOW_DIRTY=1); run is $run_kind and is not citable evidence"
    else
      fail_active_run "git_dirty" "working tree is dirty (uncommitted changes); commit and rerun so manifest provenance matches a clean SHA" \
        "$(jq -c '.git.status_entries_list // []' "$run_dir/manifest.json" 2>/dev/null || true)"
    fi

    prepare_chaos_timeline "$fault_windows" "$run_dir"

    # Pre-k6 settle. The resource sampler starts at k6 start (not here) and
    # stops after k6 exits; chaos anchors its t=0 to the actual k6 launch.
    sleep "$warmup"

    start_adapter_driver "$platform" "$run_dir" || {
      add_status_check driver_placement false "$DRIVER_ERROR"
      fail_active_run "driver_placement" "adapter-driver placement failed: $DRIVER_ERROR" "$DRIVER_ERROR"
    }
    add_status_check driver_placement true \
      "$(jq -c '{mode, verified, cgroup_parent, host_cgroup, cpu_accounted_in}' "$run_dir/driver-placement.json" 2>/dev/null || true)"

    start_chaos "$run_dir"

    local k6_start_epoch k6_stop_epoch k6_rc=0 k6_failed=0
    k6_start_epoch="$(date +%s)"
    printf '%s\n' "$k6_start_epoch" > "$run_dir/k6-anchor.epoch.tmp"
    mv "$run_dir/k6-anchor.epoch.tmp" "$run_dir/k6-anchor.epoch"
    # Start the sampler with the exact k6 start epoch recorded above, so its
    # window is identical to k6's (never a fraction earlier).
    start_sampler "$run_dir" "$platform" "$((duration + warmup + 3600))" "$k6_start_epoch"
    run_k6_container "$run_dir/k6-summary.raw.json" "$k6_script" > "$run_dir/commands/k6.log" 2>&1 || k6_rc=$?
    k6_stop_epoch="$(date +%s)"
    stop_sampler "$k6_stop_epoch"
    stop_adapter_driver
    if ((k6_rc != 0)); then k6_failed=1; fi
    wait_chaos "$k6_failed"

    local k6_start_iso k6_stop_iso sampler_start_json sampler_stop_json
    k6_start_iso="$(date -u -d "@$k6_start_epoch" '+%Y-%m-%dT%H:%M:%SZ' 2>/dev/null || utc_now)"
    k6_stop_iso="$(date -u -d "@$k6_stop_epoch" '+%Y-%m-%dT%H:%M:%SZ' 2>/dev/null || utc_now)"
    sampler_start_json="${SAMPLER_START_EPOCH:-null}"
    sampler_stop_json="${SAMPLER_STOP_EPOCH:-null}"
    jq -n \
      --argjson start_epoch "$k6_start_epoch" --arg start_iso "$k6_start_iso" \
      --argjson stop_epoch "$k6_stop_epoch" --arg stop_iso "$k6_stop_iso" \
      --argjson exit_code "$k6_rc" --arg container "$K6_CONTAINER_NAME" \
      --arg anchor_file "$run_dir/k6-anchor.epoch" \
      --argjson sampler_start "$sampler_start_json" \
      --argjson sampler_stop "$sampler_stop_json" \
      --argjson warmup "$warmup" \
      '{schema: "commerce-bench/k6-window/1",
        start_epoch: $start_epoch, start_iso: $start_iso,
        stop_epoch: $stop_epoch, stop_iso: $stop_iso,
        elapsed_seconds: ($stop_epoch - $start_epoch),
        exit_code: $exit_code, container: (if $container == "" then null else $container end),
        anchor_file: $anchor_file,
        start_source: "written immediately before the k6 container launch",
        pre_k6_settle_seconds: $warmup,
        sampler: {start_epoch: $sampler_start, stop_epoch: $sampler_stop, interval_seconds: 1,
                  starts_at: "k6 start", stops_at: "after k6 exit"}}' \
      > "$run_dir/k6-window.json"

    if ((k6_rc != 0)); then
      local k6_tail
      k6_tail="$(tail -n 80 "$run_dir/commands/k6.log" 2>/dev/null || true)"
      add_status_check k6_exit false "k6 exited $k6_rc; see commands/k6.log"
      add_status_error "k6_failed" "k6 exited $k6_rc for step $idx" "$k6_tail"
      add_status_reason "k6 failed (exit $k6_rc); see commands/k6.log"
    else
      add_status_check k6_exit true "k6 exited 0"
    fi

    if [[ -n "$CHAOS_TIMELINE" ]]; then
      if [[ -s "$run_dir/chaos.status.json" ]]; then
        local cstatus cerr capplied crestored
        cstatus="$(jq -r '.status // ""' "$run_dir/chaos.status.json")"
        cerr="$(jq -r '.errors // 0' "$run_dir/chaos.status.json")"
        capplied="$(jq -r '.applied // 0' "$run_dir/chaos.status.json")"
        crestored="$(jq -r '.restored // 0' "$run_dir/chaos.status.json")"
        if [[ "$cstatus" == "ok" && "$CHAOS_EXIT_STATUS" == "0" && "$cerr" == "0" ]]; then
          add_status_check chaos true "status=ok applied=$capplied restored=$crestored"
        else
          local chaos_tail
          chaos_tail="$(tail -n 60 "$run_dir/chaos.log" 2>/dev/null || true)"
          add_status_check chaos false "status=$cstatus exit=$CHAOS_EXIT_STATUS errors=$cerr"
          add_status_error "chaos" "chaos timeline failed: status=$cstatus exit=$CHAOS_EXIT_STATUS errors=$cerr" "$chaos_tail"
          add_status_reason "chaos.status is not ok ($cstatus, errors=$cerr)"
        fi
      else
        add_status_check chaos false "chaos.status.json missing"
        add_status_error "chaos" "chaos.status.json missing after chaos execution" "$(tail -n 60 "$run_dir/chaos.log" 2>/dev/null || true)"
        add_status_reason "chaos.status.json missing"
      fi
    else
      add_status_check chaos true "no fault timeline configured for this step"
    fi

    # Evidence capture always runs, even when k6 failed: a failed run is most
    # useful with its logs. Every collector's exit code is recorded as a check
    # and a non-zero exit makes the run invalid.
    run_collector containers node "$SCRIPT_DIR/collect.js" containers --run-dir "$run_dir" --platform "$platform" --once
    run_collector redis node "$SCRIPT_DIR/collect.js" redis --run-dir "$run_dir" --platform "$platform"
    run_collector logs node "$SCRIPT_DIR/collect.js" logs --run-dir "$run_dir" --platform "$platform"
    run_collector db_after node "$SCRIPT_DIR/collect.js" db --run-dir "$run_dir" --platform "$platform" --label after
    if [[ "${BENCH_PG_STAT_STATEMENTS:-0}" == "1" ]]; then
      run_collector pg_stat node "$SCRIPT_DIR/collect.js" pg-stat --run-dir "$run_dir" --platform "$platform"
    fi
    run_collector nginx node "$SCRIPT_DIR/collect.js" nginx --run-dir "$run_dir" --platform "$platform" --tail all --max-bytes 0
    run_collector k6_collector node "$SCRIPT_DIR/collect.js" k6 --run-dir "$run_dir" --summary "$run_dir/k6-summary.raw.json"
    run_collector oracles node "$SCRIPT_DIR/collect.js" oracles --run-dir "$run_dir" --platform "$platform"
    run_collector invariants node "$SCRIPT_DIR/collect.js" invariants --run-dir "$run_dir" --platform "$platform"
    run_collector verdict node "$SCRIPT_DIR/verdict.js" build --run-dir "$run_dir"

    # --- artifact and load-delivery verification --------------------------
    check_file_nonempty harness_summary "$run_dir/harness-summary.json"
    check_file_nonempty k6_raw_summary "$run_dir/k6-summary.raw.json"
    check_file_nonempty resources_jsonl "$run_dir/resources.jsonl"
    check_file_nonempty resources_summary "$run_dir/resources-summary.json"
    check_file_nonempty verdict_json "$run_dir/verdict.json"

    local k6_source="" k6_status="" iterations="" dropped=""
    if [[ -s "$run_dir/k6-summary.json" ]]; then
      k6_source="$(jq -r '.source // ""' "$run_dir/k6-summary.json")"
      k6_status="$(jq -r '.status // ""' "$run_dir/k6-summary.json")"
      iterations="$(jq -r '.iterations // -1' "$run_dir/k6-summary.json")"
      dropped="$(jq -r '.dropped_iterations // "null"' "$run_dir/k6-summary.json")"
    fi
    if [[ -n "$k6_source" && "$k6_source" != "missing" && "$k6_status" != "N/A" ]]; then
      add_status_check k6_summary true "source=$k6_source status_metric=${k6_status:-n/a} iterations=${iterations:-n/a}"
    else
      add_status_check k6_summary false "k6 summary missing or N/A (source='${k6_source:-missing}')"
      add_status_reason "k6 summary missing or N/A"
    fi
    if [[ "$iterations" =~ ^[0-9]+$ ]] && ((iterations > 0)); then
      add_status_check workload true "iterations=$iterations"
    else
      add_status_check workload false "no workload executed (iterations=${iterations:-unavailable})"
      add_status_reason "no workload executed (iterations=${iterations:-unavailable})"
    fi

    local harness_dropped="null" sizing_json="null" actual_seed="" harness_run_seed_present="false" actual_schedule_hash=""
    if [[ -s "$run_dir/harness-summary.json" ]]; then
      harness_dropped="$(jq -r '(.arrivalCorrection.dropped // .metrics.dropped_iterations // "null")' "$run_dir/harness-summary.json" 2>/dev/null || echo null)"
      sizing_json="$(jq -c '.sizing // null' "$run_dir/harness-summary.json" 2>/dev/null || echo null)"
      actual_seed="$(jq -r '.run.seed // empty' "$run_dir/harness-summary.json" 2>/dev/null || true)"
      harness_run_seed_present="$(jq -r 'if .run.seed == null then "false" else "true" end' "$run_dir/harness-summary.json" 2>/dev/null || echo false)"
      actual_schedule_hash="$(jq -r '.run.schedule.scheduleHash // .run.schedule.schedule_hash // empty' "$run_dir/harness-summary.json" 2>/dev/null || true)"
    fi
    if [[ -n "$actual_schedule_hash" && "$actual_schedule_hash" == "$plan_schedule_hash" ]]; then
      add_status_check schedule_hash true "plan=$plan_schedule_hash harness=$actual_schedule_hash"
    else
      add_status_check schedule_hash false "plan=$plan_schedule_hash harness=${actual_schedule_hash:-missing}"
      add_status_error "schedule_hash" "harness schedule hash does not match the plan (shell overrides or a different schedule)" "plan=$plan_schedule_hash harness=${actual_schedule_hash:-missing}"
      add_status_reason "schedule hash mismatch: harness=${actual_schedule_hash:-missing} plan=$plan_schedule_hash"
    fi
    local max_vus="${BENCH_MAX_VUS:-<unset>}"
    local delivery_ok=1 delivery_detail delivery_state plateau_mode=0
    if is_plateau_comparative_mode "${mode:-defense}" "${abort_slo:-0}" "$run_kind"; then
      plateau_mode=1
    fi
    delivery_detail="dropped_iterations=${dropped:-unavailable} harness_dropped=${harness_dropped} BENCH_MAX_VUS=$max_vus sizing=$sizing_json"
    delivery_state="$(classify_load_delivery "${dropped:-}" "$harness_dropped")"
    case "$delivery_state" in
      ok) ;;
      unverifiable)
        delivery_ok=0
        delivery_detail="cannot verify arrivals: dropped_iterations=${dropped:-unavailable}; $delivery_detail" ;;
      non_numeric)
        delivery_ok=0
        delivery_detail="dropped_iterations is not numeric ($dropped); $delivery_detail" ;;
      dropped)
        # In comparative plateau modes (knee/defense, abort_on_slo=false) the
        # per-plateau dropped_iterations<1% gate governs the knee; numeric
        # drops at over-capacity plateaus are not a load-delivery failure.
        if [[ "$plateau_mode" != "1" ]]; then
          delivery_ok=0
        fi ;;
      *)
        delivery_ok=0
        delivery_detail="unknown delivery state '$delivery_state'; $delivery_detail" ;;
    esac
    if [[ "$delivery_ok" == "1" && "$plateau_mode" == "1" && "$delivery_state" == "dropped" ]]; then
      add_status_check load_delivery true "dropped arrivals observed (k6=${dropped}, harness=${harness_dropped}); per-plateau dropped_iterations<1% gate governs knee; $delivery_detail"
    elif [[ "$delivery_ok" == "1" ]]; then
      add_status_check load_delivery true "no dropped arrivals; $delivery_detail"
    else
      add_status_check load_delivery false "load delivery failed or unverifiable; capacity/throughput claims invalid: $delivery_detail"
      add_status_error "load_delivery" "dropped or unverifiable arrivals (open-loop load not proven delivered)" "$delivery_detail"
      add_status_reason "load delivery failure: dropped/unverifiable arrivals (dropped_iterations=${dropped:-unavailable})"
    fi
    local vu_ok=1
    if [[ "$max_vus" != "<unset>" ]]; then
      vu_ok="$delivery_ok"
      add_status_check vu_sizing "$vu_ok" \
        "explicit safety BENCH_MAX_VUS=$max_vus recorded; observed_service_times=not wired; harness sizing=$sizing_json; dropped=$dropped"
    else
      vu_ok="$delivery_ok"
      add_status_check vu_sizing "$vu_ok" \
        "VU sizing from harness session model (BENCH_MAX_VUS unset); harness sizing=$sizing_json; dropped=$dropped"
    fi

    if [[ -n "$seed" && "$seed_source" != "harness_default" ]]; then
      if [[ "$harness_run_seed_present" == "true" && "$actual_seed" == "$seed" ]]; then
        add_status_check seed true "plan_seed=$seed harness_seed=$actual_seed source=$seed_source"
      else
        add_status_check seed false "plan_seed=$seed harness_seed=${actual_seed:-missing} (seed mismatch or missing)"
        add_status_error "seed_mismatch" "harness seed does not match plan seed" "plan=$seed actual=${actual_seed:-missing}"
        add_status_reason "seed mismatch: harness=${actual_seed:-missing} plan=$seed"
      fi
    elif [[ "$harness_run_seed_present" == "true" ]]; then
      add_status_check seed true "no plan seed; harness_seed=$actual_seed source=${seed_source}"
    else
      add_status_check seed false "harness summary has no run.seed and plan has no seed"
      add_status_reason "seed provenance missing"
    fi

    if [[ "$platform" == "mock" ]]; then
      add_status_check driver_verified true "mock platform: no adapter-driver"
    elif [[ -s "$run_dir/driver-placement.json" ]] \
      && [[ "$(jq -r '.verified' "$run_dir/driver-placement.json")" == "true" ]] \
      && [[ "$(jq -r '.out_of_budget' "$run_dir/driver-placement.json")" == "false" ]]; then
      add_status_check driver_verified true "adapter-driver verified in $(jq -r '.cgroup_parent' "$run_dir/driver-placement.json")"
    else
      add_status_check driver_verified false "adapter-driver placement not verified; driver may be out of generator budget"
      add_status_reason "adapter-driver placement not verified in generator slice"
    fi

    # Write a provisional status before report.js so the report segregates any
    # invalid/aborted/chaos-failed/load-failed run instead of rendering it as
    # clean evidence (report prefers status.json over verdict.status).
    local provisional_state="$run_kind"
    if ((STATUS_FAILED)); then
      provisional_state="invalid"
    fi
    write_run_status "$provisional_state" "$run_dir" "{}"
    sync_verdict_status "$run_dir"
    run_collector report node "$SCRIPT_DIR/report.js" --run-dir "$run_dir" --out-dir "$run_dir"

    local final_state="$run_kind"
    if ((STATUS_FAILED)); then
      final_state="invalid"
    fi
    local extra
    extra="$(jq -n \
      --argjson run "$STATUS_RUN_JSON" \
      --argjson k6_window "$(jq -c . "$run_dir/k6-window.json" 2>/dev/null || echo null)" \
      --argjson driver "$(jq -c . "$run_dir/driver-placement.json" 2>/dev/null || echo null)" \
      --argjson chaos "$(jq -c . "$run_dir/chaos.status.json" 2>/dev/null || echo null)" \
      --argjson cgroup_ok "$(jq -r '.ok // false' "$run_dir/cgroup-verify.json" 2>/dev/null || echo false)" \
      '{run: $run, k6_window: $k6_window, driver: $driver, chaos: $chaos,
        cgroup_verified: $cgroup_ok,
        artifacts: {manifest: "manifest.json", config: "config.json",
          cgroup_verify: "cgroup-verify.json", k6_window: "k6-window.json",
          driver_placement: "driver-placement.json", chaos_status: "chaos.status.json",
          k6_summary: "k6-summary.json", resources: "resources.jsonl", verdict: "verdict.json"}}')"
    STATUS_EXTRA_JSON="$extra"
    write_run_status "$final_state" "$run_dir" "$extra"
    sync_verdict_status "$run_dir"
    STATUS_FINAL=1
    STATUS_ACTIVE_DIR=""
    clear_adapter_env_for_run
    if [[ "$final_state" == "invalid" ]]; then
      local reason_summary=""
      reason_summary="$(jq -r '.reasons | join("; ")' "$run_dir/status.json" 2>/dev/null || true)"
      die "run $run_dir is invalid: ${reason_summary:-see status.json}"
    fi
    log "cooldown ${cooldown}s"
    run_cmd sleep "$cooldown"
  done < <(jq -r '.steps[] | [
      .index, .phase, .platform, .profile, .repetition, .status, .duration_seconds,
      (.families | join("+")), (.run_profile // ""), (.ramp_profile // ""),
      (if .abort_on_slo then "1" else "0" end),
      (.journey_profile // ""), (.journey_abandon_scale // ""),
      (.payment_fault_rate // ""), (.payment_fault_seed // ""),
      (.flash.probability // ""), ((.flash.multiplier // []) | join(",")),
      ((.flash.duration // []) | join(",")),
      (.fault_windows // [] | tojson),
      (.seed // ""),
      (.tier // ""),
      (.mode // "")
    ] | map(tostring) | join("\u001f")' "$plan_file")

  if [[ -n "$current_platform" ]]; then
    run_cmd "$0" down "$current_platform"
  fi
  trap - EXIT INT TERM
}

# --------------------------------------------------------------------------
# dispatch
# --------------------------------------------------------------------------

if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then
  COMMAND="${1:-help}"
  shift || true
  case "$COMMAND" in
    up) cmd_up "$@" ;;
    down) cmd_down "$@" ;;
    status) cmd_status "$@" ;;
    dataset) cmd_dataset "$@" ;;
    plan) exec node "$SCRIPT_DIR/plan.js" "$@" ;;
    run) cmd_run "$@" ;;
    collect) exec node "$SCRIPT_DIR/collect.js" "$@" ;;
    manifest) exec node "$SCRIPT_DIR/manifest.js" "$@" ;;
    verdict) exec node "$SCRIPT_DIR/verdict.js" "$@" ;;
    report) exec node "$SCRIPT_DIR/report.js" "$@" ;;
    help|-h|--help) usage ;;
    *) die "unknown command '$COMMAND' (see: bench.sh help)" ;;
  esac
fi
# Sourcing this file for its helpers (tests) must not inherit the non-zero
# status of a false [[ ... ]] guard under `set -e`.
:
