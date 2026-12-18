"""Synthetic SQLite and kernel observations. Never runs the installed broker."""
from contextlib import closing, ExitStack
import os
from pathlib import Path
import re
import sqlite3
import sys
import tempfile
import time
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

import office_allocator as a
from office_launch_broker import Profile

PROFILES = [Profile("Office-1", "office1"), Profile("Office-2", "nickpc")]
HERE = Path(__file__).resolve().parent


class Ledger(unittest.TestCase):
    def setUp(self):
        stack = ExitStack()
        self.addCleanup(stack.close)
        self.root = Path(stack.enter_context(tempfile.TemporaryDirectory())).resolve()
        self.path = self.root / "state.sqlite"
        self.db = stack.enter_context(closing(sqlite3.connect(self.path, timeout=0)))
        self.db.execute("PRAGMA journal_mode=WAL")
        for name in ("066_AgentAdmission", "073_OfficeAdmission"):
            source = (HERE.parent / "src/persistence/Migrations" / (name + ".ts")).read_text()
            for statement in re.findall(r"sql`([^`]+)`", source):
                self.db.execute(statement)
        self.other = stack.enter_context(closing(a.connect(self.path)))
        self.alive = {51: 42, 52: 43}
        stack.enter_context(patch.object(a, "birth", side_effect=self.alive.get))
        stack.enter_context(patch.object(a.office, "BOOT")).read_text.return_value = "boot"
        stack.enter_context(patch.object(a.office, "ROOT", self.root))
        stack.enter_context(patch.object(a, "counters", return_value={}))
        stack.enter_context(patch.object(a.os, "sysconf", return_value=100))
        self.gen = "a" * 32
        self.local = PROFILES[0]

    def sample(self):
        return ("boot", dict(boot="boot", checkedRoom=20<<30, deadline=time.monotonic()+2, writer=[2,1], generation=self.gen, mono=time.monotonic()),
                dict(boot="boot", scopes=1, service=dict(count=1, peak=2000), ts=time.time()), 1000)

    def grant(self, pid=51, cpu=600, memory=100, sample=None, direct=False):
        a.reserve(self.other, self.local, pid, 200, direct, self.gen, memory, cpu,
                  sample or self.sample)

    def test_contend_in_both_orders_and_release(self):
        for local in PROFILES:
            self.local = local
            self.db.execute("BEGIN IMMEDIATE")
            self.db.execute("INSERT INTO agent_admission VALUES ('worker','request',101,401,0)")
            with self.assertRaisesRegex(sqlite3.OperationalError, "locked"):
                self.grant()
            self.db.commit()
            for cpu, room in [(599, 100), (600, 101)]:
                with self.assertRaisesRegex(ValueError, "capacity exhausted"):
                    self.grant(cpu=cpu, memory=room)
            self.db.execute("DELETE FROM agent_admission")
            self.db.commit()

            def compete():
                with self.assertRaisesRegex(sqlite3.OperationalError, "locked"):
                    self.db.execute("BEGIN IMMEDIATE")
                return self.sample()

            self.grant(sample=compete)
            with self.assertRaisesRegex(ValueError, "predates"):
                self.grant(52)
            self.gen = "b" * 32
            with patch.object(a, "profile", return_value=local), patch.object(
                    a, "policy", return_value=(self.path, 500)):
                def agent(records):
                    boot, report, inventory, _ = self.sample()
                    inventory["ts"] += .01
                    records.update(report=report, inventory=inventory)
                    return local.machine, boot, 400, 1000, 1500
                req = dict(ledger=str(self.path))
                self.assertEqual(a.inspect(req, agent)[2:4], (400, 400))
                with self.assertRaisesRegex(ValueError, "split ledger"):
                    a.inspect(dict(ledger="other"), agent)
                del self.alive[51]
                self.assertEqual(a.inspect(req, agent)[2:4], (400, 1000))
            self.alive[51] = 42
            self.db.execute("DELETE FROM office_admission")
            self.db.commit()
            self.gen = "a" * 32

    def test_stale_duplicate_crash_failed_launch_and_recycled_pid(self):
        def stale():
            self.gen = "c" * 32
            return self.sample()
        with self.assertRaisesRegex(ValueError, "stale generation"):
            self.grant(sample=stale)
        with self.assertRaises(KeyboardInterrupt):
            self.grant(sample=Mock(side_effect=KeyboardInterrupt))
        self.assertEqual(self.db.execute("SELECT count(*) FROM office_admission").fetchone(), (0,))
        self.grant(cpu=300)
        self.other.close()
        self.other = a.connect(self.path)
        self.addCleanup(self.other.close)
        self.gen = "d" * 32
        with self.assertRaises((sqlite3.IntegrityError, ValueError)):
            self.grant(cpu=300)
        self.alive[51] += 1
        self.grant(direct=True)
        self.assertEqual(self.db.execute("SELECT birth FROM office_admission").fetchall(), [(43,)])
        scope = self.root / "office1work.slice/office1work51.scope"
        scope.mkdir(parents=True)
        (scope / "cgroup.procs").write_text("121")
        del self.alive[51]
        self.assertEqual(len(a.active(self.db, self.local, "boot")), 1)
        (scope / "cgroup.procs").write_text("")
        self.assertFalse(a.active(self.db, self.local, "boot"))

    def test_refuse_missing_stock_charge_and_expired_sample(self):
        def expired():
            boot, report, inv, cpu = self.sample()
            report["deadline"] = 0
            return boot, report, inv, cpu
        with self.assertRaisesRegex(ValueError, "expired"):
            self.grant(sample=expired)
        self.grant()
        self.gen = "c" * 32
        def incomplete():
            boot, report, inv, cpu = self.sample()
            inv["service"]["peak"] = 0
            return boot, report, inv, cpu
        with self.assertRaisesRegex(ValueError, "missing a live booking"):
            self.grant(52, sample=incomplete)

    def test_only_outstanding_cpu_is_charged(self):
        row = ("boot", 51, 42, 1000, 700, "old", time.monotonic()-1, 0)
        self.assertEqual(a.remaining([row], self.sample()[1], self.sample()[2], 1000,
                                     {51: [1000, 250]}), 550)

    @unittest.skipUnless(os.getenv("OFFICE_STOCK_FIXTURES"), "read-only 121C inputs required")
    def test_exact_broker_service_and_scope(self):
        for index, local in enumerate(PROFILES, 1):
            stock = Path(os.environ["OFFICE_STOCK_FIXTURES"]) / f"office{index}-121c"
            original = (stock / "broker.py").read_bytes()
            rendered = a.render(local.machine, original)
            config = dict(protocol=123, machine=local.machine, ledger=str(self.path), jobMillicores=500)
            files = {"broker.py": rendered, "broker.py.stock": original,
                     "demand.py": (stock / "demand.py").read_bytes()}
            def read(path):
                return a.json.dumps(config) if path.name == "allocator.json" else files[path.name]
            with patch.object(a.office, "read", side_effect=read), patch.object(a.office, "trusted"), patch.object(
                    a, "__file__", str(local.directory / "office_allocator.py")):
                self.assertEqual(a.policy(local), (self.path, 500))
                files["broker.py"] = original
                with self.assertRaisesRegex(ValueError, "broker hook"):
                    a.policy(local)
                files["broker.py"] = rendered
                config["jobMillicores"] = 0
                with self.assertRaisesRegex(ValueError, "CPU"):
                    a.policy(local)
            with self.assertRaises(ValueError):
                a.render(local.machine, original + b" ")
            for direct in (False, True):
                with self.subTest(host=local.machine, direct=direct):
                    self.run_broker(local, rendered, direct)

    def run_broker(self, local, source, direct):
        G = 1 << 30
        d = Mock(G=G, Q=G//4, GUARD=2*G, STATE=self.root)
        d.HOLD.exists.return_value = False
        d.ACTIVE.exists.return_value = d.ACTIVE.is_file.return_value = True
        d.budget.return_value = 55*G
        d.limits.return_value = (8*G, 10*G)
        d.decide.return_value = ("idle", 16*G)
        d.sample.return_value = dict(active=[], host={}, budget=55*G, used=G, dev=G, protected=G, swap_charge=0)
        d.read_json.return_value = dict(mode="idle", budget=55*G, active=[], protocol=121,
            mono=time.monotonic(), boot="boot", generation=self.gen, limits=[8*G,10*G])
        d.commit_scope.return_value = True
        c = Mock(UID=1001)
        c.collect.return_value = dict(boot="boot", unknown=False, direct=dict(matched=True),
                                      service=dict(matched=True, count=1, growth=G))
        (self.root / "admit.lock").touch()
        ns = {"__file__": str(self.root / "broker.py"), "__name__": "fixture"}
        with patch.dict(sys.modules, demand=d, commitments=c), patch.object(sys, "path", sys.path.copy()):
            exec(compile(source, "broker.py", "exec"), ns)
        proc = self.root / "proc"
        proc.mkdir(exist_ok=True)
        (proc / "cgroup").write_text("0::/" + ("non-systemd" if direct else "system.slice/control-plane-agent.service"))
        (proc / "cmdline").write_bytes(b"python\0/home/cpagent/tools/memcap\x001\x005\0--\0tool")
        ns["Path"] = lambda *args: proc if args[0] == "/proc" else Path(*args)
        ns["place"] = Mock(return_value=True)
        def child(argv, **options):
            self.assertEqual((options["user"], options["extra_groups"]), (1001, []))
            self.assertEqual(argv[3:7], ["51", str(G), "direct" if direct else "service", self.gen])
            try:
                self.grant(memory=int(argv[-1]), direct=direct)
            except (sqlite3.Error, ValueError):
                return SimpleNamespace(returncode=75)
            return SimpleNamespace(returncode=0)
        real = Path.stat
        with patch("pwd.getpwnam", return_value=SimpleNamespace(pw_uid=1001,pw_gid=1001)), patch.object(
                Path, "stat", lambda path: SimpleNamespace(st_uid=1001) if path == proc else real(path)), patch.object(
                ns["subprocess"], "run", side_effect=child):
            self.db.execute("BEGIN IMMEDIATE")
            self.assertFalse(ns["accept"](51, 1001, G))
            self.db.rollback()
            ns["place"].assert_not_called()
            self.assertTrue(ns["accept"](51, 1001, G))
            self.assertEqual(ns["place"].call_count, int(direct))
            self.assertFalse(ns["accept"](51, 1001, G))
            self.db.execute("DELETE FROM office_admission")
            self.db.commit()
