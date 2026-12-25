#!/usr/bin/env bash
# 1 Hz DB activity sampler over ONE long-lived session (no per-second process spawn on the SUT).
# dbsample.sh OUT_CSV DURATION_S KIND(pg|mysql) CONTAINER USER DB [PASSWORD]
set -uo pipefail
out=$1 dur=$2 kind=$3 ctr=$4 user=$5 db=$6 pw=${7:-}
n=$(( ${dur%.*} ))
echo "ts,active,idle_in_tx,lock_waiting,total" > "$out"     # rows are appended as they come, so a stopped sampler leaves a valid file
if [ "$kind" = pg ]; then
  q="select extract(epoch from now())::numeric(16,3), count(*) filter (where state='active'), count(*) filter (where state like 'idle in%'), count(*) filter (where wait_event_type='Lock'), count(*) from pg_stat_activity where datname=current_database() and pid<>pg_backend_pid();"
  { echo '\pset format csv'; echo '\pset tuples_only on'; for _ in $(seq "$n"); do echo "$q"; echo '\! sleep 1'; done; } \
    | docker exec -i "$ctr" psql -X -q -U "$user" -d "$db" 2>/dev/null | grep --line-buffered -E '^[0-9]' >> "$out"
else
  q="select unix_timestamp(now(3)), sum(command<>'Sleep'), 0, (select count(*) from performance_schema.data_lock_waits), count(*) from information_schema.processlist where db='$db';"
  { for _ in $(seq "$n"); do echo "$q"; echo "do sleep(1);"; done; } \
    | if [ -n "$pw" ]; then docker exec -i -e MYSQL_PWD="$pw" "$ctr" mysql -N -B -u "$user" "$db"
      # no password given: use the container's own MYSQL_ROOT_PASSWORD, so no secret is written to a run's files
      else docker exec -i "$ctr" sh -c 'MYSQL_PWD="$MYSQL_ROOT_PASSWORD" exec mysql -N -B -u "$0" "$1"' "$user" "$db"; fi 2>/dev/null \
    | tr '\t' ',' | grep --line-buffered -E '^[0-9]' >> "$out"
fi
