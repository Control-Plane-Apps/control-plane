/**
 * `project.status.track`: the app's own writes to a Status line. Pure and
 * server only. A fact is history and leaves the line exactly as it is. A line
 * that shipped or was closed takes nothing more. The app never moves a line between tabs, and no write
 * touches a question, an answer, a user action or an outcome.
 */
import {
  PROJECT_STATUS_AGENTS_MAX,
  PROJECT_STATUS_DETAIL_MAX,
  isStatusProgress,
  statusKindOf,
  type OrchestrationCommand,
  type OrchestrationReadModel,
  type ProjectStatus,
  type ProjectStatusUpdate,
} from "@cp/contracts";
import type * as Crypto from "effect/Crypto";
import * as Effect from "effect/Effect";
import type * as PlatformError from "effect/PlatformError";

import { OrchestrationCommandInvariantError } from "./Errors.ts";
import { withEventBase, type PlannedOrchestrationEvent } from "./eventBase.ts";
import { applyStatusUpsert, type StatusPlacement } from "./statusDecider.ts";

type StatusTrackCommand = Extract<OrchestrationCommand, { type: "project.status.track" }>;

/** The agents a track command puts on a line, for the engine's placement check. */
export function statusTrackAgents(command: StatusTrackCommand) {
  return command.track.kind === "link" || command.track.kind === "add" ? command.track.agents : [];
}

/** Text the board would hide is refused, so a write is never silently invisible. */
function readable(text: string) {
  return (
    text.length <= PROJECT_STATUS_DETAIL_MAX &&
    [...new Intl.Segmenter("en", { granularity: "sentence" }).segment(text)].length <= 2 &&
    isStatusProgress(text)
  );
}

function waitsOnUser(status: ProjectStatus) {
  const kind = statusKindOf(status);
  return (
    kind === "your-move" ||
    (kind === "decide" && !status.decision?.answeredAt) ||
    (status.decision !== undefined && !status.decision.answeredAt) ||
    status.questions?.some((question) => !question.answeredAt) === true
  );
}

/** The line and history entry one track command produces, or why it is refused. */
function track(
  readModel: OrchestrationReadModel,
  command: StatusTrackCommand,
  placements: readonly StatusPlacement[],
): { readonly status: ProjectStatus; readonly text?: string } | string {
  const project = readModel.projects.find((entry) => entry.id === command.projectId);
  const board = project?.assistant;
  if (
    !project ||
    project.deletedAt !== null ||
    !board ||
    board.archivedAt != null ||
    board.retiredAt != null ||
    board.scope === "global"
  )
    return `Project '${command.projectId}' has no active Status board here.`;
  const statuses = board.statuses ?? [];
  const stored = statuses.find((status) => status.id === command.statusId);
  const { track: change, createdAt: now } = command;
  const text =
    change.kind === "fact" ? change.text : change.kind === "link" ? undefined : change.reason;
  if (text !== undefined && !readable(text))
    return "An update needs one or two plain sentences without internal details.";
  const others = new Set(
    statuses.flatMap((status) =>
      status.id === command.statusId || status.dismissedAt !== undefined
        ? []
        : (status.agents ?? []),
    ),
  );
  if (statusTrackAgents(command).some((agent) => others.has(agent)))
    return "An agent is already on another workstream.";
  const upsert = { readModel, projectId: command.projectId, statuses, placements, now };

  if (change.kind === "add") {
    if (stored) return `There is already a workstream '${command.statusId}'.`;
    if (command.expectedRevision !== null) return "A new workstream has no earlier revision.";
    const added = applyStatusUpsert({
      ...upsert,
      change: {
        kind: "upsert",
        id: command.statusId,
        title: change.title,
        summary: change.summary,
        statusKind: "in-progress",
        nextDeploy: false,
        ...(change.agents.length ? { agents: change.agents } : {}),
      },
    });
    return typeof added === "string" ? added : { status: added, text: change.reason };
  }

  if (!stored) return `There is no workstream '${command.statusId}'.`;
  if (stored.scheduleId !== undefined) return "That workstream belongs to a schedule.";
  if (stored.closed !== undefined) return "That workstream is closed.";
  if (change.kind === "fact") return { status: stored, text: change.text };
  if (stored.dismissedAt !== undefined) return "That workstream is no longer on the board.";

  if (command.expectedRevision !== stored.updatedAt)
    return "The workstream changed during this update.";
  if (waitsOnUser(stored)) return "This workstream waits on the user.";
  if (stored.state === "done" || stored.kind === "done") return "This workstream is done.";
  const agents = [...new Set([...(stored.agents ?? []), ...change.agents])];
  const added = agents.slice(new Set(stored.agents).size);
  if (!added.length) return "Those agents are already on this workstream.";
  if (agents.length > PROJECT_STATUS_AGENTS_MAX)
    return `A workstream lists at most ${PROJECT_STATUS_AGENTS_MAX} agents.`;
  // Check only the new agents: one already listed may have finished and gone since.
  const checked = applyStatusUpsert({
    ...upsert,
    change: { kind: "upsert", id: stored.id, agents: added },
  });
  return typeof checked === "string"
    ? checked
    : { status: { ...stored, agents, updatedAt: checked.updatedAt } };
}

export const decideStatusTrack = Effect.fn("decideStatusTrack")(function* (
  readModel: OrchestrationReadModel,
  command: StatusTrackCommand,
  placements: readonly StatusPlacement[] = [],
): Effect.fn.Return<
  PlannedOrchestrationEvent,
  OrchestrationCommandInvariantError | PlatformError.PlatformError,
  Crypto.Crypto
> {
  const next = track(readModel, command, placements);
  if (typeof next === "string")
    return yield* new OrchestrationCommandInvariantError({
      commandType: command.type,
      detail: next,
    });
  const base = yield* withEventBase({
    aggregateKind: "project",
    aggregateId: command.projectId,
    occurredAt: command.createdAt,
    commandId: command.commandId,
  });
  const update: ProjectStatusUpdate | undefined =
    next.text === undefined
      ? undefined
      : { actor: "status-model", at: command.createdAt, text: next.text };
  return {
    ...base,
    type: "project.status-updated",
    payload: {
      projectId: command.projectId,
      statusId: command.statusId,
      status: next.status,
      ...(update ? { update } : {}),
    },
  };
});
