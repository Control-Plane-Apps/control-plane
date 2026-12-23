/**
 * What an agent's pull request says about its Status line, in plain words.
 * Every fact comes from host data the app already keeps on the thread.
 *
 * @module pullRequestFacts
 */
import type { ThreadPullRequestSnapshot } from "@cp/contracts";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/unstable/sql/SqlClient";

import { FACT_PREFIX, acceptedUnder } from "./statusFact.ts";

/** The host fields a fact depends on. */
export type PullRequestState = Pick<
  ThreadPullRequestSnapshot,
  "state" | "isDraft" | "reviewDecision" | "checksState"
>;

/** Each aspect moves on its own, so a review never hides a failing check. */
export type PullRequestAspect = "stage" | "review" | "checks";

export interface PullRequestFact {
  readonly aspect: PullRequestAspect;
  readonly state: string;
  readonly text: string;
  /** Worth saying only when this was the last state recorded for the aspect. */
  readonly after?: string;
}

/** The facts in `current` that `previous` did not already say. No previous state means newly seen. */
export function pullRequestFacts(
  previous: PullRequestState | null,
  current: PullRequestState | null,
): PullRequestFact[] {
  if (!current) return [];
  if (current.state === "merged")
    return previous?.state === "merged"
      ? []
      : [{ aspect: "stage", state: "merged", text: "The pull request is merged." }];
  if (current.state === "closed")
    return previous?.state === "closed"
      ? []
      : [
          {
            aspect: "stage",
            state: "closed",
            text: "The pull request was closed without merging.",
          },
        ];
  const facts: PullRequestFact[] = [];
  if (!previous)
    facts.push(
      current.isDraft
        ? { aspect: "stage", state: "draft", text: "A draft pull request is open." }
        : { aspect: "stage", state: "open", text: "A pull request is open." },
    );
  else if (previous.state !== "open")
    facts.push({ aspect: "stage", state: "open", text: "The pull request was reopened." });
  else if (previous.isDraft && !current.isDraft)
    facts.push({ aspect: "stage", state: "open", text: "The pull request is ready for review." });

  if (current.reviewDecision !== previous?.reviewDecision) {
    if (current.reviewDecision === "approved")
      facts.push({ aspect: "review", state: "approved", text: "The pull request is approved." });
    else if (current.reviewDecision === "changes-requested")
      facts.push({
        aspect: "review",
        state: "changes-requested",
        text: "The review asked for changes to the pull request.",
      });
  }
  if (current.checksState !== previous?.checksState) {
    if (current.checksState === "failing")
      facts.push({
        aspect: "checks",
        state: "failing",
        text: "The pull request's checks are failing.",
      });
    else if (current.checksState === "passing")
      // Checks rerun through pending, so compare with what the line last said.
      facts.push({
        aspect: "checks",
        state: "passing",
        text: "The pull request's checks are passing again.",
        after: "failing",
      });
  }
  return facts;
}

export interface Repository {
  readonly host: string;
  readonly repository: string;
}

export const repositoryKey = ({ host, repository }: Repository) =>
  `${host}/${repository}`.toLowerCase();

export const pullRequestKey = (link: Repository & { readonly number: number }) =>
  `${repositoryKey(link)}#${link.number}`;

export const threadPullRequestKey = (
  threadId: string,
  link: Repository & { readonly number: number },
) => `${threadId}\n${pullRequestKey(link)}`;

export const pullRequestFactPrefix = (projectId: string, statusId: string) =>
  `${FACT_PREFIX}pr:${projectId}:${statusId}:`;

/** A pull request as an agent's link or the host itself described it. */
export interface SeenPullRequest extends Repository {
  readonly number: number;
  readonly snapshot: (PullRequestState & Pick<ThreadPullRequestSnapshot, "syncedAt">) | null;
}

export interface LinePullRequest extends Repository {
  readonly number: number;
  /** Null when the host has not said yet. */
  readonly state: PullRequestState["state"] | null;
}

/** Every pull request a line has a fact about, in the last state it recorded. */
export const recordedPullRequests = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  projectId: string,
  statusId: string,
) {
  const found = new Map<string, LinePullRequest>();
  const prefix = pullRequestFactPrefix(projectId, statusId);
  // Oldest first, so the last recorded state stays.
  for (const { id } of yield* sql<{ id: string }>`
    SELECT command_id AS id FROM orchestration_command_receipts
    WHERE command_id >= ${prefix} AND command_id < ${prefix + "~"} AND status='accepted'
    ORDER BY command_id`) {
    const match = /^([^/]+)\/(.+)#(\d+):(\w+):\d+:(.+)$/.exec(id.slice(prefix.length));
    if (!match) continue;
    const pullRequest = { host: match[1]!, repository: match[2]!, number: Number(match[3]) };
    const key = pullRequestKey(pullRequest);
    const state =
      match[4] !== "stage"
        ? (found.get(key)?.state ?? null)
        : match[5] === "merged" || match[5] === "closed"
          ? match[5]
          : "open";
    found.set(key, { ...pullRequest, state });
  }
  return found;
});

/** Lines on an active board that still take facts, of one Project or of all. */
export const factLines = (sql: SqlClient.SqlClient, projectId?: string) =>
  sql<{ projectId: string; statusId: string }>`
    SELECT p.project_id AS projectId, json_extract(line.value,'$.id') AS statusId
    FROM projection_projects p, json_each(p.assistant_json,'$.statuses') line
    WHERE p.deleted_at IS NULL AND ${projectId === undefined ? sql`1=1` : sql`p.project_id=${projectId}`}
      AND json_extract(p.assistant_json,'$.scope') IS NULL
      AND json_extract(p.assistant_json,'$.archivedAt') IS NULL
      AND json_extract(p.assistant_json,'$.retiredAt') IS NULL
      AND json_extract(line.value,'$.dismissedAt') IS NULL
      AND json_extract(line.value,'$.closed') IS NULL
      AND json_extract(line.value,'$.scheduleId') IS NULL`;

/** The lines that already have a fact about this pull request, whoever reports it now. */
export const linesWithPullRequest = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  projectId: string,
  link: Repository & { readonly number: number },
) {
  const found: string[] = [];
  for (const { statusId } of yield* factLines(sql, projectId))
    if (
      yield* acceptedUnder(
        sql,
        `${pullRequestFactPrefix(projectId, statusId)}${pullRequestKey(link)}:`,
      )
    )
      found.push(statusId);
  return found;
});

const aspectPrefix = (
  projectId: string,
  statusId: string,
  link: Repository & { readonly number: number },
  aspect: PullRequestAspect,
) => `${pullRequestFactPrefix(projectId, statusId)}${pullRequestKey(link)}:${aspect}:`;

/**
 * The command that records `fact`, or null when the line already says it. The
 * ID counts the states recorded so far, so a restart, a repeated event or a
 * second agent on the same pull request finds the earlier one and stops.
 */
export const pullRequestFactCommand = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  projectId: string,
  statusId: string,
  link: Repository & { readonly number: number },
  fact: PullRequestFact,
) {
  const prefix = aspectPrefix(projectId, statusId, link, fact.aspect);
  const [last] = yield* lastCommand(sql, prefix);
  const recorded = last?.id.slice(prefix.length).split(":");
  if (recorded?.[1] === fact.state) return null;
  if (fact.after !== undefined && recorded?.[1] !== fact.after) return null;
  const count = recorded ? Number(recorded[0]) + 1 : 1;
  return `${prefix}${String(count).padStart(6, "0")}:${fact.state}`;
});

/**
 * What a line last said about a pull request, for a look that has nothing else
 * to compare with. Null when the line never mentioned it, or when `link` was
 * read from the host before that: another agent may have seen more since.
 */
export const recordedPullRequest = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  projectId: string,
  statusId: string,
  link: SeenPullRequest,
) {
  if (!link.snapshot) return null;
  const said: Partial<Record<PullRequestAspect, string>> = {};
  let saidAt = Number.NEGATIVE_INFINITY;
  for (const aspect of ["stage", "review", "checks"] as const) {
    const prefix = aspectPrefix(projectId, statusId, link, aspect);
    const [last] = yield* lastCommand(sql, prefix);
    if (!last) continue;
    said[aspect] = last.id.slice(prefix.length).split(":")[1]!;
    saidAt = Math.max(saidAt, Date.parse(last.at));
  }
  if (saidAt === Number.NEGATIVE_INFINITY) return null;
  // A merge is final, so it is true however old the read is.
  if (link.snapshot.state !== "merged" && Date.parse(link.snapshot.syncedAt) <= saidAt) return null;
  const { stage, review, checks } = said;
  return {
    state: stage === "merged" || stage === "closed" ? stage : "open",
    isDraft: stage === "draft",
    ...(review === "approved" || review === "changes-requested" ? { reviewDecision: review } : {}),
    ...(checks === "failing" || checks === "passing" ? { checksState: checks } : {}),
  } satisfies PullRequestState;
});

/** Range reads on the receipts primary key. `~` sorts after every character used here. */
const lastCommand = (sql: SqlClient.SqlClient, prefix: string) =>
  sql<{ id: string; at: string }>`
    SELECT command_id AS id, accepted_at AS at FROM orchestration_command_receipts
    WHERE command_id >= ${prefix} AND command_id < ${prefix + "~"}
    ORDER BY command_id DESC LIMIT 1`;

const BASELINE_PAGE = 1_000;

/** One short read, so a large history never holds up the server while it starts. */
export const pullRequestBaselinePage = (sql: SqlClient.SqlClient, after: number) =>
  sql<{
    row: number;
    thread_id: string;
    host: string;
    repository: string;
    number: number;
    active: number;
    state: PullRequestState["state"] | null;
    draft: number | null;
    review: PullRequestState["reviewDecision"];
    checks: PullRequestState["checksState"];
  }>`
    WITH page AS MATERIALIZED (
      SELECT rowid AS row, thread_id, host, repository, number, snapshot_json
      FROM projection_thread_pull_requests WHERE rowid > ${after} ORDER BY rowid LIMIT ${BASELINE_PAGE}
    )
    SELECT p.row, p.thread_id, p.host, p.repository, p.number,
      t.thread_id IS NOT NULL AS active,
      json_extract(p.snapshot_json,'$.state') AS state,
      json_extract(p.snapshot_json,'$.isDraft') AS draft,
      json_extract(p.snapshot_json,'$.reviewDecision') AS review,
      json_extract(p.snapshot_json,'$.checksState') AS checks
    FROM page p LEFT JOIN projection_threads t ON t.thread_id=p.thread_id
      AND t.archived_at IS NULL AND t.deleted_at IS NULL AND t.created_by_thread_id IS NOT NULL
    ORDER BY p.row`;

/**
 * What this server's agents' pull requests said before it started, so the
 * first event after a restart is compared with that and not taken as new.
 */
export const readPullRequestBaseline = Effect.fnUntraced(function* (sql: SqlClient.SqlClient) {
  const baseline = new Map<string, PullRequestState | null>();
  let after = 0;
  while (true) {
    const rows = yield* pullRequestBaselinePage(sql, after);
    for (const row of rows)
      if (row.active)
        baseline.set(
          threadPullRequestKey(row.thread_id, row),
          row.state === null
            ? null
            : {
                state: row.state,
                isDraft: row.draft === 1,
                ...(row.review ? { reviewDecision: row.review } : {}),
                ...(row.checks ? { checksState: row.checks } : {}),
              },
        );
    if (rows.length < BASELINE_PAGE) return baseline;
    after = rows.at(-1)!.row;
    yield* Effect.yieldNow;
  }
});
