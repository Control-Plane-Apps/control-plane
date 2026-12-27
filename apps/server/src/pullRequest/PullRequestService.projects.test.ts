import {
  ProjectId,
  type OrchestrationProjectShell,
  type PullRequestRef,
  type RepositoryIdentity,
} from "@cp/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as Tracer from "effect/Tracer";
import * as KeyValueStore from "effect/unstable/persistence/KeyValueStore";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { OrchestrationProjectionSnapshotQueryLive } from "../orchestration/Layers/ProjectionSnapshotQuery.ts";
import * as PullRequestSyncReactor from "../orchestration/PullRequestSyncReactor.ts";
import { OrchestrationEngineService } from "../orchestration/Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import * as ThreadBackgroundLiveness from "../orchestration/ThreadBackgroundLiveness.ts";
import * as ThreadPlanProgress from "../orchestration/ThreadPlanProgress.ts";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import * as PullRequestFilesViewed from "../persistence/PullRequestFilesViewed.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as SourceControlProviderRegistry from "../sourceControl/SourceControlProviderRegistry.ts";
import * as SourceControlRateLimit from "../sourceControl/SourceControlRateLimit.ts";
import type { PullRequestProviderApi } from "./PullRequestProvider.ts";
import { PullRequestProviderRegistry, fromProviders } from "./PullRequestProviderRegistry.ts";
import * as PullRequestReadCache from "./PullRequestReadCache.ts";
import * as PullRequestService from "./PullRequestService.ts";

const NOW = "2026-12-01T12:00:00.000Z";

const github = (repository: string): RepositoryIdentity => ({
  canonicalKey: `github.com/${repository}`,
  locator: {
    source: "git-remote",
    remoteName: "origin",
    remoteUrl: `https://github.com/${repository}.git`,
  },
  provider: "github",
  displayName: repository,
});

const repositories = new Map<string, RepositoryIdentity>([
  ["/board", github("owner/board")],
  ["/board-worktree", github("owner/board")],
  ["/before-move", github("owner/before")],
  ["/after-move", github("owner/after")],
  ["/deleted", github("owner/deleted")],
]);

/** Answers with where it was asked, so a read routed to another checkout shows up in results. */
const changeRequest = (input: {
  readonly cwd: string;
  readonly repository: string;
  readonly number: number;
}) => ({
  number: input.number,
  title: `${input.repository}#${input.number} from ${input.cwd}`,
  url: `https://github.com/${input.repository}/pull/${input.number}`,
  state: "open" as const,
  headBranch: `feat/${input.number}`,
  baseBranch: "main",
  updatedAt: NOW,
});

const unused = () => Effect.die("unused");
const provider: PullRequestProviderApi = {
  kind: "github",
  capabilities: {
    diff: true,
    comment: true,
    actions: [],
    mergeMethods: ["merge"],
    search: true,
    reactions: true,
    review: { inlineComment: true, reply: true, resolve: true, verdicts: [] },
    reviewers: { request: true, listCandidates: true },
    edit: { changeRequest: true, comment: true },
  },
  getViewer: () => Effect.succeed("octocat"),
  getViewerPermissions: unused,
  listChangeRequests: (input) =>
    Effect.succeed({
      items: [
        {
          ...changeRequest({ ...input, number: 1 }),
          author: null,
          isDraft: false,
          mergeability: "mergeable",
          additions: 1,
          deletions: 0,
          createdAt: NOW,
          reviewRequestLogins: [],
          labels: [],
        },
      ],
      truncated: false,
      continues: true,
    }),
  getChangeRequest: unused,
  getChangeRequestSummary: (input) => Effect.succeed(changeRequest(input)),
  getChangeRequestStack: (input) =>
    Effect.succeed({
      id: `stack-${input.repository}`,
      number: 1,
      url: `https://github.com/${input.repository}/stack/1`,
      base: "main",
      layers: [{ number: input.number, headBranch: `feat/${input.number}`, state: "open" }],
    }),
  getChangeRequestActivity: unused,
  getDiff: unused,
  runAction: unused,
  updateChangeRequest: unused,
  comment: unused,
  updateComment: unused,
  submitReview: unused,
  replyToThread: unused,
  setThreadResolution: unused,
  setReaction: unused,
  listReviewerCandidates: unused,
  setReviewerRequest: unused,
};

const snapshotLayer = OrchestrationProjectionSnapshotQueryLive.pipe(
  Layer.provide(ThreadBackgroundLiveness.layer),
  Layer.provide(ThreadPlanProgress.layer),
  Layer.provide(
    Layer.succeed(RepositoryIdentityResolver.RepositoryIdentityResolver, {
      resolve: (cwd) => Effect.succeed(repositories.get(cwd) ?? null),
    }),
  ),
  Layer.provideMerge(SqlitePersistenceMemory),
  Layer.provideMerge(NodeServices.layer),
);

// Each service gets caches of its own, so neither can answer from what the other read.
const makeService = (projections: ProjectionSnapshotQuery["Service"]) =>
  Effect.flatMap(
    Layer.build(
      Layer.mergeAll(
        Layer.succeed(PullRequestProviderRegistry, fromProviders([provider])),
        Layer.mock(SourceControlProviderRegistry.SourceControlProviderRegistry)({
          resolveLink: () => undefined,
        }),
        Layer.succeed(ProjectionSnapshotQuery, projections),
        SourceControlRateLimit.layer,
        PullRequestFilesViewed.layer,
        Layer.effect(PullRequestReadCache.PullRequestReadCache, PullRequestReadCache.make).pipe(
          Layer.provide(KeyValueStore.layerMemory),
        ),
      ),
    ),
    (context) => Effect.provideContext(PullRequestService.make, context),
  );

const setup = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const project = (id: string, root: string, minute: number, assistant: string | null = null) =>
    sql`INSERT INTO projection_projects(project_id,title,workspace_root,scripts_json,created_at,updated_at,assistant_json)
      VALUES(${id},${`Title ${id}`},${root},'[]',${`2026-12-01T12:0${minute}:00.000Z`},${NOW},${assistant})`;
  // A Status row with an agent is what makes a project shell load assignment history.
  yield* project(
    "board",
    "/board",
    0,
    `{"coordinatorThreadId":"coordinator","statuses":[{"id":"s","title":"Work","state":"working","summary":"Moving","agents":["worker"],"updatedAt":"${NOW}"}]}`,
  );
  yield* project("worktree", "/board-worktree", 1);
  yield* project("bare", "/bare", 2);
  yield* project("moved", "/before-move", 3);
  yield* sql`UPDATE projection_projects SET workspace_root = '/after-move' WHERE project_id = 'moved'`;
  yield* project("deleted", "/deleted", 4);
  yield* sql`UPDATE projection_projects SET deleted_at = ${NOW} WHERE project_id = 'deleted'`;
  const thread = (id: string, creator: string | null) =>
    sql`INSERT INTO projection_threads(thread_id,project_id,title,model_selection_json,created_at,updated_at,created_by_thread_id)
      VALUES(${id},'board',${id},'{"instanceId":"codex","model":"gpt-5"}',${NOW},${NOW},${creator})`;
  yield* thread("coordinator", null);
  yield* thread("worker", "coordinator");
  yield* sql`INSERT INTO projection_thread_messages(message_id,thread_id,role,text,is_streaming,created_at,updated_at,source_json)
    VALUES('cp-agent-message:coordinator:one','worker','user','Do it',0,${NOW},${NOW},
      '{"kind":"agent","threadId":"coordinator","replyTo":"coordinator","assignmentVersion":1}')`;
  return sql;
});

/** Counts the assignment receipt query, the expensive half of reading a project's assignments. */
const makeReceiptReadCounter = () => {
  let reads = 0;
  const tracer = Tracer.make({
    span: (options) => {
      const span = new Tracer.NativeSpan(options);
      const attribute = span.attribute.bind(span);
      span.attribute = (key, value) => {
        if (key === "db.query.text" && String(value).includes("agent.assignment.receipt"))
          reads += 1;
        attribute(key, value);
      };
      return span;
    },
  });
  return { tracer, count: () => reads };
};

it.layer(snapshotLayer)("pull request project reads", (it) => {
  it.effect("reads the same projects and pull requests as the full project shells", () =>
    Effect.gen(function* () {
      yield* setup;
      const snapshots = yield* ProjectionSnapshotQuery;
      const narrow = ({
        id,
        title,
        workspaceRoot,
        repositoryIdentity = null,
      }: OrchestrationProjectShell) => ({ id, title, workspaceRoot, repositoryIdentity });
      const ids = ["board", "worktree", "bare", "moved", "deleted", "missing"].map((id) =>
        ProjectId.make(id),
      );

      const all = yield* snapshots.getProjectRepositories();
      assert.deepStrictEqual(
        all.map((project) => [project.id, project.workspaceRoot, project.repositoryIdentity]),
        [
          ["board", "/board", github("owner/board")],
          ["worktree", "/board-worktree", github("owner/board")],
          ["bare", "/bare", null],
          ["moved", "/after-move", github("owner/after")],
        ],
      );
      assert.deepStrictEqual(all, (yield* snapshots.getProjectShells()).map(narrow));
      assert.deepStrictEqual(yield* snapshots.getProjectRepositories([]), []);
      for (const id of ids)
        assert.deepStrictEqual(
          yield* snapshots.getProjectRepositories([id]),
          Option.toArray(yield* snapshots.getProjectShellById(id)).map(narrow),
        );

      const current = yield* makeService(snapshots);
      const fromShells = yield* makeService({
        ...snapshots,
        getProjectRepositories: (projectIds) =>
          projectIds?.length === 1
            ? snapshots.getProjectShellById(projectIds[0]!).pipe(Effect.map(Option.toArray))
            : snapshots.getProjectShells(projectIds),
      });
      // Errors by their fields: two instances never compare equal because of their stacks.
      const outcome = <A, E extends object>(effect: Effect.Effect<A, E>) =>
        effect.pipe(
          Effect.match({
            onSuccess: (value) => ({ value }) as const,
            onFailure: (error) => ({ error: { ...error } }) as const,
          }),
        );
      const answers = (service: PullRequestService.PullRequestService["Service"]) =>
        Effect.gen(function* () {
          const seen: unknown[] = [yield* service.list({ state: "open" })];
          for (const projectId of ids) {
            seen.push(yield* outcome(service.list({ state: "open", projectId })));
            for (const repository of ["owner/board", "owner/after", "owner/before", "else/where"])
              for (const host of [undefined, "github.com", "unknown.example"]) {
                const ref: PullRequestRef = {
                  projectId,
                  repository,
                  number: 7,
                  ...(host === undefined ? {} : { host }),
                };
                seen.push([ref, yield* outcome(service.summary(ref))]);
                seen.push([ref, yield* outcome(service.stack(ref))]);
              }
          }
          return seen;
        });
      const actual = yield* answers(current);
      assert.deepStrictEqual(actual, yield* answers(fromShells));

      const title = (projectId: string, repository: string, host?: string) =>
        current
          .summary({
            projectId: ProjectId.make(projectId),
            repository,
            number: 7,
            ...(host === undefined ? {} : { host }),
          })
          .pipe(
            Effect.map((summary) => summary.title),
            Effect.catch((error) => Effect.succeed(error._tag)),
          );
      assert.strictEqual(yield* title("moved", "owner/after"), "owner/after#7 from /after-move");
      assert.strictEqual(yield* title("bare", "owner/after"), "PullRequestUnavailableError");
      assert.strictEqual(yield* title("deleted", "owner/deleted"), "PullRequestUnavailableError");
      // A linked pull request keeps working through another checkout on its host.
      assert.strictEqual(
        yield* title("bare", "owner/after", "github.com"),
        "owner/after#7 from /after-move",
      );
      assert.strictEqual(
        yield* title("deleted", "else/where", "github.com"),
        "else/where#7 from /board",
      );
    }),
  );
});

it.layer(snapshotLayer)("pull request sweep reads", (it) => {
  it.effect("does not read assignments for the pull requests it checks", () =>
    Effect.gen(function* () {
      const sql = yield* setup;
      const snapshots = yield* ProjectionSnapshotQuery;
      // Every other link names a repository no project has, which searches all projects.
      for (let number = 1; number <= 8; number++) {
        const repository = number % 2 === 0 ? "else/where" : "owner/board";
        yield* sql`INSERT INTO projection_thread_pull_requests(thread_id,host,repository,number,url,source,linked_at)
          VALUES('worker','github.com',${repository},${number},${`https://github.com/${repository}/pull/${number}`},'manual',${NOW})`;
      }
      const service = yield* makeService(snapshots);
      const synced = yield* Ref.make<ReadonlyArray<string>>([]);
      const counter = makeReceiptReadCounter();

      yield* snapshots.getShellSnapshot().pipe(Effect.withTracer(counter.tracer));
      const snapshotReads = counter.count();
      // Proves the counter sees the query, so zero extra reads below means something.
      assert.isAbove(snapshotReads, 0);

      yield* Effect.gen(function* () {
        const reactor = yield* PullRequestSyncReactor.make;
        yield* reactor.requestSync({
          host: "github.com",
          repository: "owner/board",
          number: 1,
        });
        yield* reactor.drain;
        yield* reactor.requestSync({ host: "github.com", repository: "else/where", number: 2 });
        yield* reactor.drain;
      }).pipe(
        Effect.provideService(PullRequestService.PullRequestService, service),
        Effect.provide(
          Layer.mock(OrchestrationEngineService)({
            dispatch: (command) =>
              (command.type === "thread.pull-request-link.sync"
                ? Ref.update(synced, (titles) => [
                    ...titles,
                    `${command.repository}#${command.number}: ${command.snapshot.title}`,
                  ])
                : Effect.void
              ).pipe(Effect.as({ sequence: 1 })),
            streamDomainEvents: Stream.empty,
          }),
        ),
        Effect.withTracer(counter.tracer),
      );

      assert.deepStrictEqual(yield* Ref.get(synced), [
        "owner/board#1: owner/board#1 from /board",
        "else/where#2: else/where#2 from /board",
      ]);
      // Two sweeps load the shell snapshot once each. The checks themselves add nothing.
      assert.strictEqual(counter.count(), snapshotReads * 3);
    }),
  );
});
