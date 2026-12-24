#!/usr/bin/env bash
# cgroups.sh setup NAME CPUSET MEM_MB   — a parent cgroup for docker --cgroup-parent=/NAME (cgroupfs driver).
# Works on cgroup v2 and v1. CPU quota = number of CPUs in the cpuset. Swap off.
set -euo pipefail
cmd=$1 name=$2 cpus=$3 mem=$(( $4 * 1024 * 1024 ))
ncpu() { python3 -c "import sys;n=0
for p in sys.argv[1].split(','):
  a,_,b=p.partition('-'); n+=int(b or a)-int(a)+1
print(n)" "$1"; }
q=$(( $(ncpu "$cpus") * 100000 ))
[ "$cmd" = setup ] || { echo "usage: cgroups.sh setup NAME CPUSET MEM_MB" >&2; exit 2; }
docker info -f '{{.CgroupDriver}}' | grep -qx cgroupfs || { echo "TOPOLOGY=cgroup needs the cgroupfs Docker driver" >&2; exit 1; }
if [ -f /sys/fs/cgroup/cgroup.controllers ]; then
  R=/sys/fs/cgroup; for c in cpuset cpu memory pids; do grep -qw $c $R/cgroup.subtree_control || echo "+$c" > $R/cgroup.subtree_control; done
  mkdir -p "$R/$name"; echo "$cpus" > "$R/$name/cpuset.cpus"; cat $R/cpuset.mems.effective > "$R/$name/cpuset.mems"
  echo "$q 100000" > "$R/$name/cpu.max"; echo "$mem" > "$R/$name/memory.max"; echo 0 > "$R/$name/memory.swap.max" 2>/dev/null || true
  for c in cpuset cpu memory pids; do echo "+$c" > "$R/$name/cgroup.subtree_control" 2>/dev/null || true; done
else
  DPID=$(pgrep -xo dockerd)
  base() { echo "/sys/fs/cgroup/$1$(awk -F: -v c="$1" '$2 ~ "(^|,)"c"(,|$)" {print $3}' /proc/$DPID/cgroup | sed 's#^/$##')"; }
  for c in cpu cpuacct cpuset memory pids; do mkdir -p "$(base $c)/$name"; done
  echo "$cpus" > "$(base cpuset)/$name/cpuset.cpus"; cat "$(base cpuset)/cpuset.mems" > "$(base cpuset)/$name/cpuset.mems"
  echo 100000 > "$(base cpu)/$name/cpu.cfs_period_us"; echo "$q" > "$(base cpu)/$name/cpu.cfs_quota_us"
  m=$(base memory)/$name
  echo "$mem" > "$m/memory.memsw.limit_in_bytes" 2>/dev/null || true; echo "$mem" > "$m/memory.limit_in_bytes"; echo "$mem" > "$m/memory.memsw.limit_in_bytes" 2>/dev/null || true
fi
echo "cgroup $name cpus=$cpus quota=${q}us mem=${mem}"
