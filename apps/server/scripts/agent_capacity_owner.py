"""Refresh destination admission from the local controller, under its lock.

Run as the existing trusted host owner with a private configuration and state
directory. The CLI has no transport, credential, setup or service operations.
"""
import argparse
import contextlib
import fcntl
import json
import os
from pathlib import Path
import stat
import sqlite3
import subprocess
import sys
import tempfile
import time
import types

MACHINES = ("Office-1", "Office-2", "Mac16,1", "Mac14,3")
MAX_FILE = 1 << 20
IDENTITY = ("machine", "environmentId", "boot")


def require(condition, message):
    if not condition:
        raise ValueError(message)


def now_ms():
    return time.time_ns() // 1_000_000


def private(metadata):
    return metadata.st_uid in (0, os.geteuid()) and not metadata.st_mode & 0o022


def sibling(name):
    """Load the installed source under -I without changing the import search path."""
    require(name in ("agent_capacity_processes", "agent_capacity_office", "agent_capacity_mac",
                     "agent_capacity_scheduler", "agent_capacity_supervisor"),
            "unknown owner module")
    directory = Path(__file__).resolve(strict=True).parent
    require(private(directory.stat()), "untrusted owner installation")
    path = directory / (name + ".py")
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, "rb") as source:
        meta = os.fstat(fd)
        require(stat.S_ISREG(meta.st_mode) and private(meta) and meta.st_nlink == 1,
                "untrusted owner module")
        module = types.ModuleType(name)
        module.__file__ = str(path)
        exec(compile(source.read(), str(path), "exec"), vars(module))
        return module


def read_config(path):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, "rb") as source:
        meta = os.fstat(fd)
        require(stat.S_ISREG(meta.st_mode) and private(meta) and meta.st_nlink == 1,
                "untrusted owner configuration")
        payload = source.read(MAX_FILE + 1)
        require(0 < len(payload) <= MAX_FILE, "bad owner configuration size")
        return json.loads(payload)


@contextlib.contextmanager
def exclusive(directory):
    meta = directory.lstat()
    require(stat.S_ISDIR(meta.st_mode) and private(meta), "untrusted destination directory")
    fd = os.open(directory / ".agent-capacity.lock",
                 os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600)
    with os.fdopen(fd, "rb+") as lock:
        meta = os.fstat(fd)
        require(stat.S_ISREG(meta.st_mode) and private(meta) and meta.st_nlink == 1,
                "untrusted owner lock")
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        require(os.path.samestat(meta, (directory / ".agent-capacity.lock").lstat()),
                "publisher lock changed")
        yield


def replace(directory, decision, verify=None):
    payload = json.dumps(decision, allow_nan=False, separators=(",", ":")).encode()
    require(len(payload) <= MAX_FILE, "oversize capacity decision")
    fd, name = tempfile.mkstemp(dir=directory, prefix=".agent-capacity-")
    try:
        with os.fdopen(fd, "wb") as output:
            # On Office the controller writes only inside its own root-owned
            # directory. The dedicated service group can read, never modify.
            if os.geteuid() == 0 and directory.stat().st_gid != 0:
                os.fchown(output.fileno(), 0, directory.stat().st_gid)
                os.fchmod(output.fileno(), 0o640)
            output.write(payload)
            output.flush()
            os.fsync(output.fileno())
        # A destination read transaction holds this exact revision through
        # its admission commit. Never unlink the gate or use WAL on it.
        gate = directory / "agent-capacity.json.sqlite"
        handle = os.open(gate, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
        try:
            meta = os.fstat(handle)
            require(stat.S_ISREG(meta.st_mode) and private(meta) and meta.st_nlink == 1,
                    "untrusted publication gate")
            if os.geteuid() == 0 and directory.stat().st_gid != 0:
                os.fchown(handle, 0, directory.stat().st_gid)
                os.fchmod(handle, 0o640)
        finally:
            os.close(handle)
        with contextlib.closing(sqlite3.connect(gate, timeout=1)) as db:
            require(db.execute("PRAGMA journal_mode").fetchone()[0] == "delete", "invalid journal")
            db.execute("BEGIN EXCLUSIVE")
            db.execute("CREATE TABLE IF NOT EXISTS authority(id INTEGER PRIMARY KEY, decision TEXT)")
            db.execute("INSERT OR REPLACE INTO authority VALUES(1, ?)", (payload.decode(),))
            if verify is not None:
                verify()
            os.replace(name, directory / "agent-capacity.json")
            db.commit()
    finally:
        Path(name).unlink(missing_ok=True)


def revoke(directory, target):
    now = now_ms()
    replace(directory, dict(environmentId=target["environmentId"], state="unsafe",
                            sampledAt=now, expiresAt=now + 1000, projects={}, accounted={},
                            available=dict(bytes=0, millicores=0)))


def validate(config, target, now):
    require(all(config[k] == target[k] for k in IDENTITY), "owner identity changed")
    start, end = config["sampledAt"], config["expiresAt"]
    require(type(start) is int and type(end) is int and start <= now < end <= start + 6000,
            "owner decision expired")
    require(config["hold"] is None, "owner hold")
    allowed = set()
    seen = set()
    for gate in config["projects"]:
        project = gate["projectId"]
        require(isinstance(project, str) and project.strip() and project not in seen,
                "missing or ambiguous Project")
        seen.add(project)
        if (gate["owner"] == target["owner"] and gate["available"] is True
                and gate["hold"] is None):
            allowed.add(project)
    require(allowed, "no authorized Projects")
    return allowed


def evaluate(node, target, snapshot):
    script = Path(__file__).resolve().with_name("publish-agent-capacity.ts")
    result = subprocess.run(
        [node, str(script), "--evaluate", *(target[k] for k in IDENTITY)],
        input=json.dumps(snapshot, allow_nan=False).encode(),
        env={"PATH": "/usr/bin:/bin"}, stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL, timeout=3, check=True, close_fds=True,
    )
    require(len(result.stdout) <= MAX_FILE, "oversize evaluator response")
    return json.loads(result.stdout)


def refresh(directory, target, load, acquire, collect, evaluate_snapshot):
    """One renewal. The caller owns exclusive(directory) for its lifetime."""
    try:
        config = load()
        allowed = validate(config, target, now_ms())
        original = json.dumps(config, sort_keys=True, allow_nan=False)
        with acquire(config) as host:
            require(all(host[k] == target[k] for k in IDENTITY), "wrong host")
            require("forecasts" not in host and "attributed" not in host, "mixed demand")
            demand = collect(config, host["sampledAt"])
            snapshot = dict(host, demand=demand, pending=config["pending"])
            snapshot["expiresAt"] = min(host["expiresAt"], config["expiresAt"])
            decision = evaluate_snapshot(target, snapshot)
            require(decision["state"] == "admit" and
                    decision["environmentId"] == target["environmentId"] and
                    decision["sampledAt"] == host["sampledAt"] and
                    decision["expiresAt"] <= snapshot["expiresAt"], "wrong decision")
            # Process reads follow the controller measurement. Their CPU
            # interval does not prove usage in that earlier idle sample.
            for credit in decision["accounted"].values():
                credit["millicores"] = 0
            # Never grant a Project on measurement alone. Retain all accounting
            # credits because the outstanding ledger spans every Project.
            decision["projects"] = {k: v for k, v in decision["projects"].items() if k in allowed}
            require(decision["projects"], "no measured authorized demand")

            def verify():
                # BEGIN EXCLUSIVE can wait for readers past the input's lifetime.
                latest = load()
                now = now_ms()
                require(json.dumps(latest, sort_keys=True, allow_nan=False) == original
                        and validate(latest, target, now) == allowed,
                        "authority changed during sampling")
                require(decision["sampledAt"] <= now < decision["expiresAt"], "expired publication")

            replace(directory, decision, verify)
            return decision
    except BaseException:
        revoke(directory, target)
        raise


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--machine", required=True, choices=MACHINES)
    for arg in ("environment-id", "boot", "owner", "config", "directory", "node"):
        parser.add_argument("--" + arg, required=True)
    parser.add_argument("--once", action="store_true")
    lifecycle = parser.add_mutually_exclusive_group()
    lifecycle.add_argument("--supervisor-input", type=Path,
                           help="Private Office supervisor input, separate from the policy feed")
    lifecycle.add_argument("--cancel", metavar="RESERVATION_ID")
    lifecycle.add_argument("--handback", metavar="RESERVATION_ID")
    args = parser.parse_args()
    operations = (args.cancel, args.handback, args.supervisor_input)
    if not args.machine.startswith("Office") and any(value is not None for value in operations):
        parser.error("reservation and supervisor operations require Office")
    target = dict(machine=args.machine, environmentId=args.environment_id,
                  boot=args.boot, owner=args.owner)
    require(all(v.strip() for v in target.values()), "empty destination")
    directory = Path(args.directory)
    require(all(Path(p).is_absolute() for p in (args.config, args.directory, args.node)),
            "expected absolute owner paths")
    with exclusive(directory):
        try:
            if args.machine.startswith("Office"):
                import pwd
                group = pwd.getpwnam("cpagent").pw_gid
                require(os.geteuid() == 0 and directory.stat().st_gid == group and group != 0,
                        "expected root-owned service publication directory")
            def load():
                return read_config(args.config)

            collect = sibling("agent_capacity_processes").collect
            if args.machine.startswith("Office"):
                office = sibling("agent_capacity_office")
                scheduler = sibling("agent_capacity_scheduler").installed(office, args.machine)
                if args.cancel is not None or args.handback is not None:
                    current = scheduler.recover()
                    require(all(current[k] == target[k] for k in IDENTITY), "foreign reservation")
                    revoke(directory, target)
                    if args.cancel is not None:
                        scheduler.cancel(args.cancel)
                    else:
                        scheduler.handback(args.handback)
                    return 0
                require(Path(args.config) == scheduler.host.POLICY, "wrong Office policy feed")
                if args.supervisor_input is None:
                    load = scheduler.host.publication_policy
                else:
                    supervisor = sibling("agent_capacity_supervisor")

                    def source():
                        return supervisor.source(scheduler.host, args.supervisor_input)

                    def load():
                        policy = scheduler.host.publication_policy()
                        current = supervisor.bound(scheduler, source())
                        require(supervisor.revision(policy) == supervisor.revision(current),
                                "supervisor authority changed")
                        return policy

                args.node = str(Path(args.node).resolve(strict=True))
                office.check_evaluator(args.node)

                def ensure(config):
                    def authority():
                        latest = load()
                        require(latest == config, "owner policy changed")
                        validate(latest, target, now_ms())

                    require(config["publicationDirectory"] == str(directory), "wrong publisher")
                    return scheduler.ensure(config, authority)

                def acquire(config):
                    expected = ensure(config) if args.supervisor_input is None else debit
                    return office.acquire(config, expected)
            else:
                from functools import partial
                reserve_mac = sibling("agent_capacity_mac").acquire
                acquire = partial(reserve_mac, ledger=directory / "state.sqlite")
            while True:
                try:
                    if args.supervisor_input is not None:
                        policy = supervisor.publish_locked(scheduler, directory, target, source,
                                                           sys.modules[__name__])
                        if policy["hold"] is not None:
                            if args.once:
                                return 1
                            time.sleep(1)
                            continue
                    try:
                        if args.supervisor_input is not None:
                            debit = ensure(policy)
                            if policy["reservationId"] is None:
                                # Re-read the trusted input after debit. A crash here
                                # leaves a charged receipt and an unsafe offer.
                                issued = dict(policy, reservationId=debit["reservationId"])

                                def confirmed():
                                    current = source()
                                    require(supervisor.revision(supervisor.bound(scheduler, current))
                                            == supervisor.revision(issued), "issuance authority changed")
                                    return current

                                supervisor.publish_locked(scheduler, directory, target, confirmed,
                                                          sys.modules[__name__])
                        decision = refresh(directory, target, load, acquire, collect,
                                           lambda t, s: evaluate(args.node, t, s))
                    except BaseException:
                        if args.supervisor_input is not None:
                            with scheduler.locked():
                                supervisor.withdraw(scheduler.host)
                        raise
                except Exception as error:
                    # Avoid logging owner data, process identities and command arguments.
                    print("Capacity closed:", type(error).__name__, file=sys.stderr, flush=True)
                    if args.once:
                        return 1
                    time.sleep(1)
                else:
                    if args.once:
                        return 0
                    time.sleep(min(1, max(0.05, (decision["expiresAt"] - now_ms()) / 2000)))
        except BaseException:
            revoke(directory, target)
            raise


if __name__ == "__main__":
    sys.exit(main())
