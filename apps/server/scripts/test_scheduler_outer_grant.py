"""Exercise the outer memcap hook and inner broker against disposable evidence."""
from contextlib import ExitStack
import fcntl
import hashlib
import importlib.util
import json
from pathlib import Path
import time
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

import capacity_policy_fixture as evidence_fixture
import agent_capacity_office as office
import agent_capacity_owner as owner
import agent_capacity_scheduler as scheduler
import office_launch_broker as broker


class OuterGrant(unittest.TestCase):
    def setUp(self):
        stack = ExitStack()
        self.addCleanup(stack.close)
        root = Path(stack.enter_context(TemporaryDirectory()))
        stack.enter_context(patch("socket.gethostname", return_value="Office-1"))
        stack.enter_context(patch("os.geteuid", return_value=0))
        spec = importlib.util.spec_from_file_location(
            "hooks", Path(scheduler.__file__).with_name("agent_capacity_hooks.py"))
        self.hooks = hooks = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(hooks)
        hooks.PEERS = root / "peers"
        hooks.POLICY = root / "policy"
        hooks.PEERS.write_text(json.dumps(dict(boot="boot", bookings={})))
        boot = root / "boot"
        boot.write_text("boot")
        receipt = root / "receipt"
        receipt.write_text(json.dumps(dict(machine="Office-1", boot="boot", released=True)))
        lock = root / "admit.lock"
        handle = stack.enter_context(lock.open("w"))
        fcntl.flock(handle, fcntl.LOCK_EX)
        modules = dict(agent_capacity_hooks=hooks, agent_capacity_scheduler=scheduler)
        stack.enter_context(patch.object(office, "BOOT", boot))
        stack.enter_context(patch.object(office, "receipt_path", return_value=receipt))
        stack.enter_context(patch.object(office, "trusted", side_effect=lambda path, *args: path.stat()))
        stack.enter_context(patch.object(office, "installed", side_effect=lambda key, name: modules[name]))
        stack.enter_context(patch.object(scheduler, "paths", return_value=(lock, receipt)))
        # Installed source attestation is outside this isolated grant test.
        stack.enter_context(patch.object(hooks, "capabilities", return_value=dict.fromkeys(
            ("cpu", "inventory", "claims", "exclusion", "drain"), True)))
        stack.enter_context(patch.object(office, "service_cpus", return_value={0}))
        stack.enter_context(patch("os.sched_getaffinity", return_value={0}))
        stack.enter_context(patch.object(office, "counters", side_effect=self.counters))
        stack.enter_context(patch.object(hooks, "time", sleep=lambda _: None,
                                  monotonic=time.monotonic, time_ns=time.time_ns,
                                  monotonic_ns=time.monotonic_ns))
        self.tick = 0
        self.free = 1000
        self.proc = root / "proc"
        stack.enter_context(patch.object(hooks, "Path", side_effect=self.proc_path))
        self.root = root
        self.ledger = root / "ledger"
        self.ledger.touch()
        self.command = b"worker\0task\0"
        self.policy()
        for pid in (10, 11, 12):
            self.watchdog(pid, 42)

    def proc_path(self, base, *parts):
        if base != "/proc":
            return Path(base, *parts)
        return self.proc.joinpath(*parts)

    def watchdog(self, pid, start):
        directory = self.proc / str(pid)
        directory.mkdir(parents=True, exist_ok=True)
        (directory / "stat").write_text(f"{pid} (memcap) S " + "0 " * 18 + str(start))
        (directory / "cmdline").write_bytes(
            b"python3\0/usr/local/lib/office1-memory/memcap\x001\x005\0--\0" + self.command)

    def counters(self, server):
        self.tick += 1
        # The active destination debit consumes one additional millicore.
        return self.tick / 4, {0: (1000 * self.tick, self.free * self.tick),
                               1: (1000 * self.tick, self.tick)}, {0, 1}, [], 0

    def policy(self, *drained):
        data = evidence_fixture.policy(self.hooks, "boot", [2, 2])
        digest = hashlib.sha256(self.command).hexdigest()
        data.update(drainedPeers=list(drained),
                    profiles=evidence_fixture.profile(self.hooks, data, digest, 500))
        meta = self.ledger.stat()
        data.update(publicationDirectory=str(self.root), ledger=str(self.ledger),
                    ledgerIdentity=[meta.st_dev, meta.st_ino], reservationId="a" * 32)
        receipt = office.receipt_path("Office-1")
        if office.receipt("Office-1", allow_released=True).get("released"):
            active = {key: data[key] for key in ("machine", "boot", "environmentId", "server",
                                                  "envelope", "reservationId")}
            active.update(cpuReservedMillicores=1, writer=[10, 42], committedMono=data["mono"],
                          validUntilMono=data["mono"] + 6, authorityHash=self.hooks.binding(data))
            receipt.write_text(json.dumps(active))
        with patch.object(owner, "private", return_value=True), patch("os.fchown"):
            owner.replace(self.root, dict(state="admit", environmentId=data["environmentId"],
                                          sampledAt=data["sampledAt"], expiresAt=data["expiresAt"]))
        self.hooks.publish_policy(data)

    def inventory(self):
        return self.hooks.protect_inventory(dict(boot="boot", unknown=False, service=dict(growth=0)))

    def grant(self, pid):
        self.assertTrue(self.hooks.book_peer(pid, office.G, self.inventory()))

    def test_inner_verifies_existing_booking_at_exact_capacity(self):
        self.grant(10)
        self.grant(11)
        rows = self.hooks.peers()["bookings"]
        self.assertEqual(len(rows), 2)
        self.assertEqual(sum(row["millicores"] for row in rows.values()), 1000)
        with patch.object(self, "free", 999):
            with self.assertRaises(ValueError):
                broker.reserve_cpu_locked(20, (10, office.G), self.inventory())
        self.assertEqual(broker.reserve_cpu_locked(20, (10, office.G), self.inventory())["millicores"], 500)
        with self.assertRaises(ValueError):
            broker.reserve_cpu_locked(20, (10, office.G + 1), self.inventory())
        with self.assertRaises(ValueError):
            self.grant(12)
        self.assertEqual(self.hooks.peers()["bookings"], rows)

    def test_reused_pid_needs_drain_and_new_grant(self):
        self.grant(10)
        token, = self.hooks.peers()["bookings"]
        self.watchdog(10, 43)
        self.assertIs(self.inventory()["unknown"], True)
        with self.assertRaises(ValueError):
            self.grant(10)
        self.assertIn(token, self.hooks.peers()["bookings"])
        self.policy(token)
        inventory = self.inventory()
        self.assertEqual(self.hooks.outstanding(), {})
        with self.assertRaises(ValueError):
            broker.reserve_cpu_locked(20, (10, office.G), inventory)
        self.grant(10)
        rows = self.hooks.peers()["bookings"]
        self.assertNotIn(token, rows)
        row, = rows.values()
        self.assertEqual(row["watchdog"], [10, 43])
        self.assertEqual(broker.reserve_cpu_locked(20, (10, office.G), self.inventory())["millicores"], 500)

    def test_replaced_approval_cannot_reuse_watchdog(self):
        self.grant(10)
        self.policy()
        with self.assertRaises(ValueError):
            broker.reserve_cpu_locked(20, (10, office.G), self.inventory())
        self.assertEqual(len(self.hooks.peers()["bookings"]), 1)
