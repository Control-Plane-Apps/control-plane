import { statusQuestionTagFor } from "./statusReplyStore";
import type { ScopedProjectRef, StatusUpdatingResult, ThreadId } from "@cp/contracts";
import { useAtomValue } from "@effect/atom-react";
import { Atom } from "effect/unstable/reactivity";
import { useCallback, useMemo } from "react";
import { serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";
import { environmentSession } from "~/state/session";
import { canWriteStatusCard } from "./statusCard.logic";
import type { CardActions } from "./StatusCard";

const noSession = Atom.make(null);
const idle: typeof StatusUpdatingResult.Type = { ids: [] };

export function useStatusCardActions(
  project: ScopedProjectRef | null,
  coordinatorThreadId: ThreadId | undefined,
  desktopPrimary: boolean,
  supportsCard: boolean,
  supportsReplies: boolean,
  legacy: NonNullable<CardActions["legacy"]>,
): CardActions {
  const history = useAtomCommand(serverEnvironment.statusHistory, { reportFailure: false });
  const move = useAtomCommand(serverEnvironment.statusMove);
  const submit = useAtomCommand(serverEnvironment.statusSubmit);
  const live = useMemo(
    () =>
      Atom.make((get) => {
        if (!project || !supportsCard) return idle;
        const result = get(
          serverEnvironment.statusUpdating({
            environmentId: project.environmentId,
            input: { projectId: project.projectId },
          }),
        );
        return result._tag === "Success" ? result.value : idle;
      }),
    [project, supportsCard],
  );
  const { ids: updating, paused } = useAtomValue(live);
  const state = paused ? { updating, paused } : { updating };
  const load = useCallback(
    async (statusId: string, before?: number) => {
      if (!project) return { updates: [] };
      const result = await history({
        environmentId: project.environmentId,
        input: { ...project, statusId, limit: 3, ...(before === undefined ? {} : { before }) },
      });
      if (result._tag === "Failure") throw result.cause;
      return result.value;
    },
    [history, project],
  );
  const session = useAtomValue(
    project && !desktopPrimary
      ? environmentSession.sessionStateValueAtom(project.environmentId)
      : noSession,
  );
  const canWrite = canWriteStatusCard(project !== null, desktopPrimary, session);
  if (!project) return state;
  if (!supportsCard) {
    return coordinatorThreadId && canWrite ? { ...state, legacy } : state;
  }
  if (!coordinatorThreadId || !canWrite) {
    return { ...state, history: load };
  }
  const { environmentId } = project;
  return {
    ...state,
    history: load,
    ...(supportsReplies
      ? {
          reply: async (row, text, id) => {
            const tag = statusQuestionTagFor(row);
            const result = await submit({
              environmentId,
              input: {
                ...project,
                coordinatorThreadId,
                statusId: tag.statusId!,
                reply: { id, text },
              },
            });
            if (result._tag === "Failure") throw result.cause;
            return result.value;
          },
        }
      : {}),
    move: async (row, nextDeploy) => {
      const result = await move({
        environmentId,
        input: { ...project, statusId: row.id, updatedAt: row.updatedAt, nextDeploy },
      });
      if (result._tag === "Failure") throw result.cause;
    },
    answer: async (row, answers) => {
      const result = await submit({
        environmentId,
        input: { ...project, statusId: row.id, coordinatorThreadId, answers },
      });
      if (result._tag === "Failure") throw result.cause;
      // Both immediate delivery and queued delivery confirm the complete batch.
      return result.value;
    },
  };
}
