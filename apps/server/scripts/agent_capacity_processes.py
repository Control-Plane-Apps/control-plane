"""Owner-side input to buildAgentDemand. No requester-provided telemetry.

The owner binds machine/environmentId/boot and processServer {pid,start} to
its host controller. processRoots is its complete dedicated provider registry
({pid,start,projectId,threadId,requestId} per launch, including an explicit
empty list when idle). Start strings are Linux start ticks or Darwin epoch
microseconds. processHistory pins approved prior window files by path and
SHA-256, including their measurement IDs and expiration. Never take these
settings or hashes from a launch request.
"""

import ctypes
import hashlib
import json
import os
from pathlib import Path
import stat
import struct
import sys
import time
from typing import NamedTuple


def _require(ok):
    if not ok:
        raise ValueError("missing or inconsistent process evidence")


def _number(value, minimum=0):
    _require(type(value) is int and minimum <= value < 2**53)
    return value


def _name(value):
    _require(isinstance(value, str) and value and value.strip() == value
             and value.isprintable())
    return value


class _Row(NamedTuple):
    parent: int
    start: str
    cpu: int
    rss: int


def _linux_stat(pid, raw, page_size):
    # comm may contain spaces, newlines and closing parentheses. The tail
    # starts at field 3. Fields 16 and 17 are waited-for children, excluded.
    head, sep, tail = raw.rpartition(b") ")
    fields = tail.split()
    _require(sep and head.startswith(f"{pid} (".encode()) and len(fields) >= 22
             and fields[0] not in (b"Z", b"X", b"x"))
    cpu = _number(int(fields[11])) + _number(int(fields[12]))
    return _Row(int(fields[1]), str(_number(int(fields[19]), 1)),
                _number(cpu), _number(int(fields[21]) * page_size, 1))


class _Linux:
    def __init__(self):
        self.rate = _number(os.sysconf("SC_CLK_TCK"), 1)
        self.page = _number(os.sysconf("SC_PAGE_SIZE"), 1)

    def read(self, pid):
        return _linux_stat(pid, Path(f"/proc/{pid}/stat").read_bytes(), self.page)

    def children(self, pid):
        # A worker launched by a non-leader thread belongs to that task.
        tasks = list(Path(f"/proc/{pid}/task").iterdir())
        _require(tasks)
        return [int(child) for task in tasks
                for child in (task / "children").read_bytes().split()]


# Darwin LP64 proc_taskallinfo from sys/proc_info.h. Read BSD birth,
# parent and task counters in one syscall. pti_total_* includes live threads.
_TASK = struct.Struct("=4xI4xII100xQQ8xQQQ64x")


def _darwin_task(pid, raw):
    status, actual, parent, sec, usec, rss, user, system = _TASK.unpack(raw)
    _require(status not in (0, 5) and pid == actual and usec < 1_000_000)
    return _Row(parent, str(_number(sec * 1_000_000 + usec, 1)),
                _number(user + system), _number(rss, 1))


class _Darwin:
    rate = 1_000_000_000

    def __init__(self):
        self.lib = ctypes.CDLL("/usr/lib/libproc.dylib", use_errno=True)
        self.lib.proc_pidinfo.argtypes = [
            ctypes.c_int, ctypes.c_int, ctypes.c_uint64, ctypes.c_void_p, ctypes.c_int,
        ]
        self.lib.proc_listpids.argtypes = [
            ctypes.c_uint32, ctypes.c_uint32, ctypes.c_void_p, ctypes.c_int,
        ]

    def read(self, pid):
        data = ctypes.create_string_buffer(_TASK.size)
        size = self.lib.proc_pidinfo(pid, 2, 0, data, len(data))  # PROC_PIDTASKALLINFO
        _require(size == len(data))
        return _darwin_task(pid, data.raw)

    def children(self, pid):
        count = 32
        while True:
            buf = (ctypes.c_int * count)()
            ctypes.set_errno(0)
            size = self.lib.proc_listpids(6, pid, buf, ctypes.sizeof(buf))  # PROC_PPID_ONLY
            _require(0 <= size <= ctypes.sizeof(buf) and size % 4 == 0
                     and (size or not ctypes.get_errno()))
            if size < ctypes.sizeof(buf):
                return buf[:size // 4]
            count *= 2


def _reader(machine):
    if sys.platform == "linux" and machine in ("Office-1", "Office-2"):
        return _Linux()
    if sys.platform == "darwin" and machine in ("Mac16,1", "Mac14,3"):
        return _Darwin()
    raise ValueError("unsupported process source")


def _pid(pid):
    _require(_number(pid, 2) < 2**31)
    return pid


def _identity(item):
    start = _name(item["start"])
    _require(str(_number(int(start), 1)) == start)
    return {"pid": _pid(item["pid"]), "start": start}


def _roots(items):
    _require(type(items) is list)
    roots = []
    for item in items:
        owner = {key: _name(item[key]) for key in ("projectId", "threadId", "requestId")}
        roots.append({**_identity(item), **owner})
    for key in ("pid", "threadId", "requestId"):
        _require(len({root[key] for root in roots}) == len(roots))
    return roots


def _snapshot(reader, server, roots):
    # Follow each provider back to the pinned server even through launch
    # wrappers. Keep those identities for the second scan, but never charge
    # wrappers, sibling processes or the shared server to the provider.
    anchors = {}
    rows = {}
    queue = []
    providers = {}
    for root in roots:
        pid = root["pid"]
        chain = set()
        child_start = int(root["start"])
        while pid != server["pid"]:
            _require(pid not in chain)
            chain.add(pid)
            row = reader.read(pid)
            _require(int(row.start) <= child_start)
            child_start = int(row.start)
            if pid == root["pid"]:
                _require(row.start == root["start"])
                providers[pid] = row
                queue.append((pid, None))
            else:
                _require(anchors.setdefault(pid, row[:2]) == row[:2])
            pid = _pid(row.parent)
        _require(chain and int(server["start"]) <= child_start)
    for pid, parent in queue:
        _require(pid not in rows and pid not in anchors and pid != server["pid"])
        row = providers[pid] if parent is None else reader.read(pid)
        if parent is not None:
            _require(row.parent == parent and int(row.start) >= int(rows[parent].start))
        rows[pid] = row
        queue.extend((_pid(child), pid) for child in reader.children(pid))
    _require(reader.read(server["pid"]).start == server["start"])
    return anchors, rows


def _processes(roots, first, last):
    anchors, before = first
    final_anchors, after = last
    _require(anchors == final_anchors and before.keys() == after.keys())
    providers = {root["pid"] for root in roots}
    result = []
    for pid, row in after.items():
        old = before[pid]
        _require(old[:2] == row[:2] and old.cpu <= row.cpu)
        parent = None if pid in providers else {
            "pid": row.parent, "start": after[row.parent].start,
        }
        # RSS may include shared pages. It is demand, never private credit.
        result.append({
            "pid": pid, "start": row.start, "parent": parent,
            "before": {"start": old.start, "cpu": old.cpu, "rssBytes": old.rss},
            "cpu": row.cpu, "rssBytes": row.rss,
        })
    return result


def _approved(pin):
    path = Path(pin["path"])
    _require(path.is_absolute())
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, "rb") as stream:
        info = os.fstat(stream.fileno())
        _require(stat.S_ISREG(info.st_mode) and info.st_uid == os.geteuid()
                 and not info.st_mode & 0o022)
        raw = stream.read(4 * 1024 * 1024 + 1)
    _require(len(raw) <= 4 * 1024 * 1024
             and hashlib.sha256(raw).hexdigest() == pin["sha256"])
    return json.loads(raw)


def _history(pins, target, rate, at):
    _require(type(pins) is list and pins)
    history = []
    ids = set()
    for pin in pins:
        window = _approved(pin)
        _require(all(window[key] == value for key, value in target.items())
                 and window["complete"] is True and window["ticksPerSecond"] == rate
                 and _number(window["sampledAt"], 1) + _number(window["elapsedMs"], 1) <= at
                 and window["elapsedMs"] <= 6000 and _number(window["expiresAt"], 1) > at)
        measurement = _name(window["measurement"])
        _require(measurement not in ids)
        ids.add(measurement)
        roots = _roots(window["roots"])
        _require(roots and window["processes"])
        # buildAgentDemand validates the entire graph, ownership and peaks.
        for row in window["processes"]:
            _identity(row)
            old = row["before"]
            _require(old["start"] == row["start"] and
                     _number(old["cpu"]) <= _number(row["cpu"]))
            _number(old["rssBytes"], 1)
            _number(row["rssBytes"], 1)
        history.append(window)
    return history


def collect(config, sampled_at: int):
    """Sample outside the publication lock, within the owner's host window.

    sampled_at is the owner's wall-clock start in milliseconds. The caller
    must recheck the registry and host generation before publishing, and
    may only apply CPU credit within the same accounting boundary.
    """
    target = {key: _name(config[key]) for key in ("machine", "environmentId", "boot")}
    reader = _reader(target["machine"])
    history = _history(config["processHistory"], target, reader.rate, _number(sampled_at, 1))
    current = sample(config, sampled_at, reader)
    now = time.time_ns() // 1_000_000
    _require(all(window["expiresAt"] > now for window in history))
    return {"history": history, "current": current}


def sample(config, sampled_at, reader):
    """A first supervised observation must not require preexisting history."""
    target = {key: _name(config[key]) for key in ("machine", "environmentId", "boot")}
    server = _identity(config["processServer"])
    roots = _roots(config["processRoots"])
    started = time.monotonic_ns()
    wall = time.time_ns() // 1_000_000
    _require(sampled_at <= wall < sampled_at + 6000)
    first = _snapshot(reader, server, roots)
    time.sleep(0.25)
    last = _snapshot(reader, server, roots)
    # Enclose both scans and round up so per-process scan skew cannot
    # inflate credit. Never use wall clock deltas for CPU rates.
    elapsed = (time.monotonic_ns() - started + 999_999) // 1_000_000
    now = time.time_ns() // 1_000_000
    _require(250 <= elapsed <= 6000 and wall <= now < sampled_at + 6000)
    return {
        **target, "sampledAt": sampled_at, "elapsedMs": elapsed,
        "ticksPerSecond": reader.rate, "complete": True,
        "roots": roots, "processes": _processes(roots, first, last),
    }
