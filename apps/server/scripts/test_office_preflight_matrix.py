"""Exercise the launcher's read-only CLI before any controller acquisition."""
from contextlib import ExitStack, redirect_stderr
import hashlib
import io
import json
from pathlib import Path
import shutil
import stat
import tempfile
import time
import unittest
from unittest.mock import patch

import office_launch as client


SOURCE = Path(__file__).resolve().parent
BOOT = "d6715a1c-6176-4747-ac4c-cdc945c75ec1"
EFFECT = Path("node_modules/effect")


class PreflightMatrix(unittest.TestCase):
    def stage(self, stack, host):
        base = Path(stack.enter_context(tempfile.TemporaryDirectory()))
        stack.enter_context(patch.object(client.socket, "gethostname", return_value=host))
        profile = client.broker.profile()
        root = base / (profile.key + "-memory")
        root.mkdir()
        stack.enter_context(patch.object(client.broker.Profile, "directory", root))
        status = root / "status.json"
        stack.enter_context(patch.object(client.broker.Profile, "status", status))
        boot = base / "boot_id"
        boot.write_text(BOOT + "\n")
        stack.enter_context(patch.object(client.office, "BOOT", boot))

        for module in (client, client.office, client.broker):
            path = root / Path(module.__file__).name
            shutil.copyfile(module.__file__, path)
            stack.enter_context(patch.object(module, "__file__", str(path)))
        for name in ("agent_capacity_owner.py", "agent_capacity_processes.py",
                     "publish-agent-capacity.ts", "agent-demand.ts"):
            shutil.copyfile(SOURCE / name, root / name)
        package = root / EFFECT
        (package / "dist").mkdir(parents=True)
        (package / "package.json").write_text(json.dumps(
            dict(name="effect", version="4.0.0-rc.115")))
        for name in ("Clock", "Effect", "Schema"):
            (package / "dist" / (name + ".js")).touch()

        for name in ("commitments.py", "memcap", "agent_capacity_scheduler.py", "agent_capacity_hooks.py"):
            (root / name).touch()
        demand = root / "demand.py"
        demand.write_bytes(b"fixture")
        key, drive, _ = client.office.HOSTS[profile.machine]
        digest = hashlib.sha256(demand.read_bytes()).hexdigest()
        stack.enter_context(patch.dict(client.office.HOSTS, {profile.machine: (key, drive, digest)}))
        hook = (SOURCE / "office-121c-launch.patch").read_bytes().splitlines(keepends=True)
        (root / "broker.py").write_bytes(b"".join(line[1:] for line in hook if line.startswith(b"+ ")))
        wrapper = base / "memcap"
        wrapper.write_bytes(profile.address.encode() + b" " + bytes(root / "memcap"))
        helper = base / "capacity"
        helper.touch()
        for path in (wrapper, helper):
            path.chmod(0o700)
        stack.enter_context(patch.object(client, "MEMCAP", str(wrapper)))
        stack.enter_context(patch.object(client, "helper_path", return_value=str(helper)))

        # Substitute only host-owned metadata. Package reads and missing files
        # still go through the filesystem, including the opened-file check.
        def trusted(path, kind=stat.S_ISREG):
            if path == Path(profile.address):
                self.assertIs(kind, stat.S_ISSOCK)
                return
            if path in (Path(f"/var/lib/{key}-ci/admit.lock"), Path(f"/etc/{key}-memory/active")):
                return
            self.assertTrue(path.is_relative_to(base), path)
            info = path.lstat()
            self.assertTrue(kind(info.st_mode), path)
            return info

        stack.enter_context(patch.object(client.office, "trusted", trusted))
        for module, name in ((client, "helper"), (client, "run"), (client.socket, "socket"),
                             (client.subprocess, "run"), (client.os, "execv")):
            forbidden = stack.enter_context(patch.object(module, name))
            stack.callback(forbidden.assert_not_called)
        return root, status, profile.machine

    def test_controller_and_owner_readiness(self):
        for host in ("office-1", "office-2", "nickpc"):
            with self.subTest(host=host), ExitStack() as stack:
                root, status, machine = self.stage(stack, host)

                def check(expected, **changes):
                    report = dict(protocol=121, boot=BOOT, generation="ab" * 16, mode="idle",
                                  mono=time.monotonic(), limits=[49, 50], writer=[123, 456],
                                  hold=False, pending=False, pressure=False, unknown=False,
                                  busy=False, active=[])
                    status.write_text(json.dumps({**report, **changes}))
                    with redirect_stderr(io.StringIO()) as output:
                        result = client.main(["--preflight", machine])
                    self.assertEqual(result, expected, output.getvalue())
                    if expected == 75:
                        self.assertEqual(json.loads(output.getvalue())["decision"], "refuse")

                check(0)
                for changes in (dict(boot="f063b254-630b-4b7a-bcf8-59f20dfc5ac0"), dict(protocol=122)):
                    with self.subTest(**changes):
                        check(75, **changes)
                for missing in ("agent_capacity_scheduler.py", "agent_capacity_hooks.py",
                                "agent_capacity_owner.py", "agent_capacity_processes.py",
                                "publish-agent-capacity.ts", "agent-demand.ts",
                                EFFECT / "package.json", EFFECT / "dist/Schema.js"):
                    with self.subTest(missing=str(missing)):
                        path = root / missing
                        parked = path.rename(root / "parked")
                        try:
                            check(75)
                        finally:
                            parked.rename(path)
                metadata = root / EFFECT / "package.json"
                original = metadata.read_bytes()
                with self.subTest(effect="wrong version"):
                    metadata.write_text(json.dumps(dict(name="effect", version="4.0.0-rc.114")))
                    try:
                        check(75)
                    finally:
                        metadata.write_bytes(original)
                check(0)


if __name__ == "__main__":
    unittest.main()
