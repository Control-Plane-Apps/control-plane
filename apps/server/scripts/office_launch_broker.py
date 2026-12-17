"""Office 121C broker hook. Never executes commands or delegates the lock."""
import fcntl
import json
import math
from pathlib import Path
import re
import socket
from typing import NamedTuple
import time


def require(condition):
    if not condition:
        raise ValueError("launch refused")


class Profile(NamedTuple):
    machine: str
    key: str

    @property
    def directory(self):
        return Path(f"/usr/local/lib/{self.key}-memory")

    @property
    def address(self):
        return f"/run/{self.key}-reserve.sock"

    @property
    def status(self):
        return Path(f"/run/{self.key}-memory/status.json")


def profile():
    host = socket.gethostname().lower()
    if host == "office-1":
        return Profile("Office-1", "office1")
    if host in ("office-2", "nickpc"):
        return Profile("Office-2", "nickpc")
    raise ValueError("unknown Office destination")


def parent_watchdog(pid, uid):
    proc = Path("/proc", str(pid))
    parent = int((proc / "stat").read_text().rsplit(")", 1)[1].split()[1])
    watchdog = Path("/proc", str(parent))
    for path in (proc, watchdog):
        require(path.stat().st_uid == uid and (path / "cgroup").read_text().strip()
                == "0::/system.slice/control-plane-agent.service")
    args = (watchdog / "cmdline").read_bytes().split(b"\0")
    require(args[1] == bytes(profile().directory / "memcap") and args[4] == b"--")
    peak = math.ceil(float(args[2]) * (1 << 30))
    require(peak > 0)
    return parent, peak


def reserve_cpu_locked(pid, watcher, inventory):
    # The installed host measures demand and owns the booking through watchdog
    # drain, including disconnect or failed exec. Never trust client CPU input.
    import agent_capacity_office as office
    local = profile()
    adapter = office.installed(local.key, "agent_capacity_scheduler")
    scheduler = adapter.installed(office, local.machine)
    measured = time.monotonic()
    capacity = scheduler.host.launch_capacity(pid, watcher)
    adapter.fresh(capacity, inventory["boot"])
    require(capacity["safe"] is True and capacity["mono"] >= measured)
    required = office.uint(capacity["requiredMillicores"])

    def grant(remaining):
        require(0 < required <= remaining)
        started = time.monotonic()
        proof = scheduler.host.launch_grant(pid, watcher, required)
        adapter.fresh(capacity, inventory["boot"])
        adapter.fresh(proof, inventory["boot"])
        require(proof["durable"] is True
                and office.uint(proof["pid"]) == pid and office.uint(proof["watchdog"]) == watcher[0]
                and office.uint(proof["millicores"]) == required
                and started <= proof["mono"])
        return proof

    return scheduler.peer_locked(office.uint(capacity["idleMillicores"]), inventory, grant)


def checked_history(history):
    require(type(history) is dict and "at" in history and history.keys() <= {"at", "host", "service"})
    at = history["at"]
    require(type(at) in (int, float) and math.isfinite(at) and at > 0)
    require(all(type(value) in (int, float) and 0 <= value <= at for value in history.values()))
    return history


def authorize(d, c, pid, uid, generation, expected_history):
    require(uid == c.UID and re.fullmatch("[0-9a-f]{32}", generation))
    report = d.read_json(d.STATUS)
    # Bind the locked read to the client observation even if the same
    # generation is restored before the client checks again.
    require(checked_history(report["ioHistory"]) == checked_history(expected_history))
    require(report["generation"] == generation and report["protocol"] == 121
            and report["mode"] == "idle" and "error" not in report and "intended" not in report
            and not any(report[k] for k in ("pressure", "unknown", "pending", "hold", "busy", "active")))
    watcher = parent_watchdog(pid, uid)
    inventory = c.collect(watcher)
    require(inventory["service"]["matched"] and inventory["boot"] == report["boot"])
    import agent_capacity_office as office
    # Sampling with an incomplete history would restart the persistence clock.
    require(d.open_report(report, time.monotonic()) is True)
    sample = d.sample(other=inventory, history=report["ioHistory"])
    require(report["pressure"] is False and sample["pressure"] is False)
    transient = office.io_transient(report["ioPressureV1"])
    mode, cap = d.decide(sample)
    high, hard = d.limits()
    if profile().machine == "Office-1":
        require(0 < office.uint(sample.get("budget")) == office.uint(report.get("budget")))
    else:
        # Office-2 reports measured Linux memory without a separate budget.
        total = office.uint(sample.get("total"))
        require("budget" not in sample and "budget" not in report
                and 31 * office.G <= total <= 32 * office.G
                and total == office.uint(report.get("total")))
    require(mode == "idle" and 0 < high <= hard and [high, hard] == report["limits"]
            and sample["host"] == report["host"]
            and not inventory["unknown"] and not sample["pressure"]
            and sample["dev"] + sample["protected"] <= min(high, cap)
            and sample["used"] + sample["protected"] + sample["swap_charge"] + d.GUARD <= hard)

    # The matched watchdog is already in the service charge. Leaving the
    # same amount free bounds the request at half the original net room.
    residual = min(min(high, cap) - sample["dev"],
                   hard - sample["used"] - sample["swap_charge"] - d.GUARD) - sample["protected"]
    fits = residual >= watcher[1]
    if office.io_transient(sample["ioPressureV1"]) or transient:
        require(fits)

    def recheck():
        d.require_writer(report)
        require(d.ACTIVE.is_file() and not d.HOLD.exists() and d.read_json(d.STATUS) == report
                and parent_watchdog(pid, uid) == watcher and d.limits() == (high, hard))
        # Do not keep a stalled client inside the global admission lock.
        now = time.monotonic()
        require(office.io_time(report) <= now and report["mono"] <= now)
        deadline = min(now + .5, report["mono"] + 6, office.io_time(report) + 6,
                       now + 18 - (time.time() - sample["host"]["ts"]))
        require(now < deadline)
        return deadline

    recheck()
    proof = reserve_cpu_locked(pid, watcher, inventory)
    limit, expires = proof["deadline"], proof["expiresAt"]
    require(type(limit) in (float, int) and math.isfinite(limit) and type(expires) is int)
    expires = min(expires, math.floor((sample["host"]["ts"] + 18) * 1000))
    # Keep the absolute wall limit for clock jumps and project it onto the
    # monotonic clock so a backward adjustment cannot extend this grant.
    deadline = min(recheck(), limit, time.monotonic() + (expires * 1_000_000 - time.time_ns()) / 1e9)
    require(time.monotonic() < deadline and time.time_ns() < expires * 1_000_000)
    return dict(generation=generation, deadline=deadline, expiresAt=expires,
                millicores=proof["millicores"], transientFits=fits)


def verify_destination(sock, d):
    local = profile()
    require(Path(__file__) == local.directory / "office_launch_broker.py"
            and sock.getsockname() == local.address
            and d.STATUS == local.status and d.STATE == Path(f"/var/lib/{local.key}-ci")
            and d.ACTIVE == Path(f"/etc/{local.key}-memory/active")
            and d.HOLD == Path(f"/run/{local.key}-release-hold"))


def guard(sock, pid, uid, request, d, c):
    require(type(request) is dict and set(request) == {"launchGeneration", "ioHistory"})
    verify_destination(sock, d)
    with (d.STATE / "admit.lock").open() as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        proof = authorize(d, c, pid, uid, request["launchGeneration"], request["ioHistory"])
        sock.settimeout(1)
        sock.sendall(json.dumps(proof).encode())
        # The client never sends more input. Successful exec and failure both
        # release the connection. Timeout also closes this one-shot handler.
        sock.recv(1)
