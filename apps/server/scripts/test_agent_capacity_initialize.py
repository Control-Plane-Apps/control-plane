"""Explicit first use on disposable Office roots, with a synthetic offline owner."""
from contextlib import contextmanager
import fcntl
import multiprocessing
import os
import time
import unittest
from unittest.mock import patch

from agent_capacity_initialize import initialize
import agent_capacity_office as office
from test_agent_capacity_initial_provisioning import empty_host


@contextmanager
def offline(machine="Office-1"):
    with empty_host(machine) as (client, lock, envelope, peers):
        lock.parent.mkdir(parents=True)
        lock.touch(mode=0o600)
        envelope.parent.mkdir()
        office.BOOT.write_text("fixture-boot\n")
        yield client, envelope, peers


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


def compete(client, start, outcome):
    with patch.object(client.host, "first_use", lambda: evidence(client), create=True):
        start.wait(timeout=10)
        try:
            outcome.send(initialize(client))
        except (ValueError, FileExistsError):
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
            with self.subTest(machine=machine), offline(machine) as (client, envelope, peers):
                with self.assertRaises((ValueError, AttributeError)):
                    initialize(client)
                with patch.object(client.host, "first_use", create=True,
                                  side_effect=lambda: evidence(client)) as owner:
                    for operation in (client.recover, lambda: client.ensure({}),
                                      lambda: client.issue({}), client.host.outstanding):
                        with self.assertRaises(FileNotFoundError):
                            operation()
                    owner.assert_not_called()
                    self.assertEqual(list(envelope.parent.iterdir()), [])
                    self.assert_inactive(client, initialize(client))
                    self.assertGreaterEqual(owner.call_count, 2)
                    before = [(p.stat().st_ino, p.read_bytes()) for p in (envelope, peers)]
                    with self.assertRaises((ValueError, FileExistsError)):
                        initialize(client)
                    self.assertEqual(before, [(p.stat().st_ino, p.read_bytes())
                                              for p in (envelope, peers)])

    def test_requires_current_authoritative_empty_host(self):
        for field, invalid in (
            ("machine", "Office-2"), ("boot", "old"), ("mono", time.monotonic() - 7),
            ("mono", float("nan")), ("mono", time.monotonic() + 3600),
            ("firstUse", False), ("excluded", False), ("durable", False),
            ("count", 1), ("count", False), ("drained", False), ("drained", 1),
            ("excluded", None),
        ):
            with self.subTest(field=field, invalid=invalid), offline() as (client, envelope, _):
                def invalid_proof():
                    proof = evidence(client)
                    if invalid is None:
                        del proof[field]
                    else:
                        proof[field] = invalid
                    return proof

                with patch.object(client.host, "first_use", invalid_proof, create=True):
                    with self.assertRaises((ValueError, KeyError, TypeError)):
                        initialize(client)
                self.assertEqual(list(envelope.parent.iterdir()), [])

    def test_recent_proof_from_before_this_observation_is_insufficient(self):
        with offline() as (client, envelope, _):
            with client.locked():
                cached = evidence(client)
            with patch.object(client.host, "first_use", lambda: cached, create=True):
                with self.assertRaises(ValueError):
                    initialize(client)
            self.assertEqual(list(envelope.parent.iterdir()), [])

    def test_lost_exclusion_prevents_completion(self):
        with offline() as (client, envelope, peers):
            def recheck():
                return dict(evidence(client), excluded=owner.call_count == 1)

            with patch.object(client.host, "first_use", side_effect=recheck, create=True) as owner:
                with self.assertRaises(ValueError):
                    initialize(client)
                self.assertGreaterEqual(owner.call_count, 2)
                self.assertFalse(peers.exists())
                if envelope.exists():
                    self.assertTrue(client.recover()["released"])

    def test_interruption_between_links_cannot_be_repaired_by_retry(self):
        with offline() as (client, envelope, peers):
            link = os.link

            def interrupt(source, target, **kwargs):
                if target == peers:
                    raise InterruptedError("before peer publication")
                link(source, target, **kwargs)

            with patch.object(client.host, "first_use", lambda: evidence(client), create=True):
                with patch.object(os, "link", interrupt), self.assertRaises(InterruptedError):
                    initialize(client)
                original = envelope.read_bytes()
                with self.assertRaises((ValueError, FileExistsError)):
                    initialize(client)
                self.assertEqual(envelope.read_bytes(), original)
                self.assertEqual(list(envelope.parent.iterdir()), [envelope])

    def test_never_replaces_an_existing_file_even_at_publication(self):
        for index in (0, 1):
            for racing in (False, True):
                with self.subTest(index=index, racing=racing), offline() as (client, envelope, peers):
                    target = (envelope, peers)[index]
                    link = os.link

                    def publish(source, destination, **kwargs):
                        if racing and destination == target:
                            target.write_bytes(b"other owner")
                        link(source, destination, **kwargs)

                    if not racing:
                        target.write_bytes(b"other owner")
                    with patch.object(client.host, "first_use", lambda: evidence(client), create=True), \
                            patch.object(os, "link", publish):
                        with self.assertRaises((ValueError, FileExistsError)):
                            initialize(client)
                    self.assertEqual(target.read_bytes(), b"other owner")
                    if not racing or index == 0:
                        self.assertEqual(list(envelope.parent.iterdir()), [target])

    def test_two_processes_only_one_initializes(self):
        context = multiprocessing.get_context("fork")
        start = context.Barrier(2)
        pipes = [context.Pipe(duplex=False) for _ in range(2)]
        with offline() as (client, _, _):
            processes = [context.Process(target=compete, args=(client, start, sender))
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
