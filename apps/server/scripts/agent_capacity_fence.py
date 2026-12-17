"""First use requires an independent, trusted root owner attestation.

Only the offline owner can establish first use and a full drain including
detached trees. Never infer either from missing files or an empty ledger.
"""
from contextlib import closing, contextmanager
import fcntl
import json
import os
from pathlib import Path
import sqlite3
import stat
import time

import agent_capacity_office as office
from agent_capacity_scheduler import fresh, require


def _validate(data):
    require(os.geteuid() == 0 and data["machine"] in office.HOSTS
            and data["machine"] == office.local_machine())
    boot = office.BOOT.read_text().strip()
    require(bool(boot))
    fresh(data, boot)
    environment = data["environmentId"]
    require(type(environment) is str and environment.isprintable()
            and environment.strip() == environment and bool(environment))
    require(data["firstUse"] is True and data["supervised"] is True
            and data["drained"] is True and data["processRoots"] == []
            and data["peerRoots"] == [])
    for field in ("publicationDirectory", "ledger"):
        path = Path(data[field])
        require(path.is_absolute() and path.resolve(strict=True) == path)
    identity = data["ledgerIdentity"]
    require(type(identity) is list and len(identity) == 2
            and all(type(n) is int and n >= 0 for n in identity))


def _trusted(path):
    meta = office.trusted(path)
    require(meta.st_nlink == 1)
    return meta


@contextmanager
def publisher(data):
    """Take the same lock as owner.exclusive, without creating it."""
    _validate(data)
    directory = Path(data["publicationDirectory"])
    parent = office.trusted(directory, stat.S_ISDIR)
    lock = directory / ".agent-capacity.lock"
    with office.opened(lock) as handle:
        fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)

        def check():
            require(os.path.samestat(parent, office.trusted(directory, stat.S_ISDIR))
                    and os.path.samestat(os.fstat(handle.fileno()), _trusted(lock)))

        check()
        yield check


def _unique(items):
    result = dict(items)
    require(len(result) == len(items))
    return result


def _ledger(path, data):
    meta = path.lstat()
    require(stat.S_ISREG(meta.st_mode) and meta.st_nlink == 1
            and [meta.st_dev, meta.st_ino] == data["ledgerIdentity"])


def _connect(path):
    return closing(sqlite3.connect(path.as_uri() + "?mode=rw", uri=True, timeout=0))


@contextmanager
def first_use(data):
    """Under publisher then admit.lock, drain readers before fencing claims."""
    _validate(data)
    offer = Path(data["publicationDirectory"]) / "agent-capacity.json"
    gate = offer.with_suffix(".json.sqlite")
    ledger = Path(data["ledger"])
    decision_meta, gate_meta = _trusted(offer), _trusted(gate)
    raw = office.read(offer).decode()
    decision = json.loads(raw, object_pairs_hook=_unique)
    require(decision["state"] == "unsafe" and decision["environmentId"] == data["environmentId"])
    _ledger(ledger, data)
    with _connect(gate) as authority, _connect(ledger) as claims:
        authority.execute("BEGIN EXCLUSIVE")
        require(authority.execute("PRAGMA journal_mode").fetchone() == ("delete",))
        claims.execute("BEGIN IMMEDIATE")
        require(claims.execute("SELECT type FROM sqlite_schema WHERE name='agent_admission'")
                .fetchall() == [("table",)])

        def verify():
            _validate(data)
            require(authority.in_transaction and claims.in_transaction
                    and os.path.samestat(decision_meta, _trusted(offer))
                    and os.path.samestat(gate_meta, _trusted(gate))
                    and office.read(offer).decode() == raw
                    and authority.execute("SELECT id, decision FROM authority").fetchall() == [(1, raw)])
            _ledger(ledger, data)
            require(claims.execute("SELECT 1 FROM agent_admission LIMIT 1").fetchone() is None)
            return dict(machine=data["machine"], boot=data["boot"], mono=time.monotonic(),
                        firstUse=True, excluded=True, durable=True, count=0, drained=True)

        verify()
        yield verify
