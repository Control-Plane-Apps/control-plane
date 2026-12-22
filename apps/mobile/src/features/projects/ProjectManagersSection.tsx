import type { EnvironmentProject, EnvironmentThreadShell } from "@cp/client-runtime/state/shell";
import { SIDEBAR_TITLE_LABEL } from "@cp/client-runtime/state/thread-status";
import { SymbolView } from "../../components/AppSymbol";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { useCallback, useMemo, useSyncExternalStore } from "react";
import { Pressable, View } from "react-native";

import { AppText as Text } from "../../components/AppText";
import { StatusDot } from "../../components/FoundationSurfaces";
import { cn } from "../../lib/cn";
import { useThreadVisitMap } from "../../state/thread-visits";
import {
  groupProjectManagers,
  menuRunState,
  managerRows,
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
  readonly idleOpen: boolean;
  readonly expanded: ReadonlySet<string>;
  readonly showAll: ReadonlySet<string>;
}

const EMPTY_OPEN: OpenState = { idleOpen: false, expanded: new Set(), showAll: new Set() };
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

function RunDot(props: { readonly state: AgentRunState }) {
  if (props.state === "needs-you" || props.state === "failed")
    return (
      <Text className="text-[13px] text-foreground-muted">{SIDEBAR_TITLE_LABEL[props.state]}</Text>
    );
  if (props.state === "working") return <StatusDot size={8} />;
  if (props.state === "finished") return <StatusDot state="done" size={8} />;
  return null;
}

function spoken(title: string, state: AgentRunState) {
  return state ? `${title}, ${SIDEBAR_TITLE_LABEL[state]}` : title;
}

export function ProjectManagersSection(props: {
  readonly project: EnvironmentProject;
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
    (thread: EnvironmentThreadShell) =>
      menuRunState(thread, visits[scopedThreadKey(thread.environmentId, thread.id)], props.project),
    [visits, props.project],
  );
  const rows = useMemo(
    () =>
      managerRows(
        groupProjectManagers(props.agents, stateOf, (thread) => props.settled.has(thread)),
        stateOf,
        open.idleOpen,
      ),
    [props.agents, props.settled, stateOf, open.idleOpen],
  );
  if (!rows.length) return null;

  return (
    <View>
      <Text className="pt-6 pb-1.5 text-[15px] leading-5 text-foreground-muted">Managers</Text>
      {rows.map((row) => {
        if ("idleCount" in row)
          return (
            <Pressable
              key="idle-disclosure"
              accessibilityRole="button"
              accessibilityLabel={`${row.idleCount} idle managers`}
              accessibilityState={{ expanded: open.idleOpen }}
              className="min-h-[44px] flex-row items-center gap-2"
              onPress={() =>
                updateOpen(projectKey, (current) => ({ ...current, idleOpen: !current.idleOpen }))
              }
            >
              <Text className="text-[15px] text-foreground-muted">{row.idleCount} idle</Text>
              <SymbolView
                name={open.idleOpen ? "chevron.up" : "chevron.down"}
                size={12}
                tintColorClassName="accent-icon-subtle"
              />
            </Pressable>
          );
        const { manager, workers } = row;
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
                  state === null && !workers.some((worker) => stateOf(worker) !== null)
                    ? "text-ink-40"
                    : "text-foreground",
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
