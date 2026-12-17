"""Exercise first-use exclusion across processes, including abrupt writer death."""
from contextlib import closing
import fcntl
import json
import multiprocessing
import os
from pathlib import Path
import signal
import sqlite3
import time
import unittest
from unittest.mock import patch

import agent_capacity_owner as owner
import agent_capacity_supervisor as supervisor
from agent_capacity_initialize import initialize
from test_agent_capacity_initial_provisioning import empty_host


BOUNDARIES = [(operation, phase) for operation in
              ("link envelope", "sync envelope", "link peers", "sync peers")
              for phase in ("before", "after")]


def provision(client, evidence, pipe):
    link, sync = os.link, os.fsync
    directory = client.path.parent.stat()

    def checkpoint(event):
        pipe.send(event)
        pipe.recv()

    def publish(source, destination, **kwargs):
        checkpoint(("link", destination, "before"))
        link(source, destination, **kwargs)
        checkpoint(("link", destination, "after"))

    def flush(fd):
        if not os.path.samestat(directory, os.fstat(fd)):
            return sync(fd)
        checkpoint(("sync", None, "before"))
        sync(fd)
        checkpoint(("sync", None, "after"))

    with patch.object(os, "geteuid", return_value=0), patch.object(os, "link", publish), \
            patch.object(os, "fsync", flush):
        initialize(client, evidence)


class TransactionFence(unittest.TestCase):
    def test_publication_and_claims_excluded_through_final_sync(self):
        uid = os.geteuid()
        for stop in (None, *BOUNDARIES):
            with self.subTest(stop=stop), empty_host("Office-1") as (client, lock, envelope, _):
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
                    with owner.exclusive(directory):
                        owner.revoke(directory, evidence)
                    evidence["mono"] = time.monotonic()
                    self.run_writer(client, evidence, stop)

    def assert_busy(self, path, statement):
        with closing(sqlite3.connect(path, timeout=0)) as db:
            with self.assertRaises(sqlite3.OperationalError) as error:
                db.execute(statement)
            self.assertEqual(error.exception.sqlite_errorcode, sqlite3.SQLITE_BUSY)

    def run_writer(self, client, evidence, stop):
        directory = Path(evidence["publicationDirectory"])
        ledger = Path(evidence["ledger"])
        gate = directory / "agent-capacity.json.sqlite"
        publication = directory / "agent-capacity.json"
        unsafe = publication.read_text()
        self.assertEqual(json.loads(unsafe)["state"], "unsafe")
        claim = ("INSERT INTO agent_admission(thread_id,request_id,peak_bytes,peak_millicores) "
                 "VALUES('t','r',1,1)")
        target = dict(machine=client.machine, boot=evidence["boot"],
                      environmentId=evidence["environmentId"], owner="fixture")
        envelope, peers = client.path, client.host.PEERS
        targets = {"link envelope": envelope, "link peers": peers}
        linked = set()

        # Fork before any locks or SQLite handles are opened. Only the child
        # runs initialize, so probes cannot share its open file descriptions.
        ctx = multiprocessing.get_context("fork")
        parent, child = ctx.Pipe()
        writer = ctx.Process(target=provision, args=(client, evidence, child))
        writer.start()
        child.close()
        try:
            for operation, phase in BOUNDARIES:
                event = operation.split()[0], targets.get(operation), phase
                self.assertTrue(parent.poll(10), event)
                self.assertEqual(parent.recv(), event)
                # Probe first so a missing publisher lock fails here instead
                # of blocking the supervisor on the child's admit.lock.
                with self.assertRaises(BlockingIOError), owner.exclusive(directory):
                    self.fail("publisher entered during first use")
                with self.assertRaises(BlockingIOError):
                    supervisor.publish(client, directory, target, lambda: self.fail("read policy"))
                with client.lock.open() as probe, self.assertRaises(BlockingIOError):
                    fcntl.flock(probe, fcntl.LOCK_EX | fcntl.LOCK_NB)
                self.assert_busy(gate, "SELECT decision FROM authority WHERE id=1")
                self.assert_busy(ledger, claim)
                self.assertEqual(publication.read_text(), unsafe)
                if operation in targets and phase == "after":
                    linked.add(targets[operation])
                if (operation, phase) == stop:
                    writer.kill()
                    break
                parent.send(None)
            writer.join(10)
            self.assertEqual(writer.exitcode, 0 if stop is None else -signal.SIGKILL)
        finally:
            parent.close()
            if writer.is_alive():
                writer.kill()
                writer.join()
            writer.close()

        # A killed process skips context cleanup. The kernel must release all
        # locks, and neither partial nor complete files may authorize work.
        with owner.exclusive(directory), client.lock.open() as probe:
            fcntl.flock(probe, fcntl.LOCK_EX | fcntl.LOCK_NB)
            self.assertEqual(publication.read_text(), unsafe)
            with closing(sqlite3.connect(gate, timeout=0)) as db:
                db.execute("BEGIN EXCLUSIVE")
                self.assertEqual(db.execute("SELECT id, decision FROM authority").fetchall(),
                                 [(1, unsafe)])
            with closing(sqlite3.connect(ledger, timeout=0)) as db:
                self.assertEqual(db.execute("SELECT count(*) FROM agent_admission").fetchone(), (0,))
                db.execute(claim)
                db.rollback()
        self.assertFalse(client.host.POLICY.exists())
        self.assertEqual(envelope.exists(), envelope in linked)
        self.assertEqual(peers.exists(), peers in linked)
        if envelope.exists():
            self.assertEqual(client.current(), dict(machine=client.machine, boot=evidence["boot"],
                                                    released=True))
        if peers.exists():
            self.assertEqual(client.host.peers(), dict(boot=evidence["boot"], bookings={}))
        with self.assertRaises((FileNotFoundError, ValueError, KeyError)):
            client.office.receipt(client.machine)
