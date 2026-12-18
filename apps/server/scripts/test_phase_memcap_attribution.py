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
