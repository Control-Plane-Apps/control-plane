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
CLEAR = dict(hostAvg10=0, hostAvg60=0, serviceAvg10=0, serviceAvg60=0,
             severe=False, sustained=False, reason="clear")
SPIKE = dict(CLEAR, hostAvg10=18.34, reason="transient")
SAMPLE = dict(safe=True, generation=GEN, mode="idle", monotonic=101, controllerMono=100, ioHistory={"at": 100},
              kernelLimits=[49, 50], reportedLimits=[49, 50], writer=[123, 456],
              ioPressureV1=CLEAR, measuredIo=CLEAR, headroomBytes=8 * client.office.G,
              pressure={"cpu.some": 1, "memory.some": 0, "memory.full": 0})


class Replaced(BaseException):
    pass


class Boundary(unittest.TestCase):
    def attempt(self, phase, changes=None, fail_at=None, host="office-1"):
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
        def guard(generation, history):
            self.assertEqual(generation, GEN)
            if fail_at == "broker":
                raise TimeoutError()
            def held(final):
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

        with patch.object(client.socket, "gethostname", return_value=host), patch.object(client, "preflight"), \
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
                for delta in ({"generation": "fe"*16}, {"safe": False}, {"monotonic": 106}, {"ioHistory": {"at": 95}},
                              {"kernelLimits": [48, 49]}, {"writer": [123, 457]},
                              {"measuredIo": dict(CLEAR, serviceAvg60=8)},
                              {"measuredIo": dict(CLEAR, hostAvg10=25)},
                              {"ioPressureV1": dict(SPIKE, sustained=True)}):
                    with self.subTest(phase=phase, stage=i, change=delta):
                        self.assertFalse(self.attempt(phase, {i: delta}))
            self.assertEqual(len(self.attempt(phase)), 1)

    def test_independent_full_intervals(self):
        host = "some avg10=99 avg60=95\nfull avg10=12.43 avg60=6.03 total=100"
        service = "full avg10=0.24 avg60=0.19 total=3"
        with patch.object(Path, "read_text", side_effect=[host, service]):
            reading = client.office.live_io()
        self.assertEqual(reading, dict(SPIKE, hostAvg10=12.43, hostAvg60=6.03,
                                       serviceAvg10=.24, serviceAvg60=.19))
        for bad in ("some avg10=0 avg60=0", "full avg10=0", "full avg10=nan avg60=0",
                    "full avg10=1 avg10=0 avg60=0", service + "\n" + service):
            with patch.object(Path, "read_text", side_effect=[host, bad]), self.assertRaises((ValueError, KeyError)):
                client.office.io_transient(client.office.live_io())

    def test_brief_spikes_at_launch(self):
        for host in ("office-1", "office-2"):
            for key in ("ioPressureV1", "measuredIo"):
                changes = {i: {key: SPIKE} for i in range(5)}
                self.assertTrue(self.attempt("test", changes, host=host))
                for delta in changes.values():
                    delta["headroomBytes"] = client.office.G // 2
                self.assertFalse(self.attempt("test", changes, host=host))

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
                with patch.object(broker, "verify_destination"), patch.object(broker, "authorize", return_value=dict(generation=GEN, deadline=1)):
                    broker.guard(sock, 11, 12, {"launchGeneration": GEN, "ioHistory": SAMPLE["ioHistory"]}, d, Mock())
                sock.sendall.assert_called_once()
                broker.fcntl.flock(contender, broker.fcntl.LOCK_EX | broker.fcntl.LOCK_NB)

    @contextmanager
    def controller(self, host):
        d, c = Mock(), Mock(UID=1)
        report = dict(generation=GEN, protocol=121, mode="idle", pressure=False,
                      ioPressureV1=CLEAR, ioHistory={"at": 100},
                      unknown=False, pending=False, hold=False, busy=False, active=[],
                      limits=[49, 50], boot="boot", budget=53, mono=100, host={"ts": 1000})
        d.read_json.return_value = report
        d.open_report.return_value = True
        d.GUARD = 2
        d.limits.return_value = (49, 50)
        d.ACTIVE.is_file.return_value = True
        d.HOLD.exists.return_value = False
        c.collect.return_value = dict(service={"matched": True}, unknown=False, boot="boot")
        d.sample.return_value = dict(report, dev=10, used=12, protected=2, swap_charge=0)
        d.decide.return_value = ("idle", 50)
        def check():
            return broker.authorize(d, c, 10, 1, GEN, report["ioHistory"])
        with patch.object(broker.socket, "gethostname", return_value=host), \
                patch.object(broker, "reserve_cpu_locked", return_value=dict(
                millicores=100, deadline=102, expiresAt=1002000)), \
                patch.object(broker, "parent_watchdog", return_value=(3, 5)), \
                patch.object(broker.time, "time_ns", return_value=1001000000000), \
                patch.object(broker.time, "time", return_value=1001), \
                patch.object(broker.time, "monotonic", return_value=101):
            yield report, d, c, check

    def test_restored_history_never_reaches_booking(self):
        for host in ("office-1", "office-2"):
            for stream in ("host", "service"):
                with self.subTest(host=host, stream=stream), self.controller(host) as (report, d, c, _):
                    if host == "office-2":
                        for row in (report, d.sample.return_value):
                            del row["budget"]
                            row["total"] = 32 * client.office.G
                    initial = {"at": 100, stream: 100}
                    report.update(ioHistory=initial, ioPressureV1=dict(CLEAR, reason="transient",
                                                                      **{stream + "Avg10": 18.34}))
                    with patch.dict(report, ioHistory={"at": 100, stream: 99}), self.assertRaises(ValueError):
                        broker.authorize(d, c, 10, 1, GEN, initial)
                    broker.reserve_cpu_locked.assert_not_called()
                    self.assertEqual(broker.authorize(d, c, 10, 1, GEN, initial)["generation"], GEN)
                    broker.reserve_cpu_locked.assert_called_once()

    def test_history_request_schema(self):
        for request in ({"launchGeneration": GEN}, {"launchGeneration": GEN, "ioHistory": {}, "peak": 1}):
            with self.assertRaises(ValueError):
                broker.guard(Mock(), 10, 1, request, Mock(), Mock())
        with self.controller("office-1") as (report, d, c, _):
            for history in (None, {}, {"at": 100, "extra": 1}, {"at": 100, "host": True},
                            {"at": 100, "host": 101}, {"at": 100, "host": float("nan")}):
                with patch.dict(report, ioHistory=history), self.assertRaises(ValueError):
                    broker.authorize(d, c, 10, 1, GEN, history)
            broker.reserve_cpu_locked.assert_not_called()

    def test_history_rejected_before_resampling(self):
        for host in ("office-1", "office-2"):
            with self.subTest(host=host), self.controller(host) as (report, d, _, check):
                report["ioPressureV1"] = SPIKE
                d.open_report.return_value = False
                with self.assertRaises(ValueError):
                    check()
                d.sample.assert_not_called()

    def test_same_generation_history_drift(self):
        for stream in ("host", "service"):
            io = dict(CLEAR, reason="transient", **{stream + "Avg10": 18.34})
            initial = {"at": 100, stream: 99}
            changes = {i: dict(ioPressureV1=io, ioHistory=initial) for i in range(5)}
            self.assertTrue(self.attempt("test", changes))
            for stage in (1, 3, 4):
                for history in ({"at": 100}, {"at": 100, stream: 98}, {"at": 100, stream: None}):
                    with self.subTest(stream=stream, stage=stage, history=history):
                        changed = dict(changes[stage], ioHistory=history)
                        self.assertFalse(self.attempt("test", {**changes, stage: changed}))

    def test_host_memory_evidence(self):
        with self.controller("office-1") as (report, d, _, check):
            for row in (report, d.sample.return_value):
                with patch.dict(row, budget=52), self.assertRaises(ValueError):
                    check()
            for row in (report, d.sample.return_value):
                del row["budget"]
            with self.assertRaises(ValueError):
                check()
        for host in ("office-2", "nickpc"):
            with self.subTest(host=host), self.controller(host) as (report, d, _, check):
                for row in (report, d.sample.return_value):
                    del row["budget"]
                    row["total"] = 32 * client.office.G
                self.assertEqual(check()["generation"], GEN)
                with patch.dict(report, ioPressureV1=SPIKE):
                    self.assertTrue(check()["transientFits"])
                for row in (report, d.sample.return_value):
                    for invalid in (dict(total=31 * client.office.G), dict(total=None), dict(budget=53)):
                        with patch.dict(row, invalid), self.assertRaises(ValueError):
                            check()
                for row in (report, d.sample.return_value):
                    row["total"] = 30 * client.office.G
                with self.assertRaises(ValueError):
                    check()

    def test_final_controller_recheck(self):
        with self.controller("office-1") as (report, d, c, check):
            self.assertEqual(check()["generation"], GEN)
            for row in (report, d.sample.return_value):
                with patch.dict(row, ioPressureV1=SPIKE):
                    # Hard limit 50 less 12 used, 2 guard and 31 charged leaves 5.
                    with patch.dict(d.sample.return_value, protected=31):
                        self.assertTrue(check()["transientFits"])
                    with patch.dict(d.sample.return_value, protected=32), self.assertRaises(ValueError):
                        check()
                with patch.dict(row, pressure=0), self.assertRaises(ValueError):
                    check()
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
client.preflight = lambda expected: None
client.broker.Profile.address = property(lambda self: sys.argv[1])
sys.exit(client.main(['--reserved', GEN, sys.argv[2], '.3', '1', '--',
    sys.executable, '-B', '-c', 'import sys; print(sys.argv[1])', sys.argv[2]]))
"""
        with tempfile.TemporaryDirectory() as temp, socket.socket(socket.AF_UNIX) as listener:
            root = Path(temp)
            address = str(root / "broker")
            listener.bind(address)
            listener.listen()
            listener.settimeout(3)
            (root / "admit.lock").touch()
            for phase in ("checkout", "setup", "test"):
                for outcome in ("expired", "legacy", "approved"):
                    allowed = outcome == "approved"
                    errors = []

                    def serve():
                        try:
                            with listener.accept()[0] as peer:
                                request = json.loads(peer.recv(256))
                                self.assertEqual(request, {"launchGeneration": GEN, "ioHistory": SAMPLE["ioHistory"]})
                                deadline = time.monotonic() + (-1 if outcome == "expired" else .5)
                                proof = dict(generation=GEN, deadline=deadline, expiresAt=time.time_ns() // 1_000_000 + 500)
                                if outcome != "legacy":
                                    proof["millicores"] = 100
                                    proof["transientFits"] = True
                                with patch.object(broker, "verify_destination"), patch.object(broker, "authorize", return_value=proof):
                                    broker.guard(peer, 10, 1, request, Mock(STATE=root), Mock())
                        except Exception as error:
                            errors.append(error)

                    thread = threading.Thread(target=serve)
                    thread.start()
                    result = subprocess.run([sys.executable, "-B", "-c", program, address, phase], cwd=Path(__file__).parent,
                                            capture_output=True, timeout=5)
                    thread.join()
                    self.assertFalse(errors, errors)
                    self.assertEqual(result.returncode, 0 if allowed else 75, result.stderr)
                    self.assertEqual(result.stdout.strip(), phase.encode() if allowed else b"")

    def test_profiles_and_parent_reservation(self):
        for host, machine, key in (("Office-1", "Office-1", "office1"),
                                   ("Office-2", "Office-2", "nickpc"),
                                   ("NICKPC", "Office-2", "nickpc")):
            with self.subTest(host=host), patch.object(client.socket, "gethostname", return_value=host):
                self.assertEqual(len(self.attempt("checkout", host=host)), 1)
                self.assertFalse(self.attempt("setup", {4: {"generation": "ee"*16}}, host=host))
                local = broker.profile()
                self.assertEqual(client.helper_path(local), f"/home/cpagent/.local/bin/{machine.lower()}-capacity")
                self.assertEqual(local.status, Path(f"/run/{key}-memory/status.json"))
                self.assertEqual(local.address, f"/run/{key}-reserve.sock")
                self.assertEqual(local.directory, Path(f"/usr/local/lib/{key}-memory"))
                args = ["test", ".3", "1", "--", "true"]
                command = [b"python3", bytes(local.directory / "memcap"), b".3", b"1", b"--"]
                def text(path):
                    return "1 (test) S 20" if path.name == "stat" else client.SERVICE
                with patch.object(Path, "read_text", text), patch.object(Path, "stat", return_value=Mock(st_uid=1)), \
                        patch.object(Path, "read_bytes", lambda path: b"\0".join(command)):
                    client.verify_parent(args)
                    self.assertEqual(broker.parent_watchdog(10, 1), (20, 322122548))
                    command[1] = (b"/usr/local/lib/nickpc-memory/memcap" if key == "office1"
                                  else b"/usr/local/lib/office1-memory/memcap")
                    with self.assertRaises(ValueError):
                        client.verify_parent(args)
                    with self.assertRaises(ValueError):
                        broker.parent_watchdog(10, 1)
        with patch.object(client.socket, "gethostname", return_value="foreign"), self.assertRaises(ValueError):
            broker.profile()

    def test_broker_rejects_cross_host_before_lock(self):
        for host in ("office-1", "nickpc"):
            with patch.object(client.socket, "gethostname", return_value=host):
                local = broker.profile()
                d = Mock(STATUS=local.status, STATE=Path(f"/var/lib/{local.key}-ci"),
                         ACTIVE=Path(f"/etc/{local.key}-memory/active"),
                         HOLD=Path(f"/run/{local.key}-release-hold"))
                sock = Mock()
                sock.getsockname.return_value = local.address
                with patch.object(broker, "__file__", str(local.directory / "office_launch_broker.py")):
                    broker.verify_destination(sock, d)
                    for field in ("STATE", "STATUS", "ACTIVE", "HOLD"):
                        with patch.object(d, field, Path("/foreign")), self.assertRaises(ValueError):
                            broker.verify_destination(sock, d)
                    sock.getsockname.return_value = "/run/foreign-reserve.sock"
                    with self.assertRaises(ValueError):
                        broker.verify_destination(sock, d)

    def test_read_only_preflight(self):
        import hashlib
        hook = b"".join(line[1:] for line in Path(__file__).with_name("office-121c-launch.patch")
                        .read_bytes().splitlines(keepends=True) if line.startswith(b"+ "))
        for host in ("office-1", "office-2", "nickpc"):
            with patch.object(client.socket, "gethostname", return_value=host):
                local = broker.profile()
                root = local.directory
                other = "Office-1" if local.machine == "Office-2" else "Office-2"
                files = {root / "broker.py": hook, root / "demand.py": b"controller",
                         local.status: b'{"protocol":121,"boot":"fixture"}',
                         root / "node_modules/effect/package.json":
                             b'{"name":"effect","version":"4.0.0-rc.115"}'}
                wrapper = local.address.encode() + b" " + bytes(root / "memcap")
                digest = hashlib.sha256(files[root / "demand.py"]).hexdigest()
                with patch.object(client, "__file__", str(root / "office_launch.py")), \
                        patch.object(client.office, "__file__", str(root / "agent_capacity_office.py")), \
                        patch.object(broker, "__file__", str(root / "office_launch_broker.py")), \
                        patch.dict(client.office.HOSTS, {local.machine: (local.key, "", digest)}), \
                        patch.object(client.office, "BOOT") as boot, \
                        patch.object(client.office, "trusted") as trust, \
                        patch.object(client.office, "read", side_effect=files.__getitem__), \
                        patch.object(Path, "is_file", return_value=True), \
                        patch.object(Path, "read_bytes", return_value=wrapper) as read, \
                        patch.object(client.os, "access", return_value=True), \
                        patch.object(client, "run") as run, patch.object(client, "helper") as helper, \
                        patch.object(client.socket, "socket") as sock, redirect_stderr(io.StringIO()):
                    boot.read_text.return_value = "fixture"
                    def check(machine=local.machine):
                        return client.main(["--preflight", machine])
                    self.assertEqual(check(), 0)
                    trust.assert_any_call(Path(local.address), client.stat.S_ISSOCK)
                    self.assertEqual(check(other), 75)
                    with patch.object(broker, "__file__", "/foreign/office_launch_broker.py"):
                        self.assertEqual(check(), 75)
                    with patch.dict(files, {root / "broker.py": b"stock"}):
                        self.assertEqual(check(), 75)
                    read.return_value = b"foreign"
                    self.assertEqual(check(), 75)
                    read.return_value = wrapper
                    for missing in (Path(local.address), root / "commitments.py", root / "memcap",
                                    root / "agent_capacity_office.py", root / "office_launch_broker.py"):
                        def trusted(path, *args):
                            if path == missing:
                                raise FileNotFoundError()
                        trust.side_effect = trusted
                        self.assertEqual(check(), 75)
                    run.assert_not_called()
                    helper.assert_not_called()
                    sock.assert_not_called()
