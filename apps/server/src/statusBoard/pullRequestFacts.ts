/**
 * What an agent's pull request says about its Status line, in plain words.
 * Every fact comes from host data the app already keeps on the thread.
 *
 * @module pullRequestFacts
 */
import type { ThreadPullRequestSnapshot } from "@cp/contracts";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/unstable/sql/SqlClient";

import { FACT_PREFIX } from "./statusFact.ts";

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

/**
 * The facts in `current` that `previous` did not already say. No previous
 * state means newly seen. `several` is for a line with other pull requests,
 * where "the pull request" would say too much.
 */
export function pullRequestFacts(
  previous: PullRequestState | null,
  current: PullRequestState | null,
  several = false,
): PullRequestFact[] {
  if (!current) return [];
  const it = several ? "One of the pull requests" : "The pull request";
  const checks = several ? "Checks on one of the pull requests" : "The pull request's checks";
  if (current.state !== "open")
    return previous?.state === current.state
      ? []
      : [
          {
            aspect: "stage",
            state: current.state,
            text:
              current.state === "merged" ? `${it} is merged.` : `${it} was closed without merging.`,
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
    facts.push({ aspect: "stage", state: "open", text: `${it} was reopened.` });
  else if (previous.isDraft && !current.isDraft)
    facts.push({ aspect: "stage", state: "open", text: `${it} is ready for review.` });

  // A host that does not report reviews leaves the field out, which says nothing.
  if (current.reviewDecision !== undefined && current.reviewDecision !== previous?.reviewDecision) {
    if (current.reviewDecision === "approved")
      facts.push({ aspect: "review", state: "approved", text: `${it} is approved.` });
    else if (current.reviewDecision === "changes-requested")
      facts.push({
        aspect: "review",
        state: "changes-requested",
        text: `The review asked for changes to ${several ? "one of the pull requests" : "the pull request"}.`,
      });
    else
      facts.push({
        aspect: "review",
        state: "needed",
        text: `${it} needs review again.`,
        after: "approved",
      });
  }
  if (current.checksState !== previous?.checksState) {
    if (current.checksState === "failing")
      facts.push({ aspect: "checks", state: "failing", text: `${checks} are failing.` });
    else if (current.checksState === "passing")
      // Checks rerun through pending, so compare with what the line last said.
      facts.push({
        aspect: "checks",
        state: "passing",
        text: `${checks} are passing again.`,
        after: "failing",
      });
  }
  return facts;
}

interface Repository {
  readonly host: string;
  readonly repository: string;
}
type PullRequestId = Repository & { readonly number: number };

const repositoryKey = ({ host, repository }: Repository) => `${host}/${repository}`.toLowerCase();

export const pullRequestKey = (link: PullRequestId) => `${repositoryKey(link)}#${link.number}`;

export const threadPullRequestKey = (threadId: string, link: PullRequestId) =>
  `${threadId}\n${pullRequestKey(link)}`;

const pullRequestFactPrefix = (projectId: string, statusId: string) =>
  `${FACT_PREFIX}pr:${projectId}:${statusId}:`;

/** A pull request as an agent's link or the host itself described it. */
export interface SeenPullRequest extends PullRequestId {
  readonly snapshot: (PullRequestState & Pick<ThreadPullRequestSnapshot, "syncedAt">) | null;
}

const aspectPrefix = (
  projectId: string,
  statusId: string,
  link: PullRequestId,
  aspect: PullRequestAspect,
) => `${pullRequestFactPrefix(projectId, statusId)}${pullRequestKey(link)}:${aspect}:`;

/** Checks that flip all day say so once an hour. A refused fact also waits this long. */
const REPEAT_MS = 60 * 60_000;

/** Range reads on the receipts primary key. `~` sorts after every character used here. */
const lastReceipts = (sql: SqlClient.SqlClient, prefix: string, accepted: boolean, limit = 1) =>
  sql<{ id: string; at: string; status: string }>`
    SELECT command_id AS id, accepted_at AS at, status FROM orchestration_command_receipts
    WHERE command_id >= ${prefix} AND command_id < ${prefix + "~"}
      ${accepted ? sql`AND status='accepted'` : sql``}
    ORDER BY command_id DESC LIMIT ${limit}`.pipe(
    Effect.map((rows) =>
      rows.map((row) => {
        const [count, state] = row.id.slice(prefix.length).split(":");
        return { count: Number(count), state: state!, at: Date.parse(row.at), status: row.status };
      }),
    ),
  );

/**
 * The command that records `fact`, when to try again, or null when the line
 * needs nothing. The ID counts the attempts so far, so a restart, a repeated
 * event or a second agent on the same pull request finds the earlier one.
 */
export const pullRequestFactCommand = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  projectId: string,
  statusId: string,
  link: PullRequestId,
  fact: PullRequestFact,
  at: string,
) {
  const prefix = aspectPrefix(projectId, statusId, link, fact.aspect);
  const now = Date.parse(at);
  const said = yield* lastReceipts(sql, prefix, true, 2);
  const [stage] =
    fact.aspect === "stage"
      ? said
      : yield* lastReceipts(sql, aspectPrefix(projectId, statusId, link, "stage"), true);
  // A merge is final.
  if (stage?.state === "merged") return null;
  if (said[0]?.state === fact.state) return null;
  if (fact.after !== undefined && said[0]?.state !== fact.after) return null;
  if (fact.state === "failing") {
    const failed = said.find((earlier) => earlier.state === "failing");
    if (failed && now < failed.at + REPEAT_MS) return { againAt: failed.at + REPEAT_MS };
  }
  const [last] = yield* lastReceipts(sql, prefix, false);
  if (last && last.status !== "accepted" && last.state === fact.state && now < last.at + REPEAT_MS)
    return null;
  const count = String((last?.count ?? 0) + 1).padStart(6, "0");
  return { commandId: `${prefix}${count}:${fact.state}` };
});

/** Whether a line has facts about a pull request other than this one. */
export const hasOtherPullRequests = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  projectId: string,
  statusId: string,
  link: PullRequestId,
) {
  const all = pullRequestFactPrefix(projectId, statusId);
  const own = `${all}${pullRequestKey(link)}:`;
  for (const [from, to] of [
    [all, own],
    [`${own}~`, `${all}~`],
  ] as const) {
    const rows = yield* sql`SELECT 1 FROM orchestration_command_receipts
      WHERE command_id >= ${from} AND command_id < ${to} AND status='accepted' LIMIT 1`;
    if (rows.length) return true;
  }
  return false;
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
    const [last] = yield* lastReceipts(sql, aspectPrefix(projectId, statusId, link, aspect), true);
    if (!last) continue;
    said[aspect] = last.state;
    saidAt = Math.max(saidAt, last.at);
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
