/**
 * What an older release changed or did not know, kept until a person and the Project's
 * coordinator have been told. Saved in the transaction of the merge itself, so a crash can
 * neither lose nor repeat it.
 *
 * @module linkedAgentReports
 */
import {
  CommandId,
  LinkedAgentDifference,
  type LinkedAgentNotices,
  MessageId,
  ThreadId,
} from "@cp/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";
import type * as SqlClient from "effect/unstable/sql/SqlClient";

import { agentNoticeId } from "../orchestration/agentProtocol.ts";
import type { RegistryWrite } from "./linkedAgentDatabase.ts";
import { type RemoteAgentStoreError, storeFailure } from "./remoteAgentStoreError.ts";

const Report = Schema.Struct({
  ...LinkedAgentDifference.fields,
  /** Dismissed in the app. Kept for a while, so the same difference is not told again. */
  seen: Schema.optionalKey(Schema.Boolean),
  /** Sent to the Project's coordinator. */
  told: Schema.optionalKey(Schema.Boolean),
});
export type LinkedAgentReport = typeof Report.Type;

const Reports = Schema.fromJsonString(Schema.Array(Report));
const decode = Schema.decodeUnknownOption(Reports);
const encode = Schema.encodeSync(Reports);
const decodeTexts = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(Schema.String)));
const decodeTitle = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      title: Schema.optionalKey(Schema.String),
      threadId: Schema.optionalKey(Schema.String),
    }),
  ),
);
const titleOf = (text: string) => {
  const agent = Option.getOrUndefined(decodeTitle(text));
  return agent?.title ?? agent?.threadId ?? "An agent without a name";
};

export const readLinkedAgentReports = (sql: SqlClient.SqlClient) =>
  sql<{ reports: string }>`SELECT reports FROM linked_agent_store WHERE id = 1`.pipe(
    Effect.map((rows) => Option.getOrElse(decode(rows[0]?.reports ?? "[]"), () => [] as const)),
  );

/** Needs a transaction that holds the write lock, like every change here. */
export const changeLinkedAgentReports = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  change: (reports: readonly LinkedAgentReport[]) => readonly LinkedAgentReport[],
) {
  const reports = yield* readLinkedAgentReports(sql);
  const next = change(reports);
  if (next !== reports)
    yield* sql`UPDATE linked_agent_store SET reports = ${encode(next)} WHERE id = 1`;
});

export const addLinkedAgentReports = (
  sql: SqlClient.SqlClient,
  found: readonly Omit<LinkedAgentDifference, "at">[],
  at: string,
) =>
  changeLinkedAgentReports(sql, (reports) => {
    const known = new Set(reports.map((report) => report.id));
    const added = found.filter((report) => !known.has(report.id));
    return added.length === 0
      ? reports
      : [...reports, ...added.map((report) => ({ ...report, at }))];
  });

export interface LinkedAgentNotebook {
  /** What a person has not dismissed yet, or null when there is nothing to say. */
  readonly read: Effect.Effect<LinkedAgentNotices | null, RemoteAgentStoreError>;
  readonly dismiss: (ids: readonly string[]) => Effect.Effect<void, RemoteAgentStoreError>;
  /** What the coordinators have not been told yet. Differences without a Project have none. */
  readonly untold: Effect.Effect<readonly LinkedAgentReport[], RemoteAgentStoreError>;
  readonly markTold: (ids: readonly string[]) => Effect.Effect<void, RemoteAgentStoreError>;
}

export const makeLinkedAgentNotebook = (options: {
  readonly sql: SqlClient.SqlClient;
  readonly registryWrite: RegistryWrite;
  /** Differences only exist once the database is in charge. */
  readonly active: boolean;
  readonly copyFailing: Effect.Effect<boolean>;
  /** Ids of rows that only another version can read. */
  readonly unreadableRows: Effect.Effect<ReadonlySet<string>, RemoteAgentStoreError>;
}): LinkedAgentNotebook => {
  const { sql, registryWrite, active, copyFailing, unreadableRows } = options;
  const mark = (ids: readonly string[], name: "seen" | "told") => {
    const chosen = new Set(ids);
    return registryWrite(
      changeLinkedAgentReports(sql, (reports) =>
        reports.some((report) => chosen.has(report.id) && !report[name])
          ? reports.map((report) => (chosen.has(report.id) ? { ...report, [name]: true } : report))
          : reports,
      ),
    );
  };
  return {
    read: Effect.gen(function* () {
      const [row] = yield* sql<{
        error: string | null;
        unreadable: string;
      }>`SELECT import_error AS error, unreadable FROM linked_agent_store WHERE id = 1`;
      if (!row) return null;
      const texts = Option.getOrElse(decodeTexts(row.unreadable), () => [] as const);
      const unreadable = texts.map(titleOf);
      for (const id of yield* unreadableRows) {
        const [agent] = yield* sql<{ record: string }>`SELECT record FROM linked_agents
          WHERE thread_id = ${id}`;
        if (agent) unreadable.push(titleOf(agent.record));
      }
      const differences = (yield* readLinkedAgentReports(sql)).filter((report) => !report.seen);
      const failing = yield* copyFailing;
      if (!row.error && !failing && differences.length + unreadable.length === 0) return null;
      return {
        differences: differences.map((report) => Struct.omit(report, ["seen", "told"])),
        ...(row.error ? { importError: row.error } : {}),
        ...(failing ? { copyFailing: true } : {}),
        ...(unreadable.length > 0 ? { unreadable } : {}),
      };
    }).pipe(Effect.mapError(storeFailure("read linked-agent notices"))),
    dismiss: (ids) => mark(ids, "seen"),
    untold: active
      ? readLinkedAgentReports(sql).pipe(
          Effect.map((reports) => reports.filter((report) => report.projectId && !report.told)),
          Effect.mapError(storeFailure("read linked-agent notices")),
        )
      : Effect.succeed([]),
    markTold: (ids) => mark(ids, "told"),
  };
};

const outcomes: Record<LinkedAgentDifference["outcome"], string> = {
  "sent-now": "Sent now",
  "result-collected": "Result collected",
  "needs-check": "Needs a check",
  "on-hold": "On hold",
  removed: "Removed",
  kept: "Kept",
};

/**
 * Tells a Project's coordinator what one merge found. The id is that of an automatic notice, so
 * the message starts a turn, and it is fixed, so a restart cannot repeat it.
 */
export const linkedAgentReportMessage = (
  coordinator: ThreadId,
  reports: readonly LinkedAgentDifference[],
) => {
  const { at, threadId, title } = reports[0]!;
  const id = agentNoticeId(coordinator, threadId!, `linked-agents:${at}`);
  return {
    type: "thread.message.user.append",
    commandId: CommandId.make(id),
    threadId: coordinator,
    message: {
      messageId: MessageId.make(id),
      text: linkedAgentReportText(reports),
      attachments: [],
      source: {
        kind: "agent",
        threadId: ThreadId.make(threadId!),
        threadTitle: reports.length === 1 ? title : "Linked agents",
      },
    },
    createdAt: at,
  } as const;
};

const linkedAgentReportText = (reports: readonly LinkedAgentDifference[]) =>
  [
    "An older version of Control Plane ran on this machine and did not know the latest changes to these agents. Both lists are joined again. Before you repeat any work, check the ones that need it with cp_agent_read.",
    "",
    ...reports.map(
      (report) =>
        `- ${outcomes[report.outcome]}: ${report.title}${report.machineLabel ? ` on ${report.machineLabel}` : ""} (${report.threadId}). ${report.detail}`,
    ),
  ].join("\n");
