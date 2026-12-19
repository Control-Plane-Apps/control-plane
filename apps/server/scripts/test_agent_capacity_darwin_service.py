"""Offline Mac owner credit fixtures. No process, ledger or launchd access."""
from types import SimpleNamespace
import unittest

import agent_capacity_darwin_service as service

GIB = 1024**3


def row(pid, parent, before, after):
    return dict(pid=pid, start=str(pid), parent=parent and dict(pid=parent, start=str(parent)),
                before=dict(start=str(pid), cpu=0, rssBytes=before), cpu=1, rssBytes=after)


WINDOW = dict(
    sampledAt=1000,
    roots=[dict(pid=10, start="10", projectId="p", threadId="a", requestId="req-a"),
           dict(pid=20, start="20", projectId="p", threadId="b", requestId="session/b/20")],
    processes=[row(10, None, GIB, 2 * GIB), row(11, 10, GIB // 2, GIB // 4),
               row(20, None, GIB, GIB)],
)


class Reader:
    def __init__(self, alive):
        self.alive = alive

    def read(self, pid):
        if pid not in self.alive:
            raise ProcessLookupError(pid)
        return SimpleNamespace(start=self.alive[pid])


class Credits(unittest.TestCase):
    def test_running_agent_is_credited_its_resident_tree(self):
        cache = service.residents(WINDOW)
        # Lower of the two scans across the provider tree. Sessions without
        # an admission row earn no credit.
        self.assertEqual(set(cache), {"a"})
        self.assertEqual(cache["a"]["bytes"], GIB + GIB // 2)
        self.assertEqual(service.attributed(cache, Reader({10: "10"}), 2000),
                         {"a": dict(requestId="req-a", bytes=GIB + GIB // 2, millicores=0)})

    def test_exited_reused_or_old_providers_earn_nothing(self):
        cache = service.residents(WINDOW)
        self.assertEqual(service.attributed(cache, Reader({}), 2000), {})
        self.assertEqual(service.attributed(cache, Reader({10: "other"}), 2000), {})
        late = 1000 + service.CREDIT_MS + 1
        self.assertEqual(service.attributed(cache, Reader({10: "10"}), late), {})
        self.assertEqual(service.attributed(cache, Reader({10: "10"}), 999), {})


if __name__ == "__main__":
    unittest.main()
