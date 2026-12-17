"""A supervisor crash must not unlock a peer grant on a released receipt."""
import multiprocessing
import os
import unittest
from unittest.mock import patch

import agent_capacity_office as office
import test_capacity_supervisor_consumption as consumption
import capacity_policy_fixture as evidence
import test_agent_capacity_supervisor as fixture


class CrashBooking(unittest.TestCase):
    def test_invalid_history_never_becomes_visible(self):
        env = fixture.Supervisor()
        self.addCleanup(env.doCleanups)
        env.setUp()
        env.history.unlink()
        env.write(env.data)
        with patch.object(env.host, "publish_policy", wraps=env.host.publish_policy) as publish:
            env.refuse(FileNotFoundError)
            publish.assert_not_called()

    def test_active_debit_cannot_book_after_interrupted_replacement(self):
        case = consumption.Consumption()
        self.addCleanup(case.doCleanups)
        case.setUp()
        self.assertEqual(case.run_owner(), 0)
        debit = case.client.recover()
        publish = case.host.publish_policy

        def interrupt(data):
            publish(data)
            os._exit(73)

        with patch.object(case.host, "publish_policy", interrupt):
            child = multiprocessing.get_context("fork").Process(target=case.run_owner)
            child.start()
            child.join()
            self.assertEqual(child.exitcode, 73)
            child.close()
        case.env.assert_revoked()
        self.assertEqual(case.client.recover(), debit)
        with case.client.locked(), self.assertRaises(ValueError):
            case.host.book_peer(44, 42, case.inventory())
        self.assertEqual(case.host.peers()["bookings"], {})

    def test_interrupted_publication_cannot_book_released_receipt(self):
        env = fixture.Supervisor()
        self.addCleanup(env.doCleanups)
        env.setUp()
        host = env.host
        digest = host.profile_hash([b"build", b""])
        env.data["profiles"] = evidence.profile(host, env.data, digest, 300)
        env.write(env.data)
        publish = host.publish_policy

        def interrupt(data):
            publish(data)
            # Approval disappears before the supervisor can recheck the source.
            env.write(dict(env.data, authorized=False))
            os._exit(73)

        with patch.object(host, "publish_policy", interrupt):
            child = multiprocessing.get_context("fork").Process(target=env.publish)
            child.start()
            child.join()
            self.assertEqual(child.exitcode, 73)
            child.close()

        env.assert_revoked()
        with env.client.locked(), patch.object(host, "command", return_value=digest), \
                patch.object(os, "sched_getaffinity", return_value={0}), \
                patch.object(host, "measure", return_value=800):
            inventory = office.protect(dict(boot=env.data["boot"], unknown=False,
                                            service=dict(growth=0)))
            self.assertIs(inventory["agentEnvelope"]["released"], True)
            self.assertEqual(host.peers()["bookings"], {})
            granted = False
            try:
                granted = host.book_peer(os.getpid(), 42, inventory)
            except (ValueError, FileNotFoundError):
                pass
            self.assertEqual(host.peers()["bookings"], {})
            self.assertFalse(granted)
