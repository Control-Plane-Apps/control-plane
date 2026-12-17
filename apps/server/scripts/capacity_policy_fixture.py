"""Disposable evidence for Office hook tests only."""
import hashlib
import json
import os
import time
import uuid


def policy(hooks, boot, server):
    now = time.time_ns() // 1_000_000
    return dict(machine=hooks.local.machine, boot=boot, environmentId="alpha", server=server,
                processServer=dict(pid=server[0], start=str(server[1])), supervised=True,
                sampledAt=now, expiresAt=now + 6000, mono=time.monotonic(), hold=None,
                authorized=True, responsive=True, ioSafe=True, ciPending=False, releaseHold=False,
                envelope=dict(bytes=1 << 30, millicores=1), processRoots=[], drainedPeers=[])


def profile(hooks, data, digest, millicores):
    rate = os.sysconf("SC_CLK_TCK")
    end = time.monotonic_ns()
    watcher = dict(pid=44, start="50")
    before = dict(start="50", cpu=0, rssBytes=1)
    rows = [dict(**watcher, parent=None, before=before, cpu=0, rssBytes=1),
            dict(pid=45, start="50", parent=watcher, before=before,
                 cpu=millicores * rate // 1000, rssBytes=1)]
    record = dict(machine=data["machine"], boot=data["boot"], environmentId=data["environmentId"],
                  server=data["server"], command=digest, watcher=watcher, began=end - 10**9,
                  end=end, ticksPerSecond=rate, processes=rows)
    raw = json.dumps(record).encode()
    name = uuid.uuid4().hex
    path = hooks.measurement_path(name)
    path.write_bytes(raw)
    path.chmod(0o600)
    return {digest: [dict(id=name, sha256=hashlib.sha256(raw).hexdigest(),
                          expiresMonoNs=end + 6 * 10**9)]}
