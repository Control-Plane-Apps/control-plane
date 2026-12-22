import {
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type ServerProvider,
  type OrchestrationEvent,
} from "@cp/contracts";
import * as NodeSqliteClient from "@cp/shared/nodeSqliteClient";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import createEvents from "../persistence/Migrations/001_OrchestrationEvents.ts";
import { Deferred, Effect, Fiber } from "effect";
import { it, expect, describe } from "@effect/vitest";
import {
  statusCorrections,
  statusClarifications,
  affectedRows,
  acceptsEvidence,
  remoteStatusChanges,
  parseChanges,
  statusQueue,
  statusWrite,
  statusTrigger,
  type Evidence,
} from "./statusModel.ts";
import { statusSelection, makeStatusSessions } from "../textGeneration/StatusSessions.ts";
import type { ProviderInstance } from "../provider/ProviderDriver.ts";

const id = ProjectId.make("p");
const instanceId = ProviderInstanceId.make("codex");
const title = { instanceId, model: "title" };
const note = (text: string): Evidence => ({ ids: [text], text, at: "2026-01-01", from: "team" });
const provider = {
  instanceId,
  driver: "codex",
  enabled: true,
  installed: true,
  auth: { status: "authenticated" },
  models: ["gpt-6.2-luna", "gpt-6-luna", "gpt-6.10-luna", "gpt-7-astra"].map((slug) => ({ slug })),
} as unknown as ServerProvider;
describe("status model", () => {
  it("uses the newest available Luna and pins explicit choices", () => {
    const defaults = { textGenerationModelSelection: title, statusModelSelection: null };
    expect(statusSelection(defaults, [provider])?.model).toBe("gpt-6.10-luna");
    expect(statusSelection({ ...defaults, statusModelSelection: title }, [provider])).toEqual(
      title,
    );
    expect(statusSelection(defaults, [{ ...provider, models: [] }])).toBeUndefined();
    expect(statusSelection(defaults, [{ ...provider, enabled: false }])).toBeUndefined();
  });
  it("discovers custom Codex accounts and never falls through to a title provider or another account", () => {
    const custom = { ...provider, instanceId: ProviderInstanceId.make("custom") };
    const other = {
      ...provider,
      instanceId: ProviderInstanceId.make("other"),
      driver: "claudeAgent",
    } as ServerProvider;
    const settings = {
      textGenerationModelSelection: { ...title, instanceId: other.instanceId },
      statusModelSelection: null,
    };
    expect(statusSelection(settings, [other, custom])).toEqual({
      instanceId: custom.instanceId,
      model: "gpt-6.10-luna",
    });
    expect(statusSelection(settings, [other])).toBeUndefined();
    expect(statusSelection(settings, [other, { ...custom, models: [] }])).toBeUndefined();
    expect(
      statusSelection(settings, [
        other,
        custom,
        { ...custom, instanceId: ProviderInstanceId.make("ambiguous") },
      ]),
    ).toBeUndefined();
    const pinned = {
      ...settings,
      textGenerationModelSelection: { ...title, instanceId: custom.instanceId },
    };
    expect(statusSelection(pinned, [provider, { ...custom, enabled: false }])).toBeUndefined();
    expect(statusSelection(pinned, [provider, { ...custom, models: [] }])).toBeUndefined();
  });
  it.effect("refuses ACP drivers before opening or sending a prompt", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const sessions = yield* makeStatusSessions;
        let opens = 0;
        for (const driverKind of ["grok", "cursor"]) {
          const instance = {
            driverKind,
            textGeneration: {
              openStatusProvider: Effect.sync(() => {
                opens++;
                throw new Error("unexpected open");
              }),
            },
          } as unknown as ProviderInstance;
          expect(
            (yield* Effect.exit(
              sessions.generate(id, instance, "account", {
                prompt: "board",
                instructions: "",
                modelSelection: title,
              }),
            ))._tag,
          ).toBe("Failure");
        }
        expect(opens).toBe(0);
      }),
    ),
  );
  it.effect(
    "recovers stage and outcome corrections without history and expires the previous clarification",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* createEvents;
        const notes = statusClarifications();
        const readCorrections = statusCorrections(sql);
        const insert = (
          seq: number,
          command: string,
          status: unknown,
          project = "p",
        ) => sql`INSERT INTO orchestration_events
      (event_id,aggregate_kind,stream_id,stream_version,event_type,occurred_at,command_id,actor_kind,payload_json,metadata_json)
      VALUES (${String(seq)},'project',${project},${seq},'project.status-updated',${"2026-01-0" + seq},${command},'server',${JSON.stringify({ statusId: "w", status })},'{}')`;
        yield* insert(1, "mcp-status:first", { summary: "Checking" });
        notes.set(id, "w", "mcp-status:first", "Keep checking");
        expect(notes.get(id, "w", (yield* readCorrections(id)).get("w")?.command_id)).toBe(
          "Keep checking",
        );
        yield* insert(2, "mcp-status:second", { outcomes: [{ label: "Ready", complete: true }] });
        yield* insert(3, "status-model:third", { summary: "Done" });
        yield* insert(4, "mcp-status:other", {}, "other");
        const latest = (yield* readCorrections(id)).get("w");
        expect(latest?.occurred_at).toBe("2026-01-02");
        const restarted = statusCorrections(sql);
        expect((yield* restarted(id)).get("w")).toEqual(latest);
        expect(notes.get(id, "w", latest?.command_id)).toBeUndefined();
        const ids = affectedRows(
          [
            {
              id: "w",
              title: "Work",
              summary: "Checking",
              state: "working",
              updatedAt: "",
              agents: [ThreadId.make("a")],
            },
          ],
          ["b"],
          "Unrelated work completed",
        );
        expect(
          acceptsEvidence("w", latest?.occurred_at, [
            note("w"),
            { ...note("other"), ids, at: "2026-01-05" },
          ]),
        ).toBe(false);
        expect(
          acceptsEvidence("w", latest?.occurred_at, [{ ...note("w"), at: "2026-01-05" }]),
        ).toBe(true);
        yield* insert(5, "mcp-status:rollback", {
          kind: "in-progress",
          outcomes: [{ label: "Ready", complete: false }],
        });
        expect(
          acceptsEvidence("w", (yield* readCorrections(id)).get("w")?.occurred_at, [
            { ...note("w"), at: "2026-01-04" },
          ]),
        ).toBe(false);
        yield* insert(6, "mcp-status:remove", null);
        const removed = (yield* statusCorrections(sql)(id)).get("w");
        expect(removed?.command_id).toBe("mcp-status:remove");
        expect(
          acceptsEvidence("w", removed?.occurred_at, [{ ...note("w"), at: "2026-01-05" }]),
        ).toBe(false);
      }).pipe(Effect.provide(NodeSqliteClient.layerMemory())),
  );
  it("wakes on finished, failed, stopped agents and linked reports, ignoring streams and tools", () => {
    for (const status of ["ready", "error", "interrupted", "stopped", "running", "starting"]) {
      const event = {
        type: "thread.session-set",
        metadata: {},
        payload: { session: { status, threadId: "a" } },
      } as OrchestrationEvent;
      expect(!!statusTrigger(event)).toBe(!["starting", "running"].includes(status));
    }
    const message = {
      type: "thread.message-sent",
      metadata: {},
      payload: {
        role: "user",
        text: "Report",
        threadId: "owner",
        source: { kind: "agent", threadId: "remote" },
      },
    };
    expect(statusTrigger(message as OrchestrationEvent)?.agent).toBe("remote");
    expect(
      statusTrigger({
        ...message,
        payload: { ...message.payload, streaming: true },
      } as OrchestrationEvent),
    ).toBeUndefined();
    expect(
      statusTrigger({
        type: "thread.activity-appended",
        metadata: {},
        payload: { activity: { kind: "tool.started" } },
      } as OrchestrationEvent),
    ).toBeUndefined();
    expect(
      affectedRows(
        [
          {
            id: "w",
            title: "Work",
            summary: "A",
            state: "working",
            updatedAt: "",
            agents: [ThreadId.make("remote")],
          },
        ],
        ["remote"],
        "Report",
      ),
    ).toEqual(["w"]);
  });
  it("accepts linked completion, stop and failure without waking on polls or old snapshots", () => {
    const changed = remoteStatusChanges();
    const agent = {
      state: "open",
      threadId: "agent",
      phase: "completed",
    } as import("@cp/contracts").StatusRemoteAgent;
    const seeded = remoteStatusChanges([{ id, remoteAgents: [{ ...agent, phase: "running" }] }]);
    expect(seeded(id, [agent])).toEqual([agent]);
    expect(seeded(id, [agent])).toEqual([]);
    expect(changed(id, [agent])).toHaveLength(0);
    expect(changed(id, [{ ...agent, phase: "running" }])).toHaveLength(0);
    expect(changed(id, [agent])).toHaveLength(1);
    expect(changed(id, [agent])).toHaveLength(0);
    expect(changed(id, [{ ...agent, phase: "failed" }])).toHaveLength(1);
    expect(changed(id, [{ ...agent, state: "settled" }])).toHaveLength(1);
  });
  it("restricts pending decisions and legacy actions to revision-checked history", () => {
    const change = {
      id: "line",
      title: "New",
      summary: "New",
      update: "Testing started.",
      statusKind: "waiting" as const,
      waitingOn: "Tests",
      signal: "risk" as const,
      outcomes: [{ label: "Tested", complete: true }],
    };
    const base = {
      id: "line",
      title: "Original",
      summary: "Old",
      updatedAt: "2026-12-21T01:00:00Z",
      state: "needs-you" as const,
    };
    const decision = { question: "Proceed?", recommendation: "Proceed", openedAt: base.updatedAt };
    const answered = { ...decision, answeredAt: base.updatedAt };
    for (const row of [
      base,
      { ...base, decision },
      { ...base, kind: "decide" as const, questions: [answered, decision] },
    ]) {
      expect(statusWrite(row, change)).toStrictEqual({
        expectedRevision: base.updatedAt,
        change: { kind: "upsert", id: "line", update: change.update },
      });
      expect(statusWrite(row, change, change.update)).toBeUndefined();
    }
    expect(
      statusWrite({ ...base, kind: "decide", decision: answered }, change)?.change,
    ).toStrictEqual({
      kind: "upsert",
      id: change.id,
      summary: change.summary,
      update: change.update,
      statusKind: change.statusKind,
      waitingOn: change.waitingOn,
      signal: change.signal,
    });
    expect(statusWrite(undefined, change)).toBeUndefined();
  });
  it("protects corrections against stale evidence and unrelated work", () => {
    expect(acceptsEvidence("w", "2026-01-02", [note("w")])).toBe(false);
    expect(acceptsEvidence("w", "2025-12-31", [note("other")])).toBe(false);
    expect(acceptsEvidence("w", "2025-12-31", [note("w")])).toBe(true);
  });
  it.effect("writes nothing for no change and rejects questions and unknown operations", () =>
    Effect.gen(function* () {
      expect(yield* parseChanges('{"changes":[]}')).toEqual({ changes: [] });
      for (const bad of [
        { question: "Can I?" },
        { nextDeploy: true },
        { kind: "remove" },
        { statusKind: "decide" },
      ]) {
        const row = {
          id: "w",
          title: "Work",
          summary: "Ready",
          update: "Ready.",
          statusKind: "done",
          ...bad,
        };
        expect((yield* Effect.exit(parseChanges(JSON.stringify({ changes: [row] }))))._tag).toBe(
          "Failure",
        );
      }
    }),
  );
  it.effect(
    "marks immediately, coalesces a burst, and clears after failure until another event",
    () =>
      Effect.gen(function* () {
        yield* Effect.scoped(
          Effect.gen(function* () {
            const start = yield* Deferred.make<void>();
            const gate = yield* Deferred.make<void>();
            const batches: string[][] = [];
            const signals: (readonly string[])[] = [];
            const { enqueue } = statusQueue(
              (_, events) =>
                Effect.gen(function* () {
                  batches.push(events.map((e) => e.text));
                  if (batches.length === 1) {
                    yield* Deferred.succeed(start, undefined);
                    yield* Deferred.await(gate);
                  }
                  if (batches.length === 2) return yield* Effect.fail("unavailable");
                }),
              (_, ids) => signals.push(ids),
            );
            const first = enqueue(id, note("first"))!;
            expect(signals.at(-1)).toEqual(["first"]);
            const fiber = yield* Effect.forkScoped(first);
            yield* Deferred.await(start);
            expect(enqueue(id, note("second"))).toBeUndefined();
            expect(enqueue(id, note("third"))).toBeUndefined();
            expect(signals.at(-1)).toEqual(["first", "second", "third"]);
            yield* Deferred.succeed(gate, undefined);
            yield* Fiber.join(fiber);
            expect(batches).toEqual([["first"], ["second", "third"]]);
            expect(signals.at(-1)).toEqual([]);
            yield* enqueue(id, note("fourth"))!;
            expect(batches.at(-1)).toEqual(["second", "third", "fourth"]);
          }),
        );
      }),
  );
  it.effect(
    "shares a process but isolates projects and resets after 32 turns or an account change",
    () =>
      Effect.gen(function* () {
        let processes = 0,
          opens = 0,
          closes = 0;
        const instance = {
          textGeneration: {
            openStatusProvider: Effect.sync(() => {
              processes++;
              return {
                open: () =>
                  Effect.sync(() => {
                    const session = ++opens;
                    return {
                      generate: () => Effect.succeed(String(session)),
                      close: Effect.sync(() => {
                        closes++;
                      }),
                    };
                  }),
              };
            }),
          },
        } as unknown as ProviderInstance;
        yield* Effect.scoped(
          Effect.gen(function* () {
            const sessions = yield* makeStatusSessions;
            const generate = (project: ProjectId, key = "account") =>
              sessions.generate(project, instance, key, {
                prompt: "",
                instructions: "",
                modelSelection: title,
              });
            expect(yield* generate(id)).toBe("1");
            expect(yield* generate(ProjectId.make("q"))).toBe("2");
            for (let i = 1; i < 32; i++) expect(yield* generate(id)).toBe("1");
            expect(yield* generate(id)).toBe("3");
            expect(yield* generate(id, "changed")).toBe("4");
            expect(processes).toBe(2);
            yield* sessions.expire(299999);
            expect(sessions.projects()).toHaveLength(2);
            yield* sessions.expire(300000);
            expect(sessions.projects()).toEqual([]);
          }),
        );
        expect(closes).toBe(4);
      }),
  );
});

it.effect(
  "supersedes an in-flight result only for the corrected row and carries its evidence",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const started = yield* Deferred.make<void>();
        const resume = yield* Deferred.make<void>();
        const batches: string[][] = [];
        const { enqueue } = statusQueue(
          (_, events, superseded) =>
            Effect.gen(function* () {
              batches.push(events.map((e) => e.text));
              if (batches.length === 1) {
                yield* Deferred.succeed(started, undefined);
                yield* Deferred.await(resume);
                expect(superseded("line")).toBe(true);
                expect(superseded("other")).toBe(false);
              } else expect(superseded("line")).toBe(false);
            }),
          () => {},
        );
        const task = enqueue(id, note("line"))!;
        enqueue(id, note("other"));
        const fiber = yield* Effect.forkScoped(task);
        yield* Deferred.await(started);
        const text = "We pulled Search from the build.";
        const ids = affectedRows(
          [
            {
              id: "line",
              title: "Search",
              summary: "Testing.",
              state: "working",
              updatedAt: "2026-01-01",
            },
            {
              id: "other",
              title: "Research",
              summary: "Testing.",
              state: "working",
              updatedAt: "2026-01-01",
            },
          ],
          ["coordinator"],
          text,
        );
        enqueue(id, { ...note("line"), ids, text, at: "2026-01-02" });
        enqueue(id, { ...note("other"), turnOnly: true, at: "2026-01-02" });
        yield* Deferred.succeed(resume, undefined);
        yield* Fiber.join(fiber);
        expect(batches).toEqual([
          ["line", "other"],
          ["line", text, "other"],
        ]);
      }),
    ),
);
