import { isDeepStrictEqual } from "node:util";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { expect, it } from "@effect/vitest";
import { HostProcessPlatform } from "@t3tools/shared/hostProcess";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/unstable/process";
import { ServerConfig } from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import { makeGitVcsDriverCore } from "../vcs/GitVcsDriverCore.ts";

type Observation = { readonly command: string; readonly args: readonly string[] };

const prerequisiteReads = [
  ["config", "--get", "checkout.workers"],
  ["rev-parse", "--git-common-dir"],
  ["rev-parse", "--show-toplevel"],
  ["symbolic-ref", "--quiet", "--short", "HEAD"],
];

// Check the complete trace after the driver returns. It can swallow errors during cache invalidation.
export function assertOnlyPrerequisiteReads(calls: readonly Observation[]) {
  for (const { command, args } of calls) {
    if (command !== "git" || !prerequisiteReads.some((read) => isDeepStrictEqual(args, read))) {
      throw new Error(`Unexpected launch: ${command} ${args.join(" ")}`);
    }
  }
}

it("rejects writes and lookalikes of prerequisite reads", () => {
  for (const args of [
    ["symbolic-ref", "HEAD", "refs/heads/feature"],
    ["symbolic-ref", "--quiet", "--short", "HEAD", "refs/heads/feature"],
    ["config", "checkout.workers", "4"],
    ["rev-parse", "--show-toplevel", "HEAD"],
  ]) {
    expect(() => assertOnlyPrerequisiteReads([{ command: "git", args }])).toThrow(
      "Unexpected launch",
    );
  }
  expect(() =>
    assertOnlyPrerequisiteReads([{ command: "other", args: prerequisiteReads[0]! }]),
  ).toThrow("Unexpected launch");
});

it.effect("detects worktree creation and checkout through the Git driver", () => {
  const calls: Observation[] = [];
  const spawner = ChildProcessSpawner.make((command) =>
    Effect.sync(() => {
      if (!ChildProcess.isStandardCommand(command)) throw new Error("Unexpected pipeline");
      calls.push({ command: command.command, args: command.args });
      return ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(1),
        exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        unref: Effect.succeed(Effect.void),
        stdin: Sink.drain,
        stdout: Stream.empty,
        stderr: Stream.empty,
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
      });
    }),
  );
  const input = { cwd: "/synthetic/repo", refName: "feature" };
  return Effect.gen(function* () {
    const git = yield* makeGitVcsDriverCore();
    yield* git.createWorktree({ ...input, path: "/synthetic/checkout" });
    const worktree = calls.splice(0);
    const add = worktree.filter(({ args }) => args.includes("worktree"));
    expect(add).toEqual([
      {
        command: "git",
        args: ["-c", "checkout.workers=0", "worktree", "add", "/synthetic/checkout", "feature"],
      },
    ]);
    expect(() => assertOnlyPrerequisiteReads(worktree)).toThrow("worktree add");
    const reads = worktree.filter((call) => !add.includes(call));
    assertOnlyPrerequisiteReads(reads);
    expect(reads.map(({ args }) => args)).toEqual(expect.arrayContaining(prerequisiteReads));

    yield* git.switchRef(input);
    const checkout = calls.filter(({ args }) => args[0] === "checkout");
    expect(checkout).toEqual([{ command: "git", args: ["checkout", "feature", "--"] }]);
    expect(() => assertOnlyPrerequisiteReads(checkout)).toThrow("checkout feature --");
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        Layer.succeed(HostProcessPlatform, "linux"),
        Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
        ServerSettings.layerTest(),
        Layer.mock(ServerConfig)({ worktreesDir: "/synthetic" }),
        NodeCrypto.layer,
        Path.layer,
        FileSystem.layerNoop({}),
      ),
    ),
  );
});
