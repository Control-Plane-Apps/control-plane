"""Disposable owner, bookkeeping and final broker boundary regressions."""
from contextlib import redirect_stderr
import fcntl
import io
import json
import sys
import time
import unittest
from unittest.mock import Mock, patch

import agent_capacity_office as office
import agent_capacity_owner as owner
import agent_capacity_scheduler as scheduler
import office_launch as launcher
import office_launch_broker as broker
import test_capacity_supervisor_consumption as consumption
from test_office_launch import CLEAR, GEN, SAMPLE


class GrantBoundaries(unittest.TestCase):
    def setUp(self):
        case = self.case = consumption.Consumption()
        self.addCleanup(case.doCleanups)
        case.setUp()

    def test_cached_policy_cannot_replace_supervisor_confirmation(self):
        case = self.case
        case.start_work()
        case.env.write(dict(case.data, authorized=False))
        with owner.exclusive(case.env.root):
            owner.revoke(case.env.root, case.env.target)
        args = ["owner", "--once", "--machine", case.data["machine"], "--boot", case.data["boot"],
                "--environment-id", case.data["environmentId"], "--owner", case.data["owner"],
                "--directory", str(case.env.root), "--config", str(case.host.POLICY),
                "--node", sys.executable]
        with patch.object(sys, "argv", args), patch.object(case.client, "ensure") as issue:
            with self.assertRaisesRegex(ValueError, "supervisor input"):
                owner.main()
            issue.assert_not_called()
        case.env.assert_revoked()
        case.outstanding()

    def test_drain_is_durable_before_release_or_charge_is_retained(self):
        case = self.case
        case.start_work()
        case.client.cancel(case.token)
        case.ledger.execute("DELETE FROM agent_admission")
        case.host.identity.return_value = None
        self.assertEqual(case.run_owner(hold="Stop", mono=time.monotonic(), drainedPeers=list(case.bookings)), 1)
        persist = scheduler.persist
        writes = []

        def record(path, data, check):
            with case.client.lock.open() as probe, self.assertRaises(BlockingIOError):
                fcntl.flock(probe, fcntl.LOCK_EX | fcntl.LOCK_NB)
            writes.append(path)
            return persist(path, data, check)

        with owner.exclusive(case.env.root):
            with patch.object(scheduler, "persist", side_effect=OSError), self.assertRaises(OSError):
                case.client.handback(case.token)
            self.assertEqual(case.host.peers()["bookings"], case.bookings)
            self.assertEqual(case.inventory()["service"]["growth"], office.G + 7)
            with patch.object(scheduler, "persist", side_effect=record):
                case.client.handback(case.token)
        self.assertEqual(writes, [case.host.PEERS, case.client.path])
        case.host.POLICY.unlink()
        inventory = case.host.protect_inventory(dict(boot=case.data["boot"], unknown=False,
                                                     service=dict(growth=7)))
        self.assertFalse(inventory["unknown"])
        self.assertEqual(case.host.peers()["bookings"], {})

    def authorize(self):
        case = self.case
        report = dict(generation=GEN, protocol=121, mode="idle", pressure=False,
                      ioPressureV1=CLEAR, ioHistory={"at": time.monotonic()},
                      unknown=False, pending=False, hold=False, busy=False, active=[],
                      limits=[49, 50], boot=case.data["boot"], budget=53, mono=time.monotonic(),
                      host={"ts": time.time()})
        d, c = Mock(GUARD=2), Mock(UID=1)
        d.read_json.return_value = report
        d.open_report.return_value = True
        d.limits.return_value = (49, 50)
        d.ACTIVE.is_file.return_value = True
        d.HOLD.exists.return_value = False
        inventory = case.inventory()
        inventory["service"]["matched"] = True
        c.collect.return_value = inventory
        d.sample.return_value = dict(report, dev=10, used=12, protected=2, swap_charge=0)
        d.decide.return_value = ("idle", 50)
        with case.client.locked(), patch.object(office, "installed", return_value=scheduler), \
                patch.object(broker, "parent_watchdog", return_value=(44, 42)):
            return broker.authorize(d, c, 10, 1, GEN, report["ioHistory"])

    def test_monotonic_receipt_policy_and_command_limits(self):
        case = self.case
        pins = case.data["profiles"][case.digest]
        pin = dict(pins[0], expiresMonoNs=time.monotonic_ns() + 300_000_000)
        pins.append(pin)
        case.start_work()
        self.assertEqual(self.authorize()["deadline"], pin["expiresMonoNs"] / 1e9)
        case.data["mono"] = time.monotonic() - 5.8
        self.assertEqual(case.run_owner(), 0)
        self.assertEqual(self.authorize()["deadline"], case.data["mono"] + 6)
        receipt = dict(case.client.recover(), validUntilMono=time.monotonic() + .1)
        case.client.path.write_text(json.dumps(receipt))
        proof = self.authorize()
        self.assertEqual(proof["deadline"], receipt["validUntilMono"])
        self.refuse_at_exec(proof, lambda: case.advance(100))
        case.outstanding()

    def test_legacy_broker_reply_without_wall_expiry_is_refused(self):
        with patch.object(launcher.socket, "socket") as connect:
            proof = dict(generation=GEN, deadline=time.monotonic() + .5, millicores=300)
            connect.return_value.__enter__.return_value.recv.return_value = json.dumps(proof).encode()
            with self.assertRaises(KeyError), launcher.broker_guard(GEN, SAMPLE["ioHistory"]):
                self.fail("legacy response permitted execution")

    def test_policy_expiry_caps_grant_even_if_host_is_fresh(self):
        case = self.case
        self.assertEqual(case.run_owner(expiresAt=owner.now_ms() + 120), 0)
        with case.client.locked():
            case.host.book_peer(44, 42, case.inventory())
        proof = self.authorize()
        self.assertEqual(proof["expiresAt"], case.data["expiresAt"])
        self.assertLessEqual(proof["deadline"], time.monotonic() + .120)

    def test_wall_expiry_rechecked_after_final_observation(self):
        case = self.case
        case.start_work()
        decision = json.loads(case.env.offer.read_text())
        decision["expiresAt"] = owner.now_ms() + 75
        owner.replace(case.env.root, decision)
        proof = self.authorize()
        self.assertEqual(proof["expiresAt"], decision["expiresAt"])
        self.assertLessEqual(proof["deadline"], time.monotonic() + .075)
        self.refuse_at_exec(proof, lambda: setattr(case.wall, "return_value",
                                                   decision["expiresAt"] * 1_000_000))
        case.outstanding()

    def refuse_at_exec(self, proof, expire):
        samples = iter([SAMPLE, SAMPLE])

        def observe():
            sample = next(samples, None)
            if sample is None:
                expire()
            return SAMPLE

        with patch.object(launcher.socket, "socket") as connect, patch.object(launcher, "helper"), \
                patch.object(launcher, "observe", observe), patch.object(launcher, "verify_parent"), \
                patch.object(launcher.select, "select", return_value=([], [], [])), \
                patch.object(launcher.os, "execvp") as execute, redirect_stderr(io.StringIO()):
            connect.return_value.__enter__.return_value.recv.return_value = json.dumps(proof).encode()
            with self.assertRaisesRegex(ValueError, "broker guard lost"):
                launcher.launch(["test", ".3", "1", "--", "unused"], GEN, {})
            execute.assert_not_called()
