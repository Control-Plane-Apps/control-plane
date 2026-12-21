#!/usr/bin/env node

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/unstable/process";

import {
  classifyUpstreamCommitFiles,
  countUpstreamSyncClasses,
  recommendUpstreamSync,
  renderUpstreamSyncReport,
  type UpstreamSyncCommit,
} from "./lib/upstream-sync-policy.ts";

export class UpstreamGitError extends Schema.TaggedError<UpstreamGitError>()("UpstreamGitError", {
  message: Schema.String,
}) {}

function readFlag(argv: readonly string[], name: string, fallback: string): string {
  const index = argv.indexOf(`--${name}`);
  if (index === -1) {
    return fallback;
  }
  return argv[index + 1] ?? fallback;
}

const collectText = <E>(stream: Stream.Stream<Uint8Array, E>) =>
  stream.pipe(
    Stream.decodeText(),
    Stream.runFold(
      () => "",
      (text, chunk) => text + chunk,
    ),
  );

export const git = Effect.fn("classifyUpstreamSync.git")(function* (
  args: readonly string[],
  cwd: string,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const child = yield* spawner.spawn(
    ChildProcess.make("git", args, { cwd, stdin: "ignore", stdout: "pipe", stderr: "pipe" }),
  );
  const [stdout, stderr, exitCode] = yield* Effect.all(
    [collectText(child.stdout), collectText(child.stderr), child.exitCode],
    { concurrency: "unbounded" },
  );
  if (exitCode !== 0) {
    return yield* new UpstreamGitError({
      message: stderr.trim() || `git ${args.join(" ")} failed`,
    });
  }
  return stdout;
}, Effect.scoped);

export const listUpstreamCommits = Effect.fn("classifyUpstreamSync.listUpstreamCommits")(function* (
  baseRef: string,
  upstreamRef: string,
  cwd: string,
) {
  const log = (yield* git(
    ["log", "--reverse", "--first-parent", "--format=%H\t%s", `${baseRef}..${upstreamRef}`],
    cwd,
  )).trim();
  if (log.length === 0) {
    return [] as UpstreamSyncCommit[];
  }
  const equivalentCommits = new Set(
    (yield* git(["cherry", baseRef, upstreamRef], cwd))
      .split("\n")
      .filter((line) => line.startsWith("- "))
      .map((line) => line.slice(2).trim()),
  );
  return yield* Effect.forEach(
    log.split("\n").filter((line) => !equivalentCommits.has(line.split("\t")[0] ?? "")),
    (line) =>
      Effect.gen(function* () {
        const [sha, ...subjectParts] = line.split("\t");
        // First-parent diffs include changes introduced by merges. Disabling rename
        // detection retains both paths when a protected UI file moves elsewhere.
        const files = (yield* git(
          [
            "diff-tree",
            "--root",
            "--first-parent",
            "-m",
            "--no-commit-id",
            "--name-only",
            "--no-renames",
            "-z",
            "-r",
            sha ?? "",
          ],
          cwd,
        ))
          .split("\0")
          .filter((filePath) => filePath.length > 0);
        return {
          sha: sha ?? "",
          subject: subjectParts.join("\t"),
          files,
          class: classifyUpstreamCommitFiles(files),
        } satisfies UpstreamSyncCommit;
      }),
  );
});

const shortSha = (ref: string, cwd: string) =>
  git(["rev-parse", "--short", ref], cwd).pipe(Effect.map((output) => output.trim()));

const renderJsonReport = (report: unknown) => `${JSON.stringify(report, null, 2)}\n`;

const main = Effect.gen(function* () {
  const path = yield* Path.Path;
  const repoRoot = yield* path.fromFileUrl(new URL("..", import.meta.url));
  const argv = process.argv.slice(2);
  const baseRef = readFlag(argv, "base", "origin/main");
  const upstreamRef = readFlag(argv, "upstream", "upstream/main");
  const json = argv.includes("--json");
  const commits = yield* listUpstreamCommits(baseRef, upstreamRef, repoRoot);
  const classes = commits.map((commit) => commit.class);
  const report = {
    baseRef,
    upstreamRef,
    compareUrl: `https://github.com/pingdotgg/t3code/compare/${yield* shortSha(baseRef, repoRoot)}...${yield* shortSha(upstreamRef, repoRoot)}`,
    recommendation: recommendUpstreamSync(classes),
    counts: countUpstreamSyncClasses(classes),
    commits,
  };
  const output = json ? renderJsonReport(report) : renderUpstreamSyncReport(report);
  yield* Effect.sync(() => process.stdout.write(output));
});

if (import.meta.main) {
  main.pipe(Effect.provide(NodeServices.layer), NodeRuntime.runMain);
}
