import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { ProjectId, RemoteAgentRecord } from "@cp/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { makePeerThread, makeRecord, TEST_NOW } from "../agentMachines/testFixtures.ts";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import { unlinkedReach } from "./Reach.ts";
import { checkWorkerRoute, moveRecord, verifyWorkers } from "./projectMoveAgentRoutes.ts";
import { projectMoveDigest } from "./projectMoveData.ts";

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

it.effect(
  "checks an ordinary worker using only its shell, handoff markers and first user prompt",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const origin = { machineId: "home", projectId: "source" };
      const thread = makePeerThread("worker");
      const request = {
        op: "agent.routeCheck" as const,
        requestId: "synthetic",
        caller: { environmentId: "home", label: "Home", threadId: "", threadTitle: "" },
        input: { origin, threadId: thread.id, machineId: "peer", projectId: thread.projectId },
      };
      const check = (shell = thread, bindFrom?: string) =>
        checkWorkerRoute(
          {
            ...unlinkedReach,
            self: Effect.succeed({ environmentId: "peer", label: "Peer" }),
            machines: Effect.succeed([
              { id: "home", label: "Home" },
              { id: "mini", label: "Mini" },
            ]),
          },
          {
            getThreadShellById: () => Effect.succeed(Option.some(shell)),
            getHandoffActivities: () => Effect.succeed([]),
          },
          bindFrom
            ? {
                ...request,
                op: "agent.bindReturn",
                caller: { ...request.caller, environmentId: bindFrom },
                input: { ...request.input, destination: "mini", target: "new", moveId: "m1" },
              }
            : request,
          sql,
        );

      const source = yield* encodeJson({ kind: "agent", placementHome: origin });
      expect((yield* Effect.result(check()))._tag).toBe("Failure");
      // Both prompts share a timestamp. A later matching prompt must never
      // authenticate a worker originally started by another Project.
      yield* sql`INSERT INTO projection_thread_messages
      (message_id, thread_id, role, source_json, text, is_streaming, created_at, updated_at)
      VALUES ('b', ${thread.id}, 'user', ${source}, 'later', 0, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
             ('a', ${thread.id}, 'user', NULL, 'first', 0, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`;
      expect((yield* Effect.result(check()))._tag).toBe("Failure");
      yield* sql`UPDATE projection_thread_messages SET source_json = ${source} WHERE message_id = 'a'`;
      yield* sql`UPDATE projection_thread_messages SET source_json = NULL WHERE message_id = 'b'`;
      expect(yield* check()).toEqual({ verified: true });
      expect((yield* Effect.result(check(thread, "mini")))._tag).toBe("Failure");
      expect(yield* sql`SELECT * FROM worker_return_routes`).toHaveLength(0);
      expect(yield* check(thread, "home")).toEqual({ bound: "m1" });
      expect(yield* check(thread, "home")).toEqual({ bound: "m1" });
      expect(yield* sql`SELECT * FROM worker_return_routes`).toHaveLength(1);
      for (const change of [
        { projectId: ProjectId.make("other") },
        { archivedAt: thread.createdAt },
        { settledAt: thread.createdAt },
        { hasPendingApprovals: true },
        { hasPendingUserInput: true },
      ]) {
        expect((yield* Effect.result(check({ ...thread, ...change })))._tag).toBe("Failure");
      }
    }).pipe(Effect.provide(SqlitePersistenceMemory.pipe(Layer.provideMerge(NodeServices.layer)))),
);

it.effect("keeps a destination-hosted wait blocked even if the link inventory contains self", () =>
  Effect.gen(function* () {
    const self = { id: "target", label: "Target" };
    const result = yield* Effect.result(
      verifyWorkers(
        {
          ...unlinkedReach,
          self: Effect.succeed({ environmentId: self.id, label: self.label }),
          machines: Effect.succeed([self]),
          call: () => Effect.die("A destination cannot verify itself as a remote worker"),
        },
        [
          {
            threadId: "worker",
            machineId: self.id,
            projectId: "occupied",
            origin: { machineId: "home", projectId: "source" },
            wait: { id: "worker:1234", settled: true },
          },
        ],
      ),
    );
    expect(result._tag).toBe("Failure");
  }),
);

it("keeps the checksum of a moved unanswered launch on an older version", () => {
  // 0.0.149 has every field of this format except startUnconfirmedAt.
  const older = Schema.Struct(Struct.omit(RemoteAgentRecord.fields, ["startUnconfirmedAt"]));
  const moved = moveRecord(
    makeRecord({
      state: "pending",
      createAttempted: true,
      firstMessageId: "first",
      startUnconfirmedAt: TEST_NOW,
      lastPhase: "starting",
    }),
  );
  expect(moved).toMatchObject({ state: "lost", unstartedMove: true });
  const digest = (agent: RemoteAgentRecord) =>
    projectMoveDigest({
      version: 1,
      coordinator: null,
      roles: {},
      memory: null,
      historyDigest: "",
      historyCount: 0,
      threads: [],
      zone: "UTC",
      project: {},
      agents: [agent],
    } as never);
  expect(digest(Schema.decodeUnknownSync(older)(moved))).toBe(digest(moved));
});
