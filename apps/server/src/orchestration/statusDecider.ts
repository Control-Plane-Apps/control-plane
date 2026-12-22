/**
 * Project Status board invariants for the decider. Fork-owned and pure, so
 * each decider.ts hunk stays a single call.
 *
 * Agents write one record per command, so a write built from
 * a stale read never touches another workstream. Every write stamps
 * `updatedAt`, which is what the UI ages and marks stale. A decision's
 * `openedAt` restamps when its question, recommendation or deadline changes,
 * which drops the user's opt-in, and its deadline is handled at most once per
 * version. Only the user's own client command arms auto-accept.
 */
import {
  PROJECT_STATUS_AGENTS_MAX,
  PROJECT_STATUS_ANSWER_MAX,
  PROJECT_STATUS_DETAIL_MAX,
  PROJECT_STATUS_LINE_MAX,
  PROJECT_STATUS_QUESTION_MAX,
  PROJECT_STATUS_SUMMARY_MAX,
  PROJECT_STATUS_TITLE_MAX,
  PROJECT_STATUS_WHY_MAX,
  agentManagerRole,
  isAssistantChannel,
  type OrchestrationCommand,
  type OrchestrationReadModel,
  type OrchestrationThread,
  type OrchestrationMessageSource,
  type ProjectAssistant,
  type RemoteAgentRecord,
  type ProjectStatus,
  type ProjectStatusClosedAs,
  type ProjectStatusDecision,
  type ProjectStatusUpdate,
  isAutoAcceptArmed,
  isStatusNeedingUser,
  isStatusBoardVisible,
  withStatusKind,
  statusKindOf,
  statusKindSince,
  isStatusMessageId,
  statusQuestionMessageId,
  statusLineMessageId,
  statusStateForKind,
  parseStatusReply,
  isStatusRecommendationBody,
  type ThreadId,
  type MessageId,
} from "@cp/contracts";
import type * as Crypto from "effect/Crypto";
import * as Effect from "effect/Effect";
import * as DateTime from "effect/DateTime";
import type * as PlatformError from "effect/PlatformError";

import { OrchestrationCommandInvariantError } from "./Errors.ts";
import { withEventBase, type PlannedOrchestrationEvent } from "./eventBase.ts";

type StatusSetCommand = Extract<OrchestrationCommand, { type: "project.status.set" }>;
type StatusDeadlineCommand = Extract<OrchestrationCommand, { type: "project.status.deadline" }>;
type StatusAutomateCommand = Extract<OrchestrationCommand, { type: "project.status.automate" }>;
type StatusActionCommand = Extract<OrchestrationCommand, { type: "project.status.action" }>;
type StatusDismissCommand = Extract<
  OrchestrationCommand,
  { type: "project.status.dismiss" | "project.status.close" }
>;
type UpsertChange = Extract<StatusSetCommand["change"], { kind: "upsert" }>;

export function invariant(commandType: string, detail: string) {
  return new OrchestrationCommandInvariantError({ commandType, detail });
}

function tooLong(label: string, value: string | undefined, max: number): string | null {
  return value !== undefined && value.length > max
    ? `${label} is at most ${max} characters.`
    : null;
}

/** Empty or whitespace-only clears an optional text field. */
function optionalText(value: string | undefined, stored: string | undefined): string | undefined {
  if (value === undefined) return stored;
  const trimmed = value.trim();
  return trimmed.length === 0 ? undefined : trimmed;
}

export function validStatusUpdate(text: string): boolean {
  return (
    text.trim().length > 0 &&
    text.length <= PROJECT_STATUS_DETAIL_MAX &&
    [...new Intl.Segmenter("en", { granularity: "sentence" }).segment(text)].length <= 2
  );
}

function hasDecisionFields(change: UpsertChange): boolean {
  return (
    change.questions !== undefined ||
    change.rank !== undefined ||
    change.blocking !== undefined ||
    change.question !== undefined ||
    change.recommendation !== undefined ||
    change.answer !== undefined ||
    change.secondAnswer !== undefined ||
    change.deadline !== undefined ||
    change.why !== undefined
  );
}

function nextDecision(
  change: UpsertChange,
  stored: ProjectStatusDecision | undefined,
  now: string,
  versionFloor: string | undefined,
): { readonly decision: ProjectStatusDecision | undefined } | string {
  // An empty "why" only clears; it never opens or reshapes a decision.
  const setsWhy = change.why !== undefined && change.why.trim().length > 0;
  const touchesDecision =
    change.rank !== undefined ||
    change.blocking !== undefined ||
    change.question !== undefined ||
    change.recommendation !== undefined ||
    change.answer !== undefined ||
    change.secondAnswer !== undefined ||
    setsWhy ||
    change.deadline !== undefined;
  if (change.clearDecision === true) {
    return touchesDecision
      ? "Pass clearDecision alone, or a new question without clearDecision."
      : { decision: undefined };
  }
  if (!touchesDecision) {
    if (stored === undefined || change.why === undefined) return { decision: stored };
    const { why: _cleared, ...rest } = stored;
    return { decision: rest };
  }

  const question = change.question ?? stored?.question;
  const recommendation = change.recommendation ?? stored?.recommendation;
  if (question === undefined || recommendation === undefined) {
    return "A decision needs both a question and your recommendation.";
  }
  const deadline =
    change.deadline === undefined ? stored?.deadline : (change.deadline ?? undefined);
  if (deadline !== undefined) {
    const at = Date.parse(deadline);
    if (Number.isNaN(at)) return `Deadline '${deadline}' is not an ISO date-time.`;
    if (deadline !== stored?.deadline && at <= Date.parse(now)) {
      return "The deadline must be in the future.";
    }
  }
  // A label belongs to the recommendation it names: a new question or
  // recommendation needs its own, so the button never says one thing and
  // sends another.
  const reworded =
    (change.question !== undefined && change.question !== stored?.question) ||
    (change.recommendation !== undefined && change.recommendation !== stored?.recommendation);
  const blocking = change.blocking ?? (!reworded && stored?.blocking);
  const secondAnswer = optionalText(
    change.secondAnswer,
    reworded ? undefined : stored?.secondAnswer,
  );
  const answer = change.answer ?? (reworded ? undefined : stored?.answer);
  // The why explains one recommendation; a reworded decision needs its own.
  const why = optionalText(change.why, reworded ? undefined : stored?.why);
  // The user opted in to a specific recommendation by a specific time; any
  // change to what they saw makes it a new decision. The "why" explains the
  // recommendation without changing it, so it keeps the version.
  if (
    stored !== undefined &&
    stored.question === question &&
    stored.recommendation === recommendation &&
    stored.answer === answer &&
    stored.secondAnswer === secondAnswer &&
    stored.deadline === deadline
  ) {
    const { why: _why, blocking: _blocking, ...rest } = stored;
    return {
      decision: {
        ...rest,
        ...(change.rank ? { rank: change.rank } : {}),
        ...(blocking ? { blocking } : {}),
        ...(why !== undefined ? { why } : {}),
      },
    };
  }
  // Every new version carries a short answer label for its button; records
  // from before labels existed keep working until the question is re-asked.
  if (answer === undefined) {
    return "A decision needs your recommended answer as a short button label (answer).";
  }
  // A new version never inherits a deadline that already passed: that one
  // was handled, and the next needs a deadline of its own.
  const liveDeadline =
    deadline !== undefined && Date.parse(deadline) <= Date.parse(now) ? undefined : deadline;
  return {
    decision: {
      question,
      recommendation,
      ...(change.rank ? { rank: change.rank } : {}),
      answer,
      ...(secondAnswer ? { secondAnswer } : {}),
      ...(why !== undefined ? { why } : {}),
      ...(liveDeadline !== undefined ? { deadline: liveDeadline } : {}),
      ...(blocking ? { blocking } : {}),
      openedAt: nextStatusVersion(versionFloor, now),
    },
  };
}

/** UI commands and nudges use this timestamp as a version. Two writes can
 * legitimately share a clock tick, including edits queued while offline. */
export function nextStatusVersion(prior: string | undefined, now: string): string {
  if (!prior) return now;
  const previous = Date.parse(prior);
  return Date.parse(now) > previous ? now : DateTime.formatIso(DateTime.makeUnsafe(previous + 1));
}

export function latestVersion(...versions: Array<string | undefined>) {
  return versions.reduce<string | undefined>(
    (latest, value) =>
      value && (!latest || Date.parse(value) > Date.parse(latest)) ? value : latest,
    undefined,
  );
}

export function rowVersion(status: ProjectStatus | undefined) {
  return latestVersion(
    status?.updatedAt,
    status?.decision?.openedAt,
    ...(status?.questions ?? []).map((q) => q.openedAt),
  );
}

/** What a line outside Next deploy remembers: the release the coordinator chose for it. */
const rememberedDeploy = (
  status: ProjectStatus | undefined,
): Pick<ProjectStatus, "removedDeploy"> =>
  status?.nextDeploy && status.deployVersionExplicit && status.deployVersion
    ? { removedDeploy: { version: status.deployVersion, explicit: true } }
    : status?.removedDeploy
      ? { removedDeploy: status.removedDeploy }
      : {};

/** The coordinator's release from before this line was moved out, for a move back. */
const restoredDeploy = (status: ProjectStatus | undefined) =>
  status?.removedDeploy?.explicit ? status.removedDeploy.version : undefined;

/** Closed, rather than checked off by the user. */
const isHiddenByClose = (status: ProjectStatus) =>
  status.closed !== undefined && status.dismissedAt === status.closed.at;

const waitsOnAnswer = (status: ProjectStatus) =>
  (status.decision !== undefined && !status.decision.answeredAt) ||
  status.questions?.some((question) => !question.answeredAt) === true;

function hasDeployOutcomes(outcomes: ProjectStatus["outcomes"]) {
  return (
    !outcomes || (outcomes.at(-2)?.label === "Tested" && outcomes.at(-1)?.label === "In the build")
  );
}

/** The record one upsert produces, or why it is refused. */
export type StatusPlacement = {
  readonly threadId: string;
  readonly homeProjectId: string;
  readonly statusOwnerId: string | null;
  readonly state: RemoteAgentRecord["state"];
};
export function applyStatusUpsert(input: {
  readonly readModel: OrchestrationReadModel;
  readonly projectId: string;
  readonly statuses: ReadonlyArray<ProjectStatus>;
  readonly placements?: readonly StatusPlacement[];
  readonly change: UpsertChange;
  readonly now: string;
}): ProjectStatus | string {
  const { change, statuses, now } = input;
  const project = input.readModel.projects.find((entry) => entry.id === input.projectId);
  const stored = statuses.find((status) => status.id === change.id);
  const scheduleId =
    change.scheduleId === null ? undefined : (change.scheduleId ?? stored?.scheduleId);
  if (
    change.scheduleId &&
    !project?.assistant?.schedules?.some((schedule) => schedule.id === change.scheduleId)
  ) {
    return "scheduleId must name an existing schedule in this Project.";
  }
  const title = change.title ?? stored?.title;
  const summary = change.summary ?? stored?.summary;
  if (title === undefined || summary === undefined) {
    return "A new workstream needs a title and a summary.";
  }
  const lengthError =
    tooLong("A title", title, PROJECT_STATUS_TITLE_MAX) ??
    // Limits apply to what this write sends. Older stored text stays as it was.
    tooLong("The summary", change.summary, PROJECT_STATUS_SUMMARY_MAX) ??
    tooLong("The detail", change.detail?.trim(), PROJECT_STATUS_DETAIL_MAX) ??
    tooLong("The question", change.question, PROJECT_STATUS_QUESTION_MAX) ??
    tooLong("The second answer label", change.secondAnswer, PROJECT_STATUS_ANSWER_MAX) ??
    tooLong("The answer label", change.answer, PROJECT_STATUS_ANSWER_MAX) ??
    tooLong("The recommendation", change.recommendation, PROJECT_STATUS_LINE_MAX) ??
    tooLong("The why", change.why?.trim(), PROJECT_STATUS_WHY_MAX);
  if (lengthError !== null) return lengthError;
  if (title.includes("\n")) return "A title is one line.";
  if (title.includes("[status:")) return 'A title cannot contain "[status:".';
  const folded = title.toLowerCase();
  if (statuses.some((status) => status.id !== change.id && status.title.toLowerCase() === folded)) {
    return `Another workstream is already titled '${title}'.`;
  }

  let agents = stored?.agents;
  if (change.agents !== undefined) {
    const unique = [...new Set(change.agents)];
    if (unique.length > PROJECT_STATUS_AGENTS_MAX) {
      return `A workstream lists at most ${PROJECT_STATUS_AGENTS_MAX} agents.`;
    }
    for (const threadId of unique) {
      const thread = input.readModel.threads.find((entry) => entry.id === threadId);
      if (
        thread === undefined
          ? !input.placements?.some(
              (record) =>
                record.threadId === threadId &&
                record.homeProjectId === input.projectId &&
                // Lost placements remain on historical rows after unlink.
                record.state !== "lost" &&
                record.statusOwnerId != null &&
                record.statusOwnerId === project?.assistant?.coordinatorThreadId,
            )
          : thread.projectId !== input.projectId ||
            thread.deletedAt !== null ||
            input.placements?.some((record) => record.threadId === threadId)
      ) {
        return `'${threadId}' is not a thread in this Project.`;
      }
    }
    agents = unique.length > 0 ? (unique as ThreadId[]) : undefined;
  }

  const outcomes = change.outcomes ?? stored?.outcomes;
  const nextDeploy =
    change.nextDeploy ??
    (change.deployVersion ||
    (change.outcomes && hasDeployOutcomes(change.outcomes) && stored?.nextDeploy === undefined)
      ? true
      : stored?.nextDeploy);
  if (
    outcomes &&
    (outcomes.length < 3 ||
      outcomes.length > 6 ||
      new Set(outcomes.map((o) => o.label)).size !== outcomes.length ||
      outcomes.some((o) => !o.label.trim() || o.label.length > PROJECT_STATUS_TITLE_MAX))
  ) {
    return "Use three to six distinct outcomes with short labels.";
  }
  if (
    change.deployVersion !== undefined &&
    (!nextDeploy || !/^\d+\.\d+\.\d+$/.test(change.deployVersion))
  )
    return "Use an exact x.y.z server version on Next deploy only.";
  if (nextDeploy && !hasDeployOutcomes(outcomes))
    return "Next deploy outcomes must end with Tested and In the build.";
  if (change.update !== undefined && !validStatusUpdate(change.update))
    return "An update needs one or two sentences of at most 600 characters total.";
  const explicit =
    change.statusKind ??
    (stored && !change.state && !change.clearDecision && !hasDecisionFields(change)
      ? statusKindOf(stored)
      : undefined);
  const priorKind = stored && statusKindOf(stored);
  if (
    change.confirmAnswer &&
    (hasDecisionFields(change) || change.clearDecision || (explicit && explicit !== priorKind))
  ) {
    return "Confirm an answer without changing the question or workstream stage.";
  }
  if (explicit && explicit !== "decide" && hasDecisionFields(change)) {
    return "Questions, recommendations and deadlines belong on a decide row.";
  }
  if (explicit !== "your-move" && (change.action !== undefined || change.url !== undefined))
    return "action and url belong on a your-move row.";
  if (explicit !== "waiting" && change.waitingOn !== undefined)
    return "waitingOn belongs on a waiting row.";
  const versionFloor = latestVersion(rowVersion(stored), project?.assistant?.removedStatusVersion);
  let questions = stored?.questions;
  if (change.questions) {
    const { questions: incoming, ...single } = change;
    if (
      !incoming.length ||
      incoming.length > 50 ||
      hasDecisionFields(single) ||
      change.clearDecision
    )
      return "Send a nonempty question list without single decision fields.";
    const prior = questions ?? (stored?.decision ? [stored.decision] : []);
    let version = versionFloor;
    const batch: ProjectStatusDecision[] = [];
    for (const item of incoming) {
      if (
        batch.some((q) => q.question === item.question) ||
        !item.question.trim() ||
        !item.answer.trim() ||
        !item.recommendation.trim() ||
        item.question.length > PROJECT_STATUS_QUESTION_MAX ||
        item.answer.length > PROJECT_STATUS_ANSWER_MAX ||
        item.recommendation.length > PROJECT_STATUS_LINE_MAX
      )
        return "Each question needs distinct wording, a recommendation and a short answer.";
      const saved = prior.find(
        (q) =>
          q.question === item.question &&
          q.recommendation === item.recommendation &&
          q.answer === item.answer,
      );
      if (saved) batch.push({ ...saved, ...item });
      else {
        version = nextStatusVersion(version, now);
        batch.push({ ...item, openedAt: version });
      }
    }
    questions = batch;
  } else if (change.clearDecision || (explicit && explicit !== "decide")) {
    questions = change.clearDecision
      ? undefined
      : (questions ?? (stored?.decision ? [stored.decision] : [])).filter((q) => q.answeredAt);
    if (!questions?.length) questions = undefined;
  } else if (questions && !stored?.decision && hasDecisionFields(change)) {
    questions = undefined;
  } else if (questions && hasDecisionFields(change)) {
    return "Edit the question list together.";
  }
  const decided = change.questions
    ? { decision: currentQuestion(questions!) }
    : explicit && explicit !== "decide"
      ? { decision: undefined }
      : nextDecision(change, stored?.decision, now, versionFloor);
  if (typeof decided === "string") return decided;
  let { decision } = decided;
  if (change.confirmAnswer) {
    const { messageId, openedAt } = change.confirmAnswer;
    const target = questions?.find((q) => q.openedAt === openedAt) ?? decision;
    if (
      !target ||
      target.openedAt !== openedAt ||
      target.answerMessageId !== messageId ||
      (!target.answeredAt && !target.heldAt)
    )
      return "Review the current answer before confirming receipt.";
    const confirmed = { ...target, confirmedAt: target.confirmedAt ?? now };
    if (decision?.openedAt === openedAt) decision = confirmed;
    questions = questions?.map((q) => (q.openedAt === openedAt ? confirmed : q));
  }

  const requested = change.state ?? stored?.state ?? "working";
  // A question always waits on the user; clearing one moves the row on unless told otherwise.
  const legacyState =
    decision !== undefined
      ? "needs-you"
      : change.state === undefined && stored?.decision !== undefined && requested === "needs-you"
        ? "working"
        : requested;
  const kind = explicit ?? statusKindOf({ state: legacyState, decision });
  const state = statusStateForKind(kind);
  if (kind === "decide" && !decision)
    return "A decide row needs a question and a recommended answer.";
  const action =
    kind === "your-move"
      ? (change.action ??
        (priorKind === kind ? (stored?.action ?? stored?.summary) : undefined) ??
        (explicit ? undefined : summary))
      : undefined;
  if (kind === "your-move" && !action) return "A your-move row needs an action for the user.";
  const url =
    kind === "your-move"
      ? optionalText(change.url, priorKind === kind ? stored?.url : undefined)
      : undefined;
  if (url && (!URL.canParse(url) || !["https:", "http:"].includes(new URL(url).protocol)))
    return "Your move links must use an absolute http or https URL.";
  if (kind !== "waiting" && change.signal !== undefined) return "signal belongs on a waiting row.";
  const signal =
    kind === "waiting" && change.signal !== "clear"
      ? (change.signal ?? (priorKind === kind ? stored?.signal : undefined))
      : undefined;
  const waitingOn =
    kind === "waiting"
      ? (change.waitingOn ?? (priorKind === kind ? stored?.waitingOn : undefined))
      : undefined;
  if (kind === "waiting" && !waitingOn)
    return "A waiting row needs waitingOn: who or what you are waiting for.";
  const sameVersion =
    stored &&
    priorKind === kind &&
    (kind !== "your-move" ||
      (action === (stored.action ?? stored.summary) && url === stored.url)) &&
    (kind !== "waiting" || waitingOn === stored.waitingOn);
  const kindSince =
    decision?.openedAt ??
    (sameVersion
      ? statusKindSince(stored)
      : nextStatusVersion(stored && statusKindSince(stored), now));
  const detail = optionalText(change.detail, stored?.detail);
  // A checked-off row stays hidden while it stays done; any move back to
  // active work shows it again, so new work or a new question is never hidden.
  if (
    change.close !== undefined &&
    (state !== "done" || !stored || statusKindOf(stored) !== "done" || waitsOnAnswer(stored))
  )
    return "Only work already saved as done can be shipped, closed or reopened. Save it as done first.";
  // The user's own check-off is theirs to undo.
  const hiddenByClose = stored !== undefined && isHiddenByClose(stored);
  if (change.close === "reopen" && !hiddenByClose)
    return "Only a row you or a release closed can be reopened.";
  const closed =
    change.close === "shipped" || change.close === "closed"
      ? stored?.closed?.as === change.close
        ? stored.closed
        : { at: now, as: change.close, by: "coordinator" as const }
      : state === "done" && change.close === undefined
        ? stored?.closed
        : undefined;
  const dismissedAt =
    state !== "done" || change.close === "reopen"
      ? undefined
      : hiddenByClose
        ? closed?.at
        : (stored?.dismissedAt ?? closed?.at);
  const doneAt =
    state === "done" ? (stored?.state === "done" ? statusKindSince(stored) : now) : undefined;
  const pinned = change.pinned ?? stored?.pinned;
  // Only the coordinator names a release. Older servers filled in this app's own
  // next version on every board, so a target they stored is dropped.
  const deployVersion = nextDeploy
    ? (change.deployVersion ??
      (stored?.deployVersionExplicit ? stored.deployVersion : restoredDeploy(stored)))
    : undefined;
  // Closing an action the user finished keeps what their Undo restores, or its task.
  const userDone =
    (stored?.userDoneFrom !== undefined || stored?.taskAddedFrom !== undefined) &&
    state === "done" &&
    (change.close !== undefined || stored.closed !== undefined)
      ? {
          ...(stored.userDoneFrom !== undefined ? { userDoneFrom: stored.userDoneFrom } : {}),
          ...(stored.taskAddedFrom !== undefined ? { taskAddedFrom: stored.taskAddedFrom } : {}),
          ...(stored.taskId !== undefined ? { taskId: stored.taskId } : {}),
          ...(stored.action !== undefined ? { action: stored.action } : {}),
          ...(stored.url !== undefined ? { url: stored.url } : {}),
        }
      : {};
  const next: ProjectStatus = {
    ...userDone,
    ...(deployVersion ? { deployVersion } : {}),
    ...(deployVersion ? { deployVersionExplicit: true } : {}),
    ...(questions ? { questions } : {}),
    ...(nextDeploy ? {} : rememberedDeploy(stored)),
    ...(nextDeploy !== undefined ? { nextDeploy } : {}),
    ...(outcomes ? { outcomes } : {}),
    kind,
    kindSince,
    ...(scheduleId !== undefined ? { scheduleId } : {}),
    ...(kind === "your-move" && sameVersion && stored.taskId !== undefined
      ? { taskId: stored.taskId }
      : {}),
    ...(action !== undefined ? { action } : {}),
    ...(url !== undefined ? { url } : {}),
    ...(signal ? { signal } : {}),
    ...(waitingOn !== undefined ? { waitingOn } : {}),
    ...(doneAt !== undefined ? { doneAt } : {}),
    ...(pinned !== undefined ? { pinned } : {}),
    id: change.id,
    title,
    state,
    summary,
    ...(detail !== undefined ? { detail } : {}),
    ...(agents !== undefined ? { agents } : {}),
    ...(decision !== undefined ? { decision } : {}),
    updatedAt: latestVersion(
      nextStatusVersion(rowVersion(stored), now),
      decision?.openedAt,
      ...(questions ?? []).map((q) => q.openedAt),
    )!,
    ...(dismissedAt !== undefined ? { dismissedAt } : {}),
    ...(closed ? { closed } : {}),
  };
  return syncQuestion(next);
}

function currentQuestion(questions: readonly ProjectStatusDecision[]) {
  const priority = { deploy: 0, irreversible: 1, normal: 2 };
  return (
    questions
      .filter((q) => !q.answeredAt)
      .sort(
        (a, b) =>
          priority[a.rank ?? "normal"] - priority[b.rank ?? "normal"] ||
          Date.parse(a.openedAt) - Date.parse(b.openedAt),
      )[0] ?? questions.at(-1)
  );
}

function syncQuestion(status: ProjectStatus): ProjectStatus {
  const { questions, decision } = status;
  if (!questions || !decision) return status;
  const updated = questions.map((q) => (q.openedAt === decision.openedAt ? decision : q));
  return { ...status, questions: updated, decision: currentQuestion(updated) };
}

export function statusEvent(
  command:
    | StatusSetCommand
    | StatusDeadlineCommand
    | StatusAutomateCommand
    | StatusDismissCommand
    | StatusActionCommand,
  statusId: string,
  status: ProjectStatus | null,
  update?: ProjectStatusUpdate,
) {
  return Effect.map(
    withEventBase({
      aggregateKind: "project",
      aggregateId: command.projectId,
      occurredAt: command.createdAt,
      commandId: command.commandId,
      ...(command.type === "project.status.set" && command.actorThreadId && !command.remoteActor
        ? { metadata: { statusAuthor: command.actorThreadId } }
        : {}),
    }),
    (base): PlannedOrchestrationEvent => ({
      ...base,
      type: "project.status-updated" as const,
      payload: {
        projectId: command.projectId,
        statusId,
        status: update?.actor === "status-model" ? status : status && syncQuestion(status),
        ...(update ? { update } : {}),
      },
    }),
  );
}

/** The live decision `command` names, at the version it names, or why not. */
function decisionAt(
  readModel: OrchestrationReadModel,
  command: { readonly projectId: string; readonly statusId: string; readonly openedAt: string },
): { readonly status: ProjectStatus; readonly decision: ProjectStatusDecision } | string {
  const project = readModel.projects.find((entry) => entry.id === command.projectId);
  const status =
    project?.deletedAt === null && project.assistant?.archivedAt == null
      ? project.assistant?.statuses?.find((entry) => entry.id === command.statusId)
      : undefined;
  const decision = status?.decision;
  if (status === undefined || decision === undefined || !isStatusBoardVisible(status))
    return "That decision is no longer open.";
  if (decision.openedAt !== command.openedAt) {
    return "The coordinator changed this decision since it was read. Review it again.";
  }
  return { status, decision };
}

export const STATUS_DECISION_OWNER_ONLY =
  "Only the owning Project's current coordinator can create, edit, clear or remove a Status decision. Send the question and recommendation to your assigned manager or, if none, the owning coordinator. Managers and the Assistant must pass it to that coordinator.";

/** Legacy commands can open a question without specifying a kind. */
export function requestsStatusDecision(change: StatusSetCommand["change"]): boolean {
  return (
    change.kind === "upsert" &&
    (change.statusKind === "decide" ||
      change.confirmAnswer !== undefined ||
      hasDecisionFields(change) ||
      change.clearDecision === true)
  );
}

const closeLine = (as: ProjectStatusClosedAs | undefined) =>
  as === "shipped" ? "Shipped." : as === "closed" ? "Closed." : "Back on the board.";

/** `project.status.set`: one agent write. */
export const decideStatusSet = Effect.fn("decideStatusSet")(function* (
  readModel: OrchestrationReadModel,
  command: StatusSetCommand,
  placements: readonly StatusPlacement[] = [],
): Effect.fn.Return<
  PlannedOrchestrationEvent | ReadonlyArray<PlannedOrchestrationEvent>,
  OrchestrationCommandInvariantError | PlatformError.PlatformError,
  Crypto.Crypto
> {
  const project = readModel.projects.find((entry) => entry.id === command.projectId);
  if (
    project === undefined ||
    project.deletedAt !== null ||
    project.assistant == null ||
    project.assistant.archivedAt != null
  ) {
    return yield* invariant(command.type, `Project '${command.projectId}' has no Status board.`);
  }
  const actor = readModel.threads.find((thread) => thread.id === command.actorThreadId);
  // A linked caller never inherits a local role, even on an id collision.
  const local =
    command.remoteActor === undefined &&
    actor !== undefined &&
    actor.deletedAt === null &&
    actor.archivedAt === null &&
    actor.settledAt == null;
  const model = command.actor === "status-model";
  const owner = !model && local && agentManagerRole(project, actor) === "coordinator";
  const statuses = project.assistant.statuses ?? [];
  const { change } = command;
  const stored = statuses.find((status) => status.id === change.id);
  if (
    !model &&
    command.expectedRevision !== undefined &&
    command.expectedRevision !== (stored?.updatedAt ?? null)
  )
    return yield* invariant(
      command.type,
      "This workstream changed since you read it. Read it again with cp_status_list, then save if your update still holds.",
    );
  if (!owner && change.kind === "upsert" && change.deployVersion !== undefined)
    return yield* invariant(
      command.type,
      "Only the owning coordinator can set a deployment version.",
    );
  if (!owner && stored?.closed)
    return yield* invariant(
      command.type,
      "Only the owning Project coordinator can change shipped or closed work.",
    );
  if (!owner) {
    // A history entry must not advance the revision or change an outstanding request.
    const action = stored && statusKindOf(stored) === "your-move";
    if (
      model &&
      stored &&
      (action ||
        stored.questions?.some((q) => !q.answeredAt) ||
        (stored.decision && !stored.decision.answeredAt)) &&
      command.actorThreadId === undefined &&
      command.remoteActor === undefined &&
      command.expectedRevision === stored.updatedAt &&
      change.kind === "upsert" &&
      change.update !== undefined &&
      validStatusUpdate(change.update) &&
      Object.keys(change).every((key) => key === "kind" || key === "id" || key === "update")
    ) {
      return yield* statusEvent(command, stored.id, stored, {
        actor: "status-model",
        at: command.createdAt,
        text: change.update,
      });
    }
    // Check the current row before removal or a change of kind can discard it.
    if (
      stored?.questions?.some((question) => !question.answeredAt) ||
      (stored?.decision !== undefined && (!model || !stored.decision.answeredAt)) ||
      (stored?.kind === "decide" && (!model || !stored.decision?.answeredAt)) ||
      requestsStatusDecision(change)
    ) {
      return yield* invariant(command.type, STATUS_DECISION_OWNER_ONLY);
    }
    if (
      !model &&
      (change.kind === "upsert"
        ? change.nextDeploy !== undefined ||
          change.outcomes !== undefined ||
          change.close !== undefined
        : stored?.nextDeploy !== undefined || stored?.outcomes !== undefined)
    ) {
      return yield* invariant(
        command.type,
        "Only the owning Project coordinator can set deployment membership or outcomes, or close work.",
      );
    }
    if (
      action ||
      (change.kind === "upsert" &&
        (change.statusKind === "your-move" ||
          change.state === "needs-you" ||
          change.action !== undefined ||
          change.url !== undefined))
    ) {
      return yield* invariant(
        command.type,
        "Only the owning Project coordinator can change a user action.",
      );
    }
    const actorProject = local
      ? readModel.projects.find((entry) => entry.id === actor.projectId)
      : undefined;
    const assistant =
      local && actorProject?.deletedAt === null && isAssistantChannel(actorProject, actor);
    const remoteAssistant =
      command.remoteActor !== undefined &&
      command.remoteActor.threadId === command.actorThreadId &&
      actor === undefined &&
      project.assistant.scope !== "global";
    if (model) {
      if (command.expectedRevision !== (stored?.updatedAt ?? null))
        return yield* invariant(command.type, "The workstream changed during this update.");
      const allowed = new Set([
        "kind",
        "id",
        "title",
        "summary",
        "update",
        "statusKind",
        "waitingOn",
        "signal",
      ]);
      if (
        command.actorThreadId !== undefined ||
        command.remoteActor ||
        change.kind !== "upsert" ||
        Object.keys(change).some((key) => !allowed.has(key))
      )
        return yield* invariant(
          command.type,
          "The status model cannot change outcomes or other coordinator fields.",
        );
    } else if (!command.actorThreadId || (!assistant && !remoteAssistant)) {
      return yield* invariant(
        command.type,
        "Only the Project's coordinator or the user's Assistant can write Status.",
      );
    }
  }
  if (change.kind === "remove") {
    if (!stored) {
      return yield* invariant(command.type, `There is no workstream '${change.id}'.`);
    }
    return yield* statusEvent(command, change.id, null);
  }
  const next = applyStatusUpsert({
    readModel,
    projectId: command.projectId,
    placements,
    statuses,
    change,
    now: command.createdAt,
  });
  if (typeof next === "string") return yield* invariant(command.type, next);
  const said = change.update ?? (change.summary !== stored?.summary ? change.summary : undefined);
  // Closing and reopening always leave a line, so a wrong close can be traced and undone.
  const text =
    next.closed?.as !== stored?.closed?.as || change.close === "reopen"
      ? [closeLine(next.closed?.as), said].filter(Boolean).join(" ")
      : said;
  return yield* statusEvent(
    command,
    change.id,
    next,
    text
      ? {
          text,
          at: command.createdAt,
          actor: model ? "status-model" : owner ? "coordinator" : "assistant",
        }
      : undefined,
  );
});

/**
 * `project.status.close`: a confirmed release takes a finished row off.
 * `project.status.dismiss`: the user checks a finished row off, or undoes it.
 * Dismissing needs the record to still be done at the version the user saw.
 * Undo only clears the mark, keeping every coordinator edit made since.
 */
export const decideStatusDismiss = Effect.fn("decideStatusDismiss")(function* (
  readModel: OrchestrationReadModel,
  command: StatusDismissCommand,
): Effect.fn.Return<
  PlannedOrchestrationEvent,
  OrchestrationCommandInvariantError | PlatformError.PlatformError,
  Crypto.Crypto
> {
  const project = readModel.projects.find((entry) => entry.id === command.projectId);
  const status =
    project?.deletedAt === null && project.assistant?.archivedAt == null
      ? project.assistant?.statuses?.find((entry) => entry.id === command.statusId)
      : undefined;
  if (status === undefined) {
    return yield* invariant(command.type, "That workstream is no longer on the board.");
  }
  if (command.type === "project.status.close") {
    if (
      project?.assistant?.retiredAt != null ||
      status.updatedAt !== command.updatedAt ||
      statusKindOf(status) !== "done" ||
      waitsOnAnswer(status) ||
      status.dismissedAt !== undefined ||
      status.scheduleId !== undefined ||
      // The user finished this one themselves, so a release leaves it alone.
      status.userDoneFrom !== undefined ||
      status.taskAddedFrom !== undefined
    ) {
      return yield* invariant(command.type, "This workstream cannot be closed by a release.");
    }
    return yield* statusEvent(
      command,
      status.id,
      {
        ...status,
        updatedAt: nextStatusVersion(rowVersion(status), command.createdAt),
        dismissedAt: command.createdAt,
        closed: { at: command.createdAt, as: command.as, by: "release" },
      },
      // Older clients cannot read a new history actor. `closed.by` names the app.
      { actor: "status-model", at: command.createdAt, text: command.text },
    );
  }
  if (command.dismissed) {
    if (status.dismissedAt !== undefined) {
      return yield* invariant(command.type, "That workstream is already checked off.");
    }
    if (status.state !== "done" || status.updatedAt !== command.updatedAt) {
      return yield* invariant(
        command.type,
        "The coordinator updated this workstream since you saw it. Review it again.",
      );
    }
    // Keeps updatedAt: checking a row off is not the coordinator checking in.
    return yield* statusEvent(command, status.id, { ...status, dismissedAt: command.createdAt });
  }
  if (status.dismissedAt === undefined) {
    return yield* invariant(command.type, "That workstream is already showing.");
  }
  const { dismissedAt: _undone, closed: _closed, ...shown } = status;
  return yield* statusEvent(command, status.id, shown);
});

/**
 * `project.status.deadline`: the deadline for this decision version passed
 * and was handled. Refused for a changed, answered or already-handled
 * version, which keeps it once per version, and `accepted` is refused unless
 * the user's opt-in still covers this version.
 */
export const decideStatusDeadline = Effect.fn("decideStatusDeadline")(function* (
  readModel: OrchestrationReadModel,
  command: StatusDeadlineCommand,
): Effect.fn.Return<
  PlannedOrchestrationEvent,
  OrchestrationCommandInvariantError | PlatformError.PlatformError,
  Crypto.Crypto
> {
  const found = decisionAt(readModel, command);
  if (typeof found === "string") return yield* invariant(command.type, found);
  const { status, decision } = found;
  if (decision.deadlineHandled !== undefined || decision.answeredAt !== undefined) {
    return yield* invariant(command.type, "That deadline no longer needs handling.");
  }
  // An opt-in withdrawn after the sweep read it turns the answer into a
  // reminder. The reactor sends the message for whatever outcome is stored.
  const outcome =
    command.outcome === "accepted" && !isAutoAcceptArmed(decision) ? "reminded" : command.outcome;
  // Keeps updatedAt: handling a deadline is not the coordinator checking in.
  return yield* statusEvent(command, status.id, {
    ...status,
    decision: { ...decision, deadlineHandled: { at: command.createdAt, outcome } },
  });
});

/**
 * `project.status.automate`: the user's own opt-in or opt-out. Only clients
 * send it; the decision must still be the version the user saw.
 */
export const decideStatusAutomate = Effect.fn("decideStatusAutomate")(function* (
  readModel: OrchestrationReadModel,
  command: StatusAutomateCommand,
): Effect.fn.Return<
  PlannedOrchestrationEvent,
  OrchestrationCommandInvariantError | PlatformError.PlatformError,
  Crypto.Crypto
> {
  const found = decisionAt(readModel, command);
  if (typeof found === "string") return yield* invariant(command.type, found);
  const { status, decision } = found;
  if (
    command.enabled &&
    (decision.heldAt !== undefined ||
      decision.deadline === undefined ||
      Date.parse(decision.deadline) <= Date.parse(command.createdAt))
  ) {
    return yield* invariant(command.type, "This decision has no deadline still ahead to act at.");
  }
  if (decision.deadlineHandled !== undefined || decision.answeredAt !== undefined) {
    return yield* invariant(command.type, "This decision is no longer waiting on its deadline.");
  }
  const { autoAccept: _previous, ...rest } = decision;
  return yield* statusEvent(command, status.id, {
    ...status,
    decision: command.enabled
      ? { ...rest, autoAccept: { openedAt: decision.openedAt, enabledAt: command.createdAt } }
      : rest,
  });
});

/** Validate a new relay question in the same transaction as its append. Retries replay the command receipt. */
export function requireOpenStatusQuestion(
  readModel: OrchestrationReadModel,
  command: Extract<OrchestrationCommand, { type: "thread.message.user.append" }>,
  thread: OrchestrationThread,
) {
  const id = command.message.messageId;
  if (!isStatusMessageId(id)) return Effect.void;
  const questionId = id.match(/:question:([\da-f-]{36})$/i)?.[1];
  const lineId = id.match(/:line:([\da-f-]{36})$/i)?.[1];
  if (questionId === undefined && lineId === undefined) return Effect.void;
  const project = readModel.projects.find((p) => p.id === thread.projectId && p.deletedAt === null);
  const board = project?.assistant;
  const ref = parseStatusReply(command.message.text);
  const row = board?.statuses?.find((entry) => entry.id === ref?.statusId);
  if (
    project &&
    board &&
    board.scope !== "global" &&
    board.archivedAt == null &&
    board.coordinatorThreadId === thread.id &&
    thread.deletedAt === null &&
    thread.archivedAt === null &&
    row &&
    ref?.revision === undefined &&
    (lineId
      ? !board.retiredAt &&
        !row.dismissedAt &&
        !row.scheduleId &&
        id === statusLineMessageId(project.id, row.id, lineId)
      : questionId &&
        isStatusNeedingUser(row) &&
        ["decide", "your-move"].includes(statusKindOf(row)) &&
        id === statusQuestionMessageId(project.id, row.id, questionId))
  )
    return Effect.void;
  return Effect.fail(
    invariant(
      command.type,
      "This item is no longer open in that coordinator. Refresh before asking.",
    ),
  );
}

/**
 * The user's own message (local or forwarded by the verified Assistant) in a coordinator thread carrying
 * a versioned Status reply answers that version of the open decision. Planned with the
 * message itself, so no deadline can act between the reply and its record.
 */
export const statusReplyEvents = Effect.fn("statusReplyEvents")(function* (
  readModel: OrchestrationReadModel,
  input: {
    readonly hold?: boolean;
    /** A single user message can answer a subset of the displayed versions. */
    readonly answers?: readonly { openedAt: string; response: string }[];
    readonly threadId: ThreadId;
    readonly messageId: MessageId;
    readonly text: string;
    readonly source?: OrchestrationMessageSource | undefined;
    readonly commandId: OrchestrationCommand["commandId"];
    readonly createdAt: string;
  },
): Effect.fn.Return<
  ReadonlyArray<PlannedOrchestrationEvent>,
  PlatformError.PlatformError | OrchestrationCommandInvariantError,
  Crypto.Crypto
> {
  if (input.source?.kind === "agent") return [];
  const reply = parseStatusReply(input.text);
  if (reply === null) return [];
  const project = readModel.projects.find(
    (entry) => entry.deletedAt === null && entry.assistant?.coordinatorThreadId === input.threadId,
  );
  // The id survives renames; a header without one (typed by hand) falls back to the title.
  const folded = reply.title.toLowerCase();
  const status = project?.assistant?.statuses?.find((entry) =>
    reply.statusId !== undefined
      ? entry.id === reply.statusId
      : entry.title.toLowerCase() === folded,
  );
  const decision = status?.decision;
  // A deck reply names an exact question. A stale reply must not become a
  // normal provider turn after another device has already answered it.
  if (
    reply.statusId &&
    reply.revision !== undefined &&
    readModel.threads.some((t) => t.id === input.threadId && t.quietThread) &&
    (!project ||
      project.assistant?.archivedAt != null ||
      !status ||
      !decision ||
      !isStatusNeedingUser(status) ||
      reply.revision !== Date.parse(decision.openedAt))
  ) {
    return yield* invariant(
      "thread.turn.start",
      "This question changed or was answered. Review the current question before sending.",
    );
  }
  if (project === undefined || status === undefined || decision === undefined) return [];
  // Only a question the user can see waiting on them is answerable; a record
  // that somehow holds a decision in another state never is.
  if (project.assistant?.archivedAt != null || !isStatusNeedingUser(status)) return [];
  // An id-tagged reply answers only the question version the user saw: a reply
  // started before the question existed, or to an earlier wording, does not.
  if (reply.statusId !== undefined && reply.revision !== Date.parse(decision.openedAt)) return [];
  const answer = (question: ProjectStatusDecision, body: string): ProjectStatusDecision => {
    const { heldAt: _held, confirmedAt: _confirmed, autoAccept: _optIn, ...unheld } = question;
    if (input.hold) return { ...unheld, heldAt: input.createdAt, answerMessageId: input.messageId };
    return {
      ...unheld,
      ...((status.questions || input.answers) && body.trim() ? { response: body.trim() } : {}),
      answeredAt: input.createdAt,
      answerMessageId: input.messageId,
      ...(input.source?.kind === "remote-user" ? { answerSource: input.source } : {}),
      answeredWith:
        reply.statusId !== undefined && isStatusRecommendationBody(body, question)
          ? "recommendation"
          : "reply",
    };
  };
  let updated: ProjectStatus;
  if (input.answers) {
    const versions = status.questions ?? [decision];
    const answers = new Map(input.answers.map((a) => [a.openedAt, a.response.trim()]));
    if (
      project.assistant?.retiredAt != null ||
      !reply.statusId ||
      input.hold ||
      !answers.size ||
      answers.size !== input.answers.length ||
      input.answers.some(
        (a) =>
          !a.response.trim() || !versions.some((q) => q.openedAt === a.openedAt && !q.answeredAt),
      )
    ) {
      return yield* invariant(
        "thread.turn.start",
        "Review the current questions before answering.",
      );
    }
    const questions = versions.map((q) => {
      const body = answers.get(q.openedAt);
      return body ? answer(q, body) : q;
    });
    updated = { ...status, questions, decision: currentQuestion(questions) };
  } else {
    updated = syncQuestion({ ...status, decision: answer(decision, reply.body) });
  }
  const base = yield* withEventBase({
    aggregateKind: "project",
    aggregateId: project.id,
    occurredAt: input.createdAt,
    commandId: input.commandId,
  });
  return [
    {
      ...base,
      type: "project.status-updated" as const,
      payload: {
        projectId: project.id,
        statusId: status.id,
        status: { ...updated, updatedAt: nextStatusVersion(status.updatedAt, input.createdAt) },
      },
    },
  ];
});

/**
 * Unarchiving drops opt-ins whose deadline passed while archived, so an old
 * opt-in cannot act weeks late; those deadlines get a reminder instead.
 */
export function withoutLapsedOptIns(
  statuses: ReadonlyArray<ProjectStatus>,
  now: string,
): ReadonlyArray<ProjectStatus> {
  return statuses.map((status) => {
    const decision = status.decision;
    if (
      decision?.autoAccept === undefined ||
      decision.deadline === undefined ||
      Date.parse(decision.deadline) > Date.parse(now)
    ) {
      return status;
    }
    const { autoAccept: _lapsed, ...rest } = decision;
    return syncQuestion({ ...status, decision: rest });
  });
}

/** The marker with one record written (in place, or appended) or removed (`null`). */
export function withStatus(
  assistant: ProjectAssistant,
  statusId: string,
  status: ProjectStatus | null,
): ProjectAssistant {
  const stored = assistant.statuses ?? [];
  const normalized = status && withStatusKind(status);
  const next =
    normalized === null
      ? stored.filter((entry) => entry.id !== statusId)
      : stored.some((entry) => entry.id === statusId)
        ? stored.map((entry) => (entry.id === statusId ? normalized : entry))
        : [...stored, normalized];
  const { statuses: _statuses, ...marker } = assistant;
  const removedStatusVersion =
    normalized === null
      ? latestVersion(
          marker.removedStatusVersion,
          rowVersion(stored.find((entry) => entry.id === statusId)),
        )
      : marker.removedStatusVersion;
  return {
    ...marker,
    ...(removedStatusVersion ? { removedStatusVersion } : {}),
    ...(next.length ? { statuses: next } : {}),
  };
}

/** Recheck the user's observed action version in the serialized command queue. */
export const decideStatusAction = Effect.fn("decideStatusAction")(function* (
  model: OrchestrationReadModel,
  command: StatusActionCommand,
) {
  const project = model.projects.find((p) => p.id === command.projectId && p.deletedAt === null);
  const marker = project?.assistant;
  const status = marker?.statuses?.find((s) => s.id === command.statusId);
  if (
    !marker ||
    marker.archivedAt != null ||
    marker.coordinatorThreadId !== command.coordinatorThreadId ||
    !status ||
    (status.dismissedAt && !(command.action === "undo-done" && isHiddenByClose(status))) ||
    status.scheduleId !== undefined
  ) {
    return yield* invariant(command.type, "This workstream is no longer available.");
  }
  if (command.action === "next-deploy" || command.action === "everything-else") {
    if (command.action === "next-deploy" && !hasDeployOutcomes(status.outcomes))
      return yield* invariant(
        command.type,
        "Next deploy outcomes must end with Tested and In the build.",
      );
    if (status.updatedAt !== command.version || marker.retiredAt != null)
      return yield* invariant(command.type, "Refresh the workstream before moving it.");
    const { deployVersion, deployVersionExplicit, removedDeploy: _removed, ...rest } = status;
    const release =
      status.nextDeploy && deployVersionExplicit ? deployVersion : restoredDeploy(status);
    const target =
      command.action === "everything-else"
        ? rememberedDeploy(status)
        : release
          ? { deployVersion: release, deployVersionExplicit: true }
          : {};
    return yield* statusEvent(command, status.id, {
      ...rest,
      ...target,
      nextDeploy: command.action === "next-deploy",
      updatedAt: nextStatusVersion(status.updatedAt, command.createdAt),
    });
  }
  if (command.action === "undo-done") {
    if (statusKindOf(status) !== "done" || status.userDoneFrom !== command.version)
      return yield* invariant(command.type, "This workstream changed after you marked it done.");
    const {
      doneAt: _done,
      userDoneFrom: _from,
      taskId: _task,
      dismissedAt: _hidden,
      closed: _closed,
      ...rest
    } = status;
    return yield* statusEvent(command, status.id, {
      ...rest,
      state: "needs-you",
      kind: "your-move",
      userUndoFrom: command.version,
      kindSince: nextStatusVersion(command.version, command.createdAt),
      updatedAt: command.createdAt,
    });
  }
  if (statusKindOf(status) !== "your-move" || statusKindSince(status) !== command.version) {
    return yield* invariant(
      command.type,
      "This action changed or no longer needs you. Refresh the board.",
    );
  }
  if (command.action === "prepare-task") {
    return yield* statusEvent(command, status.id, {
      ...status,
      kind: "your-move",
      kindSince: command.version,
      taskId: status.taskId ?? command.taskId,
    });
  }
  if (command.action === "task-added" && !status.taskId) {
    return yield* invariant(command.type, "Reserve the task before marking it added.");
  }
  return yield* statusEvent(command, status.id, {
    ...status,
    ...(command.action === "done"
      ? { userDoneFrom: command.version }
      : { taskAddedFrom: command.version }),
    state: "done",
    kind: "done",
    doneAt: command.createdAt,
    updatedAt: command.createdAt,
    kindSince: command.createdAt,
  });
});
