import type { AssistantAskCard } from "@t3tools/client-runtime/state/assistant-home";
import { summaryDecisionCountAcrossProjects } from "@t3tools/client-runtime/state/projectSummary";
import {
  ASSISTANT_BRIEF_SCHEDULE_ID,
  SCHEDULE_MESSAGE_PREFIX,
  findGlobalAssistantProject,
  recommendedAnswerLabel,
  type AssistantStatusBoard,
  type EnvironmentId,
  type OrchestrationProjectShell,
  type ProjectStatus,
  type ProjectStatusDecision,
} from "@t3tools/contracts";
import { pendingDecisionCount } from "../projects/projectPhoneChrome.logic";

// Fork-owned. Pure view logic of the iPhone Assistant screen: which
// environment hosts it, the morning brief card, where ask cards sit in the
// feed, and the text a one-tap answer sends.

export { recommendedAnswerLabel as needsYouAnswerLabel };

/** `<statusId>@<revision>`: one version of one workstream's question. */
export function needsYouKey(
  status: Pick<ProjectStatus, "id">,
  decision: Pick<ProjectStatusDecision, "openedAt">,
): string {
  return `${status.id}@${Date.parse(decision.openedAt)}`;
}

// The overview already selects the same queue as the shared Summary count.
// Match sent keys only against that queue so stale answers never reduce the count.
export function pendingAssistantDecisionCount<T>(input: {
  readonly boards: ReadonlyArray<AssistantStatusBoard>;
  readonly decisions: ReadonlyArray<T>;
  readonly sentKeys: ReadonlySet<string>;
  readonly keyOf: (item: T) => string;
}): number {
  return input.sentKeys.size === 0
    ? summaryDecisionCountAcrossProjects(input.boards)
    : pendingDecisionCount(input.decisions, input.sentKeys, input.keyOf);
}

interface BriefMessage {
  readonly id: string;
  readonly role: string;
  readonly text: string;
  readonly createdAt: string;
}

export interface AssistantBrief {
  readonly messageId: string;
  readonly firstLine: string;
  readonly text: string;
  readonly createdAt: string;
}

/**
 * The latest morning brief: the Assistant's first reply after the newest
 * `cp-schedule:<projectId>:morning-brief:` prompt. Null until one exists in
 * the loaded window, or while the reply is still empty.
 */
export function latestAssistantBrief(
  messages: ReadonlyArray<BriefMessage>,
  projectId: string,
): AssistantBrief | null {
  const prefix = `${SCHEDULE_MESSAGE_PREFIX}${projectId}:${ASSISTANT_BRIEF_SCHEDULE_ID}:`;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const prompt = messages[index]!;
    if (prompt.role !== "user" || !prompt.id.startsWith(prefix)) continue;
    const reply = messages
      .slice(index + 1)
      .find((message) => message.role === "assistant" && message.text.trim().length > 0);
    if (reply === undefined) return null;
    const text = reply.text.trim();
    const firstLine =
      text
        .split("\n")
        .map((line) => line.trim())
        .find((line) => line.length > 0) ?? text;
    return { messageId: reply.id, firstLine, text, createdAt: reply.createdAt };
  }
  return null;
}

interface AnchorEntry {
  readonly id: string;
  readonly type: string;
  readonly createdAt: string;
  readonly message?: { readonly role: string };
}

/**
 * Feed entry id each ask card renders under: the first assistant message at
 * or after the ask, so the cards sit inside the reply that made them. An ask
 * whose reply has not arrived yet sits under the latest reply.
 */
export function anchorAskCards(
  feed: ReadonlyArray<AnchorEntry>,
  cards: ReadonlyArray<AssistantAskCard>,
): ReadonlyMap<string, ReadonlyArray<AssistantAskCard>> {
  const anchored = new Map<string, AssistantAskCard[]>();
  const last = feed.at(-1);
  if (last === undefined) return anchored;
  for (const card of cards) {
    const replies = feed.filter(
      (entry) => entry.type === "message" && entry.message?.role === "assistant",
    );
    // The reply that made the ask, else the latest reply: activity rows (pings,
    // tool groups) do not draw accessories, so a card never anchors to them.
    const anchor =
      replies.find((entry) => entry.createdAt >= card.createdAt) ?? replies.at(-1) ?? last;
    const list = anchored.get(anchor.id) ?? [];
    list.push(card);
    anchored.set(anchor.id, list);
  }
  return anchored;
}

/** Drops answer messages an ask card already shows. Keeps the array identity when none match. */
export function withoutAnsweredMessages<
  E extends { readonly type: string; readonly message?: { readonly id: string } },
>(feed: ReadonlyArray<E>, hiddenIds: ReadonlySet<string>): ReadonlyArray<E> {
  if (hiddenIds.size === 0) return feed;
  const kept = feed.filter(
    (entry) =>
      entry.type !== "message" || entry.message === undefined || !hiddenIds.has(entry.message.id),
  );
  return kept.length === feed.length ? feed : kept;
}

/**
 * Drops the ask activities that the ask cards replace, so the feed does not
 * show them twice as generic tool rows. A group left empty goes too.
 */
export function withoutAskActivities<
  E extends {
    readonly type: string;
    readonly activity?: { readonly id: string };
    readonly activities?: ReadonlyArray<{ readonly id: string }>;
  },
>(feed: ReadonlyArray<E>, askActivityIds: ReadonlySet<string>): ReadonlyArray<E> {
  if (askActivityIds.size === 0) return feed;
  let changed = false;
  const kept: E[] = [];
  for (const entry of feed) {
    if (entry.type === "activity" && entry.activity && askActivityIds.has(entry.activity.id)) {
      changed = true;
      continue;
    }
    if (entry.type === "activity-group" && entry.activities) {
      const activities = entry.activities.filter((activity) => !askActivityIds.has(activity.id));
      if (activities.length !== entry.activities.length) {
        changed = true;
        if (activities.length > 0) kept.push({ ...entry, activities });
        continue;
      }
    }
    kept.push(entry);
  }
  return changed ? kept : feed;
}

interface AssistantEnvironmentCandidate {
  readonly environmentId: EnvironmentId;
  readonly connected: boolean;
  readonly supportsAssistants: boolean;
  /** Its server config has arrived, so `supportsAssistants` is an answer, not a default. */
  readonly configKnown?: boolean;
}

/**
 * Where the Home row opens the Assistant: the environment that already hosts
 * it, else the first connected one whose server runs Projects. Null hides the row.
 */
export function pickAssistantEnvironment<
  P extends OrchestrationProjectShell & { readonly environmentId: EnvironmentId },
>(
  environments: ReadonlyArray<AssistantEnvironmentCandidate>,
  projects: ReadonlyArray<P>,
): { readonly environmentId: EnvironmentId; readonly project: P | null } | null {
  const usable = environments.filter((entry) => entry.connected && entry.supportsAssistants);
  for (const entry of usable) {
    const project = findGlobalAssistantProject(
      projects.filter((candidate) => candidate.environmentId === entry.environmentId),
    );
    if (project !== undefined) return { environmentId: entry.environmentId, project };
  }
  // Cold launch: Projects render from the cached shell before the environment
  // reconnects and sends its config. A cached Assistant shows at once (opening
  // it only needs its coordinator thread) instead of popping in a beat later.
  const cached = findGlobalAssistantProject(projects);
  if (cached !== undefined) return { environmentId: cached.environmentId, project: cached };
  const first = usable[0];
  return first === undefined ? null : { environmentId: first.environmentId, project: null };
}

/**
 * No Assistant yet and no environment has connected with its config (the
 * cold-launch window), so it may still turn up: Home holds the row's place
 * instead of shifting every Project down when it lands.
 */
export function isAssistantPending(
  environments: ReadonlyArray<AssistantEnvironmentCandidate>,
): boolean {
  return (
    environments.length > 0 &&
    environments.every((entry) => !entry.connected || entry.configKnown === false)
  );
}

/**
 * The Assistant overview (brief, Today, Decide, Your move) renders only once
 * the conversation has loaded. Before that the chat shows its own loading
 * state, so the launch never shows Today and Tasks ahead of the chat.
 */
export function assistantOverviewVisible(input: {
  readonly active: boolean;
  readonly hasEnvironment: boolean;
  readonly detailLoaded: boolean;
}): boolean {
  return input.active && input.hasEnvironment && input.detailLoaded;
}

/** "7:02 AM" in the device's locale. */
export function briefTimeLabel(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
}

/** The iPhone Assistant's greeting for a local hour: morning before noon, evening from 6 PM. */
export function assistantGreeting(hour: number): string {
  if (hour < 12) return "Good morning";
  if (hour < 18) return "Good afternoon";
  return "Good evening";
}

/**
 * Machines Summary on the Assistant is missing, for its one "Can't reach"
 * line: the Assistant's own when it can't be reached, peers it reports
 * offline, and boards only seen as old copies. A machine the phone reaches
 * directly is never listed.
 */
export function summaryUnreachableLabels(input: {
  readonly homeLabel: string | null;
  readonly homeUnavailable: boolean;
  readonly live: ReadonlySet<EnvironmentId>;
  readonly machines: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly label: string;
    readonly state: string;
  }>;
  readonly boards: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly machineLabel: string;
    readonly stale: boolean;
  }>;
}): ReadonlyArray<string> {
  return [
    ...(input.homeUnavailable ? [input.homeLabel ?? ""] : []),
    ...input.machines
      .filter((machine) => machine.state !== "online" && !input.live.has(machine.environmentId))
      .map((machine) => machine.label),
    ...input.boards
      .filter((board) => board.stale && !input.live.has(board.environmentId))
      .map((board) => board.machineLabel),
  ];
}
