#!/usr/bin/env bash
# chaos.sh - safe, standalone chaos timeline executor.
#
# Runs a fault timeline against one running bench-<platform> stack and records
# every action in <run-dir>/chaos.jsonl, plus a machine-readable
# <run-dir>/chaos.status.json summary ({status: ok|error|aborted, reasons[],
# applied/restored/error counts, anchor_epoch/anchor_source}). It never
# removes containers, volumes or data: killed containers are started again,
# netem is removed only if this script added it, and the database only has its
# backends terminated.
#
# Usage:
#   chaos.sh --run-dir DIR --timeline FILE [--platform P] [--dry-run]
#   chaos.sh --run-dir DIR --timeline FILE [--platform P] --validate-only
#   chaos.sh --run-dir DIR --timeline FILE [--anchor-epoch EPOCH | --anchor-file FILE]
#
#   --run-dir DIR      required; an existing run directory. The platform is read
#                      from DIR/config.json unless --platform is given.
#   --timeline FILE    required; YAML or JSON (YAML needs the system js-yaml).
#   --platform P       bench platform whose compose project is targeted.
#   --anchor-epoch S   epoch seconds that timeline t=0 is anchored to (the k6
#                      load start). Without it the timeline anchors to script
#                      start, which is recorded as anchor_source=script_start.
#   --anchor-file FILE wait (up to CHAOS_ANCHOR_TIMEOUT, default 30s) for FILE
#                      to contain the k6 start epoch, then anchor to it.
#   --dry-run          validate, print the schedule and commands, change nothing.
#   --validate-only    validate and print normalized events as JSON, then exit.
#
# Timeline (JSON; YAML is the same shape):
#   {
#     "version": 1,
#     "events": [
#       {"fault": "db_latency", "at": "3m", "duration": "2m", "target": "db",
#        "latency_ms": 100, "jitter_ms": 10},
#       {"fault": "kill_worker", "at": "6m", "duration": "1m", "target": "worker"},
#       {"fault": "kill_redis", "at": "9m", "duration": "1m", "target": "redis"},
#       {"fault": "terminate_db_backends", "at": "12m", "target": "db"},
#       {"fault": "restart_backend", "at": "15m", "target": "backend"}
#     ]
#   }
#
# Supported faults (target is a compose service, fixed per fault):
#   db_latency            tc netem delay on the db container's interface
#   kill_worker           stop the celery worker container for the window
#   kill_redis            stop the redis container for the window
#   terminate_db_backends terminate PostgreSQL backends (no data is touched)
#   restart_backend       docker restart of the backend container
#
# Safety rules (all enforced before any action):
#   * --run-dir and --timeline are mandatory; the run directory must exist.
#   * unknown faults, negative times, unbounded latency or >50 events are refused.
#   * the whole timeline must end within 2 hours; reversible windows on the same
#     target may not overlap.
#   * every target container must already be running (no partial chaos).
#   * db_latency requires tc + ip, a NET_ADMIN capability (probed with a
#     loopback netem add/delete and the CapEff bit) and refuses to clobber an
#     existing netem (or any non-default root qdisc) on the interface.
#   * terminate_db_backends requires psql in the db container.
#   * an EXIT/INT/TERM trap restores netem and starts every stopped container.
#
# It can run alongside `bench.sh run` (bench.sh starts it just before k6 with
# --anchor-file so t=0 is the k6 start) or wrap a run from another shell. It
# never starts load and never deploys a stack itself.

set -euo pipefail

MAX_EVENTS="${CHAOS_MAX_EVENTS:-50}"
MAX_TIMELINE_SECONDS="${CHAOS_MAX_TIMELINE_SECONDS:-7200}"
MAX_DB_LATENCY_MS="${CHAOS_MAX_DB_LATENCY_MS:-2000}"
MAX_DB_LATENCY_WINDOW="${CHAOS_MAX_DB_LATENCY_WINDOW:-600}"
MAX_KILL_WINDOW="${CHAOS_MAX_KILL_WINDOW:-600}"
ANCHOR_TIMEOUT="${CHAOS_ANCHOR_TIMEOUT:-30}"

log()  { printf '[chaos] %s\n' "$*" >&2; }
warn() { printf '[chaos] WARN: %s\n' "$*" >&2; }
die()  { printf '[chaos] ERROR: %s\n' "$*" >&2; exit 1; }

require_cmd() { command -v "$1" >/dev/null 2>&1 || die "required command not found: $1"; }

usage() {
  sed -n '2,63p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
}

utc_stamp() { date -u '+%Y-%m-%dT%H:%M:%SZ'; }

to_seconds() {
  local value=$1
  [[ -n "$value" ]] || { printf '0'; return 0; }
  if [[ "$value" =~ ^([0-9]+)(s|m|h)?$ ]]; then
    local n=${BASH_REMATCH[1]} unit=${BASH_REMATCH[2]:-s}
    case "$unit" in
      s) printf '%s' "$n" ;;
      m) printf '%s' "$((n * 60))" ;;
      h) printf '%s' "$((n * 3600))" ;;
    esac
    return 0
  fi
  return 1
}

# --- arguments --------------------------------------------------------------
RUN_DIR=""
TIMELINE=""
PLATFORM=""
DRY_RUN=0
VALIDATE_ONLY=0
ANCHOR_EPOCH=""
ANCHOR_FILE=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --run-dir) RUN_DIR="${2:?--run-dir needs a directory}"; shift 2 ;;
    --timeline) TIMELINE="${2:?--timeline needs a file}"; shift 2 ;;
    --platform) PLATFORM="${2:?--platform needs a value}"; shift 2 ;;
    --anchor-epoch) ANCHOR_EPOCH="${2:?--anchor-epoch needs epoch seconds}"; shift 2 ;;
    --anchor-file) ANCHOR_FILE="${2:?--anchor-file needs a file}"; shift 2 ;;
    --dry-run) DRY_RUN=1; shift ;;
    --validate-only) VALIDATE_ONLY=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) die "unexpected argument: $1" ;;
  esac
done

[[ -n "$RUN_DIR" ]] || die "refusing to run without --run-dir (explicit run directory is required)"
[[ -n "$TIMELINE" ]] || die "refusing to run without --timeline (explicit fault timeline is required)"
[[ -d "$RUN_DIR" ]] || die "run directory not found: $RUN_DIR"
[[ -f "$TIMELINE" ]] || die "timeline not found: $TIMELINE"
RUN_DIR="$(cd "$RUN_DIR" && pwd)"
TIMELINE="$(cd "$(dirname "$TIMELINE")" && pwd)/$(basename "$TIMELINE")"
CHAOS_LOG="$RUN_DIR/chaos.jsonl"
CHAOS_STATUS="$RUN_DIR/chaos.status.json"

if [[ -n "$ANCHOR_EPOCH" ]]; then
  [[ "$ANCHOR_EPOCH" =~ ^[0-9]+$ ]] || die "--anchor-epoch must be integer epoch seconds (got '$ANCHOR_EPOCH')"
fi

if [[ -z "$PLATFORM" && -f "$RUN_DIR/config.json" ]]; then
  require_cmd jq
  PLATFORM="$(jq -r '.platform // empty' "$RUN_DIR/config.json")"
fi
[[ -n "$PLATFORM" ]] || die "no platform: pass --platform or initialize the run with collect.js init"

preflight_fail_early() {
  local reason=$1
  if [[ "$DRY_RUN" == "0" && "$VALIDATE_ONLY" == "0" ]]; then
    jq -cn --arg ts "$(utc_stamp)" --arg reason "$reason" --arg platform "$PLATFORM" \
      --arg timeline "$TIMELINE" \
      '{ts: $ts, action: "preflight", fault: "preflight", target: "-", status: "error",
        reason: $reason, anchor_epoch: null, anchor_source: null}' >> "$CHAOS_LOG" || true
    jq -n --arg platform "$PLATFORM" --arg timeline "$TIMELINE" --arg reason "$reason" \
      --arg finished_at "$(utc_stamp)" \
      '{schema: "commerce-bench/chaos-status/1", platform: $platform, timeline: $timeline,
        status: "error", reasons: [$reason], applied: 0, restored: 0, errors: 1, events: 1,
        anchor_epoch: null, anchor_source: null, finished_at: $finished_at, log: "chaos.jsonl"}' \
      > "$CHAOS_STATUS"
  fi
  die "$reason"
}

# --- parse the timeline (YAML or JSON) ---------------------------------------
require_cmd jq
TIMELINE_JSON=""
if jq -e . "$TIMELINE" >/dev/null 2>&1; then
  TIMELINE_JSON="$(jq -c . "$TIMELINE")"
else
  require_cmd node
  TIMELINE_JSON="$(node -e '
    const fs = require("fs");
    let yaml;
    try { yaml = require("js-yaml"); }
    catch (error) { console.error("js-yaml is required to read YAML timelines: " + error.message); process.exit(2); }
    const doc = yaml.load(fs.readFileSync(process.argv[1], "utf8"));
    process.stdout.write(JSON.stringify(doc));
  ' "$TIMELINE")" || die "could not parse timeline: $TIMELINE (YAML needs the system js-yaml)"
fi

EVENT_ROWS="$(jq -r '
  (.events // .faults // .fault_windows // .) as $events
  | if ($events | type) != "array" then error("timeline needs an events array") else
      $events | to_entries[]
      | [
          .key,
          (.value.fault // .value.kind // ""),
          (.value.at // .value.start // 0),
          (.value.duration // 0),
          (if (.value.target // "") == "" then "-" else .value.target end),
          (.value.latency_ms // "-"),
          (.value.jitter_ms // "-"),
          (if (.value.interface // "") == "" then "-" else .value.interface end)
        ] | @tsv
    end
' <<<"$TIMELINE_JSON")" || die "invalid timeline structure: $TIMELINE"

[[ -n "$EVENT_ROWS" ]] || die "timeline has no events: $TIMELINE"
EVENT_COUNT="$(printf '%s\n' "$EVENT_ROWS" | wc -l | tr -d ' ')"
((EVENT_COUNT <= MAX_EVENTS)) || die "timeline has $EVENT_COUNT events (max $MAX_EVENTS)"

declare -a SCHEDULE=()
declare -a WINDOWS=()
MAX_END=0

validate_fault() {
  case "$1" in
    db_latency|kill_worker|kill_redis|terminate_db_backends|restart_backend) return 0 ;;
    *) return 1 ;;
  esac
}

expected_target() {
  case "$1" in
    db_latency|terminate_db_backends) printf 'db' ;;
    kill_worker) printf 'worker' ;;
    kill_redis) printf 'redis' ;;
    restart_backend) printf 'backend' ;;
  esac
}

while IFS=$'\t' read -r index fault at_raw duration_raw target latency_raw jitter_raw iface_raw; do
  [[ -n "$index" ]] || continue
  validate_fault "$fault" || die "event $index: unknown fault '$fault'"
  at="$(to_seconds "$at_raw")" || die "event $index: invalid at '$at_raw' (use seconds or 30s/2m/1h)"
  duration="$(to_seconds "$duration_raw")" || die "event $index: invalid duration '$duration_raw'"
  ((at >= 0)) || die "event $index: at must be >= 0"
  expected="$(expected_target "$fault")"
  [[ "$iface_raw" == "-" ]] && iface_raw=""
  [[ "$latency_raw" == "-" ]] && latency_raw=""
  [[ "$jitter_raw" == "-" ]] && jitter_raw=""
  if [[ -z "$target" || "$target" == "-" ]]; then target="$expected"; fi
  [[ "$target" == "$expected" ]] || die "event $index: $fault targets '$expected', not '$target'"
  [[ "$target" =~ ^[A-Za-z0-9_.-]+$ ]] || die "event $index: unsafe target '$target'"

  case "$fault" in
    db_latency)
      ((duration > 0 && duration <= MAX_DB_LATENCY_WINDOW)) || die "event $index: db_latency duration must be 1..${MAX_DB_LATENCY_WINDOW}s"
      [[ "$latency_raw" =~ ^[0-9]+$ ]] || die "event $index: db_latency needs an integer latency_ms"
      ((latency_raw >= 1 && latency_raw <= MAX_DB_LATENCY_MS)) || die "event $index: latency_ms must be 1..${MAX_DB_LATENCY_MS}"
      jitter=0
      if [[ -n "$jitter_raw" ]]; then
        [[ "$jitter_raw" =~ ^[0-9]+$ ]] || die "event $index: jitter_ms must be an integer"
        jitter="$jitter_raw"
        ((jitter <= 500)) || die "event $index: jitter_ms must be <= 500"
      fi
      WINDOWS+=("$fault:$target:$at:$((at + duration))")
      SCHEDULE+=("START"$'\t'"$at"$'\t'"$index"$'\t'"$fault"$'\t'"$target"$'\t'"$duration"$'\t'"$latency_raw"$'\t'"$jitter"$'\t'"${iface_raw:-}")
      SCHEDULE+=("RESTORE"$'\t'"$((at + duration))"$'\t'"$index"$'\t'"$fault"$'\t'"$target"$'\t'"0"$'\t'"0"$'\t'"0"$'\t'"")
      ;;
    kill_worker|kill_redis)
      ((duration > 0 && duration <= MAX_KILL_WINDOW)) || die "event $index: $fault duration must be 1..${MAX_KILL_WINDOW}s"
      WINDOWS+=("$fault:$target:$at:$((at + duration))")
      SCHEDULE+=("START"$'\t'"$at"$'\t'"$index"$'\t'"$fault"$'\t'"$target"$'\t'"$duration"$'\t'"0"$'\t'"0"$'\t'"")
      SCHEDULE+=("RESTORE"$'\t'"$((at + duration))"$'\t'"$index"$'\t'"$fault"$'\t'"$target"$'\t'"0"$'\t'"0"$'\t'"0"$'\t'"")
      ;;
    terminate_db_backends|restart_backend)
      SCHEDULE+=("START"$'\t'"$at"$'\t'"$index"$'\t'"$fault"$'\t'"$target"$'\t'"0"$'\t'"0"$'\t'"0"$'\t'"")
      ;;
  esac
  end=$((at + duration))
  ((end > MAX_END)) && MAX_END=$end
done <<<"$EVENT_ROWS"

((MAX_END <= MAX_TIMELINE_SECONDS)) || die "timeline ends at ${MAX_END}s (max ${MAX_TIMELINE_SECONDS}s)"

# Reject overlapping reversible windows on the same target: a single restore
# would otherwise lift a netem/container window that is still supposed to run.
if ((${#WINDOWS[@]} > 1)); then
  for ((i = 0; i < ${#WINDOWS[@]}; i += 1)); do
    IFS=: read -r f1 t1 s1 e1 <<<"${WINDOWS[$i]}"
    for ((j = i + 1; j < ${#WINDOWS[@]}; j += 1)); do
      IFS=: read -r f2 t2 s2 e2 <<<"${WINDOWS[$j]}"
      if [[ "$t1" == "$t2" && "$s1" -lt "$e2" && "$s2" -lt "$e1" ]]; then
        die "overlapping windows on $t1: $f1 [$s1,$e1) and $f2 [$s2,$e2)"
      fi
    done
  done
fi

if [[ "$VALIDATE_ONLY" == "1" ]]; then
  jq -n \
    --arg platform "$PLATFORM" \
    --arg anchor_epoch "${ANCHOR_EPOCH:-}" \
    --arg anchor_file "${ANCHOR_FILE:-}" \
    --argjson events "$(printf '%s\n' "${SCHEDULE[@]}" | jq -R -s 'split("\n") | map(select(length > 0) | split("\t") | {action: .[0], at: (.[1]|tonumber), index: (.[2]|tonumber), fault: .[3], target: .[4], duration: (.[5]|tonumber), latency_ms: (.[6]|tonumber), jitter_ms: (.[7]|tonumber)})')" \
    '{version: 1, platform: $platform, valid: true, anchor_epoch: (if $anchor_epoch == "" then null else ($anchor_epoch|tonumber) end), anchor_file: (if $anchor_file == "" then null else $anchor_file end), schedule: $events}'
  exit 0
fi

# Placeholder status for real executions: a crash or preflight failure must
# never leave chaos without a status file.
if [[ "$DRY_RUN" == "0" ]]; then
  : > "$CHAOS_LOG"
  jq -n --arg timeline "$TIMELINE" --arg started_at "$(utc_stamp)" --arg platform "$PLATFORM" \
    '{schema: "commerce-bench/chaos-status/1", platform: $platform, status: "error",
      reasons: ["chaos timeline did not finish (placeholder status)"],
      applied: 0, restored: 0, errors: 0, events: 0, timeline: $timeline,
      started_at: $started_at, anchor_epoch: null, anchor_source: null}' \
    > "$CHAOS_STATUS"
fi

# --- preflight --------------------------------------------------------------
if [[ "$DRY_RUN" == "0" ]]; then
  require_cmd docker
  : > "$CHAOS_LOG"
fi

declare -A SERVICE_CONTAINER=()
for target in $(printf '%s\n' "${SCHEDULE[@]}" | cut -f5 | sort -u); do
  if [[ "$DRY_RUN" == "1" ]]; then
    SERVICE_CONTAINER["$target"]="<${target} container of bench-${PLATFORM}>"
    continue
  fi
  container="$(docker ps --filter "label=com.docker.compose.project=bench-${PLATFORM}" \
    --filter "label=com.docker.compose.service=${target}" --format '{{.Names}}' | head -n1)"
  # The logical chaos target "db" may be named postgres/mysql/mariadb in an
  # adapter compose file. Resolve the actual database service instead of
  # silently declaring chaos unsupported on those platforms.
  if [[ -z "$container" && "$target" == "db" ]]; then
    for candidate in postgres mysql mariadb database; do
      container="$(docker ps --filter "label=com.docker.compose.project=bench-${PLATFORM}" \
        --filter "label=com.docker.compose.service=${candidate}" --format '{{.Names}}' | head -n1)"
      [[ -n "$container" ]] && break
    done
  fi
  [[ -n "$container" ]] || preflight_fail_early "no running '$target' container in bench-${PLATFORM}; refusing partial chaos"
  SERVICE_CONTAINER["$target"]="$container"
done

needs_db_tools=0
needs_psql=0
while IFS=$'\t' read -r action _ _ fault _ _ _ _ _; do
  [[ "$action" == "START" ]] || continue
  [[ "$fault" == "db_latency" ]] && needs_db_tools=1
  [[ "$fault" == "terminate_db_backends" ]] && needs_psql=1
done < <(printf '%s\n' "${SCHEDULE[@]}")

DB_CONTAINER="${SERVICE_CONTAINER[db]:-}"
if [[ "$DRY_RUN" == "0" && "$needs_db_tools" == "1" ]]; then
  docker exec "$DB_CONTAINER" sh -lc 'command -v tc >/dev/null && command -v ip >/dev/null' \
    || preflight_fail_early "db container $DB_CONTAINER lacks tc/ip (iproute2); cannot apply netem. Use a chaos-capable database image with iproute2, or drop db_latency from the timeline. NET_ADMIN is already granted by runner/compose/chaos.${PLATFORM}.compose.yml when BENCH_CHAOS_COMPOSE=1."
fi
if [[ "$DRY_RUN" == "0" && "$needs_psql" == "1" ]]; then
  docker exec "$DB_CONTAINER" sh -lc 'command -v psql >/dev/null' \
    || preflight_fail_early "db container has no psql; cannot terminate backends"
fi

# --- status / logging -------------------------------------------------------
declare -A NETEM_IFACE=()
declare -A STOPPED_CONTAINERS=()
RESTORING=0
ABORTED=0
START_EPOCH=0
ANCHOR_SOURCE="unresolved"
CHAOS_STARTED_AT="$(utc_stamp)"

write_chaos_status() {
  local forced=${1:-} tmp="${CHAOS_STATUS}.tmp"
  [[ -f "$CHAOS_LOG" ]] || : > "$CHAOS_LOG"
  jq -s \
    --arg forced "$forced" \
    --argjson anchor_epoch "$START_EPOCH" \
    --arg anchor_source "$ANCHOR_SOURCE" \
    --arg timeline "$TIMELINE" \
    --arg started_at "$CHAOS_STARTED_AT" \
    --arg finished_at "$(utc_stamp)" \
    --arg platform "$PLATFORM" \
    '
    . as $rows
    | ([$rows[] | select(.status == "error")]) as $errors
    | {
        schema: "commerce-bench/chaos-status/1",
        platform: $platform,
        timeline: $timeline,
        status: (
          if $forced != "" then $forced
          elif ($errors | length) > 0 then "error"
          else "ok"
          end
        ),
        reasons: [$errors[] | "\(.action) \(.fault) \(.target): \(.reason // "error")"],
        applied: ([$rows[] | select(.action == "apply" and .status == "ok")] | length),
        restored: ([$rows[] | select(.action == "restore" and .status == "ok")] | length),
        errors: ($errors | length),
        events: ($rows | length),
        faults: ($rows | group_by(.fault) | map({
          key: (.[0].fault // "unknown"),
          value: {
            applied: ([.[] | select(.action == "apply" and .status == "ok")] | length),
            restored: ([.[] | select(.action == "restore" and .status == "ok")] | length),
            errors: ([.[] | select(.status == "error")] | length)
          }
        }) | from_entries),
        anchor_epoch: $anchor_epoch,
        anchor_source: $anchor_source,
        started_at: $started_at,
        finished_at: $finished_at,
        log: "chaos.jsonl"
      }
    ' "$CHAOS_LOG" > "$tmp"
  mv "$tmp" "$CHAOS_STATUS"
}

log_chaos() {
  local action=$1 fault=$2 target=$3 at=$4 duration=$5 status=$6 reason=$7
  jq -cn \
    --arg ts "$(utc_stamp)" \
    --arg action "$action" --arg fault "$fault" --arg target "$target" \
    --arg status "$status" --arg reason "$reason" \
    --argjson at "$at" --argjson duration "$duration" \
    --argjson anchor_epoch "$START_EPOCH" \
    --arg anchor_source "$ANCHOR_SOURCE" \
    '{ts: $ts, action: $action, fault: $fault, target: $target, at_seconds: $at,
      duration_seconds: $duration, status: $status,
      anchor_epoch: $anchor_epoch, anchor_source: $anchor_source,
      reason: (if $reason == "" then null else $reason end)}' >>"$CHAOS_LOG"
}

preflight_fail() {
  local reason=$1
  log_chaos preflight preflight - 0 0 error "$reason"
  write_chaos_status error
  die "$reason"
}

restore_netem() {
  local container=$1 iface=${NETEM_IFACE[$1]:-}
  [[ -n "$iface" ]] || return 0
  if ! docker exec "$container" tc qdisc del dev "$iface" root >/dev/null 2>&1; then
    log_chaos restore db_latency "$container" 0 0 error "could not remove netem from $iface"
    warn "could not remove netem from $iface on $container; remove it by hand"
    unset 'NETEM_IFACE[$container]'
    return 0
  fi
  local kind
  kind="$(docker exec "$container" sh -lc "tc qdisc show dev '$iface' root 2>/dev/null | awk 'NR==1{print \$2}'" 2>/dev/null || true)"
  if [[ "$kind" == "netem" ]]; then
    log_chaos restore db_latency "$container" 0 0 error "netem still present on $iface after delete"
    warn "netem still present on $iface on $container"
  else
    log_chaos restore db_latency "$container" 0 0 ok "removed netem from $iface"
  fi
  unset 'NETEM_IFACE[$container]'
}

restore_container() {
  local container=$1 running
  [[ -n "${STOPPED_CONTAINERS[$container]:-}" ]] || return 0
  running="$(docker inspect -f '{{.State.Running}}' "$container" 2>/dev/null || printf 'false')"
  if [[ "$running" == "true" ]]; then
    log_chaos restore container "$container" 0 0 ok "already running"
  elif docker start "$container" >/dev/null 2>&1; then
    log_chaos restore container "$container" 0 0 ok "started again"
  else
    log_chaos restore container "$container" 0 0 error "docker start failed"
    warn "could not start $container again; start it by hand"
  fi
  unset 'STOPPED_CONTAINERS[$container]'
}

restore_all() {
  [[ "$RESTORING" == "0" ]] || return 0
  RESTORING=1
  local container
  if ((${#NETEM_IFACE[@]})); then
    for container in "${!NETEM_IFACE[@]}"; do restore_netem "$container" || true; done
  fi
  if ((${#STOPPED_CONTAINERS[@]})); then
    for container in "${!STOPPED_CONTAINERS[@]}"; do restore_container "$container" || true; done
  fi
  RESTORING=0
}

on_exit() {
  restore_all
  if [[ "$ABORTED" == "1" ]]; then
    write_chaos_status aborted || true
  else
    write_chaos_status || true
  fi
}

if [[ "$DRY_RUN" == "0" ]]; then
  # Placeholder: a crashed chaos process must never look clean.
  jq -n --arg timeline "$TIMELINE" --arg started_at "$CHAOS_STARTED_AT" \
    '{schema: "commerce-bench/chaos-status/1", status: "error",
      reasons: ["chaos timeline started but did not finish; placeholder status"],
      applied: 0, restored: 0, errors: 0, events: 0, timeline: $timeline,
      started_at: $started_at, anchor_epoch: null, anchor_source: null}' \
    > "$CHAOS_STATUS"
  trap on_exit EXIT
  trap 'ABORTED=1; exit 130' INT
  trap 'ABORTED=1; exit 143' TERM
fi

# --- capability preflight (before any fault action) -------------------------
container_is_default_qdisc() {
  case "$1" in
    noqueue|noop|pfifo_fast|fq_codel|fq|mq|pfifo|bfifo) return 0 ;;
    *) return 1 ;;
  esac
}

container_lacks_net_admin_reason() {
  local container=$1 cap padded nib
  if docker exec "$container" sh -lc \
    'tc qdisc add dev lo root netem delay 0ms >/dev/null 2>&1 && tc qdisc del dev lo root >/dev/null 2>&1'; then
    printf ''
    return 0
  fi
  cap="$(docker exec "$container" sh -lc "awk '/^CapEff:/ {print \$2}' /proc/self/status" 2>/dev/null | tr -d ' \r\n' || true)"
  if [[ -n "$cap" ]]; then
    padded="$(printf '%016s' "$cap" | tr ' ' '0')"
    nib="${padded:${#padded}-4:1}"
    case "${nib,,}" in
      1|3|5|7|9|b|d|f) return 0 ;;
    esac
    printf 'CAP_NET_ADMIN (bit 12) is not set in CapEff=%s' "$cap"
    return 0
  fi
  printf 'loopback netem add/delete probe failed and /proc/self/status CapEff could not be read'
  return 0
}

if [[ "$DRY_RUN" == "0" && "$needs_db_tools" == "1" ]]; then
  reason="$(container_lacks_net_admin_reason "$DB_CONTAINER")"
  if [[ -n "$reason" ]]; then
    preflight_fail "db container $DB_CONTAINER lacks NET_ADMIN/tc netem capability for db_latency: $reason. The runner grants NET_ADMIN through runner/compose/chaos.${PLATFORM}.compose.yml only when BENCH_CHAOS_COMPOSE=1; if this stack was started without it, restart it via 'BENCH_CHAOS_COMPOSE=1 runner/bench.sh up $PLATFORM'."
  fi
fi

# --- anchor ----------------------------------------------------------------
resolve_anchor() {
  if [[ -n "$ANCHOR_EPOCH" ]]; then
    START_EPOCH="$ANCHOR_EPOCH"
    ANCHOR_SOURCE="--anchor-epoch"
    return 0
  fi
  if [[ -n "$ANCHOR_FILE" ]]; then
    local waited=0 value=""
    while (( waited < ANCHOR_TIMEOUT * 10 )); do
      if [[ -s "$ANCHOR_FILE" ]]; then
        value="$(tr -d ' \r\n' < "$ANCHOR_FILE")"
        if [[ "$value" =~ ^[0-9]+$ ]]; then
          START_EPOCH="$value"
          ANCHOR_SOURCE="anchor-file:$ANCHOR_FILE"
          return 0
        fi
      fi
      sleep 0.1
      waited=$((waited + 1))
    done
    preflight_fail "anchor file did not contain an epoch within ${ANCHOR_TIMEOUT}s: $ANCHOR_FILE"
  fi
  START_EPOCH="$(date +%s)"
  ANCHOR_SOURCE="script_start"
}

if [[ "$DRY_RUN" == "0" ]]; then
  resolve_anchor
else
  START_EPOCH="$(date +%s)"
  ANCHOR_SOURCE="dry_run_script_start"
fi

# --- execute ----------------------------------------------------------------
mapfile -t SORTED_SCHEDULE < <(printf '%s\n' "${SCHEDULE[@]}" | sort -t$'\t' -k2,2n -k3,3n)
LAST_AT=0
FAILURES=0

apply_event() {
  local at=$1 fault=$2 target=$3 duration=$4 latency=$5 jitter=$6 iface=$7
  local container="${SERVICE_CONTAINER[$target]}"
  case "$fault" in
    db_latency)
      [[ -n "$iface" ]] || iface="$(docker exec "$container" sh -lc "ip -o route show default | awk '{print \$5; exit}'")"
      [[ -n "$iface" ]] || { log_chaos apply "$fault" "$target" "$at" "$duration" error "no default interface"; FAILURES=$((FAILURES + 1)); return; }
      local kind
      kind="$(docker exec "$container" sh -lc "tc qdisc show dev '$iface' root 2>/dev/null | awk 'NR==1{print \$2}'" 2>/dev/null || true)"
      if [[ "$kind" == "netem" ]]; then
        log_chaos apply "$fault" "$target" "$at" "$duration" error "root qdisc on $iface is already netem; refusing to clobber someone else's netem"
        FAILURES=$((FAILURES + 1))
      elif [[ -z "$kind" ]]; then
        log_chaos apply "$fault" "$target" "$at" "$duration" error "could not read root qdisc on $iface"
        FAILURES=$((FAILURES + 1))
      elif ! container_is_default_qdisc "$kind"; then
        log_chaos apply "$fault" "$target" "$at" "$duration" error "root qdisc on $iface is '$kind' (not default); refusing to clobber"
        FAILURES=$((FAILURES + 1))
      elif docker exec "$container" tc qdisc add dev "$iface" root netem delay "${latency}ms" "${jitter}ms" >/dev/null 2>&1; then
        local after
        after="$(docker exec "$container" sh -lc "tc qdisc show dev '$iface' root 2>/dev/null | awk 'NR==1{print \$2}'" 2>/dev/null || true)"
        if [[ "$after" == "netem" ]]; then
          NETEM_IFACE["$container"]="$iface"
          log_chaos apply "$fault" "$target" "$at" "$duration" ok "netem ${latency}ms/${jitter}ms on $iface (was $kind)"
        else
          log_chaos apply "$fault" "$target" "$at" "$duration" error "tc qdisc add returned success but root qdisc is '$after' on $iface"
          docker exec "$container" tc qdisc del dev "$iface" root >/dev/null 2>&1 || true
          FAILURES=$((FAILURES + 1))
        fi
      else
        log_chaos apply "$fault" "$target" "$at" "$duration" error "tc qdisc add failed on $iface"
        FAILURES=$((FAILURES + 1))
      fi
      ;;
    kill_worker|kill_redis)
      if docker kill --signal TERM "$container" >/dev/null 2>&1; then
        STOPPED_CONTAINERS["$container"]=1
        log_chaos apply "$fault" "$target" "$at" "$duration" ok "docker kill --signal TERM"
      else
        log_chaos apply "$fault" "$target" "$at" "$duration" error "docker kill failed"
        FAILURES=$((FAILURES + 1))
      fi
      ;;
    terminate_db_backends)
      if docker exec -i "$container" sh -lc \
        'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -X -q -A -t -c "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid()"' >/dev/null 2>&1; then
        log_chaos apply "$fault" "$target" "$at" 0 ok "terminated database backends"
      else
        log_chaos apply "$fault" "$target" "$at" 0 error "pg_terminate_backend failed"
        FAILURES=$((FAILURES + 1))
      fi
      ;;
    restart_backend)
      if docker restart "$container" >/dev/null 2>&1; then
        log_chaos apply "$fault" "$target" "$at" 0 ok "docker restart"
      else
        log_chaos apply "$fault" "$target" "$at" 0 error "docker restart failed"
        FAILURES=$((FAILURES + 1))
      fi
      ;;
  esac
}

for row in "${SORTED_SCHEDULE[@]}"; do
  IFS=$'\t' read -r action at index fault target duration latency jitter iface <<<"$row"
  if [[ "$DRY_RUN" == "1" ]]; then
    delta=$((at - LAST_AT))
    LAST_AT=$at
    ((delta > 0)) && printf '[dry-run] sleep %ss\n' "$delta"
  else
    target_epoch=$((START_EPOCH + at))
    now_epoch="$(date +%s)"
    delta=$((target_epoch - now_epoch))
    ((delta > 0)) && sleep "$delta"
  fi
  if [[ "$action" == "RESTORE" ]]; then
    if [[ "$DRY_RUN" == "1" ]]; then
      case "$fault" in
        db_latency)
          printf '[dry-run] +%ss restore %s on %s: tc qdisc del dev <iface> root\n' "$at" "$fault" "$target" ;;
        *) printf '[dry-run] +%ss restore %s on %s\n' "$at" "$fault" "$target" ;;
      esac
    else
      case "$fault" in
        db_latency) restore_netem "${SERVICE_CONTAINER[$target]}" ;;
        kill_worker|kill_redis) restore_container "${SERVICE_CONTAINER[$target]}" ;;
      esac
    fi
  elif [[ "$DRY_RUN" == "1" ]]; then
    case "$fault" in
      db_latency)
        printf '[dry-run] +%ss apply %s on %s (%ss): tc qdisc add dev %s root netem delay %sms %sms (refuse if root qdisc is netem)\n' \
          "$at" "$fault" "$target" "$duration" "${iface:-<default-iface>}" "$latency" "$jitter" ;;
      kill_worker|kill_redis)
        printf '[dry-run] +%ss apply %s on %s (%ss): docker kill --signal TERM <container>\n' "$at" "$fault" "$target" "$duration" ;;
      terminate_db_backends)
        printf '[dry-run] +%ss apply %s on %s: psql pg_terminate_backend(pid)\n' "$at" "$fault" "$target" ;;
      restart_backend)
        printf '[dry-run] +%ss apply %s on %s: docker restart <container>\n' "$at" "$fault" "$target" ;;
    esac
  else
    apply_event "$at" "$fault" "$target" "$duration" "$latency" "$jitter" "$iface"
  fi
done

restore_all
if [[ "$DRY_RUN" == "0" ]]; then
  write_chaos_status
  trap - EXIT INT TERM
fi
if ((FAILURES > 0)); then
  die "$FAILURES chaos action(s) failed; see $CHAOS_LOG"
fi
if [[ "$DRY_RUN" == "1" ]]; then
  log "dry run complete; no actions were executed"
else
  log "timeline complete; actions recorded in $CHAOS_LOG"
fi
