import { expect, it } from "@effect/vitest";
import {
  EventId,
  OrchestrationProposedPlanId,
  CommandId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
} from "@cp/contracts";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { OrchestrationProjectionPipeline } from "../orchestration/Services/ProjectionPipeline.ts";

import { AgentLineage } from "../orchestration/agentLineage.ts";
import { makeRecord } from "../agentMachines/testFixtures.ts";
import { RemoteAgentStore, RemoteAgentStoreLive } from "../agentMachines/RemoteAgentStore.ts";
import { ProjectionProjectRepositoryLive } from "../persistence/Layers/ProjectionProjects.ts";
import { ServerConfig } from "../config.ts";
import { expandQuietPayload } from "../quietThreads/codec.ts";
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

class HistoryReadError extends Data.TaggedError("HistoryReadError")<{ message: string }> {}
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const decodeJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

const setup = (name: string) =>
  Layer.build(
    Layer.mergeAll(ProjectionProjectRepositoryLive, RemoteAgentStoreLive, AgentLineage.layer).pipe(
      Layer.provideMerge(makeScheduleEngineLayer("project-move-" + name)),
    ),
  );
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

it.effect("rejects aggregate encoded role and memory sizes before collection", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const source = yield* setup("file-budget");
      const original = ProjectId.make("file-budget");
      const src = yield* Effect.provide(create(original), source);
      yield* src.fs.makeDirectory(src.root + "/worker");
      for (const name of ["AGENTS.md", "MEMORY.md", "worker/AGENTS.md"]) {
        const path = src.root + "/" + name;
        yield* src.fs.writeFileString(path, "");
        yield* src.fs.truncate(path, 16 * 1024 * 1024);
      }
      const result = yield* Effect.result(src.data.capture(original));
      expect(result._tag === "Failure" && result.failure.message).toMatch(
        /role and memory files exceed/,
      );
    }),
  ),
);

it.effect(
  "fences edits before staging, during a partial move and across interrupted file cleanup",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const source = yield* setup("file-source");
        const target = yield* setup("file-target");
        const original = ProjectId.make("file-source");
        const destination = ProjectId.make("file-target");
        const moveId = "file-move";
        const src = yield* Effect.provide(create(original), source);
        const dst = yield* Effect.provide(create(destination), target);
        const memory = dst.root + "/MEMORY.md";
        const role = dst.root + "/AGENTS.md";
        const worker = dst.root + "/worker";
        yield* dst.fs.makeDirectory(worker);
        yield* dst.fs.writeFileString(worker + "/AGENTS.md", "original worker");
        yield* dst.fs.writeFileString(role, "original role");
        yield* dst.fs.writeFileString(memory, "original memory");
        yield* src.fs.writeFileString(src.root + "/AGENTS.md", "incoming role");
        yield* src.fs.writeFileString(src.root + "/MEMORY.md", "incoming memory");
        const backup = yield* dst.data.capture(destination);
        const localFileModes = yield* dst.data.fileModes(destination, backup);
        const incoming = yield* src.data.capture(original);
        const sql = yield* Effect.provide(SqlClient.SqlClient, target);
        yield* Effect.provide(acquireProjectMoveFence(destination, moveId), target);
        const backupJson = yield* encodeJson({ ...backup, localFileModes });
        yield* sql`INSERT INTO project_move_receipts
      (project_id,move_id,peer_id,peer_project_id,role,phase,backup)
      VALUES(${destination},${moveId},'peer',${original},'target','staging',${backupJson})`;
        const stage = () => dst.data.install(destination, moveId, incoming, undefined, true);
        // The first install must compare against the receipt, not adopt an edit
        // made while the archive was arriving as the original state.
        yield* dst.fs.writeFileString(memory, "independent");
        expect((yield* Effect.result(stage()))._tag).toBe("Failure");
        expect(yield* dst.fs.readFileString(memory)).toBe("independent");
        yield* dst.fs.writeFileString(memory, "original memory");
        yield* dst.fs.chmod(role, 0o700);
        expect((yield* Effect.result(stage()))._tag).toBe("Failure");
        yield* dst.fs.chmod(role, localFileModes["AGENTS.md"]!);
        yield* stage();
        yield* dst.data.verifyLocalFiles(destination, moveId);
        const partial = () => dst.data.partialDigest(destination, moveId);
        const authorized = yield* partial();
        yield* dst.fs.makeDirectory(dst.root + "/new-role");
        const undo = () =>
          dst.data.recover(destination, moveId, backup, localFileModes, authorized);
        yield* dst.fs.chmod(memory, 0o640);
        expect((yield* Effect.result(partial()))._tag).toBe("Failure");
        expect((yield* Effect.result(stage()))._tag).toBe("Failure");
        expect((yield* Effect.result(undo()))._tag).toBe("Failure");
        expect((yield* Effect.result(dst.data.verifyLocalFiles(destination, moveId)))._tag).toBe(
          "Failure",
        );
        expect((yield* dst.fs.stat(memory)).mode & 0o777).toBe(0o640);
        yield* dst.fs.chmod(memory, 0o600);
        for (const [path, restore] of [
          [memory, "incoming memory"],
          [role, "incoming role"],
          [worker + "/AGENTS.md", null],
          [dst.root + "/new-role/AGENTS.md", null],
        ] as const) {
          yield* dst.fs.writeFileString(path, "independent");
          expect((yield* Effect.result(partial()))._tag).toBe("Failure");
          expect((yield* Effect.result(stage()))._tag).toBe("Failure");
          expect((yield* Effect.result(undo()))._tag).toBe("Failure");
          expect(yield* dst.fs.readFileString(path)).toBe("independent");
          if (restore === null) yield* dst.fs.remove(path);
          else yield* dst.fs.writeFileString(path, restore);
        }
        yield* dst.fs.remove(memory);
        expect((yield* Effect.result(partial()))._tag).toBe("Failure");
        expect(yield* dst.fs.exists(memory)).toBe(false);
        yield* dst.fs.writeFileString(memory, "incoming memory");
        yield* dst.fs.chmod(memory, 0o600);
        const independent = dst.root + "/.cp-move-unrelated";
        yield* dst.fs.writeFileString(independent, "keep");
        // Block the second role after the first one is restored. The cleanup
        // authorization must survive a restart without approving further edits.
        yield* dst.fs.remove(worker, { recursive: true });
        yield* dst.fs.writeFileString(worker, "blocked");
        expect((yield* Effect.result(undo()))._tag).toBe("Failure");
        expect(yield* dst.fs.readFileString(role)).toBe("original role");
        const [staged] = yield* sql<{
          dir: string;
        }>`SELECT json_extract(proof,'$.dir') AS dir FROM project_move_history_claims
          WHERE kind='move-temp' AND project_id=${destination} AND move_id=${moveId}`;
        expect(staged?.dir.startsWith(dst.root + "/")).toBe(false);
        yield* dst.fs.writeFileString(staged!.dir + "/replacement", "partial");
        yield* dst.fs.remove(worker);
        yield* dst.fs.writeFileString(memory, "post-crash edit");
        const restarted = yield* Effect.provide(makeProjectMoveData, target);
        const resume = () =>
          restarted.recover(destination, moveId, backup, localFileModes, authorized);
        expect((yield* Effect.result(resume()))._tag).toBe("Failure");
        expect(yield* dst.fs.readFileString(memory)).toBe("post-crash edit");
        expect(yield* dst.fs.exists(worker)).toBe(false);
        yield* dst.fs.writeFileString(memory, "incoming memory");
        yield* dst.fs.chmod(memory, 0o604);
        expect((yield* Effect.result(resume()))._tag).toBe("Failure");
        expect((yield* dst.fs.stat(memory)).mode & 0o777).toBe(0o604);
        yield* dst.fs.chmod(memory, 0o600);
        yield* resume();
        expect(yield* dst.fs.exists(staged!.dir)).toBe(false);
        expect(yield* dst.fs.readFileString(independent)).toBe("keep");
        expect(yield* dst.fs.readFileString(memory)).toBe("original memory");
        expect(yield* dst.fs.readFileString(worker + "/AGENTS.md")).toBe("original worker");
      }),
    ),
);

it.effect(
  "round trips a fenced Project through separate SQLite environments and verifies destination writes before cleanup",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const source = yield* setup("source");
        const target = yield* setup("destination");
        const original = ProjectId.make("synthetic-origin");
        const destination = ProjectId.make("synthetic-target");
        const coordinator = ThreadId.make("synthetic-manager");
        const agent = ThreadId.make("synthetic-worker");
        const moveId = "synthetic-transfer";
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
        // A line moved out of a release, finished and then closed.
        for (const [step, change] of Object.entries({
          planned: {
            title: "Live",
            summary: "Building",
            statusKind: "in-progress",
            nextDeploy: true,
            deployVersion: "1.2.3",
            outcomes: ["Built", "Tested", "In the build"].map((label) => ({
              label,
              complete: true,
            })),
          },
          finished: { statusKind: "done", nextDeploy: false },
          closed: { statusKind: "done", close: "shipped" },
        } as const))
          yield* src.fixture.dispatch({
            type: "project.status.set",
            actorThreadId: coordinator,
            projectId: original,
            commandId: CommandId.make("live-" + step),
            createdAt: stamp,
            change: { kind: "upsert", id: "live", ...change },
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
        // The board keeps its event ids here. They never travel: an older machine
        // drops the field and would then refuse the move over its digest.
        const [board] = yield* (yield* Effect.provide(SqlClient.SqlClient, source))<{
          events: string | null;
        }>`SELECT json_extract(assistant_json,'$.statusEvents.tests.last') AS events
          FROM projection_projects WHERE project_id=${original}`;
        expect(board?.events).toBeTruthy();
        const live = {
          closed: { at: stamp, as: "shipped", by: "coordinator" },
          removedDeploy: { version: "1.2.3", explicit: true },
        };
        expect(bundle.project.assistant?.statuses?.[1]).toMatchObject(live);
        // An older machine drops these two fields and still has to agree on the digest.
        const older = bundle.project.assistant!.statuses!.map(
          ({ closed: _closed, removedDeploy: _removed, ...row }) => row,
        );
        const received = (statuses: typeof older) =>
          src.data.digest({
            ...bundle,
            project: {
              ...bundle.project,
              assistant: { ...bundle.project.assistant!, statuses },
            },
          });
        expect(received(older)).toBe(src.data.digest(bundle));
        expect(received(older.slice(1))).not.toBe(src.data.digest(bundle));
        expect(bundle.project.assistant).not.toHaveProperty("statusEvents");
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
        const targetSql = yield* Effect.provide(SqlClient.SqlClient, target);
        expect(
          yield* targetSql`SELECT 1 FROM project_move_history_claims WHERE project_id=${destination} LIMIT 1`,
        ).toHaveLength(0);
        // A swapped block must fail before a destination file is linked.
        let verificationPass = 0;
        const swapped: ReadHistory = (index) => {
          if (index === 0) verificationPass++;
          return verificationPass === 3 && index === 1 ? Effect.succeed("d3Jvbmc=") : read(index);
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
          return passes === 3 && index === 2
            ? Effect.fail(new HistoryReadError({ message: "interrupted" }))
            : read(index);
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
        const moved = (yield* dst.data.capture(destination)).project.assistant;
        expect(moved?.maxConcurrentAgents).toBe(20);
        expect(moved?.statuses?.[1]).toMatchObject(live);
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
        yield* dst.data.bindReturnFiles(destination, moveId, back);
        yield* dst.data.bindReturnFiles(destination, moveId, back);
        const returningMemory = dst.root + "/MEMORY.md";
        const saved = (yield* dst.fs.stat(returningMemory)).mode & 0o777;
        yield* dst.fs.chmod(returningMemory, saved ^ 0o040);
        expect(
          (yield* Effect.result(dst.data.bindReturnFiles(destination, moveId, back)))._tag,
        ).toBe("Failure");
        expect(
          (yield* Effect.result(
            dst.data.install(destination, moveId, backup, dst.data.digest(back)),
          ))._tag,
        ).toBe("Failure");
        expect((yield* dst.fs.stat(returningMemory)).mode & 0o777).toBe(saved ^ 0o040);
        yield* dst.fs.chmod(returningMemory, saved);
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
  "moves more than 100,000 events and 60 MiB through fenced SQLite projections and back",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const source = yield* setup("large-source");
        const target = yield* setup("large-target");
        const original = ProjectId.make("large-source");
        const destination = ProjectId.make("large-target");
        const threadId = ThreadId.make("large-coordinator");
        const moveId = "large-move";
        const src = yield* Effect.provide(create(original), source);
        const dst = yield* Effect.provide(create(destination), target);
        const backup = yield* dst.data.capture(destination);
        yield* src.fixture.createThread(original, threadId, "Coordinator", { pinned: true });
        const sql = yield* Effect.provide(SqlClient.SqlClient, source);
        // Reapplying this pin leaves the synthetic projection unchanged. The next
        // real dispatch advances the engine watermark past all the fixture rows.
        yield* sql`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<100001),
      pin AS MATERIALIZED (SELECT * FROM orchestration_events WHERE stream_id=${threadId}
        AND event_type='thread.pinned' LIMIT 1)
      INSERT INTO orchestration_events(event_id,aggregate_kind,stream_id,stream_version,event_type,
        occurred_at,actor_kind,payload_json,metadata_json)
      SELECT 'large-pin-'||n.i,aggregate_kind,stream_id,stream_version+n.i,event_type,
        occurred_at,actor_kind,payload_json,json_object('providerTurnId',${"x".repeat(768)})
        FROM n CROSS JOIN pin ORDER BY n.i`;
        yield* src.fixture.dispatch({
          type: "project.meta.update",
          projectId: original,
          commandId: CommandId.make("large-marker"),
          assistant: { coordinatorThreadId: threadId },
        });
        yield* Effect.provide(acquireProjectMoveFence(original, moveId), source);
        yield* Effect.provide(acquireProjectMoveFence(destination, moveId), target);
        const path = (index: number) => src.config.stateDir + "/record-" + index;
        let bytes = 0;
        const manifest = yield* src.data.capture(original, (index, text) => {
          const length = Buffer.byteLength(text);
          if (length > 1024 * 1024)
            return Effect.fail(new HistoryReadError({ message: "Oversized history block." }));
          bytes += length;
          return src.fs.writeFileString(path(index), text);
        });
        expect(bytes).toBeGreaterThan(60 * 1024 * 1024);
        expect(manifest.historyCount).toBeGreaterThan(780);
        const read: ReadHistory = (index) => src.fs.readFileString(path(index));
        yield* dst.data.install(
          destination,
          moveId,
          manifest,
          undefined,
          true,
          false,
          undefined,
          read,
        );
        const destSql = yield* Effect.provide(SqlClient.SqlClient, target);
        const [row] = yield* destSql<{
          total: number;
        }>`SELECT count(*) AS total FROM orchestration_events
      WHERE stream_id=${threadId} AND event_type='thread.history-restored'`;
        const [sourceCount] = yield* sql<{ total: number }>`SELECT count(*) AS total
          FROM orchestration_events WHERE aggregate_kind='thread' AND stream_id=${threadId}`;
        expect(sourceCount?.total).toBeGreaterThan(100000);
        expect(row?.total).toBe(sourceCount?.total);
        expect(dst.data.digest(yield* dst.data.capture(destination))).toBe(
          src.data.digest(manifest),
        );
        yield* dst.data.install(destination, moveId, backup, src.data.digest(manifest));
        expect(dst.data.digest(yield* dst.data.capture(destination))).toBe(dst.data.digest(backup));
        expect(src.data.digest(yield* src.data.capture(original))).toBe(src.data.digest(manifest));
      }),
    ),
  900_000,
);

it.effect("moves packed coordinator states exactly like the full copies older versions keep", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const source = yield* setup("packed-source");
      const target = yield* setup("packed-target");
      const original = ProjectId.make("packed-source");
      const destination = ProjectId.make("packed-target");
      const threadId = ThreadId.make("packed-coordinator");
      const src = yield* Effect.provide(create(original), source);
      const dst = yield* Effect.provide(create(destination), target);
      yield* src.fixture.createThread(original, threadId, "Coordinator", { pinned: true });
      yield* src.fixture.dispatch({
        type: "project.meta.update",
        projectId: original,
        commandId: CommandId.make("packed-marker"),
        assistant: { coordinatorThreadId: threadId },
      });
      const at = "2026-12-22T00:00:00.000Z";
      for (let i = 0; i < 6; i++)
        yield* src.fixture.dispatch({
          type: "thread.quiet.publish",
          threadId,
          commandId: CommandId.make("packed-" + i),
          createdAt: at,
          quietThread: {
            revision: 1,
            updatedAt: at,
            items: [],
            decisions: [],
            activity: Array.from({ length: 40 }, (_, n) => ({
              id: "event-" + (i + n),
              at,
              source: "Worker",
              action: "Reported",
              result: "Checked item " + (i + n),
            })),
            activeCount: i,
            readRevision: 0,
            alertIds: [],
            history: [],
          },
        });
      const sql = yield* Effect.provide(SqlClient.SqlClient, source);
      const packed = yield* sql<{ sequence: number; payload: string }>`SELECT sequence,
        payload_json AS payload FROM orchestration_events
        WHERE json_type(payload_json,'$.quietThreadZstd')='object'`;
      expect(packed).toHaveLength(6);
      yield* Effect.provide(acquireProjectMoveFence(original, "packed-move"), source);
      yield* Effect.provide(acquireProjectMoveFence(destination, "packed-move"), target);
      const pages: string[] = [];
      const manifest = yield* src.data.capture(original, (index, text) =>
        Effect.sync(() => void (pages[index] = text)),
      );
      expect(pages.join("")).not.toContain("quietThreadZstd");
      yield* dst.data.install(
        destination,
        "packed-move",
        manifest,
        undefined,
        true,
        false,
        undefined,
        (index) => Effect.succeed(pages[index]!),
      );
      expect(dst.data.digest(yield* dst.data.capture(destination))).toBe(src.data.digest(manifest));
      for (const { sequence, payload } of packed)
        yield* sql`UPDATE orchestration_events SET payload_json=${yield* encodeJson(
          expandQuietPayload(yield* decodeJson(payload)),
        )} WHERE sequence=${sequence}`;
      expect(src.data.digest(yield* src.data.capture(original))).toBe(src.data.digest(manifest));
    }),
  ),
);

it.effect(
  "rejects moving a project with a retention-compacted live thread before projectionDigest",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const source = yield* setup("retention-compacted-live");
        const original = ProjectId.make("retention-compacted-live");
        const src = yield* Effect.provide(create(original), source);
        const threadId = ThreadId.make("thread-compacted-live");
        yield* src.fixture.dispatch({
          type: "thread.create",
          commandId: CommandId.make("create-thread-compacted"),
          projectId: original,
          threadId,
          title: "Compacted Live Thread",
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5-codex" },
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdAt: yield* src.fixture.now,
        });
        const sql = yield* Effect.provide(SqlClient.SqlClient, source);
        yield* sql`
        INSERT INTO thread_provider_history_index (
          thread_id, project_id, provider_name, provider_session_id, switch_reason,
          created_at, last_active_at, history_pruned_before_at,
          pruned_message_count, pruned_activity_count
        )
        VALUES (
          ${threadId}, ${original}, 'codex', 'sess-1', 'prune-snapshot',
          '2026-04-01T00:00:00.000Z', '2026-04-05T00:00:00.000Z', '2026-04-01T00:00:00.000Z',
          0, 5
        )
      `;
        const result = yield* Effect.result(src.data.capture(original));
        expect(result._tag).toBe("Failure");
        if (result._tag === "Failure") {
          expect(result.failure.message).toMatch(/retention-compacted history/);
        }
      }),
    ),
);
