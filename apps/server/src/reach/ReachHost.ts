/**
 * The called side of cross-server reach: runs one op from a linked server
 * against this server's own Projects, coordinators and Assistant. Ops act
 * only here and never call another server, so a call cannot loop. Agent
 * messages use held `cp-send:` appends; explicit user answers use version-checked
 * `cp-status:` appends with user provenance. The AgentCompletionReactor
 * starts held messages once their thread is idle. Fork-owned; see
 * docs/internals/assistant-cross-server-reach.md.
 *
 * @module ReachHost
 */
import { makeStatusCard } from "./statusCard.ts";
import { StatusHistoryInput, StatusMoveInput, StatusSubmitInput } from "@cp/contracts";
import {
  AssistantStatusActionInput,
  assistantAskMessageText,
  assistantAskSendSlot,
  CommandId,
  findGlobalAssistantProject,
  isStatusBoardVisible,
  MessageId,
  REACH_RESULT_ACTIVITY_KIND,
  reachSendSlot,
  ThreadId,
  type OrchestrationProjectShell,
  ProjectId,
  type ReachRemoteActor,
} from "@cp/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { agentPushId, agentSendId } from "../orchestration/agentProtocol.ts";
import { isDeliveryIdle } from "../orchestration/agentPushes.ts";
import { OrchestrationEngineService } from "../orchestration/Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { ProjectionProjectRepositoryLive } from "../persistence/Layers/ProjectionProjects.ts";
import { ProjectionThreadMessageRepositoryLive } from "../persistence/Layers/ProjectionThreadMessages.ts";
import { ProjectionTurnRepositoryLive } from "../persistence/Layers/ProjectionTurns.ts";
import { ProjectionProjectRepository } from "../persistence/Services/ProjectionProjects.ts";
import { ProjectionTurnRepository } from "../persistence/Services/ProjectionTurns.ts";
import {
  isReachableProject,
  overviewProjectsOf,
  overviewWorkspacesOf,
} from "../mcp/toolkits/assistant/handlers.ts";
import { makeScheduleCore, type ScheduleScope } from "../mcp/toolkits/agents/scheduleHandlers.ts";
import { makeStatusCore } from "../mcp/toolkits/agents/statusHandlers.ts";
import {
  ScheduleCreateInput,
  ScheduleDeleteInput,
  ScheduleTurnOnNotRequestedError,
  ScheduleUpdateInput,
  StatusSetInput,
  StatusListInput,
} from "../mcp/toolkits/agents/tools.ts";
import { RemoteAgentStore } from "../agentMachines/RemoteAgentStore.ts";
import { MemoryLedger } from "../memory/MemoryLedger.ts";
import { checkWorkerRoute, routePlacedPeer } from "./projectMoveAgentRoutes.ts";
import { makePlacedAgentPeerHost } from "./placedAgentPeers.ts";
import { Reach } from "./Reach.ts";
import { describeTaskState, pokeTaskAuthority } from "./taskAuthority.ts";
import { acceptOnce, reachInputHash, wasAccepted, wasSent } from "./reachSent.ts";
import { makeReachReceipts } from "./reachReceipts.ts";
import { linkSubjectHolder } from "../agentMachines/linkToken.ts";
import { assistantNoteText, remoteSenderTitle } from "./reachText.ts";
import { ProjectMoveStep } from "./projectMoveProtocol.ts";
import { ProjectCoordinatorMove } from "./ProjectCoordinatorMove.ts";
import { AssistantHome } from "./AssistantHome.ts";
import { statusAgentTitles } from "./statusAgentTitles.ts";
import { makeStatusUserAction } from "./statusUserAction.ts";
import { makeStatusAnswerHold, makeStatusQuestionReply } from "./statusQuestionReply.ts";
import {
  AttachmentChunkInput,
  LegacyAttachmentInput,
  LegacyPageInput,
  LegacyRemoveInput,
  HistoryPageInput,
  HistoryVerifyInput,
  ConfirmInput,
  ConfirmResult,
  opFailed,
  REACH_VERIFIED_OPS,
  AssistantBundle,
  HandoffInput,
  MoveIdInput,
  LinkBackInput,
  AskInput,
  AssistantNoteInput,
  opNotStarted,
  OutcomeInput,
  reachRepeat,
  ProjectToolInput,
  ResultsInput,
  TaskDeliverInput,
  ThreadFindInput,
  ThreadSendInput,
  StatusReplyInput,
  StatusHoldInput,
  type AskResult,
  type DescribeResult,
  type OverviewResult,
  type ReachCaller,
  type ReachRequest,
  type ReachResponse,
  type ResultsResult,
  type ThreadSendResult,
  MEMORY_SYNC_MAX_BYTES,
  MemorySyncInput,
  type MemorySyncResult,
} from "./reachProtocol.ts";

/** How the route authenticated the call: the subject of the presented token. */
export interface ReachAuth {
  readonly subject: string;
}

export interface ReachHostShape {
  readonly handle: (request: ReachRequest, auth?: ReachAuth) => Effect.Effect<ReachResponse>;
}

const ResultActivityRow = Schema.Struct({
  activityId: Schema.String,
  payload: Schema.fromJsonString(Schema.Struct({ text: Schema.String })),
});
// Callers send plain strings and an id must match exactly. The id schemas accept outer spaces
// and trim them on the way into SQL, so " acme" would otherwise find "acme".
// Titles are the other difference: the full list trims them, the smaller reads do not.
const canBeId = (value: string) => value !== "" && value === value.trim();
const decodeResultActivityRow = Schema.decodeOption(ResultActivityRow);

export const make = Effect.gen(function* () {
  const engine = yield* OrchestrationEngineService;
  const snapshots = yield* ProjectionSnapshotQuery;
  const projects = yield* ProjectionProjectRepository;
  const turns = yield* ProjectionTurnRepository;
  const card = yield* makeStatusCard;
  const statusAction = yield* makeStatusUserAction;
  const holdAnswer = yield* makeStatusAnswerHold;
  const statusQuestionReply = yield* makeStatusQuestionReply;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const sql = yield* SqlClient.SqlClient;
  const statusCore = yield* makeStatusCore;
  const home = yield* AssistantHome;
  const move = yield* ProjectCoordinatorMove;
  const reach = yield* Reach;
  const settings = yield* ServerSettingsService;
  const remoteStore = Option.getOrUndefined(yield* Effect.serviceOption(RemoteAgentStore));
  const memoryLedger = Option.getOrUndefined(yield* Effect.serviceOption(MemoryLedger));
  const placedPeers = yield* makePlacedAgentPeerHost;
  const scheduleCore = yield* makeScheduleCore;
  const receipts = makeReachReceipts(sql, (callerId, requestId) =>
    (reach.unsettledSends ?? Effect.succeed([])).pipe(
      Effect.map((sends) =>
        sends.some(({ relay }) => relay?.callerId === callerId && relay.requestId === requestId),
      ),
    ),
  );

  const nowIso = DateTime.now.pipe(Effect.map(DateTime.formatIso));
  const readFailed = () => opFailed("Could not read this machine's Projects.");

  /**
   * This machine's own Assistant Project, if it runs one. Reads the stored rows, because
   * Project shells also load the linked agents, which the marker does not need.
   */
  const ownAssistant = projects.listAll().pipe(
    Effect.mapError(readFailed),
    Effect.map((rows) => findGlobalAssistantProject(rows.filter((row) => row.deletedAt === null))),
  );

  const decode =
    <A, I>(schema: Schema.Codec<A, I>) =>
    (input: unknown) =>
      Schema.decodeUnknownEffect(schema)(input).pipe(
        Effect.mapError(() => opFailed("The request was not understood. Update both machines.")),
      );

  const remoteActorOf = (caller: ReachCaller): ReachRemoteActor => ({
    environmentId: caller.environmentId,
    label: caller.label,
    threadId: ThreadId.make(caller.threadId),
  });

  /** A live, marked, non-global Project here, or an error naming it. */
  const requireProject = (projectId: string) =>
    (canBeId(projectId)
      ? snapshots.getProjectShellById(ProjectId.make(projectId)).pipe(Effect.mapError(readFailed))
      : Effect.succeedNone
    ).pipe(
      Effect.flatMap((found) => {
        const project = Option.getOrUndefined(found);
        return project !== undefined && project.id === projectId && isReachableProject(project)
          ? Effect.succeed(
              project as OrchestrationProjectShell & {
                assistant: NonNullable<OrchestrationProjectShell["assistant"]>;
              },
            )
          : Effect.fail(opFailed(`'${projectId}' is not a Project on this machine.`));
      }),
    );

  /** Appends a held message; the reactor starts it now if the thread is idle. */
  const hold = (input: {
    readonly threadId: ThreadId;
    readonly messageId: string;
    readonly text: string;
    readonly caller: ReachCaller;
    readonly replyTo?: string;
    readonly replyPath?: ReadonlyArray<ThreadId>;
  }) =>
    Effect.gen(function* () {
      const createdAt = yield* nowIso;
      const thread = Option.getOrUndefined(
        yield* snapshots
          .getThreadShellById(input.threadId)
          .pipe(Effect.mapError(() => opFailed("Could not read the thread."))),
      );
      if (thread === undefined || thread.archivedAt != null) {
        return yield* opFailed(`There is no live thread '${input.threadId}' on this machine.`);
      }
      const pending = yield* turns
        .getPendingTurnStartByThreadId({ threadId: thread.id })
        .pipe(Effect.orElseSucceed(() => Option.none()));
      const idle = isDeliveryIdle(thread.session, Option.getOrNull(pending), createdAt);
      yield* engine
        .dispatch({
          type: "thread.message.user.append",
          commandId: CommandId.make(input.messageId),
          threadId: thread.id,
          message: {
            messageId: MessageId.make(input.messageId),
            text: input.text,
            attachments: [],
            source: {
              kind: "agent",
              threadId: ThreadId.make(input.caller.threadId),
              threadTitle: remoteSenderTitle(input.caller),
              ...(input.replyPath ? { replyPath: input.replyPath } : {}),
              ...(input.replyTo !== undefined ? { replyTo: ThreadId.make(input.replyTo) } : {}),
            },
          },
          createdAt,
        })
        .pipe(Effect.mapError((error) => opFailed(`Not sent: ${String(error.message ?? error)}`)));
      return {
        threadId: thread.id as string,
        threadTitle: thread.title,
        queued: !idle,
      } satisfies ThreadSendResult;
    });

  const describe = Effect.gen(function* () {
    const descriptor = yield* environment.getDescriptor;
    const assistant = yield* ownAssistant;
    const tasks = describeTaskState(DateTime.toEpochMillis(yield* DateTime.now));
    return {
      environmentId: descriptor.environmentId,
      label: descriptor.label,
      ...(tasks === undefined ? {} : { tasks }),
      linked: (yield* reach.machines).map((machine) => machine.id),
      assistant:
        assistant?.assistant == null
          ? null
          : {
              threadId: assistant.assistant.coordinatorThreadId,
              projectId: assistant.projectId,
              createdAt: assistant.createdAt,
            },
    } satisfies DescribeResult;
  });

  const overview = Effect.gen(function* () {
    // The Projects, unsettled threads and sequence come from one transaction. Settled threads
    // only matter when a Project names them, so those are read after it: they can be newer than
    // the sequence, never older. A board can name many settled agents and shows only their
    // titles, so one query fetches those. Only a coordinator needs its whole thread.
    const snapshot = yield* snapshots
      .getShellSnapshot({ unsettledOnly: true })
      .pipe(Effect.mapError(readFailed));
    const reachable = snapshot.projects.filter(isReachableProject);
    const listed = new Set(snapshot.threads.map((thread) => thread.id));
    const unlisted = (ids: ReadonlyArray<ThreadId>) =>
      [...new Set(ids)].filter((threadId) => !listed.has(threadId));
    const coordinators = yield* Effect.forEach(
      unlisted(reachable.map(({ assistant }) => assistant!.coordinatorThreadId)),
      (threadId) => snapshots.getThreadShellById(threadId).pipe(Effect.mapError(readFailed)),
    );
    const agents = unlisted(
      reachable.flatMap(({ assistant }) =>
        (assistant!.statuses ?? [])
          .filter(isStatusBoardVisible)
          .flatMap((status) => status.agents ?? []),
      ),
    );
    const agentRows =
      agents.length === 0
        ? []
        : yield* sql<{ id: ThreadId; projectId: ProjectId; title: string }>`
            SELECT thread_id AS "id", project_id AS "projectId", title
            FROM projection_threads
            WHERE deleted_at IS NULL AND archived_at IS NULL AND ${sql.in("thread_id", agents)}
          `.pipe(Effect.mapError(readFailed));
    const titled = new Map(
      [...snapshot.threads, ...agentRows].map(({ id, projectId, title }) => [
        id,
        { projectId, title: title.trim() },
      ]),
    );
    return {
      snapshotSequence: snapshot.snapshotSequence,
      projects: overviewProjectsOf({
        ...snapshot,
        threads: [...snapshot.threads, ...coordinators.flatMap(Option.toArray)],
      }).map((project) => ({
        ...project,
        agentTitles: statusAgentTitles(project.projectId, project.statuses, titled),
      })),
      workspaces: overviewWorkspacesOf(snapshot),
    } satisfies OverviewResult;
  });

  const ask = (request: ReachRequest) =>
    Effect.gen(function* () {
      const input = yield* decode(AskInput)(request.input);
      const project = yield* requireProject(input.projectId);
      const coordinatorId = project.assistant.coordinatorThreadId;
      const coordinator = yield* snapshots
        .getThreadRuntimeContext(coordinatorId)
        .pipe(Effect.mapError(readFailed));
      if (Option.isNone(coordinator)) {
        return yield* opFailed("Its coordinator thread is gone.");
      }
      // `ask:<askId>:` lets the Assistant's ask card match the answer;
      // `reach:` makes the reactor keep the answer for the asking server.
      const messageId = agentSendId(
        coordinatorId,
        assistantAskSendSlot(input.askId, reachSendSlot(request.requestId)),
      );
      const sent = yield* hold({
        threadId: coordinatorId,
        messageId,
        text: assistantAskMessageText(input.question),
        caller: request.caller,
        replyTo: request.caller.threadId,
      });
      return {
        projectId: project.id,
        title: project.title.trim(),
        coordinatorThreadId: coordinatorId,
        messageId,
        startedNow: !sent.queued,
      } satisfies AskResult;
    });

  const results = (request: ReachRequest) =>
    Effect.gen(function* () {
      const input = yield* decode(ResultsInput)(request.input);
      if (input.requests.length === 0) return { results: [], lost: [] } satisfies ResultsResult;
      const ids = input.requests.map((entry) => agentPushId(entry.threadId, entry.messageId));
      const rows = yield* sql<{ activityId: string; payload: string }>`
        SELECT activity_id AS "activityId", payload_json AS "payload"
        FROM projection_thread_activities
        WHERE kind = ${REACH_RESULT_ACTIVITY_KIND} AND ${sql.in("activity_id", ids)}
      `.pipe(Effect.mapError(() => opFailed("Could not read the answers.")));
      const decoded = new Map<string, string>();
      for (const row of rows) {
        const parsed = decodeResultActivityRow(row);
        if (Option.isSome(parsed)) decoded.set(parsed.value.activityId, parsed.value.payload.text);
      }
      // After the answers: a thread that goes away in between is reported lost, as before.
      const titles = new Map<string, string>();
      for (const threadId of new Set(input.requests.map((entry) => entry.threadId))) {
        if (!canBeId(threadId)) continue;
        const thread = yield* snapshots
          .getThreadRuntimeContext(ThreadId.make(threadId))
          .pipe(Effect.mapError(readFailed));
        if (Option.isSome(thread) && thread.value.id === threadId)
          titles.set(threadId, thread.value.title.trim());
      }
      const out: Array<ResultsResult["results"][number]> = [];
      const lost: Array<ResultsResult["lost"][number]> = [];
      for (const entry of input.requests) {
        const text = decoded.get(agentPushId(entry.threadId, entry.messageId));
        const title = titles.get(entry.threadId);
        if (text !== undefined) {
          out.push({ ...entry, threadTitle: title ?? "Coordinator", text });
        } else if (title === undefined) {
          lost.push(entry);
        }
      }
      return { results: out, lost } satisfies ResultsResult;
    });

  const statusList = (request: ReachRequest) =>
    Effect.gen(function* () {
      const input = yield* decode(
        Schema.Struct({ ...StatusListInput.fields, projectId: Schema.String }),
      )(request.input);
      const project = yield* requireProject(input.projectId);
      return yield* statusCore.list(project.id, input);
    });

  const statusSet = (request: ReachRequest) =>
    Effect.gen(function* () {
      const input = yield* decode(
        Schema.Struct({ projectId: Schema.String, input: StatusSetInput, note: Schema.Boolean }),
      )(request.input);
      const project = yield* requireProject(input.projectId);
      return yield* statusCore.set(
        {
          actorThreadId: ThreadId.make(request.caller.threadId),
          projectId: project.id,
          note: input.note
            ? {
                coordinatorThreadId: project.assistant.coordinatorThreadId,
                assistantTitle: remoteSenderTitle({ ...request.caller, threadTitle: "Assistant" }),
              }
            : null,
          remoteActor: remoteActorOf(request.caller),
        },
        { ...input.input, projectId: undefined },
        `reach:${request.requestId}`,
      );
    });

  const threadFind = (request: ReachRequest) =>
    Effect.gen(function* () {
      const input = yield* decode(ThreadFindInput)(request.input);
      const ref = input.ref.trim();
      if (ref) {
        const exact = yield* snapshots
          .getThreadShellById(ThreadId.make(ref))
          .pipe(Effect.mapError(() => opFailed("Could not read the requested thread.")));
        if (Option.isSome(exact) && exact.value.archivedAt == null)
          return { matches: [{ threadId: exact.value.id, title: exact.value.title }] };
      }
      // "Assistant" names the user's Assistant here, whatever its thread is titled.
      if (ref.localeCompare("Assistant", undefined, { sensitivity: "accent" }) === 0) {
        const assistant = (yield* ownAssistant)?.assistant;
        const thread =
          assistant == null
            ? Option.none()
            : yield* snapshots
                .getThreadRuntimeContext(assistant.coordinatorThreadId)
                .pipe(Effect.mapError(readFailed));
        if (Option.isSome(thread)) {
          return { matches: [{ threadId: thread.value.id, title: thread.value.title.trim() }] };
        }
      }
      // A title can belong to any Project, so this reads every unsettled thread.
      const snapshot = yield* snapshots
        .getShellSnapshot({ unsettledOnly: true })
        .pipe(Effect.mapError(readFailed));
      return {
        matches: snapshot.threads
          .filter(
            (thread) => thread.title.localeCompare(ref, undefined, { sensitivity: "accent" }) === 0,
          )
          .map((thread) => ({ threadId: thread.id, title: thread.title })),
      };
    });

  const threadSend = (request: ReachRequest) =>
    Effect.gen(function* () {
      const input = yield* decode(ThreadSendInput)(request.input);
      if (input.replyPath && input.replyPath.at(-1) !== request.caller.threadId) {
        return yield* opFailed("The reply path does not match its sender.");
      }
      const threadId = ThreadId.make(input.threadId);
      return yield* hold({
        threadId,
        messageId: agentSendId(threadId, `remote:${request.requestId}`),
        ...(input.replyPath ? { replyPath: input.replyPath } : {}),
        text: input.message,
        caller: request.caller,
      });
    });

  const assistantNote = (request: ReachRequest) =>
    Effect.gen(function* () {
      const input = yield* decode(AssistantNoteInput)(request.input);
      const assistant = (yield* ownAssistant)?.assistant;
      if (assistant == null) return yield* opFailed("This machine has no Assistant.");
      const from =
        input.projectTitle === null
          ? remoteSenderTitle(request.caller)
          : `The ${input.projectTitle} coordinator (on ${request.caller.label})`;
      return yield* hold({
        threadId: assistant.coordinatorThreadId,
        messageId: agentSendId(assistant.coordinatorThreadId, `remote:${request.requestId}`),
        text: assistantNoteText({ kind: input.kind, text: input.text, from }),
        caller: request.caller,
      });
    });

  const taskDeliver = (request: ReachRequest) =>
    Effect.gen(function* () {
      const input = yield* decode(TaskDeliverInput)(request.input);
      const threadId = ThreadId.make(input.threadId);
      return yield* hold({
        threadId,
        messageId: agentSendId(threadId, `task-handoff:remote:${request.requestId}`),
        text: `${input.text}\n\nThese tasks are on the user's task list on ${request.caller.label}; with Task Sync on they are on this machine's list too. When you are done, tell the Assistant with cp_thread_send (threadTitle "Assistant").`,
        caller: request.caller,
      });
    });

  /** The Assistant on the calling server acts on a Project here. */
  const scheduleScope = (request: ReachRequest) =>
    Effect.gen(function* () {
      const input = yield* decode(ProjectToolInput)(request.input);
      const project = yield* requireProject(input.projectId);
      const scope: ScheduleScope = {
        project,
        actorThreadId: ThreadId.make(request.caller.threadId),
        remoteActor: remoteActorOf(request.caller),
        // The calling server checked the Assistant's own turn and says so here.
        requireUserTurn:
          input.userTurn === true
            ? Effect.void
            : Effect.fail(new ScheduleTurnOnNotRequestedError()),
      };
      return { scope, input: input.input };
    });

  const peerOf = (request: ReachRequest) => ({
    environmentId: request.caller.environmentId,
    label: request.caller.label,
  });

  /** A linked machine's Memory Ledger in, this one's back out. */
  const memorySync = (request: ReachRequest) =>
    Effect.gen(function* () {
      if (memoryLedger === undefined) return yield* opFailed("This machine has no Memory Ledger.");
      const input = yield* decode(MemorySyncInput)(request.input);
      const bundle = Buffer.from(input.bundle, "base64");
      if (bundle.byteLength === 0 || bundle.byteLength > MEMORY_SYNC_MAX_BYTES) {
        return yield* opFailed("Memory Ledger bundle is empty or too large.");
      }
      const merged = yield* memoryLedger
        .mergeBundle(bundle, request.caller.label)
        .pipe(Effect.mapError((error) => opFailed(`Memory Ledger merge failed: ${error.detail}`)));
      const own = yield* memoryLedger.createBundle.pipe(
        Effect.mapError((error) => opFailed(`Memory Ledger bundle failed: ${error.detail}`)),
      );
      return { bundle: own.toString("base64"), commit: merged.commit } satisfies MemorySyncResult;
    });

  const run = (request: ReachRequest): Effect.Effect<unknown, Error> => {
    switch (request.op) {
      case "memory.sync":
        return memorySync(request);
      case "project.moveStep":
        return decode(ProjectMoveStep)(request.input).pipe(
          Effect.flatMap((input) => move.step(request.caller.environmentId, input)),
        );
      case "agent.bindReturn":
      case "agent.routeCheck":
        return checkWorkerRoute(reach, snapshots, request, sql);
      case "agent.peers":
      case "agent.movedPeers":
      case "agent.peerRelay":
        return routePlacedPeer(sql, reach, placedPeers, request, remoteStore?.listForMove);
      case "describe":
        return describe;
      case "authority.poke":
        // A linked machine's Task Sync account or Assistant changed: look again
        // now instead of at the next 5-minute refresh. Read-only, rate limited.
        return pokeTaskAuthority.pipe(Effect.as({ ok: true }));
      case "confirm":
        return decode(ConfirmInput)(request.input).pipe(
          Effect.flatMap((input) =>
            DateTime.now.pipe(
              Effect.map((now) => ({
                // Bound to this caller as the receiver: a confirmation for another machine says no.
                sent:
                  input.receiver === request.caller.environmentId &&
                  wasSent(input, DateTime.toEpochMillis(now)),
              })),
            ),
          ),
        );
      case "outcome":
        return decode(OutcomeInput)(request.input).pipe(
          Effect.flatMap((input) =>
            receipts
              .outcome(request.caller.environmentId, input)
              .pipe(Effect.mapError(() => opFailed("Could not read what became of the request."))),
          ),
        );
      case "overview":
        return overview;
      case "ask":
        return ask(request);
      case "results":
        return results(request);
      case "status.list":
        return statusList(request);
      case "status.set": // Older callers get the same ownership check.
      case "status.setNonDecision":
        return statusSet(request);
      case "thread.find":
        return threadFind(request);
      case "status.history":
      case "status.move":
      case "status.submit":
      case "status.action":
      case "status.hold":
      case "status.reply":
        return Effect.gen(function* () {
          const assistant = yield* reach.findAssistant;
          if (
            (yield* ownAssistant) !== undefined ||
            Option.isNone(assistant) ||
            assistant.value.machineId !== request.caller.environmentId
          ) {
            return yield* opFailed(
              "Only the machine running the Assistant may send a user answer.",
            );
          }
          if (request.op === "status.history")
            return yield* card.history(yield* decode(StatusHistoryInput)(request.input));
          if (request.op === "status.move")
            return yield* card.move(yield* decode(StatusMoveInput)(request.input));
          if (request.op === "status.submit")
            return yield* card.submit(yield* decode(StatusSubmitInput)(request.input), {
              kind: "remote-user",
              environmentId: assistant.value.machineId,
              label: assistant.value.machineLabel,
              threadId: ThreadId.make(assistant.value.threadId),
            });
          if (request.op === "status.hold")
            return yield* holdAnswer(yield* decode(StatusHoldInput)(request.input));
          if (request.op === "status.action")
            return yield* statusAction(yield* decode(AssistantStatusActionInput)(request.input));
          const input = yield* decode(StatusReplyInput)(request.input);
          return yield* statusQuestionReply(input, {
            kind: "remote-user",
            environmentId: assistant.value.machineId,
            label: assistant.value.machineLabel,
            threadId: ThreadId.make(assistant.value.threadId),
          });
        });
      case "thread.send":
        return threadSend(request);
      case "assistant.note":
        return assistantNote(request);
      case "task.deliver":
        return taskDeliver(request);
      case "assistant.adopt":
        return decode(AssistantBundle)(request.input).pipe(
          Effect.flatMap((bundle) => home.adopt(bundle, peerOf(request))),
        );
      case "assistant.commit":
        return decode(MoveIdInput)(request.input).pipe(
          Effect.flatMap((input) => home.commit(input.moveId, peerOf(request))),
        );
      case "assistant.abort":
        return decode(MoveIdInput)(request.input).pipe(
          Effect.flatMap((input) => home.abort(input.moveId, peerOf(request))),
        );
      case "assistant.legacy.list":
        return home.legacyList(peerOf(request));
      case "assistant.legacy.page":
        return decode(LegacyPageInput)(request.input).pipe(
          Effect.flatMap((input) => home.legacyPage(input, peerOf(request))),
        );
      case "assistant.legacy.attachment":
        return decode(LegacyAttachmentInput)(request.input).pipe(
          Effect.flatMap((input) => home.legacyAttachment(input, peerOf(request))),
        );
      case "assistant.legacy.remove":
        return decode(LegacyRemoveInput)(request.input).pipe(
          Effect.flatMap((input) => home.legacyRemove(input, peerOf(request))),
        );
      case "assistant.history":
        return decode(HistoryPageInput)(request.input).pipe(
          Effect.flatMap((input) => home.historyPage(input, peerOf(request))),
        );
      case "assistant.attachment":
        return decode(AttachmentChunkInput)(request.input).pipe(
          Effect.flatMap((input) => home.attachmentChunk(input, peerOf(request))),
        );
      case "assistant.verify":
        return decode(HistoryVerifyInput)(request.input).pipe(
          Effect.flatMap((input) => home.verifyHistory(input, peerOf(request))),
        );
      case "assistant.moveStatus":
        return decode(MoveIdInput)(request.input).pipe(
          Effect.flatMap((input) => home.moveStatus(input.moveId)),
        );
      case "assistant.handoff":
        return decode(HandoffInput)(request.input).pipe(
          Effect.flatMap((input): Effect.Effect<void, Error> =>
            input.to === request.caller.environmentId
              ? home.handoff(input.to)
              : Effect.fail(
                  opFailed("A machine can only ask for the Assistant to move to itself."),
                ),
          ),
          Effect.as({ moved: true }),
        );
      case "assistant.yield":
        return home.yieldTo(peerOf(request));
      case "link.back":
        return decode(LinkBackInput)(request.input).pipe(
          Effect.flatMap((input) =>
            home.redeemLinkBack(input.pairingUrl, peerOf(request), verifyCaller(request)),
          ),
        );
      case "schedule.list":
        return scheduleScope(request).pipe(Effect.flatMap(({ scope }) => scheduleCore.list(scope)));
      case "schedule.create":
        return scheduleScope(request).pipe(
          Effect.flatMap(({ scope, input }) =>
            decode(ScheduleCreateInput)(input).pipe(
              Effect.flatMap((parsed) => scheduleCore.create(scope, parsed)),
            ),
          ),
        );
      case "schedule.update":
        return scheduleScope(request).pipe(
          Effect.flatMap(({ scope, input }) =>
            decode(ScheduleUpdateInput)(input).pipe(
              Effect.flatMap((parsed) => scheduleCore.update(scope, parsed)),
            ),
          ),
        );
      case "schedule.delete":
        return scheduleScope(request).pipe(
          Effect.flatMap(({ scope, input }) =>
            decode(ScheduleDeleteInput)(input).pipe(
              Effect.flatMap((parsed) => scheduleCore.delete(scope, parsed)),
            ),
          ),
        );
    }
  };

  /**
   * The body only claims who is calling. Before a write, ask that machine over
   * this server's own link (its identity pinned by descriptor) whether it sent
   * this request; only a machine linked both ways can be confirmed.
   */
  const verifyCaller = (request: ReachRequest) =>
    Effect.gen(function* () {
      const machine = (yield* reach.machines).find(
        (entry) => entry.id === request.caller.environmentId,
      );
      if (machine === undefined) {
        return yield* opFailed(
          `This machine has not linked ${request.caller.label} back, so it cannot confirm who is asking. On ${request.caller.label}, use Settings, Connections, Agent machines, Add machine with "Let that machine reach this one too" on, or "Let this machine reach ${request.caller.label}" on its row.`,
          true,
        );
      }
      // A recorded message may be asked for again: it runs once, and a repeat gets its outcome.
      const recorded = isRecorded(request);
      if (
        !recorded &&
        wasAccepted(machine.id, request.requestId, DateTime.toEpochMillis(yield* DateTime.now))
      ) {
        return yield* opFailed("This request was already used.");
      }
      const answer = yield* reach
        .call(
          machine,
          "confirm",
          {
            requestId: request.requestId,
            op: request.op,
            inputHash: reachInputHash(request.input),
            receiver: yield* environment.getEnvironmentId,
          },
          { threadId: "", threadTitle: "" },
          ConfirmResult,
          { fresh: true },
        )
        .pipe(
          Effect.mapError((error) =>
            opNotStarted(
              `Could not confirm with ${machine.label} that it sent this request, so nothing was sent or done: ${error.detail}`,
            ),
          ),
        );
      if (!answer.sent) {
        return yield* opFailed(
          `${machine.label} did not send this request, so nothing was done.`,
          true,
        );
      }
      if (recorded) return;
      // Spent only once confirmed: a link back that relinks first confirms again over the new link.
      const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
      if (!acceptOnce(machine.id, request.requestId, nowMs)) {
        return yield* opFailed("This request was already used.");
      }
    });

  const handle = (request: ReachRequest, auth?: ReachAuth): Effect.Effect<ReachResponse> =>
    Effect.gen(function* () {
      const self = yield* environment.getEnvironmentId;
      if (request.caller.environmentId === self) {
        return { ok: false as const, error: "A machine cannot reach itself." };
      }
      // A token tagged for one machine speaks only for that machine.
      const holder = auth === undefined ? null : linkSubjectHolder(auth.subject);
      if (holder !== null && holder !== request.caller.environmentId) {
        return { ok: false as const, error: "This link belongs to another machine." };
      }
      // Linking back trusts the pairing link the caller names, so only a token this machine
      // tagged for the caller may ask: a holder of another token cannot claim another id.
      if (request.op === "link.back" && holder === null) {
        return {
          ok: false as const,
          error:
            "Link back needs a link token tagged for the machine asking. Update that machine and wait for its link to renew, then try again.",
        };
      }
      // A machine this one linked is called what the user named it here.
      const linkedLabel = yield* settings.getSettings.pipe(
        Effect.map(
          (current) => current.agentPlacement.machines[request.caller.environmentId]?.label,
        ),
        Effect.orElseSucceed(() => undefined),
      );
      const named =
        linkedLabel === undefined
          ? request
          : { ...request, caller: { ...request.caller, label: linkedLabel } };
      const verified = REACH_VERIFIED_OPS.has(request.op) ? verifyCaller(named) : Effect.void;
      const answer = answerOf(request.op, run(named));
      return yield* answerOf(request.op, verified).pipe(
        Effect.flatMap((allowed) =>
          !allowed.ok
            ? Effect.succeed(allowed)
            : isRecorded(request)
              ? receipts.once(request, answer)
              : answer,
        ),
      );
    });

  return { handle } satisfies ReachHostShape;
});

const isRecorded = (request: ReachRequest) => {
  const repeat = reachRepeat(request.op, request.input);
  return repeat === "message" || repeat === "once";
};

const answerOf = (
  op: ReachRequest["op"],
  effect: Effect.Effect<unknown, Error>,
): Effect.Effect<ReachResponse> =>
  effect.pipe(
    Effect.map((result) => ({ ok: true as const, result })),
    Effect.catch((error) =>
      Effect.succeed({
        ok: false as const,
        error:
          error.message.length > 0 ? error.message : "The operation failed on the linked machine.",
        ...("unsent" in error && error.unsent === true ? { unsent: true as const } : {}),
        ...("retry" in error && error.retry === true ? { retry: true as const } : {}),
        // An error nobody described may have come after the message was handed over.
        ...(error.message.length === 0 || ("uncertain" in error && error.uncertain === true)
          ? { uncertain: true as const }
          : {}),
        ...("open" in error && error.open === true ? { open: true as const } : {}),
      }),
    ),
    Effect.catchDefect((defect) =>
      Effect.logWarning("reach op failed", { op, defect: String(defect) }).pipe(
        Effect.as({
          ok: false as const,
          error: "The operation failed on the linked machine, and it is unknown how far it got.",
          uncertain: true as const,
        }),
      ),
    ),
  );

/** The repositories the host reads, which the server's layer does not expose. */
export const ReachHostDependencies = Layer.mergeAll(
  ProjectionTurnRepositoryLive,
  ProjectionThreadMessageRepositoryLive,
  ProjectionProjectRepositoryLive,
);
