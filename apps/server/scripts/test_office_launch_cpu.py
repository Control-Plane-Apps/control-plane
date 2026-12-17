"""Exercise broker admission and the real scheduler on a private lock and receipt."""
import fcntl
import json
from pathlib import Path
import tempfile
import time
import unittest
from unittest.mock import Mock, patch

import agent_capacity_office as office
import agent_capacity_scheduler as scheduler
import office_launch_broker as broker
from test_office_launch import CLEAR


class LaunchCPU(unittest.TestCase):
    def test_locked_booking(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            lock = root / "admit.lock"
            lock.touch()
            boot = root / "boot"
            boot.write_text("boot")
            receipt = root / "receipt"
            generation = "ab" * 16
            report = dict(generation=generation, protocol=121, mode="idle", pressure=False,
                          ioPressureV1=CLEAR, ioHistory={"at": time.monotonic()},
                          unknown=False, pending=False, hold=False, busy=False, active=[],
                          limits=[49, 50], boot="boot", budget=53, mono=time.monotonic(),
                          host={"ts": time.time()})
            d = Mock(STATE=root, GUARD=2)
            d.read_json.return_value = report
            d.open_report.return_value = True
            d.limits.return_value = (49, 50)
            d.ACTIVE.is_file.return_value = True
            d.HOLD.exists.return_value = False
            d.sample.return_value = dict(report, dev=10, used=12, protected=2, swap_charge=0)
            d.decide.return_value = ("idle", 50)
            c = Mock(UID=1)
            receipt.write_text(json.dumps(dict(machine="Office-1", boot="boot", released=True)))
            config = dict(machine="Office-1", boot="boot", environmentId="env", authorized=True,
                          responsive=True, ioSafe=True, releaseHold=False, ciPending=False,
                          processServer=dict(pid=3, start="4"), envelope=dict(bytes=20, millicores=600))
            host = Mock()
            host.capacity.side_effect = lambda *_: dict(
                safe=True, mono=time.monotonic(), boot="boot", availableBytes=20,
                availableMillicores=600, writer=[1, 2], server=[3, 4])
            host.capabilities.return_value = dict.fromkeys(
                ("cpu", "inventory", "claims", "exclusion", "drain"), True)
            capacity = dict(safe=True, boot="boot",
                            idleMillicores=1000, requiredMillicores=400)
            host.launch_capacity.side_effect = lambda *_: {"mono": time.monotonic(), **capacity}
            proof = dict(durable=True, boot="boot",
                         pid=10, watchdog=3, millicores=400, deadline=time.monotonic() + 6,
                         expiresAt=time.time_ns() // 1_000_000 + 6000)

            def book(pid, watcher, required):
                self.assertEqual((pid, watcher, required), (10, (3, 5), 400))
                with lock.open() as contender, self.assertRaises(BlockingIOError):
                    fcntl.flock(contender, fcntl.LOCK_EX | fcntl.LOCK_NB)
                return {"mono": time.monotonic(), **proof}

            host.launch_grant.side_effect = book
            modules = {"agent_capacity_scheduler": scheduler, "agent_capacity_hooks": host}

            def attempt(allowed=False):
                sock = Mock()
                def run():
                    broker.guard(sock, 10, 1, {"launchGeneration": generation, "ioHistory": report["ioHistory"]}, d, c)
                if allowed:
                    run()
                    self.assertEqual(json.loads(sock.sendall.call_args.args[0])["millicores"], 400)
                else:
                    with self.assertRaises((ValueError, KeyError, FileNotFoundError)):
                        run()
                    sock.sendall.assert_not_called()

            with patch.object(broker.socket, "gethostname", return_value="Office-1"), \
                    patch.object(broker, "verify_destination"), \
                    patch.object(broker, "parent_watchdog", return_value=(3, 5)), \
                    patch.object(office, "BOOT", boot), \
                    patch.object(office, "receipt_path", return_value=receipt), \
                    patch.object(office, "trusted", side_effect=lambda path: path.stat()), \
                    patch.object(scheduler, "paths", return_value=(lock, receipt)), \
                    patch.object(office, "installed", side_effect=lambda key, name: modules[name]):
                with patch("os.geteuid", return_value=0):
                    scheduler.installed(office, "Office-1").issue(config)
                inventory = office.protect(dict(service=dict(matched=True, growth=0),
                                                unknown=False, boot="boot"))
                c.collect.return_value = inventory
                for change in (dict(idleMillicores=999), dict(requiredMillicores=0),
                               dict(safe=False), dict(boot="old"), dict(mono=0)):
                    with patch.dict(capacity, change):
                        attempt()
                with patch.dict(inventory, agentEnvelope={}):
                    attempt()
                with patch.dict(host.capabilities.return_value, cpu=False):
                    attempt()
                with patch.object(host, "launch_grant", None):
                    attempt()
                with patch.dict(modules, {}, clear=True):
                    attempt()
                parked = receipt.rename(root / "parked")
                attempt()
                host.launch_grant.assert_not_called()
                parked.rename(receipt)
                for change in (dict(durable=False), dict(watchdog=4), dict(millicores=399),
                               dict(boot="old"), dict(mono=0)):
                    with patch.dict(proof, change):
                        attempt()
                attempt(allowed=True)
