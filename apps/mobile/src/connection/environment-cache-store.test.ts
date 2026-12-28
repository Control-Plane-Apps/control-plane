import {
  EnvironmentId,
  ThreadId,
  ProjectId,
  ProviderInstanceId,
  MessageId,
  type OrchestrationThreadDetailSnapshot,
  type VcsListRefsResult,
} from "@cp/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { vi } from "vite-plus/test";

import { projectFaviconCache } from "../lib/projectFaviconCache";
import { type ClientCacheKind, MobileDatabase } from "../persistence/mobile-database";
import { make } from "./environment-cache-store";

const ENVIRONMENT_ID = EnvironmentId.make("environment-1");
const REFS: VcsListRefsResult = {
  refs: [
    {
      name: "main",
      current: true,
      isDefault: true,
      worktreePath: "/repo",
    },
  ],
  isRepo: true,
  hasPrimaryRemote: true,
  nextCursor: null,
  totalCount: 1,
};

function cacheId(environmentId: EnvironmentId, kind: ClientCacheKind, cacheKey: string) {
  return `${environmentId}:${kind}:${cacheKey}`;
}

function makeDatabase() {
  const values = new Map<string, string>();
  const removed: Array<string> = [];
  const database = MobileDatabase.of({
    loadCache: (environmentId, kind, cacheKey) =>
      Effect.succeed(Option.fromUndefinedOr(values.get(cacheId(environmentId, kind, cacheKey)))),
    listCache: (kind) =>
      Effect.sync(() =>
        [...values.entries()]
          .filter(([key]) => key.split(":")[1] === kind)
          .map(([, payload]) => payload),
      ),
    saveCache: (environmentId, kind, cacheKey, _schemaVersion, payload) =>
      Effect.sync(() => {
        values.set(cacheId(environmentId, kind, cacheKey), payload);
      }),
    removeCache: (environmentId, kind, cacheKey) =>
      Effect.sync(() => {
        const id = cacheId(environmentId, kind, cacheKey);
        removed.push(id);
        values.delete(id);
      }),
    clearCacheKind: (environmentId, kind) =>
      Effect.sync(() => {
        for (const key of values.keys()) {
          if (key.startsWith(`${environmentId}:${kind}:`)) values.delete(key);
        }
      }),
    clearEnvironmentCache: (environmentId) =>
      Effect.sync(() => {
        for (const key of values.keys()) {
          if (key.startsWith(`${environmentId}:`)) values.delete(key);
        }
      }),
    clearAllCaches: Effect.sync(() => values.clear()),
    inspectCaches: Effect.succeed([]),
    loadPreferencesJson: Effect.succeed(Option.none()),
    savePreferencesJson: () => Effect.void,
  });
  return { database, removed, values };
}

describe("mobile SQLite environment cache store", () => {
  it.effect("publishes the cached shell while icon hydration is still pending", () =>
    Effect.gen(function* () {
      const memory = makeDatabase();
      const store = yield* make().pipe(Effect.provideService(MobileDatabase, memory.database));
      const shell = {
        snapshotSequence: 42,
        projects: [],
        threads: [],
        updatedAt: "2026-09-04T00:00:00.000Z",
      };
      yield* store.saveShell(ENVIRONMENT_ID, shell);
      const icons = Promise.withResolvers<void>();
      const hydrate = vi.spyOn(projectFaviconCache, "hydrate").mockReturnValue(icons.promise);
      try {
        expect(yield* store.loadShell(ENVIRONMENT_ID)).toEqual(Option.some(shell));
        expect(hydrate).toHaveBeenCalledOnce();
      } finally {
        icons.resolve();
        hydrate.mockRestore();
      }
    }),
  );

  it.effect.each([
    ["damaged", "{not-json"],
    ["incomplete", '{"schemaVersion":1,"environmentId":"environment-1","snapshot":{"threads":[]}}'],
  ] as const)("discards and removes a %s saved list", ([, payload]) =>
    Effect.gen(function* () {
      const memory = makeDatabase();
      const store = yield* make().pipe(Effect.provideService(MobileDatabase, memory.database));
      const hydrate = vi.spyOn(projectFaviconCache, "hydrate").mockResolvedValue();
      const id = cacheId(ENVIRONMENT_ID, "shell", "snapshot");
      memory.values.set(id, payload);
      try {
        expect(yield* store.loadShell(ENVIRONMENT_ID)).toEqual(Option.none());
        expect(memory.removed).toEqual([id]);
      } finally {
        hydrate.mockRestore();
      }
    }),
  );

  it.effect(
    "invalidates pre-thinking thread caches while preserving current snapshots and other caches",
    () =>
      Effect.gen(function* () {
        const memory = makeDatabase();
        const store = yield* make().pipe(Effect.provideService(MobileDatabase, memory.database));
        const now = "2026-09-04T00:00:00.000Z";
        const snapshot: OrchestrationThreadDetailSnapshot = {
          snapshotSequence: 2,
          thread: {
            id: ThreadId.make("thread-1"),
            projectId: ProjectId.make("project-1"),
            title: "Thread",
            modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            pullRequests: [],
            worktreePath: null,
            latestTurn: null,
            createdAt: now,
            updatedAt: now,
            archivedAt: null,
            settledOverride: null,
            settledAt: null,
            deletedAt: null,
            messages: [
              {
                id: MessageId.make("thinking-1"),
                role: "reasoning",
                text: "Checking the evidence.",
                turnId: null,
                streaming: false,
                createdAt: now,
                updatedAt: now,
              },
            ],
            proposedPlans: [],
            activities: [],
            checkpoints: [],
            session: null,
          },
          page: { beforeCursor: null, hasMore: false, snapshotSequence: 2, threadSequence: 2 },
        };
        yield* store.saveThread(ENVIRONMENT_ID, snapshot);
        yield* store.saveVcsRefs(ENVIRONMENT_ID, "/repo", REFS);
        expect(yield* store.loadThread(ENVIRONMENT_ID, snapshot.thread.id)).toEqual(
          Option.some(snapshot),
        );
        const id = cacheId(ENVIRONMENT_ID, "thread", snapshot.thread.id);
        const original = memory.values.get(id)!;
        const otherThread = ThreadId.make("another-thread");
        const otherId = cacheId(ENVIRONMENT_ID, "thread", otherThread);
        memory.values.set(
          otherId,
          JSON.stringify({ ...JSON.parse(original), threadId: otherThread }),
        );
        expect(yield* store.loadThread(ENVIRONMENT_ID, otherThread)).toEqual(Option.none());
        const otherEnvironment = EnvironmentId.make("another-environment");
        memory.values.set(cacheId(otherEnvironment, "thread", snapshot.thread.id), original);
        expect(yield* store.loadThread(otherEnvironment, snapshot.thread.id)).toEqual(
          Option.none(),
        );
        memory.values.set(otherId, "broken");
        expect(yield* store.loadThread(ENVIRONMENT_ID, otherThread)).toEqual(Option.none());
        expect(memory.values.has(otherId)).toBe(false);
        memory.values.set(
          id,
          JSON.stringify({
            schemaVersion: 3,
            environmentId: ENVIRONMENT_ID,
            threadId: snapshot.thread.id,
            snapshot: {
              ...snapshot,
              thread: {
                ...snapshot.thread,
                messages: snapshot.thread.messages.map((message) => ({
                  ...message,
                  role: "system",
                })),
              },
            },
          }),
        );
        expect(yield* store.loadThread(ENVIRONMENT_ID, snapshot.thread.id)).toEqual(Option.none());
        expect(memory.removed).toEqual([otherId, id]);
        expect(yield* store.loadVcsRefs(ENVIRONMENT_ID, "/repo")).toEqual(Option.some(REFS));
      }),
  );

  it.effect("round-trips schema-validated VCS refs", () =>
    Effect.gen(function* () {
      const memory = makeDatabase();
      const store = yield* make().pipe(Effect.provideService(MobileDatabase, memory.database));

      yield* store.saveVcsRefs(ENVIRONMENT_ID, "/repo", REFS);

      expect(yield* store.loadVcsRefs(ENVIRONMENT_ID, "/repo")).toEqual(Option.some(REFS));
    }),
  );

  it.effect("deletes a corrupt cache record and treats it as a miss", () =>
    Effect.gen(function* () {
      const memory = makeDatabase();
      const store = yield* make().pipe(Effect.provideService(MobileDatabase, memory.database));
      const id = cacheId(ENVIRONMENT_ID, "vcs-refs", "/repo");
      memory.values.set(id, "{not-json");

      expect(yield* store.loadVcsRefs(ENVIRONMENT_ID, "/repo")).toEqual(Option.none());
      expect(memory.removed).toEqual([id]);
    }),
  );

  it.effect("removes one persisted VCS ref snapshot", () =>
    Effect.gen(function* () {
      const memory = makeDatabase();
      const store = yield* make().pipe(Effect.provideService(MobileDatabase, memory.database));
      yield* store.saveVcsRefs(ENVIRONMENT_ID, "/repo", REFS);

      yield* store.removeVcsRefs(ENVIRONMENT_ID, "/repo");

      expect(yield* store.loadVcsRefs(ENVIRONMENT_ID, "/repo")).toEqual(Option.none());
      expect(memory.removed).toContain(cacheId(ENVIRONMENT_ID, "vcs-refs", "/repo"));
    }),
  );

  it.effect("clears every persisted VCS ref snapshot in one environment", () =>
    Effect.gen(function* () {
      const memory = makeDatabase();
      const store = yield* make().pipe(Effect.provideService(MobileDatabase, memory.database));
      const otherEnvironmentId = EnvironmentId.make("environment-2");
      yield* store.saveVcsRefs(ENVIRONMENT_ID, "/repo", REFS);
      yield* store.saveVcsRefs(ENVIRONMENT_ID, "/repo-worktree", REFS);
      yield* store.saveVcsRefs(otherEnvironmentId, "/repo", REFS);

      yield* store.clearVcsRefs(ENVIRONMENT_ID);

      expect(yield* store.loadVcsRefs(ENVIRONMENT_ID, "/repo")).toEqual(Option.none());
      expect(yield* store.loadVcsRefs(ENVIRONMENT_ID, "/repo-worktree")).toEqual(Option.none());
      expect(yield* store.loadVcsRefs(otherEnvironmentId, "/repo")).toEqual(Option.some(REFS));
    }),
  );

  it.effect("clears one environment without touching another", () =>
    Effect.gen(function* () {
      const memory = makeDatabase();
      const store = yield* make().pipe(Effect.provideService(MobileDatabase, memory.database));
      const otherEnvironmentId = EnvironmentId.make("environment-2");
      yield* store.saveVcsRefs(ENVIRONMENT_ID, "/repo", REFS);
      yield* store.saveVcsRefs(otherEnvironmentId, "/repo", REFS);

      yield* store.clear(ENVIRONMENT_ID);

      expect(yield* store.loadVcsRefs(ENVIRONMENT_ID, "/repo")).toEqual(Option.none());
      expect(yield* store.loadVcsRefs(otherEnvironmentId, "/repo")).toEqual(Option.some(REFS));
    }),
  );
});
