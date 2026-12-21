/**
 * Test doubles for the linked-machine services. Fork-owned.
 */
import {
  ProjectId,
  ThreadId,
  type OrchestrationProjectShell,
  type OrchestrationShellSnapshot,
  type OrchestrationThread,
  type OrchestrationThreadDetailSnapshot,
  type OrchestrationThreadShell,
} from "@t3tools/contracts";
import { HostProcessEnvironment, HostProcessHostname } from "@t3tools/shared/hostProcess";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { AgentMachines, type AgentMachinesShape } from "./AgentMachines.ts";
import { PeerError, type PeerCommand } from "./AgentMachineClient.ts";
import {
  RemoteAgentStore,
  type RemoteAgentRecord,
  type RemoteAgentStoreShape,
} from "./RemoteAgentStore.ts";
import { RemoteAgents, type RemoteAgentsShape } from "./RemoteAgents.ts";
import { HostMemoryReader } from "./admission.ts";
import type { HostMemory } from "./launchCheck.ts";

export const roomyHost: HostMemory = {
  kind: "linux",
  totalBytes: 64 * 1024 ** 3,
  availableBytes: 48 * 1024 ** 3,
  pressure: "normal",
  swapBytesPerSecond: 0,
};
export const pressuredHost: HostMemory = { ...roomyHost, pressure: "critical" };

/** A fake host reading for the launch check. `set` changes what the next check sees. */
export function fixtureHost(initial: HostMemory = roomyHost) {
  let current = initial;
  let gate: { reached: () => void; released: Promise<void> } | undefined;
  return {
    layer: Layer.mergeAll(
      Layer.succeed(HostProcessEnvironment, {}),
      Layer.succeed(HostProcessHostname, "fixture.invalid"),
      Layer.succeed(HostMemoryReader, async () => {
        const held = gate;
        if (held) {
          held.reached();
          await held.released;
        }
        return current;
      }),
    ),
    set: (next: HostMemory) =>
      Effect.sync(() => {
        current = next;
      }),
    /** Hold the next readings until `release`. `reached` settles once a reading starts. */
    hold: () =>
      Effect.sync(() => {
        let reached!: () => void;
        let release!: () => void;
        const started = new Promise<void>((resolve) => (reached = resolve));
        gate = { reached, released: new Promise<void>((resolve) => (release = resolve)) };
        return {
          reached: started,
          release: () => {
            gate = undefined;
            release();
          },
        };
      }),
  };
}

// Tests must never read the runner's real memory.
export const fixtureCapacityHost = fixtureHost().layer;

/** Every agent stays on this machine and no remote agent exists. */
export const localOnlyRemoteAgents = {
  plan: () =>
    Effect.succeed({
      decision: { kind: "placed" as const, machineId: "local", label: "This Mac" },
      peerProjectId: null,
      allowLocalFallback: true,
      localOnly: true,
    }),
  launching: (effect) => effect,
  homeLabel: Effect.succeed("This Mac"),
  get: () => Effect.succeed(Option.none()),
  find: () => Effect.succeed([]),
  list: () => Effect.succeed([]),
} satisfies Partial<RemoteAgentsShape>;

export const RemoteAgentsLocalOnly = Layer.mock(RemoteAgents)(localOnlyRemoteAgents);

// ── In-memory store and a fake linked machine ──────────────────────

export const TEST_NOW = "1970-01-01T00:00:00.000Z";
const LONG_AGO = "2026-08-20T00:00:00.000Z";

/** A store that keeps records in a Map, for tests that do not need the file. */
export const makeMemoryRemoteAgentStore = Effect.sync(() => {
  const records = new Map<string, RemoteAgentRecord>();
  const list = Effect.sync(() => [...records.values()]);
  return {
    list,
    listForStatus: list,
    listForMove: list,
    replaceForMove: (id, _move, next, verifyOnly) =>
      Effect.sync(() => {
        if (verifyOnly) return;
        for (const [key, record] of records) if (record.homeProjectId === id) records.delete(key);
        for (const record of next) records.set(record.threadId, record);
      }),
    get: (threadId) => Effect.sync(() => Option.fromNullishOr(records.get(threadId))),
    put: (record) => Effect.sync(() => void records.set(record.threadId, record)),
    update: (threadId, change) =>
      Effect.sync(() => {
        const current = records.get(threadId);
        if (current === undefined) return Option.none<RemoteAgentRecord>();
        const next = change(current);
        records.set(threadId, next);
        return Option.some(next);
      }),
    remove: (threadId) => Effect.sync(() => void records.delete(threadId)),
  } satisfies RemoteAgentStoreShape;
});

export const MemoryRemoteAgentStore = Layer.effect(RemoteAgentStore, makeMemoryRemoteAgentStore);

export function makeRecord(overrides: Partial<RemoteAgentRecord> = {}): RemoteAgentRecord {
  return {
    threadId: "remote-1",
    machineId: "mini",
    machineLabel: "Mac Mini",
    peerProjectId: "peer-project",
    homeProjectId: "project-1",
    title: "Pricing",
    creatorThreadId: "coordinator",
    runtimeMode: "approval-required",
    createdAt: TEST_NOW,
    state: "open",
    endedAt: null,
    inFlight: null,
    queuedSends: [],
    lastPhase: "idle",
    lastActivityAt: null,
    ...overrides,
  };
}

export function makePeerThread(
  id: string,
  overrides: Partial<OrchestrationThreadShell> = {},
): OrchestrationThreadShell {
  return {
    id: ThreadId.make(id),
    projectId: ProjectId.make("peer-project"),
    title: id,
    modelSelection: { instanceId: "codex" as never, model: "gpt-5.4" },
    runtimeMode: "approval-required",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    pullRequests: [],
    latestTurn: null,
    createdAt: TEST_NOW,
    updatedAt: LONG_AGO,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    pinnedAt: null,
    session: null,
    latestUserMessageAt: LONG_AGO,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    hasActionableProposedPlan: false,
    ...overrides,
  };
}

export const peerProject: OrchestrationProjectShell = {
  id: ProjectId.make("peer-project"),
  title: "Acme",
  workspaceRoot: "/peer/acme",
  defaultModelSelection: null,
  assistant: { coordinatorThreadId: ThreadId.make("peer-coordinator") },
  scripts: [],
  createdAt: LONG_AGO,
  updatedAt: LONG_AGO,
};

export interface FakePeerOptions {
  /** Opt in to the linked detail page used by current peers. */
  readonly agentTurns?: boolean;
  readonly projectRequiredModel?: boolean;
  readonly projectPeerMessageLimits?: boolean;
  readonly projectPeerMessageMaxTotal?: number;
  /** Fails these command types with an unreachable error. */
  readonly resolveModel?: AgentMachinesShape["resolveModel"];
  readonly refuseTurn?: (messageId: string) => boolean;
  readonly failOn?: ReadonlyArray<PeerCommand["type"]>;
  readonly machineId?: string;
}

/**
 * A linked machine in memory: its threads are whatever the test sets, and the
 * commands the home sends are recorded. `detail` builds the thread snapshot a
 * read returns.
 */
export function makeFakePeer(options: FakePeerOptions = {}) {
  const machineId = options.machineId ?? "mini";
  const threads = new Map<string, OrchestrationThreadShell>();
  const details = new Map<string, Partial<OrchestrationThread>>();
  const commands: Array<PeerCommand> = [];
  const failOn = new Set(options.failOn ?? []);
  const state = {
    reachable: true,
    unauthorized: false,
    needsRelink: false,
    /** Whether the link is still judged up; set it to keep a failing machine up. */
    linkUp: undefined as boolean | undefined,
    /** Workspace probes that time out before one answers, as during a local stall. */
    workspaceTimeouts: 0,
    workspaceProbes: 0,
    workspaceIdle: true,
  };

  const guard = <A>(effect: Effect.Effect<A, PeerError>): Effect.Effect<A, PeerError> =>
    state.unauthorized
      ? Effect.fail(
          new PeerError({ kind: "unauthorized", detail: "The linked machine rejected the token." }),
        )
      : state.reachable
        ? effect
        : Effect.fail(
            new PeerError({ kind: "unreachable", detail: "Could not reach the linked machine." }),
          );

  const snapshot = (): OrchestrationShellSnapshot => ({
    ...(options.projectRequiredModel ? { projectRequiredModel: true } : {}),
    ...(options.projectPeerMessageLimits ? { projectPeerMessageLimits: true } : {}),
    ...(options.projectPeerMessageMaxTotal
      ? { projectPeerMessageMaxTotal: options.projectPeerMessageMaxTotal }
      : {}),
    snapshotSequence: 1,
    projects: [peerProject],
    threads: [...threads.values()],
    updatedAt: TEST_NOW,
  });

  const shellApi: AgentMachinesShape["shell"] = () => guard(Effect.sync(snapshot));
  const threadApi: AgentMachinesShape["thread"] = (_machine, threadId) =>
    guard(
      Effect.sync(() => {
        const shell = threads.get(threadId);
        if (shell === undefined) return Option.none<OrchestrationThreadDetailSnapshot>();
        const latest = shell.latestTurn;
        const agentTurns = (details.get(threadId)?.messages ?? []).flatMap((message) =>
          latest &&
          message.role === "user" &&
          message.source?.kind === "agent" &&
          message.turnId === latest.turnId
            ? [{ requestId: message.id, turnId: latest.turnId, state: latest.state }]
            : [],
        );
        return Option.some({
          snapshotSequence: 1,
          ...(options.agentTurns
            ? { page: { snapshotSequence: 1, beforeCursor: null, hasMore: false, agentTurns } }
            : {}),
          thread: {
            ...shell,
            deletedAt: null,
            messages: [],
            proposedPlans: [],
            activities: [],
            checkpoints: [],
            session: shell.session,
            ...details.get(threadId),
          } as unknown as OrchestrationThread,
        } as OrchestrationThreadDetailSnapshot);
      }),
    );
  const record = (command: PeerCommand) => {
    commands.push(command);
    if (command.type === "thread.create") {
      threads.set(
        command.threadId,
        makePeerThread(command.threadId, {
          projectId: command.projectId,
          createdAt: command.createdAt,
          title: command.title,
          runtimeMode: command.runtimeMode,
          modelSelection: command.modelSelection,
        }),
      );
    }
  };
  // A bundled create lands with its first turn, as one command on the peer.
  const dispatchApi: AgentMachinesShape["dispatch"] = (
    _machine,
    command,
    _estimate,
    _manager,
    bundledCreate,
  ) =>
    guard(
      command.type === "thread.turn.start" && options.refuseTurn?.(command.message.messageId)
        ? Effect.fail(
            new PeerError({ kind: "turn-refused", detail: "Destination peer budget exhausted." }),
          )
        : failOn.has(command.type)
          ? Effect.fail(new PeerError({ kind: "unreachable", detail: `${command.type} failed` }))
          : Effect.sync(() => {
              if (bundledCreate) record(bundledCreate);
              record(command);
            }),
    );

  const service: AgentMachinesShape = {
    manage: () => Effect.die("not stubbed"),
    placementInputs: () => Effect.die("not stubbed"),
    shell: shellApi,
    resolveModel:
      options.resolveModel ??
      ((_id, _project, base, requested) =>
        guard(Effect.succeed({ ...base, model: requested ?? base.model }))),
    workspace: () =>
      guard(
        Effect.suspend(() => {
          state.workspaceProbes++;
          if (state.workspaceTimeouts > 0) {
            state.workspaceTimeouts--;
            return Effect.fail(
              new PeerError({
                kind: "timeout",
                detail: "The linked machine did not answer in time.",
              }),
            );
          }
          return Effect.succeed({
            workspace: { root: "/work/acme", branch: "main", commit: "a".repeat(40) },
            idle: state.workspaceIdle,
          });
        }),
      ),
    thread: threadApi,
    dispatch: dispatchApi,
    markNeedsRelink: () => Effect.sync(() => void (state.needsRelink = true)),
    isReachable: () => Effect.sync(() => (state.linkUp ?? state.reachable) && !state.unauthorized),
    homeLabel: Effect.succeed("This Mac"),
    linked: Effect.succeed([{ id: machineId, label: "Mac Mini" }]),
    reach: () => Effect.die("not stubbed"),
    healthOf: () => Effect.succeed({ status: "connected", detail: null, lastSeenAt: null }),
    renewDueTokens: Effect.succeed(60 * 60 * 1000),
    linksChanged: Effect.never,
  };

  return {
    machineId,
    threads,
    details,
    commands,
    state,
    layer: Layer.succeed(AgentMachines, service),
    service,
  };
}
