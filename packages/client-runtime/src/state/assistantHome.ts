import {
  ASSISTANT_ASK_ACTIVITY_KIND,
  ASSISTANT_PING_ACTIVITY_KIND,
  AssistantAskActivityPayload,
  assistantAskAnswerText,
  assistantAskIdOf,
  AssistantPingPayload,
  findGlobalAssistantProject,
  isAgentPushMessageId,
  isGlobalAssistant,
  isStatusNeedingUser,
  isStatusBoardVisible,
  type AssistantNeedsYouEntry,
  type AssistantNeedsYouMachine,
  type AssistantStatusBoard,
  type EnvironmentId,
  type OrchestrationMessage,
  type OrchestrationProjectShell,
  type OrchestrationThreadActivity,
  type ProjectStatus,
  type ProjectStatusDecision,
  sortProjectStatuses,
  statusKindOf,
  assistantAskTitle,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";

import type { EnvironmentProject } from "./models.ts";

// Fork-owned. Pure view logic for the cross-Project Assistant, shared by web
// and mobile: which Project is the Assistant, what needs the user across every
// other Project, and the "asked N coordinators" cards in its conversation.

export { findGlobalAssistantProject, isGlobalAssistant };

/** Every Project except the Assistant itself; Projects lists use this. */
export function withoutGlobalAssistant<P extends OrchestrationProjectShell>(
  projects: ReadonlyArray<P>,
): P[] {
  return projects.filter((project) => !isGlobalAssistant(project));
}

/** One open Status question, with the Project it belongs to. */
export interface AssistantNeedsYouItem<P extends OrchestrationProjectShell> {
  readonly project: P;
  readonly status: ProjectStatus & { readonly decision: ProjectStatusDecision };
}

/** One workstream that is moving, with the Project it belongs to. */
export interface AssistantMovingItem<P extends OrchestrationProjectShell> {
  readonly project: P;
  readonly status: ProjectStatus;
}

function isLiveProject(project: OrchestrationProjectShell): boolean {
  const marker = project.assistant;
  return marker != null && marker.archivedAt == null && marker.scope !== "global";
}

/**
 * Open questions across every live Project, deadlines first, then newest.
 * A question the user already answered, or a record off `needs-you`, is not one.
 * `projectIds` limits it to the Assistant's reach; null is every Project.
 */
export function collectNeedsYou<P extends OrchestrationProjectShell>(
  projects: ReadonlyArray<P>,
  projectIds: ReadonlyArray<string> | null = null,
): AssistantNeedsYouItem<P>[] {
  const items: AssistantNeedsYouItem<P>[] = [];
  for (const project of projects) {
    if (!isLiveProject(project)) continue;
    if (projectIds !== null && !projectIds.includes(project.id)) continue;
    for (const status of project.assistant?.statuses ?? []) {
      // Same rule as the Status board: an answered question waits on the coordinator.
      const decision = status.decision;
      if (decision === undefined || !isStatusNeedingUser(status)) continue;
      items.push({ project, status: { ...status, decision } });
    }
  }
  return [...items].sort((a, b) => {
    const aDeadline = a.status.decision.deadline;
    const bDeadline = b.status.decision.deadline;
    if (aDeadline !== undefined && bDeadline !== undefined) {
      return aDeadline.localeCompare(bDeadline);
    }
    if (aDeadline !== undefined) return -1;
    if (bDeadline !== undefined) return 1;
    return b.status.decision.openedAt.localeCompare(a.status.decision.openedAt);
  });
}

/** Stable identity even when two servers use the same Project and Status ids. */
export function assistantNeedsYouKey(item: AssistantNeedsYouEntry): string {
  return JSON.stringify([item.environmentId, item.projectId, item.status.id]);
}

type ShellSources = {
  readonly aggregateMachines?: ReadonlyArray<AssistantNeedsYouMachine>;
  readonly clientSnapshotSequences?: ReadonlyMap<EnvironmentId, number>;
  readonly liveEnvironmentIds: ReadonlySet<EnvironmentId>;
};
function preferredShells(input: ShellSources) {
  const clientEnvironmentIds = new Set(input.liveEnvironmentIds);
  for (const machine of input.aggregateMachines ?? []) {
    const clientSequence = input.clientSnapshotSequences?.get(machine.environmentId);
    // A newer cached snapshot carries removals too. Never infer freshness from the age of a surviving question.
    if (
      machine.state !== "online" &&
      machine.snapshotSequence !== undefined &&
      clientSequence !== undefined &&
      clientSequence > machine.snapshotSequence
    ) {
      clientEnvironmentIds.add(machine.environmentId);
    }
  }
  return clientEnvironmentIds;
}

export function mergeAssistantStatusBoards(
  input: Parameters<typeof mergeAssistantNeedsYou>[0] & {
    readonly aggregateBoards?: ReadonlyArray<AssistantStatusBoard> | null;
  },
): AssistantStatusBoard[] {
  const key = (environmentId: string, projectId: string) =>
    JSON.stringify([environmentId, projectId]);
  const boards = new Map<string, AssistantStatusBoard>();
  const inReach = (id: string) => input.reach === null || input.reach.includes(id);
  const preferred = preferredShells(input);
  for (const board of input.aggregateBoards ?? []) {
    if (!preferred.has(board.environmentId) && inReach(board.projectId))
      boards.set(key(board.environmentId, board.projectId), {
        ...board,
        statuses: board.statuses.filter(isStatusBoardVisible),
      });
  }
  // Preserve questions from an older home server which only returns items.
  if (!input.aggregateBoards) {
    for (const item of input.aggregateItems ?? []) {
      if (preferred.has(item.environmentId) || !inReach(item.projectId)) continue;
      const id = key(item.environmentId, item.projectId);
      const { status, ...source } = item;
      const board = boards.get(id);
      boards.set(id, { ...source, statuses: [...(board?.statuses ?? []), status] });
    }
  }
  for (const project of input.projects) {
    if (!isLiveProject(project) || !inReach(project.id)) continue;
    const id = key(project.environmentId, project.id);
    if (
      !preferred.has(project.environmentId) &&
      (input.aggregateBoards != null || input.aggregateItems !== null)
    )
      continue;
    boards.set(id, {
      environmentId: project.environmentId,
      machineLabel: input.machineLabels?.get(project.environmentId) ?? project.environmentId,
      projectId: project.id,
      projectTitle: project.title,
      ...(project.mark ? { mark: project.mark } : {}),
      coordinatorThreadId: project.assistant!.coordinatorThreadId,
      statuses: (project.assistant!.statuses ?? []).filter(isStatusBoardVisible),
      stale: !input.liveEnvironmentIds.has(project.environmentId),
    });
  }
  return [...boards.values()];
}

/**
 * Live client shells replace the aggregate for their entire environment, so
 * answered or removed questions disappear immediately. Other environments
 * come from the Assistant's server, including machines this client never
 * connected to. Cached client shells are only a fallback before that first
 * aggregate arrives or when their explicit source version is newer than a stale
 * aggregate for that same machine. Cached choices remain stale and non-actionable.
 */
export function mergeAssistantNeedsYou(input: {
  readonly projects: ReadonlyArray<EnvironmentProject>;
  readonly reach: ReadonlyArray<string> | null;
  readonly aggregateItems: ReadonlyArray<AssistantNeedsYouEntry> | null;
  readonly aggregateMachines?: ReadonlyArray<AssistantNeedsYouMachine>;
  readonly clientSnapshotSequences?: ReadonlyMap<EnvironmentId, number>;
  readonly liveEnvironmentIds: ReadonlySet<EnvironmentId>;
  readonly machineLabels?: ReadonlyMap<EnvironmentId, string>;
}): AssistantNeedsYouEntry[] {
  const items = new Map<string, AssistantNeedsYouEntry>();
  const clientEnvironmentIds = preferredShells(input);
  for (const item of input.aggregateItems ?? []) {
    if (clientEnvironmentIds.has(item.environmentId)) continue;
    if (input.reach !== null && !input.reach.includes(item.projectId)) continue;
    if (!isStatusNeedingUser(item.status)) continue;
    const key = assistantNeedsYouKey(item);
    const previous = items.get(key);
    if (previous === undefined || (previous.stale && !item.stale)) items.set(key, item);
  }

  const shellProjects =
    input.aggregateItems === null
      ? input.projects
      : input.projects.filter((project) => clientEnvironmentIds.has(project.environmentId));
  for (const { project, status } of collectNeedsYou(shellProjects, input.reach)) {
    const item: AssistantNeedsYouEntry = {
      environmentId: project.environmentId,
      machineLabel: input.machineLabels?.get(project.environmentId) ?? project.environmentId,
      projectId: project.id,
      projectTitle: project.title,
      ...(project.mark ? { mark: project.mark } : {}),
      coordinatorThreadId: project.assistant!.coordinatorThreadId,
      status,
      stale: !input.liveEnvironmentIds.has(project.environmentId),
    };
    items.set(assistantNeedsYouKey(item), item);
  }

  return [...items.values()].sort(compareAssistantDecisions);
}

/** Visible, unanswered Decide rows in the order shown by the Assistant Overview. */
export function selectAssistantDecisions(
  boards: readonly AssistantStatusBoard[],
): AssistantNeedsYouEntry[] {
  const entries: AssistantNeedsYouEntry[] = [];
  for (const board of boards) {
    for (const status of board.statuses) {
      if (
        !isStatusBoardVisible(status) ||
        statusKindOf(status) !== "decide" ||
        !status.decision ||
        status.decision.answeredAt !== undefined
      )
        continue;
      entries.push({
        environmentId: board.environmentId,
        projectId: board.projectId,
        projectTitle: board.projectTitle,
        ...(board.mark == null ? {} : { mark: board.mark }),
        machineLabel: board.machineLabel,
        ...(board.agentTitles === undefined ? {} : { agentTitles: board.agentTitles }),
        coordinatorThreadId: board.coordinatorThreadId,
        stale: board.stale,
        status: { ...status, decision: status.decision },
      });
    }
  }
  return entries.sort(compareAssistantDecisions);
}

export function assistantDecisionLabel(count: number, incomplete: boolean) {
  return `Assistant, ${count} open ${count === 1 ? "decision" : "decisions"}${incomplete ? ". Decision list may be stale or incomplete." : ""}`;
}

/** Keep the earliest deadlines first, then the most recently opened decisions. */
export function compareAssistantDecisions(
  a: AssistantNeedsYouEntry,
  b: AssistantNeedsYouEntry,
): number {
  const aDeadline = a.status.decision.deadline;
  const bDeadline = b.status.decision.deadline;
  if (aDeadline !== undefined && bDeadline === undefined) return -1;
  if (aDeadline === undefined && bDeadline !== undefined) return 1;
  if (aDeadline !== undefined && bDeadline !== undefined) {
    const deadlineOrder = aDeadline.localeCompare(bDeadline);
    if (deadlineOrder !== 0) return deadlineOrder;
  }
  return (
    b.status.decision.openedAt.localeCompare(a.status.decision.openedAt) ||
    assistantNeedsYouKey(a).localeCompare(assistantNeedsYouKey(b))
  );
}

/** Working workstreams across every live Project, newest first. */
export function collectMoving<P extends OrchestrationProjectShell>(
  projects: ReadonlyArray<P>,
  projectIds: ReadonlyArray<string> | null = null,
): AssistantMovingItem<P>[] {
  const items: AssistantMovingItem<P>[] = [];
  for (const project of projects) {
    if (!isLiveProject(project)) continue;
    if (projectIds !== null && !projectIds.includes(project.id)) continue;
    for (const status of sortProjectStatuses(project.assistant?.statuses ?? [])) {
      if (status.state !== "working" || status.decision !== undefined) continue;
      items.push({ project, status });
    }
  }
  return [...items].sort((a, b) => b.status.updatedAt.localeCompare(a.status.updatedAt));
}

/** The Assistant's own workstreams: what it is doing for the user. */
export function assistantWorkingOn(
  assistant: OrchestrationProjectShell | undefined,
): ProjectStatus[] {
  return sortProjectStatuses(assistant?.assistant?.statuses ?? []).filter(
    (status) => status.state === "working" || status.state === "queued",
  );
}

// ── Asks ───────────────────────────────────────────────────────────

export interface AssistantAskAnswer {
  readonly messageId: string;
  readonly text: string;
  readonly createdAt: string;
}

export interface AssistantAskTargetView {
  readonly projectId: string;
  readonly title: string;
  readonly coordinatorThreadId: string;
  readonly answer: AssistantAskAnswer | null;
}

export interface AssistantAskCard {
  readonly askId: string;
  readonly activityId: string;
  readonly question: string;
  /** Short and path-free, for lists; derived from the question for older asks. */
  readonly title: string;
  readonly createdAt: string;
  readonly targets: ReadonlyArray<AssistantAskTargetView>;
  readonly answeredCount: number;
}

const decodeAskPayload = Schema.decodeUnknownOption(AssistantAskActivityPayload);
const decodePingPayload = Schema.decodeUnknownOption(AssistantPingPayload);

/** Every ask the Assistant made in a thread, with the answers that came back. */
export function collectAskCards(
  activities: ReadonlyArray<OrchestrationThreadActivity>,
  messages: ReadonlyArray<
    Pick<OrchestrationMessage, "id" | "role" | "text" | "createdAt" | "source">
  >,
): AssistantAskCard[] {
  const answersByAsk = new Map<string, Map<string, AssistantAskAnswer>>();
  for (const message of messages) {
    if (message.role !== "user" || !isAgentPushMessageId(message.id)) continue;
    const askId = assistantAskIdOf(message.id);
    const from = message.source?.threadId;
    if (askId === null || from === undefined) continue;
    const byThread = answersByAsk.get(askId) ?? new Map<string, AssistantAskAnswer>();
    byThread.set(from, {
      messageId: message.id,
      text: assistantAskAnswerText(message.text),
      createdAt: message.createdAt,
    });
    answersByAsk.set(askId, byThread);
  }
  const cards: AssistantAskCard[] = [];
  for (const activity of activities) {
    if (activity.kind !== ASSISTANT_ASK_ACTIVITY_KIND) continue;
    const payload = decodeAskPayload(activity.payload);
    if (payload._tag === "None") continue;
    const answers = answersByAsk.get(payload.value.askId);
    const targets = payload.value.targets.map((target) => ({
      ...target,
      answer: answers?.get(target.coordinatorThreadId) ?? null,
    }));
    cards.push({
      askId: payload.value.askId,
      activityId: activity.id,
      question: payload.value.question,
      title: assistantAskTitle(payload.value.question, payload.value.title),
      createdAt: activity.createdAt,
      targets,
      answeredCount: targets.filter((target) => target.answer !== null).length,
    });
  }
  return cards;
}

/** Message ids of answers already shown inside an ask card, which the timeline can hide. */
export function askAnswerMessageIds(cards: ReadonlyArray<AssistantAskCard>): ReadonlySet<string> {
  const ids = new Set<string>();
  for (const card of cards) {
    for (const target of card.targets) {
      if (target.answer !== null) ids.add(target.answer.messageId);
    }
  }
  return ids;
}

export interface AssistantPing extends AssistantPingPayload {
  readonly activityId: string;
  readonly createdAt: string;
}

/** The Assistant's pings in a thread, newest first. */
export function collectPings(
  activities: ReadonlyArray<OrchestrationThreadActivity>,
): AssistantPing[] {
  const pings: AssistantPing[] = [];
  for (const activity of activities) {
    if (activity.kind !== ASSISTANT_PING_ACTIVITY_KIND) continue;
    const payload = decodePingPayload(activity.payload);
    if (payload._tag === "None") continue;
    pings.push({ ...payload.value, activityId: activity.id, createdAt: activity.createdAt });
  }
  return [...pings].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

/** "Good morning", "Good afternoon" or "Good evening" for a local hour. */
export function assistantGreeting(hour: number): string {
  if (hour < 12) return "Good morning";
  if (hour < 18) return "Good afternoon";
  return "Good evening";
}

/** No Assistant activity for this long and the home greets the user again. */
export const TODAY_HOME_AWAY_MS = 6 * 60 * 60 * 1000;

/**
 * The home covers the Today conversation only when it is empty or the user
 * has been away: no activity for TODAY_HOME_AWAY_MS before it opened.
 * Activity is the later of the newest message (either side) from before the
 * open and the user's last view of the Assistant in this client. Any message
 * after opening, or Show earlier chats, gives way to the conversation.
 */
export function showsTodayHome(input: {
  readonly today: boolean;
  readonly dismissed: boolean;
  readonly openedAt: number;
  /** When this client last had the Assistant open and visible, if known. */
  readonly lastViewedAt: number | null;
  readonly messages: ReadonlyArray<{ readonly createdAt: string }>;
}): boolean {
  if (!input.today || input.dismissed) return false;
  let lastActivity = input.lastViewedAt ?? Number.NEGATIVE_INFINITY;
  let before = 0;
  for (const message of input.messages) {
    const at = Date.parse(message.createdAt);
    if (at > input.openedAt) return false;
    before += 1;
    if (at > lastActivity) lastActivity = at;
  }
  if (before === 0) return true;
  return input.openedAt - lastActivity >= TODAY_HOME_AWAY_MS;
}
