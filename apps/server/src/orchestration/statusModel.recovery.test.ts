import {
  DEFAULT_SERVER_SETTINGS,
  type OrchestrationEvent,
  ProjectId,
  ProviderInstanceId,
  TextGenerationError,
  ThreadId,
} from "@cp/contracts";
import * as NodeSqliteClient from "@cp/shared/nodeSqliteClient";
import { expect, it } from "@effect/vitest";
import { Effect, Option, Queue, Stream } from "effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { TestClock } from "effect/testing";
import { RemoteAgentStore } from "../agentMachines/RemoteAgentStore.ts";
import { ServerEnvironment } from "../environment/ServerEnvironment.ts";
import createEvents from "../persistence/Migrations/001_OrchestrationEvents.ts";
import createHistory from "../persistence/Migrations/083_StatusUpdates.ts";
import { ProviderInstanceRegistry } from "../provider/Services/ProviderInstanceRegistry.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { subscribeStatusUpdating } from "../statusLive.ts";
import { OrchestrationEngineService } from "./Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "./Services/ProjectionSnapshotQuery.ts";
import { layer, StatusModelReactor } from "./StatusModelReactor.ts";

type Write = { readonly change: { readonly update?: string } };

// Database reads finish in real time, which the test clock doesn't wait for.
const settle = TestClock.withLive(Effect.sleep("3 millis"));

/** One board whose chosen model does whatever `state` says at the time. */
const board = Effect.fnUntraced(function* (
  name: string,
  use: (h: {
    readonly state: {
      answer: Effect.Effect<string, TextGenerationError>;
      auth: string;
      enabled: boolean;
    };
    readonly calls: { instance: string; prompt: string }[];
    readonly writes: Write[];
    readonly report: (text: string, id?: string) => Effect.Effect<void>;
    readonly paused: Effect.Effect<string | undefined>;
    readonly wait: (seconds: number) => Effect.Effect<void>;
  }) => Effect.Effect<void>,
) {
  const project = ProjectId.make(name);
  const owner = ThreadId.make("owner");
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE projection_projects(project_id,assistant_json,deleted_at)`;
  yield* sql`CREATE TABLE projection_threads(thread_id,project_id,created_at,archived_at,deleted_at,settled_at)`;
  yield* sql`CREATE TABLE project_move_receipts(project_id,role,phase,move_id)`;
  yield* sql`CREATE TABLE project_move_fences(project_id,move_id)`;
  yield* sql`CREATE TABLE project_move_writers(project_id, operation_id, owner_pid, owner_host, owner_generation, kind, terminal_cwd, terminal_thread, terminal_worktree)`;
  yield* sql`INSERT INTO projection_projects VALUES (${project},${'{"coordinatorThreadId":"owner"}'},NULL)`;
  yield* sql`INSERT INTO projection_threads VALUES (${owner},${project},'created',NULL,NULL,NULL)`;
  yield* createEvents;
  yield* createHistory;
  const calls: { instance: string; prompt: string }[] = [];
  const writes: Write[] = [];
  const state = {
    answer: Effect.succeed("") as Effect.Effect<string, TextGenerationError>,
    auth: "authenticated",
    enabled: true,
  };
  const instance = (instanceId: string, driverKind: string) => ({
    instanceId: ProviderInstanceId.make(instanceId),
    driverKind,
    enabled: true,
    snapshot: {
      getSnapshot: Effect.sync(() => ({
        instanceId,
        driver: driverKind,
        enabled: true,
        installed: state.enabled,
        status: "ready",
        auth: { status: state.auth },
        models: [{ slug: "gpt-6-luna" }],
      })),
    },
    textGeneration: {
      openStatusProvider: Effect.succeed({
        open: () =>
          Effect.succeed({
            close: Effect.void,
            generate: (prompt: string) =>
              Effect.suspend(() => {
                calls.push({ instance: instanceId, prompt });
                return state.answer;
              }),
          }),
      }),
    },
  });
  const shell = {
    id: project,
    assistant: {
      coordinatorThreadId: owner,
      statuses: [
        {
          id: "maps",
          title: "Offline maps",
          kind: "in-progress",
          summary: "Building it.",
          updatedAt: "2025-12-01",
          agents: ["maps-agent"],
        },
      ],
    },
  };
  const events = yield* Queue.unbounded<OrchestrationEvent>();
  let sequence = 0;
  yield* Effect.scoped(
    Effect.gen(function* () {
      yield* yield* StatusModelReactor;
      yield* use({
        state,
        calls,
        writes,
        report: (text) =>
          Queue.offer(events, {
            type: "thread.message-sent",
            sequence: ++sequence,
            metadata: {},
            occurredAt: `2026-01-01T00:00:${String(sequence).padStart(2, "0")}Z`,
            payload: {
              threadId: owner,
              role: "user",
              messageId: "report-" + sequence,
              source: { kind: "agent", threadId: "maps-agent" },
              text,
            },
          } as unknown as OrchestrationEvent).pipe(Effect.andThen(settle)),
        paused: subscribeStatusUpdating(project).pipe(
          Stream.runHead,
          Effect.map((snapshot) => Option.getOrUndefined(snapshot)?.paused),
        ),
        wait: (seconds) =>
          Effect.forEach(
            Array.from({ length: Math.ceil(seconds / 5) }),
            () => TestClock.adjust("5 seconds").pipe(Effect.andThen(settle)),
            { discard: true },
          ),
      });
    }).pipe(
      Effect.provide(layer),
      Effect.provideService(OrchestrationEngineService, {
        latestSequence: Effect.succeed(0),
        dispatch: (command: Write) =>
          Effect.sync(() => {
            writes.push(command);
            return { sequence: 0 };
          }),
        readEvents: () => Stream.empty,
        subscribeDomainEvents: Effect.succeed(Stream.fromQueue(events)),
      } as unknown as OrchestrationEngineService["Service"]),
      Effect.provideService(RemoteAgentStore, {
        listForStatus: Effect.succeed([]),
      } as unknown as RemoteAgentStore["Service"]),
      Effect.provideService(ProjectionSnapshotQuery, {
        getProjectShells: () => Effect.succeed([shell]),
        getProjectShellById: () => Effect.succeed(Option.some(shell)),
        getThreadShellById: () => Effect.succeed(Option.some({ id: owner, projectId: project })),
      } as unknown as ProjectionSnapshotQuery["Service"]),
      Effect.provideService(ServerEnvironment, {
        getDescriptor: Effect.succeed({ label: "Studio" }),
      } as unknown as ServerEnvironment["Service"]),
      Effect.provideService(ProviderInstanceRegistry, {
        listInstances: Effect.succeed([
          instance("claude", "claudeAgent"),
          instance("codex", "codex"),
        ]),
        streamChanges: Stream.empty,
      } as unknown as ProviderInstanceRegistry["Service"]),
      Effect.provideService(ServerSettingsService, {
        getSettings: Effect.succeed({
          ...DEFAULT_SERVER_SETTINGS,
          statusModelSelection: {
            instanceId: ProviderInstanceId.make("claude"),
            model: "a-model-nobody-has-heard-of",
          },
        }),
        streamChanges: Stream.empty,
      } as unknown as ServerSettingsService["Service"]),
    ),
  );
}, Effect.provide(NodeSqliteClient.layerMemory()));

const reply = (progress: string) =>
  Effect.succeed(
    `{"changes":[{"id":"maps","title":"Offline maps","progress":"${progress}","statusKind":"in-progress"}]}`,
  );
const fail = (detail: string) =>
  Effect.fail(new TextGenerationError({ operation: "generateThreadTitle", detail }));

it.effect("pauses once for a used-up allowance, then writes what was held up", () =>
  board("allowance", ({ state, calls, writes, report, paused, wait }) =>
    Effect.gen(function* () {
      state.answer = fail("You've hit your weekly limit. Contact someone@example.com");
      yield* report("Offline maps now keep the last viewed area.");
      expect(yield* paused).toBe(
        "Status updates are paused: the Claude allowance is used up. They resume when it renews, or pick another model for status updates in Settings, General.",
      );
      yield* wait(20);
      expect(calls).toHaveLength(1);
      yield* wait(15);
      expect(calls).toHaveLength(2);
      expect(yield* paused).toBeDefined();
      expect(writes).toEqual([]);

      state.answer = reply("Offline maps now keep the last viewed area.");
      yield* wait(65);
      expect(calls).toHaveLength(3);
      expect(calls[2]!.prompt).toContain("keep the last viewed area");
      expect(writes.map((w) => w.change.update)).toEqual([
        "Offline maps now keep the last viewed area.",
      ]);
      expect(yield* paused).toBeUndefined();
      yield* wait(1200);
      expect(calls).toHaveLength(3);
      // The other signed-in account was never asked.
      expect(new Set(calls.map((c) => c.instance))).toEqual(new Set(["claude"]));
    }),
  ),
);

it.effect("sends nothing while signed out and catches up seconds after signing in", () =>
  board("signed-out", ({ state, calls, writes, report, paused, wait }) =>
    Effect.gen(function* () {
      state.auth = "unauthenticated";
      state.answer = reply("Offline maps now keep the last viewed area.");
      yield* report("Offline maps now keep the last viewed area.");
      expect(yield* paused).toBe(
        "Status updates are paused: Claude isn't signed in on Studio. Sign in under Settings, Providers.",
      );
      yield* wait(1000);
      expect(calls).toEqual([]);
      state.auth = "authenticated";
      yield* wait(6);
      expect(calls).toHaveLength(1);
      expect(writes).toHaveLength(1);
      expect(yield* paused).toBeUndefined();
    }),
  ),
);

it.effect("mentions an unexplained failure only when it repeats", () =>
  board("unanswered", ({ state, calls, report, paused, wait }) =>
    Effect.gen(function* () {
      state.answer = Effect.succeed("I could not decide.");
      yield* report("Offline maps now keep the last viewed area.");
      expect(calls).toHaveLength(1);
      expect(yield* paused).toBeUndefined();
      yield* wait(35);
      expect(calls).toHaveLength(2);
      expect(yield* paused).toContain("Claude isn't answering properly on Studio");
    }),
  ),
);

it.effect("doesn't ask the model about a turn that only ended", () =>
  board("quiet", ({ state, calls, report, paused }) =>
    Effect.gen(function* () {
      state.answer = fail("You've hit your weekly limit.");
      yield* report("finished");
      expect(calls).toEqual([]);
      expect(yield* paused).toBeUndefined();
    }),
  ),
);
