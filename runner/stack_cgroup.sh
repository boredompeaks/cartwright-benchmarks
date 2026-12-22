#!/usr/bin/env bash
# stack_cgroup.sh - verify, inspect and (when the host permits) configure the
# SUT and generator cgroups.
#
# The SUT parent cgroup enforces the fairness budget for the whole platform
# stack (app, DB, cache, workers, and the shared Nginx edge proxy). Two tiers
# are supported; tier switching is a cgroup write, never a VM:
#
#   Tier A (default)         Tier B
#   cpu.max         200000 100000   -> 2 vCPU   | 400000 100000 -> 4 vCPU
#   memory.max      4294967296     -> 4 GiB    | 8589934592    -> 8 GiB
#   memory.swap.max 0              -> no swap  | 0             -> no swap
#
# Select with `--tier A|B` or BENCH_TIER. The 2 vCPU / 2 GiB experiment is
# explicitly out of scope for this benchmark.
#
# The generator gets its own sibling cgroup so k6 never shares the SUT limit:
#
#   cpu.max         200000 100000   -> 2 vCPU
#   memory.max      2147483648      -> 2 GiB
#   memory.swap.max max             -> not capped (recorded and verified)
#
# Both cgroups must also keep the cpu/memory/pids controllers enabled in
# cgroup.subtree_control so Docker can create per-container child cgroups.
#
# The default `slice` layout matches the systemd Docker cgroup driver:
#   /sys/fs/cgroup/bench.slice      SUT (all platform services + Nginx)
#   /sys/fs/cgroup/benchgen.slice   load generator (k6 + adapter driver)
# Adapter compose files use `cgroup_parent: ${BENCH_CGROUP_PARENT:-bench-<platform>}`
# and the runner exports BENCH_CGROUP_PARENT=bench.slice.
# `flat` and `nested` remain for a cgroupfs-driver host:
#   /sys/fs/cgroup/bench-<platform> or /sys/fs/cgroup/bench/<platform>.
#
# Commands:
#   stack_cgroup.sh verify <platform> [--json] [--json-out FILE]
#       Read-only check of actual cpu.max, memory.max, memory.swap.max and
#       cgroup.subtree_control (+cpu +memory +pids where available). Never
#       writes anything. Exit 0 only when every check passes.
#   stack_cgroup.sh ensure <platform> [--dry-run] [--json] [--json-out FILE]
#       Idempotent create/configure: if the cgroups already match, it changes
#       nothing. Otherwise it writes the missing directories/limits when the
#       current user may write the cgroup filesystem (root), else it uses the
#       privileged-helper fallback described below. It always re-verifies
#       from the host afterwards and fails loudly on any remaining mismatch.
#   stack_cgroup.sh create <platform>
#       Alias for `ensure` (kept for compatibility with existing callers).
#   stack_cgroup.sh status [platform]
#       Human-readable snapshot of the cgroup limits and current usage.
#   stack_cgroup.sh remove <platform>
#       No-op for systemd slices; removes empty flat/nested cgroups.
#
# Options:
#   --root PATH            cgroup v2 mount (default /sys/fs/cgroup, or
#                          BENCH_CGROUP_ROOT)
#   --layout slice|flat|nested (default slice, or BENCH_CGROUP_LAYOUT)
#   --tier A|B             SUT resource tier (default A, or BENCH_TIER):
#                          A = 2 vCPU / 4 GiB / no swap
#                          B = 4 vCPU / 8 GiB / no swap
#   --sut-cpu "Q P"        expected SUT cpu.max (default from --tier)
#   --sut-memory BYTES     expected SUT memory.max (default from --tier)
#   --sut-swap VALUE       expected SUT memory.swap.max (default 0)
#   --generator-cpu "Q P"  expected generator cpu.max (default "200000 100000")
#   --generator-memory BYTES expected generator memory.max (default 2147483648)
#   --generator-swap VALUE expected generator memory.swap.max (default max)
#   --json                 machine-readable JSON on stdout (no human lines)
#   --json-out FILE        also write the JSON result to FILE
#   --containers           also prove every running SUT container is inside the
#                           SUT slice (reads /proc/<pid>/cgroup via docker); any
#                           container outside the slice fails verify
#   --proc-root PATH       procfs root for --containers (default /proc, or
#                           BENCH_PROC_ROOT; a test hook)
#   --dry-run              print the planned writes/helper command; change nothing
#   --no-privileged-helper refuse the Docker helper fallback
#   --helper-image IMAGE   helper image (default BENCH_CGROUP_HELPER_IMAGE or
#                          alpine:latest; must already be present locally)
#
# Privileged-helper fallback (no sudo, Docker group access):
#   When the cgroup filesystem is not writable by this user, `ensure` runs a
#   short-lived privileged container with the host cgroup tree mounted
#   read-write. It is only used for the create/configure writes and is
#   equivalent to running these commands as root on the host:
#
#     docker run --rm --privileged --cgroupns=host --network none \
#       -v /sys/fs/cgroup:/sys/fs/cgroup:rw alpine:latest sh -lc \
#       'mkdir -p /sys/fs/cgroup/bench.slice /sys/fs/cgroup/benchgen.slice
#        for c in cpu memory pids; do
#          grep -qw "$c" /sys/fs/cgroup/cgroup.controllers &&
#            grep -qw "$c" /sys/fs/cgroup/cgroup.subtree_control ||
#            echo "+$c" > /sys/fs/cgroup/cgroup.subtree_control
#        done
#        echo "200000 100000" > /sys/fs/cgroup/bench.slice/cpu.max
#        echo 4294967296     > /sys/fs/cgroup/bench.slice/memory.max
#        echo 0              > /sys/fs/cgroup/bench.slice/memory.swap.max
#        echo "200000 100000" > /sys/fs/cgroup/benchgen.slice/cpu.max
#        echo 2147483648     > /sys/fs/cgroup/benchgen.slice/memory.max
#        echo max            > /sys/fs/cgroup/benchgen.slice/memory.swap.max'
#
#   `ensure` only issues the writes that differ, then re-reads the host cgroup
#   tree from outside the helper and reports the actual values as JSON. A
#   mismatch is never reported as success. If systemd owns the slice, its
#   unit description may lag the actual CPUQuota/cpu.max; verify reports both
#   (systemd description and actual cgroup values) and flags the description
#   mismatch as a warning without hiding the real limits.
#
# Requires cgroup v2 for verify/ensure/status. Flat/nested layouts also need
# write access (root or the helper) to create directories.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=./lib/common.sh
# shellcheck disable=SC1091
. "$SCRIPT_DIR/lib/common.sh"

CGROUP_ROOT="${BENCH_CGROUP_ROOT:-/sys/fs/cgroup}"
LAYOUT="${BENCH_CGROUP_LAYOUT:-slice}"
DRY_RUN=0
JSON_OUTPUT=0
JSON_OUT_FILE=""
CHECK_CONTAINERS=""
PROC_ROOT="${BENCH_PROC_ROOT:-/proc}"
ALLOW_PRIVILEGED_HELPER=1
HELPER_IMAGE="${BENCH_CGROUP_HELPER_IMAGE:-alpine:latest}"

SUT_CPU_MAX="${BENCH_SUT_CPU_MAX:-}"
SUT_MEMORY_MAX="${BENCH_SUT_MEMORY_MAX:-}"
SUT_SWAP_MAX="${BENCH_SUT_SWAP_MAX:-0}"
TIER="${BENCH_TIER:-A}"
GENERATOR_CPU_MAX="${BENCH_GENERATOR_CPU_MAX:-200000 100000}"
GENERATOR_MEMORY="${BENCH_GENERATOR_MEMORY_MAX:-2147483648}"
GENERATOR_SWAP_MAX="${BENCH_GENERATOR_SWAP_MAX:-max}"
REQUIRED_CONTROLLERS='["cpu","memory","pids"]'
RESULT_JSON=""
HELPER_INFO=""

usage() {
  cat <<'USAGE'
stack_cgroup.sh - verify, inspect and configure the SUT and generator cgroups.

The SUT parent cgroup enforces the platform stack budget (app, DB, cache,
workers, shared Nginx) for one tier; tier switching is a cgroup write:
  Tier A (default): cpu.max = "200000 100000" (2 vCPU), memory.max =
                    4294967296 (4 GiB), memory.swap.max = 0 (no swap)
  Tier B:           cpu.max = "400000 100000" (4 vCPU), memory.max =
                    8589934592 (8 GiB), memory.swap.max = 0 (no swap)
Select with --tier A|B or BENCH_TIER. The generator sibling cgroup is
2 vCPU / 2 GiB. Both must keep cpu/memory/pids in subtree_control.

Commands:
  verify <platform> [--json] [--json-out FILE] [--containers]
      Read-only verification of actual cpu.max, memory.max,
      memory.swap.max and subtree_control (+cpu +memory +pids where
      available). With --containers it also reads the actual cgroup of every
      running bench-<platform> container from /proc/<pid>/cgroup and fails if
      any container is outside the SUT slice. Exit 0 only when every check
      passes.
  ensure <platform> [--dry-run] [--json] [--json-out FILE]
      Idempotent create/configure. Changes nothing when already correct.
      Uses direct writes when permitted, otherwise a short-lived privileged
      container with /sys/fs/cgroup mounted read-write (Docker group access,
      no sudo needed), then re-verifies from the host and fails loudly on
      any mismatch.
  create <platform>
      Alias for ensure (compatibility).
  status [platform]
      Human-readable limits and current usage.
  remove <platform>
      No-op for systemd slices; removes empty flat/nested cgroups.

Options:
  --root PATH, --layout slice|flat|nested
  --tier A|B
  --sut-cpu "Q P", --sut-memory BYTES, --sut-swap VALUE
  --generator-cpu "Q P", --generator-memory BYTES, --generator-swap VALUE
  --json, --json-out FILE, --dry-run
  --containers, --no-containers, --proc-root PATH
  --no-privileged-helper, --helper-image IMAGE
  -h, --help

Privileged-helper equivalent (run by ensure only when direct writes are not
permitted; image defaults to BENCH_CGROUP_HELPER_IMAGE or alpine:latest):

  docker run --rm --privileged --cgroupns=host --network none \
    -v /sys/fs/cgroup:/sys/fs/cgroup:rw alpine:latest sh -lc '
      set -e
      root=/sys/fs/cgroup
      sut=$root/bench.slice
      gen=$root/benchgen.slice
      mkdir -p "$sut" "$gen"
      for d in "$root" "$sut" "$gen"; do
        avail=$(cat "$d/cgroup.controllers" 2>/dev/null || true)
        have=$(cat "$d/cgroup.subtree_control" 2>/dev/null || true)
        for c in cpu memory pids; do
          case " $avail " in *" $c "*)
            case " $have " in *" $c "* ) ;;
              *) echo "+$c" > "$d/cgroup.subtree_control" ;;
            esac ;;
          esac
        done
      done
      echo "400000 100000" > "$sut/cpu.max"
      echo 4294967296     > "$sut/memory.max"
      echo 0              > "$sut/memory.swap.max"
      echo "200000 100000" > "$gen/cpu.max"
      echo 2147483648     > "$gen/memory.max"
      echo max            > "$gen/memory.swap.max"'

A systemd unit Description may say 2 vCPU while a CPUQuota drop-in sets
400%; verify reports the systemd description, the actual cpu.max and a
description-mismatch warning alongside the real checks, never instead of them.
A slice unit without Delegate=yes may have its subtree_control pruned by
systemd when no child scopes are active; verify reports a slice_not_delegated
warning. Add Delegate=yes (or a drop-in) to make configured controllers persist.
USAGE
}

POSITIONAL=()
while [[ $# -gt 0 ]]; do
  case "$1" in
    --root) CGROUP_ROOT="${2:?--root needs a path}"; shift 2 ;;
    --layout) LAYOUT="${2:?--layout needs slice, flat or nested}"; shift 2 ;;
    --tier) TIER="${2:?--tier needs A or B}"; shift 2 ;;
    --sut-cpu) SUT_CPU_MAX="${2:?--sut-cpu needs a value}"; shift 2 ;;
    --sut-memory) SUT_MEMORY_MAX="${2:?--sut-memory needs bytes}"; shift 2 ;;
    --sut-swap) SUT_SWAP_MAX="${2:?--sut-swap needs a value}"; shift 2 ;;
    --generator-cpu) GENERATOR_CPU_MAX="${2:?--generator-cpu needs a value}"; shift 2 ;;
    --generator-memory) GENERATOR_MEMORY="${2:?--generator-memory needs bytes}"; shift 2 ;;
    --generator-swap) GENERATOR_SWAP_MAX="${2:?--generator-swap needs a value}"; shift 2 ;;
    --json) JSON_OUTPUT=1; shift ;;
    --json-out) JSON_OUT_FILE="${2:?--json-out needs a file}"; shift 2 ;;
    --containers) CHECK_CONTAINERS=1; shift ;;
    --no-containers) CHECK_CONTAINERS=0; shift ;;
    --proc-root) PROC_ROOT="${2:?--proc-root needs a path}"; shift 2 ;;
    --dry-run) DRY_RUN=1; shift ;;
    --no-privileged-helper) ALLOW_PRIVILEGED_HELPER=0; shift ;;
    --helper-image) HELPER_IMAGE="${2:?--helper-image needs an image}"; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    --*) die "unknown option: $1" ;;
    *) POSITIONAL+=("$1"); shift ;;
  esac
done

COMMAND="${POSITIONAL[0]:-status}"
PLATFORM="${POSITIONAL[1]:-}"

# Resolve the tier after argument parsing so --tier wins over BENCH_TIER, while
# explicit --sut-cpu/--sut-memory values still override the tier defaults.
TIER="$(printf '%s' "$TIER" | tr '[:lower:]' '[:upper:]')"
case "$TIER" in
  A) TIER_CPU_MAX='200000 100000'; TIER_MEMORY_MAX=4294967296 ;;
  B) TIER_CPU_MAX='400000 100000'; TIER_MEMORY_MAX=8589934592 ;;
  *) die "invalid tier '$TIER' (expected A or B)" ;;
esac
SUT_CPU_MAX="${SUT_CPU_MAX:-$TIER_CPU_MAX}"
SUT_MEMORY_MAX="${SUT_MEMORY_MAX:-$TIER_MEMORY_MAX}"

# Container placement is part of a verify result by default: an ok artifact
# without containers.checked would not prove the SUT is inside the slice.
# --no-containers is the explicit opt-out; ensure/status do not check by default.
if [[ -z "$CHECK_CONTAINERS" ]]; then
  if [[ "$COMMAND" == "verify" ]]; then CHECK_CONTAINERS=1; else CHECK_CONTAINERS=0; fi
fi

if [[ "$COMMAND" != "status" && "$COMMAND" != "help" ]]; then
  [[ -n "$PLATFORM" ]] || die "usage: stack_cgroup.sh $COMMAND <platform>"
  require_platform "$PLATFORM"
fi

case "$LAYOUT" in
  slice)
    SUT_PATH="$CGROUP_ROOT/${BENCH_SUT_CGROUP:-${BENCH_CGROUP_PARENT:-bench.slice}}"
    GENERATOR_PATH="$CGROUP_ROOT/${BENCH_GENERATOR_CGROUP:-benchgen.slice}"
    ;;
  flat)
    SUT_PATH="$CGROUP_ROOT/bench-$PLATFORM"
    GENERATOR_PATH="$CGROUP_ROOT/bench-generator"
    ;;
  nested)
    SUT_PATH="$CGROUP_ROOT/bench/$PLATFORM"
    GENERATOR_PATH="$CGROUP_ROOT/bench-generator"
    ;;
  *) die "invalid --layout '$LAYOUT' (slice|flat|nested)" ;;
esac

say() {
  if [[ "$DRY_RUN" == "1" ]]; then
    printf '[dry-run] %s\n' "$*" >&2
  else
    printf '[cgroup] %s\n' "$*" >&2
  fi
}

require_cgroup2() {
  [[ -f "$CGROUP_ROOT/cgroup.controllers" ]] \
    || die "$CGROUP_ROOT is not a cgroup v2 hierarchy (cgroup.controllers missing)"
}

read_value() {
  local file=$1
  if [[ -f "$file" ]]; then
    tr -d '\r\n' < "$file"
  else
    printf '<missing>'
  fi
}

# One slice's machine-readable check object. Never mutates anything.
slice_json() {
  local label=$1 path=$2 cpu=$3 mem=$4 swap=$5 name=$6
  local exists=false actual_cpu='<missing>' actual_mem='<missing>' actual_swap='<missing>'
  local controllers_raw='' subtree_raw='' controllers_file_subtree_missing=false
  if [[ -d "$path" ]]; then
    exists=true
    actual_cpu="$(read_value "$path/cpu.max")"
    actual_mem="$(read_value "$path/memory.max")"
    actual_swap="$(read_value "$path/memory.swap.max")"
    if [[ -f "$path/cgroup.controllers" ]]; then
      controllers_raw="$(read_value "$path/cgroup.controllers")"
    else
      controllers_file_subtree_missing=true
      controllers_raw='<missing>'
    fi
    if [[ -f "$path/cgroup.subtree_control" ]]; then
      subtree_raw="$(read_value "$path/cgroup.subtree_control")"
    else
      controllers_file_subtree_missing=true
      subtree_raw='<missing>'
    fi
  fi
  jq -n \
    --arg name "$name" --arg label "$label" --arg path "$path" \
    --argjson exists "$exists" \
    --arg expected_cpu "$cpu" --arg expected_mem "$mem" --arg expected_swap "$swap" \
    --arg actual_cpu "$actual_cpu" --arg actual_mem "$actual_mem" --arg actual_swap "$actual_swap" \
    --arg controllers_raw "$controllers_raw" --arg subtree_raw "$subtree_raw" \
    --argjson controls_missing "$controllers_file_subtree_missing" \
    --argjson required "$REQUIRED_CONTROLLERS" '
    def tokens: [scan("[^\\s]+")];
    ($controllers_raw | tokens) as $available
    | ($subtree_raw | tokens | map(ltrimstr("+"))) as $enabled
    | {
        name: $name,
        label: $label,
        path: $path,
        exists: $exists,
        expected: {
          cpu_max: $expected_cpu,
          memory_max: $expected_mem,
          memory_swap_max: $expected_swap,
        },
        actual: {
          cpu_max: $actual_cpu,
          memory_max: $actual_mem,
          memory_swap_max: $actual_swap,
          subtree_control: $subtree_raw,
          cgroup_controllers: $controllers_raw,
        },
        subtree_control: {
          required: $required,
          available: $available,
          enabled: $enabled,
          missing: [$required[] | select(. as $c | ($available | index($c)) != null and ($enabled | index($c)) == null)],
          unavailable_in_hierarchy: [$required[] | select(. as $c | ($available | index($c)) == null)],
        },
        checks: [
          {field: "exists", ok: $exists, expected: true, actual: $exists},
          {field: "cpu.max", ok: ($exists and $actual_cpu == $expected_cpu),
            expected: $expected_cpu, actual: $actual_cpu},
          {field: "memory.max", ok: ($exists and $actual_mem == $expected_mem),
            expected: $expected_mem, actual: $actual_mem},
          {field: "memory.swap.max", ok: ($exists and $actual_swap == $expected_swap),
            expected: $expected_swap, actual: $actual_swap},
          {field: "cgroup.subtree_control",
            ok: ($exists and ($controls_missing | not) and
                 ([$required[] | select(. as $c | ($available | index($c)) != null and ($enabled | index($c)) == null)] | length) == 0),
            expected: $required,
            actual: $enabled}
        ]
      }
    | .ok = ([.checks[].ok] | all)'
}

systemd_info_json() {
  local slice=$1
  local unit="/etc/systemd/system/$slice" desc="" delegate="" q f
  local -a quotas=()
  if [[ -r "$unit" ]]; then
    desc="$(sed -n 's/^Description=//p' "$unit" | head -n1)"
    delegate="$(sed -n 's/^Delegate=//p' "$unit" | tail -n1)"
  fi
  quotas=()
  local files=()
  [[ -r "$unit" ]] && files+=("$unit")
  for f in /etc/systemd/system.control/"$slice".d/*.conf \
           /run/systemd/system.control/"$slice".d/*.conf \
           /etc/systemd/system/"$slice".d/*.conf; do
    [[ -r "$f" ]] && files+=("$f")
  done
  for f in "${files[@]}"; do
    while IFS= read -r q; do
      [[ -n "$q" ]] && quotas+=("$q")
    done < <(sed -n 's/^CPUQuota=//p' "$f")
    local dval
    dval="$(sed -n 's/^Delegate=//p' "$f" | tail -n1)"
    [[ -n "$dval" ]] && delegate="$dval"
  done
  local quotas_json='[]'
  if ((${#quotas[@]} > 0)); then
    quotas_json="$(printf '%s\n' "${quotas[@]}" | jq -R . | jq -cs .)"
  fi
  jq -n --arg slice "$slice" --arg unit "$unit" --arg description "$desc" \
    --arg delegate "$delegate" --argjson quotas "$quotas_json" '
    ({
      slice: $slice,
      unit_file: (if $description == "" and ($quotas | length) == 0 then null else $unit end),
      description: (if $description == "" then null else $description end),
      delegate: (if $delegate == "" then null else ($delegate | test("^(yes|true|1)$"; "i")) end),
      description_vcpu: (
        if ($description | test("[0-9]+\\s*vCPU"))
        then ($description | capture("(?<n>[0-9]+)\\s*vCPU").n | tonumber)
        else null
        end
      ),
      cpu_quota_percent_values: $quotas,
      effective_cpu_quota_vcpu: (
        if ($quotas | length) == 0 then null
        else ($quotas[-1] | sub("%$"; "") | tonumber) / 100
        end
      )
    })
    | .description_mismatch = (
        .description_vcpu != null and .effective_cpu_quota_vcpu != null
        and .description_vcpu != .effective_cpu_quota_vcpu
      )'
}

# Actual cgroup placement of every running container in the platform stack.
# Docker's configured cgroup_parent is not evidence: read the host view of the
# container init process (/proc/<pid>/cgroup) and require the SUT slice prefix.
containers_json() {
  local expected="${BENCH_SUT_CGROUP:-${BENCH_CGROUP_PARENT:-bench.slice}}"
  local project="bench-$PLATFORM"
  if [[ "$CHECK_CONTAINERS" != "1" ]]; then
    jq -n --arg expected "$expected" \
      '{checked: false, expected_slice: $expected, items: [], failures: [], ok: true}'
    return 0
  fi
  require_cmd docker
  [[ -d "$PROC_ROOT" ]] || die "proc root not found for --containers: $PROC_ROOT"
  local names items='[]' failures='[]' name pid cgroup in_slice
  names="$(docker ps --filter "label=com.docker.compose.project=$project" \
    --format '{{.Names}}' 2>/dev/null || true)"
  if [[ -z "$names" ]]; then
    failures="$(jq -c --arg p "$project" \
      '. + ["no running containers for compose project \($p); cannot prove SUT placement"]' <<<"$failures")"
  fi
  while IFS= read -r name; do
    [[ -n "$name" ]] || continue
    pid="$(docker inspect -f '{{.State.Pid}}' "$name" 2>/dev/null || true)"
    cgroup=""
    if [[ "$pid" =~ ^[0-9]+$ && "$pid" != "0" && -r "$PROC_ROOT/$pid/cgroup" ]]; then
      cgroup="$(awk -F: '$1 == "0" { print $3; exit }' "$PROC_ROOT/$pid/cgroup")"
      [[ -n "$cgroup" ]] || cgroup="$(tr -d '\r\n' < "$PROC_ROOT/$pid/cgroup")"
    fi
    in_slice=false
    if [[ -n "$cgroup" ]]; then
      case "$cgroup" in
        "/$expected"|"/$expected/"*|*"/$expected/"*) in_slice=true ;;
      esac
    fi
    if [[ "$in_slice" != "true" ]]; then
      failures="$(jq -c --arg n "$name" --arg c "$cgroup" --arg e "$expected" \
        '. + ["container \($n) is outside \($e) (cgroup: \(if $c == "" then "unavailable" else $c end))"]' <<<"$failures")"
    fi
    items="$(jq -c --arg name "$name" --arg pid "$pid" --arg cgroup "$cgroup" \
      --arg expected "$expected" --argjson in_slice "$in_slice" \
      '. + [{name: $name, pid: (if $pid == "" then null else ($pid | tonumber? // $pid) end),
             cgroup: (if $cgroup == "" then null else $cgroup end),
             expected_slice: $expected, in_slice: $in_slice}]' <<<"$items")"
  done <<<"$names"
  jq -n --arg expected "$expected" --argjson items "$items" --argjson failures "$failures" \
    '{checked: true, expected_slice: $expected, items: $items,
      failures: $failures, ok: (($failures | length) == 0)}'
}

# Builds RESULT_JSON with both slices. Never mutates anything.
build_verify_json() {
  require_cgroup2
  local sut_json gen_json sys_sut sys_gen warnings='[]' containers
  sut_json="$(slice_json "sut:$PLATFORM" "$SUT_PATH" "$SUT_CPU_MAX" "$SUT_MEMORY_MAX" "$SUT_SWAP_MAX" "sut")"
  gen_json="$(slice_json "generator" "$GENERATOR_PATH" "$GENERATOR_CPU_MAX" "$GENERATOR_MEMORY" "$GENERATOR_SWAP_MAX" "generator")"
  containers="$(containers_json)"
  sys_sut="$(systemd_info_json "${SUT_PATH##*/}")"
  sys_gen="$(systemd_info_json "${GENERATOR_PATH##*/}")"
  if [[ "$(jq -r '.description_mismatch' <<<"$sys_sut")" == "true" ]]; then
    warnings="$(jq -c --arg s "${SUT_PATH##*/}" \
      '. + [{code: "systemd_description_mismatch", slice: $s,
            detail: "systemd Description and CPUQuota/cpu.max disagree; actual cgroup values are reported above"}]' <<<"$warnings")"
  fi
  if [[ "$(jq -r '.description_mismatch' <<<"$sys_gen")" == "true" ]]; then
    warnings="$(jq -c --arg s "${GENERATOR_PATH##*/}" \
      '. + [{code: "systemd_description_mismatch", slice: $s,
            detail: "systemd Description and CPUQuota/cpu.max disagree; actual cgroup values are reported above"}]' <<<"$warnings")"
  fi
  local sys_slice
  for sys_slice in "$sys_sut" "$sys_gen"; do
    if [[ "$(jq -r '.unit_file != null and .delegate != true' <<<"$sys_slice")" == "true" ]]; then
      warnings="$(jq -c --arg s "$(jq -r '.slice' <<<"$sys_slice")" \
        '. + [{code: "slice_not_delegated", slice: $s,
              detail: "slice unit has no Delegate=yes; systemd may prune controllers from cgroup.subtree_control when no child scopes are active. Add Delegate=yes or a drop-in so configured controllers persist."}]' <<<"$warnings")"
    fi
  done
  RESULT_JSON="$(jq -n \
    --arg command "verify" \
    --arg layout "$LAYOUT" --arg root "$CGROUP_ROOT" --arg platform "$PLATFORM" \
    --arg tier "$TIER" \
    --argjson sut "$sut_json" --argjson generator "$gen_json" \
    --argjson containers "$containers" \
    --argjson systemd_sut "$sys_sut" --argjson systemd_generator "$sys_gen" \
    --argjson warnings "$warnings" '
    {
      schema: "commerce-bench/cgroup-verify/1",
      command: $command,
      generated_at: (now | todate),
      layout: $layout,
      root: $root,
      platform: $platform,
      tier: $tier,
      slices: [$sut, $generator],
      containers: $containers,
      systemd: {sut: $systemd_sut, generator: $systemd_generator},
      warnings: $warnings,
      ok: ($sut.ok and $generator.ok and $containers.ok)
    }')"
}

emit_json() {
  local json=$1
  if [[ -n "$JSON_OUT_FILE" ]]; then
    mkdir -p "$(dirname "$JSON_OUT_FILE")"
    printf '%s\n' "$json" > "$JSON_OUT_FILE"
  fi
  if [[ "$JSON_OUTPUT" == "1" ]]; then
    printf '%s\n' "$json"
  fi
}

human_verify() {
  local json=$1
  jq -r '
    .slices[] |
    if .ok then
      "[verify] \(.label): OK (cpu.max=\(.actual.cpu_max) memory.max=\(.actual.memory_max) memory.swap.max=\(.actual.memory_swap_max) subtree_control=\(.actual.subtree_control))"
    else
      "[verify] \(.label): FAIL (\(.path))\n" +
      ([.checks[] | select(.ok | not) |
        "    \(.field): actual=\(.actual|tostring) expected=\(.expected|tostring)"] | join("\n"))
    end
  ' <<<"$json"
  jq -r '
    if .containers.checked then
      if .containers.ok then
        "[verify] containers: OK (\(.containers.items | length) inside \(.containers.expected_slice))"
      else
        "[verify] containers: FAIL (\(.containers.expected_slice))",
        (.containers.failures[] | "    " + .)
      end
    else empty end
  ' <<<"$json"
  jq -r '.warnings[]? | "[verify] WARN \(.slice): \(.detail)"' <<<"$json" >&2
}

verify_cgroups() {
  build_verify_json
  emit_json "$RESULT_JSON"
  if [[ "$JSON_OUTPUT" == "0" ]]; then
    human_verify "$RESULT_JSON"
  fi
  if [[ "$(jq -r '.ok' <<<"$RESULT_JSON")" != "true" ]]; then
    die "cgroup verification failed for $PLATFORM (see checks above)"
  fi
}

# --- ensure/create ---------------------------------------------------------

can_write_cgroupfs() {
  [[ "$DRY_RUN" == "1" ]] && return 1
  if [[ "$(id -u)" == "0" ]]; then
    [[ -w "$CGROUP_ROOT" ]]
    return
  fi
  [[ -w "$SUT_PATH" || ( -w "$CGROUP_ROOT" && ! -d "$SUT_PATH" ) ]]
}

# Runs the writes in a short-lived privileged container with the host cgroup
# tree mounted read-write. Only called when direct writes are not permitted.
helper_script() {
  local sut="$SUT_PATH" gen="$GENERATOR_PATH" root="$CGROUP_ROOT"
  local parent_nested="$CGROUP_ROOT/bench"
  local sut_unit="${SUT_PATH##*/}"
  local cpu_quota=$(( ${SUT_CPU_MAX%% *} / 1000 ))
  cat <<SCRIPT
set -eu
root='$root'
sut='$sut'
gen='$gen'
nested='$parent_nested'
enable_ctrl() {
  d="\$1"
  [ -d "\$d" ] || return 0
  avail="\$(cat "\$d/cgroup.controllers" 2>/dev/null || true)"
  # subtree_control lists enabled controllers with a '+' prefix.
  have="\$(cat "\$d/cgroup.subtree_control" 2>/dev/null | tr -d '+' || true)"
  add=""
  for c in cpu memory pids; do
    case " \$avail " in *" \$c "*)
      case " \$have " in *" \$c "*) ;;
        *) add="\$add+\$c " ;;
      esac ;;
    esac
  done
  if [ -n "\$add" ]; then
    printf '%s\\n' "\$add" > "\$d/cgroup.subtree_control" 2>/dev/null || echo "WARN could not enable\$add in \$d" >&2
  fi
}
mkdir -p "\$sut" "\$gen"
if [ '$LAYOUT' = "nested" ]; then mkdir -p "\$nested"; enable_ctrl "\$nested"; fi
# systemd only owns slices under the real host mount. A --root test hook (or any
# other cgroup tree) has no unit to update, and nsenter needs privileges this
# path must not require just to configure the files.
# Apply the unit properties BEFORE enabling controllers: systemd re-applies a
# slice's configuration (pruning cgroup.subtree_control when Delegate=no) on
# set-property, so controllers enabled first would be silently dropped.
if [ '$LAYOUT' = "slice" ] && [ "\$root" = "/sys/fs/cgroup" ]; then
  nsenter -t 1 -m -p -u -i -n -- systemctl set-property '$sut_unit' \
    "CPUQuota=${cpu_quota}%" "MemoryMax=$SUT_MEMORY_MAX" "MemorySwapMax=$SUT_SWAP_MAX"
  echo "systemctl set-property $sut_unit CPUQuota=${cpu_quota}% MemoryMax=$SUT_MEMORY_MAX MemorySwapMax=$SUT_SWAP_MAX"
fi
enable_ctrl "\$root"
enable_ctrl "\$sut"
enable_ctrl "\$gen"
set_val() {
  f="\$1"; want="\$2"
  cur=""
  [ -f "\$f" ] && cur="\$(cat "\$f")"
  if [ "\$cur" != "\$want" ]; then
    printf '%s\n' "\$want" > "\$f"
    echo "set \$f = \$want"
  fi
}
set_val "\$sut/cpu.max" "$SUT_CPU_MAX"
set_val "\$sut/memory.max" "$SUT_MEMORY_MAX"
set_val "\$sut/memory.swap.max" "$SUT_SWAP_MAX"
set_val "\$gen/cpu.max" "$GENERATOR_CPU_MAX"
set_val "\$gen/memory.max" "$GENERATOR_MEMORY"
set_val "\$gen/memory.swap.max" "$GENERATOR_SWAP_MAX"
SCRIPT
}

run_privileged_helper() {
  local script cmd_str
  script="$(helper_script)"
  cmd_str="docker run --rm --privileged --pid=host --cgroupns=host --network none -v $CGROUP_ROOT:$CGROUP_ROOT:rw $HELPER_IMAGE sh -lc <helper>"
  if [[ "$DRY_RUN" == "1" ]]; then
    printf '[dry-run] %s\n' "$cmd_str" >&2
    printf '[dry-run] helper script:\n%s\n' "$script" >&2
    HELPER_INFO="$(jq -nc --arg image "$HELPER_IMAGE" --arg root "$CGROUP_ROOT" \
      '{used:false, dry_run:true, image:$image, root:$root, reason:"dry-run"}')"
    return 0
  fi
  command -v docker >/dev/null 2>&1 || die "cgroup filesystem is not writable and docker is unavailable for the privileged helper"
  docker image inspect "$HELPER_IMAGE" >/dev/null 2>&1 \
    || die "privileged-helper image '$HELPER_IMAGE' is not present locally (set BENCH_CGROUP_HELPER_IMAGE; no pull is attempted)"
  local output
  if ! output="$(docker run --rm --privileged --pid=host --cgroupns=host --network none \
    -v "$CGROUP_ROOT:$CGROUP_ROOT:rw" "$HELPER_IMAGE" sh -lc "$script" 2>&1)"; then
    printf '%s\n' "$output" >&2
    die "privileged helper failed to configure cgroups; host cgroup limits were not changed as requested"
  fi
  [[ -n "$output" ]] && printf '[cgroup] helper: %s\n' "$output" >&2
  HELPER_INFO="$(jq -nc --arg image "$HELPER_IMAGE" --arg root "$CGROUP_ROOT" --arg output "$output" \
    '{used:true, dry_run:false, image:$image, root:$root, output:$output}')"
}

ensure_cgroups() {
  require_cgroup2
  # Always compute the current state first. If both slices already match,
  # ensure is a no-op even without write access.
  build_verify_json
  if [[ "$(jq -r '.ok' <<<"$RESULT_JSON")" == "true" ]]; then
    RESULT_JSON="$(jq -c --arg command "ensure" \
      --argjson helper "${HELPER_INFO:-null}" \
      '. + {command: $command, action: "noop", changed: false, helper: $helper}' <<<"$RESULT_JSON")"
    emit_json "$RESULT_JSON"
    if [[ "$JSON_OUTPUT" == "0" ]]; then
      printf '[cgroup] %s already configured; nothing to change\n' "$PLATFORM"
    fi
    return 0
  fi

  if [[ "$DRY_RUN" == "1" ]]; then
    say "would configure $SUT_PATH and $GENERATOR_PATH (layout $LAYOUT)"
  fi
  HELPER_INFO="null"
  if can_write_cgroupfs; then
    if [[ "$DRY_RUN" == "1" ]]; then
      local script
      script="$(helper_script)"
      printf '[dry-run] direct writes as root:\n%s\n' "$script" >&2
      HELPER_INFO="$(jq -nc '{used:false, direct:true, dry_run:true}')"
    else
      local direct_output
      if ! direct_output="$(bash -c "$(helper_script)" 2>&1)"; then
        printf '%s\n' "$direct_output" >&2
        die "direct cgroup configuration failed; see output above"
      fi
      [[ -n "$direct_output" ]] && printf '[cgroup] direct: %s\n' "$direct_output" >&2
      HELPER_INFO="$(jq -nc --arg output "$direct_output" '{used:false, direct:true, dry_run:false, output:$output}')"
    fi
  else
    [[ "$ALLOW_PRIVILEGED_HELPER" == "1" ]] \
      || die "cgroups need configuration but the cgroup filesystem is not writable and --no-privileged-helper was given"
    run_privileged_helper
  fi

  # Never trust the write path blindly: re-read the actual host values.
  build_verify_json
  RESULT_JSON="$(jq -c --arg command "ensure" --argjson helper "${HELPER_INFO:-null}" \
    '. + {command: $command, action: "configure", changed: true, helper: $helper}' <<<"$RESULT_JSON")"
  emit_json "$RESULT_JSON"
  if [[ "$JSON_OUTPUT" == "0" ]]; then
    human_verify "$RESULT_JSON"
  fi
  if [[ "$(jq -r '.ok' <<<"$RESULT_JSON")" != "true" ]]; then
    if [[ "$DRY_RUN" == "1" ]]; then
      # A dry run never writes, so the post-state legitimately still differs.
      printf '[cgroup] dry-run: %s would still need configuration\n' "$PLATFORM" >&2
      return 0
    fi
    die "ensure did not reach the required cgroup state; see mismatches above"
  fi
}

# --- status / remove -------------------------------------------------------

status_one() {
  local path=$1 label=$2
  if [[ ! -d "$path" ]]; then
    printf '%-16s missing  %s\n' "$label" "$path"
    return 0
  fi
  printf '%-16s %s\n' "$label" "$path"
  printf '  cpu.max             %s\n' "$(read_value "$path/cpu.max")"
  printf '  memory.max          %s\n' "$(read_value "$path/memory.max")"
  printf '  memory.swap.max     %s\n' "$(read_value "$path/memory.swap.max")"
  printf '  cgroup.subtree_control %s\n' "$(read_value "$path/cgroup.subtree_control")"
  printf '  memory.current      %s\n' "$(read_value "$path/memory.current")"
  printf '  pids.current        %s\n' "$(read_value "$path/pids.current")"
  printf '  processes           %s\n' "$(awk 'END {print NR}' "$path/cgroup.procs" 2>/dev/null || echo '?')"
  if [[ -f "$path/cpu.stat" ]]; then
    printf '  cpu.stat            %s\n' "$(tr '\n' ' ' < "$path/cpu.stat")"
  fi
  if [[ -f "$path/memory.events" ]]; then
    printf '  memory.events       %s\n' "$(tr '\n' ' ' < "$path/memory.events")"
  fi
}

show_status() {
  require_cgroup2
  if [[ "$JSON_OUTPUT" == "1" || -n "$JSON_OUT_FILE" ]]; then
    build_verify_json
    emit_json "$RESULT_JSON"
    [[ "$JSON_OUTPUT" == "1" ]] && exit 0
  fi
  if [[ -n "$PLATFORM" ]]; then
    status_one "$SUT_PATH" "sut:$PLATFORM"
  elif [[ "$LAYOUT" == "slice" ]]; then
    printf '%-16s cpu.max=%s memory.max=%s swap.max=%s subtree_control=%s\n' \
      "sut:slice" "$(read_value "$SUT_PATH/cpu.max")" "$(read_value "$SUT_PATH/memory.max")" \
      "$(read_value "$SUT_PATH/memory.swap.max")" "$(read_value "$SUT_PATH/cgroup.subtree_control")"
  else
    # shellcheck disable=SC2153 # PLATFORMS is defined in lib/common.sh
    for p in "${PLATFORMS[@]}"; do
      if [[ "$LAYOUT" == "flat" ]]; then path="$CGROUP_ROOT/bench-$p"; else path="$CGROUP_ROOT/bench/$p"; fi
      if [[ -d "$path" ]]; then
        printf '%-16s cpu.max=%s memory.max=%s swap.max=%s\n' \
          "sut:$p" "$(read_value "$path/cpu.max")" "$(read_value "$path/memory.max")" \
          "$(read_value "$path/memory.swap.max")"
      else
        printf '%-16s missing  %s\n' "sut:$p" "$path"
      fi
    done
  fi
  status_one "$GENERATOR_PATH" "generator"
}

remove_one() {
  local path=$1 label=$2
  if [[ ! -d "$path" ]]; then
    log "$label already absent"
    return 0
  fi
  local procs children
  procs="$(awk 'END {print NR}' "$path/cgroup.procs" 2>/dev/null || echo 0)"
  if [[ "$procs" != "0" ]]; then
    die "refusing to remove $path: it still contains $procs process(es)"
  fi
  children="$(find "$path" -mindepth 1 -maxdepth 1 -type d 2>/dev/null | wc -l)"
  if [[ "$children" != "0" ]]; then
    die "refusing to remove $path: it still has $children child cgroup(s)"
  fi
  say "rmdir $path"
  [[ "$DRY_RUN" == "1" ]] || rmdir "$path"
}

remove_cgroups() {
  require_cgroup2
  if [[ "$LAYOUT" == "slice" ]]; then
    log "slice layout: systemd slices are managed externally; not removing $SUT_PATH or $GENERATOR_PATH"
    return 0
  fi
  remove_one "$SUT_PATH" "sut:$PLATFORM"
  remove_one "$GENERATOR_PATH" "generator"
}

case "$COMMAND" in
  verify) verify_cgroups ;;
  ensure|create) ensure_cgroups ;;
  status) show_status ;;
  remove) remove_cgroups ;;
  help|-h|--help) usage ;;
  *) die "unknown command '$COMMAND' (verify|ensure|create|status|remove)" ;;
esac
