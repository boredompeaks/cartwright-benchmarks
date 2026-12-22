# shellcheck shell=bash
# Compose argument assembly and stack guards.
#
# The base compose file is owned by the adapter and is never modified. The
# runner adds the shared Nginx overlay and, for the tuned profile, the
# adapter's own compose.tuned.yml when it has one. The explicit capacity
# profile layers compose.capacity.yml (and compose.pgstat.yml when
# BENCH_PG_STAT_STATEMENTS=1) instead; it is a diagnostic, never a headline run.
# BENCH_THROTTLES=off layers the adapter's app-level throttle/backoff overlay
# (compose.throttle-off.yml) on any other profile; capacity already carries
# those settings and is never layered twice.

# shellcheck source=./common.sh
# shellcheck disable=SC1091
. "$(dirname "${BASH_SOURCE[0]}")/common.sh"

# Upstream app service:port for the Nginx proxy, per adapter compose file.
# Adapters own their compose service names; BENCH_APP_UPSTREAM overrides this
# when a new engine publishes a different service/port.
app_upstream() {
  if [[ -n "${BENCH_APP_UPSTREAM:-}" ]]; then
    printf '%s' "$BENCH_APP_UPSTREAM"
    return 0
  fi
  # Service names must match adapters/<engine>/compose.yml exactly; a wrong
  # name makes Nginx fail at startup with "host not found in upstream".
  case "$1" in
    cartwright)  printf 'backend:8000' ;;
    saleor)      printf 'api:8000' ;;
    medusa)      printf 'medusa-api:9000' ;;
    vendure)     printf 'vendure-server:3000' ;;
    evershop)    printf 'evershop:3000' ;;
    woocommerce) printf 'web:80' ;;
    *)           return 1 ;;
  esac
}

# Effective client-IP / X-Forwarded-For policy. Identical default for every
# platform: when app throttles exist (they do on every adapter that has an
# auth/cart/coupon surface), each VU gets its own client address and the shared
# Nginx preserves it. An explicit BENCH_SIMULATE_CLIENT_IPS=0 keeps the old
# shared-gateway behaviour, is recorded in the manifest, and is never silently
# ignored. BENCH_CLIENT_IP_POLICY is exported so manifest.js records the
# effective policy in its non-secret BENCH_* inputs.
ensure_client_ip_env() {
  local profile="${1:-${BENCH_DEPLOY_PROFILE:-${BENCH_PROFILE:-}}}"
  local simulate="${BENCH_SIMULATE_CLIENT_IPS:-1}" trust="${BENCH_TRUST_CLIENT_XFF:-}"
  case "${simulate,,}" in
    0|false|no|off) simulate=0 ;;
    *) simulate=1 ;;
  esac
  if [[ -z "$trust" ]]; then
    if [[ "$simulate" == "1" || "$profile" == "capacity" || "${BENCH_THROTTLES:-}" == "off" ]]; then
      trust=1
    else
      trust=0
    fi
  fi
  [[ "$profile" == "capacity" || "${BENCH_THROTTLES:-}" == "off" ]] && trust=1
  export BENCH_SIMULATE_CLIENT_IPS="$simulate"
  export BENCH_TRUST_CLIENT_XFF="$trust"
  # Simulation and XFF trust are separate facts: a throttle-off run may trust
  # a caller XFF while simulation is explicitly off (so no per-VU address is
  # generated). Never label that case per_vu_xff.
  export BENCH_CLIENT_IP_SIMULATION="$simulate"
  export BENCH_CLIENT_IP_XFF_TRUST="$trust"
  if [[ "$simulate" == "1" ]]; then
    if [[ "$trust" == "1" ]]; then
      export BENCH_CLIENT_IP_POLICY="per_vu_xff"
    else
      export BENCH_CLIENT_IP_POLICY="per_vu_xff_untrusted"
    fi
  elif [[ "$trust" == "1" ]]; then
    export BENCH_CLIENT_IP_POLICY="shared_gateway_trusted_xff"
  else
    export BENCH_CLIENT_IP_POLICY="shared_gateway"
  fi
}

# Exports the compose-time environment for one stack. Contains no secrets.
prepare_stack_env() {
  local platform=$1 profile=$2 upstream
  upstream="$(app_upstream "$platform")" || die "no app upstream known for '$platform'"

  # Docker uses the systemd cgroup driver here, so the pre-created systemd
  # slices are the enforcement point: bench.slice for the SUT (all platform
  # services plus the shared Nginx) and benchgen.slice for the load generator
  # and adapter driver. Override only when the host really has differently
  # named slices.
  local layout="${BENCH_CGROUP_LAYOUT:-slice}"
  export BENCH_CGROUP_PARENT="${BENCH_CGROUP_PARENT:-bench.slice}"
  export BENCH_GENERATOR_CGROUP="${BENCH_GENERATOR_CGROUP:-benchgen.slice}"
  if [[ "$layout" == "slice" ]]; then
    [[ "$BENCH_CGROUP_PARENT" == *.slice ]] \
      || die "BENCH_CGROUP_PARENT='$BENCH_CGROUP_PARENT' is not a systemd slice (expected something.slice)"
    [[ "$BENCH_GENERATOR_CGROUP" == *.slice ]] \
      || die "BENCH_GENERATOR_CGROUP='$BENCH_GENERATOR_CGROUP' is not a systemd slice (expected something.slice)"
  fi
  export BENCH_SUT_CGROUP="$BENCH_CGROUP_PARENT"
  export APP_UPSTREAM="$upstream"
  export BENCH_NGINX_CONF="$REPO_ROOT/nginx/nginx.conf"
  export BENCH_NGINX_PORT="${BENCH_NGINX_PORT:-8080}"
  export BENCH_PROFILE="$profile"
  # Benchmark-only: preserve the generator's per-VU X-Forwarded-For. The
  # default is per-VU distinct client IPs on every platform; capacity and
  # throttle-off runs force it on because their throttle buckets key on the
  # client address.
  ensure_client_ip_env "$profile"

  # The adapter compose files publish the app on 8080 for some engines
  # (WooCommerce today). Move that host port aside so the shared Nginx can own
  # 8080. Adapters that need a tuning mount can set BENCH_HTTP_PORT themselves.
  case "$platform" in
    woocommerce)
      export BENCH_PORT="${BENCH_APP_HOST_PORT:-18080}"
      ;;
  esac
}

# Fills COMPOSE_CMD and COMPOSE_PROFILE_ARGS for one platform/profile.
build_compose_cmd() {
  local platform=$1 profile=$2 dir capacity_layered=0
  dir="$(adapter_dir "$platform")"
  [[ -f "$dir/compose.yml" ]] || die "missing $dir/compose.yml"

  COMPOSE_CMD=(
    docker compose
    --project-directory "$dir"
    --project-name "bench-$platform"
    -f "$dir/compose.yml"
  )
  COMPOSE_PROFILE_ARGS=()

  if [[ "$profile" == "tuned" && -f "$dir/compose.tuned.yml" ]]; then
    COMPOSE_CMD+=(-f "$dir/compose.tuned.yml")
    # WooCommerce's tuned overlay also defines a profiled WP-Cron service.
    if [[ "$platform" == "woocommerce" ]]; then
      COMPOSE_PROFILE_ARGS+=(--profile tuned)
    fi
  elif [[ "$profile" == "capacity" && -f "$dir/compose.capacity.yml" ]]; then
    # Explicit capacity profile only: unlimited throttles + per-VU XFF trust.
    COMPOSE_CMD+=(-f "$dir/compose.capacity.yml")
    capacity_layered=1
  fi

  # Throttle-off is the app-level throttle/backoff disablement alone (Gunicorn
  # sizing is a separate sweep). The capacity overlay already contains the same
  # settings, so never layer both. Throttle-off is no longer part of the
  # comparative protocol: an explicit override (recorded) or a
  # diagnostic/capacity run is required before the overlay is layered.
  if [[ "${BENCH_THROTTLES:-}" == "off" && "$capacity_layered" == "0" \
    && -f "$dir/compose.throttle-off.yml" ]]; then
    if [[ "${BENCH_THROTTLE_OFF_ALLOWED:-0}" != "1" && "${BENCH_ALLOW_THROTTLE_OFF:-0}" != "1" ]]; then
      die "refusing to layer $(basename "$dir")/compose.throttle-off.yml: BENCH_THROTTLES=off was removed from the comparative protocol. Set BENCH_ALLOW_THROTTLE_OFF=1 to override explicitly (recorded), or use a diagnostic/capacity run."
    fi
    COMPOSE_CMD+=(-f "$dir/compose.throttle-off.yml")
  fi

  # Optional PostgreSQL observability. Layered after the profile overlay so it
  # is the final `db` command; only when explicitly requested.
  if [[ "${BENCH_PG_STAT_STATEMENTS:-0}" == "1" && -f "$dir/compose.pgstat.yml" ]]; then
    COMPOSE_CMD+=(-f "$dir/compose.pgstat.yml")
  fi

  # Chaos runs only: grant the database container NET_ADMIN (and nothing else)
  # so `tc netem` can be applied. The overlay is platform-specific because the
  # database service name differs; it is never layered for normal runs.
  if [[ "${BENCH_CHAOS_COMPOSE:-0}" == "1" ]]; then
    local chaos_file="$RUNNER_DIR/compose/chaos.${platform}.compose.yml"
    [[ -f "$chaos_file" ]] || die "missing chaos compose overlay for '$platform': $chaos_file"
    COMPOSE_CMD+=(-f "$chaos_file")
  fi

  COMPOSE_CMD+=(-f "$RUNNER_DIR/compose/nginx.compose.yml")
}

# docker compose <base args> <profile args> <subcommand...>
compose() {
  "${COMPOSE_CMD[@]}" "${COMPOSE_PROFILE_ARGS[@]}" "$@"
}

# Prints the command with no secret values (there are none in the argv).
compose_string() {
  printf '%q ' "${COMPOSE_CMD[@]}" "${COMPOSE_PROFILE_ARGS[@]}" "$@"
  printf '\n'
}

compose_project_running() {
  local project="bench-$1"
  running_bench_projects | grep -qx "$project"
}

# Audits the resolved compose stack for the fairness isolation invariants the
# runner owns: real slice parent for every service, memory budget inside the
# SUT slice including the shared Nginx, loopback-only DB/Redis published
# ports, and root services either absent or not publishing ports. The compose
# config JSON contains environment values, so it is piped straight to jq and
# never printed. Writes a bounded audit artifact under results/.state/.
audit_compose_isolation() {
  local platform=$1 profile=$2 mem_limit="${BENCH_SUT_MEMORY_MAX:-4294967296}"
  local audit_file="$STATE_DIR/compose-audit-${platform}-${profile}.json"
  local out warnings
  require_cmd jq
  if ! out="$("${COMPOSE_CMD[@]}" "${COMPOSE_PROFILE_ARGS[@]}" config --format json 2>/dev/null | jq -c \
    --arg cgroup "$BENCH_SUT_CGROUP" \
    --arg platform "$platform" \
    --argjson memlimit "$mem_limit" '
    . as $doc
    | ($doc.services // {}) as $svc
    | [$svc | to_entries[] | .value as $v
        | (($v.labels // {})
            | if type == "array" then
                (map(split("=") | {(.[0]): (.[1:] | join("="))}) | add // {})
              elif type == "object" then .
              else {} end) as $labels
        | {
        name: .key,
        mem_limit: (($v.mem_limit // null) | if . == null then null else (tostring | tonumber) end),
        memswap_limit: (($v.memswap_limit // null) | if . == null then null else (tostring | tonumber) end),
        cgroup_parent: ($v.cgroup_parent // null),
        user: (if $v.user == null then null else ($v.user | tostring) end),
        user_declared: ($v.user != null),
        labels: $labels,
        root_tool: ($labels["commerce-bench.root-tool"] // null),
        image: ($v.image // null),
        ports: [($v.ports // [])[]? | {
          target: .target,
          host_ip: (.host_ip // null),
          published: (if .published == null then null else (.published | tostring) end)
        }]
      }] as $services
    | (([$services[].mem_limit // 0] | add) // 0) as $total
    | ($services | map(select(.name == "nginx")) | .[0]) as $nginx
    | {
        schema: "commerce-bench/compose-audit/1",
        platform: $platform,
        cgroup_parent: $cgroup,
        memory_limit_bytes: $memlimit,
        nginx_mem_limit_bytes: ($nginx.mem_limit // null),
        memory_total_bytes: $total,
        services: $services,
        failures: ([
          (if ($services | length) == 0 then "compose config has no services" else empty end),
          (if ($total > $memlimit)
            then "total mem_limit \($total) exceeds SUT slice \($memlimit) bytes (shared Nginx included)"
            else empty end),
          ($services[] | select(.mem_limit == null)
            | "service \(.name) has no mem_limit; cannot prove the 4 GiB budget"),
          ($services[] | select(.cgroup_parent != $cgroup)
            | "service \(.name) cgroup_parent=\(.cgroup_parent // "<unset>") want \($cgroup)"),
          ($services[]
            | select((.name | test("db|postgres|mysql|redis"; "i")))
            | .ports[]
            | select((.host_ip // "") != "127.0.0.1" and (.host_ip // "") != "::1")
            | "service \(.name) publishes port \(.target) on non-loopback host_ip \(.host_ip // "<all interfaces>")"),
          ($services[]
            | select((((.user // "") | tostring) | test("^(0(:0)?|root)$")))
            | select((.ports | length) > 0)
            | "root service \(.name) publishes a port"),
          ($services[]
            | select(.name == "nginx")
            | select(.user_declared | not)
            | select(.root_tool == null)
            | "nginx runs as implicit root; document it as a tool with label commerce-bench.root-tool (or set an explicit user)")
        ]),
        warnings: ([
          ($services[]
            | select(.root_tool != null)
            | "root tool \(.name) is documented: \(.root_tool)"),
          ($services[]
            | select((((.user // "") | tostring) | test("^(0(:0)?|root)$")))
            | select((.ports | length) == 0)
            | "root service \(.name) has no published ports; document the exception"),
          ($services[]
            | select(.mem_limit != null and (.memswap_limit == null or .memswap_limit != .mem_limit))
            | "service \(.name) memswap_limit != mem_limit (the slice has swap 0; set memswap_limit in the template)"),
          ($services[]
            | select(.image != null and (.image | test("@sha256:") | not))
            | "service \(.name) image is not digest-pinned: \(.image)")
        ])
      }
    | .ok = ((.failures | length) == 0)')"; then
    die "could not resolve compose config for the isolation audit (bench-$platform/$profile)"
  fi
  [[ -n "$out" ]] || die "compose isolation audit produced no result (bench-$platform/$profile)"
  mkdir -p "$STATE_DIR"
  printf '%s\n' "$out" > "$audit_file"
  if [[ "$(jq -r '.ok' <<<"$out")" != "true" ]]; then
    jq -r '.failures[] | "  - " + .' <<<"$out" >&2 || true
    die "compose isolation audit failed for bench-$platform ($profile); see $audit_file"
  fi
  warnings="$(jq -r '.warnings[]?' <<<"$out")"
  if [[ -n "$warnings" ]]; then
    while IFS= read -r line; do
      [[ -n "$line" ]] && warn "compose audit: $line"
    done <<<"$warnings"
  fi
  log "compose isolation audit ok: services=$(jq -r '.services | length' <<<"$out") memory_total=$(jq -r '.memory_total_bytes' <<<"$out") <= $mem_limit bytes"
}

wait_for_healthy() {
  local platform=$1 timeout=${2:-900} elapsed=0 unhealthy
  log "waiting up to ${timeout}s for bench-$platform services to become healthy"
  while (( elapsed < timeout )); do
    unhealthy="$("${COMPOSE_CMD[@]}" "${COMPOSE_PROFILE_ARGS[@]}" ps --format json 2>/dev/null \
      | jq -r 'if type == "array" then .[] else . end | select(.Health != "" and .Health != "healthy" and .State == "running") | .Service' 2>/dev/null || true)"
    if [[ -z "$unhealthy" ]]; then
      if "${COMPOSE_CMD[@]}" "${COMPOSE_PROFILE_ARGS[@]}" ps --status running --services 2>/dev/null | grep -qx nginx; then
        log "stack healthy"
        return 0
      fi
    fi
    sleep 5
    elapsed=$((elapsed + 5))
  done
  "${COMPOSE_CMD[@]}" "${COMPOSE_PROFILE_ARGS[@]}" ps >&2 || true
  die "timed out waiting for bench-$platform to become healthy"
}
