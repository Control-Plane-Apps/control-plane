import { describe, expect, it } from "@effect/vitest";
import { canManageAgent, ProjectId, ThreadId, type RemoteAgentRecord } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { AgentMachines } from "../agentMachines/AgentMachines.ts";
import { RemoteAgentError, RemoteAgents, RemoteAgentsLive } from "../agentMachines/RemoteAgents.ts";
import { RemoteAgentStore } from "../agentMachines/RemoteAgentStore.ts";
import {
  makeFakePeer,
  makePeerThread,
  makeRecord,
  MemoryRemoteAgentStore,
  TEST_NOW,
} from "../agentMachines/testFixtures.ts";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";

const home = {
  id: ProjectId.make("mini-project"),
  assistant: { coordinatorThreadId: ThreadId.make("mini-coordinator") },
};
const manager = makeRecord({
  homeProjectId: home.id,
  creatorThreadId: home.assistant.coordinatorThreadId,
  machineId: "office-1",
  machineLabel: "Office-1",
  peerProjectId: "manager-project",
  threadId: "manager",
});
const creation = "2026-12-16T23:00:00.000Z";
const child = makeRecord({
  homeProjectId: home.id,
  creatorThreadId: manager.threadId,
  machineId: "office-2",
  machineLabel: "Office-2",
  threadId: "child",
  peerCreatedAt: creation,
});
const sibling = { ...child, threadId: "sibling", creatorThreadId: "other-manager" };
const queuedSends = [
  { messageId: "pending", text: "Review", replyTo: manager.threadId, queuedAt: TEST_NOW },
];

function reconnect() {
  const peer = makeFakePeer({ machineId: child.machineId });
  const layer = RemoteAgentsLive.pipe(
    Layer.provideMerge(SqlitePersistenceMemory),
    Layer.provideMerge(MemoryRemoteAgentStore),
    Layer.provide(
      Layer.succeed(AgentMachines, {
        ...peer.service,
        shell: (machine, options) => {
          expect(machine).toBe(child.machineId);
          expect(options?.fresh).toBe(true);
          return peer.service.shell(machine, options);
        },
        dispatch: (machine, command) => {
          expect(machine).toBe(child.machineId);
          return peer.service.dispatch(machine, command);
        },
      }),
    ),
  );
  const setup = Effect.gen(function* () {
    const remote = yield* RemoteAgents;
    const store = yield* RemoteAgentStore;
    yield* store.put(manager);
    for (const record of [child, sibling]) {
      yield* store.put(record);
      peer.threads.set(record.threadId, makePeerThread(record.threadId, { createdAt: creation }));
    }
    const snapshot = Option.getOrThrow(yield* remote.get(child.threadId));
    // The placement RPC is absent here. Supply its identity and pin synthetically
    // at the lifecycle hook, while reading the home registry on each authorization.
    const authorize = (target: RemoteAgentRecord, pinnedAt: string | null = TEST_NOW) =>
      Effect.gen(function* () {
        const current = Option.getOrNull(yield* remote.get(manager.threadId));
        if (
          !current ||
          current.state !== "open" ||
          current.threadId !== manager.threadId ||
          current.machineId !== manager.machineId ||
          current.peerProjectId !== manager.peerProjectId ||
          current.homeProjectId !== home.id ||
          current.createdAt !== manager.createdAt ||
          current.creatorThreadId !== home.assistant.coordinatorThreadId ||
          !canManageAgent(
            home,
            { id: ThreadId.make(current.threadId), projectId: home.id, pinnedAt },
            {
              id: ThreadId.make(target.threadId),
              projectId: ProjectId.make(target.homeProjectId),
              createdByThreadId: ThreadId.make(target.creatorThreadId),
            },
          )
        ) {
          return yield* new RemoteAgentError({ detail: "Manager authority expired" });
        }
      });
    return { remote, store, snapshot, authorize };
  });
  return { peer, setup, layer };
}

describe("placed manager settlement after reconnect", () => {
  it.effect("settles only the owned idle child and leaves other work intact", () => {
    const { peer, setup, layer } = reconnect();
    return Effect.gen(function* () {
      const { remote, store, snapshot, authorize } = yield* setup;
      const preserved = [
        manager,
        sibling,
        { ...child, threadId: "stopped", stoppingAt: TEST_NOW },
        { ...child, threadId: "approval", lastPhase: "waiting_for_approval" as const },
        { ...child, threadId: "queued", queuedSends },
      ];
      for (const record of preserved) yield* store.put(record);
      yield* Effect.flip(
        remote.settle(sibling, { archive: false, oneOffOnly: true, authorize: authorize(sibling) }),
      );
      yield* remote.settle(snapshot, {
        archive: false,
        oneOffOnly: true,
        authorize: authorize(snapshot),
      });
      expect(peer.commands).toMatchObject([
        {
          type: "thread.settle",
          threadId: child.threadId,
          agentLifecycle: { projectId: child.peerProjectId, createdAt: creation, oneOffOnly: true },
        },
      ]);
      expect(Option.getOrThrow(yield* remote.get(child.threadId)).state).toBe("settled");
      for (const record of preserved)
        expect(Option.getOrThrow(yield* remote.get(record.threadId))).toEqual(record);
    }).pipe(Effect.provide(layer));
  });

  const changes = {
    host: { machineId: "other" },
    project: { peerProjectId: "other" },
    home: { homeProjectId: "other" },
    owner: { creatorThreadId: "other" },
    replacement: { peerCreatedAt: TEST_NOW },
    stop: { stoppingAt: TEST_NOW },
    approval: { lastPhase: "waiting_for_approval" },
    pending: { queuedSends },
  } satisfies Record<string, Partial<RemoteAgentRecord>>;
  for (const [name, change] of Object.entries(changes)) {
    it.effect(`rejects a stale child snapshot after a registry change (${name})`, () => {
      const { peer, setup, layer } = reconnect();
      return Effect.gen(function* () {
        const { remote, store, snapshot, authorize } = yield* setup;
        const current = { ...child, ...change };
        yield* store.put(current);
        yield* Effect.flip(
          remote.settle(snapshot, {
            archive: false,
            oneOffOnly: true,
            authorize: authorize(snapshot),
          }),
        );
        expect(peer.commands).toEqual([]);
        expect(Option.getOrThrow(yield* remote.get(child.threadId))).toEqual(current);
      }).pipe(Effect.provide(layer));
    });
  }

  const managerChanges = {
    host: { machineId: "other" },
    project: { peerProjectId: "other" },
    revoked: { state: "settled", endedAt: creation },
  } satisfies Record<string, Partial<RemoteAgentRecord>>;
  for (const [name, change] of Object.entries(managerChanges)) {
    it.effect(`re-resolves the manager after reconnect (${name})`, () => {
      const { peer, setup, layer } = reconnect();
      return Effect.gen(function* () {
        const { remote, store, snapshot, authorize } = yield* setup;
        const check = authorize(snapshot);
        yield* check;
        yield* store.put({ ...manager, ...change });
        const refusal = yield* Effect.flip(
          remote.settle(snapshot, { archive: false, oneOffOnly: true, authorize: check }),
        );
        expect(refusal.detail).toBe("Manager authority expired");
        expect(peer.commands).toEqual([]);
        expect(Option.getOrThrow(yield* remote.get(child.threadId))).toEqual(child);
      }).pipe(Effect.provide(layer));
    });
  }

  it.effect(
    "rechecks a replaced manager before dispatch and permits coordinator intervention",
    () => {
      const { peer, setup, layer } = reconnect();
      return Effect.gen(function* () {
        const { remote, store, snapshot, authorize } = yield* setup;
        const options = { archive: false, oneOffOnly: true };
        yield* Effect.flip(
          remote.settle(snapshot, { ...options, authorize: authorize(snapshot, null) }),
        );
        const replacement = { ...manager, createdAt: creation };
        const check = authorize(snapshot).pipe(
          Effect.andThen(store.put(replacement).pipe(Effect.orDie)),
        );
        const refusal = yield* Effect.flip(
          remote.settle(snapshot, { ...options, authorize: check }),
        );
        expect(refusal.lifecycleRefused).toBe(true);
        expect(peer.commands).toEqual([]);
        expect(Option.getOrThrow(yield* remote.get(child.threadId))).toEqual(child);
        expect(
          canManageAgent(
            home,
            { id: home.assistant.coordinatorThreadId, projectId: home.id },
            {
              id: ThreadId.make(child.threadId),
              projectId: home.id,
              createdByThreadId: ThreadId.make(manager.threadId),
            },
          ),
        ).toBe(true);
        yield* remote.settle(snapshot, { archive: false });
        expect(peer.commands).toMatchObject([{ type: "thread.settle", threadId: child.threadId }]);
        expect(Option.getOrThrow(yield* remote.get(manager.threadId))).toEqual(replacement);
      }).pipe(Effect.provide(layer));
    },
  );
});
