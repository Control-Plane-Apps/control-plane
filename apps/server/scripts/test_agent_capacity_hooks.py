"""Exercise the installed hook logic with disposable lock, inventory and ledger."""
from contextlib import closing
import json
import os
from pathlib import Path
import sqlite3
import time
import unittest
from unittest.mock import patch

import capacity_policy_fixture as evidence_fixture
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
        self.data.update(evidence_fixture.policy(hooks, fixture.BOOT, [20, 42]))
        self.data.update(fixture.config("alpha"))
        self.enterContext(patch.object(office, "service_cpus", return_value={0}))
        self.client = scheduler.Scheduler(office, fixture.MACHINE, hooks)

    def refresh(self, **fields):
        self.data.update(fields, mono=time.monotonic())
        self.hooks.publish_policy(self.data)

    def test_legacy_hostname_uses_office_two_receipt(self):
        with patch.object(office.socket, "gethostname", return_value="nickpc"):
            self.assertEqual(office.local_machine(), "Office-2")
            self.assertEqual(office.HOSTS[office.local_machine()][0], "nickpc")

    def test_one_booking_across_outer_and_inner_and_restart(self):
        hooks = self.hooks
        with patch.object(self.env.host, "capacity", return_value=dict(
                self.env.host.capacity(self.data, {}), authorityHash=hooks.binding(self.data))), \
                patch.object(scheduler.time, "monotonic") as clock:
            clock.return_value = self.env.host.capacity.return_value["mono"]
            active = self.env.client().issue(fixture.config("alpha"))
        pid = os.getpid()
        if not Path("/proc/self/stat").exists():
            self.enterContext(patch.object(hooks, "identity", side_effect=lambda p: [p, 42]))
        args = [b"build", b"--worker", b""]
        self.refresh(reservationId=active["reservationId"],
                     profiles=evidence_fixture.profile(hooks, self.data, hooks.profile_hash(args), 300))
        with patch.object(owner, "private", return_value=True), patch("os.fchown"):
            owner.replace(self.root, dict(state="admit", environmentId=self.data["environmentId"],
                                          sampledAt=self.data["sampledAt"], expiresAt=self.data["expiresAt"]))
        inventory = dict(self.env.inventory(), unknown=False)
        with self.client.locked(), patch.object(office, "service_cpus", return_value={0}), \
                patch.object(os, "sched_getaffinity", return_value={0}, create=True), \
                patch.object(office, "counters"), patch.object(time, "sleep"), \
                patch.object(office, "idle_cpu", return_value=800), \
                patch.object(Path, "read_bytes", return_value=b"a\0" + bytes(hooks.local.directory / "memcap") + b"\0c\0d\0--\0" + b"\0".join(args)):
            self.assertTrue(hooks.book_peer(pid, 42, inventory))
            self.assertEqual(hooks.measure([20, 42], hooks.outstanding()), 500)
            with self.assertRaises(ValueError):
                hooks.book_peer(pid, 42, inventory)
            sample = hooks.launch_capacity(7, (pid, 42))
            self.assertEqual(office.peer_cpu(sample["idleMillicores"], inventory), 300)
            self.assertTrue(hooks.launch_grant(7, (pid, 42), 300)["durable"])
            self.assertEqual(len(hooks.peers()["bookings"]), 1)
            self.refresh(reservationId="foreign")
            with self.assertRaises(ValueError):
                hooks.launch_grant(7, (pid, 42), 300)
            self.refresh(reservationId=active["reservationId"])
            with patch.object(hooks, "identity", return_value=None):
                with self.assertRaises(ValueError):
                    hooks.outstanding()
                self.refresh(drainedPeers=list(hooks.peers()["bookings"]))
                self.assertEqual(hooks.outstanding(prune=True), {})
                self.assertEqual(hooks.peers()["bookings"], {})

    def test_issuer_uses_net_room_without_subtracting_its_previous_charge_twice(self):
        hooks = self.hooks
        self.refresh()
        config = self.data.copy()
        room = office.G
        host = dict(ts=time.time(), game=0, disk=20 * office.G)
        report = dict(mono=time.monotonic(), protected=0, swap_charge=0, writer=[10, 32])
        evidence = (report, host, dict(ts=time.time()), [])
        with patch.object(office, "installed"), patch.object(office, "evidence", return_value=evidence), \
                patch.object(office, "inspect_live", return_value=(room, {}, {})), \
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
        config = self.data.copy()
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
                self.refresh(processRoots=[dict(pid=123, start="51", projectId="p", threadId="t", requestId="r")])
                with self.assertRaises(ValueError):
                    self.client.handback(token)
                self.refresh(processRoots=[], ledgerIdentity=[0, 0])
                with self.assertRaises(ValueError):
                    self.client.handback(token)
                self.refresh(ledgerIdentity=[meta.st_dev, meta.st_ino])
                self.assertTrue(self.client.handback(token)["released"])

    def test_supervision_and_identity_are_required_even_for_fresh_files(self):
        hooks = self.hooks
        with self.assertRaises(FileNotFoundError):
            hooks.policy()
        self.refresh()
        for change in (dict(boot="foreign"), dict(machine="Office-2"), dict(supervised=1),
                       dict(hold="Stop"), dict(authorized=False), dict(ciPending=True),
                       dict(releaseHold=True), dict(server=[20, 43]), dict(mono=time.monotonic() - 7),
                       dict(expiresAt=self.data["sampledAt"]), dict(processRoots=None)):
            with self.subTest(change=change), self.assertRaises(ValueError):
                hooks.POLICY.write_text(json.dumps(dict(self.data, **change)))
                hooks.policy()
        self.refresh()
        hooks.POLICY.chmod(0o644)
        with self.assertRaises(ValueError):
            hooks.policy()
        self.refresh()
        with self.assertRaises(ValueError):
            hooks.capacity(dict(self.data, environmentId="foreign"), {"released": True})

    def test_capture_needs_owner_pin_and_matches_tree_and_command(self):
        hooks = self.hooks
        self.refresh()
        reader = hooks.processes
        first = ({}, {44: reader._Row(20, "50", 1, 3), 45: reader._Row(44, "51", 2, 7)})
        last = ({}, {44: reader._Row(20, "50", 2, 4), 45: reader._Row(44, "51", 6, 8)})
        digest = hooks.profile_hash([b"work", b""])
        end = time.monotonic_ns()
        with patch.object(hooks, "command", return_value=digest), \
                patch.object(reader, "_snapshot", side_effect=[first, last]), \
                patch.object(time, "sleep"), \
                patch.object(time, "monotonic_ns", side_effect=[end - 250_000_000, end]):
            pin = hooks.capture(44, 50)
        self.assertNotIn("profiles", hooks.policy())
        pin["expiresMonoNs"] = end + 10**9
        self.refresh(profiles={digest: [pin]})
        measured = hooks.measured
        self.assertEqual(measured(hooks.policy(), digest, 12),
                         (20000 + os.sysconf("SC_CLK_TCK") - 1) // os.sysconf("SC_CLK_TCK"))
        for change in (dict(environmentId="other"), dict(server=[21, 42]),
                       dict(profiles={digest: 1}), dict(profiles={digest: []}),
                       dict(profiles={digest: [dict(pin, expiresMonoNs=end)]})):
            with self.subTest(change=change), self.assertRaises(ValueError):
                measured(dict(self.data, **change), digest, 12)
        with self.assertRaises(ValueError):
            measured(self.data, digest, 11)
        with self.assertRaises(ValueError):
            measured(dict(self.data, profiles={"other": [pin]}), "other", 12)
        path = hooks.measurement_path(pin["id"])
        path.write_bytes(path.read_bytes() + b" ")
        with self.assertRaises(ValueError):
            measured(self.data, digest, 12)
        path.unlink()
        with self.assertRaises(FileNotFoundError):
            measured(self.data, digest, 12)

    def test_history_capture_does_not_authorize_itself(self):
        hooks = self.hooks
        self.refresh(processRoots=[dict(pid=44, start="50", projectId="project",
                                        threadId="thread", requestId="request")],
                     processHistory=[])
        reader = hooks.processes
        first = ({}, {44: reader._Row(20, "50", 1, 3)})
        last = ({}, {44: reader._Row(20, "50", 2, 4)})
        end = time.monotonic_ns()
        with patch.object(reader, "_snapshot", side_effect=[first, last]), \
                patch.object(time, "sleep"), \
                patch.object(time, "monotonic_ns", side_effect=[end - 250_000_000, end]):
            pin = hooks.capture_history(self.data["expiresAt"])
        with self.assertRaises(ValueError):
            hooks.publication_policy()
        self.refresh(processHistory=[pin])
        self.assertEqual(hooks.publication_policy(), self.data)
        self.refresh(processServer=dict(pid=20, start="43"), server=[20, 43])
        with self.assertRaises(ValueError):
            hooks.publication_policy()

    def test_launch_digest_omits_only_valid_generations(self):
        hooks = self.hooks
        prefix = [b"/usr/bin/python3", b"-IB", bytes(hooks.local.directory / "office_launch.py"),
                  b"--reserved"]
        first = hooks.profile_hash(prefix + [b"a" * 32, b"test", b""])
        self.assertEqual(first, hooks.profile_hash(prefix + [b"b" * 32, b"test", b""]))
        self.assertNotEqual(first, hooks.profile_hash(prefix + [b"b" * 32, b"setup", b""]))
        with self.assertRaises(ValueError):
            hooks.profile_hash(prefix + [b"bad", b"test", b""])
