import { CommandId, MessageId, ProjectId, type RemoteAgentRecord } from "@cp/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { PeerError } from "../agentMachines/AgentMachineClient.ts";
import { isActivePlacement, managerReport } from "../agentMachines/remoteAgentState.ts";
import { AgentMachines } from "../agentMachines/AgentMachines.ts";
import { withRemoteAgentLock } from "../agentMachines/remoteAgentLock.ts";
import { couldNotCheck, RemoteAgents } from "../agentMachines/RemoteAgents.ts";
import { ServerEnvironment } from "../environment/ServerEnvironment.ts";
import { makeAgentHandlers } from "../mcp/toolkits/agents/handlers.ts";
import {
  AgentCreateLock,
  confirmedPlacement,
  PlacedManagerAuthority,
  type ManagerAuthority,
} from "../mcp/toolkits/agents/placedManagerAuthority.ts";
import { claimInstruction, releaseInstruction } from "../mcp/toolkits/threads/instructionClaim.ts";
import { verifiedReset } from "../mcp/toolkits/threads/instructionWindow.ts";
import { makeInstructionLookup } from "../mcp/toolkits/threads/instructionLookup.ts";
import type { ManagerHandlers } from "../mcp/toolkits/agents/placedManagerClient.ts";
import {
  AgentsUnavailableError,
  StandingAgentNotAllowedError,
} from "../mcp/toolkits/agents/tools.ts";
import { AgentLineage } from "../orchestration/agentLineage.ts";
import { stricterRuntimeMode } from "../mcp/toolkits/agents/agentScope.ts";
import {
  completedAssignment,
  recoveredDelivery,
  reportedTurn,
} from "../orchestration/managedContinuation.ts";
import { haltDetail, sessionHalt } from "../orchestration/sessionStop.ts";
import {
  agentPushId,
  answerPrefix,
  assignmentAnswer,
  resumeAssignment,
  relayedReportId,
  agentSendId,
  isContinuation,
  isFollowUp,
  hasObservation,
} from "../orchestration/agentProtocol.ts";
import { isDeliveryIdle } from "../orchestration/agentPushes.ts";
import { OrchestrationEngineService } from "../orchestration/Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { ProjectionProjectRepositoryLive } from "../persistence/Layers/ProjectionProjects.ts";
import { ProjectionThreadMessageRepositoryLive } from "../persistence/Layers/ProjectionThreadMessages.ts";
import { ProjectionTurnRepositoryLive } from "../persistence/Layers/ProjectionTurns.ts";
import { ProjectionTurnRepository } from "../persistence/Services/ProjectionTurns.ts";
import {
  PlacedManagerRpc,
  UNBOUND_ANSWER,
  type PlacedManagerOperation,
  type PlacedManagerRequest,
} from "./placedManagerProtocol.ts";
import { projectMoveFenceOwner } from "./projectMoveFence.ts";
import { opFailed, type ReachRequest } from "./reachProtocol.ts";

const isPeerError = Schema.is(PeerError);

/** Records the home's own bookkeeping, which the manager's authority does not cover. */
const asHome = <A, E>(effect: Effect.Effect<A, E>) =>
  effect.pipe(
    Effect.updateContext((context: Context.Context<never>) =>
      Context.omit(PlacedManagerAuthority)(context as Context.Context<PlacedManagerAuthority>),
    ),
  );

/** Whether the home's record names this very manager, whatever its state is now. */
function matchesManagerRecord(
  input: PlacedManagerRequest,
  machineId: string,
  projectId: string,
  record: RemoteAgentRecord,
) {
  return (
    record.manager === true &&
    record.homeProjectId === projectId &&
    record.creatorThreadId === input.creatorThreadId &&
    (record.placementOrigin?.projectId ?? projectId) === input.homeProjectId &&
    record.threadId === input.threadId &&
    record.machineId === machineId &&
    record.peerProjectId === input.projectId &&
    (record.peerCreatedAt ?? record.createdAt) === input.createdAt
  );
}

/** Why a manager cannot work right now, from its own record at home. Null when it can. */
function inactiveManager(record: RemoteAgentRecord) {
  if (isActivePlacement(record)) return null;
  // Only a settled manager is woken by a message, so this one never comes back.
  if (record.state === "lost")
    return "Control Plane no longer tracks your thread, so you cannot manage agents. Ask your coordinator for a new manager.";
  if (
    record.state === "settled" ||
    record.endedAt !== null ||
    record.stoppingAt ||
    record.inFlight?.suppressed
  )
    return "Your own work was stopped or settled, so you cannot manage agents. Wait for a new message.";
  if (record.handoff)
    return "Your own thread is moving to another machine. This is temporary. Try again in a few minutes.";
  if (record.preservedMoveWaitId)
    return "Your Project moved to another machine while your thread was on hold, so you cannot manage agents. Ask your coordinator for a new manager.";
  if (record.waitId)
    return "Your own thread is on hold. This is temporary. Try again in a few minutes. If it stays on hold, ask the user to resume it.";
  return `Control Plane is still confirming your own state on ${record.machineLabel}. This is temporary. Try again in a few minutes.`;
}

type Send = Extract<PlacedManagerOperation, { op: "send" }>["input"];

/** Explicit dispatch keeps the other toolkit operations inaccessible from Reach. */
const runManagerOperation = Effect.fn("PlacedManager.run")(function* (
  handlers: ManagerHandlers,
  operation: PlacedManagerOperation,
  send: (input: Send) => Effect.Effect<unknown, Error>,
) {
  switch (operation.op) {
    case "create":
      if (
        operation.input.standing === true ||
        ("manager" in operation.input && operation.input.manager === true)
      )
        return yield* new StandingAgentNotAllowedError();
      return yield* handlers.cp_agent_create(operation.input);
    case "list":
      return yield* handlers.cp_agent_list(operation.input);
    case "read":
      return yield* handlers.cp_agent_read(operation.input);
    case "stop":
      return yield* handlers.cp_agent_stop(operation.input);
    case "settle":
      return yield* handlers.cp_agent_settle(operation.input);
    case "send":
      return yield* send(operation.input);
  }
});

export const makePlacedManagerRpc = Effect.gen(function* () {
  const handlers = yield* makeAgentHandlers;
  const machines = yield* AgentMachines;
  const remote = yield* RemoteAgents;
  const environment = yield* ServerEnvironment;
  const sql = yield* SqlClient.SqlClient;
  const snapshots = yield* ProjectionSnapshotQuery;
  const engine = yield* OrchestrationEngineService;
  const lineage = yield* AgentLineage;
  const turns = yield* ProjectionTurnRepository;
  const environmentId = yield* environment.getEnvironmentId;

  return (request: ReachRequest, input: PlacedManagerRequest, projectId: string) => {
    const { operation } = input;
    // Its claim already keeps new work from being sent twice, whatever else waits for the
    // manager. An answer bound to a report has no such claim on that report.
    const claimed =
      operation.op === "send" &&
      operation.input.instruction !== undefined &&
      (operation.input.adoptedMessageId === undefined ||
        operation.input.adoptedMessageId === UNBOUND_ANSWER);
    const check = Effect.gen(function* () {
      const machineId = request.caller.environmentId;
      const denied = new AgentsUnavailableError();
      const refuse = (detail: string) =>
        new AgentsUnavailableError({ detail: `${detail} Nothing was sent.` });
      if (request.caller.threadId !== input.threadId) return yield* denied;
      // Only retry the read. A lost response to the operation itself can follow a commit.
      const shell = yield* machines.shell(machineId, { fresh: true }).pipe(
        Effect.retry({
          times: 1,
          while: (error) => error.kind === "timeout" || error.kind === "unreachable",
        }),
      );
      const workspace = shell.projects.find((p) => p.id === input.projectId);
      const thread = shell.threads.find((t) => t.id === input.threadId);
      const project = Option.getOrNull(
        yield* snapshots.getProjectShellById(ProjectId.make(projectId)),
      );
      const record = Option.getOrNull(yield* remote.get(input.threadId));
      if (!record || !matchesManagerRecord(input, machineId, projectId, record))
        return yield* denied;
      if (yield* projectMoveFenceOwner(sql, projectId))
        return yield* refuse(
          "Your Project is moving to another machine. This is temporary. Try again once the move has finished.",
        );
      if (
        !project?.assistant ||
        project.assistant.archivedAt != null ||
        project.assistant.retiredAt != null
      )
        return yield* refuse(
          "Your Project is archived or no longer on this Control Plane, so you cannot manage agents. Ask the user to restore it.",
        );
      if (
        project.assistant.scope === "global" ||
        project.assistant.coordinatorThreadId === input.threadId ||
        workspace?.assistant != null
      )
        return yield* denied;
      if (project.assistant.coordinatorThreadId !== input.creatorThreadId)
        return yield* refuse(
          "Your Project has another coordinator than the one that created you, so you cannot manage agents. Ask the user what to do next.",
        );
      // The read above just got an answer from the manager's machine.
      const inactive = inactiveManager(claimed ? confirmedPlacement(record) : record);
      if (inactive) return yield* refuse(inactive);
      if (!thread || !workspace)
        return yield* refuse(
          `${record.machineLabel} does not list your own thread right now. This is usually temporary. Try again in a few minutes. If it stays missing, ask the user to check it.`,
        );
      if (thread.projectId !== input.projectId || thread.createdAt !== input.createdAt)
        return yield* denied;
      if (thread.archivedAt !== null || thread.settledAt !== null)
        return yield* refuse(
          "Your own thread is archived or settled, so you cannot manage agents. Wait for a new message.",
        );
      if (thread.pinnedAt !== thread.createdAt)
        return yield* refuse(
          "Your own thread is no longer a manager's, so you cannot manage agents. Ask your coordinator for a new manager.",
        );
      if (Option.isSome(yield* snapshots.getThreadShellById(input.threadId)))
        return yield* refuse(
          "Your own thread is recorded on two machines, so Control Plane cannot tell which one to trust. Ask the user to check it.",
        );
      return {
        invocation: null,
        machineId,
        peerProjectId: thread.projectId,
        role: "standing" as const,
        environmentId,
        project,
        claimed,
        activeTurnId: thread.session?.activeTurnId ?? null,
        caller: {
          id: thread.id,
          projectId: project.id,
          createdAt: thread.createdAt,
          title: record.title,
          runtimeMode: stricterRuntimeMode(thread.runtimeMode, record.runtimeMode),
          modelSelection: thread.modelSelection,
          pinnedAt: thread.pinnedAt,
        },
      };
    }).pipe(
      Effect.mapError((error) =>
        isPeerError(error)
          ? new AgentsUnavailableError({
              detail: `Could not verify the linked manager on ${request.caller.label}. ${error.detail} Nothing was sent. Try again once that machine answers.`,
            })
          : error._tag === "AgentsUnavailableError"
            ? error
            : new AgentsUnavailableError({
                detail:
                  "Control Plane could not read your own state. This is temporary. Try again in a few minutes. Nothing was sent.",
              }),
      ),
    );
    const authority: ManagerAuthority = {
      validate: check.pipe(
        Effect.map((manager) => ({ ...manager, revalidate: Effect.asVoid(check) })),
      ),
    };

    const send = Effect.fn("PlacedManager.send")(function* (sent: Send) {
      const target =
        sent.instruction && sent.adoptedMessageId === UNBOUND_ANSWER
          ? { ...sent, adoptedMessageId: undefined }
          : sent;
      const { caller, project, activeTurnId } = yield* authority.validate.pipe(
        Effect.mapError((error) =>
          opFailed(error.detail ? error.message : `${error.message} Nothing was sent.`, true),
        ),
      );
      // A machine from before new work could follow a report sends every reply to one as an
      // answer, and its agent cannot see that anywhere else.
      const shownTitle = (title: string) =>
        !target.instruction &&
        target.message.startsWith(answerPrefix) &&
        !hasObservation(target.message)
          ? `${title} (delivered as an answer about its last report, not as new work. Update Control Plane on ${request.caller.label} to choose)`
          : title;
      // Each refusal says what is wrong, whether it passes, and what to do. Only a
      // refusal that checked who created the agent may say it is not the caller's.
      const refuse = (detail: string) => opFailed(`${detail} Nothing was sent.`, true);
      const attempt = (id: string) => (target.retryId ? `${id}:retry:${target.retryId}` : id);
      const settledAlready = (title: string) =>
        opFailed(
          `"${title}" is settled. Send it a message with the new work to wake it. Nothing was sent.`,
          true,
        );
      const notLatest = (title: string) =>
        opFailed(
          `This report is not the latest finished work of "${title}", or it is busy again. Read it with cp_agent_read before sending more. Nothing was sent.`,
          true,
        );
      const nothingToResume = (title: string) =>
        opFailed(
          `"${title}" already finished that work, so there is nothing to continue. Send it a message with your answer or the new work. Nothing was sent.`,
          true,
        );
      const awaiting = (title: string) =>
        opFailed(
          `"${title}" awaits approval or user input. Ask the user to answer it, then send this again. Nothing was sent.`,
          true,
        );
      // The manager's thread is not here, so its claims are kept with the coordinator.
      // Returns what frees the claim if the message provably never left.
      const claim = Effect.fnUntraced(function* (title: string, message: string) {
        const { instruction } = target;
        if (!instruction) return () => Effect.void;
        if (instruction.turnId !== activeTurnId)
          return yield* refuse("The turn that sends this has ended.");
        const holder = input.creatorThreadId;
        const unrecorded =
          "Control Plane could not record this instruction. This is temporary. Try again in a few minutes.";
        const reset = yield* verifiedReset(
          sql,
          machines,
          { holder, manager: caller.id, machineId: request.caller.environmentId },
          instruction.userMessageId,
        ).pipe(
          asHome,
          Effect.mapError(() => refuse(unrecorded)),
        );
        const answers = target.message.startsWith(answerPrefix);
        // The manager's turn reads this worker's message, so the worker waits for the answer.
        const reading = answers ? Option.getOrNull(yield* remote.get(caller.id)) : null;
        const question = reading?.peerReceipts?.find(
          (receipt) =>
            receipt.messageId === reading.inFlight?.messageId &&
            receipt.senderThreadId === target.threadId &&
            receipt.refusal === undefined,
        );
        const { key } = yield* claimInstruction(
          sql,
          engine,
          {
            sender: caller.id,
            target: target.threadId,
            active: instruction.turnId,
            parent: null,
            text: answers ? target.message.slice(answerPrefix.length) : target.message,
            manager: { title: caller.title, targetTitle: title, coordinator: holder },
            placed: { reset, message },
            question: question && MessageId.make(question.messageId),
          },
          makeInstructionLookup(sql, remote, machines),
        ).pipe(
          asHome,
          Effect.mapError((error) =>
            error._tag === "InstructionRefused" ? opFailed(error.detail, true) : refuse(unrecorded),
          ),
        );
        return (error: { readonly unsent?: boolean }) =>
          error.unsent
            ? releaseInstruction(engine, holder, key, null).pipe(asHome, Effect.ignore)
            : Effect.void;
      });
      if (target.threadId === caller.id)
        return yield* refuse("This is your own thread, so it cannot receive your request.");
      if (target.threadId === project.assistant?.coordinatorThreadId)
        return yield* refuse(
          "This is your coordinator, not an agent you manage. Reach it with cp_agent_message.",
        );
      const record = Option.getOrNull(yield* remote.get(target.threadId));
      const thread = Option.getOrNull(yield* snapshots.getThreadShellById(target.threadId));
      const notFound = refuse(
        "This Project has no active agent with that ID. It may be archived. Use cp_agent_list to find your agents.",
      );
      if ((record?.homeProjectId ?? thread?.projectId) !== project.id) return yield* notFound;
      if (
        (record ? record.creatorThreadId : yield* lineage.creatorOf(target.threadId)) !== caller.id
      )
        return yield* refuse(
          "You do not manage this agent: another agent or the user created it, or it was moved to another manager. If it is still active, reach it with cp_agent_message.",
        );
      const agent = `"${record?.title ?? thread?.title}"`;
      const notOneOff = refuse(
        `${agent} is no longer a one-off agent, so it does not take work this way. Reach it with cp_agent_message.`,
      );
      const archived = refuse(
        `${agent} is archived. Create a new agent for this work, or ask the user to restore it.`,
      );
      const laterTurn =
        "Sending it again in this turn will not help. Name what is still unsent in your final message, and send it in a later turn that a new message starts.";
      const unverified = refuse(
        `${agent} is still yours, but Control Plane could not verify the report this turn answers. ${laterTurn}`,
      );
      if (record) {
        if (record.manager) return yield* notOneOff;
        if (thread)
          return yield* refuse(
            `${agent} is recorded on two machines, so Control Plane cannot tell which one to reach. Ask the user to check it.`,
          );
        if (record.state === "pending")
          return yield* refuse(
            `${agent} is still being created on ${record.machineLabel}. This is temporary. Try again in a minute.`,
          );
        if (record.state === "lost")
          return yield* refuse(
            `${agent} is gone from ${record.machineLabel} and will not come back. Create a new agent for this work.`,
          );
      } else {
        if (thread?.archivedAt) return yield* archived;
        if (thread?.pinnedAt) return yield* notOneOff;
      }
      if (target.replyPath.at(-1) !== caller.id) return yield* unverified;
      // A placed manager adopts a worker result as a remote send. Resolve
      // its encoded ID against the home receipt, never the message text.
      // A new instruction claims its own slot instead, whatever came before it.
      const repeated =
        !(target.instruction && !target.adoptedMessageId) &&
        target.replyPath.some(
          (id, i) => id === caller.id && target.replyPath[i + 1] === target.threadId,
        );
      const observed = isFollowUp(target.message);
      if (observed && !repeated)
        return yield* refuse(
          `A follow-up only works in a turn that a report from ${agent} started. Send it as a message without followUp.`,
        );
      const manager = repeated ? Option.getOrNull(yield* remote.get(caller.id)) : null;
      const prefix = agentPushId(target.threadId, "");
      const flight = manager?.inFlight;
      // A later report can have the same path. Do not adopt it for a delayed RPC.
      if (target.adoptedMessageId && target.adoptedMessageId !== flight?.messageId)
        return yield* refuse(
          manager?.queuedSends.some((send) => send.messageId === target.adoptedMessageId)
            ? `${agent} is still yours, but Control Plane has not confirmed yet that its report reached you. This is temporary and clears after your turn ends. ${laterTurn}`
            : `${agent} is still yours, but the report this turn answers is already closed. ${laterTurn}`,
        );
      const relay = flight && relayedReportId(caller.id, target.threadId, flight.messageId);
      const report = relay ?? flight?.messageId;
      const result = manager?.resultReceipts?.find(
        (id) =>
          id.startsWith(prefix) &&
          report === `cp-remote-send:${caller.id}:result:${encodeURIComponent(id)}`,
      );
      const assignment = result?.slice(prefix.length);
      const bound = !!manager && !!report && managerReport(manager, report) === target.threadId;
      const answer = bound && target.message.startsWith(answerPrefix);
      if (
        relay &&
        (!answer ||
          !flight ||
          !target.adoptedMessageId ||
          !flight.baselineTurnId ||
          target.replyPath.at(-2) !== input.creatorThreadId ||
          target.replyPath.at(-3) !== caller.id ||
          !manager?.peerReceipts?.some(
            (r) =>
              r.messageId === flight.messageId &&
              r.senderThreadId === input.creatorThreadId &&
              r.refusal === undefined &&
              r.text.startsWith(answerPrefix),
          ))
      )
        return yield* unverified;
      const managerRecovered =
        manager?.inFlight != null && manager.recoveredRequestId === manager.inFlight.messageId;
      const adopted = manager?.inFlight?.replyPath;
      if (
        repeated &&
        (!adopted ||
          adopted.length !== target.replyPath.length - 1 ||
          !adopted.every((id, index) => id === target.replyPath[index]))
      )
        return yield* unverified;
      if (repeated && !answer && !isContinuation(target.message))
        return yield* refuse(
          `${agent} is still yours, but its report started this turn, so new work for it would repeat a send in this conversation. ${laterTurn}`,
        );
      const inactive = repeated && manager ? inactiveManager(manager) : null;
      if (inactive) return yield* refuse(inactive);
      // An answer stays bound to its report while later ones wait.
      if (repeated && manager?.queuedSends.length && !answer)
        return yield* refuse(
          `${agent} is still yours, but another message is waiting for you, so this turn can no longer answer its report. This is temporary. End your turn: the waiting message starts your next one, and you can send this then.`,
        );
      if (
        repeated &&
        (!assignment ||
          !manager ||
          flight?.noResult ||
          flight?.answeredPeerMessageId ||
          manager.inFlight?.replyTo !== input.creatorThreadId ||
          target.replyPath.at(relay ? -4 : -2) !== target.threadId ||
          target.replyPath.at(relay ? -5 : -3) !== caller.id)
      )
        return yield* unverified;
      // Without a recovered delivery, a bounded observation on a verified report
      // is information only. Never turn it into a new assignment or a resume.
      const observation =
        observed && bound && !!target.adoptedMessageId && !relay && !managerRecovered;
      const observationText = () =>
        assignmentAnswer(target.message.slice(resumeAssignment.length).trim());
      if (record) {
        const shell = yield* machines
          .shell(record.machineId, { fresh: true })
          .pipe(
            Effect.mapError((error) =>
              opFailed(
                couldNotCheck(
                  record.title,
                  `Could not reach ${record.machineLabel}: ${error.detail}`,
                ),
                true,
              ),
            ),
          );
        const worker = shell.threads.find(
          (t) => t.id === record.threadId && t.projectId === record.peerProjectId,
        );
        const workspace = shell.projects.find((p) => p.id === record.peerProjectId);
        if (!worker || !workspace)
          return yield* refuse(
            `${agent} is still yours, but ${record.machineLabel} does not list it right now. It may be archived, or its Project may be moving. Try again in a few minutes. If it stays missing, create a new agent.`,
          );
        if (worker.createdAt !== (record.peerCreatedAt ?? record.createdAt))
          return yield* refuse(
            `The thread on ${record.machineLabel} is no longer the ${agent} you created. Create a new agent for this work.`,
          );
        if (worker.archivedAt) return yield* archived;
        if (worker.pinnedAt || workspace.assistant?.coordinatorThreadId === worker.id)
          return yield* notOneOff;
        const halt = sessionHalt(worker);
        if (halt)
          return yield* opFailed(
            haltDetail(halt, record.title, record.machineLabel) + " Nothing was sent.",
            true,
          );
        if (assignment && (worker.hasPendingApprovals || worker.hasPendingUserInput))
          return yield* awaiting(record.title);
        // An answer to a settled worker, or to one that moved on to later work,
        // goes out as an ordinary message. Only the latest finished work has a
        // revision to continue.
        let ordinary = answer && worker.settledAt !== null;
        if (assignment && worker.settledAt !== null && !answer)
          return yield* settledAlready(record.title);
        const inform = observation && record.recoveredRequestId !== assignment;
        if (result && assignment) {
          if (!answer && !inform && !managerRecovered && record.recoveredRequestId !== assignment)
            return yield* nothingToResume(record.title);
          const prior = manager?.resultPlacements?.[result];
          if (
            !prior ||
            prior.threadId !== record.threadId ||
            prior.machineId !== record.machineId ||
            prior.peerProjectId !== record.peerProjectId ||
            prior.createdAt !== record.createdAt ||
            prior.peerCreatedAt !== worker.createdAt ||
            !worker.latestTurn
          )
            return yield* notLatest(record.title);
          const latest =
            !ordinary &&
            (yield* remote
              .verifyRevision(
                record,
                {
                  requestId: MessageId.make(assignment),
                  turnId: worker.latestTurn.turnId,
                  recipient: caller.id,
                  machineId: record.machineId,
                  projectId: worker.projectId,
                  peerCreatedAt: worker.createdAt,
                },
                true,
              )
              .pipe(Effect.mapError((error) => opFailed(error.detail, true))));
          if (!latest && !answer) return yield* notLatest(record.title);
          ordinary = !latest;
        }
        const delivery = {
          ...(target.assignmentContext && !answer && !inform
            ? { assignmentContext: target.assignmentContext }
            : {}),
          text: inform ? observationText() : target.message,
          sender: { id: caller.id, title: caller.title },
          replyTo: caller.id,
          replyPath: target.replyPath,
          runtimeMode: record.runtimeMode,
          receiptId: result ? attempt(result) : request.requestId,
          ...(result && worker.latestTurn && !ordinary
            ? { revisionOf: worker.latestTurn.turnId }
            : {}),
          managedOneOff: true,
        };
        const release = yield* claim(
          record.title,
          `cp-remote-send:${record.threadId}:${delivery.receiptId}`,
        );
        const { queued } = yield* remote.send(record, delivery).pipe(
          Effect.mapError((error) =>
            opFailed(error.detail, error.turnRefused === true || error.capacityDeferred === true),
          ),
          Effect.tapError(release),
        );
        return { threadId: target.threadId, threadTitle: shownTitle(record.title), queued };
      }
      if (!thread) return yield* notFound;
      const halt = sessionHalt(thread);
      if (halt)
        return yield* opFailed(haltDetail(halt, thread.title, null) + " Nothing was sent.", true);
      if (assignment && (thread.hasPendingApprovals || thread.hasPendingUserInput))
        return yield* awaiting(thread.title);
      if (assignment && thread.settledAt !== null && !answer)
        return yield* settledAlready(thread.title);
      const createdAt = DateTime.formatIso(yield* DateTime.now);
      const pending = Option.getOrNull(
        yield* turns.getPendingTurnStartByThreadId({ threadId: thread.id }),
      );
      const idle =
        isDeliveryIdle(thread.session, pending, createdAt) &&
        !thread.hasPendingApprovals &&
        !thread.hasPendingUserInput;
      const recovered =
        managerRecovered ||
        (assignment && !answer && (yield* recoveredDelivery(sql, thread.id, assignment)));
      const inform = observation && !recovered;
      if (assignment && !answer && !inform && !recovered)
        return yield* nothingToResume(thread.title);
      if (
        assignment &&
        ((result && manager?.resultPlacements?.[result]) ||
          // An answer is new content, so it can follow work the worker started since.
          (answer
            ? !(yield* reportedTurn(sql, caller.id, thread.id, assignment))
            : pending ||
              !idle ||
              !(yield* completedAssignment(sql, caller.id, thread, assignment))))
      )
        return yield* notLatest(thread.title);
      const queued = !!assignment || !idle;
      const continuation = result ? attempt(`cp-managed-send:resume:${result}`) : undefined;
      const id = queued
        ? agentSendId(thread.id, continuation ? `managed-v2:${continuation}` : request.requestId)
        : `agent-message:${thread.id}:${request.requestId}`;
      const message = {
        messageId: MessageId.make(id),
        text: inform ? observationText() : target.message,
        attachments: [],
        source: {
          kind: "agent" as const,
          threadId: caller.id,
          threadTitle: caller.title,
          replyPath: target.replyPath,
          ...(!answer && !inform
            ? {
                replyTo: caller.id,
                assignmentFollowUp: true as const,
                ...(target.assignmentContext
                  ? { assignmentContext: target.assignmentContext }
                  : {}),
              }
            : {}),
        },
      };
      const base = {
        commandId: CommandId.make(continuation ?? id),
        threadId: thread.id,
        createdAt,
      };
      const release = yield* claim(thread.title, id);
      const dispatch = engine
        .dispatch(
          queued
            ? { ...base, type: "thread.message.user.append", message }
            : {
                ...base,
                type: "thread.turn.start",
                message: { ...message, role: "user" },
                runtimeMode: thread.runtimeMode,
                interactionMode: thread.interactionMode,
              },
        )
        .pipe(
          Effect.mapError((error) =>
            opFailed(
              error.message,
              error._tag === "AgentCapacityDeferred" ||
                error._tag === "OrchestrationCommandInvariantError",
            ),
          ),
          Effect.tapError(release),
        );
      if (answer || inform) {
        yield* dispatch.pipe(
          Effect.provideService(PlacedManagerAuthority, {
            validate: authority.validate.pipe(
              Effect.map((validated) => ({ ...validated, answerCommand: base.commandId })),
            ),
          }),
        );
      } else yield* dispatch;
      return { threadId: thread.id, threadTitle: shownTitle(thread.title), queued };
    });
    // Each send reads the worker's state first, so sends to one worker go one after the other.
    // RemoteAgents takes the worker's own lock inside.
    const sendInTurn = (sent: Send) =>
      withRemoteAgentLock(`managed-send:${sent.threadId}`, send(sent));
    return runManagerOperation(handlers, input.operation, sendInTurn).pipe(
      Effect.provideService(PlacedManagerAuthority, authority),
      Effect.mapError((error) =>
        opFailed(error.message, "unsent" in error && error.unsent === true),
      ),
    );
  };
});

export const PlacedManagerRpcLive = Layer.effect(PlacedManagerRpc, makePlacedManagerRpc).pipe(
  Layer.provide(
    Layer.mergeAll(
      AgentLineage.layer,
      ProjectionTurnRepositoryLive,
      ProjectionThreadMessageRepositoryLive,
      ProjectionProjectRepositoryLive,
    ),
  ),
);

export const AgentCreateLockLive = Layer.effect(
  AgentCreateLock,
  Semaphore.make(1).pipe(Effect.map((lock) => ({ lock, active: new Set<string>() }))),
);
