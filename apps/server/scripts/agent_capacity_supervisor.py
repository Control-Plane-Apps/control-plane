"""Publish a supplied Office owner policy. Never initialize or infer approvals."""
import hashlib
import json
import os
import re
import time


def publish(client, directory, target, load):
    """Offline entry point. The trusted supervisor supplies a fresh reader."""
    import agent_capacity_owner as owner

    with owner.exclusive(directory):
        return publish_locked(client, directory, target, load, owner)


def revision(data):
    return json.dumps(data, sort_keys=True, allow_nan=False)


def source(host, path):
    """Use the installed hooks' private, root-owned file reader under isolated Python."""
    if not path.is_absolute() or path.resolve() == host.POLICY.resolve():
        raise ValueError("expected a separate supervisor source")
    return json.loads(host.private_bytes(path), object_pairs_hook=host.unique)


def bound(client, data):
    # Only the ID comes from the debit. All approvals and identity fields
    # remain mandatory in the independently supplied supervisor revision.
    receipt = client.current()
    if data["reservationId"] is None and not receipt.get("released"):
        return dict(data, reservationId=receipt["reservationId"])
    return data


def validate(client, directory, target, data, owner):
    require = owner.require
    host = client.host
    require(client.machine == target["machine"] and
            all(isinstance(target[k], str) and target[k].strip() and data[k] == target[k]
                for k in (*owner.IDENTITY, "owner")), "foreign supervisor")
    require(directory.is_absolute() and data["publicationDirectory"] == str(directory),
            "wrong publication directory")
    host.validate_policy(data, grant=False)
    binding = host.binding(data)
    receipt = client.current()
    require(receipt["boot"] == target["boot"] == host.peers()["boot"], "foreign boot")
    grant = data["hold"] is None
    if receipt.get("released") is True:
        require(data["reservationId"] is None, "unexpected reservation")
    else:
        require(all(receipt[k] == data[k] for k in
                    ("reservationId", "environmentId", "server", "envelope"))
                and receipt["authorityHash"] == binding, "foreign reservation")
        if grant:
            require(not receipt.get("cancelling") and receipt["validUntilMono"] > time.monotonic(),
                    "inactive reservation")
    require(type(data["profiles"]) is dict, "missing command approvals")
    if grant:
        owner.validate(data, target, owner.now_ms())
        host.validate_policy(data, grant=True)
        host.validate_history(data)
        for field in ("bytes", "millicores"):
            client.office.uint(data["pending"][field])
        for digest, pins in data["profiles"].items():
            require(re.fullmatch("[0-9a-f]{64}", digest) and type(pins) is list and pins,
                    "invalid command approvals")
            # The broker checks the actual requested peak again at grant time.
            for pin in pins:
                raw = host.private_bytes(host.measurement_path(pin["id"]))
                record = json.loads(raw, object_pairs_hook=host.unique)
                require(hashlib.sha256(raw).hexdigest() == pin["sha256"]
                        and record["command"] == digest
                        and all(record[k] == data[k] for k in (*owner.IDENTITY, "server"))
                        and client.office.uint(record["end"]) <= time.monotonic_ns()
                        < client.office.uint(pin["expiresMonoNs"]), "invalid command pin")
    return grant


def withdraw(host):
    """Called under admit.lock. Leave the receipt and all bookings intact."""
    host.POLICY.unlink(missing_ok=True)
    fd = os.open(host.POLICY.parent, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def publish_locked(client, directory, target, load, owner):
    """The owner already holds .agent-capacity.lock, including during refresh."""
    try:
        with client.locked() as check:
            return commit(client, directory, target, load, owner, check)
    except BaseException:
        owner.revoke(directory, target)
        raise


def commit(client, directory, target, load, owner, check):
    try:
        check()
        original = revision(load())
        data = bound(client, json.loads(original))
        grant = validate(client, directory, target, data, owner)
        # Drain any previous admission readers before changing their authority.
        owner.revoke(directory, target)
        check()
        validate(client, directory, target, data, owner)
        owner.require(revision(load()) == original, "supervisor changed")
        client.host.publish_policy(data)
        installed = client.host.publication_policy() if grant else client.host.policy(grant=False)
        owner.require(revision(installed) == revision(data) and revision(load()) == original, "supervisor changed")
        validate(client, directory, target, installed, owner)
        check()
        return installed
    except BaseException:
        withdraw(client.host)
        raise
