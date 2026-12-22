import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as GitHubCli from "../sourceControl/GitHubCli.ts";
import { PublishedReleases, isReleaseVersion, layer, releaseTag } from "./releaseFacts.ts";

type Execute = GitHubCli.GitHubCli["Service"]["execute"];
const host = (execute: Execute) =>
  layer.pipe(Layer.provide(Layer.mock(GitHubCli.GitHubCli)({ execute })));
const read = (
  repository: { host: string; repository: string },
  answer: ReturnType<Execute>,
  calls: (readonly string[])[] = [],
) =>
  Effect.flatMap(PublishedReleases, (releases) => releases.tags(repository)).pipe(
    Effect.provide(
      host((input) => {
        calls.push(input.args);
        return answer;
      }),
    ),
  );
const output = (stdout: string) =>
  Effect.succeed({ stdout, stderr: "", exitCode: 0 } as never) as ReturnType<
    GitHubCli.GitHubCli["Service"]["execute"]
  >;
const app = { host: "github.com", repository: "acme/app" };

it.effect("counts published releases and never drafts", () =>
  Effect.gen(function* () {
    const calls: (readonly string[])[] = [];
    const tags = yield* read(
      app,
      output(`[{"tag_name":"v2.0.0","draft":false,"published_at":"2026-12-01T00:00:00Z"},
        {"tag_name":"2.0.1","draft":true,"published_at":null},
        {"tag_name":"2.0.2","draft":false,"published_at":null}]`),
      calls,
    );
    expect([...tags]).toEqual([["v2.0.0", "2026-12-01T00:00:00Z"]]);
    expect(releaseTag(tags, "2.0.0")).toBe("v2.0.0");
    expect(releaseTag(tags, "2.0.1")).toBeUndefined();
    expect(calls).toHaveLength(1);
    expect(isReleaseVersion("2.0.0-beta")).toBe(false);
  }),
);

it.effect("asks nothing of a host it cannot read", () =>
  Effect.gen(function* () {
    const calls: (readonly string[])[] = [];
    for (const target of [
      { host: "gitlab.com", repository: "acme/app" },
      { host: "github.com", repository: "acme/app/../x" },
    ])
      expect((yield* read(target, output("[]"), calls)).size).toBe(0);
    expect(calls).toEqual([]);
  }),
);

it.effect("reports errors, bad output and rate limits instead of a missing release", () =>
  Effect.gen(function* () {
    expect((yield* Effect.flip(read(app, output("not json")))).retryAtMs).toBeUndefined();
    const limited = Effect.fail(
      new GitHubCli.GitHubCliRateLimitError({
        command: "gh",
        cwd: "/",
        cause: new Error("limit"),
        retryAt: 42,
      }),
    );
    expect((yield* Effect.flip(read(app, limited))).retryAtMs).toBe(42);
  }),
);

it.effect("proves a release contains a pull request from its merge commit", () =>
  Effect.gen(function* () {
    const commit = "a".repeat(40);
    const contains = (pull: string, status: string) => {
      const paths: string[] = [];
      return Effect.flatMap(PublishedReleases, (releases) =>
        releases.contains(app, "v2.0.0", 7),
      ).pipe(
        Effect.provide(
          host(({ args }) => {
            const path = args[3]!;
            paths.push(path);
            return output(path.includes("/pulls/") ? pull : `{"status":"${status}"}`);
          }),
        ),
        Effect.map((proven) => ({ proven, paths })),
      );
    };
    const merged = `{"merged":true,"merge_commit_sha":"${commit}"}`;
    expect(yield* contains(merged, "behind")).toEqual({
      proven: true,
      paths: ["repos/acme/app/pulls/7", `repos/acme/app/compare/v2.0.0...${commit}?per_page=1`],
    });
    expect((yield* contains(merged, "identical")).proven).toBe(true);
    for (const status of ["ahead", "diverged"])
      expect((yield* contains(merged, status)).proven).toBe(false);
    for (const pull of [
      `{"merged":false,"merge_commit_sha":"${commit}"}`,
      `{"merged":true,"merge_commit_sha":null}`,
    ]) {
      const { proven, paths } = yield* contains(pull, "behind");
      expect(proven).toBe(false);
      expect(paths).toHaveLength(1);
    }
    expect((yield* Effect.flip(contains("not json", "behind"))).retryAtMs).toBeUndefined();
  }),
);
