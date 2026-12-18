"""Crash a handback between fsync and rename with another issuer at admit.lock."""
from contextlib import closing
import fcntl
import multiprocessing
import os
import sqlite3
import time
import unittest
from unittest.mock import patch

import agent_capacity_office as office
import agent_capacity_owner as owner
import agent_capacity_scheduler as scheduler
import test_agent_capacity_hooks as hook_tests
import test_scheduler_contention as fixture


class Restart(unittest.TestCase):
    def test_queued_issue_observes_only_committed_handback(self):
        host = hook_tests.Hooks()
        self.addCleanup(host.doCleanups)
        host.setUp()
        host.refresh()
        config = host.data

        def client():
            return scheduler.Scheduler(office, fixture.MACHINE, host.hooks)

        # Substitute host telemetry only. The scheduler issues every reservation.
        def evidence(*args):
            return (dict(mono=time.monotonic(), protected=0, swap_charge=0, writer=[10, 32]),
                    dict(ts=time.time(), game=0, disk=20 * office.G), dict(ts=time.time()), [])

        self.enterContext(patch.object(office, "installed"))
        self.enterContext(patch.object(office, "evidence", evidence))
        self.enterContext(patch.object(office, "inspect_live", return_value=(office.G, {}, {})))
        self.enterContext(patch.object(host.hooks, "measure", return_value=fixture.CPU))
        self.enterContext(patch.object(owner, "private", return_value=True))
        self.enterContext(patch.object(os, "fchown"))
        active = client().issue(config)
        token = active["reservationId"]
        pending = client().cancel(token)
        host.refresh(reservationId=token)
        ctx = multiprocessing.get_context("fork")

        def start(target):
            parent, child = ctx.Pipe()
            self.addCleanup(parent.close)
            process = ctx.Process(target=target, args=(child,))
            process.start()
            child.close()

            def cleanup():
                if process.is_alive():
                    process.kill()
                process.join()
                process.close()

            self.addCleanup(cleanup)
            return process, parent

        def receive(pipe):
            self.assertTrue(pipe.poll(5), "child missed synchronization point")
            return pipe.recv()

        def handback(pipe):
            replace = os.replace

            def before_commit(source, destination):
                self.assertEqual(destination, client().path)
                pipe.send("prepared")
                if receive(pipe) == "interrupt":
                    os._exit(23)
                replace(source, destination)

            with owner.exclusive(host.root):
                owner.revoke(host.root, active)
                with patch.object(os, "replace", before_commit):
                    client().handback(token)

        def compete(pipe):
            flock = fcntl.flock

            def contend(fd, mode):
                with self.assertRaises(BlockingIOError):
                    flock(fd, mode | fcntl.LOCK_NB)
                pipe.send("contended")
                flock(fd, mode)

            with patch.object(fcntl, "flock", contend):
                try:
                    result = client().issue(config)
                except ValueError:
                    result = None
            pipe.send(result)

        def race(action):
            writer, control = start(handback)
            self.assertEqual(receive(control), "prepared")
            issuer, results = start(compete)
            self.assertEqual(receive(results), "contended")
            control.send(action)
            writer.join(5)
            self.assertEqual(writer.exitcode, 23 if action == "interrupt" else 0)
            result = receive(results)
            issuer.join(5)
            self.assertEqual(issuer.exitcode, 0)
            return result

        def assert_charged(expected):
            self.assertEqual(client().recover(), expected)
            inventory = host.env.inventory()
            self.assertEqual(inventory["service"]["growth"], office.G)
            self.assertEqual(client().peer(fixture.CPU, inventory, int), 0)
            return inventory

        self.assertIsNone(race("interrupt"))
        stale = assert_charged(pending)
        # The interrupted writer's proofs cannot authorize a later handback.
        with closing(sqlite3.connect(host.root / "agent-capacity.json.sqlite")) as gate:
            gate.execute("UPDATE authority SET decision = '{}' WHERE id = 1")
            gate.commit()
        with owner.exclusive(host.root):
            host.refresh()
            with self.assertRaises(ValueError):
                client().handback(token)
            assert_charged(pending)
            owner.revoke(host.root, active)

        with closing(sqlite3.connect(host.ledger)) as db:
            db.execute("INSERT INTO agent_admission VALUES ('late')")
            db.commit()
            host.refresh()
            with owner.exclusive(host.root), self.assertRaises(ValueError):
                client().handback(token)
            assert_charged(pending)
            db.execute("DELETE FROM agent_admission")
            db.commit()

        host.refresh()
        successor = race("commit")
        self.assertIsNotNone(successor)
        self.assertNotEqual(successor["reservationId"], token)
        with self.assertRaises(ValueError):
            client().handback(token)
        with self.assertRaises(ValueError):
            client().peer(fixture.CPU, stale, self.fail)
        assert_charged(successor)


if __name__ == "__main__":
    unittest.main()
