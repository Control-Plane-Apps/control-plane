import {
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type ServerProvider,
  type OrchestrationEvent,
} from "@cp/contracts";
import { Deferred, Effect, Fiber } from "effect";
import { it, expect, describe } from "@effect/vitest";
import {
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
  it("uses the newest available Luna but pins explicit choices and falls back on old servers", () => {
    const defaults = { textGenerationModelSelection: title, statusModelSelection: null };
    expect(statusSelection(defaults, [provider])?.model).toBe("gpt-6.10-luna");
    expect(statusSelection({ ...defaults, statusModelSelection: title }, [provider])).toEqual(
      title,
    );
    expect(statusSelection(defaults, [{ ...provider, models: [] }])).toEqual(title);
    expect(statusSelection(defaults, [{ ...provider, enabled: false }])).toBeUndefined();
  });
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
    ).toStrictEqual({ kind: "upsert", ...change });
    expect(statusWrite(undefined, change)?.expectedRevision).toBeNull();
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
            const enqueue = statusQueue(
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
