"""Exercise the Office owner CLI against disposable supervisor and scheduler state."""
from contextlib import closing, contextmanager
import hashlib
import json
import sqlite3
import sys
import time
import unittest
from types import SimpleNamespace
from unittest.mock import patch

import agent_capacity_office as office
import agent_capacity_owner as owner
import agent_capacity_processes as processes
import agent_capacity_scheduler as scheduler
import capacity_policy_fixture as evidence
import test_agent_capacity_supervisor as fixture


class Consumption(unittest.TestCase):
    def setUp(self):
        env = fixture.Supervisor()
        self.addCleanup(env.doCleanups)
        env.setUp()
        self.env = env
        self.client = env.client
        self.host = env.host
        self.data = env.data
        self.clock = self.enterContext(patch.object(time, "monotonic", return_value=time.monotonic()))
        self.ticks = self.enterContext(patch.object(time, "monotonic_ns", return_value=time.monotonic_ns()))
        self.wall = self.enterContext(patch.object(time, "time_ns", return_value=time.time_ns()))
        self.digest = self.host.profile_hash([b"build", b""])
        self.data.update(profiles=evidence.profile(self.host, self.data, self.digest, 300))
        self.ledger = self.enterContext(closing(sqlite3.connect(self.data["ledger"], isolation_level=None)))
        self.enterContext(patch("pwd.getpwnam", return_value=SimpleNamespace(pw_gid=env.root.stat().st_gid)))
        self.enterContext(patch.object(owner, "sibling", side_effect=sys.modules.__getitem__))
        self.enterContext(patch.object(scheduler, "installed", return_value=self.client))
        self.enterContext(patch.object(office, "check_evaluator"))
        self.enterContext(patch.object(office, "acquire", self.acquire))
        self.enterContext(patch.object(processes, "collect", return_value={}))
        self.enterContext(patch.object(owner, "evaluate", self.evaluate))
        self.enterContext(patch.object(self.host, "capacity", self.capacity))
        self.enterContext(patch.object(self.host, "identity", return_value=[44, 50]))
        self.enterContext(patch.object(self.host, "command", return_value=self.digest))
        self.enterContext(patch.object(self.host, "measure", return_value=800))
        self.enterContext(patch("os.sched_getaffinity", return_value={0}, create=True))

    def capacity(self, config, previous):
        self.assertEqual(config, self.host.publication_policy())
        return dict(boot=config["boot"], safe=True, writer=[10, 32], server=config["server"],
                    availableMillicores=500, availableBytes=office.G, mono=time.monotonic(),
                    authorityHash=self.host.binding(config))

    @contextmanager
    def acquire(self, config, expected):
        with self.client.locked():
            self.assertEqual(expected, self.client.current())
            yield dict(self.env.target, sampledAt=owner.now_ms(), expiresAt=owner.now_ms() + 6000)

    def evaluate(self, node, target, snapshot):
        return dict(target, state="admit", sampledAt=snapshot["sampledAt"],
                    expiresAt=snapshot["expiresAt"], projects=dict(p={}, held={}),
                    accounted=dict(busy=dict(bytes=42, millicores=300)),
                    available=dict(bytes=office.G - snapshot["pending"]["bytes"], millicores=500))

    def run_owner(self, **changes):
        self.data.update(changes)
        self.env.write(self.data)
        args = ["owner", "--once", "--machine", self.data["machine"], "--boot", self.data["boot"],
                "--environment-id", self.data["environmentId"], "--owner", self.data["owner"],
                "--directory", str(self.env.root), "--config", str(self.host.POLICY),
                "--node", sys.executable, "--supervisor-input", str(self.env.source)]
        with patch.object(sys, "argv", args):
            return owner.main()

    def advance(self, milliseconds):
        self.clock.return_value += milliseconds / 1000
        self.ticks.return_value += milliseconds * 1_000_000
        self.wall.return_value += milliseconds * 1_000_000

    def inventory(self):
        return office.protect(dict(boot=self.data["boot"], service=dict(growth=7), unknown=False))

    def outstanding(self):
        self.assertEqual(self.ledger.execute("SELECT * FROM agent_admission").fetchall(), [("busy",)])
        self.assertEqual(self.host.peers()["bookings"], self.bookings)
        inventory = self.inventory()
        self.assertEqual(inventory["agentEnvelope"]["reservationId"], self.token)
        self.assertEqual(inventory["service"]["growth"], office.G + 7)
        self.assertEqual(office.peer_cpu(800, inventory), 300)

    def start_work(self):
        self.assertEqual(self.run_owner(expiresAt=owner.now_ms() + 1000), 0)
        self.token = self.client.recover()["reservationId"]
        self.assertEqual(self.run_owner(reservationId=self.token), 0)
        self.ledger.execute("INSERT INTO agent_admission VALUES ('busy')")
        with self.client.locked():
            self.assertTrue(self.host.book_peer(44, 42, self.inventory()))
            self.assertTrue(self.host.launch_grant(7, (44, 42), 300)["durable"])
        self.bookings = self.host.peers()["bookings"]
        self.assertEqual(len(self.bookings), 1)
        self.outstanding()

    def test_expired_feed_recovers_and_renews_without_duplicate_debits(self):
        self.start_work()
        old = self.client.recover()
        self.advance(1000)
        with self.client.locked(), self.assertRaises(ValueError):
            self.host.launch_grant(7, (44, 42), 300)
        self.assertEqual(self.run_owner(), 1)
        self.env.assert_revoked()
        self.assertFalse(self.host.POLICY.exists())
        self.outstanding()

        self.advance(3500)
        self.assertEqual(self.run_owner(sampledAt=owner.now_ms(), expiresAt=owner.now_ms() + 1000,
                                        mono=time.monotonic(), pending=dict(bytes=42, millicores=0)), 0)
        self.assertGreater(self.client.recover()["validUntilMono"], old["validUntilMono"])
        decision = json.loads(self.env.offer.read_text())
        self.assertEqual(decision["available"]["bytes"], office.G - 42)
        self.assertEqual(decision["projects"], {"p": {}})
        self.assertEqual(decision["accounted"], {"busy": dict(bytes=42, millicores=0)})
        with self.client.locked():
            self.assertTrue(self.host.launch_grant(7, (44, 42), 300)["durable"])
        self.outstanding()

    def test_first_issue_binds_receipt_and_rejects_foreign_acknowledgement(self):
        self.assertEqual(self.run_owner(), 0)
        issued = self.client.recover()
        self.assertEqual(self.host.publication_policy()["reservationId"], issued["reservationId"])
        self.assertEqual(self.run_owner(), 0)
        self.assertEqual(self.client.recover(), issued)
        self.assertEqual(self.run_owner(reservationId="foreign"), 1)
        self.env.assert_revoked()
        self.assertFalse(self.host.POLICY.exists())
        self.assertEqual(self.client.recover(), issued)
        self.assertEqual(self.run_owner(reservationId=issued["reservationId"]), 0)
        self.assertEqual(self.client.recover(), issued)

    def test_expired_receipt_cannot_be_revived_by_fresh_policy(self):
        self.start_work()
        self.advance(6001)
        # Replace history as well, so the expired receipt is the only stale input.
        history = json.loads(self.env.history.read_text())
        history["expiresAt"] = owner.now_ms() + 6000
        raw = json.dumps(history).encode()
        self.env.history.write_bytes(raw)
        self.data["processHistory"][0]["sha256"] = hashlib.sha256(raw).hexdigest()
        self.data["profiles"] = evidence.profile(self.host, self.data, self.digest, 300)
        self.assertEqual(self.run_owner(sampledAt=owner.now_ms(), expiresAt=history["expiresAt"],
                                        mono=time.monotonic()), 1)
        self.env.assert_revoked()
        self.outstanding()
        self.assertFalse(self.host.POLICY.exists())
        self.client.cancel(self.token)
        self.assertEqual(self.run_owner(hold="Stop", mono=time.monotonic()), 1)
        self.assertEqual(self.host.policy(grant=False)["hold"], "Stop")
        with self.client.locked(), self.assertRaises(ValueError):
            self.host.launch_grant(7, (44, 42), 300)
        self.outstanding()

    def test_source_changes_during_evaluation_then_stop_and_drain(self):
        self.start_work()

        def stop(node, target, snapshot):
            self.env.write(dict(self.data, hold="Stop"))
            return self.evaluate(node, target, snapshot)

        with patch.object(owner, "evaluate", stop):
            self.assertEqual(self.run_owner(), 1)
        self.env.assert_revoked()
        self.assertFalse(self.host.POLICY.exists())
        self.outstanding()
        self.client.cancel(self.token)
        self.assertEqual(self.run_owner(hold="Stop", mono=time.monotonic()), 1)
        self.env.assert_revoked()
        with self.client.locked(), self.assertRaises(ValueError):
            self.host.launch_grant(7, (44, 42), 300)
        with owner.exclusive(self.env.root):
            with self.assertRaises(ValueError):
                self.client.handback(self.token)
            self.outstanding()
            self.ledger.execute("DELETE FROM agent_admission")
            with self.assertRaises(ValueError):
                self.client.handback(self.token)
        with patch.object(self.host, "identity", return_value=None):
            self.assertEqual(self.run_owner(drainedPeers=list(self.bookings)), 1)
            with owner.exclusive(self.env.root):
                self.assertTrue(self.client.handback(self.token)["released"])
        self.assertEqual(self.inventory()["service"]["growth"], 7)
        self.assertEqual(office.peer_cpu(800, self.inventory()), 800)
