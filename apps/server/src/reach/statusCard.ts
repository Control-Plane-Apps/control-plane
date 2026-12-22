import {
  AssistantNeedsYouError,
  CommandId,
  MessageId,
  TaskId,
  statusReplyText,
  statusLineMessageId,
  type StatusHistoryInput,
  type StatusMoveInput,
  type StatusSubmitInput,
  type OrchestrationRemoteUserMessageSource,
} from "@cp/contracts";
import * as NodeCrypto from "node:crypto";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { ServerEnvironment } from "../environment/ServerEnvironment.ts";
import { OrchestrationEngineService } from "../orchestration/Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { readStatusUpdates } from "../orchestration/statusUpdates.ts";
import { ProjectionTurnRepository } from "../persistence/Services/ProjectionTurns.ts";
import { isDeliveryIdle } from "../orchestration/agentPushes.ts";

const changed = () =>
  new AssistantNeedsYouError({ detail: "This workstream changed. Refresh the board." });
const failed = (error: unknown) => (error instanceof AssistantNeedsYouError ? error : changed());

export const makeStatusCard = Effect.gen(function* () {
  const environment = yield* ServerEnvironment;
  const engine = yield* OrchestrationEngineService;
  const snapshots = yield* ProjectionSnapshotQuery;
  const turns = yield* ProjectionTurnRepository;
  const sql = yield* SqlClient.SqlClient;
  const target = Effect.fnUntraced(function* (input: StatusHistoryInput) {
    if (input.environmentId !== (yield* environment.getEnvironmentId)) return yield* changed();
    const board = Option.getOrUndefined(
      yield* snapshots.getProjectShellById(input.projectId),
    )?.assistant;
    const row = board?.statuses?.find((entry) => entry.id === input.statusId);
    if (
      !board ||
      board.archivedAt ||
      board.retiredAt ||
      board.scope === "global" ||
      !row ||
      row.dismissedAt ||
      row.scheduleId !== undefined
    )
      return yield* changed();
    return { board, row };
  });
  const history = (input: StatusHistoryInput) =>
    target(input).pipe(Effect.andThen(readStatusUpdates(sql, input)), Effect.mapError(failed));
  const move = (input: StatusMoveInput) =>
    Effect.gen(function* () {
      const { board } = yield* target(input);
      yield* engine.dispatch({
        type: "project.status.action",
        commandId: CommandId.make("status-move:" + NodeCrypto.randomUUID()),
        projectId: input.projectId,
        coordinatorThreadId: board.coordinatorThreadId,
        statusId: input.statusId,
        version: input.updatedAt,
        action: input.nextDeploy ? "next-deploy" : "everything-else",
        taskId: TaskId.make(NodeCrypto.randomUUID()),
        createdAt: DateTime.formatIso(yield* DateTime.now),
      });
      return { moved: true };
    }).pipe(Effect.mapError(failed));
  const submit = (input: StatusSubmitInput, source?: OrchestrationRemoteUserMessageSource) =>
    Effect.gen(function* () {
      const { board, row } = yield* target(input);
      if (board.coordinatorThreadId !== input.coordinatorThreadId) return yield* changed();
      const thread = Option.getOrUndefined(
        yield* snapshots.getThreadShellById(input.coordinatorThreadId),
      );
      if (!thread || thread.archivedAt || thread.projectId !== input.projectId)
        return yield* changed();
      if ("reply" in input) {
        const id = statusLineMessageId(input.projectId, row.id, input.reply.id);
        const pending = yield* turns.getPendingTurnStartByThreadId({ threadId: thread.id });
        const createdAt = DateTime.formatIso(yield* DateTime.now);
        yield* engine.dispatch({
          type: "thread.message.user.append",
          commandId: CommandId.make(
            id + ":" + NodeCrypto.createHash("sha256").update(input.reply.text).digest("hex"),
          ),
          threadId: thread.id,
          createdAt,
          message: {
            messageId: MessageId.make(id),
            text: statusReplyText(row.title, input.reply.text, { statusId: row.id }),
            attachments: [],
            ...(source ? { source } : {}),
          },
        });
        return { queued: !isDeliveryIdle(thread.session, Option.getOrNull(pending), createdAt) };
      }
      const answers = [...input.answers].sort((a, b) => a.openedAt.localeCompare(b.openedAt));
      const digest = NodeCrypto.createHash("sha256")
        .update(
          JSON.stringify([
            input.projectId,
            input.coordinatorThreadId,
            input.statusId,
            answers.map(({ openedAt, response }) => [openedAt, response]),
          ]),
        )
        .digest("hex");
      const id = "cp-status:batch:" + digest + ":answer";
      const questions = row.questions ?? (row.decision ? [row.decision] : []);
      const lines = answers.map(({ openedAt, response }) => {
        const question = questions.find((item) => item.openedAt === openedAt);
        return question && { question, response };
      });
      if (lines.every((line) => line?.question.answerMessageId === id)) return { queued: true };
      if (!row.decision || lines.some((line) => !line || line.question.answeredAt))
        return yield* changed();
      const text = lines
        .map((line) => line!.question.question + "\n" + line!.response)
        .join("\n\n");
      if (text.length > 20_000)
        return yield* new AssistantNeedsYouError({
          detail: "Shorten these answers before submitting.",
        });
      const pending = yield* turns.getPendingTurnStartByThreadId({ threadId: thread.id });
      const createdAt = DateTime.formatIso(yield* DateTime.now);
      yield* engine.dispatch({
        type: "thread.message.user.append",
        commandId: CommandId.make(id),
        threadId: thread.id,
        statusAnswers: answers,
        message: {
          messageId: MessageId.make(id),
          text: statusReplyText(row.title, text, {
            statusId: row.id,
            openedAt: row.decision.openedAt,
          }),
          attachments: [],
          ...(source ? { source } : {}),
        },
        createdAt,
      });
      return { queued: !isDeliveryIdle(thread.session, Option.getOrNull(pending), createdAt) };
    }).pipe(Effect.mapError(failed));
  return { history, move, submit };
});
