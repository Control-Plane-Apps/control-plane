"""Local launchd supervisor for the Mac owner. Run with python3 -IB.

A private install policy names the server environment, Projects and the maximum
shared commitment. Sample actual provider trees. Credit only the resident memory
of a live admitted provider, never CPU. Never infer a Project grant from its presence in the database.
"""
from contextlib import closing
import hashlib
import json
import os
from pathlib import Path
import re
import signal
import sqlite3
import subprocess
import sys
import tempfile
import time

LIB = Path(__file__).resolve().parent
sys.path.insert(0, str(LIB))
import agent_capacity_owner as owner

processes = owner.sibling("agent_capacity_processes")
mac = owner.sibling("agent_capacity_mac")
HOME = Path.home()
STATE = HOME / ".t3/userdata"
LEDGER = STATE / "state.sqlite"
POLICY = LIB.parent / "policy.json"
APP = "/Applications/Control Plane.app/Contents/"
SERVER = APP + "MacOS/Control Plane " + APP + "Resources/app.asar/apps/server/dist/bin.mjs"
require = owner.require
now = owner.now_ms


def cmd(*args):
    return subprocess.check_output(args, text=True, timeout=2, stderr=subprocess.DEVNULL).strip()


def identity():
    return dict(machine=cmd("sysctl", "-n", "hw.model"),
                boot=cmd("sysctl", "-n", "kern.bootsessionuuid"),
                environmentId=(STATE / "environment-id").read_text().strip())


def server_identity(reader):
    pids = [int(line.strip().split(None, 1)[0])
            for line in cmd("ps", "-U", str(os.getuid()), "-o", "pid=,command=").splitlines()
            if len(line.strip().split(None, 1)) == 2 and
            line.strip().split(None, 1)[1].split(" --")[0] == SERVER]
    require(len(pids) == 1, "server identity")
    pid = pids[0]
    server = dict(pid=pid, start=reader.read(pid).start)
    require(("n" + str(LEDGER)) in cmd("lsof", "-nP", "-a", "-p", str(pid), "-Fn", str(LEDGER)).splitlines()
            and LEDGER.is_file() and not LEDGER.is_symlink(), "wrong server ledger")
    return server


def registry(reader):
    server = server_identity(reader)
    pid = server["pid"]
    children = sorted(reader.children(pid))
    require(children, "missing server children")
    names = cmd("ps", "-p", ",".join(map(str, children)), "-o", "pid=,comm=")
    providers = {}
    for line in names.splitlines():
        number, path = line.strip().split(None, 1)
        if path == APP + "Resources/resource-monitor/t3-resource-monitor":
            continue
        name = Path(path).name
        if name in ("gh", "git", "git-remote-https"):
            continue
        if name == "claude":
            args = cmd("ps", "-ww", "-p", number, "-o", "command=").split()[1:]
            if args in (["--version"], ["auth", "status"], ["auth", "status", "--json"]):
                continue
        providers[int(number)] = name
    require(set(children) == {int(x.split()[0]) for x in names.splitlines()}, "child changed")
    if not providers:
        return server, []
    files = cmd("lsof", "-nP", "-p", ",".join(map(str, providers)), "-Fpfn")
    rows = {}
    for line in files.splitlines():
        if line.startswith("p"):
            child = int(line[1:])
            rows[child] = {"sessions": set()}
        elif line.startswith("f"):
            descriptor = line[1:]
        elif line.startswith("n") and descriptor == "cwd":
            rows[child]["cwd"] = line[1:]
        elif line.startswith("n") and "/rollout-" in line and line.endswith(".jsonl"):
            match = re.search(r"-([0-9a-f-]{36})\.jsonl$", line)
            if match:
                rows[child]["sessions"].add(match[1])
    with closing(sqlite3.connect(LEDGER.as_uri()+"?mode=ro", uri=True, timeout=.25)) as db:
        sessions = db.execute("""
          SELECT p.project_id, r.thread_id, r.provider_name,
                 json_extract(r.resume_cursor_json,'$.threadId'),
                 json_extract(r.runtime_payload_json,'$.cwd'), a.request_id
            FROM provider_session_runtime r JOIN projection_threads p USING(thread_id)
            LEFT JOIN agent_admission a USING(thread_id)
           WHERE r.status <> 'stopped' AND p.deleted_at IS NULL""").fetchall()
    roots = []
    for child, name in providers.items():
        entry = rows[child]
        matches = [s for s in sessions if
                   (name == "codex" and s[2] == "codex" and entry["sessions"] == {s[3]})
                   or (name == "agy_acp_server.par" and s[2] == "antigravity"
                       and s[4] and s[4] == entry.get("cwd"))]
        require(len(matches) == 1, "provider registry changed")
        project, thread, _, _, _, request = matches[0]
        row = reader.read(child)
        require(row.parent == pid, "unrelated provider")
        roots.append(dict(pid=child, start=row.start, projectId=project, threadId=thread,
                          requestId=request or "session/" + thread + "/" + row.start))
    return server, processes._roots(roots)


def check(policy):
    require(owner.read_config(POLICY) == policy and policy["enabled"] is True,
            "operator hold or policy changed")
    require(not (POLICY.parent / "hold").exists(), "host hold")
    require(not any(Path(x.strip()).name in {"Runner.Worker", "notarytool", "xcodebuild"}
                    for x in cmd("ps", "-Ao", "comm=").splitlines()), "CI or release active")
    require(cmd("sysctl", "-n", "kern.memorystatus_vm_pressure_level") == "1", "pressure")



def remember(window, allowed, base):
    # Retain measured maxima, with an expiry and a content digest. A new boot
    # uses a new profile directory. Only known Projects contribute profiles.
    result = {}
    records = {p["pid"]: p for p in window["processes"]}
    for root in window["roots"]:
        project = root["projectId"]
        if project not in allowed:
            continue
        tree = [records[root["pid"]]]
        for row in tree:
            tree.extend(p for p in records.values() if p["parent"] and p["parent"]["pid"] == row["pid"])
        delta = sum(p["cpu"]-p["before"]["cpu"] for p in tree)
        if delta <= 0:
            continue
        data = dict(window, roots=[root], processes=tree,
                    expiresAt=window["sampledAt"] + 86400000)
        data["measurement"] = hashlib.sha256(json.dumps(data, sort_keys=True).encode()).hexdigest()
        for field, score in (("memory", max(sum(p["rssBytes"] for p in tree),
                                           sum(p["before"]["rssBytes"] for p in tree))),
                             ("cpu", delta / window["elapsedMs"])):
            key = (project, field)
            if key not in result or score > result[key][0]:
                result[key] = (score, data)
    for project in allowed:
        for field in ("memory", "cpu"):
            path = base / (project + "." + field)
            if (project, field) not in result:
                continue
            score, data = result[project, field]
            if path.exists():
                old = owner.read_config(path)
                if old["expiresAt"] > now() + 60000 and old["score"] >= score:
                    continue
            data = dict(data, score=score)
            with tempfile.NamedTemporaryFile(dir=base, delete=False) as f:
                f.write(json.dumps(data, separators=(",", ":")).encode())
            os.replace(f.name, path)
    pins = {}
    for path in sorted(base.iterdir()):
        if path.suffix not in (".memory", ".cpu") or path.stem not in allowed:
            continue
        data = owner.read_config(path)
        if data["expiresAt"] > now()+6000:
            pins[data["measurement"]] = dict(path=str(path), sha256=hashlib.sha256(path.read_bytes()).hexdigest())
    require(bool(pins), "waiting for live provider samples")
    return list(pins.values())


CREDIT_MS = 45000  # scans repeat every 30 s
_resident = {}


def residents(window):
    """Resident bytes of each admitted provider tree in one sampled window.

    A running agent is already inside the host's measured used memory. Credit
    that resident share against its claim, so only the expected growth above it
    stays charged. Sessions without an admission row earn nothing. CPU earns no
    credit because the controller's idle reading already reflects it.
    """
    records = {p["pid"]: p for p in window["processes"]}
    result = {}
    for root in window["roots"]:
        if root["requestId"].startswith("session/"):
            continue
        tree = [records[root["pid"]]]
        for row in tree:
            tree.extend(p for p in records.values()
                        if p["parent"] and p["parent"]["pid"] == row["pid"])
        bytes_ = min(sum(p["rssBytes"] for p in tree), sum(p["before"]["rssBytes"] for p in tree))
        if bytes_ > 0:
            result[root["threadId"]] = dict(requestId=root["requestId"], bytes=bytes_,
                                            pid=root["pid"], start=root["start"],
                                            at=window["sampledAt"])
    return result


def attributed(cache, reader, at):
    """Fresh credits whose provider is still the same live process."""
    result = {}
    for thread, credit in cache.items():
        if not 0 <= at - credit["at"] <= CREDIT_MS:
            continue
        try:
            if reader.read(credit["pid"]).start != credit["start"]:
                continue
        except (ValueError, ProcessLookupError, OSError):
            continue
        result[thread] = dict(requestId=credit["requestId"], bytes=credit["bytes"], millicores=0)
    return result


def profiles(target, pins, reader):
    # Use the evaluator's explicit forecast interface. Resident credits come
    # only from residents() for the same live provider process.
    peaks = {}
    for window in processes._history(pins, {k: target[k] for k in owner.IDENTITY}, reader.rate, now()):
        root, = window["roots"]
        rows = window["processes"]
        require({p["pid"] for p in rows if p["parent"] is None} == {root["pid"]},
                "missing process tree")
        ticks = sum(p["cpu"] - p["before"]["cpu"] for p in rows)
        denominator = window["elapsedMs"] * reader.rate
        cpu = (ticks * 1000000 + denominator - 1) // denominator
        rss = max(sum(p["rssBytes"] for p in rows), sum(p["before"]["rssBytes"] for p in rows))
        require(cpu > 0 and rss > 0, "unmeasured demand")
        peak = peaks.setdefault(root["projectId"], dict(bytes=0, millicores=0, measurement=""))
        peak["bytes"] = max(peak["bytes"], rss)
        peak["millicores"] = max(peak["millicores"], cpu)
        peak["measurement"] += window["measurement"]
    require(peaks, "no live profiles")
    return peaks


def cycle(target, reader, policy, base, observe=False):
    check(policy)
    require(identity() == {k: target[k] for k in owner.IDENTITY}, "identity changed")
    server = server_identity(reader)
    authorized = set(policy["projects"])
    if observe or not any(base.glob("*.memory")) or now() - base.stat().st_mtime_ns//1000000 > 30000:
        try:
            source, roots = registry(reader)
            require(source == server, "server changed")
            window = processes.sample(dict(target, processServer=source, processRoots=roots),
                                      now(), reader)
            require(registry(reader) == (source, roots), "registry changed")
            pins = remember(window, authorized, base)
            _resident.clear()
            _resident.update(residents(window))
            os.utime(base)
            if observe:
                return dict(registered=len(roots), profiles=len(pins))
        except (ValueError, ProcessLookupError, subprocess.SubprocessError):
            # Never persist a partial scan. Only an independently valid,
            # unexpired peak can still be used, with zero attribution.
            if observe:
                raise
    pins = remember({"processes": [], "roots": []}, authorized, base)
    forecasts = profiles(target, pins, reader)
    cfg = dict(target, processServer=server,
               projects=[dict(projectId=p, owner=target["owner"], available=True, hold=None)
                         for p in authorized], hold=None, pending=policy["pending"],
               envelope=policy["envelope"], diskBytes=policy["diskBytes"],
               advisoryMemoryTarget=policy.get("advisoryMemoryTarget") is True,
               authorized=True, responsive=True, ioSafe=True, ciPending=False, releaseHold=False)
    cfg["sampledAt"] = now()
    credits = attributed(_resident, reader, cfg["sampledAt"])
    cfg["expiresAt"] = cfg["sampledAt"] + mac.TTL_MS
    permitted = owner.validate(cfg, target, now())
    require(set(forecasts) <= permitted, "unapproved Project")

    def verify():
        check(policy)
        require(reader.read(server["pid"]).start == server["start"], "server changed")
        require(identity() == {k: target[k] for k in owner.IDENTITY}, "identity changed")
        require(owner.validate(cfg, target, now()) == permitted, "policy expired")
        require(profiles(target, pins, reader) == forecasts, "changed forecast")
        require(decision["sampledAt"] <= now() < decision["expiresAt"], "expired decision")

    with mac.acquire(cfg, ledger=LEDGER) as host:
        require(all(host[k] == target[k] for k in owner.IDENTITY), "foreign host")
        snapshot = dict(host, pending=cfg["pending"], forecasts=forecasts, attributed=credits)
        snapshot["expiresAt"] = min(cfg["expiresAt"], host["expiresAt"])
        decision = owner.evaluate(policy["node"], target, snapshot)
        require(decision["state"] == "admit" and decision["environmentId"] == target["environmentId"]
                and set(decision["projects"]) == set(forecasts) and decision["accounted"] == credits
                and decision["sampledAt"] == host["sampledAt"]
                and decision["expiresAt"] <= snapshot["expiresAt"], "invalid decision")
        owner.replace(STATE, decision, verify)
        return decision


def main():
    os.umask(0o077)
    os.chdir(STATE)
    policy = owner.read_config(POLICY)
    require(cmd(policy["node"], "-p", "process.versions.node.split('.')[0]") == "24", "runtime")
    target = identity()
    require(target["machine"] == policy["machine"] and target["environmentId"] == policy["environmentId"],
            "wrong destination")
    target["owner"] = policy["owner"]
    reader = processes._reader(target["machine"])
    base = LIB.parent / ("profiles-" + target["boot"])
    base.mkdir(mode=0o700, exist_ok=True)
    mac._trusted(base, directory=True)
    if sys.argv[1:] == ["--observe"]:
        print(cycle(target, reader, policy, base, True))
        return
    require(not sys.argv[1:], "unknown operation")
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
    previous = None
    with owner.exclusive(STATE):
        try:
            while True:
                try:
                    decision = cycle(target, reader, policy, base)
                    status = ("admit", len(decision["projects"]))
                except Exception as exc:
                    owner.revoke(STATE, target)
                    status = ("closed", type(exc).__name__,
                              str(exc)[:90] if type(exc) in (ValueError, RuntimeError) else "")
                if previous != status:
                    print(time.strftime("%FT%T%z"), *status, flush=True)
                    previous = status
                time.sleep(.55)
        finally:
            owner.revoke(STATE, target)


if __name__ == "__main__":
    main()
