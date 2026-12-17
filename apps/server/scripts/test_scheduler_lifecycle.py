"""Run the Office issuer against a disposable host and real file locks."""
import fcntl
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import agent_capacity_office as office
import agent_capacity_scheduler as scheduler


class Lifecycle(unittest.TestCase):
    def setUp(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.lock = root / "admit.lock"
        self.lock.touch()
        receipt = root / "envelope.json"
        self.machine = "Office-1"
        self.boot = "test-boot"
        boot = root / "boot"
        boot.write_text(self.boot)
        # Only the initial inactive state is provisioned by the host.
        self.inactive = dict(machine=self.machine, boot=self.boot, released=True)
        receipt.write_text(json.dumps(self.inactive))
        self.now = 100
        self.enterContext(patch.object(scheduler, "paths", lambda machine: (self.lock, receipt)))
        self.enterContext(patch.object(office, "receipt_path", lambda machine: receipt))
        self.enterContext(patch.object(office, "BOOT", boot))
        self.enterContext(patch.object(office, "trusted", lambda path: path.stat()))
        self.enterContext(patch.object(office.socket, "gethostname", lambda: self.machine))
        self.enterContext(patch.object(os, "geteuid", lambda: 0))
        self.enterContext(patch.object(scheduler.time, "monotonic", lambda: self.now))
        self.config = dict(machine=self.machine, boot=self.boot, environmentId="fixture",
                           authorized=True, responsive=True, ioSafe=True, releaseHold=False,
                           ciPending=False, processServer=dict(pid=20, start="42"),
                           envelope=dict(bytes=office.G, millicores=500))
        self.sample = dict(writer=[10, 32], server=[20, 42], safe=True,
                           availableMillicores=500, availableBytes=office.G)
        self.proofs = dict(exclude=dict(excluded=True), claims=dict(durable=True, count=0),
                           drain=dict(drained=True))
        self.calls = []
        self.owner = self.restart()

    def restart(self):
        return scheduler.Scheduler(office, self.machine, self)

    def assert_locked(self):
        with self.lock.open() as other:
            with self.assertRaises(BlockingIOError):
                fcntl.flock(other, fcntl.LOCK_EX | fcntl.LOCK_NB)

    def capabilities(self):
        return dict(cpu=True, inventory=True, claims=True, exclusion=True, drain=True)

    def capacity(self, config, previous):
        self.assert_locked()
        return {"boot": self.boot, "mono": self.now, **self.sample}

    def proof(self, name, receipt):
        self.assert_locked()
        self.calls.append(name)
        return {"boot": self.boot, "mono": self.now, "reservationId": receipt["reservationId"],
                **self.proofs[name]}

    def exclude(self, receipt):
        return self.proof("exclude", receipt)

    def claims(self, receipt):
        return self.proof("claims", receipt)

    def drain(self, receipt):
        return self.proof("drain", receipt)

    def inventory(self):
        return office.protect(dict(boot=self.boot, service=dict(growth=123)))

    def assert_charge(self, expected):
        def observe(remaining):
            self.assert_locked()
            return remaining

        inventory = self.inventory()
        self.assertEqual(inventory["service"]["growth"], 123 + (office.G if expected else 0))
        self.assertEqual(self.restart().peer(800, inventory, observe), 300 if expected else 800)

    def test_process_exit_expiry_and_writer_restart_keep_one_charge(self):
        prior = self.inventory()
        pid = os.fork()
        if pid == 0:
            try:
                self.owner.ensure(self.config)
            except BaseException:
                os._exit(1)
            os._exit(0)  # No cleanup or handback.
        self.assertEqual(os.waitpid(pid, 0)[1], 0)
        owner = self.restart()
        original = owner.recover()
        self.assert_charge(True)
        with self.assertRaises(ValueError):
            owner.peer(800, prior, self.fail)
        with self.assertRaises(ValueError):
            owner.issue(self.config)
        self.now = original["validUntilMono"] - 1
        self.assertEqual(owner.recover(), original)
        self.assert_charge(True)
        self.sample["writer"] = [10, 33]
        renewed = owner.renew(self.config, original["reservationId"])
        self.assertEqual(renewed["reservationId"], original["reservationId"])
        self.assertEqual(renewed["writer"], [10, 33])
        self.assertGreater(renewed["validUntilMono"], original["validUntilMono"])
        self.assertEqual(self.restart().recover(), renewed)
        self.assert_charge(True)

        self.now = renewed["validUntilMono"] + 1
        restarted = self.restart()
        self.assertEqual(restarted.recover(), renewed)
        self.assert_charge(True)
        with self.assertRaises(ValueError):
            restarted.renew(self.config, renewed["reservationId"])
        self.assertEqual(restarted.recover(), renewed)
        self.assert_charge(True)

    def test_stale_or_insufficient_capacity_cannot_issue_or_extend(self):
        for active in (False, True):
            before = self.owner.issue(self.config) if active else self.inactive
            self.now += 1
            for change in (dict(mono=self.now - 7), dict(availableMillicores=499),
                           dict(availableBytes=office.G - 1)):
                with self.subTest(active=active, change=change), patch.dict(self.sample, change):
                    with self.assertRaises(ValueError):
                        self.owner.ensure(self.config)
                    self.assertEqual(self.restart().recover(), before)
                    self.assert_charge(active)

    def test_handback_requires_fresh_exclusion_empty_claims_and_drain(self):
        key = self.owner.issue(self.config)["reservationId"]
        pending = self.owner.cancel(key)
        for step, invalid in (("exclude", dict(excluded=False)), ("claims", dict(count=1)),
                              ("drain", dict(drained=False)), ("drain", dict(mono=self.now - 7)),
                              ("drain", dict(reservationId="other"))):
            with self.subTest(step=step, invalid=invalid), patch.dict(self.proofs[step], invalid):
                self.calls.clear()
                with self.assertRaises(ValueError):
                    self.restart().handback(key)
                self.assertEqual(self.calls[-1], step)
                self.assertEqual(self.restart().recover(), pending)
                self.assert_charge(True)
        self.calls.clear()
        self.assertEqual(self.restart().handback(key), self.inactive)
        self.assertEqual(self.calls, ["exclude", "claims", "drain"])
        self.assertEqual(self.restart().recover(), self.inactive)
        self.assert_charge(False)


if __name__ == "__main__":
    unittest.main()
