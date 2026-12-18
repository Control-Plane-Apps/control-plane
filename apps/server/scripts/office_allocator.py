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
    "Office-1": "bfa4054f638e2adb2e24af57ae3fbfc1169709a62e8265be4229ddf969326b80",
    "Office-2": "ff49826ba6db9dc9c818f54ab768ba1ef9e5b370b294a1e473da2e7662fd38bd",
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


def reserve(db, local, pid, peak, direct, generation, residual, cpu, sample):
    db.execute("BEGIN IMMEDIATE")
    try:
        start = birth(pid)
        require(start and min(uint(cpu), uint(peak)) > 0, "watchdog unavailable")
        boot = office.BOOT.read_text().strip()
        jobs = active(db, local, boot, True)
        finish = measure(db, jobs, boot)
        current, report, inv, idle = sample()
        require(boot == current, "boot changed")
        require(report["generation"] == generation and report["boot"] == boot == inv["boot"],
                "stale generation")
        residual = min(residual, uint(report["checkedRoom"]))
        credit, usage = finish()
        idle = remaining(jobs, report, inv, idle, usage)
        # The broker's live matched inventory already includes this watchdog.
        for thread, memory, cores in db.execute("SELECT thread_id,peak_bytes,peak_millicores FROM agent_admission"):
            require(min(uint(memory), uint(cores)) > 0, "unknown agent demand")
            residual -= max(0, memory - credit.get(thread, {}).get("bytes", 0))
            idle -= max(0, cores - credit.get(thread, {}).get("millicores", 0))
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
    readings = ""
    if machine == "Office-2":
        helper = "/home/cpagent/.local/bin/nickpc-capacity:" + helper
        readings = "BindReadOnlyPaths=/home/cpagent/architecture-inputs/host-readings.txt\n"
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
{readings}BindPaths={ledger} {ledger}-wal {ledger}-shm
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
