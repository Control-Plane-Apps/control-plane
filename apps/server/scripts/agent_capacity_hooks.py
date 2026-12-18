"""Root-owned Office 121C CPU and memory hooks. All operations run under admit.lock.

Provision the boot-bound peer file {boot, bookings: {}} alongside the inactive
envelope only after a verified empty start. Never recreate it on recovery.
The supervisor atomically replaces the single private owner config at POLICY.
It supplies mono, publicationDirectory, ledger, ledgerIdentity, reservationId,
drainedPeers and profiles in addition to the publisher fields. Profiles map
command digests to explicitly approved capture pins. Capturing a window grants
nothing. Only the supervisor can select representative observations.
drainedPeers lists booking IDs whose entire process trees the owner verified
drained. A missing watchdog alone cannot release either resource.
"""
from contextlib import closing
import hashlib
import json
import os
import re
from pathlib import Path
import sqlite3
import stat
import time
import uuid

from agent_capacity_fence import first_use
import agent_capacity_office as office
import agent_capacity_scheduler as scheduler
import agent_capacity_processes as processes
import office_launch_broker as broker

require = scheduler.require
local = broker.profile()
key = local.key
POLICY = Path(f"/run/{key}-agent-policy.json")
PEERS = Path(f"/run/{key}-agent-peers.json")


def private_bytes(path):
    with office.opened(path) as stream:
        meta = os.fstat(stream.fileno())
        require(meta.st_nlink == 1 and not meta.st_mode & 0o077)
        raw = stream.read(1024 ** 2)
        require(len(raw) < 1024 ** 2)
        return raw


def unique(items):
    result = dict(items)
    require(len(result) == len(items))
    return result


def validate_policy(data, grant):
    start, end = office.uint(data["sampledAt"]), office.uint(data["expiresAt"])
    require(start <= time.time_ns() // 1_000_000 < end <= start + 6000)
    scheduler.fresh(data, office.BOOT.read_text().strip())
    require(data["machine"] == local.machine and data["supervised"] is True
            and processes._name(data["environmentId"])
            and type(data["drainedPeers"]) is list)
    server = processes._identity(data["processServer"])
    require(data["server"] == [server["pid"], int(server["start"])]
            and all(type(n) is int for n in data["server"]))
    processes._roots(data["processRoots"])
    if grant:
        office.owner_gates(data)
        require(data["hold"] is None and office.service_cpus(data["server"]))
    return data


def policy(grant=True):
    return validate_policy(json.loads(private_bytes(POLICY), object_pairs_hook=unique), grant)


def publish_policy(config):
    """Called only by the root supervisor under admit.lock, including on hold."""
    require(os.geteuid() == 0)
    office.trusted(POLICY.parent, stat.S_ISDIR)
    scheduler.persist(POLICY, config, lambda: validate_policy(config, False))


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
        evidence = policy(grant=False)
        require(dead <= set(evidence["drainedPeers"]))
        remaining = {k: v for k, v in data["bookings"].items() if k not in dead}
        if prune:
            def verify():
                require(policy(grant=False) == evidence and peers() == data)
                for token in dead:
                    watcher = data["bookings"][token]["watchdog"]
                    require(identity(watcher[0]) != watcher)

            scheduler.persist(PEERS, dict(data, bookings=remaining), verify)
        return remaining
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
    require(data == config)
    bound = binding(data)
    require(previous.get("released") or previous["authorityHash"] == bound)
    d = office.installed(key, "demand", office.HOSTS[local.machine][2])
    c = office.installed(key, "commitments")
    cpu = measure(server, outstanding())
    report, host, inventory, _ = office.evidence(d, key)
    room, _, _ = office.inspect_live(d, c, report, host, inventory, previous)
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
    require(len(args) >= 2 and args[0] and args[-1] == b"")
    if len(args) >= 6 and args[2] == bytes(local.directory / "office_launch.py") and args[3] == b"--reserved":
        require(args[:2] == [b"/usr/bin/python3", b"-IB"] and re.fullmatch(b"[0-9a-f]{32}", args[4]))
        args = args[:4] + args[5:]
    return hashlib.sha256(b"\0".join(args)).hexdigest()


def command(pid):
    args = Path("/proc", str(pid), "cmdline").read_bytes().split(b"\0")
    require(len(args) > 6 and args[1] == bytes(local.directory / "memcap") and args[4] == b"--")
    return profile_hash(args[5:])


def capture_history(expires_at):
    """Return a candidate processHistory pin for explicit supervisor review."""
    require(os.geteuid() == 0)
    data = policy()
    require(data["processRoots"])
    window = processes.sample(data, time.time_ns() // 1_000_000, processes._Linux())
    require(office.uint(expires_at) > time.time_ns() // 1_000_000)
    name = uuid.uuid4().hex
    path = measurement_path(name)
    record = dict(window, measurement=name, expiresAt=expires_at, server=data["server"])
    scheduler.persist(path, record, lambda: require(policy() == data))
    return dict(path=str(path), sha256=hashlib.sha256(private_bytes(path)).hexdigest())


def publication_policy():
    return validate_history(policy())


def validate_history(data):
    pins = data["processHistory"]
    require(type(pins) is list and pins)
    for pin in pins:
        path = Path(pin["path"])
        require(path == measurement_path(path.stem.rsplit("-", 1)[-1]))
        raw = private_bytes(path)
        require(hashlib.sha256(raw).hexdigest() == pin["sha256"])
        window = json.loads(raw, object_pairs_hook=unique)
        require(measurement_path(window["measurement"]) == path
                and all(window[k] == data[k] for k in ("machine", "boot", "environmentId", "server"))
                and office.uint(window["expiresAt"]) > time.time_ns() // 1_000_000)
    return data


def capture(pid, start):
    """Root supervisor samples an existing memcap tree, outside admit.lock."""
    require(os.geteuid() == 0)
    data = policy()
    reader = processes._Linux()
    watcher = dict(pid=processes._pid(pid), start=str(office.uint(start)))
    digest = command(pid)
    roots = [watcher]
    server = data["processServer"]
    began = time.monotonic_ns()
    first = processes._snapshot(reader, server, roots)
    time.sleep(.25)
    last = processes._snapshot(reader, server, roots)
    end = time.monotonic_ns()
    rows = processes._processes(roots, first, last)
    require(len(rows) > 1 and command(pid) == digest and policy() == data)
    record = dict(machine=local.machine, boot=data["boot"], environmentId=data["environmentId"],
                  server=data["server"], command=digest, watcher=watcher, began=began, end=end,
                  ticksPerSecond=reader.rate, processes=rows)
    name = uuid.uuid4().hex
    path = measurement_path(name)
    scheduler.persist(path, record, lambda: require(policy() == data))
    return dict(id=name, sha256=hashlib.sha256(private_bytes(path)).hexdigest())


def measurement_path(name):
    require(uuid.UUID(hex=name).hex == name)
    return POLICY.with_name(f"{key}-agent-measurement-{name}.json")


def measured(data, digest, peak):
    pins = data["profiles"][digest]
    require(type(pins) is list and pins and office.uint(peak) > 0)
    required = 0
    for pin in pins:
        raw = private_bytes(measurement_path(pin["id"]))
        require(hashlib.sha256(raw).hexdigest() == pin["sha256"])
        record = json.loads(raw, object_pairs_hook=unique)
        require(all(record[k] == data[k] for k in ("machine", "boot", "environmentId", "server"))
                and record["command"] == digest)
        end = office.uint(record["end"])
        elapsed = end - office.uint(record["began"])
        rate = office.uint(record["ticksPerSecond"])
        require(250_000_000 <= elapsed <= 6_000_000_000 and rate == os.sysconf("SC_CLK_TCK")
                and end <= time.monotonic_ns() < office.uint(pin["expiresMonoNs"]))
        rows = record["processes"]
        watcher = processes._identity(record["watcher"])
        require(len(rows) > 1 and processes._identity(rows[0]) == watcher)
        seen = {}
        ticks = before = after = 0
        for row in rows:
            current = processes._identity(row)
            old = row["before"]
            require(current["pid"] not in seen and old["start"] == current["start"]
                    and (row["parent"] is None if not seen else
                         seen[row["parent"]["pid"]] == row["parent"]))
            seen[current["pid"]] = current
            delta = office.uint(row["cpu"]) - office.uint(old["cpu"])
            require(delta >= 0)
            ticks += delta
            before += processes._number(old["rssBytes"], 1)
            after += processes._number(row["rssBytes"], 1)
        require(ticks > 0 and max(before, after) <= peak)
        denominator = rate * elapsed
        required = max(required, (ticks * 10**12 + denominator - 1) // denominator)
    return required


def peer_authority(data, receipt):
    require(not receipt.get("released") and receipt == office.receipt(local.machine)
            and not receipt.get("cancelling") and receipt["validUntilMono"] > time.monotonic()
            and all(receipt[k] == data[k] for k in ("environmentId", "server", "envelope", "reservationId"))
            and binding(data) == receipt["authorityHash"])
    # A policy can survive a killed publisher. Only the controller-backed
    # publication committed after evaluation opens peer ingress.
    decision = committed_decision(data)
    require(decision["state"] == "admit" and decision["environmentId"] == data["environmentId"]
            and data["sampledAt"] <= office.uint(decision["sampledAt"])
            <= time.time_ns() // 1_000_000 < office.uint(decision["expiresAt"]) <= data["expiresAt"])
    return decision


def book_peer(pid, peak, inventory):
    """Final stock service/scope grant, with memory already charged by 121C."""
    capabilities()
    data = policy()
    watcher = identity(pid)
    require(watcher and inventory["unknown"] is False and inventory["boot"] == data["boot"])
    peer_authority(data, inventory["agentEnvelope"])
    require(os.sched_getaffinity(pid) >= office.service_cpus(data["server"]))
    digest = command(pid)
    required = measured(data, digest, peak)
    rows = outstanding(prune=True)
    require(not any(row["watchdog"] == watcher for row in rows.values()))
    idle = measure(data["server"], rows)
    require(0 < required <= office.peer_cpu(idle, inventory))
    rows[uuid.uuid4().hex] = dict(watchdog=watcher, millicores=required, bytes=peak, command=digest,
                                  profiles=data["profiles"][digest])

    def verify():
        scheduler.fresh(data, inventory["boot"])
        peer_authority(data, inventory["agentEnvelope"])
        require(identity(pid) == watcher and policy() == data and command(pid) == digest
                and measured(data, digest, peak) == required)

    scheduler.persist(PEERS, dict(boot=data["boot"], bookings=rows), verify)
    return True


def booking(watcher):
    pid, peak = watcher
    current = identity(pid)
    rows = outstanding()
    row, = [item for item in rows.values() if item["watchdog"] == current]
    data = policy()
    receipt = office.receipt(local.machine, allow_released=True)
    decision = peer_authority(data, receipt)
    digest = command(pid)
    require(row["bytes"] == peak and row["command"] == digest
            and row["profiles"] == data["profiles"][digest]
            and measured(data, digest, peak) == row["millicores"])
    deadline = min(receipt["validUntilMono"], data["mono"] + 6,
                   *(office.uint(pin["expiresMonoNs"]) / 1_000_000_000 for pin in row["profiles"]))
    expires = min(data["expiresAt"], decision["expiresAt"])
    require(time.monotonic() < deadline and time.time_ns() < expires * 1_000_000)
    return rows, row, deadline, expires


def launch_capacity(pid, watcher):
    data = policy()
    rows, row, _, _ = booking(watcher)
    idle = measure(data["server"], rows, row["watchdog"])
    require(policy() == data)
    return dict(boot=data["boot"], safe=True, mono=time.monotonic(),
                idleMillicores=idle, requiredMillicores=row["millicores"])


def launch_grant(pid, watcher, required):
    # Inner exec verifies the exact existing watchdog booking, never adds one.
    _, row, deadline, expires = booking(watcher)
    require(row["millicores"] == required)
    return dict(durable=True, boot=office.BOOT.read_text().strip(), mono=time.monotonic(),
                pid=pid, watchdog=watcher[0], millicores=required, deadline=deadline, expiresAt=expires)


def proof(receipt, **values):
    return dict(boot=receipt["boot"], reservationId=receipt["reservationId"],
                mono=time.monotonic(), **values)


def authority(receipt):
    data = policy(grant=False)
    require(binding(data) == receipt["authorityHash"]
            and data["environmentId"] == receipt["environmentId"]
            and data["reservationId"] == receipt["reservationId"]
            and data["server"] == receipt["server"] and data["mono"] >= receipt["cancelledMono"])
    return data


def committed_decision(data):
    offer = Path(data["publicationDirectory"]) / "agent-capacity.json"
    raw = office.read(offer).decode()
    decision = json.loads(raw, object_pairs_hook=unique)
    gate = offer.with_suffix(".json.sqlite")
    office.trusted(gate)
    with closing(sqlite3.connect(gate.as_uri() + "?mode=ro", uri=True, timeout=1)) as db:
        require(db.execute("PRAGMA journal_mode").fetchone() == ("delete",)
                and db.execute("SELECT decision FROM authority WHERE id=1").fetchone() == (raw,))
    return decision


def exclude(receipt):
    decision = committed_decision(authority(receipt))
    require(decision["state"] == "unsafe" and decision["environmentId"] == receipt["environmentId"])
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
    # Handback holds admit.lock. Persist the verified drain before the
    # supervisor can retire its evidence and the scheduler releases the debit.
    require(not outstanding(prune=True) and authority(receipt) == data)
    return proof(receipt, drained=True)
