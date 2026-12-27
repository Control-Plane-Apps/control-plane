import { CommandId, EventId, MessageId, ThreadId } from "@cp/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { deliveryReportId } from "./agentProtocol.ts";
import { isOrchestrationCommandRejection } from "./Errors.ts";
import type { OrchestrationEngineShape } from "./Services/OrchestrationEngine.ts";
import type { ProjectionSnapshotQueryShape } from "./Services/ProjectionSnapshotQuery.ts";

/**
 * Tells a thread what became of a message it sent, when its tool call ended
 * before that was known. It reads the report as a message, unless the user
 * stopped or settled it: then the report only shows. The fixed id keeps a repeat
 * from reporting twice. Fails when it could not be stored. Answers with the
 * Project to wake, if any.
 */
export const writeDeliveryReport = (
  engine: Pick<OrchestrationEngineShape, "dispatch">,
  snapshots: Pick<ProjectionSnapshotQueryShape, "getThreadShellById">,
  report: { readonly threadId: string; readonly sendId: string; readonly text: string },
) =>
  Effect.gen(function* () {
    const { sendId, text } = report;
    const recipient = Option.getOrUndefined(
      yield* snapshots.getThreadShellById(ThreadId.make(report.threadId)),
    );
    if (recipient === undefined || recipient.archivedAt != null) return null;
    const quiet = recipient.sessionStop === "requested" || recipient.settledAt != null;
    yield* appendDeliveryReport(engine, { threadId: recipient.id, sendId, text, quiet });
    return quiet ? null : recipient.projectId;
  });

/** Stores a report under its fixed id. A quiet one only shows and starts no turn. */
export const appendDeliveryReport = (
  engine: Pick<OrchestrationEngineShape, "dispatch">,
  report: {
    readonly threadId: ThreadId;
    readonly sendId: string;
    readonly text: string;
    readonly quiet: boolean;
  },
) =>
  Effect.gen(function* () {
    const { threadId, sendId, text, quiet } = report;
    const id = deliveryReportId(threadId, sendId);
    const createdAt = DateTime.formatIso(yield* DateTime.now);
    const command = { commandId: CommandId.make(id), threadId, createdAt };
    yield* engine
      .dispatch(
        quiet
          ? {
              ...command,
              type: "thread.activity.append",
              activity: {
                id: EventId.make(id),
                tone: "info",
                kind: "agent.send.report",
                summary: text,
                payload: { detail: text },
                turnId: null,
                createdAt,
              },
            }
          : {
              ...command,
              type: "thread.message.user.append",
              message: {
                messageId: MessageId.make(id),
                text,
                attachments: [],
                source: { kind: "agent", threadId, threadTitle: "Control Plane" },
              },
            },
      )
      .pipe(
        Effect.catchIf(isOrchestrationCommandRejection, (error) =>
          Effect.logWarning("delivery report rejected", { id, detail: error.message }),
        ),
      );
  });
