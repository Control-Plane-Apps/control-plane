"""Office CPU adapter. The boot-local receipt IS the debit, even after a crash.

The host owns initial inactive provisioning and agent_capacity_hooks.py.
capacity() checks policy and identities under admit.lock and reports room
net of peer commitments, before this debit. Peer grants must persist inside
the callback under that lock. Exclusion fences publication and claim ingress.
"""
from contextlib import contextmanager
import fcntl
import json
import os
from pathlib import Path
import secrets
import tempfile
import time


def paths(machine):
    key = {"Office-1": "office1", "Office-2": "nickpc"}[machine]
    return Path(f"/var/lib/{key}-ci/admit.lock"), Path(f"/run/{key}-agent-envelope.json")


def installed(office, machine):
    host = office.installed(office.HOSTS[machine][0], "agent_capacity_hooks")
    require(all(callable(getattr(host, k, None)) for k in
                ("capabilities", "launch_capacity", "launch_grant")))
    return Scheduler(office, machine, host)


def require(ok):
    if not ok:
        raise ValueError("Office CPU admission closed")


def fresh(proof, boot):
    stamp = proof["mono"]
    require(proof["boot"] == boot and type(stamp) in (int, float)
            and stamp > 0 and 0 <= time.monotonic() - stamp < 6)


def persist(path, new, check):
    payload = json.dumps(new, allow_nan=False).encode()
    require(len(payload) < 1024 ** 2)
    fd, name = tempfile.mkstemp(dir=path.parent, prefix=".cpu-")
    try:
        with os.fdopen(fd, "wb") as output:
            output.write(payload)
            output.flush()
            os.fsync(output.fileno())
        check()
        os.replace(name, path)
        directory = os.open(path.parent, os.O_DIRECTORY | os.O_RDONLY)
        try:
            os.fsync(directory)
        finally:
            os.close(directory)
        return new
    finally:
        Path(name).unlink(missing_ok=True)


class Scheduler:
    def __init__(self, office, machine, host):
        self.office = office
        self.machine = machine
        self.host = host
        self.lock, self.path = paths(machine)

    @contextmanager
    def locked(self):
        require(os.geteuid() == 0)
        with self.office.opened(self.lock) as handle:
            fcntl.flock(handle, fcntl.LOCK_EX)

            def check():
                require(os.path.samestat(self.office.trusted(self.lock), os.fstat(handle.fileno())))

            check()
            yield check

    def current(self):
        return self.office.receipt(self.machine, allow_released=True)

    def ready(self):
        caps = self.host.capabilities()
        require(all(caps.get(k) is True for k in ("cpu", "inventory", "claims", "exclusion", "drain")))
        require(all(callable(getattr(self.host, k, None)) for k in
                    ("capacity", "exclude", "claims", "drain")))

    def recover(self):
        with self.locked():
            return self.current()

    def commit(self, check, old, new, proofs=()):
        def verify():
            check()
            require(self.current() == old)
            if not old.get("released") and not new.get("released") and not new.get("cancelling"):
                require(old["validUntilMono"] > time.monotonic())
            for proof in proofs:
                fresh(proof, old["boot"])

        return persist(self.path, new, verify)

    def issue(self, config):
        with self.locked() as check:
            old = self.current()
            require(old.get("released") is True)
            return self.reserve(config, old, check)

    def renew(self, config, reservation_id):
        with self.locked() as check:
            old = self.current()
            require(reservation_id and old.get("reservationId") == reservation_id)
            return self.reserve(config, old, check)

    def ensure(self, config, authority=None):
        with self.locked() as check:
            def verify():
                check()
                if authority is not None:
                    authority()

            verify()
            return self.reserve(config, self.current(), verify, reuse=True)

    def reserve(self, config, old, check, reuse=False):
        office = self.office
        office.owner_gates(config)
        self.ready()
        identity = {k: config[k] for k in ("machine", "boot", "environmentId", "envelope")}
        require(identity["machine"] == self.machine and identity["boot"] == old["boot"]
                and isinstance(identity["environmentId"], str) and identity["environmentId"].strip()
                and not old.get("cancelling"))
        issuing = old.get("released") is True
        if not issuing:
            require(old["validUntilMono"] > time.monotonic()
                    and all(old[k] == v for k, v in identity.items()))
        measured = time.monotonic()
        sample = self.host.capacity(config, old)
        fresh(sample, old["boot"])
        require(sample["mono"] >= measured)
        server, writer = sample["server"], sample["writer"]
        for pair in (server, writer):
            require(isinstance(pair, list) and len(pair) == 2 and all(office.uint(n) > 0 for n in pair))
        envelope = identity["envelope"]
        require(sample["safe"] is True and config["processServer"] == dict(pid=server[0], start=str(server[1]))
                and office.uint(sample["availableMillicores"]) >= envelope["millicores"]
                and office.uint(sample["availableBytes"]) >= envelope["bytes"])
        now = time.monotonic()
        until = sample["mono"] + 6
        if issuing:
            new = dict(identity, reservationId=secrets.token_hex(16), server=server, writer=writer,
                       cpuReservedMillicores=envelope["millicores"], committedMono=now, validUntilMono=until)
            if "authorityHash" in sample:
                new["authorityHash"] = sample["authorityHash"]
        else:
            require(server == old["server"] and old["validUntilMono"] > now)
            # Allow inventory and controller to acknowledge a stable revision.
            if reuse and writer == old["writer"] and old["validUntilMono"] > now + 2:
                check()
                return old
            new = office.renewal(old, writer, until)
        return self.commit(check, old, new, (sample,))

    def cancel(self, reservation_id):
        with self.locked() as check:
            old = self.current()
            require(reservation_id and old.get("reservationId") == reservation_id)
            if old.get("cancelling"):
                return old
            return self.commit(check, old, dict(old, cancelling=True, cancelledMono=time.monotonic(), validUntilMono=0))

    def handback(self, reservation_id):
        with self.locked() as check:
            old = self.current()
            require(old.get("cancelling") is True and old["reservationId"] == reservation_id)
            self.ready()
            proofs = []
            for hook, flag in ((self.host.exclude, "excluded"), (self.host.claims, "durable"),
                               (self.host.drain, "drained")):
                observed = time.monotonic()
                proof = hook(old)
                fresh(proof, old["boot"])
                require(proof["mono"] >= observed)
                require(proof["reservationId"] == reservation_id and proof[flag] is True)
                if flag == "durable":
                    require(self.office.uint(proof["count"]) == 0)
                proofs.append(proof)
            released = dict(machine=self.machine, boot=old["boot"], released=True)
            return self.commit(check, old, released, proofs)

    def peer_locked(self, idle, inventory, grant):
        self.ready()
        require(inventory.get("unknown", False) is False
                and inventory["agentEnvelope"]["machine"] == self.machine)
        return grant(self.office.peer_cpu(idle, inventory))

    def peer(self, idle, inventory, grant):
        with self.locked():
            return self.peer_locked(idle, inventory, grant)
