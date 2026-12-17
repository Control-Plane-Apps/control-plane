// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeVM from "node:vm";
import { assert, it } from "@effect/vitest";
import { OrchestrationDispatchCommandError } from "@t3tools/contracts";
import { Cause, Context, Data, Effect, Fiber, Option, Schema } from "effect";

// The bootstrap is private to the per-connection RPC layer. Run its declarations
// with disposable dependencies so no transport, Git process or provider starts.
const source = NodeFS.readFileSync(new URL("./ws.ts", import.meta.url), "utf8");
function declaration(name: string, next: string) {
  const start = source.indexOf("const " + name + " =");
  const end = source.indexOf("const " + next + " =", start);
  assert.isTrue(start >= 0 && end > start, name);
  return source.slice(start, end);
}
const body = NodeModule.stripTypeScriptTypes(
  declaration("toBootstrapDispatchCommandCauseError", "toShellEvent") +
    declaration("dispatchBootstrapTurnStart", "dispatchNormalizedCommand"),
);

const AutomaticCheckout = Context.Reference<{ projectId: string } | undefined>(
  "test/AutomaticCheckout",
  { defaultValue: () => undefined },
);

class GitStepError extends Data.TaggedError("GitStepError")<{ message: string }> {}

function scenario(failure?: "fetch" | "checkout") {
  const events: string[] = [];
  const projectId = "office-project";
  const gitStep = (step: "fetch" | "checkout") =>
    Effect.gen(function* () {
      const scope = yield* AutomaticCheckout;
      events.push(step + ":" + scope?.projectId);
      if (failure === step)
        return yield* Effect.fail(new GitStepError({ message: step + " refused" }));
      return { worktree: { path: "/fixture/worktree", refName: "feature" } };
    });
  const noop = () => Effect.void;
  const bindings = {
    Cause,
    Effect,
    Fiber,
    Option,
    AutomaticCheckout,
    OrchestrationDispatchCommandError,
    isOrchestrationDispatchCommandError: Schema.is(OrchestrationDispatchCommandError),
    officeHost: Effect.succeed("office-1"),
    projectionSnapshotQuery: {
      getActiveProjectByWorkspaceRoot: () => Effect.succeed(Option.some({ id: projectId })),
    },
    gitWorkflow: {
      isRepository: () => Effect.succeed(true),
      remoteExists: () => Effect.succeed(true),
      fetchRemote: () => gitStep("fetch").pipe(Effect.asVoid),
      remoteBranchExists: () => Effect.succeed(true),
      resolveRemoteTrackingCommit: () => Effect.succeed({ commitSha: "a".repeat(40) }),
      hasCommit: () => Effect.succeed(true),
      createWorktree: () => gitStep("checkout"),
    },
    worktreeSetupTracker: {
      begin: noop,
      get: noop,
      finish: noop,
      update: noop,
      stageStatus: noop,
      markUncancellable: noop,
    },
    threadDeletionReactor: { drainThrough: noop },
    refreshGitStatus: noop,
    nowIso: Effect.succeed("2026-12-17T00:00:00Z"),
    serverCommandId: Effect.succeed,
    dispatchFromClient: (command: { type: string; threadId: string }) =>
      Effect.sync(() => {
        assert.equal(command.threadId, "fixture-thread");
        events.push(command.type);
        return { sequence: events.length };
      }),
  };
  const dispatch = NodeVM.compileFunction(
    body + "\nreturn dispatchBootstrapTurnStart;",
    Object.keys(bindings),
  )(...Object.values(bindings)) as (
    command: unknown,
  ) => Effect.Effect<{ sequence: number }, OrchestrationDispatchCommandError>;
  const result = dispatch({
    type: "thread.turn.start",
    threadId: "fixture-thread",
    message: { messageId: "message", text: "begin", attachments: [] },
    bootstrap: {
      createThread: { projectId, modelSelection: { instanceId: "codex" } },
      prepareWorktree: {
        projectCwd: "/fixture",
        baseBranch: "main",
        branch: "feature",
        startFromOrigin: true,
        requireWorktree: true,
      },
    },
  });
  return { result, events };
}

it.effect("refuses an Office fetch before persisting the thread or dispatching a turn", () =>
  Effect.gen(function* () {
    const { result, events } = scenario("fetch");
    const error = yield* Effect.flip(result);
    assert.equal(error.message, "fetch refused");
    assert.equal(error.bootstrapThreadDisposition, "not-created");
    assert.deepEqual(events, ["fetch:office-project"]);
  }),
);

const checkoutEvents = [
  "fetch:office-project",
  "thread.create",
  "thread.message.user.append",
  "thread.session.set",
  "checkout:office-project",
];

it.effect("deletes the persisted thread on checkout failure without starting a turn", () =>
  Effect.gen(function* () {
    const { result, events } = scenario("checkout");
    const error = yield* Effect.flip(result);
    assert.equal(error.message, "checkout refused");
    assert.equal(error.bootstrapThreadDisposition, "deleted");
    assert.deepEqual(events, [...checkoutEvents, "thread.delete"]);
  }),
);

it.effect("dispatches exactly one turn after the Office checkout succeeds", () =>
  Effect.gen(function* () {
    const { result, events } = scenario();
    const receipt = yield* result;
    assert.deepEqual(events, [...checkoutEvents, "thread.meta.update", "thread.turn.start"]);
    assert.equal(receipt.sequence, events.length);
  }),
);
