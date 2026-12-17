"""Explicit offline provisioning only. Never called by admission or recovery.

The host owner must supply first_use() under admit.lock. It must fence publication,
claim ingress and peer launches until unlock, verify first use independently of
file absence, read durable claims and attest a full drain including peer trees.
Ordinary handback proofs depend on an existing receipt and peer inventory and
cannot establish these facts on an unprovisioned host.
"""
from copy import deepcopy
import json
import os
import stat
import tempfile
import time

import agent_capacity_fence as fence
import agent_capacity_scheduler as scheduler
from agent_capacity_scheduler import fresh, require


def _absent(path):
    try:
        path.lstat()
    except FileNotFoundError:
        return
    raise FileExistsError(str(path))


def _publish(path, record, verify):
    # Stage complete bytes on the same filesystem. link never replaces an
    # existing name, even a dangling symlink inserted after the last check.
    with tempfile.NamedTemporaryFile(dir=path.parent, prefix=".initial-") as output:
        output.write(json.dumps(record).encode())
        output.flush()
        os.fsync(output.fileno())
        verify()
        os.link(output.name, path, follow_symlinks=False)
        return os.fstat(output.fileno())


def initialize(client, evidence=None):
    """Create an inactive envelope and empty inventory once, under the host lock."""
    require(type(evidence) is dict and evidence["machine"] == client.machine)
    data = deepcopy(evidence)
    with (fence.publisher(data) as publisher_check, client.locked() as check,
          client.host.first_use(data) as observe):
        office, machine = client.office, client.machine
        envelope, peers = client.path, client.host.PEERS
        require((client.lock, envelope) == scheduler.paths(machine))
        require(envelope == office.receipt_path(machine))
        require(peers == envelope.with_name(office.HOSTS[machine][0] + "-agent-peers.json"))
        boot = office.BOOT.read_text().strip()
        require(bool(boot) and office.local_machine() == machine)
        parent = office.trusted(envelope.parent, stat.S_ISDIR)
        released = dict(machine=machine, boot=boot, released=True)
        created = inventory = None

        def verify():
            check()
            observed = time.monotonic()
            publisher_check()
            _absent(client.host.POLICY)
            require(data == evidence)
            proof = observe()
            require(proof["machine"] == machine and office.local_machine() == machine
                    and office.BOOT.read_text().strip() == boot)
            require(all(proof[key] is True for key in ("firstUse", "excluded", "durable", "drained"))
                    and office.uint(proof["count"]) == 0)
            require(os.path.samestat(parent, office.trusted(envelope.parent, stat.S_ISDIR)))
            if created is None:
                _absent(envelope)
            else:
                require(os.path.samestat(created, office.trusted(envelope))
                        and client.current() == released)
            if inventory is None:
                _absent(peers)
            else:
                require(os.path.samestat(inventory, office.trusted(peers))
                        and client.host.peers() == dict(boot=boot, bookings={}))
            check()
            fresh(proof, boot)
            require(proof["mono"] >= observed)

        _absent(envelope)
        _absent(peers)
        directory = os.open(envelope.parent, os.O_DIRECTORY | os.O_RDONLY | os.O_NOFOLLOW)
        try:
            require(os.path.samestat(parent, os.fstat(directory)))
            # A partial start leaves a released debit and missing inventory.
            # Never roll it back or silently finish it on a later attempt.
            created = _publish(envelope, released, verify)
            os.fsync(directory)
            inventory = _publish(peers, dict(boot=boot, bookings={}), verify)
            os.fsync(directory)
            verify()
            return released
        finally:
            os.close(directory)
