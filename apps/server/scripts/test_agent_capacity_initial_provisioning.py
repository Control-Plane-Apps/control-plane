"""An empty Office host must not infer an inactive debit or an empty peer set."""
from contextlib import chdir, contextmanager
import os
from pathlib import Path
import stat
import tempfile
import unittest
from unittest.mock import patch

import agent_capacity_office as office
import agent_capacity_scheduler as scheduler


@contextmanager
def empty_host(machine):
    lock, envelope = (path.relative_to("/") for path in scheduler.paths(machine))
    peers = Path("run") / (office.HOSTS[machine][0] + "-agent-peers.json")
    with tempfile.TemporaryDirectory() as root, chdir(root), patch.object(
            office.socket, "gethostname", return_value=machine):
        import agent_capacity_hooks as hooks

        # Map the disposable filesystem's owner to root. Keep actual file types,
        # permissions, device and inode checks, including for the real lock.
        lstat = Path.lstat

        def metadata(path):
            if path.is_absolute() or ".." in path.parts:
                raise AssertionError(path)
            fields = list(lstat(path))
            fields[stat.ST_UID] = 0
            return os.stat_result(fields)

        with patch.object(Path, "lstat", metadata), patch.object(os, "geteuid", return_value=0), \
                patch.object(scheduler, "paths", return_value=(lock, envelope)), \
                patch.object(office, "receipt_path", return_value=envelope), \
                patch.object(office, "BOOT", Path("boot")), patch.object(hooks, "PEERS", peers):
            yield scheduler.Scheduler(office, machine, hooks), lock, envelope, peers


class InitialProvisioning(unittest.TestCase):
    def test_no_implicit_bootstrap(self):
        for machine in office.HOSTS:
            with self.subTest(machine=machine), empty_host(machine) as (client, lock, envelope, peers):
                with self.assertRaises(FileNotFoundError) as missing:
                    client.ensure({})
                self.assertEqual(missing.exception.filename, str(lock.parent))
                self.assertEqual(list(Path(".").iterdir()), [])

                lock.parent.mkdir(parents=True)
                lock.touch()
                envelope.parent.mkdir()
                for path, operation in ((envelope, lambda: client.ensure({})),
                                        (envelope, lambda: client.issue({})),
                                        (peers, lambda: client.host.outstanding(prune=True))):
                    with self.assertRaises(FileNotFoundError) as missing:
                        operation()
                    self.assertEqual(missing.exception.filename, str(path))
                    self.assertEqual(list(envelope.parent.iterdir()), [])

    def test_untrusted_inputs_are_never_repaired(self):
        for machine in office.HOSTS:
            with self.subTest(machine=machine), empty_host(machine) as (client, lock, envelope, peers):
                lock.parent.mkdir(parents=True)
                lock.touch()
                envelope.parent.mkdir()
                for path, operation in ((lock, lambda: client.ensure({})),
                                        (envelope, lambda: client.issue({})),
                                        (peers, lambda: client.host.outstanding(prune=True))):
                    path.write_bytes(b"incomplete")
                    path.chmod(0o666)
                    with self.assertRaisesRegex(ValueError, "untrusted " + path.name):
                        operation()
                    self.assertEqual(path.read_bytes(), b"incomplete")
                    path.chmod(0o600)
