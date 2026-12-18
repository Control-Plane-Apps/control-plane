"""Control Plane's stock 121C adapter. All database access runs as cpagent."""
from contextlib import closing
import hashlib
import json
import os
from pathlib import Path
import re
import socket
import sqlite3
import stat
import struct
import sys
import time

sys.path.insert(0, str(Path(__file__).resolve().parent))
import agent_capacity_office as office
from agent_capacity_office import require, uint
from office_launch_broker import profile

DEMAND = {
    "Office-1": "6d973a3e0311cf9134742b848c3561db1471e6e11ed43fe93f5ac7db6cb1ee1f",
    "Office-2": "46e905a9c2dd524be52a371550be9521f7d2ebf3ae87ba3d1b9af582299c1e1a",
}
STOCK = {
    "Office-1": "69ed85de6801a3886d6aff5679b86c68f59c6bdfa77a68a2371c3f6ff55ffbb3",
    "Office-2": "f00e8f17a0915757e031e97f99b8917e8e526498b2eafff570157d82bb93bc9d",
}

# Insert immediately before stock returns a service grant or begins placement.
# No root import of the allocator, user database, wrapper or job environment.
HOOK = '''
        original_cap = cap
        def reserve(residual):
            import pwd
            user = pwd.getpwnam('cpagent')
            if user.pw_uid != uid or uid == 0 or residual < 0:
                return False
            # The root broker cannot see home. Only systemd can own this
            # socket. One sequenced packet binds the reply to this booking.
            import stat
            endpoint = Path('/run/KEY-allocator.sock')
            meta = endpoint.lstat()
            if meta.st_uid or not stat.S_ISSOCK(meta.st_mode) or stat.S_IMODE(meta.st_mode) != 0o600:
                return False
            started = int((proc/'stat').read_text().rsplit(')',1)[1].split()[19])
            deadline = time.monotonic_ns() + 5_000_000_000
            request = json.dumps([pid, started, peak, source, status['generation'], residual, deadline]).encode()
            with socket.socket(socket.AF_UNIX, socket.SOCK_SEQPACKET) as peer:
                peer.settimeout(5)
                peer.connect(str(endpoint))
                credentials = struct.unpack('3i',peer.getsockopt(socket.SOL_SOCKET,socket.SO_PEERCRED,12))
                if credentials[:2] != (1,0) or not os.path.samestat(meta,endpoint.lstat()):
                    return False
                if len(request)>256 or peer.send(request)!=len(request):
                    return False
                reply = peer.recv(268)
                if len(reply) != len(request)+11 or reply[8:] != b'ok:'+request:
                    return False
                slack = int.from_bytes(reply[:8], 'big')
                if slack > residual:
                    return False
            d.require_writer(status)
            if time.monotonic_ns() >= deadline or int((proc/'stat').read_text().rsplit(')',1)[1].split()[19]) != started:
                return False
            current = c.collect((pid,peak))
            latest = d.sample(other=current)
            next_mode,next_cap = d.decide(latest)
            d.require_writer(status)
            # The ledger has already subtracted pending agent growth. Spend
            # only the remaining slack, once per independent constraint.
            growth = latest['protected'] - s['protected']
            service = latest['used'] - s['used'] + latest['swap_charge'] - s['swap_charge']
            resident = latest['dev'] - s['dev']
            loss = growth + max(service, resident, resident + original_cap - next_cap)
            return (current[source].get('matched') and not current['unknown']
                    and next_mode == mode and loss <= slack
                    and (source != 'direct' or expected[1]+limit <= cap + next_cap - original_cap)
                    and time.monotonic_ns() < deadline
                    and latest['host'] == s['host'] and d.read_json(d.STATUS)==status
                    and d.limits()==(high,hard) and not d.HOLD.exists()
                    and d.ACTIVE.is_file() and proc.stat().st_uid==uid
                    and (proc/'cgroup').read_text().strip()==group)
'''


def render(machine, stock):
    require(hashlib.sha256(stock).hexdigest() == STOCK[machine], "unsupported stock broker")
    source = stock.decode()
    service = "            return s['dev']+other['service']['growth']<=min(high,cap) and other['service']['count']>0"
    direct = "        if not probe:\n            d.transition()"
    mark = "        if group=='0::/system.slice/control-plane-agent.service':"
    require(all(source.count(k) == 1 for k in (service, direct, mark)), "unknown stock path")
    source = source.replace(mark, HOOK.replace("KEY-allocator", office.HOSTS[machine][0] + "-allocator") + mark).replace(service, service + """ and (
                probe or reserve(min(min(high,cap)-s['dev'],hard-s['used']-d.GUARD-s['swap_charge'])-s['protected']))""")
    return source.replace(direct, """        if not probe:
            if not reserve(min(expected[0]-s['dev'],expected[1]-s['used']-d.GUARD-s['swap_charge'],
                               cap-limit-s['dev'])-s['protected']):
                return False
            d.transition()""").encode()


def policy(local):
    require(os.geteuid() != 0, "allocator must run unprivileged")
    root = local.directory
    require(Path(__file__) == root / "office_allocator.py", "wrong adapter")
    office.trusted(Path(__file__))
    config = json.loads(office.read(root / "allocator.json"))
    require(config["machine"] == local.machine and config["protocol"] == 123
            and uint(config["jobMillicores"]) > 0, "invalid CPU forecast")
    ledger = Path(config["ledger"])
    require(ledger.name == "state.sqlite" and ledger.is_absolute() and ledger.resolve(strict=True) == ledger
            and ledger.stat().st_uid == os.getuid() and ledger.is_file(), "wrong ledger")
    require(hashlib.sha256(office.read(root / "demand.py")).hexdigest() == DEMAND[local.machine],
            "unsupported demand controller")
    original = office.read(root / "broker.py.stock")
    require(office.read(root / "broker.py") == render(local.machine, original), "broker hook missing")
    return ledger, config["jobMillicores"]


def connect(ledger):
    db = sqlite3.connect(ledger.as_uri() + "?mode=rw", timeout=0, uri=True)
    db.execute("PRAGMA trusted_schema=OFF")
    return db


def birth(pid):
    try:
        fields = Path("/proc", str(pid), "stat").read_text().rsplit(")", 1)[1].split()
    except FileNotFoundError:
        return None
    return None if fields[0] in ("Z", "X") else uint(int(fields[19]))


def active(db, local, boot, prune=False):
    rows = []
    for row in db.execute("SELECT boot,pid,birth,peak_bytes,peak_millicores,generation,granted,direct FROM office_admission"):
        session, pid, start, memory, cpu, generation, granted, direct = row
        require(min(uint(pid), uint(start), uint(memory), uint(cpu)) > 0 and direct in (0, 1)
                and generation and granted > 0, "invalid reservation")
        if session == boot:
            if birth(pid) == start:
                rows.append(row)
                continue
            if direct:
                prefix = "office1work" if local.key == "office1" else "nickwork"
                scope = office.ROOT / (prefix + ".slice") / f"{prefix}{pid}.scope"
                try:
                    if (scope / "cgroup.procs").read_text().strip():
                        rows.append(row)
                        continue
                except FileNotFoundError:
                    require(not scope.exists(), "unknown scope")
        if prune:
            db.execute("DELETE FROM office_admission WHERE boot=? AND pid=? AND birth=?", row[:3])
    return rows


def counters(roots):
    # Attribute each stable process once. A nested memcap watchdog and
    # descendants belong to the job, never to the provider that launched it.
    import agent_capacity_processes as processes
    reader = processes._Linux()
    seen = {}
    for root, start in roots.items():
        if birth(root) != start:
            continue
        queue = [root]
        for pid in queue:
            require(pid not in seen, "overlapping process trees")
            try:
                row = reader.read(pid)
                if pid == root:
                    require(int(row.start) == start, "recycled process")
                children = reader.children(pid)
                private = 0
                if (Path("/proc", str(pid), "cgroup").read_text().strip()
                        == "0::/system.slice/control-plane-agent.service"):
                    fields = Path("/proc", str(pid), "smaps_rollup").read_text().splitlines()
                    values = {line.split(":")[0]: int(line.split()[1]) for line in fields
                              if line.startswith(("Private_Dirty:", "Anonymous:", "Private_Clean:"))}
                    private = min(values["Private_Dirty"], values["Anonymous"]) * 1024
                require(birth(pid) == int(row.start), "process changed")
                seen[pid] = (root, row.start, row.cpu, private)
                queue.extend(child for child in children if child not in roots)
            except (FileNotFoundError, ProcessLookupError):
                continue
    return seen


def measure(db, jobs, boot):
    providers = list(db.execute("""SELECT p.thread_id,p.request_id,p.pid,p.birth
        FROM office_provider p JOIN agent_admission a USING(thread_id,request_id)
        WHERE a.running=1 AND p.boot=?""", (boot,)))
    pins = [(r[1], r[2]) for r in jobs] + [(r[2], r[3]) for r in providers]
    roots = dict(pins)
    require(len(roots) == len(pins), "duplicate process identity")
    started = time.monotonic()
    before = counters(roots)

    def finish():
        final = counters(roots)
        elapsed = time.monotonic() - started
        require(0 < elapsed < 5, "invalid observation")
        rate = os.sysconf("SC_CLK_TCK")
        usage = {pid: [0, 0] for pid in roots}
        for pid, (root, start, ticks, private) in final.items():
            old = before.get(pid)
            if old and old[:2] == (root, start) and root in final and root in before:
                usage[root][0] += min(private, old[3])
                usage[root][1] += uint(ticks - old[2])
        for row in usage.values():
            row[1] = int(row[1] * 1000 / (elapsed * rate))
        return ({thread: dict(requestId=req, bytes=usage[pid][0], millicores=usage[pid][1])
                 for thread, req, pid, _ in providers}, usage)
    return finish


def remaining(rows, report, inventory, idle, usage):
    # Memory belongs to the stock watchdog/scope inventory. Until both
    # observations cover the booking, refuse instead of adding it twice.
    scopes = sum(row[7] for row in rows)
    service = [row for row in rows if not row[7]]
    require(uint(inventory["scopes"]) >= scopes
            and uint(inventory["service"]["count"]) >= len(service)
            and uint(inventory["service"]["peak"]) >= sum(row[3] for row in service),
            "stock inventory missing a live booking")
    for _, pid, _, _, cpu, generation, granted, _ in rows:
        require(report["generation"] != generation and report["mono"] > granted
                and inventory["ts"] > time.time() - (time.monotonic() - granted),
                "inventory predates reservation")
        idle -= max(0, cpu - usage[pid][1])
    return idle


def inspect(request, sample):
    local = profile()
    ledger, floor = policy(local)
    require(request["ledger"] == str(ledger), "split ledger")
    boot = office.BOOT.read_text().strip()
    records = {}
    with closing(connect(ledger)) as db:
        db.execute("BEGIN")
        jobs = active(db, local, boot)
        finish = measure(db, jobs, boot)
        machine, current, memory, idle, ttl = sample(records=records)
        deadline = time.monotonic() + ttl / 1000
        require(boot == current, "boot changed")
        credit, usage = finish()
        idle = remaining(jobs, records["report"], records["inventory"], idle, usage)
        require(policy(local) == (ledger, floor), "authority changed")
        meta = ledger.stat()
        issuer = json.dumps([records["report"]["writer"], meta.st_dev, meta.st_ino, floor])
        return machine, boot, memory, idle, int((deadline - time.monotonic()) * 1000), credit, issuer


def phase_slot(pid):
    # Optional memcap launch selector. The caller names a slot, never the
    # amount to credit. CP_JOB_PHASE is JSON [thread, request, phase,
    # zero-based nested index]. The stored estimate starts with the parent.
    prefix = b"CP_JOB_PHASE="
    values = [field[len(prefix):] for field in
              Path("/proc", str(pid), "environ").read_bytes().split(b"\0")
              if field.startswith(prefix)]
    if len(values) != 1:
        return None
    slot = json.loads(values[0])
    if (not isinstance(slot, list) or len(slot) != 4
            or not all(isinstance(v, str) and v for v in slot[:3])
            or type(slot[3]) is not int or slot[3] < 0):
        return None
    return tuple(slot)


def provider_chain(pid, started, providers):
    import agent_capacity_processes as processes
    reader = processes._Linux()
    chain = []
    seen = set()
    while pid > 1 and pid not in seen:
        seen.add(pid)
        row = reader.read(pid)
        if not chain and int(row.start) != started:
            return None
        chain.append((pid, int(row.start)))
        # Never cross a different provider to claim an ancestor's budget.
        if pid in providers:
            return chain
        pid = row.parent
    return None


def nested_matches(db, boot, bookings):
    # The broker has already charged each watcher to stock. Match under
    # the same writer lock as the grant, once per live nested slot. Keep
    # the original ledger intact so death or failed handoff restores the
    # full outstanding forecast without a second transaction.
    if not db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='agent_phase_demand'").fetchone():
        return {}
    providers = {r[0] for r in db.execute("SELECT pid FROM office_provider WHERE boot=?", (boot,))}
    if not providers:
        return {}
    matches = {}
    for session, pid, started, memory, cpu, *_ in bookings:
        if session != boot:
            continue
        try:
            if birth(pid) != started:
                continue
            slot = phase_slot(pid)
            if not slot:
                continue
            thread, request, phase, index = slot
            grant = db.execute("""
                SELECT p.pid,p.birth,d.estimate,d.bytes,d.millicores
                FROM agent_phase_demand d JOIN agent_admission a USING(thread_id,request_id)
                JOIN office_provider p USING(thread_id,request_id)
                WHERE d.thread_id=? AND d.request_id=? AND d.phase_id=? AND p.boot=?
                  AND d.released=0 AND a.running=1 AND a.peak_bytes>=d.bytes
                  AND a.peak_millicores>=d.millicores""", (thread, request, phase, boot)).fetchone()
            if not grant:
                continue
            latest = db.execute("""
                SELECT event_type,payload_json FROM orchestration_events
                WHERE aggregate_kind='thread' AND stream_id=? AND event_type IN
                ('thread.turn-start-requested','thread.turn-interrupt-requested',
                 'thread.session-stop-requested') ORDER BY sequence DESC LIMIT 1""",
                                (thread,)).fetchone()
            if not latest or latest[0] != "thread.turn-start-requested":
                continue
            payload = json.loads(latest[1])
            if not isinstance(payload, dict) or payload.get("messageId") != request:
                continue
            parts = json.loads(grant[2])
            if (not isinstance(parts, list) or index + 1 >= len(parts)
                    or not all(isinstance(part, list) and len(part) == 3
                               and isinstance(part[0], str) and part[0]
                               and uint(part[1]) and uint(part[2]) for part in parts)
                    or sum(part[1] for part in parts) != grant[3]
                    or sum(part[2] for part in parts) != grant[4]
                    or parts[index + 1][1:] != [memory, cpu]):
                continue
            chain = provider_chain(pid, started, providers)
            if not chain or chain[-1] != grant[:2]:
                continue
            # Two watchers naming one slot cannot each consume its credit.
            matches.setdefault(slot, (chain, memory, cpu))
        except (OSError, ValueError, RecursionError, TypeError):
            continue
    return matches


def reserve(db, local, pid, peak, direct, generation, residual, cpu, sample):
    db.execute("BEGIN IMMEDIATE")
    try:
        start = birth(pid)
        require(start and min(uint(cpu), uint(peak)) > 0, "watchdog unavailable")
        boot = office.BOOT.read_text().strip()
        jobs = active(db, local, boot, True)
        bookings = [*jobs, (boot, pid, start, peak, cpu)]
        matched = nested_matches(db, boot, bookings)
        # Exclude the incoming watchdog from the provider's resident credit.
        finish = measure(db, bookings if matched else jobs, boot)
        current, report, inv, idle = sample()
        require(boot == current, "boot changed")
        require(report["generation"] == generation and report["boot"] == boot == inv["boot"],
                "stale generation")
        residual = min(residual, uint(report["checkedRoom"]))
        credit, usage = finish()
        idle = remaining(jobs, report, inv, idle, usage)
        confirmed = nested_matches(db, boot, bookings) if matched else {}
        covered = {}
        for slot, evidence in matched.items():
            if confirmed.get(slot) != evidence:
                continue
            thread, request, _, _ = slot
            resident = credit.get(thread)
            if resident and resident.get("requestId") == request:
                previous = covered.get(thread, (0, 0))
                covered[thread] = previous[0] + evidence[1], previous[1] + evidence[2]
        # The broker's live matched inventory already includes this watchdog.
        for thread, memory, cores in db.execute("SELECT thread_id,peak_bytes,peak_millicores FROM agent_admission"):
            require(min(uint(memory), uint(cores)) > 0, "unknown agent demand")
            nested_bytes, nested_cpu = covered.get(thread, (0, 0))
            resident = credit.get(thread, {})
            residual -= max(0, memory - resident.get("bytes", 0) - nested_bytes)
            idle -= max(0, cores - resident.get("millicores", 0) - nested_cpu)
        require(residual >= 0 and idle >= cpu and birth(pid) == start, "capacity exhausted")
        require(time.monotonic() < report["deadline"], "expired launch observation")
        db.execute("INSERT INTO office_admission VALUES(?,?,?,?,?,?,?,?)",
                   (boot, pid, start, peak, cpu, generation, time.monotonic(), int(direct)))
        db.commit()
        return residual
    except BaseException:
        db.rollback()
        raise


def book(pid, started, peak, source, generation, residual, deadline):
    import agent_capacity_check as check
    local = profile()
    ledger, floor = policy(local)
    group = "non-systemd" if source == "direct" else "system.slice/control-plane-agent.service"

    def verify():
        proc = Path("/proc", str(pid))
        require(proc.stat().st_uid == os.getuid() and birth(pid) == started
                and (proc / "cgroup").read_text().strip() == "0::/" + group,
                "watchdog moved or replaced")

    verify()
    # A wrapper may raise, never lower, the trusted forecast.
    prefix = b"CP_JOB_MILLICORES="
    values = [int(v[len(prefix):]) for v in Path("/proc", str(pid), "environ").read_bytes().split(b"\0")
              if v.startswith(prefix)]
    require(len(values) <= 1, "ambiguous job demand")
    cpu = max([floor, *values])

    def sample():
        records = {}
        _, boot, room, idle, ttl = check.linux_room(watchdog=pid, records=records)
        verify()
        records["report"]["deadline"] = min(deadline / 1e9, time.monotonic() + ttl / 1000)
        require(policy(local) == (ledger, floor), "authority changed")
        records["report"]["checkedRoom"] = room
        return boot, records["report"], records["inventory"], idle

    with closing(connect(ledger)) as db:
        return reserve(db, local, pid, peak, source == "direct", generation, residual, cpu, sample)


def receive(peer):
    local = profile()
    endpoint = f"/run/{local.key}-allocator.sock"
    require(os.geteuid() != 0 and peer.family == socket.AF_UNIX
            and peer.type == socket.SOCK_SEQPACKET and peer.getsockname() == endpoint,
            "wrong booking endpoint")
    peer.settimeout(5)
    sender, uid, _ = struct.unpack("3i", peer.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12))
    require(uid == 0 and sender > 1, "untrusted booking peer")
    raw = peer.recv(257)
    require(0 < len(raw) <= 256, "invalid booking length")
    fields = json.loads(raw)
    require(type(fields) is list and len(fields) == 7, "invalid booking")
    pid, started, peak, source, generation, residual, deadline = fields
    require(min(uint(pid), uint(started), uint(peak)) > 0 and uint(residual) < 2**63
            and source in ("direct", "service") and re.fullmatch("[a-f0-9]{32}", generation)
            and 0 < uint(deadline) - time.monotonic_ns() <= 5_000_000_000, "invalid booking")
    unit = Path("/proc", str(sender), "cgroup").read_text().strip().split("/")[-1]
    require(re.fullmatch(f"{local.key}-reserve@[0-9]+-{pid}-{os.getuid()}[.]service", unit),
            "wrong broker instance")
    slack = book(*fields)
    reply = slack.to_bytes(8, "big") + b"ok:" + raw
    require(time.monotonic_ns() < deadline and peer.send(reply) == len(reply),
            "booking acknowledgement failed")


def unit(machine, kind):
    key = office.HOSTS[machine][0]
    if kind == "socket":
        return f"""[Unit]
PartOf=control-plane-agent.service
Before=control-plane-agent.service

[Socket]
ListenSequentialPacket=/run/{key}-allocator.sock
Accept=yes
SocketUser=root
SocketGroup=root
SocketMode=0600
RemoveOnStop=yes
"""
    require(kind == "service", "unknown unit")
    helper = "/home/cpagent/.local/bin/" + machine.lower() + "-capacity"
    if machine == "Office-2":
        helper = "/home/cpagent/.local/bin/nickpc-capacity:" + helper
    ledger = "/home/cpagent/control-plane-state/userdata/state.sqlite"
    return f"""[Unit]
PartOf=control-plane-agent.service

[Service]
User=cpagent
Group=cpagent
ExecStart=/usr/bin/python3 -IB /usr/local/lib/{key}-memory/office_allocator.py --receive
StandardInput=socket
StandardOutput=null
StandardError=journal
NoNewPrivileges=yes
CapabilityBoundingSet=
PrivateTmp=yes
ProtectSystem=strict
ProtectHome=tmpfs
ProtectControlGroups=yes
RestrictAddressFamilies=AF_UNIX
BindReadOnlyPaths={helper} /home/cpagent/tools/memcap
BindPaths={ledger} {ledger}-wal {ledger}-shm
UMask=0077
RuntimeMaxSec=6
"""


if __name__ == "__main__":
    if sys.argv[1:2] == ["--render"]:
        sys.stdout.buffer.write(render(sys.argv[2], Path(sys.argv[3]).read_bytes()))
    elif sys.argv[1:2] == ["--unit"]:
        sys.stdout.write(unit(sys.argv[2], sys.argv[3]))
    elif sys.argv[1:] == ["--receive"]:
        with socket.socket(fileno=0) as connection:
            receive(connection)
    else:
        sys.exit(64)
