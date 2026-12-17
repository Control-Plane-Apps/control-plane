"""Recover a durable Office debit when the controller never acknowledged it."""
import hashlib
import json
import time
import unittest
from unittest.mock import patch

import agent_capacity_office as office
import agent_capacity_owner as owner
import capacity_policy_fixture as evidence
import test_capacity_supervisor_consumption as consumption


class ReceiptRecovery(unittest.TestCase):
    def setUp(self):
        case = self.case = consumption.Consumption()
        self.addCleanup(case.doCleanups)
        case.setUp()
        self.client = case.client

        # Lose the response at the controller boundary, after scheduler.ensure
        # committed the first debit but before an offer could be published.
        with patch.object(office, "acquire", side_effect=TimeoutError) as controller:
            self.assertEqual(case.run_owner(reservationId=None), 1)
        controller.assert_called_once()
        self.debit = self.client.recover()
        self.assertEqual(controller.call_args.args[1], self.debit)
        self.token = self.debit["reservationId"]
        self.assertTrue(self.token)
        case.env.assert_revoked()
        self.assert_charge()

    def assert_charge(self):
        inventory = self.case.inventory()
        self.assertEqual(inventory["agentEnvelope"]["reservationId"], self.token)
        envelope = self.case.data["envelope"]
        self.assertEqual(inventory["service"]["growth"], 7 + envelope["bytes"])
        self.assertEqual(office.peer_cpu(800, inventory), 800 - envelope["millicores"])

    def test_retry_rechecks_authority_and_reuses_only_the_bound_debit(self):
        case = self.case
        original = case.env.source.read_bytes()
        self.assertIsNone(json.loads(original)["reservationId"])
        source = case.data.copy()
        foreign = ("1" if self.token[0] == "0" else "0") + self.token[1:]
        for change in (dict(authorized=False), dict(reservationId=foreign)):
            with self.subTest(change=change):
                self.assertEqual(case.run_owner(**(source | change)), 1)
                case.env.assert_revoked()
                self.assertEqual(self.client.recover(), self.debit)
                self.assert_charge()

        self.assertEqual(case.run_owner(authorized=True, reservationId=None), 0)
        self.assertEqual(case.env.source.read_bytes(), original)
        self.assertEqual(json.loads(case.env.offer.read_text())["state"], "admit")
        self.assertEqual(case.host.publication_policy()["reservationId"], self.token)
        self.assertEqual(self.client.recover(), self.debit)
        self.assert_charge()

    def test_expired_unacknowledged_debit_requires_verified_handback_before_reissue(self):
        case = self.case
        case.advance(6001)
        now = owner.now_ms()
        history = json.loads(case.env.history.read_bytes())
        history["expiresAt"] = now + 6000
        raw = json.dumps(history).encode()
        case.env.history.write_bytes(raw)
        case.data["processHistory"][0]["sha256"] = hashlib.sha256(raw).hexdigest()
        case.data.update(sampledAt=now, expiresAt=history["expiresAt"], mono=time.monotonic(),
                         profiles=evidence.profile(case.host, case.data, case.digest, 300))
        self.assertEqual(case.run_owner(), 1)
        case.env.assert_revoked()
        self.assertEqual(self.client.recover(), self.debit)
        self.assert_charge()

        self.client.cancel(self.token)
        self.assertEqual(case.run_owner(), 1)
        case.env.assert_revoked()
        case.ledger.execute("INSERT INTO agent_admission VALUES ('busy')")
        self.assertEqual(case.run_owner(hold="Stop", reservationId=self.token), 1)
        self.assertEqual(case.host.policy(grant=False)["reservationId"], self.token)
        with owner.exclusive(case.env.root):
            with self.assertRaises(ValueError):
                self.client.handback(self.token)
            self.assert_charge()
            case.ledger.execute("DELETE FROM agent_admission WHERE thread_id='busy'")
            self.assertTrue(self.client.handback(self.token)["released"])
        self.assertEqual(case.inventory()["service"]["growth"], 7)
        self.assertEqual(office.peer_cpu(800, case.inventory()), 800)

        self.assertEqual(case.run_owner(hold=None, reservationId=None), 0)
        self.assertNotEqual(self.client.recover()["reservationId"], self.token)
        self.assertEqual(json.loads(case.env.offer.read_text())["state"], "admit")
