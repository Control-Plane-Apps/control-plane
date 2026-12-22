import {
  DEFAULT_SERVER_SETTINGS,
  type OrchestrationEvent,
  ProjectId,
  ThreadId,
  ProviderInstanceId,
  type StatusRemoteAgent,
  type CodexSettings,
} from "@cp/contracts";
import * as NodeSqliteClient from "@cp/shared/nodeSqliteClient";
import { it, expect } from "@effect/vitest";
import { Deferred, Effect, Fiber, Option, Stream } from "effect";
import { ProviderInstanceRegistry } from "../provider/Services/ProviderInstanceRegistry.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { OrchestrationEngineService } from "./Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "./Services/ProjectionSnapshotQuery.ts";
import { RemoteAgentStore } from "../agentMachines/RemoteAgentStore.ts";
import { makeRecord } from "../agentMachines/testFixtures.ts";
import { subscribeStatusUpdating } from "../statusLive.ts";
import { ServerEnvironment } from "../environment/ServerEnvironment.ts";
import { layer, StatusModelReactor } from "./StatusModelReactor.ts";
import createEvents from "../persistence/Migrations/001_OrchestrationEvents.ts";
import createHistory from "../persistence/Migrations/083_StatusUpdates.ts";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { localStatusOwner, statusEventGate, remoteStatusChanges } from "./statusModel.ts";
import { makeStatusSessions } from "../textGeneration/StatusSessions.ts";
import { codexStatusPoolKey } from "../textGeneration/CodexCoordinatorAnswer.ts";
import type { ProviderInstance } from "../provider/ProviderDriver.ts";

const project = ProjectId.make("project");
const owner = ThreadId.make("owner");
const linked = {
  title: "Remote checks",
  state: "open",
  threadId: "remote",
  phase: "running",
  createdAt: "2026-01-01",
  machineId: "worker",
} as StatusRemoteAgent;

it.effect(
  "only the local coordinator can generate, including across an offline move and rollback",
  () =>
    Effect.gen(function* () {
      const calls: string[] = [];
      const host = (name: string, marker: boolean, hasThread: boolean, role: string) =>
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`CREATE TABLE projection_projects(project_id,assistant_json,deleted_at)`;
          yield* sql`CREATE TABLE projection_threads(thread_id,project_id,created_at,archived_at,deleted_at,settled_at)`;
          yield* sql`CREATE TABLE project_move_receipts(project_id,role,phase,move_id)`;
          yield* sql`CREATE TABLE project_move_fences(project_id,move_id)`;
          yield* sql`INSERT INTO projection_projects VALUES (${project},${marker ? JSON.stringify({ coordinatorThreadId: owner }) : null},NULL)`;
          yield* sql`INSERT INTO projection_threads VALUES (${hasThread ? owner : "worker"},${project},'created',NULL,NULL,NULL)`;
          if (role)
            yield* sql`INSERT INTO project_move_receipts VALUES (${project},${role},'active','move')`;
          const check = localStatusOwner(sql, project, owner);
          yield* createEvents;
          yield* createHistory;
          yield* sql`CREATE TABLE project_move_writers(project_id, operation_id, owner_pid, owner_host, owner_generation, kind, terminal_cwd, terminal_thread, terminal_worktree)`;
          const drained = yield* Deferred.make<void>();
          const generated = yield* Deferred.make<void>();
          const writes: string[] = [];
          const replaceOwner = name === "replace";
          const switchAccount = name === "switch";
          const closed = yield* Deferred.make<void>();
          let account = "initial";
          const result = {
            type: "thread.message-sent",
            sequence: 1,
            metadata: {},
            occurredAt: "2026-01-01",
            payload: {
              threadId: owner,
              role: "user",
              messageId: "cp-push:remote:r",
              source: { kind: "agent", threadId: linked.threadId },
              text: "Tests passed",
            },
          } as OrchestrationEvent;
          const refresh = {
            type: "project.meta-updated",
            sequence: 2,
            occurredAt: "2026-01-01",
            commandId: "remote-status:refresh",
            metadata: {},
            payload: { projectId: project },
          } as OrchestrationEvent;
          const shellOnly = name === "startup" || name === "reconnect";
          // Only a failure can move a line without a report. A plain finish says nothing.
          const finished = shellOnly ? "failed" : "completed";
          const stream = Stream.fromIterable(
            shellOnly
              ? [refresh, refresh, { ...refresh, sequence: 3 } as OrchestrationEvent]
              : [result, result, refresh],
          ).pipe(Stream.ensuring(Deferred.succeed(drained, undefined)));
          const shell = {
            id: project,
            assistant: {
              coordinatorThreadId: owner,
              statuses: [
                {
                  id: "test",
                  title: "Checks",
                  kind: "in-progress",
                  updatedAt: "2025-12-01",
                  agents: [linked.threadId],
                },
              ],
            },
            remoteAgents: [{ ...linked, phase: finished }],
          };
          const instanceId = ProviderInstanceId.make("codex");
          const instance = {
            instanceId,
            driverKind: "codex",
            enabled: true,
            snapshot: {
              getSnapshot: Effect.sync(() => ({
                instanceId,
                driver: "codex",
                enabled: true,
                installed: true,
                auth: { status: "authenticated", account },
                models: [{ slug: "gpt-6-luna" }],
              })),
            },
            textGeneration: {
              openStatusProvider: Effect.succeed({
                open: () =>
                  Effect.sync(() => {
                    // A new auth snapshot can precede the registry notification.
                    if (switchAccount) account = "replacement";
                    return {
                      close: Deferred.succeed(closed, undefined).pipe(Effect.asVoid),
                      generate: (prompt: string) =>
                        Effect.gen(function* () {
                          calls.push(name);
                          expect(prompt).toContain(shellOnly ? "open failed" : "Tests passed");
                          // Acquire the generation permit normally. Replace the owner
                          // only as the separate write permit is acquired.
                          if (replaceOwner)
                            yield* sql`CREATE TRIGGER replace_owner AFTER INSERT ON project_move_writers
                          BEGIN UPDATE projection_threads SET created_at='replacement'; END`;
                          yield* Deferred.succeed(generated, undefined);
                          return '{"changes":[{"id":"test","title":"Checks","summary":"Passed","update":"Tests passed.","statusKind":"in-progress"}]}';
                        }),
                    };
                  }),
              }),
            },
          };
          let subscribed = false;
          yield* Effect.scoped(
            Effect.gen(function* () {
              const start = yield* StatusModelReactor;
              yield* start;
              yield* Deferred.await(drained);
              if (switchAccount) yield* Deferred.await(closed);
              if (name === "current" || name === "startup" || replaceOwner) {
                yield* Deferred.await(generated);
                yield* subscribeStatusUpdating(project).pipe(
                  Stream.filter((snapshot) => !snapshot.ids.length),
                  Stream.runHead,
                );
              }
            }).pipe(
              Effect.provide(layer),
              Effect.provideService(OrchestrationEngineService, {
                latestSequence: Effect.sync(() => (subscribed && shellOnly ? 2 : 0)),
                dispatch: () =>
                  Effect.sync(() => {
                    writes.push("write");
                    return { sequence: 4 };
                  }),
                readEvents: () => Stream.make(refresh),
                subscribeDomainEvents: Effect.sync(() => {
                  subscribed = true;
                  return stream;
                }),
              } as unknown as OrchestrationEngineService["Service"]),
              Effect.provideService(RemoteAgentStore, {
                listForStatus: Effect.sync(() => [
                  makeRecord({
                    homeProjectId: project,
                    threadId: linked.threadId,
                    lastPhase: subscribed || name === "reconnect" ? finished : "running",
                  }),
                ]),
              } as unknown as RemoteAgentStore["Service"]),
              Effect.provideService(ProjectionSnapshotQuery, {
                getProjectShells: () => Effect.succeed([shell]),
                getProjectShellById: () =>
                  Effect.succeed(
                    Option.some({ ...shell, remoteAgents: [{ ...linked, phase: finished }] }),
                  ),
                getThreadShellById: () =>
                  Effect.succeed(Option.some({ id: owner, projectId: project })),
              } as unknown as ProjectionSnapshotQuery["Service"]),
              Effect.provideService(ServerEnvironment, {
                getDescriptor: Effect.succeed({ label: "Studio" }),
              } as unknown as ServerEnvironment["Service"]),
              Effect.provideService(ProviderInstanceRegistry, {
                listInstances: Effect.succeed([instance]),
                streamChanges: Stream.empty,
              } as unknown as ProviderInstanceRegistry["Service"]),
              Effect.provideService(ServerSettingsService, {
                getSettings: Effect.succeed(DEFAULT_SERVER_SETTINGS),
                streamChanges: Stream.empty,
              } as unknown as ServerSettingsService["Service"]),
            ),
          );
          expect(Boolean(yield* check)).toBe(
            name === "current" || shellOnly || replaceOwner || switchAccount,
          );
          expect(writes).toEqual(name === "current" ? ["write"] : []);
          if (replaceOwner) {
            expect(
              yield* sql`SELECT 1 FROM projection_threads WHERE created_at='replacement'`,
            ).toHaveLength(1);
            expect(yield* sql`SELECT * FROM project_move_writers`).toEqual([]);
          }
          if (role === "source") {
            // No response from the new owner is never permission to fall back.
            expect(yield* check).toBeUndefined();
            yield* sql`UPDATE project_move_receipts SET phase='rolled-back'`;
            expect(yield* check).toBeTruthy();
          }
          yield* sql`INSERT INTO project_move_fences(project_id) VALUES (${project})`;
          expect(yield* check).toBeUndefined();
          yield* sql`DELETE FROM project_move_fences`;
          yield* sql`UPDATE projection_threads SET archived_at='archived'`;
          expect(yield* check).toBeUndefined();
        }).pipe(Effect.provide(NodeSqliteClient.layerMemory()));
      yield* host("linked", false, false, "");
      yield* host("replica", true, false, "");
      yield* host("previous", true, true, "source");
      expect(calls).toEqual([]);
      yield* host("current", true, true, "target");
      yield* host("startup", true, true, "");
      yield* host("reconnect", true, true, "");
      yield* host("replace", true, true, "target");
      yield* host("switch", true, true, "target");
      expect(calls).toEqual(["current", "startup", "replace"]);
    }),
);

it("consumes a linked result and its following shell once, without losing siblings on reconnect", () => {
  const gate = statusEventGate(4);
  const event = { sequence: 5, metadata: {} };
  expect(gate(event)).toBe(true);
  expect(gate(event)).toBe(false);
  expect(gate({ sequence: 6, metadata: { historyImport: true } })).toBe(false);
  expect(statusEventGate(6)(event)).toBe(false);
  const restarted = remoteStatusChanges([
    { id: project, remoteAgents: [{ ...linked, phase: "stale", lastActivityAt: "before" }] },
  ]);
  expect(restarted(project, [{ ...linked, phase: "completed", lastActivityAt: "before" }])).toEqual(
    [],
  );
  const sibling = { ...linked, threadId: ThreadId.make("other") };
  const observe = remoteStatusChanges([{ id: project, remoteAgents: [linked, sibling] }]);
  const done = [linked, sibling].map((a) => ({ ...a, phase: "completed" as const }));
  expect(observe(project, done, linked.threadId)).toEqual([]);
  expect(observe(project, done)).toEqual([done[1]]);
  expect(
    observe(
      project,
      done.map((a) => ({ ...a, phase: "stale", unreachableSince: "later" })),
    ),
  ).toEqual([]);
  expect(observe(project, [])).toEqual([]);
  expect(observe(project, done)).toEqual([]);
  expect(observe(project, [linked])).toEqual([]);
  expect(observe(project, done)).toEqual([done[0]]);
});

it.effect(
  "shares compatible concurrent Luna processes without sharing prompts or retaining a former owner",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        let processes = 0;
        const sessions = yield* makeStatusSessions;
        const config = {
          homePath: "/test/codex",
          binaryPath: "codex",
          launchArgs: "",
          shadowHomePath: "",
        } as CodexSettings;
        const env = { HOME: "/test", PATH: "/bin" };
        expect(
          codexStatusPoolKey(config, { ...env, OPENAI_BASE_URL: "unavailable" }),
        ).toBeUndefined();
        const provider = (binaryPath: string) =>
          ({
            driverKind: "codex",
            textGeneration: {
              statusPoolKey: codexStatusPoolKey({ ...config, binaryPath }, env),
              openStatusProvider: Effect.sync(() => {
                processes++;
                return {
                  open: () =>
                    Effect.sync(() => {
                      const context: string[] = [];
                      return {
                        close: Effect.void,
                        generate: (prompt: string) =>
                          Effect.sync(() => {
                            context.push(prompt);
                            return context.join(" ");
                          }),
                      };
                    }),
                };
              }),
            },
          }) as unknown as ProviderInstance;
        const a = provider("codex"),
          b = provider("codex");
        const run = (
          id: string,
          instance: ProviderInstance,
          prompt: string,
          owner = "owner",
          account = "account",
        ) =>
          sessions.generate(
            ProjectId.make(id),
            instance,
            "luna",
            {
              prompt,
              instructions: "",
              modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6-luna" },
            },
            account,
            owner,
          );
        expect(
          yield* Effect.all([run("a", a, "red"), run("b", b, "blue")], { concurrency: 2 }),
        ).toEqual(["red", "blue"]);
        expect(processes).toBe(1);
        expect(yield* run("a", a, "green")).toBe("red green");
        expect(yield* run("b", b, "orange")).toBe("blue orange");
        expect(yield* run("a", a, "new", "replacement")).toBe("new");
        expect(processes).toBe(1);
        expect(yield* run("b", b, "fresh", "owner", "new-account")).toBe("fresh");
        expect(processes).toBe(2);
        expect(yield* run("c", provider("/other/codex"), "third")).toBe("third");
        expect(processes).toBe(3);
      }),
    ),
);

for (const change of ["account", "registry", "before send"] as const) {
  it.effect("discards a pending status session after a change: " + change, () =>
    Effect.scoped(
      Effect.gen(function* () {
        const sessions = yield* makeStatusSessions;
        const opening = yield* Deferred.make<void>();
        const resume = yield* Deferred.make<void>();
        const prompts: string[] = [];
        let closed = 0,
          released = 0;
        const instance = {
          driverKind: "codex",
          textGeneration: {
            openStatusProvider: Effect.gen(function* () {
              yield* Effect.addFinalizer(() =>
                Effect.sync(() => {
                  released++;
                }),
              );
              return {
                open: (input: { prompt: string }) =>
                  Effect.gen(function* () {
                    if (input.prompt) prompts.push(input.prompt);
                    yield* Deferred.succeed(opening, undefined);
                    yield* Deferred.await(resume);
                    return {
                      close: Effect.sync(() => {
                        closed++;
                      }),
                      generate: (prompt: string) =>
                        Effect.sync(() => {
                          prompts.push(prompt);
                          return "unexpected";
                        }),
                    };
                  }),
              };
            }),
          },
        } as unknown as ProviderInstance;
        const pending = yield* Effect.forkScoped(
          sessions.generate(
            project,
            instance,
            "old",
            {
              prompt: "private board",
              instructions: "",
              modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6-luna" },
            },
            "old",
            "owner",
            Effect.sync(() => change !== "before send"),
          ),
        );
        yield* Deferred.await(opening);
        expect(sessions.projects()).toEqual([project]);
        if (change === "account") yield* sessions.invalidate(project, "new");
        if (change === "registry") yield* sessions.reset;
        yield* Deferred.succeed(resume, undefined);
        expect((yield* Fiber.await(pending))._tag).toBe("Failure");
        expect(prompts).toEqual([]);
        expect(closed).toBe(1);
        expect(released).toBe(1);
        expect(sessions.projects()).toEqual([]);
      }),
    ),
  );
}
