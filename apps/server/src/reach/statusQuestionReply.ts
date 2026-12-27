import * as Schema from "effect/Schema";
import * as NodeCrypto from "node:crypto";
import {
  AssistantNeedsYouError,
  CommandId,
  EventId,
  isStatusNeedingUser,
  MessageId,
  statusAnswerMessageId,
  statusQuestionMessageId,
  statusReplyText,
  type AssistantNeedsYouReplyInput,
  type OrchestrationRemoteUserMessageSource,
} from "@cp/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { statusQuestions } from "../orchestration/quietStatus.ts";
import { pendingStatusAnswers } from "../orchestration/pendingStatusAnswers.ts";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import type { StatusHoldInput } from "./reachProtocol.ts";
import { isDeliveryIdle } from "../orchestration/agentPushes.ts";
import { OrchestrationEngineService } from "../orchestration/Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { ProjectionTurnRepository } from "../persistence/Services/ProjectionTurns.ts";

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

/** Enqueue an answer or a clarifying question in the owning coordinator’s thread. */
export const makeStatusQuestionReply = Effect.gen(function* () {
  const snapshots = yield* ProjectionSnapshotQuery;
  const engine = yield* OrchestrationEngineService;
  const turns = yield* ProjectionTurnRepository;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  return (input: AssistantNeedsYouReplyInput, source?: OrchestrationRemoteUserMessageSource) =>
    Effect.gen(function* () {
      const self = yield* environment.getEnvironmentId;
      if (input.environmentId !== self) {
        return yield* new AssistantNeedsYouError({
          detail: "The question belongs to another machine.",
        });
      }
      const project = Option.getOrUndefined(
        yield* snapshots
          .getProjectShellById(input.projectId)
          .pipe(
            Effect.mapError(
              () => new AssistantNeedsYouError({ detail: "Could not read the Project." }),
            ),
          ),
      );
      const marker = project?.assistant;
      const status = marker?.statuses?.find((entry) => entry.id === input.statusId);
      const decision = status?.decision;
      if (
        marker == null ||
        marker.archivedAt != null ||
        marker.retiredAt != null ||
        marker.scope === "global" ||
        marker.coordinatorThreadId !== input.coordinatorThreadId ||
        (input.questionId === undefined &&
          (!status ||
            !decision ||
            decision.openedAt !== input.openedAt ||
            !isStatusNeedingUser(status)))
      ) {
        return yield* new AssistantNeedsYouError({
          detail: "This question changed or no longer needs you. Refresh before replying.",
        });
      }
      const thread = Option.getOrUndefined(
        yield* snapshots
          .getThreadShellById(marker.coordinatorThreadId)
          .pipe(
            Effect.mapError(
              () => new AssistantNeedsYouError({ detail: "Could not read the coordinator." }),
            ),
          ),
      );
      if (thread === undefined || thread.archivedAt != null || thread.projectId !== project!.id) {
        return yield* new AssistantNeedsYouError({
          detail: "This Project has no live coordinator.",
        });
      }
      const pending = yield* turns.getPendingTurnStartByThreadId({ threadId: thread.id }).pipe(
        Effect.mapError(
          () =>
            new AssistantNeedsYouError({
              detail: "Could not check the coordinator's pending reply.",
            }),
        ),
      );
      const createdAt = DateTime.formatIso(yield* DateTime.now);
      const queued = !isDeliveryIdle(thread.session, Option.getOrNull(pending), createdAt);
      // Only answers share a message id across the entire decision version.
      const messageId =
        input.questionId === undefined
          ? statusAnswerMessageId(input.projectId, input.statusId, decision!.openedAt)
          : statusQuestionMessageId(input.projectId, input.statusId, input.questionId);
      // If a draft was edited after a lost response, its old receipt cannot confirm the new text.
      const commandId =
        input.questionId === undefined
          ? messageId
          : `${messageId}:${NodeCrypto.createHash("sha256").update(input.text).digest("hex")}`;
      yield* engine
        .dispatch({
          type: "thread.message.user.append",
          commandId: CommandId.make(commandId),
          threadId: marker.coordinatorThreadId,
          message: {
            messageId: MessageId.make(messageId),
            text: statusReplyText(status?.title ?? input.statusId, input.text, {
              statusId: input.statusId,
              openedAt: input.openedAt,
            }),
            attachments: [],
            ...(source === undefined ? {} : { source }),
          },
          createdAt,
        })
        .pipe(Effect.mapError((error) => new AssistantNeedsYouError({ detail: error.message })));
      return { queued };
    });
});

// A withdrawal has no text or replacement answer. The owning Status record,
// never a supplied message id, determines which delivery can be held.
export const makeStatusAnswerHold = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const snapshots = yield* ProjectionSnapshotQuery;
  const engine = yield* OrchestrationEngineService;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  return (input: StatusHoldInput) =>
    Effect.gen(function* () {
      if (input.environmentId !== (yield* environment.getEnvironmentId)) return { recorded: false };
      const project = Option.getOrUndefined(yield* snapshots.getProjectShellById(input.projectId));
      const board = project?.assistant;
      const status = board?.statuses?.find((row) => row.id === input.statusId);
      const decision = status && statusQuestions(status).find((q) => q.openedAt === input.openedAt);
      if (
        !board ||
        board.archivedAt ||
        board.retiredAt ||
        board.scope ||
        board.coordinatorThreadId !== input.coordinatorThreadId ||
        !decision?.answerMessageId
      )
        return { recorded: false };
      const requestId = decision.answerMessageId;
      const pending = yield* pendingStatusAnswers(sql, input.coordinatorThreadId, [requestId]);
      if (pending.length !== 1) return { recorded: false };
      const createdAt = DateTime.formatIso(yield* DateTime.now);
      const id = "status-hold:" + encodeJson([input.coordinatorThreadId, requestId]);
      yield* engine.dispatch({
        type: "thread.activity.append",
        commandId: CommandId.make(id),
        threadId: input.coordinatorThreadId,
        createdAt,
        activity: {
          id: EventId.make(id),
          turnId: null,
          createdAt,
          kind: "status.answer-held",
          summary: "Assistant correction received. Check delivery before acting.",
          tone: "info",
          payload: { requestId },
        },
      });
      return { recorded: true };
    }).pipe(
      Effect.mapError(
        () =>
          new AssistantNeedsYouError({
            detail: "Could not confirm the hold. Check with the owning coordinator.",
          }),
      ),
    );
});
