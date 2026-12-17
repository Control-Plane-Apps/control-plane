"""Race independent scheduler clients against one disposable Office receipt."""
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack
import fcntl
import json
import socket
import subprocess
import sys
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Barrier
import time
import unittest
from unittest.mock import Mock, patch

import agent_capacity_office as office
import agent_capacity_scheduler as scheduler
import office_launch_broker as broker
from test_office_launch import CLEAR


MACHINE = "Office-1"
BOOT = "fixture-boot"
CPU = 500


class Evidence:
    """Synthetic installed host observations. The scheduler owns all transitions."""

    def __init__(self):
        self.bookings = []

    def idle(self):
        return CPU - sum(self.bookings)

    def launch_capacity(self, pid, watcher):
        return dict(boot=BOOT, safe=True, mono=time.monotonic(),
                    idleMillicores=self.idle(), requiredMillicores=CPU)

    def launch_grant(self, pid, watcher, required):
        self.bookings.append(required)
        return dict(boot=BOOT, durable=True, mono=time.monotonic(), pid=pid,
                    watchdog=watcher[0], millicores=required,
                    deadline=time.monotonic() + 6, expiresAt=time.time_ns() // 1_000_000 + 6000)

    def capabilities(self):
        return dict(cpu=True, inventory=True, claims=True, exclusion=True, drain=True)

    def capacity(self, config, previous):
        return dict(boot=BOOT, safe=True, writer=[10, 32], server=[20, 42],
                    availableMillicores=self.idle(), availableBytes=office.G, mono=time.monotonic())

    def proof(self, receipt, **fields):
        return dict(boot=BOOT, reservationId=receipt["reservationId"],
                    mono=time.monotonic(), **fields)

    def exclude(self, receipt):
        return self.proof(receipt, excluded=True)

    def claims(self, receipt):
        return self.proof(receipt, durable=True, count=0)

    def drain(self, receipt):
        return self.proof(receipt, drained=True)


def config(environment):
    return dict(machine=MACHINE, boot=BOOT, environmentId=environment,
                authorized=True, responsive=True, ioSafe=True, releaseHold=False,
                ciPending=False, processServer=dict(pid=20, start="42"),
                envelope=dict(bytes=office.G, millicores=CPU))


class Contention(unittest.TestCase):
    def setUp(self):
        stack = ExitStack()
        self.addCleanup(stack.close)
        root = Path(stack.enter_context(TemporaryDirectory()))
        self.lock = root / "admit.lock"
        self.lock.touch()
        boot = root / "boot"
        boot.write_text(BOOT)
        receipt = root / "receipt.json"
        receipt.write_text(json.dumps(dict(machine=MACHINE, boot=BOOT, released=True)))
        stack.enter_context(patch.object(office, "BOOT", boot))
        stack.enter_context(patch.object(office, "receipt_path", lambda machine: receipt))
        stack.enter_context(patch.object(scheduler, "paths", lambda machine: (self.lock, receipt)))
        stack.enter_context(patch.object(office, "trusted", lambda path, *args: path.stat()))
        stack.enter_context(patch("socket.gethostname", return_value=MACHINE))
        stack.enter_context(patch("os.geteuid", return_value=0))
        self.host = Evidence()
        modules = {"agent_capacity_scheduler": scheduler, "agent_capacity_hooks": self.host}
        stack.enter_context(patch.object(office, "installed", lambda key, name: modules[name]))

    def client(self):
        return scheduler.Scheduler(office, MACHINE, self.host)

    def race(self, *environments):
        barrier = Barrier(len(environments), timeout=5)

        def attempt(environment):
            client = self.client()
            barrier.wait()
            try:
                return client.issue(config(environment))
            except ValueError:
                return None

        with ThreadPoolExecutor(max_workers=len(environments)) as pool:
            results = list(pool.map(attempt, environments))
        winners = [r for r in results if r is not None]
        self.assertEqual(len(winners), 1, results)
        winner = winners[0]
        self.assertEqual(winner["environmentId"], environments[results.index(winner)])
        self.assertEqual(self.client().recover(), winner)
        return winner

    def inventory(self):
        return office.protect(dict(boot=BOOT, service=dict(growth=0)))

    def remaining(self, inventory):
        def observe(remaining):
            with self.lock.open() as other:
                with self.assertRaises(BlockingIOError):
                    fcntl.flock(other, fcntl.LOCK_EX | fcntl.LOCK_NB)
            return remaining

        return self.client().peer(CPU, inventory, observe)

    def test_single_successor_after_cancel_and_replayed_handback(self):
        initial = self.inventory()
        first = self.race("alpha", "beta")
        pending = "beta" if first["environmentId"] == "alpha" else "alpha"
        old = first["reservationId"]
        with self.assertRaises(ValueError):
            self.remaining(initial)
        self.assertEqual(self.remaining(self.inventory()), 0)

        cancelled = self.client().cancel(old)
        self.assertEqual(self.client().cancel(old), cancelled)
        with self.assertRaises(ValueError):
            self.client().ensure(config(first["environmentId"]))
        held = self.inventory()
        self.assertEqual(held["service"]["growth"], office.G)
        self.assertEqual(self.remaining(held), 0)
        with self.assertRaises(ValueError):
            self.client().issue(config(pending))

        self.client().handback(old)
        released = self.inventory()
        self.assertEqual(released["service"]["growth"], 0)
        self.assertEqual(self.remaining(released), CPU)
        second = self.race(pending, pending)
        self.assertNotEqual(second["reservationId"], old)
        for action in (self.client().cancel, self.client().handback):
            with self.assertRaises(ValueError):
                action(old)
        with self.assertRaises(ValueError):
            self.client().issue(config(pending))
        with self.assertRaises(ValueError):
            self.remaining(released)
        self.assertEqual(self.client().recover(), second)
        self.assertEqual(self.remaining(self.inventory()), 0)

    def test_project_launch_after_handback_executes_once(self):
        # Only the executed command can emit a Project name on stdout.
        program = """
import sys, office_launch as client
from test_office_launch import SAMPLE, GEN
client.socket.gethostname = lambda: 'office-1'
at = float(sys.argv[3])
client.observe = lambda: dict(SAMPLE, ioHistory={"at": at}, monotonic=at, controllerMono=at)
client.helper = lambda: None
client.verify_parent = lambda args: None
client.preflight = lambda expected: None
client.broker.Profile.address = property(lambda self: sys.argv[1])
sys.exit(client.main(['--reserved', GEN, 'test', '.3', '1', '--',
    sys.executable, '-B', '-c', 'import sys; print(sys.argv[1])', sys.argv[2]]))
"""
        root = self.lock.parent
        address = str(root / "broker")
        generation = "ab" * 16
        demand = Mock(STATE=root, GUARD=2)
        demand.ACTIVE.is_file.return_value = True
        demand.HOLD.exists.return_value = False
        demand.limits.return_value = (49, 50)
        demand.decide.return_value = ("idle", 50)
        commitments = Mock(UID=1)
        commitments.collect.side_effect = lambda watcher: office.protect(
            dict(service=dict(matched=True, growth=0), unknown=False, boot=BOOT))

        def serve(at):
            with listener.accept()[0] as sock:
                sock.settimeout(3)
                request = json.loads(sock.recv(256))
                report = dict(generation=generation, protocol=121, mode="idle", pressure=False,
                              ioPressureV1=CLEAR, ioHistory={"at": at},
                              unknown=False, pending=False, hold=False, busy=False, active=[],
                              limits=[49, 50], boot=BOOT, budget=53, mono=time.monotonic(),
                              host=dict(ts=time.time()))
                demand.read_json.return_value = report
                demand.open_report.return_value = True
                demand.sample.return_value = dict(report, dev=10, used=12, protected=2, swap_charge=0)
                try:
                    broker.guard(sock, 11, 1, request, demand, commitments)
                except ValueError:
                    return False
                return True

        def launch(project, allowed):
            at = time.monotonic()
            guard = pool.submit(serve, at)
            result = subprocess.run([sys.executable, "-B", "-c", program, address, project, str(at)],
                                    capture_output=True, text=True, timeout=5,
                                    cwd=Path(broker.__file__).parent)
            self.assertEqual(guard.result(), allowed, result.stderr)
            self.assertEqual(result.returncode, 0 if allowed else 75, result.stderr)
            return result.stdout.splitlines()

        with socket.socket(socket.AF_UNIX) as listener, ThreadPoolExecutor(1) as pool, \
                patch.object(broker, "verify_destination"), \
                patch.object(broker, "parent_watchdog", return_value=(3, 5)):
            listener.bind(address)
            listener.listen()
            listener.settimeout(3)
            first = self.client().ensure(config("alpha"))
            old = first["reservationId"]
            self.assertEqual(self.client().ensure(config("alpha")), first)
            starts = launch("beta", False)
            self.client().cancel(old)
            starts += launch("beta", False)
            self.assertEqual(self.host.bookings, [])
            self.client().handback(old)
            starts += launch("beta", True)
            starts += launch("beta", False)
            with self.assertRaises(ValueError):
                self.client().ensure(config("alpha"))
            self.assertEqual(starts, ["beta"])
            self.assertEqual(self.host.bookings, [CPU])
