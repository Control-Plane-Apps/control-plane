"""Owner-only 121C adapter. Run installed, root-owned code with python3 -IB.

acquire takes machine (Office-1 or Office-2), environmentId, Linux boot UUID,
envelope {bytes, millicores} and the owner's current authorized, responsive,
ioSafe, releaseHold and ciPending decisions. Optional diskBytes is additional
physical volume growth. Optional ttlMs shortens the six second upper bound.
Publish synchronously inside the context.
No caller-supplied paths, clocks, observations or capacity overrides.

Integration contract for a separately reviewed host rollout, under admit.lock:
* Install this module beside commitments.py. Return protect(result) from
  commitments.collect, including the broker's expected-PID path. The service
  charge is then visible to the controller, CI checks, direct placements,
  service memcap admissions and the independent inventory. Keep memcap.
* The shared CPU scheduler must debit peer_cpu(idle, inventory) before granting
  peer growth. It owns /run/{office1,nickpc}-agent-envelope.json, a single
  root-owned atomic receipt {machine, environmentId, boot, envelope,
  cpuReservedMillicores, reservationId, committedMono, validUntilMono,
  writer, server}.
  writer and server are [pid, Linux start ticks] for the controller and
  destination server. committedMono uses time.monotonic(). Issue after the
  matching CPU debit across schedulers. Keep the debit and file through
  renewals, publisher failure and expiry until outstanding claims drain.
  The owner uses agent_capacity_scheduler.py and the installed host hooks
  in agent_capacity_hooks.py. Use renewal() under the lock after confirming
  continued CPU backing. Publish it atomically, then wait for fresh inventory
  and a matching controller heartbeat before calling acquire again. An expired
  receipt closes publication but retains the charge even on controller restart.
  After exclusion and drain replace under lock with the inactive record
  {machine, boot, released: true}, retaining normal peer scheduling. This
  is a durable, per-boot incremental reservation, never an expiry timer.
* Before enabling publication verify all consumers including the broker and
  CPU scheduler. Unmodified 121C has no CPU reservation API and cannot issue
  this receipt. Neither config nor a receipt alone opens stock 121C.
"""

from contextlib import contextmanager
import fcntl
import hashlib
import json
import math
import os
from pathlib import Path
import re
import socket
import stat
import sys
import time
import types

G = 1 << 30
ROOT = Path("/sys/fs/cgroup")
DEV = ROOT / "system.slice/control-plane-agent.service"
BOOT = Path("/proc/sys/kernel/random/boot_id")
HOSTS = {
    "Office-1": ("office1", "C", "f75d1e853f146a6b323f73887e5b7d65554882e644904326a8112088b0ba389b"),
    "Office-2": ("nickpc", "D", "bbddf8899eaf64a37186ee3536870b6050aa52761ef74a20ee9760194cde2413"),
}


def require(ok, message):
    if not ok:
        raise ValueError(message)


def uint(value):
    require(type(value) is int and value >= 0, "invalid resource quantity")
    return value


def trusted(path, kind=stat.S_ISREG):
    for parent in path.parents:
        st = parent.lstat()
        require(stat.S_ISDIR(st.st_mode) and not st.st_uid and not st.st_mode & 0o022,
                "untrusted parent")
    st = path.lstat()
    require(kind(st.st_mode) and not st.st_uid and
            (kind is stat.S_ISSOCK or not st.st_mode & 0o022), "untrusted " + path.name)
    return st


@contextmanager
def opened(path):
    st = trusted(path)
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as f:
        require(os.path.samestat(st, os.fstat(f.fileno())), "file replaced")
        yield f


def read(path):
    with opened(path) as f:
        data = f.read(1024 ** 2)
        require(len(data) < 1024 ** 2, "oversized evidence")
        return data


def local_machine():
    host = socket.gethostname().lower()
    return "Office-2" if host == "nickpc" else host.title()


def receipt_path(machine):
    key = HOSTS[machine][0]
    return Path(f"/run/{key}-agent-envelope.json")


def receipt(machine, allow_released=False):
    r = json.loads(read(receipt_path(machine)))
    require(r["machine"] == machine and r["boot"] == BOOT.read_text().strip()
            and local_machine() == machine, "foreign receipt")
    if allow_released and set(r) == {"machine", "boot", "released"} and r["released"] is True:
        return r
    require("released" not in r and isinstance(r["environmentId"], str) and r["environmentId"]
            and re.fullmatch("[0-9a-f]{32}", r["reservationId"])
            and uint(r["envelope"]["bytes"]) > 0
            and uint(r["envelope"]["millicores"]) == uint(r["cpuReservedMillicores"]) > 0,
            "uncommitted envelope")
    for pair in (r["server"], r["writer"]):
        require(isinstance(pair, list) and len(pair) == 2 and all(uint(n) > 0 for n in pair),
                "invalid reservation identity")
    start, end = r["committedMono"], r["validUntilMono"]
    require(all(type(t) in (float, int) and math.isfinite(t) for t in (start, end))
            and 0 < start <= time.monotonic()
            and (("cancelling" not in r and end > start) or
                 (allow_released and r.get("cancelling") is True and end == 0)),
            "invalid or cancelled reservation")
    return r


def renewal(previous, writer, valid_until_mono):
    """Prepare an unchanged debit for the CPU owner to recommit under admit.lock.

    The owner supplies the independently checked live 121C writer. Changing
    destination, server or resources requires a drained handback. Renewing a
    writer does not advance the controller's own heartbeat.
    """
    current = receipt(previous["machine"])
    now = time.monotonic()
    require(current == previous and current["validUntilMono"] > now
            and len(writer) == 2 and all(uint(v) > 0 for v in writer)
            and math.isfinite(valid_until_mono) and now < valid_until_mono
            and valid_until_mono >= current["validUntilMono"], "invalid renewal")
    committed = current["committedMono"] if writer == current["writer"] else now
    return {**current, "writer": list(writer), "committedMono": committed,
            "validUntilMono": valid_until_mono}


def protect(inventory):
    """Installed commitments.collect hook. Never silently drop a missing debit."""
    r = receipt(local_machine(), allow_released=True)
    require(inventory["boot"] == r["boot"] and "agentEnvelope" not in inventory,
            "duplicate or foreign charge")
    if r.get("released"):
        return {**inventory, "agentEnvelope": r}
    service = inventory["service"]
    return {**inventory, "agentEnvelope": r,
            "service": {**service, "growth": uint(service["growth"]) + r["envelope"]["bytes"]}}


def peer_cpu(idle, inventory):
    """Remaining millicores for other schedulers, under the same lock."""
    r = receipt(local_machine(), allow_released=True)
    require(inventory["boot"] == r["boot"] and inventory["agentEnvelope"] == r, "stale CPU charge")
    return uint(idle) if r.get("released") else max(0, uint(idle) - r["cpuReservedMillicores"])


def installed(key, name, digest=None):
    path = Path(f"/usr/local/lib/{key}-memory/{name}.py")
    data = read(path)
    if digest:
        require(hashlib.sha256(data).hexdigest() == digest, "unexpected controller version")
    module = types.ModuleType(name)
    module.__file__ = str(path)
    # The 121C broker and inventory also import siblings from this directory.
    sys.path.insert(0, str(path.parent))
    try:
        exec(compile(data, str(path), "exec"), vars(module))
    finally:
        sys.path.pop(0)
    return module


def check_evaluator(node):
    """Require the local evaluator before acquiring host resources.

    Node can otherwise resolve a missing Effect package from an ancestor.
    Release stages the locked package directly beside the owner scripts.
    """
    trusted(Path(node))
    check_evaluator_package(Path(__file__).resolve(strict=True).parent)


def check_evaluator_package(directory):
    trusted(directory / "publish-agent-capacity.ts")
    trusted(directory / "agent-demand.ts")
    package = directory / "node_modules/effect"
    metadata = json.loads(read(package / "package.json"))
    require(metadata["name"] == "effect" and metadata["version"] == "4.0.0-rc.115",
            "unexpected evaluator dependency")
    for name in ("Clock", "Effect", "Schema"):
        trusted(package / "dist" / (name + ".js"))


def cpus(value):
    require(re.fullmatch(r"[0-9]+(?:-[0-9]+)?(?:,[0-9]+(?:-[0-9]+)?)*", value.strip()), "invalid cpuset")
    result = set()
    for part in value.strip().split(","):
        ends = list(map(int, part.split("-")))
        require(len(ends) in (1, 2) and 0 <= ends[0] <= ends[-1] < 65536, "invalid cpuset")
        result.update(range(ends[0], ends[-1] + 1))
    return result


def effective_cpus(group):
    # A cgroup v2 parent can delegate cpu without delegating cpuset. Only
    # inherit when both sides of that edge confirm the missing controller.
    require(group == ROOT or (ROOT in group.parents and ".." not in group.parts), "unknown cgroup")
    while group != ROOT:
        try:
            return cpus((group / "cpuset.cpus.effective").read_text())
        except FileNotFoundError:
            require("cpuset" not in (group / "cgroup.controllers").read_text().split()
                    and "cpuset" not in (group.parent / "cgroup.subtree_control").read_text().split(),
                    "missing delegated cpuset")
            group = group.parent
    return cpus((ROOT / "cpuset.cpus.effective").read_text())


def service_cpus(server):
    import pwd
    pid, started = server
    require(uint(pid) > 0 and uint(started) > 0, "invalid server identity")
    proc = Path("/proc") / str(pid)
    fields = (proc / "stat").read_text().rsplit(")", 1)[1].split()
    require(proc.stat().st_uid == pwd.getpwnam("cpagent").pw_uid
            and fields[0] in ("R", "S", "D", "I") and int(fields[19]) == started
            and (proc / "cgroup").read_text().strip() == "0::/" + str(DEV.relative_to(ROOT)),
            "server moved or replaced")
    allowed = effective_cpus(DEV) & os.sched_getaffinity(pid)
    require(allowed, "no eligible service CPU")
    return allowed


def counters(server, watchdog=None):
    ticks = {}
    for line in Path("/proc/stat").read_text().splitlines():
        name, *values = line.split()
        if re.fullmatch("cpu[0-9]+", name):
            row = list(map(int, values[:8]))
            ticks[int(name[3:])] = (sum(row), row[3])
    swap = dict(line.split() for line in Path("/proc/vmstat").read_text().splitlines())
    groups = []
    paths = [DEV, DEV.parent]
    if watchdog is None:
        allowed = service_cpus(server)
    else:
        allowed = effective_cpus(DEV) & os.sched_getaffinity(watchdog)
        group = Path("/proc", str(watchdog), "cgroup").read_text().strip()
        if group == "0::/non-systemd":
            target = ROOT / ("office1work.slice" if local_machine() == "Office-1" else "nickwork.slice")
            paths.append(ROOT / "non-systemd")
            if target.exists():
                paths.append(target)
        else:
            require(group == "0::/system.slice/control-plane-agent.service", "watchdog moved")
    for group in paths:
        if watchdog is not None:
            allowed &= effective_cpus(group)
            require(allowed, "no eligible watchdog CPU")
        quota, period = (group / "cpu.max").read_text().split()
        usage = dict(row.split() for row in (group / "cpu.stat").read_text().splitlines())
        groups.append((quota, int(period), int(usage["usage_usec"])))
    return (time.monotonic(), ticks, allowed,
            groups, (int(swap["pswpin"]), int(swap["pswpout"])))


def idle_cpu(start, end, *, allow_zero=False):
    elapsed = end[0] - start[0]
    require(.15 <= elapsed <= 2 and start[2] == end[2] and start[4] == end[4],
            "unstable CPU or swap")
    idle = 0
    for cpu in end[2]:
        total, free = (a - b for a, b in zip(end[1][cpu], start[1][cpu]))
        require(total > 0 and 0 <= free <= total, "invalid CPU counters")
        idle += free * 1000 // total
    require(len(start[3]) == len(end[3]), "CPU groups changed")
    for old, new in zip(start[3], end[3]):
        quota, period, usage = new
        require(old[:2] == new[:2] and usage >= old[2] and period > 0, "CPU limits changed")
        if quota != "max":
            idle = min(idle, int(quota) * 1000 // period -
                       math.ceil((usage - old[2]) / (elapsed * 1000)))
    require(allow_zero or idle > 0, "no idle CPU")
    return max(0, idle)


def helper(machine):
    # The helper lives in a user-writable home. Drop privileges BEFORE opening
    # it and execute only the exact reviewed bytes (Office-2 uses a symlink).
    import pwd
    import subprocess
    user = pwd.getpwnam("cpagent")
    digest = {
        "Office-1": "59b16faef334560f8d09483087d89786209431ed3ea7d2be75f0297f22d2bcab",
        "Office-2": "28b57c26e1e20468c979db0c3c22b9da8d83fd9031892b616b47b94a529b884c",
    }[machine]
    check = """import hashlib, sys
path, digest = sys.argv[1:]
with open(path, 'rb') as f:
    data = f.read(65536)
if hashlib.sha256(data).hexdigest() != digest:
    sys.exit(75)
sys.argv = [path]
exec(compile(data, path, 'exec'), {'__name__':'__main__', '__file__':path})
"""
    subprocess.run(["/usr/bin/python3", "-IB", "-c", check,
                    f"/home/cpagent/.local/bin/{machine.lower()}-capacity", digest],
                   user=user.pw_uid, group=user.pw_gid, extra_groups=[], cwd="/",
                   env={"HOME": user.pw_dir, "PATH": "/usr/bin:/bin"},
                   stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                   stderr=subprocess.DEVNULL, timeout=2, check=True)


def evidence(d, key):
    trusted(d.ACTIVE)
    trusted(Path(f"/run/{key}-reserve.sock"), stat.S_ISSOCK)
    try:
        d.HOLD.lstat()
    except FileNotFoundError:
        pass
    else:
        raise ValueError("release hold")
    report, host, inventory = [json.loads(read(p)) for p in
                               (d.STATUS, d.HOST, Path(f"/run/{key}-other.json"))]
    d.require_writer(report)
    limits = list(d.limits())
    require(report["protocol"] == 121 and re.fullmatch("[a-f0-9]{32}", report["generation"])
            and "error" not in report and "intended" not in report
            and report["limits"] == limits and 0 < limits[0] <= limits[1] <= report["cap"]
            and report["host"] == host, "inconsistent controller")
    return report, host, inventory, limits


def io_time(report):
    at = report["ioHistory"]["at"]
    require(type(at) in (int, float) and math.isfinite(at) and at > 0, "invalid I/O sample time")
    return at


def io_transient(io):
    short, long = [], []
    for stream in ("host", "service"):
        for window, values in (("10", short), ("60", long)):
            value = io[stream + "Avg" + window]
            require(type(value) in (int, float) and 0 <= value <= 100, "invalid I/O PSI")
            values.append(value)
    require(max(short) < 25 and io["severe"] is False, "severe I/O pressure")
    require(max(long) < 8 and io["sustained"] is False, "sustained I/O pressure")
    transient = max(short) >= 5
    require(io["reason"] == ("transient" if transient else "clear"), "inconsistent I/O reason")
    return transient


def validate_io_recovery(state):
    require(isinstance(state, dict) and state.get("mode") in ("clear", "defer", "dispatch")
            and all(type(state.get(k)) in (int, float) and math.isfinite(state[k])
                    for k in ("at", "since", "short", "long"))
            and 0 < state["since"] <= state["at"]
            and 0 <= state["short"] < 25 and 0 <= state["long"] < 8,
            "invalid I/O recovery evidence")
    if state["mode"] == "dispatch":
        require(state["short"] < 3 and state["at"] - state["since"] >= 2,
                "uncorroborated I/O recovery")
    if state["mode"] == "clear":
        require(state["long"] < 5, "inconsistent I/O clearance")


def io_recovery(io, at, previous=None):
    """Controller-side I/O classification only. Reset history on writer or boot change.

    Publish as ioRecovery with the ordinary safety verdict. Never replace a
    controller refusal with this classification. A PSI average updates about
    every two seconds, so rapid polls cannot corroborate a quiet interval.
    """
    io_transient(io)
    require(type(at) in (int, float) and math.isfinite(at) and at > 0, "invalid PSI time")
    short = max(io["hostAvg10"], io["serviceAvg10"])
    long = max(io["hostAvg60"], io["serviceAvg60"])
    if previous is not None:
        validate_io_recovery(previous)
    # Enter recovery below 1% short PSI, revoke at 3%. Keep disk-heavy
    # activity parked until the long window falls below 4% after crossing 5%.
    mode = "defer"
    since = at
    if long < 4 or (long < 5 and (not previous or previous["mode"] == "clear")):
        mode = "clear"
    elif previous and 0 < at - previous["at"] < 6 and long <= previous["long"]:
        if previous["mode"] == "dispatch" and short < 3:
            mode = "dispatch"
            since = previous["since"]
        elif max(short, previous["short"]) < 1:
            since = previous["since"]
            if at - since >= 2 and long < previous["long"]:
                mode = "dispatch"
    return dict(mode=mode, at=at, since=since, short=short, long=long)


def check_windowed_io(report, io, dispatch):
    io_transient(io)
    long = max(io["hostAvg60"], io["serviceAvg60"])
    if "ioRecovery" not in report:
        require(long < 5, "sustained I/O pressure")
        return
    state = report["ioRecovery"]
    validate_io_recovery(state)
    require(0 <= report["mono"] - state["at"] < 6 and
            0 <= time.monotonic() - state["at"] < 6, "expired I/O evidence")
    if state["mode"] == "clear":
        require(long < 5, "sustained I/O pressure")
        return
    require(dispatch and state["mode"] == "dispatch"
            and max(io["hostAvg10"], io["serviceAvg10"]) < 3
            and long <= state["long"], "I/O recovery restricted to light dispatch")


def live_io():
    result = {}
    for stream, path in (("host", Path("/proc/pressure/io")), ("service", DEV / "io.pressure")):
        rows = [line.split()[1:] for line in path.read_text().splitlines()
                if line.split()[:1] == ["full"]]
        require(len(rows) == 1, "missing or ambiguous full I/O PSI")
        fields = dict(item.split("=", 1) for item in rows[0])
        require(len(fields) == len(rows[0]), "duplicate I/O PSI interval")
        for window in ("10", "60"):
            result[stream + "Avg" + window] = float(fields["avg" + window])
    # History belongs to the controller. A repeated read is not another generation.
    short = max(result["hostAvg10"], result["serviceAvg10"])
    long = max(result["hostAvg60"], result["serviceAvg60"])
    return dict(result, severe=short >= 25, sustained=long >= 8,
                reason="severe" if short >= 25 else "sustained" if long >= 8 else
                "transient" if short >= 5 else "clear")


def inspect_live(d, c, report, host, inventory, backing):
    # Trusted inventory publication can lag a broker. Rescan all scopes,
    # watchdogs and active CI via the installed 121C code, still under flock.
    live = c.collect()
    boot = backing["boot"]
    require(boot == report["boot"] == host["boot"] == BOOT.read_text().strip(),
            "boot mismatch")
    for item in (inventory, live):
        require(item["agentEnvelope"] == backing and item["boot"] == boot
                and item["unknown"] is False and item["scopes"] == report["scopes"]
                and uint(item["growth"]) <= report["external"]
                and uint(item["service"]["growth"]) == report["protected"]
                and item["direct"]["count"] == report["direct"] == 0,
                "inventory or backing changed")
    sample = d.sample(host=host, other=live, history=report["ioHistory"])
    measured = live_io()
    readings = (report["ioPressureV1"], sample["ioPressureV1"], measured)
    reasons = [io["reason"] for io in readings]
    if any(reason != "clear" for reason in reasons):
        # Diagnostics stay off the capacity decision and its numeric credits.
        print("Office I/O (controller, sample, kernel):",
              *(reason if reason in ("clear", "transient", "sustained", "severe") else "invalid"
                for reason in reasons), file=sys.stderr)
    require(report["pressure"] is False and sample["pressure"] is False, "combined pressure")
    for io in readings:
        io_transient(io)
    mode, cap = d.decide(sample)
    require(mode == report["mode"] and mode in ("idle", "sharing")
            and all(sample[k] == report[k] for k in ("active", "busy", "peaks", "total"))
            and d.remaining_ci(sample) <= report["ci_growth"]
            and not any(sample[k] or report[k] for k in ("hold", "pending", "unknown", "pressure"))
            and 0 < sample["available"] <= sample["total"]
            and report["limits"][1] <= cap, "live policy or CI mismatch")
    for kind, field, threshold in (("cpu", "some", 35), ("memory", "some", 2),
                                   ("memory", "full", .5)):
        require(0 <= d.pressure(kind)[field] < threshold, "unsafe pressure")
    high, hard = report["limits"]
    parent = DEV.parent
    ancestor = min(d.value(parent / name) for name in ("memory.high", "memory.max"))
    room = min(ancestor - d.value(parent / "memory.current"), high - sample["used"],
               hard - sample["used"] - 2 * G, cap - sample["dev"])
    # The publisher deducts protected and swap once. Preserve any additional
    # swap charge since publication and intersect live and reported headroom.
    room -= max(0, sample["swap_charge"] - report["swap_charge"])
    require(room >= report["protected"] + report["swap_charge"], "reservation no longer fits")
    return room, sample["ioPressureV1"], measured


def collect(config, d, c, key, volume):
    machine = config["machine"]
    backing = receipt(machine)
    require(all(backing[k] == config[k] for k in ("environmentId", "boot", "envelope")),
            "destination or reservation mismatch")
    pid, start = backing["server"]
    require(config["processServer"] == {"pid": pid, "start": str(start)},
            "wrong process registry")
    first = evidence(d, key)
    report, host, inventory, limits = first
    require(uint(host["disk"]) >= 10 * G + uint(config.get("diskBytes", 0))
            and uint(host["game"]) == 0, "physical storage or gaming gate")
    ttl_ms = uint(config.get("ttlMs", 6000))
    require(0 < ttl_ms <= 6000, "invalid lifetime")
    require(report["writer"] == backing["writer"] and 0 < backing["committedMono"] <= report["mono"],
            "controller has not acknowledged this reservation")
    start = counters(backing["server"])
    helper(machine)
    time.sleep(.2)
    room, sampled_io, measured_io = inspect_live(d, c, report, host, inventory, backing)
    # Competing scheduler grants are excluded by the committed CPU share.
    # The caller still supplies any unscheduled, untracked future growth.
    idle = min(idle_cpu(start, counters(backing["server"])), backing["cpuReservedMillicores"])
    last = evidence(d, key)
    require(first == last and receipt(machine) == backing, "evidence replaced")
    mono = time.monotonic()
    now = time.time()
    require(math.isfinite(backing["validUntilMono"]), "invalid reservation lifetime")
    ttl = min(ttl_ms / 1000, backing["validUntilMono"] - mono,
              6 - (mono - report["mono"]), 6 - (mono - io_time(report)),
              6 - (now - inventory["ts"]),
              18 - (now - host["ts"]))
    require(ttl >= .001 and 0 < report["mono"] <= mono and io_time(report) <= mono
            and inventory["ts"] <= now
            and host["ts"] <= now, "expired or future evidence")
    backed = backing["envelope"]["bytes"]
    require(backed <= min(uint(report["protected"]), uint(inventory["service"]["growth"])),
            "uncovered service charge")
    source = dict(kind="wsl", before=report, after=last[0], monotonic=mono,
                  writer=d.controller_identity(report["writer"][0]), limits=limits,
                  sampledIo=sampled_io, measuredIo=measured_io,
                  inventory=inventory, backedServiceBytes=backed, volume=volume,
                  idleMillicores=idle, ancestorHeadroom=[room], cpuPressureSafe=True)
    require(source["writer"] == report["writer"], "controller replaced")
    return dict(machine=machine, environmentId=config["environmentId"], boot=config["boot"],
                sampledAt=int(now * 1000), expiresAt=int((now + ttl) * 1000),
                envelope=backing["envelope"], source=source, authorized=True, responsive=True,
                releaseHold=False, helperPassed=True, swapStable=True, ioSafe=True, ciPending=False)


def owner_gates(config):
    require(uint(config["envelope"]["bytes"]) > 0 and uint(config["envelope"]["millicores"]) > 0,
            "invalid owner envelope")
    require(os.geteuid() == 0 and all(config[k] is True for k in ("authorized", "responsive", "ioSafe"))
            and config["releaseHold"] is False and config["ciPending"] is False, "owner closed")


@contextmanager
def acquire(config, expected=None):
    owner_gates(config)
    key, volume, digest = HOSTS[config["machine"]]
    lock = Path(f"/var/lib/{key}-ci/admit.lock")
    with opened(lock) as f:
        fcntl.flock(f, fcntl.LOCK_EX | fcntl.LOCK_NB)
        if expected is not None:
            require(receipt(config["machine"]) == expected, "reservation changed before publication")
        d = installed(key, "demand", digest)
        c = installed(key, "commitments")
        snapshot = collect(config, d, c, key, volume)
        require(os.path.samestat(trusted(lock), os.fstat(f.fileno())), "admission lock changed")
        owner_gates(config)
        yield snapshot
