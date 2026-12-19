"""Offline Mac fixtures. No calls to the installed helper or its state."""
import fcntl
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

import agent_capacity_mac as mac

GIB = 1024**3
PAGE = 16384


def vm_stat(used, cache, free=GIB // 4, swapouts=42):
    """vm_stat text for the given used (anonymous) and file-backed bytes."""
    return ("Mach Virtual Memory Statistics: (page size of %d bytes)\n"
            "Pages free: %d.\nPages wired down: 0.\nFile-backed pages: %d.\n"
            "Anonymous pages: %d.\nPages occupied by compressor: 0.\nSwapouts: %d."
            % (PAGE, free // PAGE, cache // PAGE, used // PAGE, swapouts))


FIXTURE = """
def cmd(*args):
    return {"hw.model": "Mac16,1", "kern.bootsessionuuid": "boot",
            "hw.memsize": str(32 * 2**30), "vm_stat": VM}[args[-1]]

def measure():
    return (2**30, 150, 3*2**30, 1)

def available(sample, live, need):
    free = (sample[0] - 256*1024**2, sample[1] - 50, sample[2] - 2*2**30)
    return all(free[i] >= need[i] + sum(row[i] for row in live) for i in range(3))
"""


class MacCapacity(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.helper = self.root / "fixture.py"
        self.write()
        paths = patch.multiple(mac, _ROOT=self.root, _HELPER=self.helper)
        paths.start()
        self.addCleanup(paths.stop)
        self.config = dict(machine="Mac16,1", environmentId="env", boot="boot",
                           envelope=dict(bytes=GIB // 2, millicores=991),
                           diskBytes=1024, authorized=True, releaseHold=False,
                           responsive=True, ciPending=False, ioSafe=True, ttlMs=1500)

    def write(self, fixture=FIXTURE, used=8 * GIB, cache=8 * GIB):
        self.helper.write_text("VM = %r\n%s" % (vm_stat(used, cache), fixture))

    def denied(self, **changes):
        with self.assertRaises((RuntimeError, BlockingIOError)):
            with mac.acquire({**self.config, **changes}):
                self.fail("unexpected publication")

    def test_authority_and_identity(self):
        for flag in ("authorized", "responsive", "releaseHold", "ioSafe", "ciPending"):
            value = self.config.pop(flag)
            self.denied()
            self.denied(**{flag: not value})
            self.config[flag] = value
        self.denied(boot="previous")
        self.denied(machine="Mac14,3")
        self.denied(ttlMs=12001)
        self.denied(diskBytes=True)
        self.denied(diskBytes=GIB + 1)

    def test_holds_and_guard(self):
        hold = self.root / "hold"
        hold.touch()
        self.denied()
        os.utime(hold, (0, 0))
        slot = self.root / "slot0"
        slot.mkdir()
        self.denied()
        (slot / "pid").write_text(str(os.getpid()))
        self.denied()
        (slot / "pid").unlink()
        os.utime(slot, (0, 0))
        with mac.acquire(self.config):
            with (self.root / "admission").open() as lock:
                with self.assertRaises(BlockingIOError):
                    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)

    def test_pressure_swap_and_expiry(self):
        self.write(FIXTURE.replace("3*2**30, 1", "3*2**30, 2"))
        self.denied()
        self.write()
        with patch.object(mac, "_swapouts", side_effect=[42, 43]):
            self.denied()
        with patch.object(mac, "_now", side_effect=[1000, 2500]):
            self.denied()

    def test_competitor_and_abandonment(self):
        path = self.root / "peak-other"
        with path.open("w") as other:
            fcntl.flock(other, fcntl.LOCK_EX)
            self.denied()  # corrupt live peak
            other.write("1 1 1\n")
            other.flush()
            self.denied()  # 991 millicores rounds up to 100 percent
            with mac.acquire({**self.config, "envelope": dict(bytes=1, millicores=990)}) as data:
                self.assertEqual(data["source"]["reservations"], [(1, 1, 1)])
        with mac.acquire({**self.config, "envelope": dict(bytes=1, millicores=990)}) as data:
            self.assertEqual(data["source"]["reservations"], [])

    def test_exit_restart_renewal_and_expiry(self):
        # Crash the fixture publisher at yield. Its independent keeper must
        # still block the helper's nonblocking exclusive probe.
        program = """
import json, os, sys
from pathlib import Path
import agent_capacity_mac as mac
mac._ROOT = Path(sys.argv[1])
mac._HELPER = mac._ROOT / "fixture.py"
with mac.acquire(json.loads(sys.argv[2])):
    os._exit(0)
"""
        subprocess.run([sys.executable, "-B", "-c", program, str(self.root),
                        json.dumps(self.config)], cwd=Path(__file__).parent,
                       timeout=5, check=True)
        peak, = self.root.glob("peak-*")
        with peak.open() as probe:
            with self.assertRaises(BlockingIOError):
                fcntl.flock(probe, fcntl.LOCK_EX | fcntl.LOCK_NB)
            self.assertEqual(probe.read(), f"{GIB // 2} 100 1024\n")
            self.denied(environmentId="other")
            with mac.acquire(self.config) as data:
                self.assertEqual(data["source"]["reservations"], [])
                self.assertEqual(data["expiresAt"] - data["sampledAt"], 1500)
                self.assertEqual(peak.stat().st_ino, os.fstat(probe.fileno()).st_ino)
            deadline = time.monotonic() + 4
            while True:
                try:
                    fcntl.flock(probe, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    break
                except BlockingIOError:
                    if time.monotonic() >= deadline:
                        self.fail("expired peak still charged")
                    time.sleep(0.02)
            self.assertGreaterEqual(mac._now(), data["expiresAt"])
        with mac.acquire(self.config) as recovered:
            self.assertEqual(recovered["source"]["reservations"], [])


    def test_physical_room_admits_past_fixed_budget(self):
        # 20 of 32 GiB used with 10 GiB of file cache: the helper's 25 GiB
        # budget leaves 5 GiB, halving left less. Physical room admits 3.5 GiB.
        self.write(used=20 * GIB, cache=10 * GIB)
        agent = {**self.config, "envelope": dict(bytes=7 * GIB // 2, millicores=500)}
        with mac.acquire(agent) as data:
            room = data["source"]["sample"][0]
        self.assertEqual(room, 10 * GIB + GIB // 4 - 4 * GIB)
        self.assertEqual(mac.measured_room(
            lambda *a: {"hw.memsize": str(32 * GIB),
                        "vm_stat": vm_stat(20 * GIB, 10 * GIB)}[a[-1]], "Mac16,1"),
            room)
        # The advisory flag no longer halves the room.
        with mac.acquire({**agent, "advisoryMemoryTarget": True}) as data:
            self.assertEqual(data["source"]["sample"][0], room)

    def test_mini_keeps_larger_cushion(self):
        cmd = lambda *a: {"hw.memsize": str(16 * GIB),
                          "vm_stat": vm_stat(6 * GIB, 12 * GIB)}[a[-1]]
        self.assertEqual(mac.measured_room(cmd, "Mac14,3"), 10 * GIB - 6 * GIB)
        self.assertEqual(mac.measured_room(cmd, "Mac16,1"), 10 * GIB - 4 * GIB)
        full = lambda *a: {"hw.memsize": str(16 * GIB),
                           "vm_stat": vm_stat(11 * GIB, 4 * GIB)}[a[-1]]
        with self.assertRaises(RuntimeError):
            mac.measured_room(full, "Mac14,3")

    def test_room_refuses_beyond_physical_cushion(self):
        self.write(used=27 * GIB, cache=4 * GIB)
        self.denied(envelope=dict(bytes=7 * GIB // 2, millicores=500))

    def test_pressure_warn_refuses_even_with_room(self):
        self.write(FIXTURE.replace("3*2**30, 1", "3*2**30, 2"), used=20 * GIB, cache=10 * GIB)
        self.denied()
        self.denied(advisoryMemoryTarget=True)

    def test_stale_and_superseded_peaks_are_not_charged(self):
        self.write(used=20 * GIB, cache=10 * GIB)
        agent = {**self.config, "envelope": dict(bytes=7 * GIB // 2, millicores=500)}
        # Stale: a 4 GiB peak nobody holds (a crashed run) is ignored and kept.
        stale = self.root / "peak-stale"
        stale.write_text("%d 100 1\n" % (4 * GIB))
        # Superseded: an earlier envelope of this owner, still held.
        older = self.root / ("peak-cplane-" + "0" * 64)
        older.write_text("%d 100 1\n" % (4 * GIB))
        prefix = "peak-cplane-%s-" % hashlib.sha256(b"env").hexdigest()[:16]
        renewed = self.root / (prefix + "1" * 64)
        renewed.write_text("%d 100 1\n" % (3 * GIB))
        with older.open() as held, renewed.open() as also:
            fcntl.flock(held, fcntl.LOCK_SH)
            fcntl.flock(also, fcntl.LOCK_SH)
            with mac.acquire(agent) as data:
                self.assertEqual(data["source"]["reservations"], [])
            self.assertTrue(stale.exists())
            # A live foreign peak still counts in full.
            with stale.open() as test_run:
                fcntl.flock(test_run, fcntl.LOCK_EX)
                with self.assertRaises(RuntimeError):
                    with mac.acquire(agent):
                        self.fail("unexpected publication")
        # Without the owner's generation filter, a held cplane peak is charged.
        with older.open() as held:
            fcntl.flock(held, fcntl.LOCK_SH)
            self.assertIn((4 * GIB, 100, 1), mac._peaks(self.root, None))


    def test_slow_measurement_is_dated_when_it_completes(self):
        # measure() includes a 2 s iostat. A full 12 s lifetime remains after it.
        self.write(FIXTURE.replace("def measure():", "def measure():\n    import time; time.sleep(0.3)"))
        start = mac._now()
        with mac.acquire({**self.config, "ttlMs": 12000}) as data:
            self.assertGreaterEqual(data["sampledAt"], start + 300)
            self.assertEqual(data["expiresAt"] - data["sampledAt"], 12000)


if __name__ == "__main__":
    unittest.main()
