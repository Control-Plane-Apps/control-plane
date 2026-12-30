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
} from "@cp/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import type { Tool } from "effect/unstable/ai";

import * as MemoryLedger from "../../../memory/MemoryLedger.ts";
import {
  findById,
  listArchive,
  listDropped,
  listInbox,
  readIndex,
} from "../../../memory/ledgerReader.ts";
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

  it.effect("the proposer drops its own exact duplicate once a current copy exists", () =>
    withRoot((root) =>
      Effect.gen(function* () {
        const harness = yield* makeHarness(root, ["Just keep all the migrated memories please"]);
        const fields = {
          type: "preference" as const,
          title: "No em dashes anywhere",
          body: "Never use em dashes.",
          scope: "global",
        };
        const proposal = yield* harness.call("memory_record", { ...fields, origin: "agent" });
        expect(proposal.status).toBe("proposed");
        const current = yield* harness.call("memory_record", {
          ...fields,
          origin: "user",
          quote: "Just keep all the migrated memories please",
        });
        expect(current.status).toBe("current");

        const inbox = yield* harness.call("memory_inbox", {});
        expect(inbox.proposals.map((p) => p.id)).toEqual([proposal.id]);

        // Supersede still refuses a proposal; drop is the way out.
        const refused = yield* harness
          .call("memory_supersede", {
            ...fields,
            origin: "user",
            quote: "Just keep all the migrated memories please",
            supersedes: [proposal.id],
          })
          .pipe(Effect.flip);
        expect(refused.message).toContain("is a proposal");

        const noDuplicate = yield* harness
          .call("memory_drop", { id: proposal.id, reason: "duplicate" })
          .pipe(Effect.flip);
        expect(noDuplicate.message).toContain("duplicate_of");

        const dropped = yield* harness.call("memory_drop", {
          id: proposal.id,
          reason: "Duplicate of the current copy saved after Nick said keep them",
          duplicate_of: current.id,
        });
        expect(dropped).toMatchObject({ id: proposal.id, status: "dropped" });
        expect(yield* Effect.promise(() => listInbox(root))).toEqual([]);
        const found = yield* Effect.promise(() => findById(root, proposal.id));
        expect(found?.location).toBe("dropped");
        expect(found?.memory.decidedBy).toBe("Inspection nav (gpt-5), its proposer");
        expect(found?.memory.duplicateOf).toBe(current.id);
        const recall = yield* harness.call("memory_recall", { query: "em dashes" });
        expect(recall.hits.map((hit) => hit.id)).toEqual([current.id]);
      }),
    ).pipe(Effect.scoped),
  );

  it.effect(
    "refuses to drop without Nick's words when it is not an exact duplicate or not this thread's",
    () =>
      withRoot((root) =>
        Effect.gen(function* () {
          const harness = yield* makeHarness(root, ["Remember: sign emails as Nick."]);
          const current = yield* harness.call("memory_record", {
            type: "preference",
            title: "Sign emails as Nick",
            body: "Sign off as Nick.",
            scope: "global",
            origin: "user",
            quote: "sign emails as Nick",
          });
          const near = yield* harness.call("memory_record", {
            type: "preference",
            title: "Sign emails as Nick",
            body: "Sign off as Nick, never N.",
            scope: "global",
            origin: "agent",
          });
          const notExact = yield* harness
            .call("memory_drop", { id: near.id, reason: "dup", duplicate_of: current.id })
            .pipe(Effect.flip);
          expect(notExact.message).toContain("not an exact duplicate");

          const exact = yield* harness.call("memory_record", {
            type: "preference",
            title: "Sign emails as Nick",
            body: "Sign off as Nick.",
            scope: "global",
            origin: "agent",
          });
          // Pretend another thread proposed it.
          const file = NodePath.join(root, "inbox", "global", `${exact.id}.md`);
          const text = yield* Effect.promise(() => NodeFSP.readFile(file, "utf8"));
          yield* Effect.promise(() =>
            NodeFSP.writeFile(file, text.replace("thread thread-1,", "thread thread-9,")),
          );
          const otherThread = yield* harness
            .call("memory_drop", { id: exact.id, reason: "dup", duplicate_of: current.id })
            .pipe(Effect.flip);
          expect(otherThread.message).toContain("only the thread that proposed it");
          expect(
            (yield* Effect.promise(() => listInbox(root))).map((m) => m.id).toSorted(),
          ).toEqual([near.id, exact.id].toSorted());
          expect(yield* Effect.promise(() => listDropped(root))).toEqual([]);
        }),
      ).pipe(Effect.scoped),
  );

  it.effect("drops or keeps on Nick's exact words, and refuses words he never wrote", () =>
    withRoot((root) =>
      Effect.gen(function* () {
        const harness = yield* makeHarness(root, [
          "Drop the tabs one, it's wrong.",
          "Keep the plain rows memory.",
        ]);
        const tabs = yield* harness.call("memory_record", {
          type: "design",
          title: "Use tabs",
          body: "Tabs.",
          origin: "agent",
        });
        const rows = yield* harness.call("memory_record", {
          type: "design",
          title: "Use plain rows",
          body: "Plain rows, no boxes.",
          origin: "agent",
        });
        const fake = yield* harness
          .call("memory_accept", { id: rows.id, quote: "keep every memory forever" })
          .pipe(Effect.flip);
        expect(fake.message).toContain("quote was not found");

        const kept = yield* harness.call("memory_accept", {
          id: rows.id,
          quote: "Keep the plain rows memory",
        });
        expect(kept).toMatchObject({ id: rows.id, status: "current" });
        const live = yield* Effect.promise(() => findById(root, rows.id));
        expect(live?.location).toBe("live");
        expect(live?.memory.decidedBy).toBe("Inspection nav (gpt-5) for Nick");
        expect(live?.memory.decisionQuote).toBe(
          'thread thread-1, Nick, "Keep the plain rows memory"',
        );
        expect(live?.memory.source).toContain("proposed by Inspection nav (gpt-5)");

        yield* harness.call("memory_drop", {
          id: tabs.id,
          reason: "Nick said it is wrong",
          quote: "Drop the tabs one, it's wrong",
        });
        expect((yield* Effect.promise(() => listDropped(root))).map((m) => m.id)).toEqual([
          tabs.id,
        ]);
        const again = yield* harness
          .call("memory_accept", { id: tabs.id, quote: "Keep the plain rows memory" })
          .pipe(Effect.flip);
        expect(again.message).toContain("It is dropped");
      }),
    ).pipe(Effect.scoped),
  );
});

it.effect("an explicit scope can name another Project", () =>
  withRoot((root) =>
    Effect.gen(function* () {
      const quote = "Remember the release day";
      const harness = yield* makeHarness(root, [quote]);
      const saved = yield* harness.call("memory_record", {
        type: "decision",
        title: "Release day",
        body: "Friday",
        scope: "projects/other",
        origin: "user",
        quote,
      });
      const named = yield* harness.call("memory_recall", {
        query: "release",
        scope: "projects/other",
      });
      expect(named.hits.map((hit) => hit.id)).toEqual([saved.id]);
      const usual = yield* harness.call("memory_recall", { query: "release" });
      expect(usual.hits).toEqual([]);
    }),
  ).pipe(Effect.scoped),
);

it.effect("simultaneous tools from separate layers share the queue and release the lease", () =>
  withRoot((root) =>
    Effect.gen(function* () {
      const quote = "Remember the report format";
      const a = yield* makeHarness(root, [quote]);
      const b = yield* makeHarness(root, [quote]);
      const rule = {
        type: "decision",
        title: "Report format",
        body: "CSV",
        origin: "user",
        quote,
      } as const;
      const old = yield* a.call("memory_record", rule);
      const [current, extra] = yield* Effect.all(
        [
          a.call("memory_supersede", {
            ...rule,
            type: "correction",
            body: "JSON",
            supersedes: [old.id],
          }),
          b.call("memory_record", { ...rule, scope: "global", body: "PDF" }),
        ],
        { concurrency: 2 },
      );
      const { hits } = yield* a.call("memory_recall", { query: "report format" });
      expect(hits.map((h) => h.id).toSorted()).toEqual([current.id, extra.id].toSorted());
      const notes = hits.flatMap((h) => h.notes).join(" ");
      expect(notes).toContain("Possible conflict");
      expect(notes).not.toContain(old.id);
      const files = yield* Effect.promise(() => NodeFSP.readdir(NodePath.join(root, ".git")));
      expect(files).not.toContain("ledger-writer.lock");
    }),
  ).pipe(Effect.scoped),
);
