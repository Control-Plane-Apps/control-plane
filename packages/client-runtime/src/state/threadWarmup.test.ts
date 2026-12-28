import { EnvironmentId, type OrchestrationThreadDetailSnapshot, ThreadId } from "@cp/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as SubscriptionRef from "effect/SubscriptionRef";

import { EnvironmentSupervisor } from "../connection/supervisor.ts";
import { EnvironmentCacheStore } from "../platform/persistence.ts";
import type { EnvironmentProject, EnvironmentThreadShell } from "./models.ts";
import { ThreadSnapshotLoader } from "./threadSnapshotHttp.ts";
import { saveMissingThreadCopies, selectCoordinatorThreads } from "./threadWarmup.ts";

const MAC = EnvironmentId.make("mac");
const id = (value: string) => ThreadId.make(value);
const copy = (threadId: string, sequence = 1) =>
  ({
    snapshotSequence: sequence,
    thread: { id: threadId },
  }) as unknown as OrchestrationThreadDetailSnapshot;

function run(options: {
  readonly threadIds: ReadonlyArray<string>;
  readonly saved?: Map<string, OrchestrationThreadDetailSnapshot>;
  readonly pagination?: boolean;
  readonly connected?: boolean;
  readonly onLoad?: (threadId: string) => void;
  /** The machine is removed while the first download runs. */
  readonly removedDuringLoad?: boolean;
}) {
  const saved = options.saved ?? new Map<string, OrchestrationThreadDetailSnapshot>();
  const loads: Array<{ threadId: string; window: unknown }> = [];
  return Effect.gen(function* () {
    const session = yield* SubscriptionRef.make(
      options.connected === false
        ? Option.none()
        : Option.some({
            initialConfig: Effect.succeed({
              threadSnapshotPagination: options.pagination ?? true,
            }),
          }),
    );
    const prepared = yield* SubscriptionRef.make(Option.some({}));
    const exit = yield* saveMissingThreadCopies({
      environmentId: MAC,
      threadIds: options.threadIds.map(id),
      turnLimit: 10,
    }).pipe(
      Effect.provideService(EnvironmentSupervisor, { session, prepared } as never),
      Effect.provideService(EnvironmentCacheStore, {
        loadThread: (_environmentId: EnvironmentId, threadId: ThreadId) =>
          Effect.sync(() => Option.fromNullishOr(saved.get(threadId))),
        saveThread: (_environmentId: EnvironmentId, value: OrchestrationThreadDetailSnapshot) =>
          Effect.sync(() => void saved.set(value.thread.id, value)),
      } as never),
      Effect.provideService(ThreadSnapshotLoader, {
        load: (_prepared: unknown, threadId: ThreadId, window: unknown) =>
          Effect.gen(function* () {
            loads.push({ threadId, window });
            options.onLoad?.(threadId);
            if (options.removedDuringLoad) yield* SubscriptionRef.set(session, Option.none());
            return threadId === "missing" ? Option.none() : Option.some(copy(threadId));
          }),
      } as never),
      Effect.exit,
    );
    return { exit, saved, loads };
  });
}

describe("saveMissingThreadCopies", () => {
  it.effect("asks the server only for threads without a saved copy", () =>
    Effect.gen(function* () {
      const { exit, saved, loads } = yield* run({
        threadIds: ["opened", "missing", "new"],
        saved: new Map([["opened", copy("opened", 9)]]),
      });
      expect(loads).toEqual([
        { threadId: "missing", window: { turnLimit: 10 } },
        { threadId: "new", window: { turnLimit: 10 } },
      ]);
      expect([...saved.keys()]).toEqual(["opened", "new"]);
      expect(saved.get("opened")?.snapshotSequence).toBe(9);
      // The caller retries what did not arrive.
      expect(exit).toEqual(Exit.succeed(["missing"]));
    }),
  );

  it.effect("keeps the newer copy of a thread opened during the load", () =>
    Effect.gen(function* () {
      const saved = new Map<string, OrchestrationThreadDetailSnapshot>();
      yield* run({ threadIds: ["a"], saved, onLoad: () => saved.set("a", copy("a", 50)) });
      expect(saved.get("a")?.snapshotSequence).toBe(50);
    }),
  );

  it.effect("writes nothing back once the machine is removed", () =>
    Effect.gen(function* () {
      const { exit, saved, loads } = yield* run({ threadIds: ["a", "b"], removedDuringLoad: true });
      expect(loads.map((load) => load.threadId)).toEqual(["a"]);
      expect([...saved.keys()]).toEqual([]);
      expect(Exit.isFailure(exit)).toBe(true);
    }),
  );

  it.effect("never downloads a whole history", () =>
    Effect.gen(function* () {
      const { loads } = yield* run({ threadIds: ["a"], pagination: false });
      expect(loads).toEqual([]);
    }),
  );

  it.effect("fails without a session so the caller can retry", () =>
    Effect.gen(function* () {
      const { exit } = yield* run({ threadIds: ["a"], connected: false });
      expect(Exit.isFailure(exit)).toBe(true);
    }),
  );
});

describe("selectCoordinatorThreads", () => {
  const project = (coordinator: string, assistant: object = {}) =>
    ({
      environmentId: MAC,
      assistant: { coordinatorThreadId: id(coordinator), ...assistant },
    }) as unknown as EnvironmentProject;
  const thread = (threadId: string, updatedAt: string, archivedAt: string | null = null) =>
    ({
      id: id(threadId),
      environmentId: MAC,
      updatedAt,
      archivedAt,
    }) as unknown as EnvironmentThreadShell;

  it("lists the Assistant first, then live coordinators by activity", () => {
    const at = "2026-12-01T00:00:00.000Z";
    const threads = selectCoordinatorThreads(
      [
        project("older"),
        project("newer"),
        project("assistant", { scope: "global" }),
        project("archived-project", { archivedAt: at }),
        project("retired-project", { retiredAt: at }),
        project("archived-thread"),
      ],
      [
        thread("older", "2026-12-01T00:00:00.000Z"),
        thread("newer", "2026-12-02T00:00:00.000Z"),
        thread("assistant", "2026-11-01T00:00:00.000Z"),
        thread("archived-project", at),
        thread("retired-project", at),
        thread("archived-thread", at, at),
        thread("ordinary", "2026-12-03T00:00:00.000Z"),
      ],
    );
    expect(threads.map((entry) => entry.id)).toEqual(["assistant", "newer", "older"]);
  });
});
