"""Exercise both Office cgroup layouts without modifying the host."""
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

import agent_capacity_office as office


class InheritedCpus(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.system = self.root / "system.slice"
        self.service = self.system / "control-plane-agent.service"
        self.enterContext(patch.object(office, "ROOT", self.root))
        self.enterContext(patch.object(office, "DEV", self.service))
        self.mask = "cpuset.cpus.effective"
        (self.root / self.mask).write_text("0-27\n")
        for group in (self.system, self.service, self.root / "non-systemd",
                      self.root / "office1work.slice", self.root / "nickwork.slice"):
            group.mkdir()
            (group / "cgroup.controllers").write_text("cpu memory pids")
            (group.parent / "cgroup.subtree_control").write_text("cpu memory pids")

    def test_inheritance_and_nearest_mask(self):
        for group in (self.service, self.root / "non-systemd",
                      self.root / "office1work.slice", self.root / "nickwork.slice"):
            self.assertEqual(office.effective_cpus(group), set(range(28)))
        (self.system / self.mask).write_text("1-3,6")
        self.assertEqual(office.effective_cpus(self.service), {1, 2, 3, 6})
        (self.service / self.mask).write_text("3")
        self.assertEqual(office.effective_cpus(self.service), {3})

    def test_missing_delegated_mask_is_not_inherited(self):
        for path in (self.service / "cgroup.controllers", self.system / "cgroup.subtree_control"):
            path.write_text("cpu cpuset memory")
            with self.assertRaisesRegex(ValueError, "missing delegated cpuset"):
                office.effective_cpus(self.service)
            path.write_text("cpu memory")

    def test_missing_or_malformed_evidence(self):
        (self.root / self.mask).unlink()
        with self.assertRaises(FileNotFoundError):
            office.effective_cpus(self.service)
        (self.root / self.mask).write_text("0-27")
        (self.system / self.mask).write_text("")
        with self.assertRaises(ValueError):
            office.effective_cpus(self.service)
        (self.service / "cgroup.controllers").unlink()
        with self.assertRaises(FileNotFoundError):
            office.effective_cpus(self.service)

    def test_unknown_group_and_unreadable_mask(self):
        with self.assertRaises(ValueError):
            office.effective_cpus(self.root.parent)
        with self.assertRaises(FileNotFoundError):
            office.effective_cpus(self.root / "missing")
        with patch.object(Path, "read_text", side_effect=PermissionError):
            with self.assertRaises(PermissionError):
                office.effective_cpus(self.service)

    def test_service_and_direct_affinity_and_quotas(self):
        for group in (self.service, self.system, self.root / "non-systemd",
                      self.root / "office1work.slice"):
            (group / "cpu.max").write_text("75000 100000")
            (group / "cpu.stat").write_text("usage_usec 1234")
        read = Path.read_text
        def fixture(path):
            if path == Path("/proc/stat"):
                return "cpu1 1 2 3 4\n"
            if path == Path("/proc/vmstat"):
                return "pswpin 1\npswpout 2\n"
            if path == Path("/proc/99/cgroup"):
                return "0::/non-systemd"
            return read(path)
        self.enterContext(patch.object(Path, "read_text", fixture))
        self.enterContext(patch.object(office, "local_machine", return_value="Office-1"))
        affinity = self.enterContext(patch.object(office.os, "sched_getaffinity", create=True,
                                                   return_value={1, 30}))
        sample = office.counters(None, 99)
        self.assertEqual(sample[2], {1})
        self.assertEqual(sample[3], [("75000", 100000, 1234)] * 4)
        (self.root / "office1work.slice" / self.mask).write_text("3")
        with self.assertRaisesRegex(ValueError, "watchdog CPU"):
            office.counters(None, 99)
        self.enterContext(patch("pwd.getpwnam", return_value=unittest.mock.Mock(pw_uid=1000)))
        self.enterContext(patch.object(Path, "stat", return_value=unittest.mock.Mock(st_uid=1000)))
        def service(path):
            if path == Path("/proc/99/cgroup"):
                return "0::/system.slice/control-plane-agent.service"
            if path == Path("/proc/99/stat"):
                return "99 (server) S " + "0 " * 18 + "123"
            return fixture(path)
        self.enterContext(patch.object(Path, "read_text", service))
        self.assertEqual(office.counters((99, 123))[2], {1})
        affinity.return_value = {30}
        with self.assertRaisesRegex(ValueError, "service CPU"):
            office.counters((99, 123))
