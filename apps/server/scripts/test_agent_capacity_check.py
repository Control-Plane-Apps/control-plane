"""No real hardware, providers, sockets, or host helpers in this suite."""
from contextlib import ExitStack
import json
import sys
from types import SimpleNamespace
import time
import unittest
import agent_capacity_office as office
from unittest.mock import patch
import agent_capacity_check as check
import office_launch
import office_allocator


class DirectCheck(unittest.TestCase):
    def test_cold_and_role(self):
        for host in ("Office-1", "Office-2", "Mac16,1", "Mac14,3"):
            with patch.object(check.sys, "platform", "linux"), patch.object(
                    office_allocator, "inspect", return_value=(host, "boot", 1 << 30, 500, 2000, {}, "issuer")):
                result = check.decide({"environmentId": "local"})
                self.assertEqual(result["execution"]["worker"], host != "Mac14,3")
                self.assertEqual(result["available"], {"bytes": 1 << 30, "millicores": 500})
                self.assertLess(result["sampledAt"], result["expiresAt"])
                self.assertNotIn("projects", result)

    def test_no_positive_offer_on_failure(self):
        for memory, cpu in ((0, 500), (1, 0), (1, -500), (-1, 500)):
            with patch.object(check.sys, "platform", "linux"), patch.object(
                    office_allocator, "inspect", return_value=("Office-1", "boot", memory, cpu, 500, {}, "issuer")):
                result = check.decide({"environmentId": "local"})
                self.assertEqual(result["state"], "unsafe")
                self.assertEqual(min(result["available"].values()), 0)
        for patch_values in ((1, 500, -1), (0, 0, -1)):
            with patch.object(check.sys, "platform", "linux"), patch.object(
                    office_allocator, "inspect", return_value=("Office-1", "boot", *patch_values, {}, "issuer")):
                with self.assertRaises(ValueError):
                    check.decide({"environmentId": "local"})

    def test_only_inspections_can_observe_zero_idle_cpu(self):
        start = (0, {0: (0, 0)}, {0}, [], (0, 0))
        end = (.2, {0: (100, 0)}, {0}, [], (0, 0))
        with self.assertRaisesRegex(ValueError, "no idle CPU"):
            office.idle_cpu(start, end)
        self.assertEqual(office.idle_cpu(start, end, allow_zero=True), 0)
        with self.assertRaisesRegex(ValueError, "unstable CPU or swap"):
            office.idle_cpu(start, (*end[:4], (1, 0)), allow_zero=True)

    def test_stock_launch_rechecks_and_never_skips_wrapper(self):
        args = ["setup", "Office-1", str(1 << 30), "500", "--", "/bin/tool", "two words"]
        with patch.dict(check.os.environ), patch.object(office_allocator, "policy"), patch.object(office_launch.broker, "profile"), patch.object(check, "linux_room") as gate, patch.object(check.os, "execv") as execute:
            for host, memory, cpu, ttl in (("Office-2", 1 << 30, 500, 500),
                                           ("Office-1", 1, 500, 500),
                                           ("Office-1", 1 << 30, 499, 500),
                                           ("Office-1", 1 << 30, 500, 0)):
                gate.return_value = (host, "boot", memory, cpu, ttl)
                with self.assertRaises(ValueError):
                    check.launch_stock(args)
            execute.assert_not_called()
            gate.return_value = ("Office-1", "boot", 1 << 30, 500, 500)
            check.launch_stock(args)
            execute.assert_called_once_with(office_launch.MEMCAP, [
                office_launch.MEMCAP, "1.0", "30", "--", "/bin/tool", "two words"])


class Stock121(unittest.TestCase):
    def test_only_read_only_publication_changes_resample(self):
        with patch.object(office_allocator, "inspect") as inspect, patch.object(check.time, "sleep"):
            inspect.side_effect = [check.PublicationChanged(), "fresh"]
            self.assertEqual(check.inspect_room({}), "fresh")
            self.assertEqual(inspect.call_count, 2)
            for failure in (ValueError("hold"), OSError("helper unavailable")):
                inspect.reset_mock()
                inspect.side_effect = failure
                with self.assertRaises(type(failure)):
                    check.inspect_room({})
                inspect.assert_called_once()
            inspect.side_effect = check.PublicationChanged()
            with patch.object(check.time, "monotonic", side_effect=[1, 4]):
                with self.assertRaises(check.PublicationChanged):
                    check.inspect_room({})

    def test_pin_authority_across_samples(self):
        def read(request, observe):
            return observe(records={})

        def sample(records, pin, dispatch):
            pin(next(ids))
            raise check.PublicationChanged()

        ids = iter(["original", "changed"])
        with patch.object(office_allocator, "inspect", side_effect=read), patch.object(
                check, "linux_room", side_effect=sample), patch.object(check.time, "sleep"):
            with self.assertRaisesRegex(ValueError, "authority changed"):
                check.inspect_room({})


    def check_office1_fading_stall(self, report, host, io):
        # Office-1 demand.py (6d973a3e0311) exposes contention() without a
        # phase argument. With idle CPU its full-I/O predicate is sufficient
        # to park all starts, even given ample MemAvailable and no active CI.
        def stock_contention():
            return (max(io["hostAvg10"], io["serviceAvg10"]) >= 25 or
                    max(io["hostAvg60"], io["serviceAvg60"]) >= 5)

        available = 101 * check.G // 2
        dispatch = {"phase": "dispatch"}
        with ExitStack() as stack:
            stack.enter_context(patch.dict(io, hostAvg10=0.00, serviceAvg10=0.00,
                                          hostAvg60=5.55, serviceAvg60=5.55, reason="clear"))
            stack.enter_context(patch.dict(report, available=available, active=[], ci_growth=0))
            stack.enter_context(patch.object(check, "memory_available", return_value=available))
            demand = SimpleNamespace(contention=stock_contention)
            stack.enter_context(patch.dict(sys.modules, demand=demand))
            self.assertTrue(demand.contention())
            with patch.dict(report, mode="unsafe", cap=0, pressure=True, contentionOnly=True):
                self.assertEqual(check.inspect_room(dispatch)[2:4], (0, 0))

            at = report["mono"]
            prior = office.io_recovery(dict(io, hostAvg60=5.74, serviceAvg60=5.74), at - 2)
            recovered = office.io_recovery(io, at, prior)
            self.assertEqual(recovered["mode"], "dispatch")
            report["ioRecovery"] = recovered
            with self.assertRaisesRegex(ValueError, "live CPU or I/O pressure"):
                check.inspect_room(dispatch)

            # A coordinated controller update must publish positive room AND
            # corroborate recovery at the live gate. A receipt alone never wins.
            demand.contention = lambda: recovered["mode"] == "defer"
            self.assertEqual(check.inspect_room(dispatch)[:4], ("Office-1", "synthetic", 5*check.G, 750))
            for phase in ("checkout", "setup", "build", "test", "install"):
                with self.subTest(phase=phase), self.assertRaisesRegex(ValueError, "restricted"):
                    check.inspect_room({"phase": phase})
            for obj, changes in ((report, dict(hold=True)), (report, dict(pending=True)),
                                 (report, dict(active=["ci"])), (report, dict(ci_growth=check.G)),
                                 (report, dict(mono=at-7)), (host, dict(game=1)),
                                 (host, dict(ts=time.time()-19)), (io, dict(serviceAvg60=8)),
                                 (io, dict(hostAvg10=3)), (io, dict(hostAvg60=5.6))):
                with self.subTest(changes=changes), patch.dict(obj, changes), self.assertRaises(ValueError):
                    check.inspect_room(dispatch)
            flat = office.io_recovery(io, at, office.io_recovery(io, at - 2))
            with patch.dict(report, ioRecovery=flat), self.assertRaisesRegex(ValueError, "restricted"):
                check.inspect_room(dispatch)

    def test_actual_stock_schema_and_live_gates(self):
        for machine, key, volume, total in (("Office-1","office1","C",55), ("Office-2","nickpc","D",32)):
            with self.subTest(machine=machine), ExitStack() as stack:
                G = check.G
                boot = "synthetic"
                host = dict(ts=time.time(), boot=boot, game=0, disk=25*G)
                if machine == "Office-1":
                    host.update(host=machine, volume=volume, account="n", physical=64*G,
                                running=True, filesystem="NTFS")
                inv = dict(ts=time.time(), boot=boot, unknown=False, scopes=0,
                           growth=G, direct=dict(growth=G, count=1, peak=G, anon=0, untracked=0),
                           service=dict(growth=G, count=1, peak=G, anon=0, untracked=0))
                report = dict(protocol=121, generation="a"*32, writer=[1,42], mono=time.monotonic(),
                              boot=boot, host=host, available=20*G, total=total*G, dev=4*G,
                              swap=4*G, swap_charge=0, unknown=False, pressure=False,
                              mode="idle", active=[], pending=False, hold=False, busy=False,
                              ci_growth=0, used=4*G, direct=1, scopes=0, external=G, protected=G,
                              limits=[10*G,12*G], cap=(20 if total == 55 else 14)*G)
                if total == 55:
                    report["budget"] = total*G
                records = {f"/run/{key}-memory/status.json":report,
                           f"/run/{key}-host.json":host, f"/run/{key}-other.json":inv}
                def mock(obj, name, **opts):
                    return stack.enter_context(patch.object(obj, name, **opts))
                mock(office_launch.broker.socket, "gethostname", return_value=machine.lower())
                mock(check, "stock_access")
                mock(office, "read", side_effect=lambda path: json.dumps(records[str(path)]))
                mock(office, "BOOT").read_text.return_value = boot
                mock(check, "current_server", return_value=(2,17))
                mock(check, "writer_birth", return_value=42)
                mock(check.os.path, "lexists", return_value=False)
                mock(check, "stock_limits", return_value=(4*G,[10*G,12*G]))
                mock(check, "memory_available", return_value=20*G)
                mock(check.time, "sleep")
                helper = mock(office_launch, "helper")
                mock(office_launch,"pressure",return_value={"cpu.some":1,"memory.some":0,"memory.full":0})
                io = dict(hostAvg10=0, serviceAvg10=0, hostAvg60=0, serviceAvg60=0,
                          severe=False, sustained=False, reason="clear")
                mock(office,"live_io",return_value=io)
                ticks = iter(range(200))
                def sample(_server):
                    tick = next(ticks)
                    return (tick/4, {0:(100*tick,75*tick)}, {0}, [], (0,0))
                mock(office,"counters",side_effect=sample)
                self.assertEqual(check.linux_room()[:4], (machine,boot,5*G,750))
                helper.assert_called_once()
                io.update(hostAvg10=18, reason="transient")
                with self.assertRaises(ValueError):
                    check.linux_room()
                for flags in (dict(pressureWindows=True, contentionOnly=True),
                              dict(pressureWindows=True, contentionOnly=0),
                              dict(pressureWindows=True), dict(contentionOnly=True)):
                    with self.subTest(flags=flags), patch.dict(report, flags), self.assertRaisesRegex(
                            ValueError, "inconsistent pressure flags"):
                        check.validate_stock(office_launch.broker.profile(), report, host, inv)
                report.update(pressureWindows=True, contentionOnly=False)
                with patch.dict(sys.modules, demand=SimpleNamespace(contention=lambda: False)):
                    self.assertEqual(check.linux_room()[:4], (machine,boot,5*G,750))
                with patch.dict(sys.modules, demand=SimpleNamespace(contention=lambda: True)), self.assertRaises(ValueError):
                    check.linux_room()
                # A later clear reading cannot erase sustained pressure in the first sample.
                for stream in ("hostAvg60", "serviceAvg60"):
                    with self.subTest(stream=stream), patch.dict(io, {stream: 5}), patch.dict(
                            sys.modules, demand=SimpleNamespace(contention=lambda: False)):
                        with self.assertRaisesRegex(ValueError, "sustained I/O pressure"):
                            check.linux_room()
                # A verified controller can distinguish a fading backlog from
                # active contention. The long window alone cannot grant room.
                recent = dict(io, hostAvg10=.02, serviceAvg10=.02, hostAvg60=6.54,
                              serviceAvg60=6.54, reason="clear")
                at = report["mono"]
                first = office.io_recovery(dict(recent, hostAvg60=6.8), at - 2)
                recovery = office.io_recovery(recent, at, first)
                records[str(office_launch.broker.profile().directory / "allocator.json")] = {"ledger":"fixture"}
                def inspect(request, observe):
                    return observe({})
                with patch.dict(io, recent), patch.dict(sys.modules, demand=SimpleNamespace(contention=lambda: False)), \
                        patch.object(office, "trusted"), patch.object(check.Path, "stat"), \
                        patch.object(office_allocator, "inspect", side_effect=inspect):
                    if machine == "Office-1":
                        with self.subTest(avg10=0.00, avg60=5.55, availableGiB=50.5):
                            self.check_office1_fading_stall(report, host, io)
                    dispatch = {"phase":"dispatch"}
                    with self.assertRaisesRegex(ValueError, "sustained I/O"):
                        check.inspect_room(dispatch)
                    with patch.dict(report, ioRecovery=recovery):
                        self.assertEqual(check.inspect_room(dispatch)[:4], (machine,boot,5*G,750))
                        for phase in ("setup","build","test",None):
                            with self.assertRaisesRegex(ValueError, "restricted"):
                                check.inspect_room({"phase":phase})
                        with self.assertRaisesRegex(ValueError, "restricted"):
                            check.linux_room()
                        with patch.dict(report, mode="unsafe", cap=0, pressure=True, contentionOnly=True):
                            self.assertEqual(check.inspect_room(dispatch)[2:4], (0,0))
                        with patch.dict(sys.modules, demand=SimpleNamespace(contention=lambda: True)), self.assertRaises(ValueError):
                            check.inspect_room(dispatch)
                        for changes in (dict(hold=True),dict(ci_growth=G),dict(unknown=True),
                                        dict(ioRecovery=first),dict(ioRecovery=dict(recovery,at=at-7))):
                            with patch.dict(report, changes), self.assertRaises(ValueError):
                                check.inspect_room(dispatch)
                        with patch.dict(io, serviceAvg10=3), self.assertRaises(ValueError):
                            check.inspect_room(dispatch)
                        with patch.dict(host, game=1), self.assertRaises(ValueError):
                            check.inspect_room(dispatch)
                del report["pressureWindows"], report["contentionOnly"]
                io.update(hostAvg10=0, reason="clear")
                def advance():
                    report.update(generation="b"*32, mono=time.monotonic())
                helper.side_effect = advance
                with self.assertRaises(check.PublicationChanged):
                    check.linux_room()
                helper.side_effect = None
                old = host.copy()
                report["host"] = old
                host["ts"] = time.time()
                with self.assertRaises(check.PublicationChanged):
                    check.linux_room()
                old["game"] = 1
                with self.assertRaisesRegex(ValueError, "unsafe host transition"):
                    check.linux_room()
                report["host"] = host
                for obj, field, bad in ((host,"game",1), (report,"busy",True), (report,"pending",True),
                                        (report,"hold",True), (report,"mono",time.monotonic()-7),
                                        (inv,"unknown",True), (host,"ts",time.time()-19),
                                        (report,"pressure",True), (io,"hostAvg60",12)):
                    old = obj[field]
                    obj[field] = bad
                    with self.assertRaises(ValueError):
                        check.linux_room()
                    obj[field] = old
                helper.side_effect = OSError("missing")
                with self.assertRaises(OSError):
                    check.linux_room()


if __name__ == "__main__":
    unittest.main()
