"""Linux process evidence with disposable children and synthetic owner pins."""
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
from types import SimpleNamespace
import unittest
from unittest.mock import patch

import agent_capacity_processes as processes


# Only the argv shape is needed. Never execute a launcher or contact a broker.
WATCHER = '''
import subprocess, sys
work = """import os, signal
signal.alarm(15)
# Signal readiness from the child after exec, once procfs can report its RSS.
print(os.getpid(), flush=True)
while True:
    pass
"""
with subprocess.Popen([sys.executable, "-c", work]) as worker:
    try:
        sys.stdin.read()
    finally:
        worker.terminate()
'''


def now_ms():
    return time.time_ns() // 1_000_000


def identity(pid):
    return dict(pid=pid, start=processes._Linux().read(pid).start)


@unittest.skipUnless(sys.platform == "linux", "requires procfs")
class RealProfiles(unittest.TestCase):
    def setUp(self):
        with patch("socket.gethostname", return_value="office-1"):
            import agent_capacity_hooks as hooks
        self.hooks = hooks
        directory = Path(self.enterContext(tempfile.TemporaryDirectory()))
        watcher = directory / "memcap"
        watcher.write_text(WATCHER)
        self.enterContext(patch.object(hooks, "local", SimpleNamespace(
            machine="Office-1", directory=directory)))
        self.enterContext(patch.object(hooks, "POLICY", directory / "policy"))
        self.enterContext(patch.object(hooks.office, "opened", lambda path: path.open("rb")))
        self.args = ["/usr/bin/python3", "-IB", str(directory / "office_launch.py"),
                     "--reserved", "a" * 32, "checkout", "1", "2", "--",
                     "git", "worktree", "add", "/synthetic/path", "refs/heads/example"]
        self.addCleanup(self.assert_worker_reaped)
        child = self.enterContext(subprocess.Popen(
            [sys.executable, str(watcher), "1", "2", "--", *self.args],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True))
        self.worker = int(child.stdout.readline())
        self.root = identity(child.pid)
        server = identity(os.getpid())
        self.data = dict(machine="Office-1", boot="fixture", environmentId="sandbox",
                         server=[server["pid"], int(server["start"])], processServer=server,
                         processRoots=[dict(self.root, projectId="project", threadId="thread",
                                            requestId="request")], processHistory=[], profiles={})
        self.enterContext(patch.object(hooks, "policy", return_value=self.data))

    def assert_worker_reaped(self):
        if hasattr(self, "worker"):
            self.assertFalse(Path(f"/proc/{self.worker}").exists())

    def assert_tree(self, window):
        root, worker = window["processes"]
        self.assertEqual(processes._identity(root), self.root)
        self.assertIsNone(root["parent"])
        self.assertEqual(worker["parent"], self.root)
        self.assertEqual(processes._identity(worker), identity(self.worker))
        for row in (root, worker):
            self.assertEqual(row["start"], row["before"]["start"])
            self.assertGreater(row["rssBytes"], 0)
            self.assertGreater(row["before"]["rssBytes"], 0)
            self.assertGreaterEqual(row["cpu"], row["before"]["cpu"])
        self.assertGreater(worker["cpu"], worker["before"]["cpu"])
        self.assertEqual(window["ticksPerSecond"], os.sysconf("SC_CLK_TCK"))

    def test_project_history(self):
        with patch.object(os, "geteuid", return_value=0):
            pin = self.hooks.capture_history(now_ms() + 60_000)
        with self.assertRaises(ValueError):
            self.hooks.publication_policy()
        self.data["processHistory"] = [pin]
        result = processes.collect(self.hooks.publication_policy(), now_ms())
        history, = result["history"]
        for window in (history, result["current"]):
            self.assertEqual(window["roots"], self.data["processRoots"])
            self.assert_tree(window)
        self.assertGreaterEqual(result["current"]["processes"][1]["before"]["cpu"],
                                history["processes"][1]["cpu"])

    def test_exact_command(self):
        hooks = self.hooks
        pid = self.root["pid"]
        with patch.object(os, "geteuid", return_value=0):
            pin = hooks.capture(pid, int(self.root["start"]))
        record = json.loads(hooks.measurement_path(pin["id"]).read_bytes())
        self.assert_tree(record)
        digest = hooks.command(pid)
        self.assertEqual(record["command"], digest)
        rows = record["processes"]
        peak = max(sum(row["rssBytes"] for row in sample)
                   for sample in (rows, [row["before"] for row in rows]))
        with self.assertRaises(KeyError):
            hooks.measured(self.data, digest, peak)
        pins = [dict(pin, expiresMonoNs=time.monotonic_ns() + 60_000_000_000)]
        self.data["profiles"][digest] = pins
        required = hooks.measured(self.data, digest, peak)
        self.assertGreater(required, 0)
        with self.assertRaises(ValueError):
            hooks.measured(self.data, digest, peak - 1)

        def changed(index, value):
            args = self.args.copy()
            args[index] = value
            return hooks.profile_hash([*map(os.fsencode, args), b""])

        generation = changed(4, "b" * 32)
        self.assertEqual(generation, digest)
        self.assertEqual(hooks.measured(self.data, generation, peak), required)
        for field, index, value in (("path", -2, "/synthetic/other"),
                                    ("ref", -1, "refs/heads/other"),
                                    ("peak", 6, "2"), ("duration", 7, "3")):
            with self.subTest(field=field):
                other = changed(index, value)
                self.assertNotIn(other, self.data["profiles"])
                # Even reindexing the original pin cannot change the stored command.
                with self.assertRaises(ValueError):
                    hooks.measured(dict(self.data, profiles={other: pins}), other, peak)
