import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  hasUnseenCompletion,
  resolveSidebarThreadStatus,
} from "@t3tools/client-runtime/state/thread-status";
import { useCallback, useMemo, useSyncExternalStore } from "react";
import { Pressable, View } from "react-native";

import { AppText as Text } from "../../components/AppText";
import { StatusDot } from "../../components/FoundationSurfaces";
import { cn } from "../../lib/cn";
import { useThreadVisitMap } from "../../state/thread-visits";
import {
  groupProjectManagers,
  managerRunState,
  visibleWorkers,
  type AgentRunState,
} from "./projectManagers.logic";

// Fork-owned. The "Managers" part of the phone Project menu (boards
// Clean-Phone-1 to 4): each manager row expands into a card of its workers,
// finished first, then working, then "N more". Which managers are open
// survives closing the menu, so reopening it from a worker's thread shows the
// same list.

interface OpenState {
  readonly expanded: ReadonlySet<string>;
  readonly showAll: ReadonlySet<string>;
}

const EMPTY_OPEN: OpenState = { expanded: new Set(), showAll: new Set() };
const openByProject = new Map<string, OpenState>();
const listeners = new Set<() => void>();

function subscribeOpen(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function toggleIn(set: ReadonlySet<string>, id: string): ReadonlySet<string> {
  const next = new Set(set);
  if (next.has(id)) next.delete(id);
  else next.add(id);
  return next;
}

function updateOpen(projectKey: string, update: (state: OpenState) => OpenState) {
  openByProject.set(projectKey, update(openByProject.get(projectKey) ?? EMPTY_OPEN));
  for (const listener of listeners) listener();
}

function runStateOf(
  thread: EnvironmentThreadShell,
  visits: Readonly<Record<string, string>>,
): AgentRunState {
  const status = resolveSidebarThreadStatus(thread);
  if (status === "working" || status === "monitoring") return "working";
  const lastVisitedAt = visits[`${thread.environmentId}:${thread.id}`];
  return status === "ready" && hasUnseenCompletion({ latestTurn: thread.latestTurn, lastVisitedAt })
    ? "finished"
    : null;
}

function RunDot(props: { readonly state: AgentRunState }) {
  if (props.state === "working") return <StatusDot size={8} />;
  if (props.state === "finished") return <StatusDot state="done" size={8} />;
  return null;
}

function spoken(title: string, state: AgentRunState) {
  return state === "working"
    ? `${title}, Working`
    : state === "finished"
      ? `${title}, Finished`
      : title;
}

export function ProjectManagersSection(props: {
  readonly projectKey: string;
  /** The Project's agents in menu order (coordinator excluded). */
  readonly agents: ReadonlyArray<EnvironmentThreadShell>;
  /** Agents in `agents` that are settled: not listed, but still link workers to managers. */
  readonly settled: ReadonlySet<EnvironmentThreadShell>;
  readonly onOpenThread: (thread: EnvironmentThreadShell) => void;
}) {
  const { projectKey, onOpenThread } = props;
  const visits = useThreadVisitMap();
  const getOpen = useCallback(() => openByProject.get(projectKey) ?? EMPTY_OPEN, [projectKey]);
  const open = useSyncExternalStore(subscribeOpen, getOpen);
  const stateOf = useCallback(
    (thread: EnvironmentThreadShell) => runStateOf(thread, visits),
    [visits],
  );
  const groups = useMemo(
    () => groupProjectManagers(props.agents, stateOf, (thread) => props.settled.has(thread)),
    [props.agents, props.settled, stateOf],
  );
  if (groups.length === 0) return null;

  return (
    <View>
      <Text className="pt-6 pb-1.5 text-[15px] leading-5 text-foreground-muted">Managers</Text>
      {groups.map(({ manager, workers }) => {
        const id = String(manager.id);
        const state = managerRunState(stateOf(manager), workers, stateOf);
        const expandable = workers.length > 0;
        const expanded = expandable && open.expanded.has(id);
        const { shown, more } = visibleWorkers(workers, open.showAll.has(id));
        return (
          <View key={id}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={spoken(manager.title, state)}
              accessibilityHint={
                expandable ? "Shows its workers. Long press opens the manager." : undefined
              }
              accessibilityState={expandable ? { expanded } : undefined}
              className="min-h-[46px] flex-row items-center gap-2.5"
              onPress={() =>
                expandable
                  ? updateOpen(projectKey, (current) => ({
                      ...current,
                      expanded: toggleIn(current.expanded, id),
                    }))
                  : onOpenThread(manager)
              }
              onLongPress={expandable ? () => onOpenThread(manager) : undefined}
              style={({ pressed }) => ({ opacity: pressed ? 0.6 : 1 })}
            >
              <Text
                className={cn(
                  "min-w-0 flex-1 text-[17px] leading-[22px]",
                  state === null ? "text-ink-40" : "text-foreground",
                )}
                numberOfLines={1}
              >
                {manager.title}
              </Text>
              <RunDot state={state} />
            </Pressable>
            {expanded ? (
              <View
                className="-mx-3 mt-0.5 mb-1.5 rounded-2xl border border-hairline bg-card p-1"
                style={{ borderCurve: "continuous" }}
              >
                {shown.map((worker) => {
                  const workerState = stateOf(worker);
                  return (
                    <Pressable
                      key={String(worker.id)}
                      accessibilityRole="button"
                      accessibilityLabel={spoken(worker.title, workerState)}
                      className="min-h-[42px] flex-row items-center gap-2.5 rounded-xl px-2"
                      onPress={() => onOpenThread(worker)}
                      style={({ pressed }) => ({ opacity: pressed ? 0.6 : 1 })}
                    >
                      <Text
                        className="min-w-0 flex-1 text-[17px] leading-[22px] text-foreground-secondary"
                        numberOfLines={1}
                      >
                        {worker.title}
                      </Text>
                      <RunDot state={workerState} />
                    </Pressable>
                  );
                })}
                {more > 0 ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={`${more} more workers`}
                    className="min-h-[42px] flex-row items-center rounded-xl px-2"
                    onPress={() =>
                      updateOpen(projectKey, (current) => ({
                        ...current,
                        showAll: toggleIn(current.showAll, id),
                      }))
                    }
                    style={({ pressed }) => ({ opacity: pressed ? 0.6 : 1 })}
                  >
                    <Text className="text-[17px] leading-[22px] text-ink-40">{more} more</Text>
                  </Pressable>
                ) : null}
              </View>
            ) : null}
          </View>
        );
      })}
    </View>
  );
}
