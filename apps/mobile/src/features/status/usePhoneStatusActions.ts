import { squashAtomCommandFailure, type AtomCommandResult } from "@cp/client-runtime/state/runtime";
import type { ProjectStatus } from "@cp/contracts";
import { useCallback, useMemo } from "react";
import { useEnvironmentPresentation } from "../../state/presentation";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import type { AssistantFeedTimeline } from "../projects/useAssistantThreadView";
import { statusReplyTagFor } from "./projectStatus.logic";
import type { PhoneStatusActions } from "./PhoneStatusCard";

const quiet = { reportFailure: false, reportDefect: false };

function value<A, E>(result: AtomCommandResult<A, E>): A {
  if (result._tag !== "Success") throw squashAtomCommandFailure(result);
  return result.value;
}

// Coordinator threads belong to the project's environment even when its workers run elsewhere.
export function usePhoneStatusActions(
  project: AssistantFeedTimeline["project"] | null,
): PhoneStatusActions & { legacyHost: { label: string; online: boolean } | null } {
  const { presentation } = useEnvironmentPresentation(project?.environmentId ?? null);
  const host = presentation?.serverConfig?.environment;
  const online = presentation?.connection.phase === "connected";
  const supported = online && host?.capabilities.statusCard === true;
  const history = useAtomCommand(serverEnvironment.statusHistory, quiet);
  const move = useAtomCommand(serverEnvironment.statusMove, quiet);
  const answer = useAtomCommand(serverEnvironment.statusSubmit, quiet);
  const live = useEnvironmentQuery(
    supported && project
      ? serverEnvironment.statusUpdating({
          environmentId: project.environmentId,
          input: { projectId: project.id },
        })
      : null,
  );
  const updating = useMemo(
    () => new Set(supported && !live.error ? live.data?.ids : []),
    [supported, live.data, live.error],
  );
  const paused = supported && !live.error ? live.data?.paused : undefined;
  const environmentId = project?.environmentId;
  const projectId = project?.id;
  const coordinatorThreadId = project?.assistant?.coordinatorThreadId;
  const label = host?.label ?? presentation?.entry.target.label ?? "the paired machine";
  const target = useCallback(
    (status: ProjectStatus) => {
      if (!online || !environmentId || !projectId) throw new Error(`${label} isn't reachable.`);
      if (!supported) throw new Error(`Update Control Plane on ${label} to use this.`);
      return { environmentId, projectId, statusId: status.id };
    },
    [environmentId, projectId, supported, online, label],
  );
  const read = useCallback(
    async (status: ProjectStatus, before?: number) => {
      if (!supported) return { updates: [] };
      const input = target(status);
      return value(
        await history({
          environmentId: input.environmentId,
          input: { ...input, limit: 4, ...(before === undefined ? {} : { before }) },
        }),
      );
    },
    [history, supported, target],
  );
  return {
    scope: JSON.stringify([environmentId, projectId, coordinatorThreadId]),
    ...(host?.capabilities.statusLineReply
      ? {
          reply: async (status, text, id) => {
            const input = target(status);
            if (!coordinatorThreadId) throw new Error("The coordinator is unavailable.");
            const tag = statusReplyTagFor(status, "ask");
            return value(
              await answer({
                environmentId: input.environmentId,
                input: {
                  ...input,
                  statusId: tag.statusId!,
                  coordinatorThreadId,
                  reply: { id, text },
                },
              }),
            );
          },
        }
      : {}),
    legacyHost: host?.capabilities.statusCard === true ? null : { label, online },
    updating,
    ...(paused ? { paused } : {}),
    history: read,
    async move(status, nextDeploy) {
      const input = target(status);
      value(
        await move({
          environmentId: input.environmentId,
          input: { ...input, nextDeploy, updatedAt: status.updatedAt },
        }),
      );
    },
    async answer(status, answers) {
      const input = target(status);
      if (!coordinatorThreadId) throw new Error(`${label} isn't reachable.`);
      value(
        await answer({
          environmentId: input.environmentId,
          input: { ...input, coordinatorThreadId, answers },
        }),
      );
    },
  };
}
