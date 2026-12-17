"""Mixed Project bookings after the separate watchdog memory reservation."""
from concurrent.futures import ThreadPoolExecutor
import json
from threading import Barrier
import time
import unittest
from unittest.mock import Mock, patch

import office_launch_broker as broker
import test_scheduler_contention as fixture
from test_office_launch import CLEAR


class MixedProjects(unittest.TestCase):
    def test_insufficient_cpu(self):
        self.race("cpu")

    def test_insufficient_memory(self):
        self.race("memory")

    def race(self, shortage):
        env = fixture.Contention()
        self.addCleanup(env.doCleanups)
        env.setUp()
        host = env.host
        cpu = fixture.CPU
        gib = fixture.office.G
        eligible, denied = 11, 12
        generation = "ab" * 16
        original = env.client().issue(fixture.config("existing"))
        # Keep one existing envelope charged. Only one more Project fits.
        watchers = {eligible: (21, gib), denied: (22, gib + int(shortage == "memory"))}
        measure = host.launch_capacity

        def capacity(pid, watcher):
            return dict(measure(pid, watcher), idleMillicores=cpu + host.idle(),
                        requiredMillicores=cpu + int(pid == denied and shortage == "cpu"))

        host.launch_capacity = Mock(side_effect=capacity)
        host.launch_grant = Mock(wraps=host.launch_grant)
        commitments = Mock(UID=1)

        def collect(watcher):
            return fixture.office.protect(dict(
                boot=fixture.BOOT, unknown=False,
                service=dict(matched=watcher in watchers.values(), growth=watcher[1])))

        commitments.collect.side_effect = collect
        demand = Mock(STATE=env.lock.parent, GUARD=gib)
        demand.ACTIVE.is_file.return_value = True
        demand.HOLD.exists.return_value = False
        demand.limits.return_value = (3 * gib, 5 * gib)
        demand.decide.return_value = ("idle", 3 * gib)
        report = dict(generation=generation, protocol=121, mode="idle", pressure=False,
                      ioPressureV1=CLEAR, ioHistory={"at": time.monotonic()},
                      unknown=False, pending=False, hold=False, busy=False, active=[],
                      limits=list(demand.limits()), boot=fixture.BOOT, budget=6 * gib,
                      mono=time.monotonic(), host=dict(ts=time.time()))
        demand.read_json.return_value = report
        demand.open_report.return_value = True
        demand.sample.side_effect = lambda other, history: dict(
            report, dev=gib, used=gib, protected=other["service"]["growth"], swap_charge=0)

        def attempt(pid):
            sock = Mock()
            try:
                broker.guard(sock, pid, 1, dict(launchGeneration=generation, ioHistory=report["ioHistory"]), demand, commitments)
            except BlockingIOError:
                sock.sendall.assert_not_called()
                return "busy"
            except ValueError:
                sock.sendall.assert_not_called()
                return "denied"
            sock.sendall.assert_called_once()
            return json.loads(sock.sendall.call_args.args[0])["millicores"]

        barrier = Barrier(2, timeout=5)

        def start(pid):
            barrier.wait()
            return attempt(pid)

        with patch.object(broker, "verify_destination"), \
                patch.object(broker, "parent_watchdog", side_effect=lambda pid, uid: watchers[pid]), \
                ThreadPoolExecutor(2) as pool:
            projects = (eligible, denied)
            results = list(pool.map(start, projects))
            # A busy nonblocking lock alone proves nothing about eligibility.
            self.assertLessEqual(results.count("busy"), 1)
            for index, result in enumerate(results):
                if result == "busy":
                    results[index] = attempt(projects[index])
            self.assertEqual(results, [cpu, "denied"])
            commitments.collect.assert_any_call(watchers[denied])
            measured = [call.args[0] for call in host.launch_capacity.call_args_list]
            self.assertCountEqual(measured, projects if shortage == "cpu" else [eligible])
            self.assertEqual(attempt(eligible), "denied")
            host.launch_grant.assert_called_once_with(eligible, watchers[eligible], cpu)
            self.assertEqual(host.bookings, [cpu])
            self.assertEqual(env.client().recover(), original)
            self.assertEqual(env.inventory()["service"]["growth"], gib)
