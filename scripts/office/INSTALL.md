# Thin memcap: install, verify, roll back (Office-1 and Office-2)

The new `memcap` (`scripts/office/memcap`) only runs a command in a systemd
scope with `MemoryMax`, `MemorySwapMax=0` and, when `wall_minutes` is given,
`RuntimeMaxSec`. The command runs at nice 19. No reservation socket, no
admission. Same CLI as before: `memcap <mem_gib> [wall_minutes] -- <command>`.

Install only after PR #241 is merged and 0.0.129 runs on the host, and only
when no job is running under the old memcap (check with `pgrep -af tools/memcap`).

## Order

The host-side Office controller
(`/usr/local/lib/office1-memory/agent_capacity_check.py:90`, outside the repo)
requires the old wrapper's reserve socket path, so the thin memcap and the
controller retirement ship together, per host, in this order:

1. Update the host to 0.0.129 (no capacity controller in the server).
2. Retire the host controller: stop and disable the `office-1-capacity` or
   `office-2-capacity` helper and its timer or service, and move
   `agent_capacity_check.py` aside so nothing calls it.
3. Install the thin memcap (step 1 below) and verify it (step 2 below).
4. Only then retire the reserve broker and the `*-reserve.socket` units.

Roll back in reverse: old memcap first (step 3 below), then the helpers.

## Before you start

- `agent_capacity_check.py` (`stock_access`) requires the wrapper to contain
  the reserve socket path and the root `memcap` path. With the thin wrapper in
  place, `office-1-capacity` / `office-2-capacity` fail with
  "missing stock wrapper". That is why the Order section retires them first.
- Office-2 has `/usr/local/lib/nickpc-memory/install-client.sh`. Do not run it
  after installing: it refuses (the `cmp` fails) but would otherwise put the
  old launcher back.
- Nothing in the 0.0.129 server reads or fingerprints `/home/cpagent/tools/memcap`
  (`backgroundCapacity.ts` and the Python launch helpers are deleted in #241).

Hosts, reached through the Mini:

```
ssh mac-mini 'ssh -oBatchMode=yes -oIdentitiesOnly=yes -oConnectTimeout=10 \
  -i ~/.ssh/id_ed25519_gaming_pc n@<ip> wsl.exe -d Ubuntu-24.04 -u root --exec /bin/bash -s' < script
```

- Office-1: 100.69.18.66 (cpagent uid 1000)
- Office-2: 100.113.198.26 (cpagent uid 1001)

Known old hashes of `/home/cpagent/tools/memcap` (2026-12-18):

- Office-1: `6d333be5618a57b82cb6fa4fa58b2620c458314411a4ecc3871f6ea0587b1efb`
- Office-2: `581d2988380943383033bf8fc62611d5c96bc531e5155232f49abfc36cdc6500`

## 1. Back up and replace (run as root in WSL, per host)

Copy the new file to the host first (for example to `/tmp/memcap.new`), then:

```bash
set -euo pipefail
T=/home/cpagent/tools/memcap
B=/home/cpagent/tools/memcap.pre-0.0.129
sha256sum "$T"                                  # compare with the hash above
[ -e "$B" ] || install -o cpagent -g cpagent -m 755 "$T" "$B"   # never overwrite a backup
bash -n /tmp/memcap.new
install -o cpagent -g cpagent -m 755 /tmp/memcap.new "$T.tmp"
mv -T "$T.tmp" "$T"                             # atomic swap, running jobs keep the old inode
sha256sum "$T" "$B"
```

Leave `/usr/local/lib/{office1,nickpc}-memory/memcap`, the broker and the
`*-reserve.socket` units alone here. They go in Order step 4.

## 2. Verify (run as cpagent)

```bash
sudo -u cpagent -i bash -s <<'EOF'
set -x
~/tools/memcap --scope-test
# expect: /user.slice/user-<uid>.slice/user@<uid>.service/app.slice/run-....scope 67108864

~/tools/memcap 1 5 -- sleep 1; echo "rc=$?"                       # expect rc=0
~/tools/memcap 1 .05 -- sleep 30; echo "rc=$?"                    # stopped after 3 s (RuntimeMaxSec), rc nonzero
~/tools/memcap 1 -- nice; echo                                    # expect 19
~/tools/memcap 1 -- sh -c 'exit 7'; echo "rc=$?"                  # expect rc=7

~/tools/memcap 2 25 -- sh -c 'cg=$(sed -n "s/^0:://p" /proc/self/cgroup);
  echo "$cg"; cat /sys/fs/cgroup$cg/memory.max /sys/fs/cgroup$cg/memory.swap.max'
# expect a run-*.scope path, then 2147483648, then 0

~/tools/memcap .1 -- python3 -c 'b = bytearray(400 << 20)'; echo "rc=$?"
# expect rc=137 (OOM kill inside the 100 MiB scope)

env -u XDG_RUNTIME_DIR ~/tools/memcap 1 -- sleep 1; echo "rc=$?"
# expect rc=0, no warning: same path as callers inside control-plane-agent.service
EOF
```

If any run prints `systemd scope unavailable, running WITHOUT a ... memory limit`,
the cpagent user manager is not reachable. Check
`loginctl show-user cpagent -p Linger` (should be `yes`) and
`cat /sys/fs/cgroup/user.slice/user-<uid>.slice/user@<uid>.service/cgroup.controllers`
(must include `memory`; both hosts had `cpu memory pids` on 2026-12-18).

## 3. Roll back (run as root in WSL, per host)

```bash
set -euo pipefail
T=/home/cpagent/tools/memcap
B=/home/cpagent/tools/memcap.pre-0.0.129
install -o cpagent -g cpagent -m 755 "$B" "$T.tmp"
mv -T "$T.tmp" "$T"
sha256sum "$T"                                  # must match the old hash above
sudo -u cpagent /home/cpagent/tools/memcap --scope-test     # old tool: probes the reserve socket
```

The old wrapper needs the reserve socket and broker still installed
(`/run/office1-reserve.sock` on Office-1, `/run/nickpc-reserve.sock` on
Office-2), so roll back before removing those.
