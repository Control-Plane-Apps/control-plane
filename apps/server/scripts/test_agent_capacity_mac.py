"""Offline Mac fixtures. No calls to the installed helper or its state."""
import fcntl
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
FIXTURE = """
def cmd(*args):
    return {"hw.model": "Mac16,1", "kern.bootsessionuuid": "boot",
            "vm_stat": "Swapouts: 42."}[args[-1]]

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
        self.helper.write_text(FIXTURE)
        paths = patch.multiple(mac, _ROOT=self.root, _HELPER=self.helper)
        paths.start()
        self.addCleanup(paths.stop)
        self.config = dict(machine="Mac16,1", environmentId="env", boot="boot",
                           envelope=dict(bytes=GIB // 2, millicores=991),
                           diskBytes=1024, authorized=True, releaseHold=False,
                           responsive=True, ciPending=False, ioSafe=True, ttlMs=1500)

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
        self.denied(ttlMs=6001)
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
        self.helper.write_text(FIXTURE.replace("3*2**30, 1", "3*2**30, 2"))
        self.denied()
        self.helper.write_text(FIXTURE)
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


if __name__ == "__main__":
    unittest.main()
