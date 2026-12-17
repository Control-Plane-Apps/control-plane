"""Office destination entry point for each checkout, setup or test.

Use office_launch.py checkout|setup|test PEAK_GIB MINUTES -- executable [args...].
Only a fresh invocation may try again. No shell, retry or fallback.
"""
import contextlib
import hashlib
import json
import math
import os
from pathlib import Path
import select
import socket
import stat
import subprocess
import sys
import time

# Load only the installed sibling when launched with Python isolated mode.
if __name__ == "__main__":
    sys.path.insert(0, str(Path(__file__).resolve().parent))

import agent_capacity_office as office
import office_launch_broker as broker

MEMCAP = "/home/cpagent/tools/memcap"
SERVICE = "0::/system.slice/control-plane-agent.service"


def helper_path(local):
    return f"/home/cpagent/.local/bin/{local.machine.lower()}-capacity"


def preflight(expected):
    # Inspect the installed files only. Never connect, reserve or run a helper.
    local = broker.profile()
    root = local.directory
    office.require(expected == local.machine and office.HOSTS[expected][0] == local.key,
                   "wrong destination")
    for module, name in ((sys.modules[__name__], "office_launch.py"),
                         (broker, "office_launch_broker.py"), (office, "agent_capacity_office.py")):
        office.require(Path(module.__file__) == root / name, "foreign launcher sibling")
        office.trusted(root / name)
    office.trusted(Path(local.address), stat.S_ISSOCK)
    office.trusted(Path(f"/var/lib/{local.key}-ci/admit.lock"))
    office.trusted(Path(f"/etc/{local.key}-memory/active"))
    report = json.loads(office.read(local.status))
    office.require(type(report["protocol"]) is int and report["protocol"] == 121
                   and report["boot"] == office.BOOT.read_text().strip(),
                   "unsupported or stale Office controller")
    office.check_evaluator_package(root)
    for name in ("commitments.py", "memcap", "agent_capacity_owner.py", "agent_capacity_processes.py",
                 "agent_capacity_scheduler.py", "agent_capacity_hooks.py"):
        office.trusted(root / name)
    office.require(hashlib.sha256(office.read(root / "demand.py")).hexdigest()
                   == office.HOSTS[expected][2], "unexpected controller version")
    source = office.read(root / "broker.py")
    office.require(b'        if "launchGeneration" in request:\n'
                   b'            from office_launch_broker import guard\n'
                   b'            return guard(sock, pid, uid, request, d, c)\n' in source,
                   "missing broker hook")
    for path in (helper_path(local), MEMCAP):
        office.require(Path(path).is_file() and os.access(path, os.X_OK), "missing " + path)
    wrapper = Path(MEMCAP).read_bytes()
    office.require(local.address.encode() in wrapper and bytes(root / "memcap") in wrapper,
                   "foreign memcap wrapper")


def kernel():
    return [int((office.DEV / name).read_text()) for name in ("memory.high", "memory.max")]


def pressure():
    values = {}
    for kind in ("cpu", "memory"):
        for line in Path("/proc/pressure", kind).read_text().splitlines():
            name, avg, *_ = line.split()
            office.require(avg.startswith("avg10="), "missing pressure interval")
            values[kind + "." + name] = float(avg[6:])
    return values


def helper():
    subprocess.run([helper_path(broker.profile())], check=True, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                   timeout=5, env={"PATH": "/usr/bin:/bin", "HOME": "/home/cpagent"})


def observe():
    report = json.loads(office.read(broker.profile().status))
    safe = (report["pressure"] is False and report["protocol"] == 121
            and report["boot"] == office.BOOT.read_text().strip()
            and not any(report[k] for k in ("hold", "pending", "unknown", "busy", "active"))
            and "error" not in report and "intended" not in report)
    return dict(safe=safe, timeMs=time.time_ns() // 1000000, monotonic=time.monotonic(),
                generation=report.get("generation"), reportedLimits=report.get("limits"),
                kernelLimits=kernel(), pressure=pressure(), mode=report.get("mode"),
                ioPressureV1=report["ioPressureV1"], measuredIo=office.live_io(),
                ioHistory=report["ioHistory"],
                headroomBytes=(min(office.uint(report["cap"]), office.uint(report["limits"][0]))
                               - office.uint(report["dev"]) - office.uint(report["protected"])),
                controllerMono=report.get("mono"), writer=report.get("writer"))


def check(sample, peak):
    import re
    high, hard = sample["kernelLimits"]
    office.require(sample["safe"] and re.fullmatch("[0-9a-f]{32}", sample["generation"])
                   and sample["mode"] == "idle" and 0 < high <= hard
                   and sample["reportedLimits"] == [high, hard]
                   and 0 <= sample["monotonic"] - sample["controllerMono"] < 6
                   and 0 <= sample["monotonic"] - office.io_time(sample) < 6,
                   "stale, closed or inconsistent controller")
    for key, limit in (("cpu.some", 35), ("memory.some", 2),
                       ("memory.full", .5)):
        office.require(0 <= sample["pressure"][key] < limit, "unsafe " + key)
    history = sample["ioHistory"]
    office.require(all(type(value) in (int, float) and 0 <= value <= history["at"]
                       for value in history.values()), "invalid I/O history")
    transient = office.io_transient(sample["ioPressureV1"])
    if office.io_transient(sample["measuredIo"]) or transient:
        office.require(math.ceil(float(peak) * office.G) <= sample["headroomBytes"] // 2,
                       "transient I/O growth exhausted")


def same(before, after, peak):
    check(after, peak)
    office.require(all(before[k] == after[k] for k in
                       ("generation", "writer", "controllerMono", "kernelLimits",
                        "ioPressureV1", "ioHistory", "headroomBytes")),
                   "generation, I/O history or kernel limits changed")


def verify_parent(args):
    parent = Path("/proc", str(os.getppid()))
    command = (parent / "cmdline").read_bytes().split(b"\0")
    office.require(command[1:5] == [bytes(broker.profile().directory / "memcap"), os.fsencode(args[1]), os.fsencode(args[2]), b"--"]
                   and (parent / "cgroup").read_text().strip() == SERVICE
                   and Path("/proc/self/cgroup").read_text().strip() == SERVICE,
                   "missing service memcap reservation")


def run(args, log):
    phase, peak, minutes, separator, *command = args
    office.require(phase in ("checkout", "setup", "test") and command and separator == "--"
                   and all(0 < float(x) < math.inf for x in (peak, minutes)), "invalid launch")
    log.update(machine=broker.profile().machine, phase=phase)
    before = log["before"] = observe()
    check(before, args[1])
    try:
        helper()
    finally:
        log["after"] = observe()
    same(before, log["after"], args[1])
    # The broker must take admit.lock itself. Never enter memcap holding it.
    # The same generation must survive the reservation and the inner guard.
    script = str(Path(__file__).resolve())
    os.execv(MEMCAP, [MEMCAP, peak, minutes, "--", "/usr/bin/python3", "-IB", script,
                      "--reserved", before["generation"], *args])


@contextlib.contextmanager
def broker_guard(generation, history):
    # Stock 121C has no final gate and must never accept this as a legacy
    # reservation. The connection closes on exec, releasing the broker lock.
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as sock:
        sock.settimeout(2)
        sock.connect(broker.profile().address)
        request = {"launchGeneration": generation, "ioHistory": history}
        sock.sendall(json.dumps(request, allow_nan=False).encode())
        line = sock.recv(256)
        proof = json.loads(line)
        office.require(proof["generation"] == generation and office.uint(proof["millicores"]) > 0,
                       "broker refused generation or CPU booking")
        deadline = proof["deadline"]
        expires = office.uint(proof["expiresAt"]) * 1_000_000
        office.require(type(deadline) in (int, float) and math.isfinite(deadline), "invalid deadline")

        office.require(type(proof["transientFits"]) is bool, "missing broker I/O check")

        def still_held(final=None):
            if final and (office.io_transient(final["measuredIo"]) or office.io_transient(final["ioPressureV1"])):
                office.require(proof["transientFits"] is True, "live I/O growth exhausted")
            office.require(not select.select([sock], [], [], 0)[0]
                           and time.monotonic() < deadline and time.time_ns() < expires,
                           "broker guard lost")
        still_held()
        yield still_held


def launch(args, generation, log):
    phase, _, _, separator, *command = args
    office.require(phase in ("checkout", "setup", "test") and command and separator == "--", "invalid destination")
    log.update(machine=broker.profile().machine, phase=phase, expected=generation)
    verify_parent(args)
    before = log["before"] = observe()
    check(before, args[1])
    office.require(before["generation"] == generation, "reservation generation changed")
    try:
        helper()
    finally:
        log["after"] = observe()
    same(before, log["after"], args[1])
    with broker_guard(generation, before["ioHistory"]) as still_held:
        final = log["final"] = observe()
        same(before, final, args[1])
        verify_parent(args)
        print(json.dumps({**log, "decision": "checked"}), file=sys.stderr, flush=True)
        still_held(final)
        os.execvp(command[0], command)


def main(args):
    log = {}
    try:
        if args[:1] == ["--preflight"]:
            _, expected = args
            preflight(expected)
            return 0
        preflight(broker.profile().machine)
        if args[:1] == ["--reserved"]:
            launch(args[2:], args[1], log)
        else:
            run(args, log)
    except Exception as error:
        print(json.dumps({**log, "decision": "refuse", "error": str(error)}),
              file=sys.stderr, flush=True)
    return 75


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
