#!/usr/bin/env python3
"""1 Hz resource collector. Reads cgroup counters of each container straight from the kernel (v1 or v2),
plus host CPU steal/iowait and disk IOPS. Usage: collect.py OUT_DIR DURATION_S ROLE_MAP_JSON
ROLE_MAP_JSON: {"<container name>": "app|worker|db|cache|edge|gateway|loadgen", ...}"""
import json, os, subprocess, sys, time

def cgroup_dir(pid):
    v2 = None; v1 = {}
    for line in open(f"/proc/{pid}/cgroup"):
        hid, ctrl, path = line.rstrip("\n").split(":", 2)
        if hid == "0" and ctrl == "": v2 = path
        for c in ctrl.split(","): v1[c] = path
    if v2 is not None and os.path.exists("/sys/fs/cgroup/cgroup.controllers"):
        return {"v": 2, "dir": "/sys/fs/cgroup" + v2}
    return {"v": 1, "cpu": f"/sys/fs/cgroup/cpuacct{v1.get('cpuacct', v1.get('cpu', ''))}", "mem": f"/sys/fs/cgroup/memory{v1.get('memory', '')}"}

def rd(p, default=0):
    try: return open(p).read()
    except OSError: return default

def sample(cg):
    if cg["v"] == 2:
        d = cg["dir"]; st = dict(l.split() for l in rd(d + "/cpu.stat", "").splitlines() if l)
        ms = dict(l.split() for l in rd(d + "/memory.stat", "").splitlines() if l)
        ev = dict(l.split() for l in rd(d + "/memory.events", "").splitlines() if l)
        return int(st.get("usage_usec", 0)) * 1000, int(rd(d + "/memory.current", 0) or 0), int(ms.get("anon", 0)), int(ev.get("oom_kill", 0))
    ms = dict(l.split() for l in rd(cg["mem"] + "/memory.stat", "").splitlines() if l)
    oom = dict(l.split() for l in rd(cg["mem"] + "/memory.oom_control", "").splitlines() if l)
    return int(rd(cg["cpu"] + "/cpuacct.usage", 0) or 0), int(rd(cg["mem"] + "/memory.usage_in_bytes", 0) or 0), \
        int(ms.get("total_rss", ms.get("rss", 0))) + int(ms.get("total_rss_huge", 0)), int(oom.get("oom_kill", 0))

def host():
    f = open("/proc/stat").readline().split()[1:]
    cpu = list(map(int, f)) + [0] * 10   # user nice system idle iowait irq softirq steal
    rio = wio = 0
    for l in rd("/proc/diskstats", "").splitlines():
        x = l.split()
        if len(x) > 7 and not x[2].startswith(("loop", "ram", "dm-")) and not x[2][-1].isdigit():
            rio += int(x[3]); wio += int(x[7])
    return cpu[:8], rio, wio

def main():
    out, dur, roles = sys.argv[1], float(sys.argv[2]), json.loads(sys.argv[3])
    os.makedirs(out, exist_ok=True)
    cgs = {}
    def scan():                                    # containers that start later (k6) are picked up on the next scan
        for name in roles:
            if name in cgs: continue
            try:
                pid = subprocess.check_output(["docker", "inspect", "-f", "{{.State.Running}} {{.State.Pid}}", name], text=True, stderr=subprocess.DEVNULL).split()
                if pid[0] == "true" and pid[1] != "0": cgs[name] = cgroup_dir(pid[1])
            except (subprocess.CalledProcessError, IndexError, FileNotFoundError): pass
    def meta():
        json.dump({"containers": {n: {"role": roles[n], "cgroup": c} for n, c in cgs.items()}, "ncpu": os.cpu_count()},
                  open(os.path.join(out, "collect_meta.json"), "w"), indent=1)
    scan(); meta()
    s = open(os.path.join(out, "stats.csv"), "w"); s.write("ts,unit,role,cpu_ns,mem_bytes,rss_bytes,oom_kill\n")
    h = open(os.path.join(out, "host.csv"), "w"); h.write("ts,user,nice,system,idle,iowait,irq,softirq,steal,read_ios,write_ios\n")
    end = time.time() + dur; k = 0
    while time.time() < end:
        t = time.time(); k += 1
        if k % 3 == 0 and len(cgs) < len(roles):
            n0 = len(cgs); scan()
            if len(cgs) != n0: meta()
        for n, cg in cgs.items():
            c, m, r, o = sample(cg); s.write(f"{t:.3f},{n},{roles[n]},{c},{m},{r},{o}\n")
        cpu, ri, wi = host(); h.write(f"{t:.3f}," + ",".join(map(str, cpu)) + f",{ri},{wi}\n")
        s.flush(); h.flush()
        time.sleep(max(0, 1 - (time.time() - t)))
    meta()

if __name__ == "__main__":
    main()
