"""Synthetic Office broker boundary. Never run a watcher or use live state."""
import json
import re
import unittest
from unittest.mock import patch

import test_office_allocator as fixture


class NestedPhase(unittest.TestCase):
    def setUp(self):
        ledger = fixture.Ledger()
        self.addCleanup(ledger.doCleanups)
        ledger.setUp()
        self.ledger = ledger
        source = (fixture.HERE.parent / "src/persistence/Migrations/074_AgentPhaseDemand.ts").read_text()
        ledger.db.execute(re.search(r"sql`([^`]+)`", source).group(1))
        # The running provider consumes its base 100 bytes and 100m. The
        # phase adds a 50/50 parent and a 200/300 nested job to its forecast.
        parts = json.dumps([["parent", 50, 50], ["child", 200, 300]])
        ledger.db.execute("INSERT INTO agent_admission VALUES ('worker','turn',350,450,1)")
        ledger.db.execute("INSERT INTO agent_phase_demand VALUES ('worker','turn','suite',?,250,350,0)", (parts,))
        ledger.db.commit()
        credit = {"worker": dict(requestId="turn", bytes=100, millicores=100)}
        measured = patch.object(fixture.a, "measure", return_value=lambda: (credit, {}))
        measured.start()
        self.addCleanup(measured.stop)

    def test_stock_charge_without_phase_identity_cannot_offset_pending_memory(self):
        # Stock has already charged the 200-byte watcher. If it were proven
        # to be this child, the 50-byte parent alone would still need room.
        # An unrelated watcher has the same inputs and must never get credit.
        for local in fixture.PROFILES:
            with self.subTest(machine=local.machine):
                ledger = self.ledger
                ledger.local = local
                for room in (50, 249):
                    with self.assertRaisesRegex(ValueError, "capacity exhausted"):
                        ledger.grant(memory=room, cpu=300)
                self.assertEqual(ledger.grant(memory=250, cpu=300), 0)
                ledger.db.execute("DELETE FROM office_admission")
                ledger.db.commit()

    def test_unbound_watchdog_cpu_and_phase_growth_compete_for_the_same_idle_cpu(self):
        ledger = self.ledger
        def sample(idle):
            return lambda: (*ledger.sample()[:3], idle)

        # 350m covers the full parent and child, but an unbound watchdog
        # additionally needs its own 300m. Keep the conservative fallback.
        for idle in (350, 649):
            with self.assertRaisesRegex(ValueError, "capacity exhausted"):
                ledger.grant(memory=250, cpu=300, sample=sample(idle))
        self.assertEqual(ledger.grant(memory=250, cpu=300, sample=sample(650)), 0)

    def bind(self):
        from types import SimpleNamespace
        import agent_capacity_processes as processes

        ledger = self.ledger
        ledger.db.execute("INSERT INTO office_provider VALUES ('worker','turn','boot',10,20)")
        ledger.db.execute("CREATE TABLE orchestration_events(sequence INTEGER PRIMARY KEY, aggregate_kind,stream_id,event_type,payload_json)")
        ledger.db.execute("""INSERT INTO orchestration_events VALUES
            (1,'thread','worker','thread.turn-start-requested','{"messageId":"turn"}')""")
        ledger.db.commit()
        self.parents = {51: (30, 42), 52: (30, 43), 30: (10, 25), 10: (1, 20)}

        def observe(pid):
            parent, start = self.parents[pid]
            return SimpleNamespace(parent=parent, start=str(start))

        def path(*parts):
            if parts[0] == "/proc":
                return ledger.root.joinpath(*parts[1:])
            return fixture.Path(*parts)

        for mock in (patch.object(fixture.a, "Path", side_effect=path),
                     patch.object(processes._Linux, "read", side_effect=observe)):
            mock.start()
            self.addCleanup(mock.stop)
        for pid in (51, 52):
            (ledger.root / str(pid)).mkdir()
            self.select(pid)

    def select(self, pid, value=b'["worker","turn","suite",0]'):
        (self.ledger.root / str(pid) / "environ").write_bytes(b"CP_JOB_PHASE=" + value + b"\0")

    def test_live_matching_watchdog_replaces_only_nested_demand(self):
        self.bind()
        ledger = self.ledger
        def sample(idle):
            return lambda: (*ledger.sample()[:3], idle)
        for local in fixture.PROFILES:
            ledger.local = local
            with self.subTest(machine=local.machine):
                for room, idle in ((49, 350), (50, 349)):
                    with self.assertRaisesRegex(ValueError, "capacity exhausted"):
                        ledger.grant(memory=room, cpu=300, sample=sample(idle))
                self.assertEqual(ledger.db.execute("SELECT count(*) FROM office_admission").fetchone(), (0,))
                self.assertEqual(ledger.grant(memory=50, cpu=300, sample=sample(350)), 0)
                self.assertEqual(ledger.db.execute("SELECT peak_bytes,peak_millicores FROM agent_admission").fetchone(), (350, 450))
                ledger.db.execute("DELETE FROM office_admission")
                ledger.db.commit()

    def test_selector_alone_never_grants_credit(self):
        self.bind()
        ledger = self.ledger
        for value in (b"bad", b'["worker","turn","suite",true]',
                      b'["worker","turn","suite",1]', b'["worker","old","suite",0]',
                      b'["other","turn","suite",0]', b'["worker","turn","other",0]',
                      b'["worker","turn","suite",0]\0CP_JOB_PHASE=bad'):
            self.select(51, value)
            with self.assertRaisesRegex(ValueError, "capacity exhausted"):
                ledger.grant(memory=50, cpu=300)
        self.select(51)
        with self.assertRaisesRegex(ValueError, "capacity exhausted"):
            ledger.grant(memory=50, cpu=301)
        for change in ("UPDATE office_provider SET birth=21",
                       "UPDATE office_provider SET boot='old'",
                       "UPDATE agent_phase_demand SET released=1",
                       "UPDATE agent_phase_demand SET bytes=249",
                       "UPDATE agent_admission SET running=0",
                       "INSERT INTO orchestration_events VALUES(2,'thread','worker','thread.turn-interrupt-requested','{}')"):
            ledger.db.execute(change)
            ledger.db.commit()
            with self.assertRaisesRegex(ValueError, "capacity exhausted"):
                ledger.grant(memory=50, cpu=300)
            if change.startswith("INSERT"):
                break
            ledger.db.execute("UPDATE office_provider SET birth=20,boot='boot'")
            ledger.db.execute("UPDATE agent_phase_demand SET released=0,bytes=250")
            ledger.db.execute("UPDATE agent_admission SET running=1")
            ledger.db.commit()

    def test_ancestry_changed_during_sample_or_expired_gate_rolls_back(self):
        self.bind()
        ledger = self.ledger
        def change():
            self.parents[30] = (10, 26)
            return ledger.sample()
        with self.assertRaisesRegex(ValueError, "capacity exhausted"):
            ledger.grant(memory=50, cpu=300, sample=change)
        def expired():
            boot, report, inventory, idle = ledger.sample()
            report["deadline"] = 0
            return boot, report, inventory, idle
        with self.assertRaisesRegex(ValueError, "expired"):
            ledger.grant(memory=50, cpu=300, sample=expired)
        self.assertEqual(ledger.db.execute("SELECT count(*) FROM office_admission").fetchone(), (0,))

    def test_duplicate_selector_cannot_spend_same_nested_demand_twice(self):
        self.bind()
        ledger = self.ledger
        self.assertEqual(ledger.grant(memory=50, cpu=300), 0)
        ledger.gen = "b" * 32

        def sample():
            boot, report, inventory, idle = ledger.sample()
            inventory["ts"] += .01
            return boot, report, inventory, idle

        # Both watchers name slot zero. The original watcher remains fully
        # funded and the 50-byte parent must still fit after stock charges.
        credit = {"worker": dict(requestId="turn", bytes=100, millicores=100)}
        with patch.object(fixture.a, "measure", return_value=lambda: (credit, {51: [0, 0]})):
            with self.assertRaisesRegex(ValueError, "capacity exhausted"):
                ledger.grant(52, memory=49, cpu=300, sample=sample)
            self.assertEqual(ledger.grant(52, memory=50, cpu=300, sample=sample), 0)

    def test_reservation_and_phase_release_use_same_writer_lock(self):
        import sqlite3
        self.bind()
        ledger = self.ledger

        def race():
            with self.assertRaisesRegex(sqlite3.OperationalError, "locked"):
                ledger.db.execute("BEGIN IMMEDIATE")
            return ledger.sample()

        self.assertEqual(ledger.grant(memory=50, cpu=300, sample=race), 0)
        ledger.db.execute("BEGIN IMMEDIATE")
        ledger.db.execute("UPDATE agent_phase_demand SET released=1")
        ledger.db.execute("UPDATE agent_admission SET peak_bytes=100,peak_millicores=100")
        ledger.db.commit()
        self.assertEqual(ledger.db.execute("SELECT peak_bytes,peak_millicores FROM office_admission").fetchone(), (200, 300))

    def test_wrong_origin_or_request_cannot_transfer(self):
        self.bind()
        ledger = self.ledger
        self.parents[30] = (1, 25)
        with self.assertRaisesRegex(ValueError, "capacity exhausted"):
            ledger.grant(memory=50, cpu=300)
        self.parents[30] = (10, 25)
        credit = {"worker": dict(requestId="old", bytes=100, millicores=100)}
        with patch.object(fixture.a, "measure", return_value=lambda: (credit, {})):
            with self.assertRaisesRegex(ValueError, "capacity exhausted"):
                ledger.grant(memory=50, cpu=300)
