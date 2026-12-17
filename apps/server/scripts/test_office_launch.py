"""Run both actual guard stages with isolated controller and exec recorders."""
from contextlib import contextmanager, redirect_stderr
import io
import json
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import Mock, patch

import office_launch as client
import office_launch_broker as broker

GEN = "ab" * 16
SAMPLE = dict(safe=True, generation=GEN, mode="idle", monotonic=101, controllerMono=100,
              kernelLimits=[49, 50], reportedLimits=[49, 50], writer=[123, 456],
              pressure={"cpu.some": 1, "memory.some": 0, "memory.full": 0, "io.full": .2})


class Replaced(Exception):
    pass


class Boundary(unittest.TestCase):
    def attempt(self, phase, changes=None, fail_at=None):
        args = [phase, ".3", "1", "--", "git" if phase == "checkout" else "vitest", "arg"]
        samples = [SAMPLE.copy() for _ in range(5)]
        for i, delta in (changes or {}).items():
            samples[i].update(delta)
        calls = []
        helpers = []

        def helper():
            helpers.append(1)
            if fail_at == len(helpers):
                raise subprocess.CalledProcessError(75, "helper")

        @contextmanager
        def guard(generation):
            self.assertEqual(generation, GEN)
            if fail_at == "broker":
                raise TimeoutError()
            def held():
                if fail_at == "disconnect":
                    raise ValueError("disconnected")
            yield held

        def workload(program, argv):
            calls.append(argv)
            raise Replaced()

        def memcap(path, argv):
            self.assertEqual(path, client.MEMCAP)
            self.assertEqual(argv[1:4], [".3", "1", "--"])
            client.launch(argv[9:], argv[8], {})

        with patch.object(client.socket, "gethostname", return_value="office-1"), \
                patch.object(client, "observe", side_effect=samples), \
                patch.object(client, "helper", helper), patch.object(client, "verify_parent"), \
                patch.object(client, "broker_guard", guard), \
                patch.object(client.os, "execv", memcap), patch.object(client.os, "execvp", workload), \
                redirect_stderr(io.StringIO()) as output:
            try:
                self.assertEqual(client.main(args), 75)
                self.assertEqual(json.loads(output.getvalue().splitlines()[-1])["decision"], "refuse")
            except Replaced:
                self.assertEqual(calls, [args[4:]])
        return calls

    def test_failed_rechecks_then_independent_recovery(self):
        for phase in ("checkout", "setup", "test"):
            for failure in (1, 2, "broker", "disconnect"):
                with self.subTest(phase=phase, failure=failure):
                    self.assertFalse(self.attempt(phase, fail_at=failure))
            self.assertEqual(len(self.attempt(phase)), 1)

    def test_generation_and_pressure_at_every_boundary(self):
        for phase in ("checkout", "setup", "test"):
            for i in range(5):
                for delta in ({"generation": "fe"*16}, {"safe": False}, {"monotonic": 106},
                              {"kernelLimits": [48, 49]}, {"writer": [123, 457]},
                              {"pressure": {**SAMPLE["pressure"], "io.full": 5}}):
                    with self.subTest(phase=phase, stage=i, change=delta):
                        self.assertFalse(self.attempt(phase, {i: delta}))
            self.assertEqual(len(self.attempt(phase)), 1)

    def test_broker_holds_lock_until_client_disconnects(self):
        with tempfile.TemporaryDirectory() as directory:
            d = Mock(STATE=Path(directory))
            path = d.STATE / "admit.lock"
            path.touch()
            sock = Mock()
            with path.open() as contender:
                def disconnect(size):
                    with self.assertRaises(BlockingIOError):
                        broker.fcntl.flock(contender, broker.fcntl.LOCK_EX | broker.fcntl.LOCK_NB)
                    return b""
                sock.recv.side_effect = disconnect
                with patch.object(broker, "authorize", return_value=dict(generation=GEN, deadline=1)):
                    broker.guard(sock, 11, 12, {"launchGeneration": GEN}, d, Mock())
                sock.sendall.assert_called_once()
                broker.fcntl.flock(contender, broker.fcntl.LOCK_EX | broker.fcntl.LOCK_NB)

    def test_final_controller_recheck(self):
        d, c = Mock(), Mock(UID=1)
        report = dict(generation=GEN, protocol=121, mode="idle", pressure=False,
                      unknown=False, pending=False, hold=False, busy=False, active=[],
                      limits=[49, 50], boot="boot", budget=53, mono=100, host={"ts": 1000})
        d.read_json.return_value = report
        d.GUARD = 2
        d.limits.return_value = (49, 50)
        d.ACTIVE.is_file.return_value = True
        d.HOLD.exists.return_value = False
        c.collect.return_value = dict(service={"matched": True}, unknown=False, boot="boot")
        d.sample.return_value = dict(report, dev=10, used=12, protected=2, swap_charge=0)
        d.decide.return_value = ("idle", 50)
        def check():
            return broker.authorize(d, c, 10, 1, GEN)
        with patch.object(broker, "parent_watchdog", return_value=(3, 5)), \
                patch.object(broker.time, "time", return_value=1001), \
                patch.object(broker.time, "monotonic", return_value=101):
            self.assertEqual(check()["generation"], GEN)
            for delta in (dict(pressure=True), dict(busy=True), dict(unknown=True),
                          dict(mono=94), dict(generation="ee"*16), dict(limits=[47, 48])):
                with patch.dict(report, delta), self.assertRaises(ValueError):
                    check()
            with patch.dict(d.sample.return_value, used=48), self.assertRaises(ValueError):
                check()
            with patch.dict(c.collect.return_value["service"], matched=False), self.assertRaises(ValueError):
                check()
            with patch.object(d, "decide", return_value=("unsafe", 0)), self.assertRaises(ValueError):
                check()
            self.assertEqual(check()["generation"], GEN)

    def test_process_exec_requires_a_live_broker(self):
        import socket
        import sys
        import threading
        import time

        # Use the real socket client and exec. Only host readings, helper and
        # parent identity are fixtures. No access to Office state or commands.
        program = """
import sys, office_launch as client
from test_office_launch import SAMPLE, GEN
client.socket.gethostname = lambda: 'office-1'
client.observe = lambda: SAMPLE
client.helper = lambda: None
client.verify_parent = lambda args: None
client.BROKER = sys.argv[1]
sys.exit(client.main(['--reserved', GEN, sys.argv[2], '.3', '1', '--',
    sys.executable, '-B', '-c', 'import sys; open(sys.argv[1], "a").write("x")', sys.argv[3]]))
"""
        with tempfile.TemporaryDirectory() as temp, socket.socket(socket.AF_UNIX) as listener:
            root = Path(temp)
            address = str(root / "broker")
            listener.bind(address)
            listener.listen()
            listener.settimeout(3)
            (root / "admit.lock").touch()
            for phase in ("checkout", "setup", "test"):
                marker = root / phase
                for allowed in (False, True):
                    errors = []

                    def serve():
                        try:
                            with listener.accept()[0] as peer:
                                request = json.loads(peer.recv(256))
                                self.assertEqual(request, {"launchGeneration": GEN})
                                proof = dict(generation=GEN, deadline=time.monotonic() + (.5 if allowed else -1))
                                with patch.object(broker, "authorize", return_value=proof):
                                    broker.guard(peer, 10, 1, request, Mock(STATE=root), Mock())
                        except Exception as error:
                            errors.append(error)

                    thread = threading.Thread(target=serve)
                    thread.start()
                    result = subprocess.run([sys.executable, "-B", "-c", program, address, phase,
                                             str(marker)], cwd=Path(__file__).parent,
                                            capture_output=True, timeout=5)
                    thread.join()
                    self.assertFalse(errors, errors)
                    self.assertEqual(result.returncode, 0 if allowed else 75, result.stderr)
                    self.assertEqual(marker.read_text() if marker.exists() else "", "x" if allowed else "")
