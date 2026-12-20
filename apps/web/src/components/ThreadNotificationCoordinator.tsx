import { useAtomValue } from "@effect/atom-react";
import { useNavigate, useParams } from "@tanstack/react-router";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  diffScheduleRunAlerts,
  type ScheduleRunsSeen,
} from "@t3tools/client-runtime/state/schedules";
import { assistantThreadRole, type EnvironmentId, type ThreadId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { useCallback, useEffect, useRef } from "react";

import { getClientSettings, useClientSettings } from "../hooks/useSettings";
import { peekCachedThread } from "../state/threads";
import { resolveThreadNoticeCopy } from "../threadNoticeCopy";
import { addSidebarNotice } from "../sidebarNotices";
import { useRightPanelStore } from "../rightPanelStore";
import { useEnvironments } from "../state/environments";
import { environmentShell } from "../state/shell";
import {
  desktopNotificationIcon,
  hasDesktopNotifications,
  hasNotificationSound,
  playNotificationSound,
  setNotificationBadge,
  unlockNotificationAudio,
} from "../threadNotifications";
import { quietState, quietPreview } from "./quiet/quietThread.logic";
import { resolveSidebarThreadStatus } from "./Sidebar.logic";

export function ThreadNotificationCoordinator() {
  const { environments } = useEnvironments();
  const mode = useClientSettings((settings) => settings.notificationMode);
  const inAppNotificationsEnabled = useClientSettings(
    (settings) => settings.inAppNotificationsEnabled,
  );
  const pending = useRef(
    new Map<string, { environmentId: EnvironmentId; notification: Notification }>(),
  );
  const onNotification = useCallback((environmentId: EnvironmentId, notification: Notification) => {
    pending.current.get(notification.tag)?.notification.close();
    pending.current.set(notification.tag, { environmentId, notification });
    setNotificationBadge(pending.current.size);
  }, []);

  useEffect(() => {
    const activeIds = new Set(environments.map(({ environmentId }) => environmentId));
    const count = pending.current.size;
    for (const [tag, { environmentId, notification }] of pending.current) {
      if (activeIds.has(environmentId)) continue;
      notification.close();
      pending.current.delete(tag);
    }
    if (count !== pending.current.size) setNotificationBadge(pending.current.size);
  }, [environments]);

  useEffect(() => {
    const clear = () => {
      for (const { notification } of pending.current.values()) notification.close();
      pending.current.clear();
      setNotificationBadge(0);
    };
    clear();
    if (!hasDesktopNotifications(mode)) return;
    const unsubscribe = window.desktopBridge?.onNotificationBadgeClear?.(clear);
    window.addEventListener("focus", clear);
    return () => {
      unsubscribe?.();
      window.removeEventListener("focus", clear);
      clear();
    };
  }, [mode]);

  useEffect(() => {
    if (!hasNotificationSound(mode)) return;
    document.addEventListener("pointerdown", unlockNotificationAudio);
    document.addEventListener("keydown", unlockNotificationAudio);
    return () => {
      document.removeEventListener("pointerdown", unlockNotificationAudio);
      document.removeEventListener("keydown", unlockNotificationAudio);
    };
  }, [mode]);

  if (mode === "off" && !inAppNotificationsEnabled) return null;

  return environments.map((environment) => (
    <EnvironmentNotifications
      key={environment.environmentId}
      environmentId={environment.environmentId}
      onNotification={onNotification}
    />
  ));
}

function EnvironmentNotifications({
  environmentId,
  onNotification,
}: {
  environmentId: EnvironmentId;
  onNotification: (environmentId: EnvironmentId, notification: Notification) => void;
}) {
  const shell = useAtomValue(environmentShell.stateValueAtom(environmentId));
  const mode = useClientSettings((settings) => settings.notificationMode);
  const inAppNotificationsEnabled = useClientSettings(
    (settings) => settings.inAppNotificationsEnabled,
  );
  const navigate = useNavigate();
  const { environmentId: activeEnvironmentId, threadId: activeThreadId } = useParams({
    strict: false,
  });
  const previous = useRef(
    new Map<
      ThreadId,
      { attention: string | null; completion: number | null; alerts: readonly string[] | undefined }
    >(),
  );

  useEffect(() => {
    if (shell.status !== "live" || Option.isNone(shell.snapshot)) {
      // Preserve only rollup receipts across a reconnect. Other threads
      // still establish a fresh baseline on the first live snapshot.
      for (const [id, entry] of previous.current)
        if (entry.alerts === undefined) previous.current.delete(id);
      return;
    }
    const projects = new Map(shell.snapshot.value.projects.map((project) => [project.id, project]));
    const next = new Map<
      ThreadId,
      { attention: string | null; completion: number | null; alerts: readonly string[] | undefined }
    >();
    for (const thread of shell.snapshot.value.threads) {
      let status = resolveSidebarThreadStatus(thread);
      if (status === "ready" && thread.latestTurn?.state === "error") status = "failed";
      const prior = previous.current.get(thread.id);
      const attention =
        status === "input" || status === "approval" || status === "failed"
          ? `${thread.latestTurn?.turnId ?? ""}:${status}`
          : null;
      const project = projects.get(thread.projectId);
      const quiet = quietState(assistantThreadRole(project, thread.id), thread.quietThread);
      const alerts = quiet?.alertIds;
      const newAlert =
        quiet &&
        quiet.revision > quiet.readRevision &&
        alerts?.some((id) => !prior?.alerts?.includes(id))
          ? quietPreview(quiet, project?.assistant?.scope === "global")
          : undefined;
      const completedAt = Date.parse(thread.latestTurn?.completedAt ?? "");
      const completion =
        status === "ready" &&
        thread.latestTurn?.state === "completed" &&
        !(quiet && thread.latestTurn.quiet) &&
        Number.isFinite(completedAt)
          ? completedAt
          : (prior?.completion ?? null);
      next.set(thread.id, { attention, completion, alerts });
      if (!prior || thread.archivedAt !== null) continue;
      const kind =
        attention && attention !== prior.attention
          ? "input"
          : newAlert
            ? "input"
            : completion !== null && (prior.completion === null || completion > prior.completion)
              ? "completion"
              : null;
      if (!kind) continue;
      // A manager asked for this turn. Its result goes to the manager, whose reply alerts instead.
      if (kind === "completion" && thread.latestTurn?.replyTo && thread.latestTurn.quiet !== false)
        continue;
      const title =
        kind === "completion"
          ? "Thread completed"
          : status === "approval"
            ? "Approval needed"
            : status === "failed"
              ? "Thread failed"
              : "Input needed";

      const event =
        kind === "completion"
          ? "completion"
          : status === "approval" || status === "failed"
            ? status
            : "input";
      const alertText = attention ? undefined : newAlert;
      const copy = alertText
        ? { title: alertText, fullText: alertText, projectName: project?.title ?? "" }
        : resolveThreadNoticeCopy(thread, project, event, () =>
            peekCachedThread(environmentId, thread.id),
          );
      const showInApp =
        inAppNotificationsEnabled &&
        document.visibilityState === "visible" &&
        document.hasFocus() &&
        (activeEnvironmentId !== environmentId || activeThreadId !== thread.id);
      if (hasNotificationSound(mode) && (!showInApp || status === "failed")) {
        void playNotificationSound(kind, () =>
          hasNotificationSound(getClientSettings().notificationMode),
        );
      }
      if (showInApp) {
        const onOpen = () => {
          void navigate({
            to: "/$environmentId/$threadId",
            params: { environmentId, threadId: thread.id },
          });
        };
        // A coordinator's card leads with its Project and shows what it said; any other agent's
        // card leads with the thread and says what happened to it.
        const coordinator = assistantThreadRole(project, thread.id) === "coordinator";
        const statusLine =
          status === "failed"
            ? "Failed"
            : kind === "completion"
              ? "Finished"
              : status === "approval"
                ? "Needs your approval"
                : "Needs your answer";
        const quoted = coordinator && status !== "failed";
        addSidebarNotice({
          id: JSON.stringify([environmentId, thread.id]),
          kind: status === "failed" ? "failed" : kind === "completion" ? "success" : "needs-you",
          title: coordinator ? copy.projectName || thread.title : thread.title,
          body: quoted ? copy.fullText : statusLine,
          countable: !quoted,
          ...(project ? { mark: project } : {}),
          onOpen,
        });
        continue;
      }
      if (
        !hasDesktopNotifications(mode) ||
        (document.visibilityState === "visible" && document.hasFocus()) ||
        typeof Notification === "undefined" ||
        Notification.permission !== "granted"
      )
        continue;
      try {
        const icon = desktopNotificationIcon();
        const notification = new Notification(copy.title, {
          body: [
            kind === "input" && !alertText && copy.title !== title ? title : "",
            copy.projectName,
          ]
            .filter(Boolean)
            .join(" · "),
          tag: `${environmentId}:${thread.id}`,
          silent: true,
          ...(icon ? { icon } : {}),
        });
        onNotification(environmentId, notification);
        notification.addEventListener("click", () => {
          notification.close();
          window.focus();
          void navigate({
            to: "/$environmentId/$threadId",
            params: { environmentId, threadId: thread.id },
          });
        });
      } catch {
        // Some browsers expose Notification but reject desktop presentation.
      }
    }
    previous.current = next;
  }, [
    activeEnvironmentId,
    activeThreadId,
    environmentId,
    inAppNotificationsEnabled,
    mode,
    navigate,
    onNotification,
    shell,
  ]);

  // Missed schedules. A failed run already alerts as "Thread failed" above.
  const scheduleRuns = useRef<{
    readonly projects: readonly unknown[];
    readonly seen: ScheduleRunsSeen;
  } | null>(null);
  useEffect(() => {
    if (shell.status !== "live" || Option.isNone(shell.snapshot)) {
      scheduleRuns.current = null;
      return;
    }
    const { projects } = shell.snapshot.value;
    // Thread updates leave the project list as it was.
    if (scheduleRuns.current?.projects === projects) return;
    const { seen, alerts } = diffScheduleRunAlerts(scheduleRuns.current?.seen ?? null, projects);
    scheduleRuns.current = { projects, seen };
    for (const alert of alerts) {
      const coordinatorThreadId = projects.find((project) => project.id === alert.projectId)
        ?.assistant?.coordinatorThreadId;
      if (coordinatorThreadId === undefined) continue;
      const title = "Schedule missed";
      const body = `${alert.projectTitle} · ${alert.scheduleName}`;
      const openSchedules = () => {
        void navigate({
          to: "/$environmentId/$threadId",
          params: { environmentId, threadId: coordinatorThreadId },
        }).then(() =>
          useRightPanelStore
            .getState()
            .open(scopeThreadRef(environmentId, coordinatorThreadId), "schedules"),
        );
      };
      if (hasNotificationSound(mode)) {
        void playNotificationSound("input", () =>
          hasNotificationSound(getClientSettings().notificationMode),
        );
      }
      if (
        inAppNotificationsEnabled &&
        document.visibilityState === "visible" &&
        document.hasFocus()
      ) {
        const project = projects.find(({ id }) => id === alert.projectId);
        addSidebarNotice({
          id: JSON.stringify([environmentId, "schedule", alert.projectId, alert.scheduleId]),
          kind: "needs-you",
          title: alert.projectTitle,
          body: `${title}: ${alert.scheduleName}`,
          ...(project ? { mark: project } : {}),
          onOpen: openSchedules,
        });
        continue;
      }
      if (
        !hasDesktopNotifications(mode) ||
        (document.visibilityState === "visible" && document.hasFocus()) ||
        typeof Notification === "undefined" ||
        Notification.permission !== "granted"
      )
        continue;
      try {
        const icon = desktopNotificationIcon();
        const notification = new Notification(title, {
          body,
          tag: `${environmentId}:schedule:${alert.projectId}:${alert.scheduleId}`,
          silent: true,
          ...(icon ? { icon } : {}),
        });
        onNotification(environmentId, notification);
        notification.addEventListener("click", () => {
          notification.close();
          window.focus();
          openSchedules();
        });
      } catch {
        // Some browsers expose Notification but reject desktop presentation.
      }
    }
  }, [environmentId, inAppNotificationsEnabled, mode, navigate, onNotification, shell]);

  return null;
}
