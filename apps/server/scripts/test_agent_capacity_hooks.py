"""Exercise the installed hook logic with disposable lock, inventory and ledger."""
from contextlib import closing
import json
import os
from pathlib import Path
import sqlite3
import time
import unittest
from unittest.mock import patch

import agent_capacity_office as office
import agent_capacity_owner as owner
import agent_capacity_scheduler as scheduler
import test_scheduler_contention as fixture


class Hooks(unittest.TestCase):
    def setUp(self):
        env = fixture.Contention()
        self.addCleanup(env.doCleanups)
        env.setUp()
        self.env = env
        self.root = env.lock.parent
        import agent_capacity_hooks as hooks
        self.hooks = hooks
        self.enterContext(patch.object(hooks, "PEERS", self.root / "peers"))
        self.enterContext(patch.object(hooks, "POLICY", self.root / "policy"))
        self.enterContext(patch.object(hooks, "capabilities", env.host.capabilities))
        hooks.PEERS.write_text(json.dumps(dict(boot=fixture.BOOT, bookings={})))
        self.ledger = self.root / "state.sqlite"
        with closing(sqlite3.connect(self.ledger)) as db:
            db.execute("CREATE TABLE agent_admission(thread_id TEXT)")
        meta = self.ledger.stat()
        self.data = dict(ledger=str(self.ledger), ledgerIdentity=[meta.st_dev, meta.st_ino], boot=fixture.BOOT, environmentId="alpha", server=[20, 42],
                         drainedPeers=[], processRoots=[], publicationDirectory=str(self.root))
        self.client = scheduler.Scheduler(office, fixture.MACHINE, hooks)

    def refresh(self, **fields):
        self.data.update(fields, mono=time.monotonic())
        self.hooks.POLICY.write_text(json.dumps(self.data))

    def test_legacy_hostname_uses_office_two_receipt(self):
        with patch.object(office.socket, "gethostname", return_value="nickpc"):
            self.assertEqual(office.local_machine(), "Office-2")
            self.assertEqual(office.HOSTS[office.local_machine()][0], "nickpc")

    def test_one_booking_across_outer_and_inner_and_restart(self):
        hooks = self.hooks
        self.env.client().issue(fixture.config("alpha"))
        pid = os.getpid()
        args = [b"build", b"--worker", b""]
        self.refresh(profiles={hooks.profile_hash(args): 300})
        inventory = dict(self.env.inventory(), unknown=False)
        with self.client.locked(), patch.object(office, "service_cpus", return_value={0}), \
                patch.object(os, "sched_getaffinity", return_value={0}), \
                patch.object(office, "counters"), patch.object(time, "sleep"), \
                patch.object(office, "idle_cpu", return_value=800), \
                patch.object(Path, "read_bytes", return_value=b"a\0b\0c\0d\0--\0" + b"\0".join(args)):
            self.assertTrue(hooks.book_peer(pid, 42, inventory))
            self.assertEqual(hooks.measure([20, 42], hooks.outstanding()), 500)
            with self.assertRaises(ValueError):
                hooks.book_peer(pid, 42, inventory)
            sample = hooks.launch_capacity(7, (pid, 42))
            self.assertEqual(office.peer_cpu(sample["idleMillicores"], inventory), 300)
            self.assertTrue(hooks.launch_grant(7, (pid, 42), 300)["durable"])
            self.assertEqual(len(hooks.peers()["bookings"]), 1)
            with patch.object(hooks, "identity", return_value=None):
                with self.assertRaises(ValueError):
                    hooks.outstanding()
                self.refresh(drainedPeers=list(hooks.peers()["bookings"]))
                self.assertEqual(hooks.outstanding(prune=True), {})
                self.assertEqual(hooks.peers()["bookings"], {})

    def test_issuer_uses_net_room_without_subtracting_its_previous_charge_twice(self):
        hooks = self.hooks
        self.refresh()
        config = dict(fixture.config("alpha"), publicationDirectory=str(self.root))
        room = office.G
        host = dict(ts=time.time(), game=0, disk=20 * office.G)
        report = dict(mono=time.monotonic(), protected=0, swap_charge=0, writer=[10, 32])
        evidence = (report, host, dict(ts=time.time()), [])
        with patch.object(office, "installed"), patch.object(office, "evidence", return_value=evidence), \
                patch.object(office, "inspect_live", return_value=room), \
                patch.object(hooks, "measure", return_value=fixture.CPU):
            active = self.client.issue(config)
            report["protected"] = room
            renewed = self.client.renew(config, active["reservationId"])
            self.assertEqual(active["reservationId"], renewed["reservationId"])
            report["protected"] += 1
            with self.assertRaises(ValueError):
                self.client.renew(config, active["reservationId"])
            self.assertEqual(renewed, self.client.recover())

    def test_revocation_and_durable_claims(self):
        self.refresh()
        config = dict(fixture.config("alpha"), publicationDirectory=str(self.root))
        with patch.object(self.env.host, "capacity", return_value=dict(
                self.env.host.capacity(config, {}), mono=self.data["mono"], authorityHash=self.hooks.binding(self.data))), \
                patch.object(scheduler.time, "monotonic", return_value=self.data["mono"]):
            active = self.env.client().issue(config)
        token = active["reservationId"]
        self.client.cancel(token)
        ledger = self.ledger
        with closing(sqlite3.connect(ledger)) as db:
            db.execute("INSERT INTO agent_admission VALUES('busy')")
            db.commit()
            meta = ledger.stat()
            self.refresh(reservationId=token, ledger=str(ledger), ledgerIdentity=[meta.st_dev, meta.st_ino])
            with patch.object(owner, "private", return_value=True), owner.exclusive(self.root), \
                    patch.object(os, "fchown"):
                with self.assertRaises(FileNotFoundError):
                    self.client.handback(token)
                owner.revoke(self.root, active)
                with self.assertRaises(ValueError):
                    self.client.handback(token)
                db.execute("DELETE FROM agent_admission")
                db.commit()
                self.refresh(processRoots=[{"pid": 123}])
                with self.assertRaises(ValueError):
                    self.client.handback(token)
                self.refresh(processRoots=[], ledgerIdentity=[0, 0])
                with self.assertRaises(ValueError):
                    self.client.handback(token)
                self.refresh(ledgerIdentity=[meta.st_dev, meta.st_ino])
                self.assertTrue(self.client.handback(token)["released"])
