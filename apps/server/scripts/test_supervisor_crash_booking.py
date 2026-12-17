"""A supervisor crash must not unlock a peer grant on a released receipt."""
import multiprocessing
import os
import unittest
from unittest.mock import patch

import agent_capacity_office as office
import capacity_policy_fixture as evidence
import test_agent_capacity_supervisor as fixture


class CrashBooking(unittest.TestCase):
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
