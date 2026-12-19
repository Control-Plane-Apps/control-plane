"""Publish once inside 'with acquire(config) as sample', adding pending and demand.

Trusted owner input on every call: machine (hw.model), environmentId, boot
(kern.bootsessionuuid), envelope {bytes, millicores}, diskBytes (peak growth),
authorized, responsive, releaseHold, ioSafe, ciPending and optional ttlMs (1..12000).
The wrapper verifies environment ownership and refreshes policy before each call.
Run on the workload volume (the helper samples cwd). Propagate any failure as
unavailable. A failed publication can leave a conservative charge until expiry.
"""
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import runpy
import select
import stat
import subprocess
import sys
import threading
import time
from contextlib import contextmanager

_HELPER = Path.home() / "Projects/hometrace/tools/mac-check-capacity.py"
_ROOT = Path("/tmp") / ("hometrace-test-slots-%d" % os.getuid())
# Lifetime of a Mac decision. The server refuses any lifetime over 15 s, and a
# loaded MacBook can take several seconds per cycle (Nick, Dec 18).
TTL_MS = 12000
_POLICY = dict(authorized=True, responsive=True, releaseHold=False,
               ioSafe=True, ciPending=False)


def _require(condition, message):
    if not condition:
        raise RuntimeError(message)


def _positive(value):
    return type(value) is int and 0 < value < 2**53


def _trusted(path, directory=False):
    info = path.lstat()
    kind = stat.S_ISDIR if directory else stat.S_ISREG
    _require(kind(info.st_mode) and info.st_uid == os.getuid()
             and not info.st_mode & 0o022, "unsafe capacity path")


def _now():
    return time.time_ns() // 1_000_000


def _check_holds(root):
    try:
        age = time.time() - (root / "hold").lstat().st_mtime
    except FileNotFoundError:
        pass
    else:
        _require(age >= 720, "Mac admission hold")
    for slot in root.iterdir():
        if not slot.name.startswith("slot"):
            continue
        try:
            pid = int((slot / "pid").read_text())
            _require(pid > 0, "invalid slot owner")
            os.kill(pid, 0)
        except ProcessLookupError:
            continue
        except (FileNotFoundError, ValueError):
            if time.time() - slot.stat().st_mtime > 10:
                continue
        raise RuntimeError("legacy Mac slot active")


def _generation(name, owner):
    """True for a peak of this owner's environment, including the legacy
    unprefixed name (one owner per Mac before the prefix existed)."""
    return name.startswith(owner) or re.fullmatch(r"peak-cplane-[0-9a-f]{64}", name)


def _peaks(root, own, owner=None):
    # Only peaks held by a live process count. An unlocked file is stale.
    live = []
    for path in root.iterdir():
        if not path.name.startswith("peak-"):
            continue
        _trusted(path)
        with path.open("rb") as other:
            try:
                fcntl.flock(other, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                row = tuple(map(int, other.read().split()))
                _require(len(row) == 3 and all(map(_positive, row)),
                         "invalid active reservation")
                # With an owner, its other peaks are superseded envelopes. Their
                # admitted agents are charged once, through the ledger.
                if path != own and not (owner and _generation(path.name, owner)):
                    live.append(row)
            else:
                # Only replace our own abandoned record. The helper reaps others.
                if path == own:
                    path.unlink()
    return live


# The helper probes for exclusive access. Shared locks let a restarted publisher
# renew the same immutable peak without creating a gap or charging it twice.
# Inherit only this lock, never the admission guard or the publisher's pipes.
_KEEP = """
import os, sys, time
if len(sys.argv) > 3:
    import sqlite3, fcntl
    from pathlib import Path
    path = Path(sys.argv[3])
    expected = tuple(map(int, sys.argv[4:]))
    # Keep election locks separate from flock on Darwin.
    token = path.parent / (".agent-keeper-" + str(os.fstat(int(sys.argv[1])).st_ino))
    lock = os.open(token, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
os.fstat(int(sys.argv[1]))
deadline = int(sys.argv[2])
print('ready', flush=True)
while True:
    remaining = deadline - time.time_ns() // 1000000
    if remaining <= 0:
        break
    time.sleep(remaining / 1000)
"""


# After expiry elect one keeper per peak to wait for outstanding claims.
# BEGIN IMMEDIATE is a barrier with the engine's admission transaction.
# Do not guess that an unreadable or replaced ledger means an idle host.
_KEEP += """
if len(sys.argv) > 3:
    import fcntl, sqlite3
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        sys.exit(0)
    while True:
        try:
            meta = path.lstat()
            if (meta.st_dev, meta.st_ino) == expected:
                db = sqlite3.connect(path.as_uri() + '?mode=rw', uri=True, timeout=1)
                try:
                    db.execute('BEGIN IMMEDIATE')
                    if db.execute('SELECT 1 FROM agent_admission LIMIT 1').fetchone() is None:
                        # A successor must see the lock available before
                        # another admission can commit.
                        fcntl.flock(lock, fcntl.LOCK_UN)
                        break
                finally:
                    db.close()
        except (OSError, sqlite3.Error):
            pass
        time.sleep(0.5)
"""


def _keep(fd, deadline, ledger):
    args = []
    if ledger is not None:
        meta = ledger.lstat()
        _require(stat.S_ISREG(meta.st_mode) and meta.st_uid == os.geteuid(),
                 "untrusted admission ledger")
        args = [str(ledger), str(meta.st_dev), str(meta.st_ino)]
    child = subprocess.Popen(
        [sys.executable, "-I", "-S", "-c", _KEEP, str(fd), str(deadline), *args],
        pass_fds=(fd,), start_new_session=True, stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
    )
    threading.Thread(target=child.wait, daemon=True).start()
    with child.stdout as ready:
        timeout = max(0, (deadline - _now()) / 1000)
        _require(select.select([ready], [], [], timeout)[0], "Mac keeper timeout")
        _require(ready.readline() == b"ready\n", "Mac keeper failed")


def _swapouts(cmd):
    match = re.search(r"^Swapouts:\s*([0-9]+)\.$", cmd("vm_stat"), re.M)
    _require(match, "missing swap evidence")
    return int(match[1])


# Fixed headroom kept free for the desktop and coordinators on each model.
# The Mini hosts coordinators and services, so it keeps proportionally more.
CUSHION = {"Mac16,1": 4 * 2**30, "Mac14,3": 6 * 2**30}


def measured_room(cmd, machine):
    # Admit on real physical memory (Nick, Dec 16 and 18): the helper's fixed
    # system-wide targets may be exceeded. Physical minus anonymous, wired and
    # compressed pages already includes reclaimable file cache, so count that
    # cache once by also bounding the room by free plus file-backed pages.
    # Pressure and swap-out are refused separately by the caller.
    physical = int(cmd("sysctl", "-n", "hw.memsize"))
    vm = cmd("vm_stat")
    size = int(re.search(r"page size of (\d+)", vm)[1])
    counts = {k: int(v) for k, v in re.findall(r"^([^:\n]+):\s*(\d+)", vm, re.M)}
    used = size * sum(counts[k] for k in ("Anonymous pages", "Pages wired down",
                                          "Pages occupied by compressor"))
    reclaimable = size * (counts["Pages free"] + counts["File-backed pages"])
    _require(0 < used < physical and 0 < reclaimable <= physical, "invalid physical memory")
    room = min(physical - used, reclaimable) - CUSHION[machine]
    _require(room > 0, "insufficient Mac memory")
    return room


@contextmanager
def acquire(config, *, ledger=None):
    """Yield the publisher input subset while holding the shared admission guard."""
    _require(all(config.get(k) is v for k, v in _POLICY.items()),
             "missing or unsafe Mac authority")
    identity = {key: config[key] for key in ("machine", "environmentId", "boot")}
    _require(all(isinstance(v, str) and v.strip() for v in identity.values()),
             "missing Mac identity")
    envelope = {key: config["envelope"][key] for key in ("bytes", "millicores")}
    ttl = config.get("ttlMs", TTL_MS)
    _require(all(map(_positive, [*envelope.values(), config["diskBytes"], ttl]))
             and ttl <= TTL_MS, "invalid Mac peak or lifetime")
    need = (envelope["bytes"], (envelope["millicores"] + 9) // 10, config["diskBytes"])
    key = json.dumps([identity, need], sort_keys=True).encode()
    owner = "peak-cplane-%s-" % hashlib.sha256(
        identity["environmentId"].encode()).hexdigest()[:16]
    peak = _ROOT / (owner + hashlib.sha256(key).hexdigest())

    _trusted(_HELPER)
    helper = runpy.run_path(str(_HELPER))
    cmd = helper["cmd"]
    _require(identity["machine"] in ("Mac16,1", "Mac14,3")
             and cmd("sysctl", "-n", "hw.model") == identity["machine"]
             and cmd("sysctl", "-n", "kern.bootsessionuuid") == identity["boot"],
             "wrong Mac or boot")
    _ROOT.mkdir(mode=0o700, exist_ok=True)
    _trusted(_ROOT, directory=True)
    guard = _ROOT / "admission"
    with os.fdopen(os.open(guard, os.O_CREAT | os.O_APPEND | os.O_WRONLY |
                           os.O_NOFOLLOW, 0o600), "a") as lock:
        _trusted(guard)
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        _check_holds(_ROOT)
        before = _swapouts(cmd)
        sample = tuple(helper["measure"]())
        # The helper's iostat alone takes about 2 s. Date the sample when the
        # measurement completes, so a slow check does not publish a decision
        # that is already near expiry.
        sampled = _now()
        expires = sampled + ttl
        # The helper's CPU, disk and pressure readings stand. Its memory figure
        # is a fixed budget, so replace it with measured physical room. The
        # advisoryMemoryTarget flag is accepted for older policies and ignored.
        _require(len(sample) == 4 and sample[3] == 1, "Mac pressure")
        sample = (measured_room(cmd, identity["machine"]), *sample[1:])
        _require(len(sample) == 4 and all(map(_positive, sample)) and sample[3] == 1,
                 "unsafe Mac pressure or capacity")
        live = _peaks(_ROOT, peak, owner)
        _require(helper["available"](sample, live, need) is True,
                 "insufficient Mac capacity")
        _require(_swapouts(cmd) == before, "Mac swap activity")
        _require(sampled <= _now() < expires, "expired Mac sample")
        fd = os.open(peak, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
        with os.fdopen(fd, "r+b") as backing:
            fcntl.flock(backing, fcntl.LOCK_SH | fcntl.LOCK_NB)
            backing.seek(0)
            row = (" ".join(map(str, need)) + "\n").encode()
            current = backing.read()
            if current:
                _require(current == row, "Mac reservation mismatch")
            else:
                backing.write(row)
                backing.flush()
            _keep(backing.fileno(), expires, ledger)
            _check_holds(_ROOT)
            _require(sampled <= _now() < expires, "expired Mac sample")
            yield dict(**identity, **_POLICY, sampledAt=sampled, expiresAt=expires,
                       envelope=envelope, helperPassed=True, swapStable=True,
                       source=dict(kind="mac", sample=sample, reservations=live))
