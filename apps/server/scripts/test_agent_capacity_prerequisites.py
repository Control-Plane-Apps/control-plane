"""Disposable Office owner layout. No installed controllers or host probes."""
import contextlib
import io
import json
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest
from unittest.mock import patch

import agent_capacity_owner as owner
import test_agent_capacity_owner as fixture
import test_agent_capacity_office as controller


class OfficePackage(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.source = Path(owner.__file__).resolve().parent
        self.node = Path(shutil.which("node")).resolve()

    def stage(self, key):
        directory = self.root / "usr/local/lib" / (key + "-memory")
        directory.mkdir(parents=True)
        for name in ("agent_capacity_owner.py", "agent_capacity_office.py",
                     "agent_capacity_processes.py", "publish-agent-capacity.ts", "agent-demand.ts"):
            shutil.copyfile(self.source / name, directory / name)
        effect = directory / "node_modules/effect"
        effect.mkdir(parents=True)
        dependency = self.source.parent / "node_modules/effect"
        shutil.copyfile(dependency / "package.json", effect / "package.json")
        # Only the fixture shares immutable JS with the workspace.
        (effect / "dist").symlink_to((dependency / "dist").resolve(), target_is_directory=True)
        return directory

    def test_controller_modules_required_under_lock(self):
        for machine, key in (("Office-1", "office1"), ("Office-2", "nickpc")):
            for missing in ("demand", "commitments"):
                with self.subTest(machine=machine, missing=missing), contextlib.ExitStack() as stack:
                    sample = controller.Fixture()
                    stack.callback(sample.doCleanups)
                    sample.setUp()
                    if machine == "Office-2":
                        sample.second_host_sharing()
                    calls = []

                    def load(profile, name, *args):
                        sample.lock.assert_called_once()
                        self.assertEqual(profile, key)
                        calls.append(name)
                        if name == missing:
                            raise FileNotFoundError(name)
                        return sample.d

                    with patch.object(controller.office, "installed", load):
                        sample.denied()
                    self.assertEqual(calls[-1], missing)

    def test_missing_evaluator_revokes_previous_offer(self):
        for machine, key in (("Office-1", "office1"), ("Office-2", "nickpc")):
            directory = self.stage(key)
            evaluate = owner.evaluate
            def lose_dependency(node, target, snapshot):
                (directory / "agent-demand.ts").unlink()
                return evaluate(node, target, snapshot)

            replace = owner.replace
            decisions = []
            def record(state, decision):
                offer = state / "agent-capacity.json"
                offer.write_text('{"state":"admit"}')
                replace(state, decision)
                decisions.append(json.loads(offer.read_text())["state"])

            with self.subTest(machine=machine), patch.object(
                    owner, "__file__", str(directory / "agent_capacity_owner.py")), patch.object(
                    owner, "evaluate", lose_dependency), patch.object(owner, "replace", record):
                with self.assertRaises(subprocess.CalledProcessError):
                    fixture.integrated(machine, str(self.node))
                self.assertEqual(decisions, ["unsafe"])

    def test_office_layout(self):
        for machine, key in (("Office-1", "office1"), ("Office-2", "nickpc")):
            directory = self.stage(key)
            with self.subTest(machine=machine), patch.object(
                    owner, "__file__", str(directory / "agent_capacity_owner.py")):
                office = owner.sibling("agent_capacity_office")
                # Temporary files are user-owned. Exercise real file presence
                # separately from the production root ownership checks.
                with patch.object(office, "trusted", lambda path: path.stat()):
                    office.check_evaluator(self.node)
                    result = io.StringIO()
                    with contextlib.redirect_stdout(result):
                        fixture.integrated(machine, str(self.node))
                    self.assertEqual(json.loads(result.getvalue())["state"], "admit")
                    for name in ("publish-agent-capacity.ts", "agent-demand.ts",
                                 "node_modules/effect/package.json", "node_modules/effect/dist"):
                        path = directory / name
                        parked = path.rename(directory / "missing")
                        try:
                            with self.subTest(missing=name), self.assertRaises(FileNotFoundError):
                                office.check_evaluator(self.node)
                        finally:
                            parked.rename(path)
                    with self.assertRaises(FileNotFoundError):
                        office.check_evaluator(directory / "missing-node")


if __name__ == "__main__":
    unittest.main()
