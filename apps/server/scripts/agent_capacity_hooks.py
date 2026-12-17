"""Root-owned Office 121C CPU and memory hooks. All operations run under admit.lock.

Provision the boot-bound peer file {boot, bookings: {}} alongside the inactive
envelope only after a verified empty start. Never recreate it on recovery.
The owner's atomic private policy in /run/<key>-agent-policy.json supplies
boot, mono, server [pid,start], environmentId, publicationDirectory, ledger,
ledgerIdentity [dev,ino], profiles, drainedPeers, processRoots and reservationId.
profiles maps SHA256 of NUL-separated memcap arguments after -- (including
trailing NUL, excluding volatile launch generation) to measured peak millicores.
drainedPeers lists booking IDs whose entire process trees the owner verified
drained. A missing watchdog alone cannot release either resource.
"""
from contextlib import closing
import hashlib
import json
import os
from pathlib import Path
import sqlite3
import time
import uuid

import agent_capacity_office as office
import agent_capacity_scheduler as scheduler
import office_launch_broker as broker

require = scheduler.require
local = broker.profile()
key = local.key
POLICY = Path(f"/run/{key}-agent-policy.json")
PEERS = Path(f"/run/{key}-agent-peers.json")


def policy():
    data = json.loads(office.read(POLICY))
    scheduler.fresh(data, office.BOOT.read_text().strip())
    return data


def capabilities():
    source = office.read(local.directory / "broker.py")
    require(source.count(b"book_peer(pid,peak,other)") == 2
            and b"return guard(sock, pid, uid, request, d, c)" in source)
    require(b"protect_inventory(" in office.read(local.directory / "commitments.py"))
    return dict(cpu=True, inventory=True, claims=True, exclusion=True, drain=True)


def identity(pid):
    proc = Path("/proc", str(pid))
    try:
        fields = (proc / "stat").read_text().rsplit(")", 1)[1].split()
    except (FileNotFoundError, ProcessLookupError):
        return None
    return [pid, int(fields[19])]


def peers():
    data = json.loads(office.read(PEERS))
    require(data["boot"] == office.BOOT.read_text().strip() and isinstance(data["bookings"], dict))
    for token, row in data["bookings"].items():
        require(uuid.UUID(hex=token).hex == token and office.uint(row["millicores"]) > 0
                and office.uint(row["bytes"]) > 0 and len(row["watchdog"]) == 2
                and all(office.uint(n) > 0 for n in row["watchdog"]))
    return data


def outstanding(prune=False):
    data = peers()
    dead = {token for token, row in data["bookings"].items()
            if identity(row["watchdog"][0]) != row["watchdog"]}
    if dead:
        evidence = policy()
        require(dead <= set(evidence["drainedPeers"]))
        for token in dead:
            del data["bookings"][token]
        if prune:
            scheduler.persist(PEERS, data, lambda: scheduler.fresh(evidence, data["boot"]))
    return data["bookings"]


def protect_inventory(raw):
    inventory = office.protect(raw)
    # A vanished watchdog with no drain evidence must close the controller,
    # even when its bytes are no longer visible in the stock process scan.
    try:
        outstanding()
    except (OSError, ValueError, KeyError, TypeError):
        return dict(inventory, unknown=True)
    return inventory


def measure(server, bookings, exclude=None):
    first = office.counters(server)
    time.sleep(.2)
    idle = office.idle_cpu(first, office.counters(server))
    return max(0, idle - sum(office.uint(row["millicores"]) for row in bookings.values()
                             if row["watchdog"] != exclude))


def binding(data):
    directory = Path(data["publicationDirectory"])
    ledger = Path(data["ledger"])
    require(directory.is_absolute() and ledger.is_absolute())
    meta = ledger.lstat()
    require(ledger.is_file() and not ledger.is_symlink()
            and [meta.st_dev, meta.st_ino] == data["ledgerIdentity"])
    return hashlib.sha256(json.dumps([str(directory), str(ledger), data["ledgerIdentity"]]).encode()).hexdigest()


def capacity(config, previous):
    data = policy()
    server = data["server"]
    require(data["environmentId"] == config["environmentId"]
            and data["publicationDirectory"] == config["publicationDirectory"])
    bound = binding(data)
    require(previous.get("released") or previous["authorityHash"] == bound)
    d = office.installed(key, "demand", office.HOSTS[local.machine][2])
    c = office.installed(key, "commitments")
    cpu = measure(server, outstanding())
    report, host, inventory, _ = office.evidence(d, key)
    room = office.inspect_live(d, c, report, host, inventory, previous)
    require(0 <= time.monotonic() - report["mono"] < 6 and 0 <= time.time() - host["ts"] < 18
            and 0 <= time.time() - inventory["ts"] < 6 and office.uint(host["game"]) == 0
            and office.uint(host["disk"]) >= 10 * office.G + office.uint(config.get("diskBytes", 0)))
    scheduler.fresh(data, previous["boot"])
    require(policy() == data and binding(data) == bound)
    prior = 0 if previous.get("released") else previous["envelope"]["bytes"]
    available = room - report["protected"] - report["swap_charge"] + prior
    return dict(safe=True, boot=data["boot"], mono=time.monotonic(),
                writer=report["writer"], authorityHash=bound,
                server=server, availableBytes=available, availableMillicores=cpu)


def profile_hash(args):
    if len(args) >= 5 and args[2] == bytes(local.directory / "office_launch.py") and args[3] == b"--reserved":
        args = args[:4] + args[5:]
    return hashlib.sha256(b"\0".join(args)).hexdigest()


def book_peer(pid, peak, inventory):
    """Final stock service/scope grant, with memory already charged by 121C."""
    capabilities()
    data = policy()
    watcher = identity(pid)
    require(watcher and inventory["unknown"] is False and inventory["boot"] == data["boot"])
    args = Path("/proc", str(pid), "cmdline").read_bytes().split(b"\0")
    require(len(args) > 5 and args[4] == b"--"
            and os.sched_getaffinity(pid) >= office.service_cpus(data["server"]))
    required = office.uint(data["profiles"][profile_hash(args[5:])])
    rows = outstanding(prune=True)
    require(not any(row["watchdog"] == watcher for row in rows.values()))
    idle = measure(data["server"], rows)
    require(0 < required <= office.peer_cpu(idle, inventory))
    rows[uuid.uuid4().hex] = dict(watchdog=watcher, millicores=required, bytes=peak)

    def verify():
        scheduler.fresh(data, inventory["boot"])
        require(identity(pid) == watcher and policy() == data)

    scheduler.persist(PEERS, dict(boot=data["boot"], bookings=rows), verify)
    return True


def booking(watcher):
    pid, peak = watcher
    current = identity(pid)
    rows = outstanding()
    row, = [item for item in rows.values() if item["watchdog"] == current]
    require(row["bytes"] == peak)
    return rows, row


def launch_capacity(pid, watcher):
    data = policy()
    rows, row = booking(watcher)
    idle = measure(data["server"], rows, row["watchdog"])
    scheduler.fresh(data, office.BOOT.read_text().strip())
    return dict(boot=data["boot"], safe=True, mono=time.monotonic(),
                idleMillicores=idle, requiredMillicores=row["millicores"])


def launch_grant(pid, watcher, required):
    # Inner exec verifies the exact existing watchdog booking, never adds one.
    _, row = booking(watcher)
    require(row["millicores"] == required)
    return dict(durable=True, boot=office.BOOT.read_text().strip(), mono=time.monotonic(),
                pid=pid, watchdog=watcher[0], millicores=required)


def proof(receipt, **values):
    return dict(boot=receipt["boot"], reservationId=receipt["reservationId"],
                mono=time.monotonic(), **values)


def authority(receipt):
    data = policy()
    require(binding(data) == receipt["authorityHash"]
            and data["environmentId"] == receipt["environmentId"]
            and data["reservationId"] == receipt["reservationId"]
            and data["server"] == receipt["server"] and data["mono"] >= receipt["cancelledMono"])
    return data


def exclude(receipt):
    # owner.main holds the single-writer lock and has completed revoke's
    # EXCLUSIVE transaction, which waits for prior admission readers.
    data = authority(receipt)
    offer = Path(data["publicationDirectory"]) / "agent-capacity.json"
    raw = office.read(offer).decode()
    decision = json.loads(raw)
    require(decision["state"] == "unsafe" and decision["environmentId"] == receipt["environmentId"])
    gate = offer.with_suffix(".json.sqlite")
    office.trusted(gate)
    with closing(sqlite3.connect(gate.as_uri() + "?mode=ro", uri=True, timeout=1)) as db:
        require(db.execute("PRAGMA journal_mode").fetchone() == ("delete",)
                and db.execute("SELECT decision FROM authority WHERE id=1").fetchone() == (raw,))
    return proof(receipt, excluded=True)


def claims(receipt):
    data = authority(receipt)
    ledger = Path(data["ledger"])
    before = ledger.lstat()
    require([before.st_dev, before.st_ino] == data["ledgerIdentity"] and ledger.is_file()
            and not ledger.is_symlink())
    with closing(sqlite3.connect(ledger.as_uri() + "?mode=ro", uri=True, timeout=1)) as db:
        count = db.execute("SELECT count(*) FROM agent_admission").fetchone()[0]
        require(os.path.samestat(before, ledger.lstat()))
    return proof(receipt, durable=True, count=count)


def drain(receipt):
    data = authority(receipt)
    require(data["processRoots"] == [] and not outstanding())
    exclude(receipt)
    require(claims(receipt)["count"] == 0 and authority(receipt) == data)
    return proof(receipt, drained=True)
