"""Offline supervisor publication against disposable Office files and locks."""
from contextlib import closing
import hashlib
import json
import sqlite3
import unittest
from unittest.mock import patch
import uuid

import agent_capacity_owner as owner
import agent_capacity_supervisor as supervisor
import test_agent_capacity_hooks as hook_fixture
import test_agent_capacity_owner as owner_fixture


class Supervisor(unittest.TestCase):
    def setUp(self):
        env = hook_fixture.Hooks()
        self.addCleanup(env.doCleanups)
        env.setUp()
        self.client = env.client
        self.host = env.hooks
        self.root = env.root
        self.enterContext(patch.object(owner, "private", return_value=True))
        self.enterContext(patch("os.fchown"))
        self.target = {key: env.data[key] for key in owner.IDENTITY}
        self.target["owner"] = "owner"
        self.data = dict(env.data, **owner_fixture.policy(self.target),
                         reservationId=None, profiles={})
        name = uuid.uuid4().hex
        self.history = self.host.measurement_path(name)
        window = {key: self.data[key] for key in (*owner.IDENTITY, "server", "expiresAt")}
        raw = json.dumps(dict(window, measurement=name)).encode()
        self.history.write_bytes(raw)
        self.history.chmod(0o600)
        self.data["processHistory"] = [dict(path=str(self.history),
                                            sha256=hashlib.sha256(raw).hexdigest())]
        self.source = self.root / "input.json"
        self.offer = self.root / "agent-capacity.json"

    def write(self, data):
        self.source.write_text(json.dumps(data))
        self.source.chmod(0o600)

    def publish(self):
        return supervisor.publish(self.client, self.root, self.target,
                                  lambda: supervisor.source(self.host, self.source))

    def admit(self):
        self.write(self.data)
        self.assertEqual(self.publish(), self.data)
        self.assertEqual(self.host.publication_policy(), self.data)
        owner.replace(self.root, dict(self.target, state="admit", projects={"p": {}},
                                      available=self.data["envelope"]))
        self.assertEqual(json.loads(self.offer.read_text())["state"], "admit")

    def assert_revoked(self):
        decision = json.loads(self.offer.read_text())
        self.assertEqual(decision["environmentId"], self.target["environmentId"])
        self.assertEqual(decision["state"], "unsafe")
        self.assertEqual(decision["projects"], {})
        self.assertEqual(decision["available"], dict(bytes=0, millicores=0))
        with closing(sqlite3.connect(self.root / "agent-capacity.json.sqlite")) as db:
            row = db.execute("SELECT decision FROM authority WHERE id=1").fetchone()
            self.assertEqual(row[0], self.offer.read_text())

    def refuse(self, error=ValueError):
        with self.assertRaises(error):
            self.publish()
        self.assertFalse(self.host.POLICY.exists())
        self.assert_revoked()

    def test_invalid_replacement_withdraws_existing_grant(self):
        now = self.data["sampledAt"]
        for change in (
            dict(sampledAt=now - 7000, expiresAt=now - 1000),
            dict(sampledAt=now + 10000, expiresAt=now + 16000),
            dict(mono=self.data["mono"] - 7), dict(mono=self.data["mono"] + 7),
            dict(boot="other"), dict(machine="Office-2"), dict(environmentId="other"),
            dict(owner="other"), dict(server=[21, 42]), dict(server=[20, 43]),
            dict(authorized=False), dict(supervised=False), dict(profiles=None),
            dict(processHistory=[]),
        ):
            with self.subTest(change=change):
                self.admit()
                self.write(dict(self.data, **change))
                self.refuse()

    def test_missing_source(self):
        self.admit()
        self.source.unlink()
        self.refuse(FileNotFoundError)

    def test_missing_approved_history(self):
        self.admit()
        self.history.unlink()
        self.refuse(FileNotFoundError)

    def test_approval_lost_during_publication(self):
        self.admit()
        publish = self.host.publish_policy

        def lose_approval(data):
            publish(data)
            self.write(dict(data, authorized=False))

        with patch.object(self.host, "publish_policy", lose_approval):
            self.refuse()

    def test_stop_is_visible_but_cannot_grant(self):
        self.admit()
        held = dict(self.data, hold="Stop")
        self.write(held)
        self.assertEqual(self.publish(), held)
        self.assertEqual(self.host.policy(grant=False), held)
        with self.assertRaises(ValueError):
            self.host.policy()
        self.assert_revoked()

    def test_replaced_server_cannot_reuse_history(self):
        for pid, start in ((21, 42), (20, 43)):
            with self.subTest(pid=pid, start=start):
                self.admit()
                self.write(dict(self.data, server=[pid, start],
                                processServer=dict(pid=pid, start=str(start))))
                self.refuse()
