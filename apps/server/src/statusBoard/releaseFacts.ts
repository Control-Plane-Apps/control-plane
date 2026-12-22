/**
 * What a repository published and what a release contains, from the host
 * itself. A command an agent ran is never proof, and neither is a draft.
 *
 * @module releaseFacts
 */
import { detectSourceControlProviderFromRemoteUrl } from "@cp/shared/sourceControl";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import * as GitHubCli from "../sourceControl/GitHubCli.ts";
import type { Repository } from "./pullRequestFacts.ts";

/** Wait this long after a failed lookup, unless the host names a later time. */
export const RELEASE_RETRY_MS = 5 * 60_000;
export const RELEASE_CHECK_MS = 60_000;

const RELEASE_VERSION = /^\d+\.\d+\.\d+$/;
export const isReleaseVersion = (version: string) => RELEASE_VERSION.test(version);

export class ReleaseLookupError extends Data.TaggedError("ReleaseLookupError")<{
  readonly retryAtMs?: number | undefined;
}> {}

/** Published tags, each with when it was published. */
export type PublishedTags = ReadonlyMap<string, string>;

export class PublishedReleases extends Context.Service<
  PublishedReleases,
  {
    readonly tags: (repository: Repository) => Effect.Effect<PublishedTags, ReleaseLookupError>;
    /** Whether `tag` includes the commit that merged this pull request. */
    readonly contains: (
      repository: Repository,
      tag: string,
      number: number,
    ) => Effect.Effect<boolean, ReleaseLookupError>;
  }
>()("t3/statusBoard/releaseFacts/PublishedReleases") {}

export const releaseTag = (tags: PublishedTags, version: string) =>
  [`v${version}`, version].find((tag) => tags.has(tag));

const decodeReleases = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Array(
      Schema.Struct({
        tag_name: Schema.String,
        draft: Schema.Boolean,
        published_at: Schema.NullOr(Schema.String),
      }),
    ),
  ),
);

const decodePullRequest = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      merged: Schema.Boolean,
      merge_commit_sha: Schema.NullOr(Schema.String),
    }),
  ),
);
const decodeComparison = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ status: Schema.String })),
);

/** Other hosts have no release lookup here, so their lines get no claim. */
const isReadable = ({ host, repository }: Repository) =>
  detectSourceControlProviderFromRemoteUrl(`https://${host}/`)?.kind === "github" &&
  /^[\w.-]+\/[\w.-]+$/.test(repository);

export const layer = Layer.effect(
  PublishedReleases,
  Effect.gen(function* () {
    const github = yield* GitHubCli.GitHubCli;
    const read = ({ host, repository }: Repository, path: string, jq: string) =>
      github
        .execute({
          cwd: globalThis.process.cwd(),
          args: ["api", "--hostname", host, `repos/${repository}/${path}`, "--jq", jq],
        })
        .pipe(Effect.map(({ stdout }) => stdout));
    const failed = Effect.mapError(
      (error: GitHubCli.GitHubCliError | Schema.SchemaError) =>
        new ReleaseLookupError({
          retryAtMs: error._tag === "GitHubCliRateLimitError" ? error.retryAt : undefined,
        }),
    );
    return {
      tags: (target) =>
        isReadable(target)
          ? read(target, "releases?per_page=100", "[.[] | {tag_name, draft, published_at}]").pipe(
              Effect.flatMap(decodeReleases),
              Effect.map(
                (releases) =>
                  new Map(
                    releases.flatMap((release) =>
                      !release.draft && release.published_at
                        ? [[release.tag_name, release.published_at] as const]
                        : [],
                    ),
                  ),
              ),
              failed,
            )
          : Effect.succeed(new Map<string, string>()),
      contains: (target, tag, number) =>
        isReadable(target)
          ? Effect.gen(function* () {
              const { merged, merge_commit_sha: commit } = yield* decodePullRequest(
                yield* read(target, `pulls/${number}`, "{merged, merge_commit_sha}"),
              );
              if (!merged || !commit || !/^[0-9a-f]{40,64}$/.test(commit)) return false;
              // How the merge commit sits against the tag: "behind" is part of its history.
              const { status } = yield* decodeComparison(
                yield* read(
                  target,
                  `compare/${encodeURIComponent(tag)}...${commit}?per_page=1`,
                  "{status}",
                ),
              );
              return status === "behind" || status === "identical";
            }).pipe(failed)
          : Effect.succeed(false),
    } satisfies PublishedReleases["Service"];
  }),
);
