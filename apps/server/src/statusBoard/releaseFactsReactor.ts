/**
 * Follows a board's Next deploy lines to their published release. A finished
 * line leaves the board only when the code host proves the release contains
 * its work. Everything short of proof is a history note or nothing.
 *
 * @module releaseFactsReactor
 */
import {
  CommandId,
  ProjectId,
  ProjectStatusId,
  type OrchestrationEvent,
  type ProjectAssistant,
  type ProjectStatus,
} from "@cp/contracts";
import { makeDrainableWorker } from "@cp/shared/DrainableWorker";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { RemoteAgentStore } from "../agentMachines/RemoteAgentStore.ts";
import { OrchestrationEngineService } from "../orchestration/Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { ProjectionProjectRepository } from "../persistence/Services/ProjectionProjects.ts";
import { withProjectWriter } from "../reach/projectMoveFence.ts";
import { forkParked } from "../serverActivation.ts";
import { InstalledVersions, OWN_REPOSITORY, type InstalledVersion } from "./installedVersions.ts";
import {
  linePullRequests,
  makeLinkedPullRequests,
  type LinePullRequests,
} from "./linePullRequests.ts";
import { addStatusProgressSink, type StatusProgressSink } from "./linkedProgress.ts";
import { pullRequestKey, repositoryKey, type Repository } from "./pullRequestFacts.ts";
import {
  PublishedReleases,
  RELEASE_CHECK_MS,
  RELEASE_RETRY_MS,
  isReleaseVersion,
  releaseTag,
  type PublishedTags,
  type ReleaseLookupError,
} from "./releaseFacts.ts";
import {
  FACT_PREFIX,
  acceptedUnder,
  quietly,
  recordFact,
  refusedUnder,
  releaseFactPrefix,
  shippedFactPrefix,
} from "./statusFact.ts";

/** How long a shipped line still learns where its release was installed. */
const INSTALL_WATCH_MS = 2 * 24 * 60 * 60_000;

/** Linked machines update rarely, and asking wakes a connection to each of them. */
const LINKED_VERSION_CHECK_MS = 10 * 60_000;

/** Edits often come together. One check after the last of them is enough. */
const SETTLE_MS = 250;

/** The release the coordinator named. An older app may have left one nobody chose. */
const namedRelease = (line: ProjectStatus) =>
  line.nextDeploy &&
  line.deployVersionExplicit &&
  line.deployVersion &&
  isReleaseVersion(line.deployVersion)
    ? line.deployVersion
    : undefined;

const isShowing = (line: ProjectStatus) =>
  line.dismissedAt === undefined && line.scheduleId === undefined;

const boardOf = (assistant: ProjectAssistant | null | undefined) =>
  new Map(
    assistant && !assistant.scope && !assistant.archivedAt && !assistant.retiredAt
      ? (assistant.statuses ?? []).map((line) => [line.id, line] as const)
      : [],
  );

/**
 * How a line stood at a moment in the past. Reads a bounded stretch of the
 * board's history, newest first, and finds nothing beyond it.
 */
export const lineAtTime = (
  sql: SqlClient.SqlClient,
  projectId: string,
  statusId: string,
  at: string,
) =>
  sql<{ nextDeploy: number | null; explicit: number | null; version: string | null }>`
    SELECT json_extract(payload_json,'$.status.nextDeploy') AS nextDeploy,
      json_extract(payload_json,'$.status.deployVersionExplicit') AS explicit,
      json_extract(payload_json,'$.status.deployVersion') AS version
    FROM (
      SELECT sequence, payload_json FROM orchestration_events
      WHERE aggregate_kind='project' AND stream_id=${projectId}
        AND event_type='project.status-updated' AND occurred_at <= ${at}
      ORDER BY stream_version DESC LIMIT 2000
    )
    WHERE json_extract(payload_json,'$.statusId')=${statusId}
    ORDER BY sequence DESC LIMIT 1`;

interface ReleaseFactsShape {
  readonly start: Effect.Effect<void, never, Scope.Scope>;
  /** Check every board now, within the lookup limits. */
  readonly check: Effect.Effect<void>;
  readonly drain: Effect.Effect<void>;
}

export const ReleaseFactsReactor = Context.Reference<ReleaseFactsShape>(
  "cp/statusBoard/ReleaseFactsReactor",
  { defaultValue: () => ({ start: Effect.void, check: Effect.void, drain: Effect.void }) },
);

/** Told after every agent on a machine was read, so silence can mean "no pull requests". */
export type LookedSink = StatusProgressSink & { readonly looked?: (machineId: string) => void };

export const make = Effect.gen(function* () {
  const engine = yield* OrchestrationEngineService;
  const sql = yield* SqlClient.SqlClient;
  const projects = yield* ProjectionProjectRepository;
  const snapshots = yield* ProjectionSnapshotQuery;
  const agents = yield* RemoteAgentStore;
  const releases = yield* PublishedReleases;
  const installed = yield* InstalledVersions;

  /** Kept from events, so a check reads no board from the database. */
  const boards = new Map<string, Map<string, ProjectStatus>>();
  const stale = new Set<string>();
  const linked = makeLinkedPullRequests();

  const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));
  const handled = (id: string) =>
    sql`SELECT 1 FROM orchestration_command_receipts WHERE command_id=${id}`.pipe(
      Effect.map((rows) => rows.length > 0),
    );

  // ── The code host, asked as little as possible ───────────────────

  const published = new Map<string, PublishedTags>();
  const verdicts = new Map<string, boolean>();
  const nextLookup = new Map<string, number>();
  /** After an error, ask that repository nothing until this time. */
  const paused = new Map<string, number>();

  const pause = (key: string, nowMs: number) => (error: ReleaseLookupError) => {
    paused.set(key, Math.max(nowMs + RELEASE_RETRY_MS, error.retryAtMs ?? 0));
    return Effect.logDebug("release lookup failed", { retryAtMs: error.retryAtMs });
  };

  const findTag = Effect.fnUntraced(function* (
    repository: Repository,
    version: string,
    nowMs: number,
  ) {
    const key = repositoryKey(repository);
    const known = releaseTag(published.get(key) ?? new Map(), version);
    if (known || (nextLookup.get(key) ?? 0) > nowMs || (paused.get(key) ?? 0) > nowMs) return known;
    nextLookup.set(key, nowMs + RELEASE_CHECK_MS);
    yield* releases.tags(repository).pipe(
      Effect.tap((tags) => Effect.sync(() => published.set(key, tags))),
      Effect.catch(pause(key, nowMs)),
    );
    return releaseTag(published.get(key) ?? new Map(), version);
  });

  /** Whether `tag` contains all of a line's work. An unanswered question is a no. */
  const contains = Effect.fnUntraced(function* (
    work: LinePullRequests,
    tag: string,
    nowMs: number,
  ) {
    const all = [...work.pullRequests.values()];
    if (!work.complete || all.some((pullRequest) => pullRequest.state !== "merged")) return false;
    for (const pullRequest of all) {
      const repository = repositoryKey(pullRequest);
      const id = `${pullRequestKey(pullRequest)}@${tag}`;
      if (!verdicts.has(id)) {
        if ((paused.get(repository) ?? 0) > nowMs) return false;
        yield* releases.contains(pullRequest, tag, pullRequest.number).pipe(
          Effect.tap((verdict) => Effect.sync(() => verdicts.set(id, verdict))),
          Effect.catch(pause(repository, nowMs)),
        );
      }
      if (!verdicts.get(id)) return false;
    }
    return true;
  });

  /**
   * Whether the line was already aimed at `version` when it was published. A
   * line dropped from a release and moved back afterwards carries the same
   * version, but was left out.
   */
  const aimedAt = Effect.fnUntraced(function* (
    projectId: string,
    line: ProjectStatus,
    version: string,
    publishedAt: string | undefined,
  ) {
    const at = publishedAt === undefined ? Number.NaN : Date.parse(publishedAt);
    if (Number.isNaN(at)) return false;
    const id = `${projectId}\n${line.id}\n${version}\n${at}`;
    const known = verdicts.get(id);
    if (known !== undefined) return known;
    const [then] = yield* lineAtTime(sql, projectId, line.id, iso(at));
    const verdict = then?.nextDeploy === 1 && then.explicit === 1 && then.version === version;
    verdicts.set(id, verdict);
    return verdict;
  });

  // ── Lines ────────────────────────────────────────────────────────

  const close = (projectId: string, line: ProjectStatus, version: string, nowMs: number) => {
    const id = ProjectId.make(projectId);
    return withProjectWriter(
      sql,
      id,
      engine.dispatch({
        type: "project.status.close",
        commandId: CommandId.make(
          `${shippedFactPrefix(projectId, version)}${line.id}:${line.updatedAt}`,
        ),
        projectId: id,
        statusId: ProjectStatusId.make(line.id),
        updatedAt: line.updatedAt,
        as: "shipped",
        text: "Shipped in the published release.",
        createdAt: iso(nowMs),
      }),
      "status",
    ).pipe(
      // Edited since it was read. That edit starts a new check.
      Effect.catch((error) => Effect.logDebug("line was not closed", { detail: String(error) })),
      Effect.asVoid,
    );
  };

  const checkRelease = Effect.fnUntraced(function* (input: {
    readonly projectId: string;
    readonly line: ProjectStatus;
    readonly work: LinePullRequests;
    readonly repository: Repository;
    /** Releases the coordinator named anywhere on this board. */
    readonly named: readonly string[];
    readonly nowMs: number;
  }) {
    const { projectId, line, work, repository, nowMs } = input;
    const own = namedRelease(line);
    const done = line.state === "done";
    const hasWork = work.pullRequests.size > 0;
    // A line without its own release can only be matched by what it merged.
    const versions = own ? [own] : done && hasWork ? input.named : [];
    for (const version of versions) {
      const note = releaseFactPrefix(projectId, version) + line.id;
      const noted = yield* handled(note);
      if (!done && noted) continue;
      const tag = yield* findTag(repository, version, nowMs);
      if (!tag) continue;
      if (done) {
        const shipped = `${shippedFactPrefix(projectId, version)}${line.id}:`;
        // Closed once already, then put back on the board. Leave it there.
        if (yield* acceptedUnder(sql, shipped)) return;
        const proven = hasWork
          ? yield* contains(work, tag, nowMs)
          : work.complete &&
            (yield* aimedAt(
              projectId,
              line,
              version,
              published.get(repositoryKey(repository))?.get(tag),
            ));
        if (proven) return yield* close(projectId, line, version, nowMs);
      }
      if (own && !noted)
        yield* recordFact(engine, sql, {
          projectId,
          statusId: line.id,
          commandId: note,
          text: done
            ? "The release is published."
            : "The release is published. This work still needs its ready check.",
          at: iso(nowMs),
        });
    }
  });

  let machinesReadAt = Number.NEGATIVE_INFINITY;
  let machines: readonly InstalledVersion[] = [];

  const checkInstalled = Effect.fnUntraced(function* (
    projectId: string,
    line: ProjectStatus,
    version: string,
    nowMs: number,
  ) {
    const prefix = `${FACT_PREFIX}installed:${projectId}:${line.id}:${version}:`;
    const record = Effect.fnUntraced(function* (machine: InstalledVersion) {
      if (machine.version !== version || (yield* handled(prefix + machine.id))) return;
      yield* recordFact(engine, sql, {
        projectId,
        statusId: line.id,
        commandId: prefix + machine.id,
        text: `Installed on ${machine.label}.`,
        at: iso(nowMs),
      });
    });
    yield* record(yield* installed.own);
    // A closed line takes no more facts. After one refusal, stop asking other machines.
    if (line.closed && (yield* refusedUnder(sql, prefix))) return;
    const waiting: string[] = [];
    for (const id of yield* installed.linkedIds)
      if (!(yield* handled(prefix + id))) waiting.push(id);
    if (!waiting.length) return;
    if (nowMs - machinesReadAt >= LINKED_VERSION_CHECK_MS) {
      machinesReadAt = nowMs;
      machines = yield* installed.linked;
    }
    for (const machine of machines) if (waiting.includes(machine.id)) yield* record(machine);
  });

  const checkBoard = Effect.fnUntraced(function* (projectId: string, nowMs: number) {
    const board = [...(boards.get(projectId)?.values() ?? [])];
    const lines = board.filter((line) => line.nextDeploy && isShowing(line));
    const shipped = board.filter(
      (line) =>
        line.closed?.as === "shipped" &&
        namedRelease(line) !== undefined &&
        nowMs - Date.parse(line.closed.at) < INSTALL_WATCH_MS,
    );
    const named = [...new Set(lines.flatMap((line) => namedRelease(line) ?? []))].toSorted((a, b) =>
      a.localeCompare(b, "en", { numeric: true }),
    );
    if (!named.length && !shipped.length) return;

    const read = yield* linePullRequests(sql, {
      projectId,
      lines: board.filter(isShowing),
      records: yield* agents.list,
      linked,
    });
    const found: { line: ProjectStatus; work: LinePullRequests; own: Repository[] }[] = [];
    for (const line of [...lines, ...shipped]) {
      const work = yield* read(line);
      const own = new Map(
        [...work.pullRequests.values()].map((item) => [repositoryKey(item), item] as const),
      );
      found.push({ line, work, own: [...own.values()] });
    }
    const all = new Map(
      found.flatMap(({ own }) => own.map((item) => [repositoryKey(item), item] as const)),
    );
    for (const { line, work, own } of found) {
      // Work spread over several repositories has no single release to match.
      const [repository, another] = own.length ? own : [...all.values()];
      if (!repository || another) continue;
      const version = namedRelease(line);
      if (version && own.length && repositoryKey(repository) === OWN_REPOSITORY)
        yield* checkInstalled(projectId, line, version, nowMs).pipe(
          quietly("installed version check"),
        );
      if (isShowing(line))
        yield* checkRelease({ projectId, line, work, repository, named, nowMs }).pipe(
          quietly("release check"),
        );
    }
  });

  /** A check that has yet to begin reads whatever changes before it does. */
  let waiting = false;
  const checks = yield* makeDrainableWorker(() =>
    Effect.gen(function* () {
      waiting = false;
      for (const projectId of stale) {
        stale.delete(projectId);
        const project = yield* snapshots.getProjectShellById(ProjectId.make(projectId));
        boards.set(projectId, boardOf(Option.getOrUndefined(project)?.assistant));
      }
      const nowMs = yield* Clock.currentTimeMillis;
      for (const projectId of boards.keys())
        yield* checkBoard(projectId, nowMs).pipe(quietly("board check"));
    }).pipe(quietly("release sweep")),
  );

  const request = (settle: number) =>
    Effect.suspend(() => {
      if (waiting) return Effect.void;
      waiting = true;
      return Effect.sleep(settle).pipe(
        Effect.andThen(checks.enqueue(undefined)),
        Effect.forkChild,
        Effect.asVoid,
      );
    });

  const processEvent = (event: OrchestrationEvent) => {
    switch (event.type) {
      case "project.status-updated": {
        const { projectId, statusId, status } = event.payload;
        const board = boards.get(projectId) ?? new Map<string, ProjectStatus>();
        boards.set(projectId, board);
        if (status) board.set(statusId, status);
        else board.delete(statusId);
        return status?.nextDeploy && !event.commandId?.startsWith(FACT_PREFIX)
          ? request(SETTLE_MS)
          : Effect.void;
      }
      case "project.meta-updated":
        if (event.payload.assistant === undefined) return Effect.void;
        stale.add(event.payload.projectId);
        return request(SETTLE_MS);
      case "project.deleted":
        boards.delete(event.payload.projectId);
        return Effect.void;
      default:
        return Effect.void;
    }
  };

  const start = Effect.gen(function* () {
    const sink: LookedSink = {
      pullRequest: (change) => Effect.sync(() => linked.record(change)),
      looked: linked.looked,
    };
    yield* addStatusProgressSink(sink);
    const events = yield* engine.subscribeDomainEvents;
    for (const row of yield* projects.listAll())
      if (!row.deletedAt) boards.set(row.projectId, boardOf(row.assistant));
    yield* forkParked(Stream.runForEach(events, processEvent));
    yield* forkParked(request(0).pipe(Effect.repeat(Schedule.spaced("1 minute")), Effect.asVoid));
  }).pipe(quietly("release start"));

  return {
    start,
    check: Effect.andThen(checks.enqueue(undefined), checks.drain),
    drain: checks.drain,
  } satisfies ReleaseFactsShape;
});

export const layer = Layer.effect(ReleaseFactsReactor, make);
