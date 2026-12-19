"""Synthetic owner and controller tests. Never read a running server."""
import contextlib
import hashlib
import json
from pathlib import Path
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

import agent_capacity_mac as mac
import agent_capacity_owner as owner
import agent_capacity_processes as processes
import test_agent_capacity_mac as mac_fixture
import test_agent_capacity_processes as process_fixture


def policy(target):
    now = owner.now_ms()
    return dict(**target, sampledAt=now, expiresAt=now + 6000, hold=None,
                pending=dict(bytes=0, millicores=0),
                projects=[dict(projectId="p", owner="owner", available=True, hold=None),
                          dict(projectId="held", owner="owner", available=True, hold="Stop"),
                          dict(projectId="foreign", owner="peer", available=True, hold=None)])


class Owner(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.directory = Path(tmp.name)
        self.target = dict(machine="Mac16,1", environmentId="env", boot="boot", owner="owner")
        self.config = policy(self.target)
        self.path = self.directory / "agent-capacity.json"

    def publish(self, load=None):
        return owner.refresh(self.directory, self.target, load or (lambda: self.config),
                             contextlib.nullcontext, lambda *_: {},
                             lambda t, s: dict(s, state="admit", accounted={},
                                               projects=dict(p={}, held={}, foreign={})))

    def test_isolated_owner_uses_only_resolved_siblings(self):
        install = self.directory / "installed"
        elsewhere = self.directory / "alternate"
        install.mkdir(mode=0o700)
        elsewhere.mkdir(mode=0o700)
        for name in ("owner", "processes", "office", "mac"):
            filename = "agent_capacity_" + name + ".py"
            shutil.copyfile(Path(owner.__file__).with_name(filename), install / filename)
            (install / filename).chmod(0o600)
            (elsewhere / filename).write_text("raise AssertionError('untrusted import')")
        entry = elsewhere / "entry.py"
        entry.symlink_to(install / "agent_capacity_owner.py")

        def isolated(*args):
            return subprocess.run([sys.executable, "-IB", *args], cwd=elsewhere,
                                  env={"PYTHONPATH": str(elsewhere)}, timeout=10,
                                  text=True, capture_output=True)

        # Stop at a synthetic hold, after loading both modules but before any host calls.
        config = self.directory / "policy.json"
        config.write_text(json.dumps(dict(self.config, hold="Stop")))
        config.chmod(0o600)
        result = isolated(entry, "--once", "--machine", self.target["machine"],
                          "--environment-id", "env", "--boot", "boot", "--owner", "owner",
                          "--config", config, "--directory", self.directory, "--node", entry)
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertEqual(result.stderr.strip(), "Capacity closed: ValueError")
        self.assertEqual(json.loads(self.path.read_text())["state"], "unsafe")

        # Exercise Office imports without opening a controller or invoking acquire.
        probe = """import runpy, sys
load = runpy.run_path(sys.argv[1])["sibling"]
assert callable(load("agent_capacity_processes").collect)
assert callable(load("agent_capacity_office").acquire)
"""
        result = isolated("-c", probe, entry)
        self.assertEqual(result.returncode, 0, result.stderr)
        office = install / "agent_capacity_office.py"
        office.chmod(0o622)
        self.assertIn("untrusted owner module", isolated("-c", probe, entry).stderr)
        office.unlink()
        office.symlink_to(elsewhere / office.name)
        result = isolated("-c", probe, entry)
        self.assertNotEqual(result.returncode, 0)
        self.assertNotIn("AssertionError", result.stderr)

    def test_authority(self):
        self.assertEqual(list(self.publish()["projects"]), ["p"])
        self.assertEqual(self.path.stat().st_mode & 0o777, 0o600)
        for changes in [dict(hold="Stop"), dict(boot="wrong"), dict(expiresAt=0),
                        dict(projects=self.config["projects"][1:])]:
            self.publish()
            with self.assertRaises(ValueError):
                self.publish(lambda: {**self.config, **changes})
            self.assertEqual(json.loads(self.path.read_text())["state"], "unsafe")

    def test_change_and_loss(self):
        for updated in [dict(self.config, hold="Stop"), dict(self.config, revision=2)]:
            reads = iter([self.config, updated])
            with self.assertRaises(ValueError):
                self.publish(lambda: next(reads))
        with self.assertRaises(FileNotFoundError):
            self.publish(lambda: owner.read_config(self.directory / "absent"))
        self.assertEqual(json.loads(self.path.read_text())["state"], "unsafe")
        self.assertEqual(self.publish()["state"], "admit")

    def test_exclusion(self):
        with owner.exclusive(self.directory):
            with self.assertRaises(BlockingIOError), owner.exclusive(self.directory):
                self.fail("two publishers")
        with owner.exclusive(self.directory):
            self.publish()

    def test_ledger_outlives_offer(self):
        ledger = self.directory / "state.sqlite"
        db = sqlite3.connect(ledger)
        self.addCleanup(db.close)
        db.execute("CREATE TABLE agent_admission (id INTEGER)")
        db.execute("INSERT INTO agent_admission VALUES (1)")
        db.commit()
        with (self.directory / "peak").open("w+") as fd:
            mac.fcntl.flock(fd, mac.fcntl.LOCK_SH)
            mac._keep(fd.fileno(), owner.now_ms() + 300, ledger)
        with (self.directory / "peak").open() as probe:
            time.sleep(0.6)
            try:
                with self.assertRaises(BlockingIOError):
                    mac.fcntl.flock(probe, mac.fcntl.LOCK_EX | mac.fcntl.LOCK_NB)
            finally:
                db.execute("DELETE FROM agent_admission")
                db.commit()
            limit = time.monotonic() + 3
            while True:
                try:
                    mac.fcntl.flock(probe, mac.fcntl.LOCK_EX | mac.fcntl.LOCK_NB)
                    break
                except BlockingIOError:
                    self.assertLess(time.monotonic(), limit)
                    time.sleep(0.05)


def integrated(machine, node):
    with tempfile.TemporaryDirectory() as tmp, contextlib.ExitStack() as stack:
        directory = Path(tmp)
        if machine == "Mac16,1":
            fixture = mac_fixture.MacCapacity()
            stack.callback(fixture.doCleanups)
            fixture.setUp()
            config = dict(fixture.config, ttlMs=5000)
            acquire = mac.acquire
            rate = 10**9
        else:
            import test_agent_capacity_office as office_fixture
            fixture = office_fixture.Fixture()
            try:
                fixture.setUp()
                if machine == "Office-2":
                    fixture.second_host_sharing()
                with office_fixture.office.acquire(fixture.owner) as host:
                    snapshot = json.loads(json.dumps(host))
                config = fixture.owner
            finally:
                fixture.doCleanups()
            # Translate the fixture epoch to real time for the Node CLI.
            delta = owner.now_ms() - snapshot["sampledAt"]
            snapshot["sampledAt"] += delta
            snapshot["expiresAt"] += delta
            source = snapshot["source"]
            for record in (source["before"]["host"], source["after"]["host"], source["inventory"]):
                record["ts"] += delta / 1000
            acquire = lambda _: contextlib.nullcontext(snapshot)
            rate = 100
        target = {k: config[k] for k in owner.IDENTITY}
        config.update(policy(target))
        now = owner.now_ms()
        window = dict(target, measurement="fixture", expiresAt=now + 5000,
                      sampledAt=now - 3000, elapsedMs=1000, ticksPerSecond=rate,
                      complete=True, roots=[process_fixture.ROOT], processes=[
                          dict(pid=30, start="300", parent=None, cpu=rate // 4, rssBytes=2**28,
                               before=dict(start="300", cpu=0, rssBytes=1))])
        history = directory / "approved.json"
        data = json.dumps(window).encode()
        history.write_bytes(data)
        config.setdefault("processServer", dict(pid=10, start="100"))
        config.update(processRoots=[process_fixture.ROOT],
                      processHistory=[dict(path=str(history), sha256=hashlib.sha256(data).hexdigest())])
        reader = process_fixture.Reader()
        reader.rate = rate
        if machine.startswith("Office"):
            reader.rows[20] = processes._Row(10, "42", 800, 400)
        stack.enter_context(patch.object(processes, "_reader", return_value=reader))
        with owner.exclusive(directory):
            owner.refresh(directory, dict(target, owner="owner"), lambda: config, acquire,
                          processes.collect, lambda t, s: owner.evaluate(node, t, s))
        print((directory / "agent-capacity.json").read_text())


    def test_mac_decisions_outlive_a_slow_iostat_cycle(self):
        now = owner.now_ms()
        office = dict(self.target, machine="Office-1")
        for target, ttl in ((self.target, 12000), (office, 6000)):
            config = dict(policy(target), sampledAt=now, expiresAt=now + ttl)
            owner.validate(config, target, now)
            with self.assertRaises(Exception):
                owner.validate(dict(config, expiresAt=now + ttl + 1), target, now)


if __name__ == "__main__":
    integrated(*sys.argv[1:])
