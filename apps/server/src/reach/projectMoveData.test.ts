import { expect, it } from "@effect/vitest";
import {
  EventId,
  OrchestrationProposedPlanId,
  CommandId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { OrchestrationProjectionPipeline } from "../orchestration/Services/ProjectionPipeline.ts";

import { AgentLineage } from "../orchestration/agentLineage.ts";
import { makeRecord } from "../agentMachines/testFixtures.ts";
import { RemoteAgentStore, RemoteAgentStoreLive } from "../agentMachines/RemoteAgentStore.ts";
import { ProjectionProjectRepositoryLive } from "../persistence/Layers/ProjectionProjects.ts";
import { ServerConfig } from "../config.ts";
import {
  makeScheduleEngineLayer,
  makeScheduleFixture,
} from "../schedules/schedules.testFixtures.ts";
import { acquireProjectMoveFence, releaseProjectMoveFence } from "./projectMoveFence.ts";
import {
  historyReader,
  historyWriter,
  type MoveManifest,
  type ReadHistory,
} from "./projectMoveRecords.ts";
import { makeProjectMoveData } from "./projectMoveData.ts";

it.effect(
  "round trips a fenced Project through separate SQLite environments and verifies destination writes before cleanup",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const setup = (name: string) =>
          Layer.build(
            Layer.mergeAll(
              ProjectionProjectRepositoryLive,
              RemoteAgentStoreLive,
              AgentLineage.layer,
            ).pipe(Layer.provideMerge(makeScheduleEngineLayer("project-move-" + name))),
          );
        const source = yield* setup("source");
        const target = yield* setup("destination");
        const original = ProjectId.make("synthetic-origin");
        const destination = ProjectId.make("synthetic-target");
        const coordinator = ThreadId.make("synthetic-manager");
        const agent = ThreadId.make("synthetic-worker");
        const moveId = "synthetic-transfer";
        const create = (id: ProjectId) =>
          Effect.gen(function* () {
            const fixture = yield* makeScheduleFixture;
            const config = yield* ServerConfig;
            const fs = yield* FileSystem.FileSystem;
            const root = config.stateDir + "/checkout";
            yield* fs.makeDirectory(root, { recursive: true });
            yield* fixture.dispatch({
              type: "project.create",
              projectId: id,
              commandId: CommandId.make("init"),
              title: "Synthetic",
              workspaceRoot: root,
              createdAt: yield* fixture.now,
            });
            return {
              fixture,
              root,
              fs,
              config,
              lineage: yield* AgentLineage,
              data: yield* makeProjectMoveData,
            };
          });
        const src = yield* Effect.provide(create(original), source);
        const dst = yield* Effect.provide(create(destination), target);
        const backup = yield* dst.data.capture(destination);
        yield* src.fixture.createThread(original, coordinator, "Coordinator");
        yield* src.fixture.dispatch({
          type: "project.meta.update",
          projectId: original,
          commandId: CommandId.make("marker"),
          assistant: { coordinatorThreadId: coordinator, maxConcurrentAgents: 20 },
        });
        yield* src.fixture.dispatch({
          type: "thread.create",
          commandId: CommandId.make("spawn"),
          projectId: original,
          threadId: agent,
          title: "Worker",
          createdByThreadId: coordinator,
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5-codex" },
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdAt: yield* src.fixture.now,
        });
        yield* src.fixture.dispatch({
          type: "thread.pin",
          commandId: CommandId.make("pin"),
          threadId: agent,
        });
        yield* src.fixture.setSchedules(original, [
          { id: "daily", cron: "0 9 * * *", target: agent },
        ]);
        const stamp = yield* src.fixture.now;
        yield* src.fixture.dispatch({
          type: "project.schedule.record",
          createdAt: stamp,
          projectId: original,
          scheduleId: "daily",
          commandId: CommandId.make(`cp-schedule-run:${original}:daily:${stamp}`),
          run: { slot: stamp, at: stamp, trigger: "cron", outcome: "sent", threadId: agent },
        });
        yield* src.fixture.dispatch({
          type: "project.status.set",
          actorThreadId: coordinator,
          projectId: original,
          commandId: CommandId.make("status"),
          createdAt: stamp,
          change: {
            kind: "upsert",
            id: "tests",
            title: "Tests",
            state: "queued",
            summary: "Awaiting review",
            agents: [agent],
          },
        });
        const append = (id: string, text: string) => ({
          type: "thread.message.user.append" as const,
          commandId: CommandId.make(id),
          threadId: coordinator,
          createdAt: stamp,
          message: { messageId: MessageId.make(id), text, attachments: [] },
        });
        const message = append("source-msg", "Move this history");
        const attachment = {
          type: "file" as const,
          id: "synthetic-manager-785d58f4-3fa3-4f41-8e25-6f383aade103-txt",
          name: "evidence.txt",
          mimeType: "text/plain",
          sizeBytes: 5,
        };
        yield* src.fs.makeDirectory(src.config.attachmentsDir, { recursive: true });
        yield* src.fs.writeFileString(
          src.config.attachmentsDir + "/" + attachment.id + ".txt",
          "proof",
        );
        yield* dst.fs.makeDirectory(dst.config.attachmentsDir, { recursive: true });
        yield* src.fixture.dispatch({
          ...message,
          message: { ...message.message, attachments: [attachment] },
        });
        yield* src.fs.writeFileString(src.root + "/MEMORY.md", "Source memory\n");
        const concurrent = yield* Effect.result(
          src.data.capture(original, (index) =>
            index === 0
              ? src.fixture.dispatch(append("concurrent", "Concurrent write")).pipe(Effect.asVoid)
              : Effect.void,
          ),
        );
        expect(concurrent._tag).toBe("Failure");
        yield* Effect.provide(acquireProjectMoveFence(original, moveId), source);
        yield* Effect.provide(acquireProjectMoveFence(destination, "aborted-staging"), target);
        // Only this small fixture keeps emitted records in memory.
        const records: string[] = [];
        const read: ReadHistory = (index) => Effect.succeed(records[index]!);
        const bundle = yield* src.data.capture(original, (index, text) =>
          Effect.sync(() => {
            records[index] = text;
          }),
        );
        expect(bundle.threads.every((t) => !t.events.length)).toBe(true);
        expect(bundle.attachments).toEqual([]);
        expect(bundle.receipts).toEqual([]);
        expect(bundle.historyCount).toBe(records.length);
        expect(bundle.project.assistant?.maxConcurrentAgents).toBe(20);
        expect(bundle.project.assistant?.scheduleRuns?.daily?.slot).toBe(stamp);
        expect(src.config.attachmentsDir).not.toBe(dst.config.attachmentsDir);
        const targetFile = dst.config.attachmentsDir + "/" + attachment.id + ".txt";
        expect(yield* dst.fs.exists(targetFile)).toBe(false);
        for (const bad of [
          { ...bundle, historyCount: bundle.historyCount - 1 },
          { ...bundle, historyDigest: "wrong" },
        ]) {
          const result = yield* Effect.result(
            dst.data.install(
              destination,
              "aborted-staging",
              bad,
              undefined,
              true,
              false,
              undefined,
              read,
            ),
          );
          expect(result._tag).toBe("Failure");
          expect(yield* dst.fs.exists(targetFile)).toBe(false);
        }
        // A swapped block must fail before a destination file is linked.
        let verificationPass = 0;
        const swapped: ReadHistory = (index) => {
          if (index === 0) verificationPass++;
          return verificationPass === 2 && index === 1 ? Effect.succeed("d3Jvbmc=") : read(index);
        };
        expect(
          (yield* Effect.result(
            dst.data.install(
              destination,
              "aborted-staging",
              bundle,
              undefined,
              true,
              false,
              undefined,
              swapped,
            ),
          ))._tag,
        ).toBe("Failure");
        expect(yield* dst.fs.exists(targetFile)).toBe(false);
        // Refuse the next page after the first restore transaction commits.
        let passes = 0;
        const interrupted: ReadHistory = (index) => {
          if (index === 0) passes++;
          return passes === 2 && index === 2 ? Effect.fail(new Error("interrupted")) : read(index);
        };
        const refused = yield* Effect.result(
          dst.data.install(
            destination,
            "aborted-staging",
            bundle,
            undefined,
            true,
            false,
            undefined,
            interrupted,
          ),
        );
        expect(refused._tag).toBe("Failure");
        const staging = (yield* dst.fs.readDirectory(dst.config.attachmentsDir)).filter((name) =>
          name.startsWith(".cp-project-move-"),
        );
        expect(staging).toHaveLength(1);
        expect(yield* dst.fs.readDirectory(dst.config.attachmentsDir + "/" + staging[0])).toEqual([
          attachment.id + ".txt",
        ]);
        expect(yield* dst.fs.readFileString(targetFile)).toBe("proof");
        yield* dst.data.install(
          destination,
          "aborted-staging",
          backup,
          yield* dst.data.partialDigest(destination, "aborted-staging"),
        );
        expect(yield* dst.fs.exists(targetFile)).toBe(false);
        yield* Effect.provide(releaseProjectMoveFence(destination, "aborted-staging"), target);
        yield* Effect.provide(acquireProjectMoveFence(destination, moveId), target);
        yield* dst.data.install(
          destination,
          moveId,
          bundle,
          undefined,
          true,
          false,
          undefined,
          read,
        );
        yield* dst.data.install(
          destination,
          moveId,
          bundle,
          undefined,
          true,
          false,
          undefined,
          read,
        );
        expect((yield* dst.data.capture(destination)).project.assistant?.maxConcurrentAgents).toBe(
          20,
        );
        expect(dst.data.digest(yield* dst.data.capture(destination))).toBe(src.data.digest(bundle));
        expect(yield* dst.lineage.creatorOf(agent)).toBe(coordinator);
        expect(
          yield* dst.fs.readFileString(dst.config.attachmentsDir + "/" + attachment.id + ".txt"),
        ).toBe("proof");
        yield* Effect.provide(releaseProjectMoveFence(destination, moveId), target);
        const response = append("new-message", "Destination wrote after activation");
        const responseFile = {
          ...attachment,
          id: "synthetic-manager-785d58f4-3fa3-4f41-8e25-6f383aade104-txt",
        };
        yield* dst.fs.writeFileString(
          dst.config.attachmentsDir + "/" + responseFile.id + ".txt",
          "reply",
        );
        yield* dst.fixture.dispatch({
          ...response,
          message: {
            ...response.message,
            attachments: [responseFile],
            source: { kind: "agent", threadId: agent, threadTitle: "Worker" },
          },
        });
        yield* dst.fixture.dispatch({
          type: "thread.proposed-plan.upsert",
          commandId: CommandId.make("new-plan"),
          threadId: coordinator,
          createdAt: stamp,
          proposedPlan: {
            id: OrchestrationProposedPlanId.make("return-plan"),
            turnId: null,
            planMarkdown: "Test plan",
            implementedAt: null,
            implementationThreadId: null,
            createdAt: stamp,
            updatedAt: stamp,
          },
        });
        yield* dst.fixture.dispatch({
          type: "thread.activity.append",
          commandId: CommandId.make("new-activity"),
          threadId: coordinator,
          createdAt: stamp,
          activity: {
            id: EventId.make("return-activity"),
            tone: "info",
            kind: "synthetic",
            summary: "Test",
            turnId: null,
            payload: { requestId: "return-request" },
            createdAt: stamp,
          },
        });
        const temporary = ThreadId.make("synthetic-removed-agent");
        yield* dst.fixture.dispatch({
          type: "thread.create",
          commandId: CommandId.make("destination-create-temporary"),
          threadId: temporary,
          projectId: destination,
          title: "Temporary",
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5-codex" },
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdAt: stamp,
        });
        yield* dst.fixture.dispatch({
          type: "thread.delete",
          commandId: CommandId.make("remove-agent"),
          threadId: temporary,
        });
        yield* dst.fs.writeFileString(dst.root + "/MEMORY.md", "Destination memory\n");
        yield* Effect.provide(acquireProjectMoveFence(destination, moveId), target);
        const returned: string[] = [];
        const readBack: ReadHistory = (index) => Effect.succeed(returned[index]!);
        const back = yield* dst.data.capture(destination, (index, text) =>
          Effect.sync(() => {
            returned[index] = text;
          }),
        );
        const receivedPath = src.config.attachmentsDir + "/" + responseFile.id + ".txt";
        yield* src.fs.writeFileString(receivedPath, "wrong");
        expect(
          (yield* Effect.result(src.data.verifyReturn(original, moveId, back, readBack)))._tag,
        ).toBe("Failure");
        expect(yield* src.fs.readFileString(receivedPath)).toBe("wrong");
        expect(src.data.digest(yield* src.data.capture(original))).toBe(src.data.digest(bundle));
        yield* src.fs.remove(receivedPath);
        // A single transfer can carry conflicting ownership even on an otherwise empty source.
        for (const type of ["thread.proposed-plan-upserted", "thread.activity-appended"]) {
          const reader = historyReader(back, readBack);
          const edited: string[] = [];
          const writer = historyWriter((index, text) =>
            Effect.sync(() => {
              edited[index] = text;
            }),
          );
          const from = yield* reader.page();
          if (!("events" in from)) return yield* Effect.die("Missing coordinator events");
          const event = from.events.find((e) => e.type === type);
          if (
            !event ||
            (event.type !== "thread.proposed-plan-upserted" &&
              event.type !== "thread.activity-appended")
          )
            return yield* Effect.die("Missing test event");
          yield* writer.page(from);
          // Both small files are each one block.
          yield* writer.append(yield* reader.next());
          yield* writer.append(yield* reader.next());
          yield* writer.page(yield* reader.page());
          const other = yield* reader.page();
          if (!("events" in other)) return yield* Effect.die("Missing agent events");
          const conflicting =
            event.type === "thread.proposed-plan-upserted"
              ? { ...event, aggregateId: agent, payload: { ...event.payload, threadId: agent } }
              : { ...event, aggregateId: agent, payload: { ...event.payload, threadId: agent } };
          yield* writer.page({ ...other, events: [...other.events, conflicting] });
          while (reader.more()) yield* writer.append(yield* reader.next());
          const invalid: MoveManifest = { ...back, ...writer.finish() };
          expect(
            (yield* Effect.result(
              src.data.verifyReturn(original, moveId, invalid, (i) => Effect.succeed(edited[i]!)),
            ))._tag,
          ).toBe("Failure");
        }
        const sql = yield* Effect.provide(SqlClient.SqlClient, source);
        // Exercise the exact projection keys used by ordinary upserts, including approval IDs
        // that are independent of the activity ID itself.
        const outsider = ThreadId.make("unrelated-owner");
        for (const [insert, remove] of [
          [
            sql`INSERT INTO projection_thread_proposed_plans(plan_id,thread_id,plan_markdown,created_at,updated_at) VALUES ('return-plan',${outsider},'Other',${stamp},${stamp})`,
            sql`DELETE FROM projection_thread_proposed_plans WHERE plan_id='return-plan'`,
          ],
          [
            sql`INSERT INTO projection_thread_activities(activity_id,thread_id,tone,kind,summary,payload_json,created_at) VALUES ('return-activity',${outsider},'info','synthetic','Other','{}',${stamp})`,
            sql`DELETE FROM projection_thread_activities WHERE activity_id='return-activity'`,
          ],
          [
            sql`INSERT INTO projection_pending_approvals(request_id,thread_id,status,created_at) VALUES ('return-request',${outsider},'resolved',${stamp})`,
            sql`DELETE FROM projection_pending_approvals WHERE request_id='return-request'`,
          ],
        ] as const) {
          yield* insert;
          expect(
            (yield* Effect.result(src.data.verifyReturn(original, moveId, back, readBack)))._tag,
          ).toBe("Failure");
          yield* remove;
        }
        // The file-registry check occurs after the cross-Project SQL reservation.
        // A local refusal must release every claim before the destination is contacted.
        const registry = yield* Effect.provide(RemoteAgentStore, source);
        yield* registry.put(
          makeRecord({ threadId: temporary, homeProjectId: "unrelated-registry-owner" }),
        );
        expect(
          (yield* Effect.result(src.data.verifyReturn(original, moveId, back, readBack)))._tag,
        ).toBe("Failure");
        expect(
          yield* sql`SELECT identity FROM project_move_history_claims WHERE project_id=${original}`,
        ).toHaveLength(0);
        yield* registry.remove(temporary);
        yield* src.data.verifyReturn(original, moveId, back, readBack);
        expect(yield* src.fs.exists(receivedPath)).toBe(false);
        yield* src.data.install(
          original,
          moveId,
          back,
          undefined,
          false,
          false,
          undefined,
          readBack,
        );
        expect(yield* src.fs.readFileString(receivedPath)).toBe("reply");
        expect(src.data.digest(yield* src.data.capture(original))).toBe(dst.data.digest(back));
        expect(yield* src.fs.readFileString(src.root + "/MEMORY.md")).toBe("Destination memory\n");
        yield* dst.data.install(destination, moveId, backup, dst.data.digest(back));
        expect(yield* dst.fs.exists(targetFile)).toBe(false);
        expect(dst.data.digest(yield* dst.data.capture(destination))).toBe(dst.data.digest(backup));
        yield* Effect.provide(releaseProjectMoveFence(destination, moveId), target);
        yield* Effect.provide(acquireProjectMoveFence(destination, "second-move"), target);
        // This matching file belongs to the destination independently of the
        // second move. Neither staging nor rollback may claim or remove it.
        yield* dst.fs.writeFileString(targetFile, "proof");
        yield* dst.data.install(
          destination,
          "second-move",
          back,
          undefined,
          true,
          false,
          undefined,
          readBack,
        );
        expect(dst.data.digest(yield* dst.data.capture(destination))).toBe(dst.data.digest(back));
        yield* dst.data.install(destination, "second-move", backup, dst.data.digest(back));
        expect(yield* dst.fs.readFileString(targetFile)).toBe("proof");
        yield* Effect.provide(
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            yield* sql`DELETE FROM projection_state WHERE projector='projection.attachment-cleanup'`;
            const pipeline = yield* OrchestrationProjectionPipeline;
            yield* pipeline.bootstrap;
          }),
          target,
        );
        expect(yield* dst.fs.readFileString(targetFile)).toBe("proof");
      }),
    ),
);

it.effect(
  "streams over 100,000 events and 60 MiB without retaining previous batches",
  () =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("large-coordinator");
      const stamp = "2026-12-16T00:00:00.000Z";
      const event = (index: number) => ({
        sequence: 0,
        eventId: EventId.make("pin-" + index),
        aggregateKind: "thread" as const,
        aggregateId: threadId,
        occurredAt: stamp,
        commandId: null,
        causationEventId: null,
        correlationId: null,
        metadata: { providerTurnId: "x".repeat(768) },
        type: "thread.pinned" as const,
        payload: { threadId, pinnedAt: stamp, updatedAt: stamp },
      });
      const count = 100_001;
      let next = 0;
      let encodedBytes = 0;
      const writer = historyWriter((index, text) =>
        Effect.gen(function* () {
          if (Buffer.byteLength(text) > 1024 * 1024)
            return yield* Effect.die("Unbounded history write");
          encodedBytes += Buffer.byteLength(text);
          const page = yield* historyReader({ historyCount: 1, historyDigest: "" }, () =>
            Effect.succeed(text),
          ).page();
          if (!("events" in page) || index * 128 !== next) return yield* Effect.die("Missing page");
          for (const row of page.events) {
            if (row.eventId !== "pin-" + next++) return yield* Effect.die("Changed event order");
          }
        }),
      );
      for (let start = 0; start < count; start += 128) {
        yield* writer.page({
          deleted: false,
          events: Array.from({ length: Math.min(128, count - start) }, (_, i) => event(start + i)),
        });
      }
      expect(next).toBe(count);
      expect(encodedBytes).toBeGreaterThan(60 * 1024 * 1024);
      expect(writer.finish().historyCount).toBe(Math.ceil(count / 128));
    }),
  60_000,
);
