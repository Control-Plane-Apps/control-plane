import { scopedThreadKey, scopeThreadRef } from "@cp/client-runtime/environment";
import {
  findGlobalAssistantProject,
  withoutGlobalAssistant,
} from "@cp/client-runtime/state/assistant-home";
import { hasHeldEnvironments } from "@cp/client-runtime/state/connections";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@cp/client-runtime/state/runtime";
import type { EnvironmentProject } from "@cp/client-runtime/state/shell";
import {
  DEFAULT_PROVIDER_INTERACTION_MODE,
  type EnvironmentId,
  statusDecisionButtonReplyText,
  type ProjectStatus,
  type RuntimeMode,
  type ThreadId,
} from "@cp/contracts";
import { useAtomValue } from "@effect/atom-react";
import { useNavigate } from "@tanstack/react-router";
import { useCallback, useMemo, useState } from "react";

import { environmentCatalog } from "~/connection/catalog";
import { newMessageId } from "~/lib/utils";
import { useEnvironment, useEnvironments, usePrimaryEnvironment } from "~/state/environments";
import { readThreadShell, useProjects } from "~/state/entities";
import { serverEnvironment } from "~/state/server";
import { threadEnvironment } from "~/state/threads";
import { useAtomCommand } from "~/state/use-atom-command";
import { buildThreadRouteParams } from "../../threadRoutes";
import { useQueuedMessageStore } from "~/queuedMessageStore";
import { toastManager } from "../ui/toast";

// Fork-owned. Hooks that find, open and act for the cross-Project Assistant.

/**
 * The Assistant's Project on whichever connected environment runs it: this
 * machine's first, else a linked machine the client is also connected to.
 * Exactly one server runs it; another server's archived copy never counts.
 */
export function useGlobalAssistantProject(): EnvironmentProject | null {
  const projects = useProjects();
  const environment = usePrimaryEnvironment();
  return useMemo(() => {
    const primaryId = environment?.environmentId ?? null;
    const primary = findGlobalAssistantProject(
      projects.filter((project) => project.environmentId === primaryId),
    );
    return primary ?? findGlobalAssistantProject(projects) ?? null;
  }, [environment, projects]);
}

/** The environment whose settings and machines the Assistant pages use: its home if connected, else this machine. */
export function useAssistantHomeEnvironment() {
  const project = useGlobalAssistantProject();
  const primary = usePrimaryEnvironment();
  const home = useEnvironment(project?.environmentId ?? null);
  return home ?? primary;
}

/** Every Project except the Assistant, across environments. */
export function useProjectsWithoutAssistant(): EnvironmentProject[] {
  const projects = useProjects();
  return useMemo(() => withoutGlobalAssistant(projects), [projects]);
}

/** Opens the Assistant, creating it on first use. */
export function useOpenAssistant() {
  const navigate = useNavigate();
  const primary = usePrimaryEnvironment();
  const { environments } = useEnvironments();
  const environment =
    primary ?? environments.find((entry) => entry.connection.phase === "connected") ?? null;
  const existing = useGlobalAssistantProject();
  // The Assistant may live on a machine that is not listed yet. Creating one
  // here before that is known would leave two.
  const mayExistElsewhere = hasHeldEnvironments(useAtomValue(environmentCatalog.catalogValueAtom));
  const ensure = useAtomCommand(serverEnvironment.assistantEnsure, { reportFailure: false });
  const [opening, setOpening] = useState(false);

  const open = useCallback(
    async (options?: { replace?: boolean; shouldNavigate?: () => boolean }) => {
      const go = (environmentId: EnvironmentId, threadId: ThreadId) =>
        options?.shouldNavigate?.() === false
          ? undefined
          : navigate({
              replace: options?.replace ?? false,
              to: "/$environmentId/$threadId",
              params: buildThreadRouteParams(scopeThreadRef(environmentId, threadId)),
            });
      if (existing?.assistant != null) {
        await go(existing.environmentId, existing.assistant.coordinatorThreadId);
        return true;
      }
      if (environment === null || mayExistElsewhere) return false;
      const environmentId = environment.environmentId;
      const settings = environment.serverConfig?.settings;
      if (!settings) return false;
      setOpening(true);
      const result = await ensure({
        environmentId,
        input: {
          modelSelection: settings.defaultModelSelection ?? settings.textGenerationModelSelection,
          runtimeMode: settings.defaultRuntimeMode,
        },
      });
      setOpening(false);
      if (result._tag === "Success") {
        await go(environmentId, result.value.threadId);
        return true;
      } else if (!isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        toastManager.add({
          type: "error",
          title: "Could not open the Assistant",
          description: error instanceof Error ? error.message : String(error),
        });
      }
      return false;
    },
    [ensure, environment, existing, mayExistElsewhere, navigate],
  );

  return {
    open,
    opening,
    existingThread: existing?.assistant != null,
    ready:
      existing?.assistant != null ||
      (!mayExistElsewhere && environment?.serverConfig?.settings != null),
    environmentId: environment?.environmentId ?? null,
  };
}

/**
 * Sends a message to a thread outside the one on screen, such as a
 * Project's coordinator when the user answers its Status question from the
 * Assistant.
 */
export function useSendToThread() {
  const startTurn = useAtomCommand(threadEnvironment.startTurn, { reportFailure: false });
  return useCallback(
    async (input: {
      readonly environmentId: EnvironmentId;
      readonly threadId: ThreadId;
      readonly text: string;
      readonly runtimeMode: RuntimeMode;
    }) => {
      const result = await startTurn({
        environmentId: input.environmentId,
        input: {
          threadId: input.threadId,
          message: { messageId: newMessageId(), role: "user", text: input.text, attachments: [] },
          runtimeMode: input.runtimeMode,
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          createdAt: new Date().toISOString(),
        },
      });
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        toastManager.add({
          type: "error",
          title: "Could not send",
          description: error instanceof Error ? error.message : String(error),
        });
        return false;
      }
      return result._tag === "Success";
    },
    [startTurn],
  );
}

/** Queue on the destination connection when its coordinator is busy, even if the Assistant server cannot reach it. */
export function useSendStatusDecision() {
  const navigate = useNavigate();
  const send = useSendToThread();
  return async (project: EnvironmentProject, status: ProjectStatus, answer: string) => {
    const threadId = project.assistant?.coordinatorThreadId;
    if (!threadId || !status.decision || status.decision.answeredAt !== undefined) return false;
    const ref = scopeThreadRef(project.environmentId, threadId);
    const coordinator = readThreadShell(ref);
    const text = statusDecisionButtonReplyText(status, status.decision, answer);
    if (
      coordinator &&
      coordinator.session?.status !== "running" &&
      coordinator.session?.status !== "starting"
    ) {
      return send({
        environmentId: project.environmentId,
        threadId,
        text,
        runtimeMode: coordinator.runtimeMode,
      });
    }
    const key = scopedThreadKey(ref);
    const queue = useQueuedMessageStore.getState();
    if (!queue.queuesByThreadKey[key]?.some((entry) => entry.prompt === text)) {
      queue.enqueue(key, {
        prompt: text,
        images: [],
        files: [],
        terminalContexts: [],
        previewAnnotations: [],
        reviewComments: [],
        submissionIntent: "foreground",
        createdAt: new Date().toISOString(),
      });
    }
    await navigate({ to: "/$environmentId/$threadId", params: buildThreadRouteParams(ref) });
    return true;
  };
}
