"""Recover an expired Office receipt and contest the released capacity."""
import time
import unittest
from unittest.mock import patch

import agent_capacity_office as office
import test_scheduler_contention as fixture


class ExpiredRestart(unittest.TestCase):
    def test_expired_receipt_requires_verified_release_before_single_refill(self):
        case = fixture.Contention()
        self.addCleanup(case.doCleanups)
        case.setUp()
        config = fixture.config("original")
        original = case.client().issue(config)
        token = original["reservationId"]

        def assert_charged(receipt):
            self.assertEqual(case.client().recover(), receipt)
            inventory = case.inventory()
            self.assertEqual(inventory["service"]["growth"], office.G)
            self.assertEqual(case.remaining(inventory), 0)
            with self.assertRaises(ValueError):
                case.client().issue(fixture.config("waiting"))

        now = original["validUntilMono"] + 1
        with patch.object(time, "monotonic", return_value=now):
            restarted = case.client()
            self.assertEqual(restarted.recover(), original)
            with self.assertRaises(ValueError):
                restarted.renew(config, token)
            with self.assertRaises(ValueError):
                restarted.ensure(config)
            with self.assertRaises(ValueError):
                restarted.handback(token)
            assert_charged(original)

            pending = restarted.cancel(token)
            self.assertTrue(pending["cancelling"])
            # A matching drain sampled before this handback is still too old.
            prior = case.host.proof(pending, drained=True)
        with patch.object(time, "monotonic", return_value=now + 1):
            with patch.object(case.host, "drain", return_value=prior):
                with self.assertRaises(ValueError):
                    case.client().handback(token)
            assert_charged(pending)
            self.assertTrue(case.client().handback(token)["released"])
            released = case.inventory()
            self.assertEqual(released["service"]["growth"], 0)
            self.assertEqual(case.remaining(released), fixture.CPU)

            successor = case.race("waiting", "competitor")
            self.assertNotEqual(successor["reservationId"], token)
            with self.assertRaises(ValueError):
                case.client().handback(token)
            assert_charged(successor)
