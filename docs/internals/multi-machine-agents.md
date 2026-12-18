# Multi-machine agents

A coordinator (or a standing agent) can start one-off agents on another machine linked to its own
server. Where a new agent runs follows a server-owned
setting. Code: `apps/server/src/agentMachines/` and `apps/server/src/mcp/toolkits/agents/`.

## What exists today

- **One server, one event log.** A Project and its threads belong to one environment
  ([remote](./remote.md)). Servers never call each other; only clients hold connections to several.
  So `cp_agent_create` can only dispatch to the local engine (`handlers.ts`).
  The same link also carries the user's Assistant across servers: see
  [Assistant reach across servers](./assistant-cross-server-reach.md).
- **Client load balancing is invisible to the server.** `loadBalancingEnabled` and
  `loadBalancingWeights` are client settings that pick an environment for a composer draft
  (`ChatView.tsx`, `load-balancing.ts`). An MCP call has no client, so agent placement needs
  server-owned settings.
- **Every server already exposes an authenticated HTTP surface:** `GET /api/orchestration/shell`,
  `GET /api/orchestration/threads/:id`, `POST /api/orchestration/dispatch`
  (`orchestration/http.ts`), scoped `orchestration:read` and `orchestration:operate`. The `t3
project` CLI already drives a server this way.
- **Results are a local ledger.** `AgentCompletionReactor` reads finished requests from the local
  projection, appends `cp-push:<agent>:<request>` into the recipient, and starts it when idle. The
  destination checks admission in the transaction that starts the new agent.
- **T3 Connect is off** (`forkFeatures.ts`); machines reach each other over Tailscale and pairing
  links.

## Model

The coordinator's server (the **home**) is an HTTP client of a **peer** server. A remote agent is
a normal thread in a matching Project on the peer, so it runs and shows in that machine's UI like
any thread. The home keeps a **remote agent registry** so it can list, read, stop, message and
collect results. Nothing is added to the peer, so any peer that serves the three routes works.

## Settings

Server-owned, on `ServerSettings.agentPlacement` (schema in a fork-owned contracts module so the
upstream settings file gains one line). Defaults keep today's behaviour.

```ts
agentPlacement: {
  mode: "local" | "single" | "balanced" | "priority"; // default "local"
  machineOrder?: readonly string[]; // default ["local"]
  projectMachineOrders?: Record<string, readonly string[]>; // keyed by the home Project id
  singleMachineId: string | null; // "single": a machine id, or "local"
  localPreference: 0 | 25 | 50 | 100; // zero means Manual only in balanced mode
  allowLocalFallback: boolean; // default true
  machines: Record<
    string,
    {
      // keyed by the peer's environmentId
      label: string;
      baseUrl: string; // https, or http to a loopback/private/tailnet host
      enabled: boolean;
      preference: 0 | 25 | 50 | 100;
    }
  >;
}
```

- **`machines` is a per-entry map in the patch,** like `usageLimitSources`: `null` removes an
  entry. A whole array would be replaced by a patch and race with link and unlink. The token is
  bound to the machine id, and it is sent only after the peer's descriptor proves that id, so a
  patched `baseUrl` cannot redirect it to another server.
- **Legacy preferences.** Positive values have equal standing. Zero excludes a machine from balanced ranking. A named target or the separate local fallback setting can still select it.
- **The bearer token is never in settings.** It lives in `ServerSecretStore` under
  `agent-machine-token-<base64url(id)>` (the id comes from the peer, so it is encoded like
  `usageLimitSourceSecretName`) and is never returned over RPC. Unlink and failed link delete it.
- **`agentMachines` RPC** (`link`, `unlink`, `check`; scope `orchestration:operate`). `enabled`
  and `preference` are ordinary settings patches.
  `link` takes a pairing link and an optional `baseUrl` override (the link's address may not be
  reachable from the home). It exchanges the credential at `/oauth/token` with
  `scope=orchestration:read orchestration:operate` and a `client_label` naming the home, reads
  `/.well-known/t3/environment` for the id, label and versions, refuses a peer whose
  `orchestrationProtocolVersion` differs, stores the token and adds the entry (keeping an existing
  entry's `enabled`, `preference` and name). `unlink` removes the entry and token and marks that
  machine's agents lost. `check` probes each machine and returns status, token expiry, renewal
  state and, per local Project, whether the peer has a matching Project. `link` takes an optional
  `expectedId`: relinking refuses a pairing link for any other machine.
- **Machine links.** Only a token born from a pairing link made for machine linking can renew:
  session subject `agent-machine:<holder id>` (tagged, minted when the holder is known: link back,
  one-click relink) or `agent-machine-link` (untagged: Agent machines, **Create link**, or
  `t3 pair --machine-link`). Migration 59 tags 0.0.91 link sessions as untagged:
  `one-time-token`, bearer, exact read and operate scopes, not revoked, and either the labels this
  fork gave them (`Agent placement from`/`Link back from`) or user agent `node` (the server's own
  HTTP client; a pairing link's label replaces the fork's).
  A script with the same scopes (`Python-urllib`) is left alone. A general
  pairing link narrowed to read and operate still links, but its token never renews (Settings says
  so).
- **Link renewal, issuer** (`SessionStore.renewLink`, `linkTokenRoute.ts`). `POST
/api/agent-machine/renew` is bearer only (cookies dropped) and needs exactly read and operate
  scope and a machine-link subject. In one transaction it: refuses a tagged token with more than 10
  days left (or a third of a shorter lifetime, plus clock skew), records the parent in
  `agent_machine_link_renewals` so it renews at most once (a second try gets `already-renewed`),
  issues a child that keeps the parent's tag (the body's holder id is used only for an untagged
  original), and cuts the parent's stored expiry to a short grace (two minutes, less for a short
  lifetime; `verify` honours the stored expiry). The holder sends a random 128-bit `requestId`
  per renewal and reuses it on retries; a retry with the same id while the parent is in its grace
  gets the same child back (re-signed from its stored row, never a new session), so a lost answer
  does not cost the link. A request with any other id, or none, gets `already-renewed`. So a leaked token cannot mint children forever:
  if a thief renews first, the real holder's renewal is refused and it shows **Needs relink**, and
  the thief's child carries the holder's tag, so unlinking that machine revokes it. Refusals are
  409 `{ error: too-early | already-renewed | not-renewable }`.
- **Link renewal, holder** (`AgentMachines.renewDueTokens`, `AgentMachineLinkRenewalLive`). A
  new or untagged token is renewed at once (inside `link`, before link back uses it), so the issuer
  tags it; `too-early` means it is already tagged. After that each token renews when its window
  opens: identity pinned by descriptor, renew (retried up to 3 times, 2 seconds apart, on a
  timeout or reset, with the same request id), prove the new token with a shell read, store it
  (`issuedAt`, `renewedAt`, `tagged`), retire the old one after the grace (best effort: the issuer
  ends it anyway). Failures back off from a minute, doubling to an hour, never past expiry. 401 or
  403 or `already-renewed` stop renewal until a relink; `not-renewable` says the link must be
  remade with a machine link; 404 means the peer predates renewal. Token writes, renewal and unlink
  share one lock, so a renewal in flight cannot restore a token unlink removed. Test-only:
  `CP_TEST_LINK_TOKEN_TTL_SECONDS` shortens issued link tokens
  (`agentMachineLinkRenewal.integration.test.ts` runs two real servers at 24 seconds).
- **Revocation.** Unlinking a machine revokes every session tagged for it on this server and
  gives this machine's own token back to the peer (best effort). Revoking the client in Settings,
  Connections works too: renewal needs a token that still verifies.
- **Relink.** A row that needs relinking shows **Relink**. When the window is also connected to
  that machine it calls `server.agentMachinePairing` there (scope `access:write`, tagged for this
  machine) and relinks with `expectedId`, then links back; otherwise it opens the pairing dialog
  for that machine.
- **Link back trust.** `/api/reach` passes the token's subject to the host. A token tagged for a
  machine speaks only for that machine, and `link.back` needs a tagged token naming the caller, so
  a holder of another token cannot claim another machine's id. Relinking an existing link whose
  token was refused confirms over the new link, so the pairing link must point at the address
  already stored for that machine: a server elsewhere claiming the id cannot take the link over.
  Residual: an untagged token's first renewal names its holder on the holder's word; it happens
  right after linking.
- **The client Load balancing section is untouched.** It still governs composer drafts.

**UI.** A folded **Agent machines** section under Settings > Connections, built from
`FoldedSettingsSection`, `EnvironmentRow` and the preference `Select` used by Load balancing.
"Where new agents run" (This machine, One machine, Balance across machines), a machine picker for
One machine, a row per machine (this machine plus linked ones) with status, enabled switch and
preference, a fallback switch, and "Add machine" (pairing link). It edits the environment being
viewed, like Device hosts.

## Placement

The home gathers eligible machines and requests a fresh offer from each destination.
Disabled links, unavailable providers, failed authentication, missing checkouts, unmet Project
requirements and absent or stale capacity disqualify a candidate. Explicit names never fall back.
Local and single-machine modes retain their destination constraints. Balanced mode maximizes
the smaller of available memory divided by forecast memory and available CPU divided by
forecast CPU. Ties prefer this machine and then sort by environment ID. Fallback requires
an eligible local machine and the user's fallback setting.

**Priority order.** Settings > Connections > Agent machines lets the operator order candidates for
all Projects and override the list for an individual Project. A Project inherits the global order
after its override is cleared. The first ready listed machine wins, regardless of load. Skipped
machines and their reasons appear in the create result. If none qualify, creation fails. Standing
agents and retries of existing requests retain their existing placement.

Every automatic placement requires a checkout and an available provider for the selected model. In Connections,
select a Project to require GitHub CLI, Sentry, read replica, EAS, Vercel, PostHog or MCP.
The destination checks local configuration presence and returns the results and resolved model
selection through an authenticated endpoint. External service access needs separate verification.

**Capacity authority.** Set the destination service's
`T3CODE_AGENT_CAPACITY_CONTROLLER` to a canonical absolute executable owned by root
or the service account. All parents must be trusted and closed to group and other
writes. This setting is exclusive. A missing, slow, malformed or refusing command
closes admission even when a previous publication is healthy. Without this setting,
the existing atomic `agent-capacity.json` and SQLite authority remain in effect.

For ordinary starts the server can reuse a fresh host sample while its authority
and hold checks remain valid. Every Project shares the same destination ledger.
Discovery reserves nothing. The transaction that commits the turn and receipt
deducts outstanding growth again from the current sample. A drop in available CPU or memory over a sampling interval raises the margin
for taking a detailed measurement. The margin decays over the sample lifetime.
The fast path requires more room to resume than it needed to stay active.
Release phases and estimates above the ordinary minimum always use detailed measurement.

The server sends a JSON object on stdin with `environmentId`, `projectId`, `role`,
`demand` and a `launch` boolean. The controller must exit zero and return a single
fresh JSON decision on stdout within four seconds. The decision uses the publication
schema below with mandatory boot and generation. In direct mode both maps are optional.
Without measurements a single start reserves 640 MiB and 500 millicores. A larger
manager estimate or observed peak for the same workload in that Project raises either dimension. No credit applies
without matching request attribution. The controller must account for competing host
work outside this server's ledger. The server checks again under the destination
database writer lock immediately before committing a work-starting turn and receipt.
An active clarification, Stop or receipt replay does not start a second reservation.

For running Codex claims in the requested Project, the server can also send
`providerPids` from live child handles. The adapter checks ancestry and process
birth and samples each tree twice. The highest observed tree RSS and CPU usage
can raise the server's in-memory estimate for that workload. Unnamed starts share
their own profile. Use distinct workload names for build, upload, download verification
and installation. All live claims still count across profiles. These observations grant no
credit. If the last check exceeds the reservation, the transaction rolls back.
Other providers and cold starts retain the configured estimate and minimum.
Linked readiness allows eight seconds and turn dispatch allows thirteen seconds
for two independent decisions and transport. A timeout does not retry a send.

The bundled stock adapter is `apps/server/scripts/agent_capacity_check.py`.
Keep its local Python siblings together in a trusted installation directory. On
Office set `T3CODE_AGENT_CAPACITY_CONTROLLER` on `control-plane-agent.service`
to `/usr/local/lib/office1-memory/agent_capacity_check.py` on Office-1 or
`/usr/local/lib/nickpc-memory/agent_capacity_check.py` on Office-2. The launcher
checks live conditions again before handing off to the stock outer memcap wrapper.
The stock broker rechecks memory under its own lock. It does not read the
server's SQLite claims or atomically reserve CPU across independent launchers.
Hosts with a separate publisher retain their existing guarded launcher. Neither
sampling mode installs a service or modifies CI, gaming or host limits.

The controller identifies the environment, states its decision and supplies sample and expiry
times in epoch milliseconds, valid for at most 15 seconds. `available` contains bytes and
millicores after host protections, resident use, external commitments and applicable limits.
`projects` maps destination Project IDs to approved incremental peaks for a new launch.
`accounted` maps thread IDs to the current request ID and portions already reflected in the sample. The server deducts
only outstanding increments. Neither machine preferences nor the legacy Project running limit
provide a forecast. The readiness response contains only the offer or a reason.

**Manager estimates.** A manager can include `estimate` on `cp_agent_create`. Supply a
workload name and positive integral `bytes` and `millicores` for the additional peak of the
entire job, including nested workers. The destination takes the larger value in each
dimension from the manager and the applicable destination profile. Neither an estimate nor
a successful readiness check grants permission. Use the same estimate on retries.
The estimate travels with the local creation event or linked record. A peer that cannot
echo it or lacks the estimated-start route cannot run that request.

**Phase expansion.** On direct-controller hosts, a worker can use `cp_agent_phase`
with `status` to get its current request ID and reservation. Use `reserve` with that ID,
a fresh phase ID, and only the additional demand beyond the turn reservation.
List nested work separately. Retry an uncertain request with identical inputs.
Wait for `reserved: true` before starting, and continue to use the host launcher.
After the work drains, use `release` with both IDs. The server retains released IDs
until the turn drains so delayed messages cannot rebook work. Stop alone cannot
reclaim a running reservation.

On Office hosts with nested attribution installed, a caller can set `CP_JOB_PHASE`
for one `memcap` launch to a JSON array `[threadId, requestId, phaseId, nestedIndex]`.
The index is zero-based in the reserved `nested` list and excludes the parent.
The launcher inherits this value. It does not set it automatically. The broker
checks the live turn, process ancestry and exact memory and CPU amounts before
counting the overlap once. Without a verified match, both charges remain.

**Owner publication.** The owner loop is `apps/server/scripts/agent_capacity_owner.py`.
Pin `--machine`, `--environment-id`, `--boot` and `--owner` independently of the inputs.
Use absolute paths for `--directory`, `--config` and `--node` (Node 24). The loop holds a
single-writer lock and runs the local TypeScript evaluator inside the host admission lock.
It rereads authority before replacing the decision. Failures publish an unsafe decision.
If the writer or disk fails, the last decision expires within six seconds of sampling.
Use `--once` for one renewal. No server endpoint accepts these inputs. The raw JSON CLI
in `publish-agent-capacity.ts` is for offline fixtures and separately trusted collectors.

The owner must supply a fresh, atomic, private configuration for each renewal. It includes
`machine`, `environmentId`, `boot`, epoch millisecond `sampledAt` and `expiresAt`
(no more than six seconds apart), a null host `hold`, and `projects` entries with
`projectId`, matching `owner`, `available: true` and `hold: null`. Any Project hold wins.
Include explicit `authorized`, `responsive`, `ioSafe`, `ciPending` and `releaseHold`
decisions, `diskBytes`, and `envelope` and `pending` in bytes and millicores. The envelope
is a current host commitment to the server shared by all Projects. Never use a static
Project share. The separate registry inputs are `processServer` (pid and decimal start),
`processRoots` (dedicated provider identities plus projectId, threadId and requestId)
and `processHistory` (absolute path and sha256 per approved representative process window).
The registry must follow provider start and exit, including a verified empty list at idle.
The collector walks descendants twice. It uses RSS for peak demand only. It gives no
resident credit without private charge evidence, and the loop gives no CPU credit for
a later, independent sample. The engine still applies same-sample credits from trusted
collectors that prove those measurements.

- On WSL, read the 121C report twice around the live writer identity, kernel limits,
  commitments inventory, monotonic clock, actual ancestor room and idle CPU sample.
  Check trusted ownership, service identity, physical volume and the host helper gates
  independently. Keep the reported external charge as a scope becomes resident. Additional
  growth requires a new report. Windows free memory has no role in this calculation.
- On Mac, supply the native `measure()` tuple and active locked peak tuples from
  `mac-check-capacity.py`. Exclude this server's own envelope from peer reservations.
  The owner must verify holds, disk demand, swap and responsiveness at launch on both paths.
- Provide `demand.history` and `demand.current` using the complete process windows in
  `scripts/agent-demand.ts`. Bind each process to its kernel birth identity. Sample exclusive
  CPU counters over the same interval as host idle CPU. Only private resident bytes the
  controller already charges can offset a claim. The earliest profile expiry bounds the offer.
  Incomplete snapshots and mixed measurement sources close admission.
- Alternatively, the owner can provide `forecasts` and `attributed` together. Supply a
  measured incremental peak per destination Project, including provider children,
  with a measurement reference. Use process group or cgroup accounting joined to the
  thread and request to credit only resources already included in that same sample.
  An empty attribution map charges all claims in full. Missing inputs close admission.
  Include only additional untracked peer growth in `pending`.
- The controller reports alone lack these demand profiles, process mappings and an
  exclusive agent budget. The fixtures in `scripts/agent-capacity.fixtures.ts` illustrate
  the required owner inputs. They cannot authorize a live launch.

**Activation dependencies.** No helper is installed or changed by the application.
On Mac, run as the server account on its workload volume with the actual state directory.
The adapter holds the helper peak through expiry. Its keeper checks the same SQLite
ledger under a writer barrier and retains backing while claims exist or drain cannot be
verified. Changing a peak can require the prior reservation to drain. On Office, install
only reviewed root-owned dependencies in a trusted path. Use a private root-owned
publication directory with traverse access for the dedicated cpagent group and expose
its decision at the server path through a service-managed link. Never run the owner
in the service user's writable state directory. The owner reads the matching 121C
helper, active writer, boot, service identity, cgroups and commitments under admit.lock.
Stock 121C has no durable CPU allocation interface. Until the controller and all peer
schedulers apply the service and CPU hooks described in `agent_capacity_office.py`
and the owner provides a matching renewable receipt and fresh inventory, publication
remains closed. An expired receipt stops new admissions but keeps its charge until
explicit drain. No host should enable routing without an authoritative policy feed,
measured history, process registry, and independently verified backing and recovery.

**Admission and recovery.** A readiness offer is advisory. A linked first turn uses the
authenticated agent-start endpoint so older servers cannot silently skip admission. Inside
the destination's command transaction, after receipt lookup and Project fences, both local
and linked first turns check current authority and reserve demand in `agent_admission`.
The turn, reservation and receipt commit together. A failed transaction leaves no claim.
A capacity deferral is retryable using the same request ID. Replay of an accepted command
returns its receipt even after restart. Initial provider readiness leaves the reservation in
place. A terminal session, matching failed start, archive or deletion releases the claim.
Uncertain delivery retains its original destination. No time-based expiry discards pending
demand.

**Automatic refill.** A live `cp_agent_create` can wait for a CPU or memory shortage at
placement or at final admission. A committed release wakes local waiters immediately.
They recheck linked or external publications once per second. The wait lasts up to one
six-second controller window. It never interrupts an in-progress dispatch. Each retry
keeps the same IDs, verifies manager authority and rechecks the allowed destinations.
A recorded shell cannot move to another host. A hold, Stop, missing evidence, uncertain
delivery or lost authority ends the attempt. Cancellation removes the waiter and the
server does not replay timed-out callers in the background. After restart an accepted
request has its durable receipt. A caller can resubmit a deferred request with the same
`clientRequestId`.

**Offline.** Probes time out at 3 seconds. A failed
probe makes the machine ineligible for 30 seconds and shows offline in settings.

Probing and placement run **outside** `createLock`, so a slow peer never blocks local creates.
The lock protects creation and the placement registry. Destination transactions arbitrate demand.

## The remote agent's Project, folder and context

The peer must already have the Project. Match by the same `repositoryIdentity.canonicalKey` when
the home Project has one, else the same title and folder basename. Zero or several matches make
the machine ineligible for that Project, with the reason in `check`. Nothing is created remotely.

The agent runs in the peer's folder and reads that machine's `AGENTS.md` and `CLAUDE.md`. Copies
can drift; the first message says which machine it is on and that edits stay there. Not built:
creating the Project on the peer and copying `AGENTS.md`, pushing a branch, a shared filesystem.

Before creating a thread, the home asks the destination to resolve the requested model, using the
peer Project's default selection or the home selection as the base. The destination checks its
provider inventory and login status, then returns the exact provider instance and model. Because the peer's own
assistant rules apply, the create sends **no `createdByThreadId` and no `replyTo`** (both are
rejected on the peer for a thread the peer does not know), and the peer Project's coordinator, if
any, will see the thread as one of its agents on that machine. Message ids sent
to the peer use a `cp-remote:` prefix, never `cp-send:`, `cp-push:` or `cp-schedule:`, so the
peer's own reactor never mistakes them for deliveries.

## Tool API

- `cp_agent_create` gains `machine?: string` (id, label or `"local"`). Bounded by settings:
  rejected when mode is `local`; in `single` only the chosen machine or `"local"`; in `balanced`
  any enabled, reachable, matched machine including Manual only ones.
- Result gains `machineLabel` (null for this machine) and `placement` (a note only when a fallback
  happened).
- `standing: true` stays on this machine; asking for a remote standing agent is an error.
- `cp_agent_list` entries gain `machine` (label or null).
- `cp_agent_read`, `cp_agent_stop`, `cp_thread_send` resolve a threadId or exact title across
  local and remote agents the caller manages; their parameters do not change.
- `cp_agent_message` (and `cp_thread_send` from an agent that does not manage the target) reaches
  any open remote agent in the home Project as a peer message. A send from the home to a
  placed agent retains its result delivery for compatibility.
- Placed agents can discover, read and message their home coordinator and its active peers through
  a reciprocal machine link. The home confirms the request over its pinned return link and binds
  its caller's machine, thread and execution Project to an open placement record. The home resolves
  targets in the recorded home Project. The peer route exposes no management operations.
  `cp_agent_peer_read` returns the same bounded request/result history as the manager's reader.
- **Ownership** of a remote agent comes from the registry, as a managed-agent shape
  `{ id, projectId: home Project, pinnedAt: null, createdByThreadId: registry creator }` fed to the
  existing `canManageAgent`, because `lineage.creatorOf` reads the local event log.
- **Runtime mode** is `stricterRuntimeMode(...)` exactly as today, computed before anything leaves
  the home.

## Results, read, stop, send

**Client allowlist.** The home's peer client can dispatch only `thread.create`,
`thread.turn.start`, `thread.turn.interrupt`, `thread.session.stop`, `thread.archive` and
`thread.settle`. When the destination confirms a peer refusal with a matching command and thread receipt, the home
records the reason and removes the message from the queue. An opaque server error or timeout keeps
the message queued under the original command ID for reconciliation.

**RemoteAgentBridge.** One poll per machine with open records (every 3 seconds, jittered), reading
the shell snapshot, which carries each thread's `latestTurn`, `session`, pending flags and
`latestUserMessageAt`. Thread detail is fetched only when a record's state changes or for a read.

- **A request is done** (`judgeRequest`) when the session is not busy and either
  (a) the peer's `latestTurn` differs from the `baselineTurnId` recorded before the send and is
  terminal (the peer stores its own message times and does not say which message started a turn,
  so the turn is matched by identity, not by time); or
  (c) the session is `error`, or `stopped` for more than 15 seconds, with no newer turn. Case (c)
  reads the peer thread for its `provider.turn.start.failed` activity (matched on the request id)
  to report why, so a start failure such as an unavailable model comes back as a failed result.
- **Delivery.** The bridge appends `cp-push:<agentThreadId>:<requestId>` into the recipient with
  `formatAgentResult` and no `replyTo`; the command id is the message id, so receipts make it
  idempotent across restarts. Routing copies the reactor: the recipient if it is live in the same
  Project and may manage the agent, else the coordinator, and it holds while the Project's
  assistant is archived or unmarked or the recipient is archived. Then the bridge calls
  `AgentCompletionReactor.enqueue(projectId)`; without it an idle recipient would never start,
  because the reactor enqueues only for `cp-send:` and schedule appends. The agent stays open for follow-ups, as a local one does: only the coordinator settles it,
  with `cp_agent_settle`, which also works on remote agents (idle only; it settles the peer thread).
- **Read.** Maps the peer's messages and `latestTurn` to `AgentReadResult` with the same caps.
  Older turns have no state over HTTP, so their state is approximated as `completed`.
- **Stop.** Dispatches interrupt, session stop and optionally archive on the peer and marks the
  request suppressed so its result is not pushed.
- **Send.** An idle remote agent gets `thread.turn.start`. If a running worker messages its
  request's recipient, that thread can answer the worker's latest message in the running turn.
  The outstanding request keeps its original result destination. Other follow-ups queue until
  the peer goes idle. For a provider approval or structured input request, the send tool names
  the peer thread where the operator can respond.
- **Registry** `remote-agents.json` in the state dir, atomic writes: machine id, peer thread and
  Project ids, creator, title, state (`pending`, `open`, `settled`, `lost`), request in flight,
  queued sends, last phase. Create order: look up the registry by the derived thread id first
  (before the local thread check and before placement, so a retry cannot land on another machine),
  place, write `pending`, dispatch, then `open`. Once dispatch begins, the receipt survives an ambiguous outcome and keeps retries on that machine.
  Records are pruned 7 days after settling.

## Failure modes

| Failure                                                        | Behaviour                                                                                                                     |
| -------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| Peer offline at create                                         | Ineligible; fall back or fail per setting. No record left.                                                                    |
| Peer offline mid-run                                           | Agent keeps running there; phase `stale`; polling backs off; results arrive on return.                                        |
| Peer unreachable for at least one minute                       | Keep the original request and queued sends. Settings > Connections > Agent machines shows the waiting agent and its machine.  |
| Home restarts                                                  | Registry and push receipts recompute what is owed.                                                                            |
| 401 or 403 (revoked, unlinked there, or expired while offline) | Machine marked needs relink and ineligible; the bridge holds and pushes nothing; resumes after relink. Settings shows Relink. |
| Create partly applied                                          | Retry with the same `clientRequestId` finishes it via the registry.                                                           |
| Peer thread deleted or archived                                | Record `lost`; failed result pushed once.                                                                                     |
| Model unavailable on the peer                                  | Creation reports the model or provider problem before dispatch.                                                               |
| Peer protocol version differs                                  | Link refused; a later mismatch marks the machine ineligible.                                                                  |
| Unlink with agents running                                     | Allowed; those records become `lost` and are reported.                                                                        |

### Resume a waiting agent

A missed poll marks the machine unreachable. Polling backs off, and a continuous outage
of at least one minute puts its open agents on hold. On reconnect, the home server can clear
an outage hold after verifying the original machine, Project, thread and workspace root. This
also works for an outstanding turn and for outage holds written by 0.0.107. The original
request keeps its result recipient. A changed or unverified workspace, a pending stop or a
handoff still needs attention.

For a hold that persists, open **Settings > Connections > Agent machines** on the coordinator's
machine. **Waiting agents** shows the original machine, known branch and commit, and the current eligibility reason. After
waking or reconnecting the machine, select **Refresh**. **Resume** becomes available when the
server verifies the original checkout and thread are ready to continue. Resuming releases held
work on that machine. If the queue is empty, the agent waits for its next request.

The home Project coordinator receives a waiting notice when a sustained outage puts an agent on hold. For
an alternate machine, prepare a separate destination Project checkout with the same repository, branch,
commit, staged changes, working tree changes and non-ignored untracked files. Ignored local
configuration stays on each machine. Select the destination in **Waiting agents** and choose
**Verify and move**. Both machines must be reachable. Each hashes its checkout locally. The home
checks matching fingerprints and destination requirements, stops the original session, and
archives the original thread with a durable execution fence before creating the destination agent.
The destination begins archived and bound to its home Project. Before ownership commits, **Cancel
handoff** verifies the original is unfenced. **Recover original machine** can restore a fenced
original even when the destination is offline. Both actions leave the queue waiting for workspace
verification. Once the home commits ownership, **Retry activation** completes the move on the
destination using the same receipt. The home releases queued work after confirming activation. The original thread
holds its full history. The agent's first destination request includes recent conversation text.

## Security

- **Linking is trust.** `orchestration:operate` lets the home run any client command on the peer,
  including code execution in `full-access`. Link only machines you would let the coordinator's
  machine act on. The runtime-mode rule constrains the MCP path only.
- **Allowlist.** The peer client refuses commands outside the agent allowlist, which includes a scoped handoff release, so a bug or a
  prompt-injected tool call cannot reach `project.delete` or `thread.delete`.
- **Least privilege token.** Read and operate only; never `access:write` or relay scopes. Unlink
  retires the local token at the peer and deletes it; a token is also listed in the peer's client
  list (the exchange sets `client_label`, and renewal keeps it) and can be revoked there.
- **Endpoint validation.** https, or http to a loopback, private-range or tailnet host
  (`isPrivateNetworkHost` covers `100.64/10` and `.ts.net`). Redirects are not followed, responses
  are size-bounded, and the descriptor's environment id must match on every probe.
- **Trust in results** matches a local agent's: a labelled agent message, never a user instruction.

## Test plan

- `placement.test.ts`: modes, capacity, ties, Manual only, explicit override bounds, fallback,
  offline, missing or ambiguous Project, stale signals and host identity.
- `projectMatch.test.ts`, `RemoteAgentStore.test.ts` (atomic write, prune, pending cleanup,
  retry finds record), `AgentMachineClient.test.ts` (exchange, scope, id pinning, 401, timeout,
  redirects, endpoint validation, allowlist, secret name encoding).
- `RemoteAgentBridge.test.ts`: done rules (a) to (c), idempotence across restart, routing and
  archived hold, reactor enqueue, suppress on stop, queued send, 401 hold, lost peer.
- `handlers.test.ts`: local and remote create, registry-first retry, admission across machines,
  standing stays local, runtime mode never looser, list, read, stop and send on remote agents.
- Settings schema and patch tests; web logic tests for the section; visual check of the UI.

## Placement and linking decisions

1. **This machine is a candidate in Balance** with its own preference. Manual only makes it
   coordination-only.
2. **Shared demand** across Projects at each destination.
3. **Fallback to this machine** is on by default when the chosen machine is unavailable, but never
   for an explicit `machine`. Turn it off to fail instead.
4. **Projects are not auto-created on the peer.** A machine without a matching Project is skipped.
5. **Standing agents stay local.** Remote agents are one-off only.
6. **Remote agents show in the peer's sidebar, not the coordinator's Project.** They appear in
   `cp_agent_list` and in your client through the peer environment. A local mirror row is a
   follow-up.
7. **Host controller decisions** govern new agent starts. The RPC telemetry sampler alone cannot
   authorize a start.
8. **Server-owned settings, separate from the client Load balancing switch.** They do not sync.
9. **Older servers show a failed check** in the Agent machines section instead of hiding it: the
   client fills in the settings default, so it cannot tell the server lacks the feature. Hiding it
   needs a capability flag on the environment descriptor (follow-up).
10. **Linking grants operate scope,** not read-only. Tokens renew while both machines are online;
    a machine offline through expiry needs a relink.

## Review changes

A reviewer checked this spec against the code. Changes made: the bridge now enqueues the reactor
(an appended push never started an idle recipient); result readiness handles start failures and
matches requests by peer timestamps; opaque peer errors are resolved by reading; 401 holds instead
of failing agents; unlink no longer claims to revoke the peer session; the trust statement and a
command allowlist replace "least privilege"; secret names are encoded; `machines` moved out of the
settings patch; create order is registry first, placement outside the lock, explicit machine never
falls back; ownership and routing use the registry and the reactor's rules; polling is per machine;
peer version is checked; the peer create omits `createdByThreadId` and `replyTo` and avoids
`cp-` message ids.

Built differently from the review's suggestions: a request is matched to its turn by
`baselineTurnId` (simpler than comparing peer timestamps and equivalent for one request in flight
per agent); `machines` is a per-entry map rather than an array kept out of the patch; the reactor
gets an `enqueueProject` method rather than a new event trigger, so local behaviour is unchanged.

### Office-1 checkout and test boundary

A Mac snapshot does not authorize a Linux command. The two reported cases
continued from a failed recheck into worktree creation and a preliminary test.
The old logs have no matched controller generations. They cannot establish
whether the warning came from a concurrent change or sustained pressure.

The proposed Office-1 service entry point is `office_launch.py PHASE GIB MINUTES -- ARGV...`.
The phase is `checkout` or `test`. Invoke it separately for every job, including
preliminary checks. Pass a direct argument vector and terminate the caller on
any nonzero exit. The wrapper runs the native helper before calling the existing
memcap reservation wrapper. Its monitored child rechecks the helper, waits for
the broker's final decision, checks pressure and limits, then replaces itself
with the command. The broker holds the existing admission lock until the
close-on-exec connection closes, with a bounded timeout. The user process
never opens the root lock. A refusal ends that invocation, without retrying
or choosing a different machine. A new request starts from fresh evidence.

The guard requires the reviewed 121C broker addition in
`apps/server/scripts/office-121c-launch.patch` and `office_launch_broker.py`
alongside the broker, and the client and `agent_capacity_office.py` installed
together. The old broker cannot confirm a launch generation. Until these
changes are installed and the service routes both operations through this
entry point, arbitrary shell commands remain outside its enforcement.
Do not enable it without a separate deployment approval and a host test.

The owner publishes the same decision into a stable rollback-journal database
named `agent-capacity.json.sqlite` next to the atomic JSON file. Expose both
paths read-only to the destination service. The owner takes an exclusive lock
before replacement. During the first turn the destination verifies that the
original and final decision bytes match, including boot and generation, and
holds its read lock through commit or rollback. Missing, mismatched or expired
evidence refuses launch. Never replace the database inode or use WAL for this
gate. A deferred agent can only start with its original create message.
