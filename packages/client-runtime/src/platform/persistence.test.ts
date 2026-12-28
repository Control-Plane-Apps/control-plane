import {
  OrchestrationProjectShell,
  OrchestrationShellSnapshot,
  OrchestrationThreadShell,
} from "@cp/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";
import * as Arbitrary from "effect/unstable/arbitrary/Arbitrary";

import { acceptsUnchanged, decodeSavedShell, encodeShellSnapshotForCache } from "./persistence.ts";

// Generated values can hold untrimmed strings, which a decoded value never
// has. One encode and decode gives a value a client can hold; values that
// fail are dropped. Size 30 makes the generator fill optional fields.
const sampleDecoded = <S extends Schema.Constraint>(schema: S, count = 1000) =>
  Effect.gen(function* () {
    const encode = Schema.encodeEffect(schema);
    const decode = Schema.decodeEffect(schema);
    const generated = yield* Arbitrary.sampleEffect(Arbitrary.schema(schema), {
      count,
      size: 30,
    });
    const decoded = yield* Effect.forEach(generated, (value) =>
      encode(value).pipe(Effect.flatMap(decode), Effect.option),
    );
    return Arr.getSomes(decoded);
  });
const encodeSnapshot = Schema.encodeEffect(OrchestrationShellSnapshot);

describe("encodeShellSnapshotForCache", () => {
  it.effect("matches the Schema encoding of a generated snapshot", () =>
    Effect.gen(function* () {
      const threads = yield* sampleDecoded(OrchestrationThreadShell);
      const projects = yield* sampleDecoded(OrchestrationProjectShell);
      const snapshot: OrchestrationShellSnapshot = {
        snapshotSequence: 1,
        // The generator rarely makes monogram icons, and they are the one
        // project field whose encoding differs from the decoded value.
        projects: projects.map((project, index) =>
          index % 2 === 0
            ? { ...project, projectIcon: { kind: "monogram", text: "T3", color: "blue" } }
            : project,
        ),
        threads,
        updatedAt: "2026-09-25T00:00:00.000Z",
      };

      expect(threads.length).toBeGreaterThan(0);
      expect(projects.length).toBeGreaterThan(0);
      expect(yield* encodeShellSnapshotForCache(snapshot)).toEqual(yield* encodeSnapshot(snapshot));
    }),
  );
});

const toJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const StoredShell = Schema.Struct({
  schemaVersion: Schema.Literal(1),
  environmentId: Schema.String,
  snapshot: OrchestrationShellSnapshot,
});
const decodeStored = Schema.decodeUnknownEffect(StoredShell);
const decodeStoredJson = Schema.decodeUnknownEffect(Schema.fromJsonString(StoredShell));

/** A thread as JSON, with every optional part that decodes to something else when it is missing. */
const THREAD = {
  id: "thread-1",
  projectId: "project-1",
  title: "Thread",
  modelSelection: {
    instanceId: "codex",
    model: "gpt-5.4",
    options: [{ id: "effort", value: "high" }],
  },
  runtimeMode: "full-access",
  interactionMode: "plan",
  branch: null,
  worktreePath: "/repo/.worktrees/a",
  pullRequests: [
    {
      host: "github.com",
      repository: "example/repo",
      number: 7,
      url: "https://github.com/example/repo/pull/7",
      source: "manual",
      linkedAt: "2026-09-25T00:00:00.000Z",
      snapshot: null,
      stack: null,
    },
  ],
  latestTurn: null,
  createdAt: "2026-09-25T00:00:00.000Z",
  updatedAt: "2026-09-25T00:00:00.000Z",
  archivedAt: null,
  settledOverride: "active",
  settledAt: null,
  session: {
    threadId: "thread-1",
    status: "ready",
    providerName: "codex",
    runtimeMode: "full-access",
    activeTurnId: null,
    lastError: null,
    updatedAt: "2026-09-25T00:00:00.000Z",
  },
  planProgress: { step: "Build", completedSteps: 1, totalSteps: 2 },
  latestUserMessageAt: null,
  hasPendingApprovals: false,
  hasPendingUserInput: false,
  hasActionableProposedPlan: false,
};
const { interactionMode: _interactionMode, ...THREAD_WITHOUT_DEFAULTED_FIELD } = THREAD;
const { hasPendingApprovals: _hasPendingApprovals, ...THREAD_WITHOUT_REQUIRED_FIELD } = THREAD;

const recordWith = (threads: unknown) => ({
  schemaVersion: 1,
  environmentId: "environment-1",
  snapshot: { snapshotSequence: 1, projects: [], threads, updatedAt: "2026-09-25T00:00:00.000Z" },
});

/** Decodes through `decodeSavedShell` and says whether the threads skipped the full decode. */
const load = (raw: string) =>
  Effect.gen(function* () {
    let threadsDecoded = 0;
    const exit = yield* decodeSavedShell((record) => {
      threadsDecoded = (record as any)?.snapshot?.threads?.length ?? 0;
      return decodeStored(record);
    })(raw).pipe(Effect.exit);
    return { value: Exit.isSuccess(exit) ? exit.value : "rejected", quick: threadsDecoded === 0 };
  });
const loadInFull = (raw: string) =>
  decodeStoredJson(raw).pipe(
    Effect.exit,
    Effect.map((exit) => (Exit.isSuccess(exit) ? exit.value : "rejected")),
  );

describe("decodeSavedShell", () => {
  // Also fails when a thread gets a field the quick check cannot judge: such a
  // list still opens correctly, but every start pays for the full decode again.
  it.effect("skips the full decode for every generated thread, with the same result", () =>
    Effect.gen(function* () {
      const threads = yield* sampleDecoded(OrchestrationThreadShell, 250);
      const projects = yield* sampleDecoded(OrchestrationProjectShell, 50);
      const snapshot = yield* encodeShellSnapshotForCache({
        snapshotSequence: 1,
        projects: projects.map((project) => ({
          ...project,
          projectIcon: { kind: "monogram", text: "T3", color: "blue" },
        })),
        threads,
        projectPeerMessageMaxTotal: 5,
        taskIntents: [],
        updatedAt: "2026-09-25T00:00:00.000Z",
      });
      const raw = toJson({ schemaVersion: 1, environmentId: "environment-1", snapshot });

      const loaded = yield* load(raw);
      expect(loaded.quick).toBe(true);
      expect(loaded.value).toEqual(yield* loadInFull(raw));
      for (const [key, field] of Object.entries(OrchestrationThreadShell.fields)) {
        expect(
          threads.some((thread) => key in thread),
          key,
        ).toBe(true);
        if (field.ast.context?.isOptional) {
          expect(
            threads.some((thread) => !(key in thread)),
            key,
          ).toBe(true);
        }
      }
    }),
  );

  it.effect.each([
    ["a missing field that has a default", THREAD_WITHOUT_DEFAULTED_FIELD, "opens"],
    ["a field only a newer app knows", { ...THREAD, addedLater: true }, "opens"],
    [
      "a nested field only a newer app knows",
      { ...THREAD, planProgress: { ...THREAD.planProgress, addedLater: 1 } },
      "opens",
    ],
    [
      "an older model selection",
      { ...THREAD, modelSelection: { provider: "codex", model: "gpt-5.4" } },
      "opens",
    ],
    [
      "older model options",
      { ...THREAD, modelSelection: { ...THREAD.modelSelection, options: { effort: "high" } } },
      "opens",
    ],
    ["untrimmed text", { ...THREAD, title: " Thread " }, "opens"],
    ["a missing required field", THREAD_WITHOUT_REQUIRED_FIELD, "is rejected"],
    ["a value only a newer app knows", { ...THREAD, runtimeMode: "added-later" }, "is rejected"],
    [
      "a damaged nested value",
      { ...THREAD, session: { ...THREAD.session, status: 5 } },
      "is rejected",
    ],
    ["a thread that is not an object", null, "is rejected"],
  ] as const)("uses the full decode for %s", ([, thread, outcome]) =>
    Effect.gen(function* () {
      const raw = toJson(recordWith([THREAD, thread]));
      const loaded = yield* load(raw);

      expect(loaded.quick).toBe(false);
      expect(loaded.value).toEqual(yield* loadInFull(raw));
      expect(loaded.value === "rejected" ? "is rejected" : "opens").toBe(outcome);
    }),
  );

  it.effect("gives the full decode's result for records damaged at any place", () =>
    Effect.gen(function* () {
      // A small fixed-seed generator, so a failure repeats.
      let seed = 1;
      const pick = (count: number) => {
        seed = (seed * 48271) % 2147483647;
        return seed % count;
      };
      const replacements = [null, "", " padded ", "text", -1, 1.5, true, [], {}, [null]];
      const threads = yield* sampleDecoded(OrchestrationThreadShell, 40);
      let rejected = 0;
      let quick = 0;
      for (let round = 0; round < 600; round++) {
        const record: any = structuredClone(recordWith([THREAD, threads[round % threads.length]]));
        let parent = record;
        for (;;) {
          const keys = Object.keys(parent);
          const key = keys[pick(keys.length)]!;
          const child = parent[key];
          const isParent =
            typeof child === "object" && child !== null && Object.keys(child).length > 0;
          if (isParent && pick(8) > 0) {
            parent = child;
            continue;
          }
          const change = pick(3);
          if (change === 0) delete parent[key];
          else if (change === 1) parent[key] = replacements[pick(replacements.length)];
          else parent[Array.isArray(parent) ? parent.length : "unknownKey"] = child;
          break;
        }
        const raw = toJson(record);
        const loaded = yield* load(raw);
        expect(loaded.value, raw).toEqual(yield* loadInFull(raw));
        if (loaded.value === "rejected") rejected += 1;
        else if (loaded.quick) quick += 1;
      }
      expect(rejected).toBeGreaterThan(50);
      expect(quick).toBeGreaterThan(50);
    }),
  );

  it.effect.each([
    "",
    "{not-json",
    toJson(recordWith([THREAD])).slice(0, -20),
    "null",
    "[]",
    "{}",
    '{"schemaVersion":1,"environmentId":"environment-1","snapshot":null}',
    toJson(recordWith({ length: 0 })),
    toJson({ ...recordWith([THREAD]), schemaVersion: 0 }),
    toJson({ ...recordWith([THREAD]), schemaVersion: 2 }),
    toJson({ ...recordWith([THREAD]), schemaVersion: undefined }),
  ])("rejects a damaged or incompatible record: %s", (raw) =>
    Effect.gen(function* () {
      expect((yield* load(raw)).value).toBe("rejected");
      expect(yield* loadInFull(raw)).toBe("rejected");
    }),
  );
});

describe("acceptsUnchanged", () => {
  const Lowercase = Schema.String.pipe(
    Schema.decodeTo(
      Schema.String,
      SchemaTransformation.transform({
        decode: (value) => value.toLowerCase(),
        encode: (value) => value,
      }),
    ),
  );
  const Text = Schema.Struct({ text: Schema.String });

  // What a later app version might add to a thread. Each must send the value
  // to the full decode whenever decoding would change it.
  it.each([
    [
      "a default",
      Schema.String.pipe(Schema.withDecodingDefault(Effect.succeed("a"))),
      "a",
      undefined,
    ],
    [
      "a default on an optional field",
      Schema.optionalKey(Schema.String).pipe(Schema.withDecodingDefaultKey(Effect.succeed("a"))),
      "a",
      undefined,
    ],
    ["a transform", Lowercase, "a", "A"],
    ["an optional transform", Schema.optionalKey(Lowercase), "a", "A"],
    ["a transform in a list", Schema.Array(Lowercase), ["a"], ["a", "A"]],
    ["a transform in a union", Schema.NullOr(Lowercase), null, "A"],
    [
      "an earlier union member that changes the value",
      Schema.Union([Lowercase, Schema.String]),
      "a",
      "A",
    ],
    [
      "an earlier union member that reads text as a number",
      Schema.Union([Schema.NumberFromString, Schema.String]),
      undefined,
      "5",
    ],
    [
      "an earlier union member that drops a key",
      Schema.Union([Text, Schema.Struct({ text: Schema.String, more: Schema.String })]),
      { text: "a" },
      { text: "a", more: "b" },
    ],
    ["a check", Schema.String.check(Schema.isMaxLength(1)), "a", "ab"],
    ["a kind of schema it does not know", Schema.Date, undefined, "2026-09-25T00:00:00.000Z"],
  ] as const)("leaves %s to the full decode", (_, field, unchanged, changed) => {
    const accepts = acceptsUnchanged(Schema.Struct({ field: field as Schema.Top }).ast);

    if (unchanged !== undefined) expect(accepts({ field: unchanged })).toBe(true);
    expect(accepts(changed === undefined ? {} : { field: changed })).toBe(false);
  });

  it("accepts a missing optional field, also when present values are transformed", () => {
    expect(acceptsUnchanged(Schema.Struct({ field: Schema.optionalKey(Lowercase) }).ast)({})).toBe(
      true,
    );
  });
});
