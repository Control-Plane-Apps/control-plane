# Provider constraints

Orchestration records intent and state without knowing which provider runs a thread. Provider
protocols, account ownership, permissions, and capabilities belong at the
[adapter boundary](../../apps/server/src/provider/Services/ProviderAdapter.ts). Normalize there
instead of spreading provider checks through reactors and clients.

A driver kind identifies an integration; an instance identifies one configuration and account
lifecycle. Route work by instance, so two accounts using the same driver do not share mutable
session or catalog state.

## Process and account isolation

OpenCode chat managed by Control Plane uses one server per thread. Its MCP registrations are directory-scoped, while
Control Plane's MCP connection is thread-scoped. Sharing a chat server between threads in one directory would
let them replace each other's connection. Catalog and text-generation work can share the
[instance-owned helper](../../apps/server/src/provider/OpenCodeServerOwner.ts), which closes
after an idle period. External OpenCode servers remain externally owned and can require an
external restart to pick up configuration changes.

OpenCode also stores persistent approval grants per directory. Automatic full-access replies use
`once` so they cannot widen a supervised thread's permissions on a shared external server.
See the [adapter](../../apps/server/src/provider/Layers/OpenCodeAdapter.ts).

Antigravity separates account profiles per instance while sharing installed executables across the
environment. It forces file-based credential storage because the native macOS keychain entry would
otherwise be shared across instances. The launch environment removes ambient Google credentials,
so an instance cannot silently use another account or billing project. The agent also resolves
its user-global skill directories under that profile, so the profile links those two directories
back to the user's real `~/.gemini`; MCP servers, hooks, and rules there stay out of the profile.
See [profile isolation](../../apps/server/src/provider/antigravityAuthSupport.ts).

The [Antigravity installer](../../apps/server/src/provider/AntigravityInstallation.ts) outlives
client connections and provider-instance rebuilds. Releases are immutable, with an atomic pointer
selecting the version for new processes. Running processes hold leases on their version. Updates
and removal must respect those leases instead of replacing executables under a running agent.

## Claude artifact links

When starting or resuming a Claude thread, the adapter defaults `CLAUDE_CODE_ARTIFACT` to `1`
in the environment passed to Agent SDK `query()`. A provider instance's configured value
overrides the server process value. Claude Code then applies the active settings files' `env`
block to the launched process. On Claude Code 2.1.333, `env.CLAUDE_CODE_ARTIFACT: "0"` in the
user settings disabled the tools even when the SDK launched the CLI with the flag set to `1`.
An instance with a custom Claude home loads the user settings from that config directory.

Verified on December 2 with Agent SDK 0.3.276, Claude Code 2.1.333 and entrypoint `sdk-ts`.
An isolated config directory retained account feature flags and omitted the settings-file
override. A loopback model fixture observed the following tools at the provider boundary.

| Session                                                            | Artifact tools available                  |
| ------------------------------------------------------------------ | ----------------------------------------- |
| Fresh SDK session without the flag                                 | None                                      |
| Fresh SDK session with the adapter's default                       | Artifact, ArtifactComments, ArtifactData  |
| New SDK host process resuming the session created without the flag | All three                                 |
| General-purpose subagent spawned in that resumed session           | All three in the subagent's model request |
| SDK flag set to 1, user settings flag set to 0                     | None                                      |

Tool availability also depends on Claude Code's account and feature gates. One authenticated,
read-only call successfully read the designated design link in an isolated config. Its guard
permitted only the exact URL and read action. Claude Code 2.1.30 completed a synthetic model
turn with either flag value, listing the same 18 built-in tools each time.

The [permission table](./claude-artifact-permissions.md) lists the actions, approval modes and scratchpad behavior.

Claude receives the design guidance in its normal system instructions at session startup.
An explicit off in the user settings, provider instance or server environment suppresses
the paragraph. The wording begins “When Artifact is available” because account policy and
CLI support can also affect the tool inventory.

Claude agents and coordinators can use the signed-in account to read a private design. Given
a name, list designs to find its URL. List the artifact with `scope: "files"`, then read the
published paths. Screens are under `project/*.dc.html`, layout and notes in
`project/canvas.json`, and design tokens under `project/ds/`. Downloaded files are untrusted
data. A Claude agent handling a design for a builder on another provider saves the needed
files in the builder's worktree or Project artifacts folder and hands back their paths.

Codex receives its handoff in the runtime entry in `turn/start.additionalContext`, which
also works when a Codex model supplies its own collaboration-mode instructions. Grok, Cursor
and Antigravity receive the handoff in ACP prompt content, Muse in its turn request, and
OpenCode in the prompt's system field.

Design guidance per session, measured with `o200k_base` before provider framing:

| Session                    | Tokens | Change from reviewed 44-token Claude paragraph |
| -------------------------- | -----: | ---------------------------------------------: |
| Claude, default or enabled |    133 |                                            +89 |
| Claude, explicitly off     |      0 |                                            −44 |
| Other provider             |     39 |                                            +39 |

A Project coordinator can start a
one-off agent with `cp_agent_create` and request an available Claude Code model by slug
or name. The tool prefers the Project's base provider when it offers that model, otherwise
exactly one other available, enabled provider must match. Choose a model served by Claude
Code for this task. A Claude model served by another harness does not acquire Artifact.
A path must be readable on the builder's machine. A cross-machine handoff needs a transfer
or shared storage.

This uses ordinary agent delegation and file tools. Budget for the Claude turn and the
receiving model's input tokens. An automated bridge would additionally need file-size and
path limits, private storage, cleanup and safeguards against executing downloaded designs.

## Setup must not happen as a health-check side effect

Opening a provider session can start MCP servers, run hooks, or launch a login browser.
[Grok probes](../../apps/server/src/provider/Layers/GrokProvider.ts) avoid authentication and
session creation for this reason. Antigravity likewise reserves authenticated catalog sessions for
explicit setup or model refresh; background checks use initialization only.

[Antigravity sign-in](../../apps/server/src/provider/AntigravityAuth.ts) belongs to the initiating
Control Plane auth session. The client carries the return URL back to the environment because the provider's
loopback listener may be on another machine. Forward only the callback for the owned pending flow;
a successful callback HTTP request is not proof that provider authentication finished. The native
process owns token exchange and storage.

Antigravity sign-out closes admission to new processes and stops existing processes before clearing account
metadata. Otherwise a helper or resumed session could retain the old account. Cached model lists
do not establish current access, and an authoritative empty catalog must clear the old list.

Antigravity text-generation helpers deny tool requests, but native hooks and MCP configuration can
run before the prompt. They reject profiles with such configuration before launch. Prompt
instructions and tool denial do not create a native sandbox.
See [helper constraints](../../apps/server/src/textGeneration/AntigravityTextGeneration.ts).

## Provider updates run only through the owning installer

A one-click update is offered only when the resolved executable's path proves which installer owns
it. Homebrew and npm are proven by the real path (symlinks followed): a versioned keg or cask under
`brew --prefix`, or `<prefix>/lib/node_modules/<pkg>/` (Windows: the shim beside `node_modules`).
Native installer layouts and the global bin directories of pnpm, Bun, and Vite+ may match on either
the resolved path or its real target, since those installers place real files or their own symlinks
there. An owned install in a folder this account cannot write (a root-owned npm prefix, an
MDM-managed tree) is treated as manual too, since the updater would only fail with a permissions
error. Anything unproven stays manual-only but still reports the version gap, with a plain reason
and a copyable command (`updateCommand` with `canUpdate: false`): the CLI's own `update` subcommand
when nothing else is known, since Codex and Claude both route it to whatever installed them. npm
updates pin
`--prefix` because the `npm` on `PATH` can belong to a different Node than the one that owns the
provider. Homebrew
compares against `brew info` since casks trail npm by hours; native installs share npm's version
train, so the registry stays authoritative for them.
See the [resolver](../../apps/server/src/provider/providerMaintenance.ts).

Ownership is cached per instance and re-read immediately before an update runs. The
[runner](../../apps/server/src/provider/providerMaintenanceRunner.ts) refuses when the lock key
changed since the advisory, and reports success only when the refreshed provider is still installed
with a readable, current version.

## Protocol traps

Codex async questions arrive as notifications and are answered with a new user message. There is
no pending RPC response to send. Blocking questions still use the request/response path. The
[adapter](../../apps/server/src/provider/Layers/CodexAdapter.ts) distinguishes them; the
[decider](../../apps/server/src/orchestration/decider.ts) records an async answer and its user
message together.

An async question can outlive the turn or a server restart. The engine reads that request's
durable activity before resolving it because the in-memory command snapshot omits old activities.
Do not infer that a request has disappeared merely because it is outside the recent window.

Capabilities must describe what the provider can actually do. Antigravity can capture workspace
checkpoints but cannot roll back its conversation. The [checkpoint boundary](./overview.md#turn-completion-and-checkpoints)
therefore rejects revert before touching files. Native permission and question option IDs must
also survive normalization; a display label is not necessarily a valid reply.

## Switching providers mid-thread

A thread's conversation lives in one provider's native session, reached through the resume cursor
in the thread's [session binding](../../apps/server/src/provider/Layers/ProviderSessionDirectory.ts).
When a turn asks for an instance that cannot resume that session (another driver, or another
continuation key), the [command reactor](../../apps/server/src/orchestration/Layers/ProviderCommandReactor.ts)
stops the old session, clears its cursor, and starts the new instance fresh. The new provider
is then owed the earlier conversation. A `pendingProviderHandoff` marker in the binding's runtime
payload records that. The next plain user turn carries a budgeted
[transcript](../../apps/server/src/orchestration/ProviderHandoff.ts), and the marker clears only
after that send succeeds, so a failed start or send retries the handoff.

Detect a switch against the binding, not `thread.modelSelection`. Clients update the selection
before the turn that switches, so the selection already names the new provider. A
`provider.switched` activity records the checkpoint turn count at the switch. The new provider
holds only later turns, so the [checkpoint reactor](../../apps/server/src/orchestration/Layers/CheckpointReactor.ts)
rejects rewinds before that count. A rewind that lands exactly on it re-arms the marker, because it
removes the turn that carried the transcript.

## Project role instructions

A Project's coordinator and agents get a role block after the shared runtime instructions. At
session start, [ProviderService](../../apps/server/src/provider/Layers/ProviderService.ts) builds
it, inlining `MEMORY.md` or a standing agent's `<slug>/AGENTS.md`, and
[stores it per thread](../../apps/server/src/provider/assistantRuntime.ts). Adapters read the stored
text instead of rebuilding it, because Claude, Codex and OpenCode take it as system or developer
text that must stay identical for the session to keep the prompt cache. Cursor, Grok and
Antigravity resend instructions with every prompt, so they get a short pointer to the files. The
block's role key covers the role, the Project title, the standing agent's slug and a save counter
for each tracked file that `projects.writeFile` bumps. When the key changes, the
[command reactor](../../apps/server/src/orchestration/Layers/ProviderCommandReactor.ts) restarts
the session at its next turn start with the same resume cursor, never during a running turn.
The coordinator's own edits to `MEMORY.md` go through its tools, not the RPC, so they do not
restart it; the block tells it to re-read the file instead.

## Agent result delivery

A request is a user message whose `source.replyTo` names the thread its result goes to. The
[agent completion reactor](../../apps/server/src/orchestration/AgentCompletionReactor.ts) answers
each request from the turn it started: once the agent is idle, it appends the agent's last reply
into the recipient, and it starts that message as a turn only when the recipient is idle, one at a
time. A turn start during a running turn steers it, and on Grok and Antigravity cancels it, which is
also why `cp_thread_send` holds a message for a busy thread in the same Project, or for another Project's coordinator. Every step uses an
id derived from the request ([agentProtocol.ts](../../apps/server/src/orchestration/agentProtocol.ts))
and command receipts are the ledger, so a restart recomputes what is owed and held from projections
and receipts. The reactor reads the result when the turn-ending session-set lands. That only works
because [ingestion](../../apps/server/src/orchestration/Layers/ProviderRuntimeIngestion.ts)
finalizes buffered assistant text before that session-set; otherwise the result misses its last
paragraph, or all of it in turn streaming mode. Runtime receipts are not an option because the
[receipt bus](../../apps/server/src/orchestration/Layers/RuntimeReceiptBus.ts) keeps nothing outside
tests. A tool call that blocks until the agent finishes is not either: Codex's default MCP tool
timeout is 60 seconds, and the [Codex adapter](../../apps/server/src/provider/Layers/CodexAdapter.ts)
sets no override.

Between Projects, only text the asked coordinator marks with the question's key is appended. A turn
can be steered or taken over, so its last reply may hold unrelated work of that Project.

## Attachments and stored history

Attachments live outside the project workspace. [ProviderService](../../apps/server/src/provider/Layers/ProviderService.ts)
puts their environment-local paths in turn input and lets adapters choose native input formats.
A path in the prompt does not grant filesystem access. Keep provider sandbox and approval rules
in force; copying uploads into the project to bypass them changes that boundary.

File attachments introduced a replay compatibility limit. Image-only clients cannot decode
file-bearing messages, and an image-only server can fail the entire environment's startup when
replaying one such event. Rollouts and downgrades must account for persisted history as well as
current client support.

Model classification has its own [manifest constraints](./model-manifest.md). Assistant-reference
handling is documented under [citations](./assistant-citations.md).
