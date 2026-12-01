import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { tasksForStatus } from "@t3tools/client-runtime/state/projects";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  answeredLabel,
  isAutoAcceptArmed,
  isStatusAutoHidden,
  type ProjectStatus,
  statusStallMinutesOf,
  type StatusStall,
  type ThreadId,
} from "@t3tools/contracts";
import { useMemo, useRef, useState, type ReactNode } from "react";
import { Alert, Pressable, ScrollView, View, type ScrollViewProps } from "react-native";

import { SymbolView } from "../../components/AppSymbol";
import { AppText as Text } from "../../components/AppText";
import { ControlPill } from "../../components/ControlPill";
import { ThemedSwitch } from "../../components/ThemedSwitch";
import { useMinuteNow } from "../../lib/useMinuteNow";
import { cn } from "../../lib/cn";
import { scopedProjectKey, scopedThreadKey } from "../../lib/scopedEntities";
import { useServerConfigs, useThreadShells } from "../../state/entities";
import { projectEnvironment } from "../../state/projects";
import { useAtomCommand } from "../../state/use-atom-command";
import { useThreadOutboxMessages } from "../../state/use-thread-outbox";
import { ShimmeringWorkContent } from "../threads/thread-work-log";
import { useMobileTasks } from "../tasks/useMobileTasks";
import { RowSeparator, symbol, UndoBanner, useTaskPalette, useUndoNotice } from "../tasks/taskUi";
import {
  ASK_FOR_UPDATE_PROMPT,
  applyStatusDismissals,
  STATUS_GROUP_LABEL,
  canToggleAutoAccept,
  describeDecisionDeadline,
  describeLiveAgent,
  formatDeadlineShort,
  formatElapsed,
  formatStatusAge,
  groupProjectStatuses,
  HOLD_BUTTON_LABEL,
  isStatusStale,
  isRecommendationPending,
  recommendationButtonLabel,
  recommendationKey,
  statusDecisionButtonReplyText,
  showsFullRecommendation,
  statusReplyPlacement,
  statusReplyTagFor,
  statusStallFor,
  type StatusGroup,
  type StatusReplyTag,
} from "./projectStatus.logic";
import { sendThreadMessage } from "./statusReplyStore";

// Fork-owned. The coordinator's Status board on phone (full screen) and iPad
// (beside the thread): Needs you, In progress, Queued, Done, one tap to answer.

export interface ProjectStatusPanelProps {
  readonly project: EnvironmentProject;
  /** Opens the coordinator composer with this workstream as the reply context. */
  readonly onReply: (tag: StatusReplyTag, draft?: string) => void;
  readonly onOpenThread: (threadId: ThreadId) => void;
  readonly contentInsetAdjustmentBehavior?: ScrollViewProps["contentInsetAdjustmentBehavior"];
  readonly header?: ReactNode;
  readonly sectionAction?: ReactNode;
}

export function ProjectStatusPanel(props: ProjectStatusPanelProps) {
  const { project } = props;
  const now = useMinuteNow();
  const statuses = project.assistant?.statuses ?? [];
  const hiddenCount = statuses.filter(
    (status) => status.dismissedAt !== undefined || isStatusAutoHidden(status, now),
  ).length;
  const coordinatorThreadId = project.assistant?.coordinatorThreadId ?? null;
  const threads = useThreadShells();
  const threadsById = useMemo(() => new Map(threads.map((t) => [t.id, t])), [threads]);
  const stallMinutes = statusStallMinutesOf(
    useServerConfigs().get(project.environmentId)?.settings?.statusStallMinutes,
  );
  // Rows claiming work no agent is doing, by id, as of this minute.
  const stalls = useMemo(() => {
    const byId = new Map<string, StatusStall>();
    for (const status of statuses) {
      const stall = statusStallFor(status, threadsById, now, stallMinutes);
      if (stall !== null) byId.set(status.id, stall);
    }
    return byId;
  }, [now, stallMinutes, statuses, threadsById]);
  const groups = useMemo(
    () => groupProjectStatuses(statuses, new Set(stalls.keys()), now),
    [now, stalls, statuses],
  );
  const { tasks } = useMobileTasks();
  const outbox = useThreadOutboxMessages();
  const queuedTexts = useMemo(
    () =>
      coordinatorThreadId === null
        ? []
        : (outbox[scopedThreadKey(project.environmentId, coordinatorThreadId)] ?? []).map(
            (message) => message.text,
          ),
    [coordinatorThreadId, outbox, project.environmentId],
  );
  // One-tap answers sent from here, until the server marks the decision answered.
  const [sentKeys, setSentKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
  const [busy, setBusy] = useState<ReadonlySet<string>>(() => new Set());
  const undo = useUndoNotice();
  const automate = useAtomCommand(projectEnvironment.automateStatus, { reportFailure: false });
  const dismiss = useAtomCommand(projectEnvironment.dismissStatus, { reportFailure: false });

  const mark = (key: string, on: boolean) =>
    setBusy((current) => {
      const next = new Set(current);
      if (on) next.add(key);
      else next.delete(key);
      return next;
    });

  const reportFailure = (title: string, result: unknown, fallback: string) => {
    if (isAtomCommandInterrupted(result as never)) return;
    const error = squashAtomCommandFailure(result as never);
    Alert.alert(title, error instanceof Error ? error.message : fallback);
  };

  const inFlight = useRef(new Set<string>());
  const answerDecision = async (status: ProjectStatus, label: string) => {
    const decision = status.decision;
    if (decision === undefined || decision.answeredAt !== undefined || coordinatorThreadId === null)
      return;
    const key = recommendationKey(status, decision);
    if (inFlight.current.has(key) || isRecommendationPending({ status, queuedTexts, sentKeys }))
      return;
    inFlight.current.add(key);
    setSentKeys((current) => new Set(current).add(key));
    try {
      await sendThreadMessage({
        environmentId: project.environmentId,
        threadId: coordinatorThreadId,
        text: statusDecisionButtonReplyText(status, decision, label),
      });
    } catch {
      setSentKeys((current) => {
        const next = new Set(current);
        next.delete(key);
        return next;
      });
      Alert.alert(`Could not answer ${status.title}`, "Try again in a moment.");
    } finally {
      inFlight.current.delete(key);
    }
  };

  const setAutoAccept = async (status: ProjectStatus, enabled: boolean) => {
    const decision = status.decision;
    if (decision === undefined) return;
    const key = `automate:${status.id}`;
    mark(key, true);
    const result = await automate({
      environmentId: project.environmentId,
      input: { projectId: project.id, statusId: status.id, openedAt: decision.openedAt, enabled },
    });
    mark(key, false);
    if (result._tag !== "Success") {
      reportFailure(
        `Could not change ${status.title}`,
        result,
        "The decision changed since you saw it. Review it and try again.",
      );
    }
  };

  const dismissKey = `dismiss:${scopedProjectKey(project.environmentId, project.id)}`;
  const clearingProjects = useRef(new Set<string>());
  const setDismissed = async (rows: readonly ProjectStatus[], dismissed: boolean) => {
    if (dismissed) {
      if (clearingProjects.current.has(dismissKey)) return [];
      clearingProjects.current.add(dismissKey);
      mark(dismissKey, true);
    }
    try {
      let firstFailure: Awaited<ReturnType<typeof dismiss>> | undefined;
      const changed = await applyStatusDismissals(rows, async (status) => {
        const result = await dismiss({
          environmentId: project.environmentId,
          input: {
            projectId: project.id,
            statusId: status.id,
            updatedAt: status.updatedAt,
            dismissed,
          },
        });
        if (result._tag === "Success") return true;
        if (!isAtomCommandInterrupted(result)) firstFailure ??= result;
        return false;
      });
      if (firstFailure && (!dismissed || changed.length === 0)) {
        const action = dismissed ? "check off" : "restore";
        const target =
          rows.length === 1 ? rows[0]!.title : `${rows.length - changed.length} done items`;
        reportFailure(
          `Could not ${action} ${target}`,
          firstFailure,
          "Review the workstreams and try again.",
        );
      }
      return changed;
    } finally {
      if (dismissed) {
        clearingProjects.current.delete(dismissKey);
        mark(dismissKey, false);
      }
    }
  };

  const checkOff = async (rows: readonly ProjectStatus[]) => {
    const changed = await setDismissed(rows, true);
    if (changed.length === 0) return;
    const label =
      changed.length < rows.length
        ? `${changed.length} of ${rows.length} done items`
        : changed.length === 1
          ? changed[0]!.title
          : `${changed.length} done items`;
    undo.show(`Checked off ${label}`, () => void setDismissed(changed, false));
  };

  const toggle = (id: string) =>
    setExpanded((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  return (
    <View className="flex-1">
      <ScrollView
        contentInsetAdjustmentBehavior={props.contentInsetAdjustmentBehavior ?? "never"}
        contentContainerStyle={{ paddingBottom: 96 }}
      >
        {props.header}
        {groups.length === 0 && props.sectionAction ? (
          <View className="items-end px-5 pt-[18px]">{props.sectionAction}</View>
        ) : null}
        {groups.length === 0 ? (
          <View className="items-center gap-2.5 px-6" style={{ paddingTop: 200 }}>
            <SymbolView
              name={symbol("checklist", "check")}
              size={32}
              tintColorClassName="accent-icon-muted"
              type="monochrome"
              weight="light"
            />
            {hiddenCount > 0 ? (
              <Text className="text-center text-[17px] text-foreground-muted">
                No open workstreams.
              </Text>
            ) : (
              <Text className="text-center text-[17px] text-foreground-muted">
                No workstreams yet.
              </Text>
            )}
          </View>
        ) : (
          groups.map(({ group, statuses: members }, groupIndex) => (
            <View key={group}>
              <View className="flex-row items-center gap-1.5 px-5 pb-2 pt-[18px]">
                <Text accessibilityRole="header" className="text-[13px] font-t3-semibold">
                  {STATUS_GROUP_LABEL[group]}
                </Text>
                <Text className="flex-1 text-[13px] font-t3-medium tabular-nums text-foreground-tertiary">
                  {members.length}
                </Text>
                {group === "done" ? (
                  <IconButton
                    label="Clear all done"
                    icon="checkmark.circle"
                    disabled={busy.has(dismissKey)}
                    onPress={() => void checkOff(members)}
                  />
                ) : null}
                {groupIndex === 0 ? props.sectionAction : null}
              </View>
              <View className="mx-4 overflow-hidden rounded-[18px] border border-border bg-card">
                {members.map((status, index) => (
                  <View key={status.id}>
                    {index > 0 ? <RowSeparator inset={0} /> : null}
                    <StatusRow
                      status={status}
                      group={group}
                      now={now}
                      stall={stalls.get(status.id) ?? null}
                      expanded={expanded.has(status.id)}
                      onToggle={() => toggle(status.id)}
                      linkedTasks={tasksForStatus(tasks, project.id, status.id).map((t) => t.title)}
                      sending={isRecommendationPending({ status, queuedTexts, sentKeys })}
                      automating={busy.has(`automate:${status.id}`)}
                      dismissing={busy.has(dismissKey)}
                      liveAgents={(status.agents ?? []).flatMap((threadId) => {
                        const live = describeLiveAgent(threadsById.get(threadId) ?? null);
                        return live === null ? [] : [{ threadId, ...live }];
                      })}
                      onAnswer={(label) => void answerDecision(status, label)}
                      onReply={(withQuestion) =>
                        props.onReply(statusReplyTagFor(status, withQuestion))
                      }
                      onAskForUpdate={() =>
                        props.onReply(statusReplyTagFor(status, false), ASK_FOR_UPDATE_PROMPT)
                      }
                      onSetAutoAccept={(enabled) => void setAutoAccept(status, enabled)}
                      onCheckOff={() => void checkOff([status])}
                      onOpenThread={props.onOpenThread}
                    />
                  </View>
                ))}
              </View>
            </View>
          ))
        )}
      </ScrollView>
      <UndoBanner notice={undo.notice} onDismiss={undo.dismiss} />
    </View>
  );
}

function StatusRow(props: {
  readonly status: ProjectStatus;
  readonly group: StatusGroup;
  readonly now: number;
  readonly stall: StatusStall | null;
  readonly expanded: boolean;
  readonly onToggle: () => void;
  readonly linkedTasks: ReadonlyArray<string>;
  readonly sending: boolean;
  readonly automating: boolean;
  readonly dismissing: boolean;
  readonly liveAgents: ReadonlyArray<{
    readonly threadId: ThreadId;
    readonly label: string;
    readonly tone: "working" | "attention" | "idle";
  }>;
  readonly onAnswer: (label: string) => void;
  readonly onReply: (withQuestion: boolean) => void;
  readonly onAskForUpdate: () => void;
  readonly onSetAutoAccept: (enabled: boolean) => void;
  readonly onCheckOff: () => void;
  readonly onOpenThread: (threadId: ThreadId) => void;
}) {
  const { status, group, now, stall, expanded } = props;
  const palette = useTaskPalette();
  // Stale only means something for work still expected to move.
  const stale =
    (group === "needs-you" || group === "in-progress") && isStatusStale(status.updatedAt, now);
  const decision = status.decision;
  const placement = statusReplyPlacement(status, group);
  const answerLabel = decision === undefined ? "" : recommendationButtonLabel(decision);
  const asking = placement === "question" && decision !== undefined;
  const questionAge =
    group === "needs-you" ? formatElapsed(decision?.openedAt ?? status.updatedAt, now) : null;
  const answered = placement === "answered" ? decision : undefined;
  const headerReply = placement === "header";
  const deadline = decision === undefined ? null : describeDecisionDeadline(decision, now);
  const agentColor = (tone: "working" | "attention" | "idle") =>
    tone === "working" ? palette.working : tone === "attention" ? palette.needsYou : palette.queued;

  return (
    <View>
      <View className="flex-row items-start">
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`${status.title}.${questionAge ? ` Open for ${questionAge}.` : ""}${stall !== null ? ` Stalled: ${stall.reason}.` : ""} ${status.summary}. Updated ${formatStatusAge(status.updatedAt, now)}${stale ? ", stale" : ""}.`}
          accessibilityHint={expanded ? "Collapses the details" : "Shows the details"}
          accessibilityState={{ expanded }}
          onPress={props.onToggle}
          className={cn(
            "min-h-11 flex-1 justify-center px-4",
            asking ? "pt-4" : group === "needs-you" ? "py-3" : "py-[11px]",
          )}
          style={({ pressed }) => ({ opacity: pressed ? 0.7 : 1 })}
        >
          <View className="flex-row items-center gap-2">
            {status.state === "working" && stall === null && !expanded ? (
              <ShimmeringWorkContent
                icon="clock"
                showIcon={false}
                iconSubtleColor={palette.mutedForeground}
                label={status.title}
                textClassName="text-[16px] leading-[22px] font-t3-medium"
              />
            ) : (
              <Text
                className={cn(
                  "flex-1 text-[16px] leading-[22px]",
                  asking
                    ? "font-t3-semibold"
                    : group === "queued"
                      ? "text-foreground-secondary"
                      : "font-t3-medium",
                )}
              >
                {status.title}
              </Text>
            )}
            {questionAge ? (
              <Text className="text-xs tabular-nums text-foreground-muted">{questionAge}</Text>
            ) : null}
            {stall !== null ? (
              <View className="rounded-[5px] bg-danger px-1.5 py-px">
                <Text className="text-[12px] font-t3-semibold text-danger-foreground">Stalled</Text>
              </View>
            ) : null}
          </View>
          {expanded || (group === "needs-you" && !asking) || stall !== null ? (
            <Text className="pt-0.5 text-[14px] leading-[19px] text-foreground-tertiary">
              {status.summary}
            </Text>
          ) : null}
          {stall !== null ? (
            <Text
              className="pt-0.5 text-[13px] text-danger-foreground"
              numberOfLines={expanded ? undefined : 1}
            >
              {stall.reason}. The coordinator was asked to update it.
            </Text>
          ) : null}
          {expanded &&
            props.linkedTasks.map((title) => (
              <View key={title} className="flex-row items-center gap-1.5 pt-1">
                <SymbolView
                  name={symbol("checklist")}
                  size={11}
                  tintColorClassName="accent-icon-muted"
                  type="monochrome"
                />
                <Text className="text-[13px] text-foreground-muted" numberOfLines={1}>
                  {title}
                </Text>
              </View>
            ))}
        </Pressable>
        {expanded && (headerReply || group === "done") ? (
          <View className="flex-row items-center pr-1 pt-0.5">
            {headerReply ? (
              <IconButton
                label={`Reply to ${status.title}`}
                icon="arrowshape.turn.up.left"
                onPress={() => props.onReply(false)}
              />
            ) : null}
            {group === "done" ? (
              <IconButton
                label={`Check off ${status.title}`}
                icon="checkmark.circle"
                disabled={props.dismissing}
                onPress={props.onCheckOff}
              />
            ) : null}
          </View>
        ) : null}
      </View>

      {expanded ? (
        <View className="gap-2 px-4 pb-3 pt-1">
          {status.detail !== undefined ? (
            <Text className="text-[15px] text-foreground-muted">{status.detail}</Text>
          ) : null}
          {decision?.why !== undefined ? (
            <Text className="text-[15px] text-foreground-muted">Why: {decision.why}</Text>
          ) : null}
          {decision !== undefined && showsFullRecommendation(decision) ? (
            <Text className="text-[15px] text-foreground-muted">
              Recommended: {decision.recommendation}
            </Text>
          ) : null}
          {props.liveAgents.map((agent) => (
            <Pressable
              key={agent.threadId}
              accessibilityRole="link"
              accessibilityLabel={`Open ${agent.label}`}
              onPress={() => props.onOpenThread(agent.threadId)}
              className="min-h-8 flex-row items-center gap-1.5"
            >
              <View
                style={{
                  width: 6,
                  height: 6,
                  borderRadius: 3,
                  backgroundColor: agentColor(agent.tone),
                }}
              />
              <Text
                className="text-[14px]"
                style={{ color: agentColor(agent.tone) }}
                numberOfLines={1}
              >
                {agent.label}
              </Text>
            </Pressable>
          ))}
          <Text
            className={cn(
              "text-[14px]",
              stale ? "text-warning-foreground" : "text-foreground-muted",
            )}
          >
            Updated {formatStatusAge(status.updatedAt, now)}
            {deadline !== null ? (
              <Text
                style={{
                  color: deadline.tone === "handled" ? undefined : palette.warningText,
                }}
              >
                {"  · "}
                {deadline.text}
              </Text>
            ) : null}
          </Text>
          {decision?.deadline !== undefined && canToggleAutoAccept(decision, now) ? (
            <View className="min-h-11 flex-row items-center gap-3">
              <Text className="flex-1 text-[15px] text-foreground">
                Go with the recommendation if I don't reply by{" "}
                {formatDeadlineShort(decision.deadline, now)}
              </Text>
              <ThemedSwitch
                accessibilityLabel="Go with the recommendation at the deadline"
                value={isAutoAcceptArmed(decision)}
                disabled={props.automating}
                onValueChange={props.onSetAutoAccept}
              />
            </View>
          ) : null}
          {group !== "done" ? (
            <View className="flex-row">
              <PillButton label="Ask for update" tone="secondary" onPress={props.onAskForUpdate} />
            </View>
          ) : null}
        </View>
      ) : null}

      {asking ? (
        <View className="gap-2.5 px-4 pb-4 pt-2.5">
          <Text className="text-[15px] leading-[22px] text-foreground-secondary">
            {decision.question}
          </Text>
          <View className="flex-row flex-wrap items-center gap-1.5">
            <ControlPill
              label={props.sending ? "Sending..." : answerLabel}
              variant="primary"
              className="max-w-full"
              disabled={props.sending}
              accessibilityLabel={`${answerLabel}, the recommended answer to ${status.title}`}
              onPress={() => props.onAnswer(answerLabel)}
            />
            <ControlPill
              label={HOLD_BUTTON_LABEL}
              variant="pill"
              disabled={props.sending}
              accessibilityLabel={`Hold the recommendation for ${status.title}`}
              onPress={() => props.onAnswer(HOLD_BUTTON_LABEL)}
            />
            <ControlPill
              label="Reply"
              variant="pill"
              className="border-0"
              accessibilityLabel={`Reply to ${status.title}`}
              onPress={() => props.onReply(true)}
            />
          </View>
        </View>
      ) : answered !== undefined ? (
        <View className="gap-2 px-4 pb-3 pt-1">
          <Text className="text-[17px] text-foreground-muted">{answered.question}</Text>
          <View className="flex-row flex-wrap items-center gap-2">
            <Text className={cn("flex-1 text-[14px] text-foreground-muted")}>
              <Text className="font-t3-semibold text-foreground">{answeredLabel(answered)}</Text>{" "}
              {formatStatusAge(answered.answeredAt!, now)}. Waiting on the coordinator.
            </Text>
            <PillButton
              label="Reply"
              tone="secondary"
              accessibilityLabel={`Reply to ${status.title}`}
              onPress={() => props.onReply(true)}
            />
          </View>
        </View>
      ) : null}
    </View>
  );
}

function IconButton(props: {
  readonly label: string;
  readonly icon: Parameters<typeof symbol>[0];
  readonly onPress: () => void;
  readonly disabled?: boolean;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={props.label}
      accessibilityState={{ disabled: props.disabled }}
      disabled={props.disabled}
      onPress={props.onPress}
      className="size-11 items-center justify-center"
      style={({ pressed }) => ({ opacity: props.disabled ? 0.4 : pressed ? 0.5 : 1 })}
    >
      <SymbolView
        name={symbol(props.icon, props.icon === "checkmark.circle" ? "check" : "edit")}
        size={17}
        tintColorClassName={
          props.icon === "checkmark.circle" ? "accent-success-accent" : "accent-icon-muted"
        }
        type="monochrome"
      />
    </Pressable>
  );
}

export function PillButton(props: {
  readonly label: string;
  readonly tone: "primary" | "secondary";
  readonly icon?: Parameters<typeof symbol>[0];
  readonly onPress: () => void;
  readonly disabled?: boolean;
  readonly accessibilityLabel?: string;
}) {
  const palette = useTaskPalette();
  const primary = props.tone === "primary";
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={props.accessibilityLabel ?? props.label}
      accessibilityState={{ disabled: props.disabled }}
      disabled={props.disabled}
      onPress={props.onPress}
      style={({ pressed }) => ({
        opacity: props.disabled ? 0.55 : pressed ? 0.75 : 1,
        minHeight: 44,
        paddingHorizontal: 18,
        borderRadius: 22,
        flexDirection: "row",
        alignItems: "center",
        gap: 6,
        // Subtle-strong, not the chip color: in light paper that matches the card.
        backgroundColor: primary ? palette.accent : palette.swipeSelect,
        maxWidth: "100%",
      })}
    >
      {props.icon ? (
        <SymbolView
          name={symbol(props.icon)}
          size={13}
          tintColor={primary ? palette.accentForeground : undefined}
          tintColorClassName={primary ? undefined : "accent-foreground"}
          type="monochrome"
          weight="bold"
        />
      ) : null}
      <Text
        className={cn("text-[15px] font-t3-medium", !primary && "text-foreground")}
        style={primary ? { color: palette.accentForeground } : undefined}
        numberOfLines={1}
      >
        {props.label}
      </Text>
    </Pressable>
  );
}
