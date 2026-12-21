import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { git as runGit, listUpstreamCommits } from "./classify-upstream-sync.ts";

const repository = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-upstream-policy-" });
  const git = (...args: string[]) => runGit(args, cwd).pipe(Effect.map((output) => output.trim()));
  yield* git("init", "--initial-branch=base", "--quiet");
  yield* git("config", "user.name", "Policy Test");
  yield* git("config", "user.email", "policy-test@example.invalid");
  yield* git("config", "commit.gpgsign", "false");
  const commit = Effect.fn("commit")(function* (
    filePath: string,
    content: string,
    subject: string,
  ) {
    yield* fs.makeDirectory(path.dirname(path.join(cwd, filePath)), { recursive: true });
    yield* fs.writeFileString(path.join(cwd, filePath), content);
    yield* git("add", "--all");
    yield* git("commit", "--quiet", "-m", subject);
    return yield* git("rev-parse", "HEAD");
  });
  yield* commit("README.md", "base\n", "initial");
  return { cwd, git, commit, fs, path };
});

it.layer(NodeServices.layer)("listUpstreamCommits", (it) => {
  describe("listUpstreamCommits", () => {
    it.effect("includes merged UI changes in the first-parent report", () =>
      Effect.gen(function* () {
        const { cwd, git, commit } = yield* repository;
        yield* git("checkout", "--quiet", "-b", "upstream");
        yield* commit("apps/server/server.ts", "server\n", "infra");
        yield* git("checkout", "--quiet", "-b", "feature");
        yield* commit("apps/web/view.tsx", "UI\n", "UI feature");
        yield* git("checkout", "--quiet", "upstream");
        yield* git("merge", "--quiet", "--no-ff", "feature", "-m", "merge feature");
        const commits = yield* listUpstreamCommits("base", "upstream", cwd);
        assert.deepStrictEqual(
          commits.map(({ subject, class: classification, files }) => ({
            subject,
            classification,
            files,
          })),
          [
            { subject: "infra", classification: "infra", files: ["apps/server/server.ts"] },
            { subject: "merge feature", classification: "ui", files: ["apps/web/view.tsx"] },
          ],
        );
      }).pipe(Effect.scoped),
    );

    it.effect("retains the protected source path when a UI file moves into infrastructure", () =>
      Effect.gen(function* () {
        const { cwd, git, commit, fs, path } = yield* repository;
        yield* commit("apps/web/view.tsx", "shared content\n", "UI base");
        yield* git("checkout", "--quiet", "-b", "upstream");
        yield* fs.makeDirectory(path.join(cwd, "apps/server"), { recursive: true });
        yield* git("mv", "apps/web/view.tsx", "apps/server/view.tsx");
        yield* git("commit", "--quiet", "-m", "move UI");
        yield* git("config", "diff.renames", "true");
        const [commitResult] = yield* listUpstreamCommits("base", "upstream", cwd);
        assert.deepStrictEqual(commitResult?.files, ["apps/server/view.tsx", "apps/web/view.tsx"]);
        assert.strictEqual(commitResult?.class, "ui");
      }).pipe(Effect.scoped),
    );

    it.effect("excludes patches already picked into the fork but retains pending changes", () =>
      Effect.gen(function* () {
        const { cwd, git, commit } = yield* repository;
        yield* git("checkout", "--quiet", "-b", "upstream");
        const picked = yield* commit("apps/server/fix.ts", "fix\n", "upstream fix");
        const pending = yield* commit("apps/server/pending.ts", "pending\n", "pending fix");
        yield* git("checkout", "--quiet", "base");
        yield* commit("fork.md", "fork\n", "fork customization");
        yield* git("cherry-pick", picked);
        const commits = yield* listUpstreamCommits("base", "upstream", cwd);
        assert.deepStrictEqual(
          commits.map(({ sha }) => sha),
          [pending],
        );
      }).pipe(Effect.scoped),
    );
  });
});
