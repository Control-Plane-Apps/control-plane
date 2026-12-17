"""Isolated fixtures only. No host process API calls."""
import hashlib
import json
from pathlib import Path
import struct
import tempfile
import unittest
from unittest.mock import patch

import agent_capacity_processes as sampler


AT = 1_800_000_000_000
ROOT = dict(pid=30, start="300", projectId="p", threadId="t", requestId="r")


class Reader:
    rate = 100

    def __init__(self):
        self.rows = {
            10: sampler._Row(1, "100", 900, 500),
            20: sampler._Row(10, "200", 800, 400),
            30: sampler._Row(20, "300", 10, 100),
            40: sampler._Row(30, "400", 11, 200),
            50: sampler._Row(40, "500", 12, 300),
            60: sampler._Row(10, "600", 1000, 1000),
        }

    def read(self, pid):
        return self.rows[pid]

    def children(self, pid):
        return [key for key, row in self.rows.items() if row.parent == pid]


class Samples(unittest.TestCase):
    def setUp(self):
        self.reader = Reader()
        self.target = dict(machine="Office-1", environmentId="e", boot="b")
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.path = Path(directory.name) / "approved.json"
        self.config = dict(self.target, processServer=dict(pid=10, start="100"),
                           processRoots=[ROOT])
        self.pin()
        for name, mock in [
            ("_reader", patch.object(sampler, "_reader", return_value=self.reader)),
            ("clock", patch.object(sampler, "time")),
        ]:
            setattr(self, name, mock.start())
            self.addCleanup(mock.stop)
        self.clock.time_ns.return_value = AT * 1_000_000
        self.clock.monotonic_ns.side_effect = [1, 250_000_002]
        self.clock.sleep.side_effect = self.advance

    def pin(self, **changes):
        window = dict(self.target, measurement="run", expiresAt=AT + 5000,
                      sampledAt=AT - 2000, elapsedMs=500, ticksPerSecond=self.reader.rate,
                      complete=True, roots=[ROOT], processes=[
                          dict(pid=30, start="300", parent=None, cpu=6, rssBytes=90,
                               before=dict(start="300", cpu=2, rssBytes=85))])
        window.update(changes)
        data = json.dumps(window).encode()
        self.path.write_bytes(data)
        self.config["processHistory"] = [
            dict(path=str(self.path), sha256=hashlib.sha256(data).hexdigest())]

    def advance(self, delay):
        self.assertEqual(delay, 0.25)
        self.clock.time_ns.return_value += 250_000_000
        for pid, row in self.reader.rows.items():
            self.reader.rows[pid] = row._replace(cpu=row.cpu + 2, rss=row.rss + 1)

    def collect(self):
        return sampler.collect(self.config, AT)

    def test_dedicated_tree_only(self):
        self.config["current"] = {"processes": [{"chargedPrivateBytes": 999}]}
        result = self.collect()
        current = result["current"]
        self.assertEqual(result["history"], [json.loads(self.path.read_bytes())])
        self.assertEqual(current["roots"], [ROOT])
        self.assertEqual(current["elapsedMs"], 251)
        self.assertEqual(current["ticksPerSecond"], 100)
        rows = current["processes"]
        self.assertEqual([row["pid"] for row in rows], [30, 40, 50])
        self.assertIsNone(rows[0]["parent"])
        self.assertEqual(rows[2], dict(pid=50, start="500", cpu=14, rssBytes=301,
                                       parent=dict(pid=40, start="400"),
                                       before=dict(start="500", cpu=12, rssBytes=300)))
        self.assertFalse(any("chargedPrivateBytes" in row for row in rows))

    def test_two_requests_on_one_server_keep_distinct_paired_trees(self):
        second = dict(pid=60, start="600", projectId="other", threadId="u", requestId="s")
        self.config["processRoots"].append(second)
        current = self.collect()["current"]
        self.assertCountEqual(current["roots"], [ROOT, second])
        rows = {row["pid"]: row for row in current["processes"]}
        self.assertEqual(set(rows), {30, 40, 50, 60})
        self.assertIsNone(rows[60]["parent"])
        self.assertEqual(rows[60]["before"], dict(start="600", cpu=1000, rssBytes=1000))
        self.assertEqual(rows[60]["cpu"], 1002)
        self.assertEqual(rows[50]["parent"], dict(pid=40, start="400"))

    def test_mac_units_and_idle_registry(self):
        self.target["machine"] = self.config["machine"] = "Mac16,1"
        self.reader.rate = 10**9
        self.pin()
        self.config["processRoots"] = []
        current = self.collect()["current"]
        self.assertEqual(current["ticksPerSecond"], 10**9)
        self.assertEqual(current["processes"], [])

    def test_unstable_evidence(self):
        for pid, change in [(10, dict(start="101")), (20, dict(start="201")),
                            (30, dict(start="301")), (40, dict(start="401")),
                            (50, dict(parent=30)), (50, dict(cpu=0))]:
            with self.subTest(pid=pid, change=change):
                self.reader.rows = Reader().rows
                self.clock.monotonic_ns.side_effect = [1, 250_000_002]

                def mutate(delay):
                    self.reader.rows[pid] = self.reader.rows[pid]._replace(**change)

                self.clock.sleep.side_effect = mutate
                with self.assertRaises(ValueError):
                    self.collect()

    def test_unpaired_worker(self):
        self.clock.sleep.side_effect = lambda delay: self.reader.rows.pop(50)
        with self.assertRaises(ValueError):
            self.collect()

    def test_wrong_server_lineage(self):
        self.reader.rows[20] = self.reader.rows[20]._replace(parent=1)
        with self.assertRaises(ValueError):
            self.collect()

    def test_overlapping_owners(self):
        self.config["processRoots"].append(dict(ROOT, pid=40, start="400",
                                                threadId="other", requestId="other"))
        with self.assertRaises(ValueError):
            self.collect()

    def test_missing_or_changed_history(self):
        for change in [dict(boot="old"), dict(expiresAt=AT), dict(sampledAt=AT),
                       dict(complete=False), dict(ticksPerSecond=50), dict(processes=[])]:
            self.pin(**change)
            with self.assertRaises(ValueError):
                self.collect()
        self.pin()
        self.path.write_bytes(b"{}")
        with self.assertRaises(ValueError):
            self.collect()
        self.config["processHistory"] = []
        with self.assertRaises(ValueError):
            self.collect()

    def test_history_must_still_be_valid_after_scan(self):
        self.pin(expiresAt=AT + 100)
        with self.assertRaises(ValueError):
            self.collect()

    def test_repeated_measurement(self):
        self.config["processHistory"] *= 2
        with self.assertRaises(ValueError):
            self.collect()

    def test_wrong_root_birth(self):
        self.config["processRoots"] = [dict(ROOT, start="299")]
        with self.assertRaises(ValueError):
            self.collect()

    def test_stale_pair(self):
        self.clock.monotonic_ns.side_effect = [0, 6_000_000_001]
        with self.assertRaises(ValueError):
            self.collect()


class NativeFormats(unittest.TestCase):
    def test_linux_children_from_every_thread(self):
        with tempfile.TemporaryDirectory() as directory:
            tasks = Path(directory)
            for tid, children in [("30", "40 "), ("31", "50 60 ")]:
                (tasks / tid).mkdir()
                (tasks / tid / "children").write_text(children)
            with patch.object(sampler, "Path", return_value=tasks):
                reader = object.__new__(sampler._Linux)
                self.assertEqual(sorted(reader.children(30)), [40, 50, 60])

    def test_linux_self_ticks_and_pages(self):
        fields = [b"S", b"10"] + [b"0"] * 20
        fields[11:15] = [b"2", b"4", b"100", b"100"]
        fields[19:22] = [b"456", b"9999999", b"3"]
        raw = b"30 (a) b\nc) " + b" ".join(fields)
        self.assertEqual(sampler._linux_stat(30, raw, 4096),
                         sampler._Row(10, "456", 6, 12288))
        with self.assertRaises(ValueError):
            sampler._linux_stat(31, raw, 4096)

    def test_darwin_lp64_taskallinfo(self):
        raw = bytearray(232)
        struct.pack_into("=I", raw, 4, 2)
        struct.pack_into("=II", raw, 12, 30, 10)
        struct.pack_into("=QQ", raw, 120, 41, 23)
        struct.pack_into("=QQQQQ", raw, 144, 4096, 1000, 2000, 400, 500)
        self.assertEqual(sampler._darwin_task(30, raw),
                         sampler._Row(10, "41000023", 3000, 4096))
        with self.assertRaises(ValueError):
            sampler._darwin_task(31, raw)


if __name__ == "__main__":
    unittest.main()
