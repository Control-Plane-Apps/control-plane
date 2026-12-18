"""Synthetic SQLite and kernel observations. Never runs the installed broker."""
from contextlib import closing, ExitStack
import os
from pathlib import Path
import re
import socket
import stat
import struct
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
        return a.reserve(self.other, self.local, pid, 200, direct, self.gen, memory, cpu,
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

    def test_shared_remaining_growth(self):
        self.db.executemany("INSERT INTO agent_admission VALUES (?,?,?,?,1)",
                            [("one", "first", 100, 300), ("two", "second", 150, 200)])
        self.db.commit()
        credit = {"one": dict(bytes=80, millicores=200), "two": dict(bytes=170, millicores=0)}
        with patch.object(a, "measure", return_value=lambda: (credit, {})):
            with self.assertRaisesRegex(ValueError, "capacity exhausted"):
                self.grant(memory=19)
            with self.assertRaisesRegex(ValueError, "capacity exhausted"):
                self.grant(cpu=701)
            self.assertEqual(self.grant(memory=21, cpu=700), 1)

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
        (proc / "stat").write_text("51 (watcher) S " + "0 " * 18 + "42")
        endpoint = Path(f"/run/{local.key}-allocator.sock")
        metadata = SimpleNamespace(st_uid=0, st_mode=stat.S_IFSOCK | 0o600, st_dev=1, st_ino=2)
        peer = Mock()
        peer.getsockopt.return_value = struct.pack("3i", 1, 0, 0)
        peer.send.side_effect = len
        def reply(size):
            raw = peer.send.call_args.args[0]
            pid, started, peak, kind, generation, residual, _ = a.json.loads(raw)
            self.assertEqual((pid, started, peak, kind, generation),
                             (51, 42, G, "direct" if direct else "service", self.gen))
            try:
                slack = self.grant(memory=residual, direct=direct)
            except (sqlite3.Error, ValueError):
                return b""
            return slack.to_bytes(8, "big") + b"ok:" + raw
        peer.recv.side_effect = reply
        real = Path.stat
        with patch("pwd.getpwnam", return_value=SimpleNamespace(pw_uid=1001,pw_gid=1001)), patch.object(
                Path, "stat", lambda path, **kw: SimpleNamespace(st_uid=1001) if path == proc
                else metadata if path == endpoint else real(path, **kw)), patch.object(
                ns["socket"], "socket") as factory:
            factory.return_value.__enter__.return_value = peer
            peer.getsockopt.return_value = struct.pack("3i", 2, 1001, 1001)
            self.assertFalse(ns["accept"](51, 1001, G))
            peer.send.assert_not_called()
            peer.getsockopt.return_value = struct.pack("3i", 1, 0, 0)
            self.db.execute("BEGIN IMMEDIATE")
            self.assertFalse(ns["accept"](51, 1001, G))
            self.db.rollback()
            ns["place"].assert_not_called()
            peer.recv.side_effect = lambda size: b"ok:" + peer.send.call_args.args[0]
            self.assertFalse(ns["accept"](51, 1001, G))
            peer.recv.side_effect = reply
            # The original writer can expire during the final inventory scan.
            d.require_writer.side_effect = [None, None, ValueError("stale controller")]
            with self.assertRaisesRegex(ValueError, "stale controller"):
                ns["accept"](51, 1001, G)
            d.require_writer.side_effect = None
            ns["place"].assert_not_called()
            self.db.execute("DELETE FROM office_admission")
            self.db.commit()
            before = d.sample.return_value
            # Leave one byte after the competing agent's forecast.
            self.db.execute("INSERT INTO agent_admission VALUES ('peer','other',?,1,0)", (6*G-1,))
            self.db.commit()
            for change in (dict(used=G+2), dict(protected=G+2), dict(dev=G+2),
                           dict(swap_charge=2), dict(host={"game": 1})):
                d.sample.side_effect = [before, dict(before, **change)]
                self.assertFalse(ns["accept"](51, 1001, G))
                ns["place"].assert_not_called()
                self.db.execute("DELETE FROM office_admission")
                self.db.commit()
            d.sample.side_effect = None
            d.decide.side_effect = [("idle", 16*G), ("idle", 16*G-2)]
            self.assertFalse(ns["accept"](51, 1001, G))
            ns["place"].assert_not_called()
            self.db.execute("DELETE FROM office_admission")
            self.db.commit()
            d.decide.side_effect = None
            d.sample.side_effect = [before, dict(before, used=G+1)]
            self.assertTrue(ns["accept"](51, 1001, G))
            d.sample.side_effect = None
            self.assertEqual(ns["place"].call_count, int(direct))
            if direct:
                ns["place"].assert_called_once_with(51, G+d.Q)
            self.assertFalse(ns["accept"](51, 1001, G))
            self.db.execute("DELETE FROM office_admission")
            self.db.execute("DELETE FROM agent_admission")
            self.db.commit()


@unittest.skipUnless(sys.platform == "linux", "Linux peer credentials")
class Receiver(unittest.TestCase):
    def setUp(self):
        self.peer = Mock(family=socket.AF_UNIX, type=socket.SOCK_SEQPACKET)
        self.peer.getsockname.return_value = "/run/office1-allocator.sock"
        self.peer.getsockopt.return_value = struct.pack("3i", 88, 0, 0)
        self.peer.send.side_effect = len
        self.enterContext(patch.object(a, "profile", return_value=PROFILES[0]))
        self.enterContext(patch.object(a.os, "geteuid", return_value=1001))
        self.enterContext(patch.object(a.os, "getuid", return_value=1001))
        self.group = self.enterContext(patch.object(Path, "read_text",
            return_value="0::/system.slice/office1-reserve@24-51-1001.service"))
        self.book = self.enterContext(patch.object(a, "book"))
        self.fields = [51, 42, 200, "direct", "a" * 32, 300, time.monotonic_ns() + 3_000_000_000]
        self.peer.recv.return_value = a.json.dumps(self.fields).encode()

    def test_ack_only_after_booking(self):
        self.book.return_value = 100
        a.receive(self.peer)
        self.book.assert_called_once_with(*self.fields)
        self.peer.send.assert_called_once_with((100).to_bytes(8, "big") + b"ok:" + self.peer.recv.return_value)
        self.peer.send.reset_mock()
        self.book.side_effect = sqlite3.OperationalError("busy")
        with self.assertRaises(sqlite3.OperationalError):
            a.receive(self.peer)
        self.peer.send.assert_not_called()

    def test_reject_stale_and_malformed(self):
        for raw in (b"", b"1" * 257, b"{}", b"[]", b"bad"):
            self.peer.recv.return_value = raw
            with self.assertRaises(ValueError):
                a.receive(self.peer)
        for idx, value in enumerate((True, 0, -1, "command", "../file", -1, 1)):
            fields = self.fields.copy()
            fields[idx] = value
            self.peer.recv.return_value = a.json.dumps(fields).encode()
            with self.assertRaises(ValueError):
                a.receive(self.peer)
        self.book.assert_not_called()

    def test_reject_wrong_endpoint_peer_and_unit(self):
        self.group.return_value = "0::/office1-reserve@1-52-1001.service"
        with self.assertRaisesRegex(ValueError, "instance"):
            a.receive(self.peer)
        self.peer.getsockopt.return_value = struct.pack("3i", 88, 1001, 1001)
        with self.assertRaisesRegex(ValueError, "peer"):
            a.receive(self.peer)
        self.peer.getsockname.return_value = "/run/nickpc-allocator.sock"
        with self.assertRaisesRegex(ValueError, "endpoint"):
            a.receive(self.peer)
        self.book.assert_not_called()
