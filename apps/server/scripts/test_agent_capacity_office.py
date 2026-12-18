"""Synthetic evidence only. No installed helper, systemd, host or live paths."""
from contextlib import ExitStack
from copy import deepcopy
import json
from pathlib import Path
import unittest
from unittest.mock import Mock, patch

import agent_capacity_office as office
from test_office_launch import CLEAR

G = office.G


class Fixture(unittest.TestCase):
    def setUp(self):
        self.stack = ExitStack()
        self.addCleanup(self.stack.close)
        self.machine = "Office-1"
        self.boot = "fixture-boot"
        self.owner = dict(authorized=True, responsive=True, releaseHold=False, ioSafe=True,
                          ciPending=False, environmentId="test", boot=self.boot,
                          machine=self.machine, processServer=dict(pid=20, start="42"), envelope=dict(bytes=G, millicores=500))
        self.backing = dict(machine=self.machine, environmentId="test", boot=self.boot,
                            envelope=self.owner["envelope"].copy(), cpuReservedMillicores=500,
                            reservationId="ef" * 16, committedMono=90, validUntilMono=110,
                            writer=[10, 32], server=[20, 42])
        self.host = dict(boot=self.boot, ts=998, game=0, disk=12 * G, free=0, vm=9 * G,
                         physical=64 * G, running=True, volume="C", host="Office-1",
                         logical=12, filesystem="NTFS", account="n")
        self.inv = dict(boot=self.boot, ts=999, unknown=False, scopes=0, growth=0,
                        service=dict(growth=G // 2), direct=dict(count=0))
        self.r = dict(protocol=121, generation="ab" * 16, writer=[10, 32], boot=self.boot,
                      host=self.host, mono=98, mode="idle", total=53 * G, budget=53 * G,
                      available=50 * G, used=G, dev=G, swap_charge=0, swap=5 * G,
                      protected=G + G // 2, external=0, scopes=0, direct=0, ci_growth=0,
                      hold=False, active=[], busy=False, pending=False, pressure=False,
                      ioPressureV1=CLEAR, ioHistory={"at": 98},
                      unknown=False, peaks={}, charged={}, cap=48 * G, limits=[47 * G, 48 * G])
        self.d = Mock(STATUS=Path("/fixture/status"), HOST=Path("/fixture/host"))
        self.d.HOLD.lstat.side_effect = FileNotFoundError
        self.d.limits.side_effect = lambda: self.r["limits"]
        self.d.controller_identity.return_value = [10, 32]
        self.d.pressure.return_value = dict(some=0, full=0)
        self.d.value.side_effect = lambda p: G if p.name == "memory.current" else 60 * G
        self.d.remaining_ci.return_value = 0
        self.d.decide.side_effect = lambda s: ("idle", self.r["cap"])
        self.d.sample.side_effect = lambda **kw: self.r.copy()
        self.c = Mock()
        self.mock(office, "live_io", lambda: CLEAR)
        self.mock(office, "BOOT", Mock(read_text=lambda: self.boot))
        self.mock(office.socket, "gethostname", lambda: self.owner["machine"])
        self.mock(office, "read", self.read)
        self.mock(office, "trusted", Mock())
        self.mock(office, "helper", Mock())
        self.mock(office.time, "sleep", Mock())
        self.mock(office.time, "time", lambda: 1000.)
        self.mock(office.time, "monotonic", lambda: 100.)
        self.mock(office.os, "geteuid", lambda: 0)
        self.mock(office, "installed", lambda key, name, *args: self.d if name == "demand" else self.c)
        self.mock(office, "opened", unittest.mock.MagicMock())
        self.mock(office.os, "fstat", Mock())
        self.mock(office.os.path, "samestat", lambda *args: True)
        self.lock = self.mock(office.fcntl, "flock", Mock())
        self.start = (99.75, {0: (100, 30)}, {0}, [("max", 100000, 0)], (1, 2))
        self.end = (100., {0: (120, 45)}, {0}, [("max", 100000, 50000)], (1, 2))
        self.mock(office, "counters", Mock(side_effect=[self.start, self.end]))
        self.inv = office.protect(self.inv)
        self.c.collect.return_value = deepcopy(self.inv)

    def mock(self, obj, name, value):
        return self.stack.enter_context(patch.object(obj, name, value))

    def read(self, path):
        if path.name.endswith("-agent-envelope.json"):
            value = self.backing
        elif path.name.endswith("-other.json"):
            value = self.inv
        elif path == self.d.STATUS:
            value = self.r
        elif path == self.d.HOST:
            value = self.host
        else:
            raise AssertionError(path)
        return json.dumps(value).encode()

    def denied(self):
        with self.assertRaises((ValueError, KeyError, OSError)):
            with office.acquire(self.owner):
                self.fail("unsafe publication")

    def test_charge_once_and_keep_lock_through_publication(self):
        with office.acquire(self.owner) as sample:
            self.lock.assert_called_once()
            office.opened.return_value.__exit__.assert_not_called()
            self.assertEqual(sample["expiresAt"], 1004000)
            s = sample["source"]
            self.assertEqual(s["volume"], "C")
            self.assertEqual(s["idleMillicores"], 500)
            self.assertEqual(s["before"], s["after"])
            self.assertEqual(s["before"], self.r)
            self.assertEqual(s["inventory"], self.inv)
            self.assertEqual(s["backedServiceBytes"], G)
            self.assertEqual(office.peer_cpu(750, self.inv), 250)
            self.assertEqual(self.inv["service"]["growth"], G + G // 2)
            self.assertEqual(self.host["free"], 0)
        office.opened.return_value.__exit__.assert_called_once()

    def second_host_sharing(self):
        self.owner["machine"] = self.backing["machine"] = "Office-2"
        self.inv["agentEnvelope"] = deepcopy(self.backing)
        self.c.collect.return_value = deepcopy(self.inv)
        for field in ("physical", "volume", "host", "running", "account", "filesystem"):
            del self.host[field]
        del self.r["budget"]
        self.r.update(total=32 * G, available=30 * G, busy=True, mode="sharing",
                      active=["light"], peaks={"light": 2 * G}, charged={"light": G},
                      ci_growth=G, cap=21 * G, limits=[20 * G, 21 * G])
        self.d.remaining_ci.return_value = G
        self.d.decide.return_value = ("sharing", 21 * G)
        self.d.decide.side_effect = None

    def test_second_host_sharing(self):
        self.second_host_sharing()
        with office.acquire(self.owner) as sample:
            self.assertEqual(sample["source"]["volume"], "D")
            self.assertEqual(sample["source"]["before"]["ci_growth"], G)

    def test_no_authority_from_receipt_alone(self):
        del self.c.collect.return_value["agentEnvelope"]
        self.denied()

    def test_handback_restores_peer_capacity_and_closes_publication(self):
        self.backing = dict(machine=self.machine, boot=self.boot, released=True)
        inv = office.protect(dict(boot=self.boot, service=dict(growth=200)))
        self.assertEqual(inv["service"]["growth"], 200)
        self.assertEqual(office.peer_cpu(700, inv), 700)
        self.denied()

    def test_insufficient_service_charge(self):
        self.r["protected"] = self.inv["service"]["growth"] = G - 1
        self.c.collect.return_value = deepcopy(self.inv)
        self.denied()

    def test_receipt_shortens_lifetime(self):
        self.backing["validUntilMono"] = 101.5
        self.inv["agentEnvelope"] = self.backing
        self.c.collect.return_value = deepcopy(self.inv)
        with office.acquire(self.owner) as sample:
            self.assertEqual(sample["expiresAt"], 1001500)

    def test_expiry_retains_charge_and_requires_cancellation(self):
        self.backing["validUntilMono"] = 99
        raw = dict(boot=self.boot, service=dict(growth=23))
        charged = office.protect(raw)
        self.assertEqual(charged["service"]["growth"], G + 23)
        self.assertEqual(office.peer_cpu(750, charged), 250)
        self.inv["agentEnvelope"] = self.backing
        self.c.collect.return_value = deepcopy(self.inv)
        self.denied()
        with self.assertRaises(ValueError):
            office.renewal(self.backing, [12, 45], 120)
        self.assertEqual(office.protect(raw), charged)

    def test_active_writer_restart_requires_reacknowledgement(self):
        raw = dict(boot=self.boot, service=dict(growth=23))
        self.backing = office.renewal(self.backing, [12, 45], 120)
        self.assertEqual(self.backing["committedMono"], 100)
        self.assertEqual(office.protect(raw)["service"]["growth"], G + 23)
        self.denied()  # old writer
        self.r.update(writer=[12, 45], mono=100)
        self.d.controller_identity.return_value = [12, 45]
        self.inv["agentEnvelope"] = self.backing
        self.c.collect.return_value = deepcopy(self.inv)
        office.counters.side_effect = [self.start, self.end]
        with office.acquire(self.owner) as sample:
            self.assertEqual(sample["source"]["backedServiceBytes"], G)

    def test_writer_turnover_and_release_invalidate_previous_inventory(self):
        raw = dict(boot=self.boot, service=dict(growth=23))
        previous = office.protect(raw)
        self.backing = office.renewal(self.backing, [12, 45], 120)
        with self.assertRaises(ValueError):
            office.peer_cpu(750, previous)
        restarted = office.protect(raw)
        self.assertEqual(restarted["service"]["growth"], G + 23)
        self.assertEqual(office.peer_cpu(750, restarted), 250)
        self.backing = dict(machine=self.machine, boot=self.boot, released=True)
        with self.assertRaises(ValueError):
            office.peer_cpu(750, restarted)
        released = office.protect(raw)
        self.assertEqual(released["service"]["growth"], 23)
        self.assertEqual(office.peer_cpu(750, released), 750)

    def test_renewal_cannot_resize_or_replace_the_commitment(self):
        for change in (dict(environmentId="other"), dict(envelope=dict(bytes=2*G, millicores=500))):
            with self.assertRaises(ValueError):
                office.renewal({**self.backing, **change}, [10, 32], 120)
        updated = office.renewal(self.backing, [10, 32], 120)
        self.assertEqual(updated, {**self.backing, "validUntilMono": 120})

    def test_precommit_heartbeat(self):
        self.backing["committedMono"] = 99
        self.denied()

    def test_other_environment(self):
        self.owner["environmentId"] = "elsewhere"
        self.denied()

    def test_disallow_missing_cpu_debit(self):
        self.backing["cpuReservedMillicores"] = 0
        self.denied()

    def test_disallow_duplicate_backing(self):
        with self.assertRaises(ValueError):
            office.protect(self.inv)

    def test_lock_contended(self):
        self.lock.side_effect = BlockingIOError
        self.denied()
        office.helper.assert_not_called()

    def test_changed_generation(self):
        office.helper.side_effect = lambda _: self.r.update(generation="cc" * 16)
        self.denied()

    def test_drift(self):
        self.d.limits.return_value = [47 * G, 48 * G - 4096]
        self.d.limits.side_effect = None
        self.denied()

    def test_active_ci_changes(self):
        self.d.sample.side_effect = lambda **kw: dict(self.r, active=["heavy"])
        self.denied()

    def test_live_scope_ahead_of_inventory(self):
        self.c.collect.return_value["scopes"] += 1
        self.denied()

    def test_stale_inventory(self):
        self.inv["ts"] -= 6
        self.denied()

    def test_reused_writer(self):
        self.d.controller_identity.return_value = [10, 33]
        self.denied()

    def test_boot(self):
        self.r["boot"] = "stale"
        self.denied()

    def test_hold_on_reread(self):
        self.d.HOLD.lstat.side_effect = [FileNotFoundError(), Mock()]
        self.denied()

    def test_release_or_stop(self):
        for key in ("releaseHold", "authorized", "ciPending", "responsive", "ioSafe"):
            old = self.owner[key]
            self.owner[key] = not old
            self.denied()
            self.owner[key] = old

    def test_owner_stop_during_collection(self):
        office.helper.side_effect = lambda _: self.owner.update(authorized=False)
        self.denied()

    def test_physical_disk(self):
        self.owner["diskBytes"] = 3 * G
        self.denied()

    def test_gaming(self):
        self.host["game"] = 1
        self.denied()

    def test_cpu_pressure(self):
        self.d.pressure.return_value = dict(some=35, full=0)
        self.denied()

    def test_swap_churn(self):
        with self.assertRaises(ValueError):
            office.idle_cpu(self.start, (*self.end[:4], (1, 3)))

    def test_quota_accounts_for_current_usage(self):
        a = (*self.start[:3], [("50000", 100000, 0)], self.start[4])
        b = (*self.end[:3], [("50000", 100000, 50000)], self.end[4])
        self.assertEqual(office.idle_cpu(a, b), 300)


class Recovery(unittest.TestCase):
    def test_short_recovery_requires_two_independent_windows_and_a_falling_tail(self):
        for stream in ("host", "service"):
            def read(at, short, long, prior=None):
                io = dict(CLEAR, **{stream+"Avg10": short, stream+"Avg60": long})
                return office.io_recovery(io, at, prior)
            first = read(10, .02, 6.8)
            self.assertEqual(first["mode"], "defer")
            for at, short, long in ((10, .02, 6.54), (11, .02, 6.54), (17, .02, 6.54),
                                    (12, 1, 6.54), (12, .02, 6.8), (12, .02, 7)):
                self.assertEqual(read(at, short, long, first)["mode"], "defer")
            light = read(12, .02, 6.54, first)
            self.assertEqual(light["mode"], "dispatch")
            self.assertEqual(read(14, 2, 6, light)["mode"], "dispatch")
            self.assertEqual(read(14, 3, 6, light)["mode"], "defer")
            self.assertEqual(read(14, .02, 4.9, light)["mode"], "dispatch")
            self.assertEqual(read(14, .02, 3.9, light)["mode"], "clear")

    def test_fast_polls_do_not_count_as_independent_windows(self):
        io = dict(CLEAR, hostAvg10=.02, hostAvg60=6.8)
        prior = office.io_recovery(io, 10)
        for at in (10.4, 11, 11.5):
            prior = office.io_recovery(io, at, prior)
            self.assertEqual(prior["mode"], "defer")
        recovered = office.io_recovery(dict(io, hostAvg60=6.54), 12, prior)
        self.assertEqual(recovered["mode"], "dispatch")
        for bad in (dict(since=11), dict(short=False), dict(at=float("inf")), dict(mode="clear")):
            with self.assertRaises(ValueError):
                office.validate_io_recovery(dict(recovered, **bad))

    def test_severe_or_invalid_windows_never_recover(self):
        for key, value in (("hostAvg10", 25), ("serviceAvg60", 8),
                           ("hostAvg60", float("nan")), ("serviceAvg10", True)):
            with self.assertRaises(ValueError):
                office.io_recovery(dict(CLEAR, **{key:value}), 10)


if __name__ == "__main__":
    unittest.main()
