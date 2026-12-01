import type { SidebarRollupStatus } from "@t3tools/client-runtime/state/assistant-lists";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  hasUnseenCompletion,
  resolveSidebarThreadStatus,
} from "@t3tools/client-runtime/state/thread-status";
import { useCallback, useSyncExternalStore } from "react";
import { View } from "react-native";

import { cn } from "../../lib/cn";
import { getThreadVisitMap, subscribeThreadVisits } from "../../state/thread-visits";

const STATUS_DOTS = {
  approval: { label: "Approval", color: "bg-you" },
  input: { label: "Input", color: "bg-you" },
  working: { label: "Working", color: "bg-agent" },
  monitoring: { label: "Monitoring", color: "bg-agent" },
  failed: { label: "Failed", color: "bg-bad" },
  ready: { label: "Ready", color: null },
} as const;

const UNREAD_DOT = { label: "Unread completion", color: "bg-ok" } as const;

/** The static dot of a Project row or a collapsed section or folder. Null draws none. */
export function rollupDotColor(status: SidebarRollupStatus): string | null {
  if (status === null) return null;
  return status === "unread" ? UNREAD_DOT.color : STATUS_DOTS[status].color;
}

/** What that dot says to a screen reader; null when it draws none. */
export function rollupDotLabel(status: SidebarRollupStatus): string | null {
  if (status === null) return null;
  const dot = status === "unread" ? UNREAD_DOT : STATUS_DOTS[status];
  return dot.color === null ? null : dot.label;
}

export function useThreadStatusDot(thread: EnvironmentThreadShell) {
  const threadKey = `${thread.environmentId}:${thread.id}`;
  const getVisit = useCallback(() => getThreadVisitMap()[threadKey], [threadKey]);
  const lastVisitedAt = useSyncExternalStore(subscribeThreadVisits, getVisit);
  const status = resolveSidebarThreadStatus(thread);
  const unread = hasUnseenCompletion({ latestTurn: thread.latestTurn, lastVisitedAt });
  const dot = status === "ready" && unread ? UNREAD_DOT : STATUS_DOTS[status];
  return { ...dot, unread, lastVisitedAt };
}

const GROUPED_DOT_STYLE = { width: 7, height: 7, borderRadius: 3.5 } as const;

/**
 * The parent row announces the status alongside its title. `grouped` draws the
 * bare 7pt dot of the grouped Home cards instead of the 16pt slot.
 */
export function ThreadStatusDot({
  color,
  grouped = false,
}: {
  readonly color: string | null;
  readonly grouped?: boolean;
}) {
  const background = color ?? "bg-foreground-muted/40";
  if (grouped) {
    return (
      <View accessible={false} className={cn("shrink-0", background)} style={GROUPED_DOT_STYLE} />
    );
  }
  return (
    <View className="size-4 shrink-0 items-center justify-center" accessible={false}>
      <View className={cn("size-1.5 rounded-full", background)} />
    </View>
  );
}
