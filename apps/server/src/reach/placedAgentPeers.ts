import {
  assignmentEvidence,
  assignmentDecision,
  receiptResult,
} from "../orchestration/assignmentReceipts.ts";
import { managerPhases } from "../orchestration/managerPhases.ts";
import {
  ManagerPhaseReceipt,
  EventId,
  CommandId,
  MessageId,
  ThreadId,
  isStandingAgent,
} from "@cp/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { projectMoveFenceOwner } from "./projectMoveFence.ts";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";

import { RemoteAgents } from "../agentMachines/RemoteAgents.ts";
import {
  isActiveManager,
  remotePhase,
  remoteReadTurns,
} from "../agentMachines/remoteAgentState.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { OrchestrationEngineService } from "../orchestration/Services/OrchestrationEngine.ts";
import {
  MANAGER_PHASE_PREFIX,
  agentPeerMessageId,
  agentPeerFyiId,
} from "../orchestration/agentProtocol.ts";
import {
  AGENT_PEER_FYI_KIND,
  decidePeerBudget,
  formatPeerAnswer,
  formatPeerMessage,
  peerAnswerId,
  peerFyiPreview,
  peerFyiSummary,
  peerQuestionKind,
  droppingAnswerDetail,
  refusedAnswerDetail,
  unconfirmedAnswerDetail,
  peerWindow,
} from "../orchestration/agentPeers.ts";
import {
  gaveUpPeerAnswer,
  heldPeerAnswer,
  peerAnswerAttempt,
} from "../orchestration/peerAnswerAttempt.ts";
import { ProjectionThreadMessageRepository } from "../persistence/Services/ProjectionThreadMessages.ts";
import { capAgentReadTurns } from "../mcp/toolkits/agents/agentScope.ts";
import { AgentReadInput } from "../mcp/toolkits/agents/tools.ts";
import type { AgentPeer } from "../mcp/toolkits/threads/tools.ts";
import { opFailed, type ReachRequest } from "./reachProtocol.ts";
import { PlacedManagerRequest, PlacedManagerRpc } from "./placedManagerProtocol.ts";

const Caller = { threadId: Schema.String, projectId: Schema.String };
const Input = Schema.Union([
  PlacedManagerRequest,
  Schema.Struct({ ...Caller, action: Schema.Literal("receipt"), receipt: ManagerPhaseReceipt }),
  Schema.Struct({ ...Caller, action: Schema.Literal("list") }),
  Schema.Struct({ ...Caller, action: Schema.Literal("read"), target: AgentReadInput }),
  Schema.Struct({
    ...Caller,
    action: Schema.Literal("message"),
    replyPath: Schema.optionalKey(Schema.Array(ThreadId)),
    clarificationOf: Schema.optionalKey(MessageId),
    thread: Schema.String,
    message: Schema.String,
    notify: Schema.Boolean,
  }),
  // The one answer to a message from another linked agent.
  Schema.Struct({
    ...Caller,
    action: Schema.Literal("answer"),
    replyPath: Schema.optionalKey(Schema.Array(ThreadId)),
    answerTo: MessageId,
    question: Schema.String,
    // The latest attempt the sender recorded as sent.
    recorded: Schema.optionalKey(Schema.Number),
    // The sender does not know whether an earlier try arrived.
    retry: Schema.optionalKey(Schema.Literal(true)),
    // `message` is the same text the sender has on record as sent.
    repeats: Schema.optionalKey(Schema.Literal(true)),
    // Only asks what became of the answer. Sends nothing.
    check: Schema.optionalKey(Schema.Literal(true)),
    thread: Schema.String,
    message: Schema.String,
    notify: Schema.Boolean,
  }),
]);

const decodePeerInput = Schema.decodeUnknownEffect(Input);

export const readLocalPeer = (
  query: ProjectionSnapshotQuery["Service"],
  projectId: string,
  threadId: ThreadId,
  limit: number,
) =>
  Effect.gen(function* () {
    const detail = Option.getOrUndefined(
      yield* query.getThreadDetailSnapshot(threadId, { turnLimit: limit }),
    );
    const thread = detail?.thread;
    if (
      !thread ||
      thread.projectId !== projectId ||
      thread.archivedAt !== null ||
      thread.settledAt !== null
    ) {
      return yield* opFailed("The peer is no longer active in this Project.");
    }
    return {
      threadId,
      title: thread.title,
      phase: remotePhase({
        thread: {
          ...thread,
          hasPendingApprovals: false,
          hasPendingUserInput: false,
          latestUserMessageAt: null,
        },
        reachable: true,
        requestPending: false,
      }),
      turns: capAgentReadTurns(
        remoteReadTurns({
          messages: thread.messages,
          latestTurnState: thread.latestTurn?.state ?? null,
          limit,
        }),
      ),
    };
  });

export const makePlacedAgentPeerHost = Effect.gen(function* () {
  const managers = yield* Effect.serviceOption(PlacedManagerRpc);
  const agents = yield* Effect.serviceOption(RemoteAgents);
  const sql = yield* SqlClient.SqlClient;
  const query = yield* ProjectionSnapshotQuery;
  const engine = yield* OrchestrationEngineService;
  const rows = yield* ProjectionThreadMessageRepository;
  return (request: ReachRequest, relay?: { target: string; origin: string; project: string }) =>
    Effect.gen(function* () {
      const input = yield* decodePeerInput(request.input);
      const denied = opFailed("No active placement for this caller on this machine.");
      if (Option.isNone(agents) || input.threadId !== request.caller.threadId) return yield* denied;
      const remote = agents.value;
      const caller = Option.getOrUndefined(yield* remote.get(input.threadId));
      if (
        !caller ||
        (relay &&
          (caller.homeProjectId !== relay.target ||
            caller.placementOrigin?.machineId !== relay.origin ||
            caller.placementOrigin.projectId !== relay.project)) ||
        caller.machineId !== request.caller.environmentId ||
        caller.peerProjectId !== input.projectId
      )
        return yield* denied;
      // Refuses a settled manager and a moving Project itself, with the reason.
      if (input.action === "manage") {
        if (caller.manager !== true || Option.isNone(managers)) return yield* denied;
        return yield* managers.value(request, input, caller.homeProjectId);
      }
      if (caller.state !== "open" && caller.state !== "pending") return yield* denied;
      if (yield* projectMoveFenceOwner(sql, caller.homeProjectId))
        return yield* opFailed("The coordinator is paused while its worker route is verified.");
      const snapshot = yield* query.getShellSnapshot();
      const project = snapshot.projects.find((p) => p.id === caller.homeProjectId);
      if (!project?.assistant || project.assistant.archivedAt != null) return yield* denied;
      const coordinator = project.assistant.coordinatorThreadId;
      if (input.action === "receipt") {
        if (!input.receipt.requestId.startsWith(MANAGER_PHASE_PREFIX)) {
          const records = [
            caller,
            ...(yield* remote.list(project.id))
              .map(({ record }) => record)
              .filter(
                (r) =>
                  r.threadId !== caller.threadId &&
                  (r.threadId === caller.creatorThreadId ||
                    (caller.manager && r.creatorThreadId === caller.threadId)),
              ),
          ];
          return receiptResult(
            yield* assignmentDecision(
              sql,
              engine,
              project.id,
              ThreadId.make(caller.threadId),
              records,
              input.receipt,
            ),
          );
        }
        return receiptResult(
          yield* managerPhases(sql).receiptDecision(
            project.id,
            ThreadId.make(caller.threadId),
            input.receipt,
            caller,
          ),
        );
      }
      const local = snapshot.threads.filter(
        (t) => t.projectId === project.id && t.archivedAt === null && t.settledAt === null,
      );
      const placements = yield* remote.list(project.id);
      const linked = placements.filter(
        ({ record }) =>
          record.homeProjectId === project.id &&
          record.threadId !== caller.threadId &&
          (record.state === "open" || record.state === "pending"),
      );
      if (input.action === "list") {
        const peers: AgentPeer[] = local.map((thread) => ({
          threadId: thread.id,
          title: thread.title,
          role:
            thread.id === coordinator
              ? "coordinator"
              : isStandingAgent(project, thread)
                ? "standing"
                : "agent",
          phase: remotePhase({ thread, reachable: true, requestPending: false }),
          machine: null,
        }));
        for (const { record, phase } of linked)
          peers.push({
            threadId: ThreadId.make(record.threadId),
            title: record.title,
            role: isActiveManager(record, coordinator) ? "standing" : "agent",
            phase,
            machine: record.machineLabel,
          });
        const viewer = ThreadId.make(caller.threadId);
        const phases = [
          ...(yield* managerPhases(sql).evidence(project.id, viewer)),
          ...(yield* assignmentEvidence(sql, project.id, viewer, [
            caller,
            ...placements
              .map(({ record }) => record)
              .filter(
                (r) => r.threadId !== caller.threadId && r.creatorThreadId === caller.threadId,
              ),
          ])),
        ];
        return {
          peers,
          answers: true,
          ...(phases.length ? { managerPhases: phases } : {}),
          ...(isActiveManager(caller, coordinator) ? { manager: true } : {}),
        };
      }
      const id = input.action === "read" ? input.target.agent : input.thread;
      const thread = local.find((t) => t.id === id);
      const record = linked.find((t) => t.record.threadId === id)?.record;
      if ((!thread && !record) || id === caller.threadId)
        return yield* opFailed("No active peer with this id in the Project.", true);
      if (input.action === "read") {
        const limit = input.target.turns ?? 1;
        if (record) {
          const read = yield* remote.read(record, limit);
          return {
            threadId: ThreadId.make(record.threadId),
            title: record.title,
            phase: read.phase,
            turns: capAgentReadTurns(read.turns),
          };
        }
        return yield* readLocalPeer(query, project.id, thread!.id, limit);
      }
      const answer = input.action === "answer" ? input : null;
      // A message from an agent here to a linked one is answered by that turn's final message.
      if (
        answer &&
        (!record ||
          record.creatorThreadId === caller.threadId ||
          caller.creatorThreadId === record.threadId ||
          peerQuestionKind(answer.answerTo, caller.threadId, record.threadId) !== "question")
      )
        return yield* opFailed("This message cannot be answered. Nothing was sent.", true);
      const text = answer
        ? formatPeerAnswer({
            senderTitle: caller.title,
            senderThreadId: caller.threadId,
            question: answer.question,
            message: answer.message,
          })
        : formatPeerMessage({
            senderTitle: caller.title,
            senderThreadId: caller.threadId,
            senderIsCoordinator: false,
            message: input.message,
            resultReturns: false,
          });
      const route =
        input.replyPath?.at(-1) === caller.threadId ? { replyPath: input.replyPath } : {};
      const threadId = ThreadId.make(id);
      const title = thread?.title ?? record!.title;
      const machine = record?.machineLabel ?? null;
      const attempt =
        answer && record
          ? yield* peerAnswerAttempt(sql, threadId, caller.threadId, answer.answerTo, record)
          : 0;
      const sent = answer ? { attempt } : {};
      const messageId = answer
        ? peerAnswerId(threadId, caller.threadId, answer.answerTo, attempt)
        : agentPeerMessageId(threadId, ThreadId.make(caller.threadId), request.requestId);
      let gaveUp = false;
      if (answer && record) {
        // It already arrived or waits, whatever happened to the recipient since.
        const held = heldPeerAnswer(record, messageId);
        if (held?.state === "dropping") return yield* opFailed(droppingAnswerDetail(title), true);
        const recorded = answer.recorded !== undefined && answer.recorded >= attempt;
        gaveUp = recorded && !held && (yield* gaveUpPeerAnswer(sql, threadId, messageId));
        const known = held !== null || (recorded && !gaveUp);
        if (known || answer.check || (gaveUp && !answer.repeats))
          return {
            threadId,
            title,
            queued: held?.state === "waiting",
            duplicate: known,
            coordinatorNotified: false,
            machine,
            ...(held ? { arrived: held.text } : {}),
            ...(known ? {} : { unconfirmed: true }),
            ...sent,
          };
      }
      const createdAt = DateTime.formatIso(yield* DateTime.now);
      let queued = false;
      if (record) {
        const receipt = yield* remote
          .send(record, {
            ...route,
            text,
            sender: { id: caller.threadId, title: caller.title },
            replyTo: null,
            runtimeMode: record.runtimeMode,
            peer: true,
            peerMessageLimits: project.assistant?.peerMessageLimits,
            receiptId: messageId,
          })
          .pipe(
            Effect.catch((error) =>
              Effect.gen(function* () {
                if (!answer)
                  return yield* opFailed(
                    error.detail,
                    error.turnRefused === true || error.capacityDeferred === true,
                  );
                const latest = Option.getOrUndefined(yield* remote.get(record.threadId));
                if (!latest || heldPeerAnswer(latest, messageId)) return yield* error;
                return yield* opFailed(
                  answer.retry
                    ? error.detail
                    : gaveUp
                      ? unconfirmedAnswerDetail(error.detail)
                      : refusedAnswerDetail(error.detail),
                  true,
                );
              }),
            ),
          );
        queued = receipt.queued;
        if (receipt.duplicate)
          return {
            threadId,
            title,
            queued,
            duplicate: true,
            coordinatorNotified: false,
            machine,
            ...sent,
          };
      } else {
        const history = yield* rows.listByThreadId({ threadId, users: "all" });
        const budget = decidePeerBudget({
          limits: project.assistant?.peerMessageLimits,
          window: peerWindow(
            history.map((m) => ({
              ...m,
              senderThreadId: m.source?.threadId ?? null,
              delivered: m.turnId !== null,
            })),
          ),
          senderThreadId: caller.threadId,
          text,
        });
        if (budget.kind === "duplicate")
          return {
            threadId,
            title,
            queued: false,
            duplicate: true,
            coordinatorNotified: false,
            machine,
          };
        if (budget.kind !== "send")
          return yield* opFailed(
            `Peer message budget exhausted (${budget.limit} ${budget.kind === "pair-exhausted" ? "per sender" : "total"}). Wait for a user or manager instruction.`,
            true,
          );
        yield* engine.dispatch({
          type: "thread.message.user.append",
          commandId: CommandId.make(messageId),
          threadId,
          message: {
            messageId: MessageId.make(messageId),
            text,
            attachments: [],
            source: {
              kind: "agent",
              ...route,
              ...(input.action === "message" &&
              input.clarificationOf &&
              caller.inFlight?.messageId === input.clarificationOf &&
              caller.inFlight.replyTo === threadId &&
              !caller.inFlight.suppressed &&
              !caller.inFlight.noResult
                ? { clarificationOf: input.clarificationOf }
                : {}),
              threadId: ThreadId.make(caller.threadId),
              threadTitle: caller.title,
            },
          },
          createdAt,
        });
        queued = true;
      }
      const fyi = agentPeerFyiId(messageId);
      const coordinatorNotified =
        id !== coordinator &&
        input.notify &&
        (yield* engine
          .dispatch({
            type: "thread.activity.append",
            commandId: CommandId.make(fyi),
            threadId: coordinator,
            activity: {
              id: EventId.make(fyi),
              tone: "info",
              kind: AGENT_PEER_FYI_KIND,
              summary: peerFyiSummary(caller.title, title),
              payload: {
                detail: peerFyiPreview(input.message),
                fromThreadId: caller.threadId,
                toThreadId: id,
              },
              turnId: null,
              createdAt,
            },
            createdAt,
          })
          .pipe(
            Effect.as(true),
            Effect.orElseSucceed(() => false),
          ));
      return { threadId, title, queued, duplicate: false, coordinatorNotified, machine, ...sent };
    });
});
