"""Explicit first use on disposable Office roots, with a synthetic offline owner."""
from contextlib import closing, contextmanager
import fcntl
import multiprocessing
import os
from pathlib import Path
import sqlite3
import time
import unittest
from unittest.mock import patch

from agent_capacity_initialize import initialize
import agent_capacity_office as office
import agent_capacity_owner as owner_module
from test_agent_capacity_initial_provisioning import empty_host


@contextmanager
def offline(machine="Office-1", as_root=True):
    uid = os.geteuid()
    with empty_host(machine) as (client, lock, envelope, peers):
        lock.parent.mkdir(parents=True)
        lock.touch(mode=0o600)
        envelope.parent.mkdir()
        client.office.BOOT.write_text("fixture-boot")
        root = Path.cwd()
        directory = root / "publisher"
        directory.mkdir(mode=0o700)
        ledger = root / "ledger.sqlite"
        with closing(sqlite3.connect(ledger)) as db:
            db.execute("""CREATE TABLE agent_admission(
                thread_id TEXT PRIMARY KEY, request_id TEXT NOT NULL,
                peak_bytes INTEGER NOT NULL, peak_millicores INTEGER NOT NULL,
                running INTEGER NOT NULL DEFAULT 0)""")
        ledger.chmod(0o600)
        meta = ledger.stat()
        evidence = dict(machine=client.machine, boot="fixture-boot", environmentId="env",
                        publicationDirectory=str(directory), ledger=str(ledger),
                        ledgerIdentity=[meta.st_dev, meta.st_ino], supervised=True,
                        firstUse=True, processRoots=[], peerRoots=[], drained=True)

        # Map absolute fixture paths back under empty_host. The parent
        # uses its actual uid for the publisher's fd ownership checks.
        relative_stat = Path.lstat

        def metadata(path):
            if path in root.parents:
                return relative_stat(Path("."))
            return relative_stat(path.relative_to(root) if path.is_absolute() else path)

        with patch.object(Path, "lstat", metadata), patch.object(os, "geteuid", return_value=uid), \
                patch.object(client.host, "POLICY", root / "policy.json"):
            with owner_module.exclusive(directory):
                owner_module.revoke(directory, evidence)
            evidence["mono"] = time.monotonic()
            with patch.object(os, "geteuid", return_value=0 if as_root else uid):
                yield client, envelope, peers, evidence


@contextmanager
def proof_source(observe):
    yield observe


def evidence(client):
    # A second open of the same inode must conflict with the initializer.
    with client.lock.open() as probe:
        try:
            fcntl.flock(probe, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            pass
        else:
            raise AssertionError("first-use proof requested outside admit.lock")
    return dict(machine=client.machine, boot="fixture-boot", mono=time.monotonic(),
                firstUse=True, excluded=True, durable=True, count=0, drained=True)


def compete(client, data, start, outcome):
    start.wait(timeout=10)
    try:
        outcome.send(initialize(client, data))
    except (ValueError, FileExistsError, BlockingIOError):
        outcome.send("refused")


class Initialize(unittest.TestCase):
    def assert_inactive(self, client, result):
        released = dict(machine=client.machine, boot="fixture-boot", released=True)
        self.assertEqual(result, released)
        self.assertEqual(client.recover(), released)
        self.assertEqual(client.host.peers(), dict(boot="fixture-boot", bookings={}))
        self.assertEqual(client.host.outstanding(), {})
        with self.assertRaises((ValueError, KeyError)):
            office.receipt(client.machine)

    def test_only_explicit_first_use_creates_inactive_pair(self):
        for machine in office.HOSTS:
            with self.subTest(machine=machine), offline(machine) as (client, envelope, peers, data):
                with self.assertRaises((ValueError, AttributeError)):
                    initialize(client)
                with patch.object(client.host, "first_use",
                                  wraps=client.host.first_use) as owner:
                    for operation in (client.recover, lambda: client.ensure({}),
                                      lambda: client.issue({}), client.host.outstanding):
                        with self.assertRaises(FileNotFoundError):
                            operation()
                    owner.assert_not_called()
                    self.assertEqual(list(envelope.parent.iterdir()), [])
                    self.assert_inactive(client, initialize(client, data))
                    owner.assert_called_once()
                    before = [(p.stat().st_ino, p.read_bytes()) for p in (envelope, peers)]
                    with self.assertRaises((ValueError, FileExistsError)):
                        initialize(client, data)
                    self.assertEqual(before, [(p.stat().st_ino, p.read_bytes())
                                              for p in (envelope, peers)])

    def test_offline_proof_and_authority_must_be_independent_and_complete(self):
        with offline() as (client, envelope, peers, data):
            for key in data:
                with self.subTest(missing=key), self.assertRaises((KeyError, ValueError)):
                    initialize(client, {k: v for k, v in data.items() if k != key})
            for change in (dict(machine="Office-2"), dict(environmentId="foreign"),
                           dict(boot="old"), dict(mono=time.monotonic() - 7),
                           dict(firstUse=False), dict(drained=False), dict(supervised=False),
                           dict(processRoots=[1]), dict(peerRoots=[1]), dict(ledgerIdentity=[0, 0])):
                with self.subTest(change=change), self.assertRaises(ValueError):
                    initialize(client, dict(data, **change))
            with closing(sqlite3.connect(data["ledger"])) as db:
                db.execute("INSERT INTO agent_admission VALUES ('t','r',1,1,0)")
                with self.assertRaises(sqlite3.OperationalError):
                    initialize(client, data)
                db.commit()
                with self.assertRaises(ValueError):
                    initialize(client, data)
            self.assertFalse(envelope.exists())
            self.assertFalse(peers.exists())

    def test_missing_authority_is_never_created_and_policy_is_never_reused(self):
        for name in (".agent-capacity.lock", "agent-capacity.json", "agent-capacity.json.sqlite",
                     "ledger", "policy"):
            with self.subTest(name=name), offline() as (client, envelope, peers, data):
                if name == "policy":
                    path = client.host.POLICY
                    path.write_bytes(b"existing")
                else:
                    path = (Path(data["ledger"]) if name == "ledger" else
                            Path(data["publicationDirectory"]) / name)
                    path.unlink()
                with self.assertRaises((FileNotFoundError, FileExistsError)):
                    initialize(client, data)
                self.assertFalse(envelope.exists())
                self.assertFalse(peers.exists())
                if name == "policy":
                    self.assertEqual(path.read_bytes(), b"existing")
                else:
                    self.assertFalse(path.exists())

    def test_requires_current_authoritative_empty_host(self):
        for field, invalid in (
            ("machine", "Office-2"), ("boot", "old"), ("mono", time.monotonic() - 7),
            ("mono", float("nan")), ("mono", time.monotonic() + 3600),
            ("firstUse", False), ("excluded", False), ("durable", False),
            ("count", 1), ("count", False), ("drained", False), ("drained", 1),
            ("excluded", None),
        ):
            with self.subTest(field=field, invalid=invalid), offline() as (client, envelope, _, data):
                def invalid_proof():
                    proof = evidence(client)
                    if invalid is None:
                        del proof[field]
                    else:
                        proof[field] = invalid
                    return proof

                with patch.object(client.host, "first_use", lambda _: proof_source(invalid_proof)):
                    with self.assertRaises((ValueError, KeyError, TypeError)):
                        initialize(client, data)
                self.assertEqual(list(envelope.parent.iterdir()), [])

    def test_recent_proof_from_before_this_observation_is_insufficient(self):
        with offline() as (client, envelope, _, data):
            with client.locked():
                cached = evidence(client)
            with patch.object(client.host, "first_use", lambda _: proof_source(lambda: cached)):
                with self.assertRaises(ValueError):
                    initialize(client, data)
            self.assertEqual(list(envelope.parent.iterdir()), [])

    def test_lost_exclusion_prevents_completion(self):
        with offline() as (client, envelope, peers, data):
            calls = 0

            def recheck():
                nonlocal calls
                calls += 1
                return dict(evidence(client), excluded=calls == 1)

            with patch.object(client.host, "first_use", lambda _: proof_source(recheck)):
                with self.assertRaises(ValueError):
                    initialize(client, data)
                self.assertGreaterEqual(calls, 2)
                self.assertFalse(peers.exists())
                if envelope.exists():
                    self.assertTrue(client.recover()["released"])

    def test_interruption_between_links_cannot_be_repaired_by_retry(self):
        with offline() as (client, envelope, peers, data):
            link = os.link

            def interrupt(source, target, **kwargs):
                if target == peers:
                    raise InterruptedError("before peer publication")
                link(source, target, **kwargs)

            with patch.object(os, "link", interrupt), self.assertRaises(InterruptedError):
                initialize(client, data)
            original = envelope.read_bytes()
            with self.assertRaises((ValueError, FileExistsError)):
                initialize(client, data)
            self.assertEqual(envelope.read_bytes(), original)
            self.assertEqual(list(envelope.parent.iterdir()), [envelope])

    def test_never_replaces_an_existing_file_even_at_publication(self):
        for index in (0, 1):
            for racing in (False, True):
                with self.subTest(index=index, racing=racing), offline() as (client, envelope, peers, data):
                    target = (envelope, peers)[index]
                    link = os.link

                    def publish(source, destination, **kwargs):
                        if racing and destination == target:
                            target.write_bytes(b"other owner")
                        link(source, destination, **kwargs)

                    if not racing:
                        target.write_bytes(b"other owner")
                    with patch.object(os, "link", publish):
                        with self.assertRaises((ValueError, FileExistsError)):
                            initialize(client, data)
                    self.assertEqual(target.read_bytes(), b"other owner")
                    if not racing or index == 0:
                        self.assertEqual(list(envelope.parent.iterdir()), [target])

    def test_two_processes_only_one_initializes(self):
        context = multiprocessing.get_context("fork")
        start = context.Barrier(2)
        pipes = [context.Pipe(duplex=False) for _ in range(2)]
        with offline() as (client, _, _, data):
            processes = [context.Process(target=compete, args=(client, data, start, sender))
                         for _, sender in pipes]
            try:
                for process in processes:
                    process.start()
                for process in processes:
                    process.join(timeout=15)
                    self.assertEqual(process.exitcode, 0)
                self.assertTrue(all(receiver.poll() for receiver, _ in pipes))
                results = [receiver.recv() for receiver, _ in pipes]
                self.assertEqual(results.count("refused"), 1)
                results.remove("refused")
                self.assert_inactive(client, results[0])
            finally:
                for process in processes:
                    if process.is_alive():
                        process.terminate()
                        process.join()
                for receiver, sender in pipes:
                    receiver.close()
                    sender.close()
