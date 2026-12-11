// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type OrchestrationProjectShell,
  type OrchestrationThread,
  type OrchestrationThreadShell,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import type { Tool } from "effect/unstable/ai";

import * as MemoryLedger from "../../../memory/MemoryLedger.ts";
import { listArchive, listInbox, readIndex } from "../../../memory/ledgerReader.ts";
import { ProjectionSnapshotQuery } from "../../../orchestration/Services/ProjectionSnapshotQuery.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { MemoryToolkitHandlersLive } from "./handlers.ts";
import { MemoryToolkit } from "./tools.ts";

const PROJECT_ID = ProjectId.make("project-1");
const THREAD_ID = ThreadId.make("thread-1");

const invocation = (
  capabilities: ReadonlyArray<McpInvocationContext.McpCapability>,
): McpInvocationContext.McpInvocationScope => ({
  environmentId: EnvironmentId.make("environment-1"),
  threadId: THREAD_ID,
  providerSessionId: "provider-session-1",
  providerInstanceId: ProviderInstanceId.make("codex"),
  capabilities: new Set(capabilities),
  issuedAt: 1,
});

const project = {
  id: PROJECT_ID,
  title: "Hometrace",
  workspaceRoot: "/workspace/hometrace",
  defaultModelSelection: null,
  scripts: [],
  repositoryIdentity: null,
  createdAt: "2026-08-01T00:00:00.000Z",
  updatedAt: "2026-08-01T00:00:00.000Z",
} as unknown as OrchestrationProjectShell;

const thread = {
  id: THREAD_ID,
  projectId: PROJECT_ID,
  title: "Inspection nav",
  modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
} as unknown as OrchestrationThreadShell;

const makeHarness = (root: string, userMessages: ReadonlyArray<string>) => {
  const dependencies = Layer.mergeAll(
    Layer.mock(ProjectionSnapshotQuery)({
      getThreadShellById: (threadId) =>
        Effect.succeed(threadId === THREAD_ID ? Option.some(thread) : Option.none()),
      getProjectShellById: () => Effect.succeed(Option.some(project)),
      getThreadDetailById: () =>
        Effect.succeed(
          Option.some({
            messages: userMessages.map((text) => ({ role: "user", text })),
          } as unknown as OrchestrationThread),
        ),
    }),
    MemoryLedger.layerForRoot(root),
  );
  return Effect.gen(function* () {
    const context = yield* Layer.build(dependencies);
    const toolkit = yield* MemoryToolkit.pipe(
      Effect.provide(MemoryToolkitHandlersLive.pipe(Layer.provide(Layer.succeedContext(context)))),
    );
    const call = <Name extends keyof typeof MemoryToolkit.tools>(
      name: Name,
      params: Parameters<typeof toolkit.handle<Name>>[1],
      capabilities: ReadonlyArray<McpInvocationContext.McpCapability> = ["memory"],
    ) =>
      toolkit.handle(name, params).pipe(
        Stream.unwrap,
        Stream.runCollect,
        Effect.map(
          (chunk) => chunk.at(-1)!.result as Tool.Success<(typeof MemoryToolkit.tools)[Name]>,
        ),
        Effect.provideService(McpInvocationContext.McpInvocationContext, invocation(capabilities)),
        Effect.provideContext(context),
      );
    return { call };
  });
};

const withRoot = <A, E, R>(use: (root: string) => Effect.Effect<A, E, R>) =>
  Effect.acquireUseRelease(
    Effect.promise(() => NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "memory-tools-"))),
    use,
    (root) => Effect.promise(() => NodeFSP.rm(root, { recursive: true, force: true })),
  );

describe("memory toolkit", () => {
  it.effect("refuses a credential without the memory capability", () =>
    withRoot((root) =>
      Effect.gen(function* () {
        const harness = yield* makeHarness(root, []);
        const error = yield* harness
          .call("memory_recall", { query: "nav" }, ["pull-requests"])
          .pipe(Effect.flip);
        expect(error).toMatchObject({
          _tag: "McpCapabilityUnavailableError",
          capability: "memory",
        });
      }),
    ).pipe(Effect.scoped),
  );

  it.effect("saves Nick's own words as current in the thread's Project", () =>
    withRoot((root) =>
      Effect.gen(function* () {
        const harness = yield* makeHarness(root, [
          "From now on, the inspection nav uses vertical subsections.",
        ]);
        const result = yield* harness.call("memory_record", {
          type: "design",
          title: "Inspection nav uses vertical subsections",
          body: "Subsections stack vertically under each area.",
          area: "design",
          origin: "user",
          quote: "the inspection nav uses vertical subsections",
        });
        expect(result).toMatchObject({ status: "current", scope: "projects/hometrace/design" });
        expect(yield* Effect.promise(() => readIndex(root, "projects/hometrace"))).toContain(
          "Inspection nav uses vertical subsections",
        );
      }),
    ).pipe(Effect.scoped),
  );

  it.effect("sends a claimed quote that Nick never wrote to the inbox", () =>
    withRoot((root) =>
      Effect.gen(function* () {
        const harness = yield* makeHarness(root, ["Please build the nav."]);
        const result = yield* harness.call("memory_record", {
          type: "preference",
          title: "Nick wants tabs",
          body: "Use tabs.",
          origin: "user",
          quote: "always use horizontal tabs",
        });
        expect(result.status).toBe("proposed");
        expect(result.note).toContain("quote was not found");
        expect(yield* Effect.promise(() => listInbox(root))).toHaveLength(1);
      }),
    ).pipe(Effect.scoped),
  );

  it.effect("after a supersede, recall returns the current rule and never the old one", () =>
    withRoot((root) =>
      Effect.gen(function* () {
        const harness = yield* makeHarness(root, [
          "Remember: the inspection nav uses a horizontal tab strip.",
          "No, that's changed. Go with v16: the inspection nav uses vertical subsections.",
        ]);
        const old = yield* harness.call("memory_record", {
          type: "design",
          title: "Inspection nav uses a horizontal tab strip",
          body: "Horizontal tab strip across the top.",
          origin: "user",
          quote: "the inspection nav uses a horizontal tab strip",
        });
        const next = yield* harness.call("memory_supersede", {
          type: "design",
          title: "Inspection nav uses vertical subsections",
          body: "Nick approved v16: subsections stack vertically. Replaces the horizontal tab strip.",
          origin: "user",
          quote: "Go with v16: the inspection nav uses vertical subsections",
          supersedes: [old.id],
        });
        expect(next).toMatchObject({ status: "current", superseded: [old.id] });
        const recall = yield* harness.call("memory_recall", { query: "inspection nav" });
        expect(recall.hits.map((hit) => hit.id)).toEqual([next.id]);
        expect(recall.scopes).toEqual(["global", "projects/hometrace"]);
        const archived = yield* Effect.promise(() => listArchive(root));
        expect(archived.map((memory) => memory.id)).toEqual([old.id]);
      }),
    ).pipe(Effect.scoped),
  );
});
