#!/usr/bin/python3 -I
"""One destination decision. Install alongside the trusted adapter modules."""
import fcntl
import json
import math
import os
from pathlib import Path
import re
import runpy
import stat
import sys
import time
import uuid

sys.path.insert(0, str(Path(__file__).resolve().parent))
G = 1 << 30


def mac_room():
    import agent_capacity_mac as mac
    mac._trusted(mac._HELPER)
    helper = runpy.run_path(str(mac._HELPER))
    cmd = helper["cmd"]
    model = cmd("sysctl", "-n", "hw.model")
    mac._require(model in ("Mac16,1", "Mac14,3"), "unknown Mac")
    boot = cmd("sysctl", "-n", "kern.bootsessionuuid")
    root = mac._ROOT
    root.mkdir(mode=0o700, exist_ok=True)
    mac._trusted(root, directory=True)
    with os.fdopen(os.open(root / "admission", os.O_CREAT | os.O_APPEND |
                           os.O_WRONLY | os.O_NOFOLLOW, 0o600), "a") as guard:
        mac._trusted(root / "admission")
        fcntl.flock(guard, fcntl.LOCK_EX | fcntl.LOCK_NB)
        mac._check_holds(root)
        before = mac._swapouts(cmd)
        sample = helper["measure"]()
        peers = mac._peaks(root, None)
        mac._require(helper["available"](sample, peers, (1, 1, 64 << 20))
                     and before == mac._swapouts(cmd), "Mac unavailable")
        mac._check_holds(root)
        return (model, boot, sample[0] - G // 4 - sum(row[0] for row in peers),
                (sample[1] - 50 - sum(row[1] for row in peers)) * 10, 5000)


def writer_birth(pid):
    proc = Path("/proc", str(pid))
    fields = (proc / "stat").read_text().rsplit(")", 1)[1].split()
    if proc.stat().st_uid != 0 or fields[0] not in ("R", "S", "D", "I"):
        raise ValueError("controller exited")
    return int(fields[19])


def current_server():
    proc = Path("/proc/self/stat").read_text().rsplit(")", 1)[1].split()
    return os.getpid(), int(proc[19])


def memory_available():
    fields = {line.split(":")[0]: int(line.split()[1]) * 1024
              for line in Path("/proc/meminfo").read_text().splitlines() if line.endswith(" kB")}
    if fields["SwapFree"] < 2 * G:
        raise ValueError("low live swap")
    return fields["MemAvailable"]


def stock_limits(group):
    used = int((group / "memory.current").read_text())
    high, hard = ((group / key).read_text().strip() for key in ("memory.high", "memory.max"))
    return used, [int(value) if value != "max" else 1 << 60 for value in (high, hard)]


def stock_access(local):
    import agent_capacity_office as office
    import office_launch as launch
    # The service has no right to open the broker's lock (0600 on Office-1).
    # Check its identity only. The outer wrapper asks the broker for admission.
    paths = [Path(f"/etc/{local.key}-memory/active"),
             Path(f"/var/lib/{local.key}-ci/admit.lock"),
             local.directory / "memcap", local.directory / "broker.py"]
    files = [office.trusted(path) for path in paths]
    address = Path(local.address)
    files.append(office.trusted(address, stat.S_ISSOCK))
    office.require(os.access(address, os.W_OK), "reservation socket unavailable")
    wrapper = Path(launch.MEMCAP)
    st = wrapper.lstat()
    office.require(stat.S_ISREG(st.st_mode) and st.st_uid in (0, os.getuid())
                   and not st.st_mode & 0o022 and os.access(wrapper, os.X_OK),
                   "untrusted stock wrapper")
    source = wrapper.read_bytes()
    office.require(local.address.encode() in source and bytes(local.directory / "memcap") in source,
                   "missing stock wrapper")
    files.append(st)
    return [(s.st_dev, s.st_ino, s.st_ctime_ns) for s in files]


class PublicationChanged(ValueError):
    """A fresh safe publisher advanced during a read-only observation."""


def validate_stock(local, report, host, inv, *, contention=False):
    import agent_capacity_office as office
    boot = office.BOOT.read_text().strip()
    now = time.time()
    pid, birth = report["writer"]
    # Original 121C has neither flag. Windowed reports must agree with the
    # decision being validated, including on a second read after a rescan.
    if contention or "pressureWindows" in report or "contentionOnly" in report or "ioRecovery" in report:
        office.require(report.get("pressureWindows") is True
                       and report.get("contentionOnly") is contention
                       and (office.uint(report["cap"]) == 0) is contention,
                       "inconsistent pressure flags")
    for key in ("swap", "swap_charge", "protected", "scopes", "ci_growth", "direct", "used"):
        office.uint(report[key])
    for key in ("direct", "service"):
        for field in ("count", "peak", "growth", "anon", "untracked"):
            office.uint(inv[key][field])
    office.require(inv["direct"]["count"] == report["direct"] and
                   inv["direct"]["growth"] <= inv["growth"] and
                   inv["direct"]["untracked"] <= G // 4, "direct inventory changed")
    office.require(office.uint(pid) > 0 and writer_birth(pid) == office.uint(birth)
                   and office.uint(report["protocol"]) == 121 and report["mode"] == ("unsafe" if contention else "idle")
                   and re.fullmatch("[a-f0-9]{32}", report["generation"])
                   and "intended" not in report and "error" not in report
                   and report["pressure"] is contention
                   and all(report[k] is False for k in ("unknown", "busy", "hold", "pending"))
                   and report["active"] == []
                   and 0 <= time.monotonic() - report["mono"] < 6
                   and boot == report["boot"] == host["boot"] == inv["boot"]
                   and 0 <= now - host["ts"] < 18 and 0 <= now - inv["ts"] < 6
                   and office.uint(host["game"]) == 0 and office.uint(host["disk"]) >= 10 * G
                   and host.get("host", local.machine).lower() == local.machine.lower()
                   and host.get("volume", office.HOSTS[local.machine][1]) == office.HOSTS[local.machine][1]
                   and inv["unknown"] is False and office.uint(inv["growth"]) <= office.uint(report["external"])
                   and inv["service"]["growth"] == report["protected"]
                   and office.uint(inv["scopes"]) == report["scopes"] and report["swap"] >= 2 * G
                   and report["ci_growth"] == 0, "unsafe or stale stock controller")
    total = office.uint(report["total"])
    first = local.machine == "Office-1"
    if first:
        office.require(host["physical"] == 64 * G and host["running"] is True and host["volume"] == "C"
                       and host["filesystem"] == "NTFS" and host["account"].lower() == "n"
                       and total == report["budget"] <= 55 * G, "Office-1 identity")
    else:
        office.require(31 * G <= total <= 32 * G, "Office-2 profile")
    if report["host"] != host:
        previous = report["host"]
        identity = lambda h: {k: v for k, v in h.items() if k not in ("ts", "free", "disk", "vm")}
        office.require(identity(previous) == identity(host) and previous["ts"] < host["ts"]
                       and now - previous["ts"] < 18 and office.uint(previous["disk"]) >= 10 * G,
                       "unsafe host transition")
    return boot, total, first


def inspect_room(request):
    import office_allocator
    # Discard the entire ledger read and all measurements on publication.
    # Never repeat a booking, helper failure, unsafe sample or launch.
    deadline = time.monotonic() + 3
    authority = None

    def observe(records):
        def pin(identity):
            nonlocal authority
            if authority is None:
                authority = identity
            elif authority != identity:
                raise ValueError("observation authority changed")
        return linux_room(records=records, pin=pin, dispatch=request.get("phase") == "dispatch")

    while True:
        try:
            return office_allocator.inspect(request, observe)
        except PublicationChanged:
            if time.monotonic() >= deadline:
                raise
            time.sleep(.08)


def linux_room(watchdog=None, records=None, pin=None, *, dispatch=False):
    import agent_capacity_office as office
    import office_launch as launch
    local = launch.broker.profile()
    hold = Path(f"/run/{local.key}-release-hold")
    inventory = Path(f"/run/{local.key}-other.json")
    windows = Path(f"/run/{local.key}-host.json")
    access = stock_access(local)
    office.require(not os.path.lexists(hold), "release hold")
    server = current_server()
    def counters():
        return office.counters(server) if watchdog is None else office.counters(server, watchdog)
    start = counters()
    report = json.loads(office.read(local.status))
    host = json.loads(office.read(windows))
    inv = json.loads(office.read(inventory))
    inspecting = pin is not None and watchdog is None
    # A verified controller refusal can park a request but cannot grant room.
    contention = (inspecting and report.get("pressureWindows") is True
                  and report.get("contentionOnly") is True and report.get("cap") == 0)
    boot, total, first = validate_stock(local, report, host, inv, contention=contention)
    pid, birth = report["writer"]
    # The helper checks a coherent generation internally. Require the same
    # generation across its execution and our independent kernel observations.
    groups = (office.DEV, office.DEV.parent)
    previous = [stock_limits(group)[1] for group in groups]
    if pin is not None:
        config = office.trusted(local.directory / "allocator.json")
        ledger = Path(json.loads(office.read(local.directory / "allocator.json"))["ledger"]).stat()
        pin((access, boot, report["writer"], total, report["limits"], previous, start[2],
             [group[:2] for group in start[3]], start[4], config.st_ino, config.st_ctime_ns,
             ledger.st_dev, ledger.st_ino, {k: v for k, v in host.items()
                                           if k not in ("ts", "free", "disk", "vm")}))
    office.require(previous[0] == report["limits"], "service limits changed")
    if report["host"] != host:
        raise PublicationChanged("host publication in progress")
    if contention:
        time.sleep(.2)
        office.require(stock_access(local) == access and not os.path.lexists(hold)
                       and writer_birth(pid) == birth and stock_limits(office.DEV)[1] == report["limits"]
                       and [json.loads(office.read(path)) for path in (local.status, windows, inventory)]
                           == [report, host, inv], "pressure authority changed")
        validate_stock(local, report, host, inv, contention=True)
        records.update(report=report, inventory=inv)
        return local.machine, boot, 0, 0, int(1000 * min(
            6 - (time.monotonic() - report["mono"]), 18 - (time.time() - host["ts"]),
            6 - (time.time() - inv["ts"])))
    launch.helper()
    time.sleep(.2)
    # Stock 121C publishes a combined pressure flag. Never invent I/O history.
    # Preserve its full PSI gate, plus live service and long-window checks.
    pressure = launch.pressure()
    office.require(all(0 <= pressure[k] < limit for k, limit in
                       (("cpu.some", 70), ("memory.some", 2), ("memory.full", .5))),
                   "unsafe pressure")
    io = office.live_io()
    if report.get("pressureWindows") is True:
        import demand
        office.require(not demand.contention(), "live CPU or I/O pressure")
        office.check_windowed_io(report, io, dispatch and inspecting)
    else:
        office.require(0 <= pressure["cpu.some"] < 35, "unsafe CPU pressure")
        office.require(not office.io_transient(io), "stock I/O pressure")
    if "ioPressureV1" in report or "ioHistory" in report:
        office.require(0 <= time.monotonic() - office.io_time(report) < 6
                       and not office.io_transient(report["ioPressureV1"]), "unsafe extended I/O")
    available = min(memory_available(), office.uint(report["available"]))
    office.require(0 < available <= total, "invalid available memory")
    room = min(available - (0 if first else total - 26 * G) - 3 * G - report["external"],
               office.uint(report["cap"]) - office.uint(report["dev"]))
    for group, old in zip(groups, previous):
        used, limits = stock_limits(group)
        office.require(limits == old and used >= 0, "kernel limits changed")
        if group == office.DEV:
            office.require(limits == report["limits"] and 0 < limits[0] <= limits[1] <= report["cap"],
                           "service limits changed")
        room = min(room, limits[0] - used, limits[1] - used - 2 * G)
    room -= office.uint(report["protected"]) + office.uint(report["swap_charge"])
    # Only read-only inspections may report exhaustion. Launches and the
    # broker still require positive room before any booking.
    cpu = office.idle_cpu(start, counters(), allow_zero=inspecting)
    office.require(stock_access(local) == access, "reservation authority changed")
    office.require(not os.path.lexists(hold) and writer_birth(pid) == birth, "stock authority changed")
    latest = json.loads(office.read(local.status))
    windows_now = json.loads(office.read(windows))
    inventory_now = json.loads(office.read(inventory))
    ttl = min(6 - (time.monotonic() - report["mono"]), 18 - (time.time() - host["ts"]),
              6 - (time.time() - inv["ts"]))
    office.require(int(ttl * 1000) > 0, "expired observation")
    office.require(inspecting or min(room, cpu) > 0, "exhausted capacity")
    if (report, host, inv) != (latest, windows_now, inventory_now):
        validate_stock(local, latest, windows_now, inventory_now)
        office.require(all(report[k] == latest[k] for k in ("boot", "writer", "limits", "total"))
                       and (latest == report or (latest["mono"] > report["mono"]
                                                and latest["generation"] != report["generation"]))
                       and (host == windows_now or windows_now["ts"] > host["ts"])
                       and (inv == inventory_now or inventory_now["ts"] > inv["ts"]),
                       "stock authority changed")
        raise PublicationChanged("stock publication advanced")
    if records is not None:
        records.update(report=report, inventory=inv)
    return local.machine, boot, room, cpu, int(ttl * 1000)


def observe_providers(pids):
    """Return a sampler bound to this server and its live, distinct provider trees."""
    import agent_capacity_processes as processes
    if not isinstance(pids, list) or len(set(pids)) != len(pids):
        raise ValueError("invalid provider roots")
    reader = processes._Darwin() if sys.platform == "darwin" else processes._Linux()
    parent = processes._pid(os.getppid())
    server = {"pid": parent, "start": reader.read(parent).start}
    started = time.monotonic()
    seen = set()
    trees = []
    for pid in pids:
        root = {"pid": processes._pid(pid), "start": reader.read(pid).start}
        before = processes._snapshot(reader, server, [root])
        if seen.intersection(before[1]):
            raise ValueError("overlapping provider trees")
        seen.update(before[1])
        trees.append((root, before))

    def finish():
        memory = cpu = 0
        elapsed = time.monotonic() - started
        if not .15 <= elapsed <= 4 or os.getppid() != parent:
            raise ValueError("invalid provider window")
        for root, before in trees:
            after = processes._snapshot(reader, server, [root])
            rows = processes._processes([root], before, after)
            # RSS can include shared pages. It raises a forecast only, and
            # never offsets any outstanding admission or stock commitment.
            memory = max(memory, sum(r["before"]["rssBytes"] for r in rows),
                         sum(r["rssBytes"] for r in rows))
            ticks = sum(r["cpu"] - r["before"]["cpu"] for r in rows)
            cpu = max(cpu, math.ceil(ticks * 1000 / (elapsed * reader.rate)))
        return dict(bytes=memory, millicores=cpu)
    return finish


def decide(request):
    at = time.time_ns() // 1000000
    pids = request.get("providerPids", [])
    observe = observe_providers(pids) if pids else None
    accounted = {}
    issuer = "darwin"
    if sys.platform == "darwin":
        machine, boot, memory, cpu, ttl = mac_room()
    else:
        machine, boot, memory, cpu, ttl, accounted, issuer = inspect_room(request)
    expires = min(at + 6000, time.time_ns() // 1000000 + ttl)
    projects = {request["projectId"]: observe()} if observe else {}
    exhausted = min(memory, cpu) <= 0
    if expires <= time.time_ns() // 1000000 or (exhausted and sys.platform == "darwin"):
        raise ValueError("no fresh room")
    dev = machine != "Mac14,3"
    return dict(environmentId=request["environmentId"], machine=machine, boot=boot, issuer=issuer,
                execution=dict(worker=dev, manager=dev, standing=True),
                generation=uuid.uuid4().hex, sampledAt=at, expiresAt=expires,
                state="unsafe" if exhausted else "admit",
                available=dict(bytes=max(0, memory), millicores=max(0, cpu)), accounted=accounted, **({"projects": projects} if projects else {}))



def launch_stock(args):
    phase, expected, memory, cpu, separator, *command = args
    if phase not in ("checkout", "setup") or separator != "--" or not command:
        raise ValueError("invalid operation")
    machine, _, room, idle, ttl = linux_room()
    if expected != machine or ttl <= 0 or not (0 < int(memory) <= room and 0 < int(cpu) <= idle):
        raise ValueError("no launch capacity")
    import office_launch as launch
    # Use the stock outer wrapper, which owns the ordinary broker handshake.
    import office_allocator
    office_allocator.policy(launch.broker.profile())
    os.environ["CP_JOB_MILLICORES"] = str(int(cpu))
    os.execv(launch.MEMCAP, [launch.MEMCAP, str(int(memory) / G),
                             "5" if phase == "checkout" else "30", "--", *command])


if __name__ == "__main__":
    try:
        if sys.argv[1:2] == ["--launch"]:
            launch_stock(sys.argv[2:])
        else:
            print(json.dumps(decide(json.load(sys.stdin))))
    except Exception:
        sys.exit(75)
