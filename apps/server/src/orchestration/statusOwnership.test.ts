import { ThreadId, type RemoteAgentRecord } from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { vi } from "vite-plus/test";

import { RemoteAgentStore } from "../agentMachines/RemoteAgentStore.ts";
import { makeRecord } from "../agentMachines/testFixtures.ts";
import { makeStatusOwnership } from "./statusOwnership.ts";

const verify =
  vi.fn<
    (child: RemoteAgentRecord, manager: RemoteAgentRecord) => boolean | Effect.Effect<boolean>
  >();
vi.mock("../agentMachines/verifiedManagerCreator.ts", async () => {
  const effect = await import("effect/Effect");
  return {
    makeVerifiedManagerCreator: effect.succeed(
      (child: RemoteAgentRecord, manager: RemoteAgentRecord) =>
        effect.suspend(() => {
          const result = verify(child, manager);
          return effect.isEffect(result) ? result : effect.succeed(result);
        }),
    ),
  };
});

const owner = ThreadId.make("owner");
const manager = makeRecord({ threadId: "manager", manager: true, creatorThreadId: owner });
const legacy = makeRecord({ threadId: "child", creatorThreadId: manager.threadId });
// The verifier owns the binding format. Only its presence matters to this resolver.
const child = Object.assign({ ...legacy }, { creatorPlacement: manager });
const board = { projectId: manager.homeProjectId, assistant: { coordinatorThreadId: owner } };

it.effect(
  "checks each bound worker independently and never probes peers inside a transaction",
  () => {
    let records: readonly RemoteAgentRecord[] = [manager, child];
    const store = Layer.mock(RemoteAgentStore)({ listForStatus: Effect.sync(() => records) });
    return Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TABLE projection_threads(thread_id TEXT PRIMARY KEY, project_id TEXT, deleted_at TEXT)`;
      const local = (id: string) =>
        sql`INSERT INTO projection_threads VALUES (${id}, ${board.projectId}, NULL)`;
      yield* local(owner);
      const resolve = yield* makeStatusOwnership;
      const read = Effect.map(
        resolve([board], [child.threadId]),
        (rows) => rows.find((row) => row.threadId === child.threadId)?.statusOwnerId,
      );
      verify.mockReturnValue(true);
      expect(yield* read).toBe(owner);
      expect(verify).toHaveBeenCalledWith(child, manager);
      verify.mockReturnValue(false);
      expect(yield* read).toBeNull();
      verify.mockReturnValue(true);
      records = [manager, child, { ...child, threadId: "other" }];
      verify.mockImplementationOnce(() => false);
      const both = yield* resolve([board], ["child", "other"]);
      expect(both.map((row) => row.statusOwnerId)).toEqual([null, null, owner]);
      verify.mockClear();
      expect(yield* sql.withTransaction(read)).toBeNull();
      for (const invalid of [
        [manager, legacy],
        [child],
        [manager, manager, child],
        [manager, child, child],
        [manager, { ...child, state: "lost" }],
        [manager, { ...child, waitId: "held" }],
        [{ ...manager, manager: false }, child],
        [{ ...manager, homeProjectId: "foreign" }, child],
        [{ ...manager, state: "lost" }, child],
        [{ ...manager, waitId: "held" }, child],
        [{ ...manager, unreachableSince: manager.createdAt }, child],
        [{ ...manager, lastPhase: "stale" }, child],
        [{ ...manager, stoppingAt: manager.createdAt }, child],
        [{ ...manager, state: "settled" }, child],
        [{ ...manager, creatorThreadId: "previous" }, child],
        [{ ...manager, creatorThreadId: "child" }, child],
        [manager, child, makeRecord({ threadId: owner })],
      ] satisfies RemoteAgentRecord[][]) {
        records = invalid;
        expect(yield* read).toBeNull();
      }
      records = [manager, child];
      const archived = {
        ...board,
        assistant: { ...board.assistant, archivedAt: manager.createdAt },
      };
      expect((yield* resolve([archived], ["child"]))[1]?.statusOwnerId).toBeNull();
      yield* local(manager.threadId);
      expect(yield* read).toBeNull();
      records = [child];
      yield* sql`CREATE TABLE orchestration_events(aggregate_kind TEXT,stream_id TEXT,event_type TEXT,sequence INTEGER,payload_json TEXT)`;
      yield* sql`INSERT INTO orchestration_events VALUES ('thread',${manager.threadId},'thread.created',1,json_object('createdByThreadId',${owner}))`;
      expect(yield* read).toBeNull();
      records = [legacy];
      expect(yield* read).toBe(owner);
      records = [manager, child];
      yield* sql`DELETE FROM projection_threads WHERE thread_id = ${manager.threadId}`;
      yield* local(child.threadId);
      expect(yield* read).toBeNull();
      expect(verify).not.toHaveBeenCalled();
    }).pipe(
      Effect.provide(
        store.pipe(Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" }))),
      ),
    );
  },
);

it.effect("runs peer verifications concurrently across bound workers", () => {
  const workers = [
    { ...child, threadId: "worker-1" },
    { ...child, threadId: "worker-2" },
    { ...child, threadId: "worker-3" },
  ];
  const records: readonly RemoteAgentRecord[] = [manager, ...workers];
  const store = Layer.mock(RemoteAgentStore)({ listForStatus: Effect.sync(() => records) });
  return Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE TABLE projection_threads(thread_id TEXT PRIMARY KEY, project_id TEXT, deleted_at TEXT)`;
    yield* sql`INSERT INTO projection_threads VALUES (${owner}, ${board.projectId}, NULL)`;

    const allEntered = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    let inFlight = 0;
    let peakConcurrency = 0;

    verify.mockReset();
    verify.mockImplementation(() =>
      Effect.gen(function* () {
        inFlight += 1;
        peakConcurrency = Math.max(peakConcurrency, inFlight);
        if (inFlight === workers.length) {
          yield* Deferred.succeed(allEntered, undefined);
        }
        yield* Deferred.await(release);
        inFlight -= 1;
        return true;
      }),
    );

    const resolve = yield* makeStatusOwnership;
    const fiber = yield* resolve(
      [board],
      workers.map((worker) => worker.threadId),
    ).pipe(Effect.forkChild);

    // If verification were serial, allEntered would never complete because worker-1 blocks on release.
    yield* Deferred.await(allEntered);
    expect(peakConcurrency).toBe(workers.length);
    yield* Deferred.succeed(release, undefined);

    const result = yield* Fiber.join(fiber);
    expect(result.map((row) => row.statusOwnerId)).toEqual([null, owner, owner, owner]);
  }).pipe(
    Effect.provide(
      store.pipe(Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" }))),
    ),
  );
});
