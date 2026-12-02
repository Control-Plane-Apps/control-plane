import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import {
  answeredLabel,
  statusKindSince,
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
import { StatusReplyAction } from "./StatusReplyAction";
import { StatusRowDetails } from "./StatusRowDetails";
import { useMinuteNow } from "../../lib/useMinuteNow";
import { cn } from "../../lib/cn";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { useServerConfigs, useThreadShells } from "../../state/entities";
import { useThreadOutboxMessages } from "../../state/use-thread-outbox";
import { ShimmeringWorkContent } from "../threads/thread-work-log";
import { RowSeparator, symbol, UndoBanner, useTaskPalette, useUndoNotice } from "../tasks/taskUi";
import {
  ASK_FOR_UPDATE_PROMPT,
  STATUS_GROUP_LABEL,
  formatElapsed,
  formatStatusAge,
  groupProjectStatuses,
  isStatusStale,
  isRecommendationPending,
  recommendationButtonLabel,
  recommendationKey,
  statusDecisionButtonReplyText,
  statusReplyPlacement,
  statusReplyTagFor,
  statusStallFor,
  type StatusGroup,
  type StatusReplyTag,
} from "./projectStatus.logic";
import { YourMoveActions } from "./YourMoveActions";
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
  const coordinatorThreadId = project.assistant?.coordinatorThreadId ?? null;
  const threads = useThreadShells();
  const threadsById = useMemo(
    () =>
      new Map(
        threads.filter((t) => t.environmentId === project.environmentId).map((t) => [t.id, t]),
      ),
    [threads, project.environmentId],
  );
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
    () => groupProjectStatuses(statuses, new Set(stalls.keys())),
    [stalls, statuses],
  );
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
  const undo = useUndoNotice();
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
            <Text className="text-center text-[17px] text-foreground-muted">
              {statuses.length ? "No open workstreams." : "No workstreams yet."}
            </Text>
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
                {groupIndex === 0 ? props.sectionAction : null}
              </View>
              <View className="mx-4 overflow-hidden rounded-[18px] border border-border bg-card">
                {members.map((status, index) => (
                  <View key={status.id}>
                    {index > 0 ? <RowSeparator inset={0} /> : null}
                    <StatusRow
                      project={project}
                      status={status}
                      group={group}
                      now={now}
                      stall={stalls.get(status.id) ?? null}
                      expanded={expanded.has(status.id)}
                      onToggle={() => toggle(status.id)}
                      sending={isRecommendationPending({ status, queuedTexts, sentKeys })}
                      onAnswer={(label) => void answerDecision(status, label)}
                      onReply={(intent) => props.onReply(statusReplyTagFor(status, intent))}
                      onAskForUpdate={() =>
                        props.onReply(statusReplyTagFor(status, "header"), ASK_FOR_UPDATE_PROMPT)
                      }
                      onDone={undo.show}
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
  readonly project: EnvironmentProject;
  readonly status: ProjectStatus;
  readonly group: StatusGroup;
  readonly now: number;
  readonly stall: StatusStall | null;
  readonly expanded: boolean;
  readonly onToggle: () => void;
  readonly sending: boolean;
  readonly onAnswer: (label: string) => void;
  readonly onReply: (intent: "ask" | "answer" | "header") => void;
  readonly onAskForUpdate: () => void;
  readonly onDone: (label: string, undo: () => void) => void;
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
    group === "needs-you" || group === "your-move"
      ? formatElapsed(statusKindSince(status), now)
      : null;
  const answered = placement === "answered" ? decision : undefined;
  const headerReply = placement === "header" && group !== "your-move";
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
          {group === "waiting" ? (
            <Text className="pt-1 text-[13px] text-foreground-muted">
              {status.waitingOn ?? status.summary} · {formatElapsed(statusKindSince(status), now)}
            </Text>
          ) : null}
          {!expanded && ((group === "needs-you" && !asking) || stall !== null) ? (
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
        </Pressable>
        {expanded && headerReply ? (
          <View className="flex-row items-center pr-1 pt-0.5">
            <IconButton
              label={`Reply to ${status.title}`}
              icon="arrowshape.turn.up.left"
              onPress={() => props.onReply("header")}
            />
          </View>
        ) : null}
      </View>

      {expanded ? (
        <View className="gap-2 px-4 pb-3 pt-1">
          <StatusRowDetails
            source={{
              environmentId: props.project.environmentId,
              projectId: props.project.id,
              direct: true,
            }}
            status={status}
            now={now}
            onOpenThread={props.onOpenThread}
          />
          {group !== "done" ? (
            <View className="flex-row">
              <PillButton label="Ask for update" tone="secondary" onPress={props.onAskForUpdate} />
            </View>
          ) : null}
        </View>
      ) : null}

      {group === "your-move" ? (
        <View className="gap-2.5 px-4 pb-4">
          <Text className="text-[15px] text-foreground-secondary">
            {status.action ?? status.summary}
          </Text>
          <View className="flex-row items-center gap-1">
            <View className="min-w-0 flex-1">
              <YourMoveActions
                onDone={props.onDone}
                coordinatorThreadId={props.project.assistant?.coordinatorThreadId}
                environmentId={props.project.environmentId}
                projectId={props.project.id}
                status={status}
              />
            </View>
            <StatusReplyAction onPress={() => props.onReply("ask")} />
          </View>
        </View>
      ) : null}
      {asking ? (
        <View className="gap-2.5 px-4 pb-4 pt-2.5">
          <Text className="text-[15px] leading-[22px] text-foreground-secondary">
            {decision.question}
          </Text>
          <View className="flex-row items-center gap-1">
            <View className="min-w-0 flex-1 flex-row flex-wrap items-center gap-1.5">
              <ControlPill
                label={props.sending ? "Sending..." : answerLabel}
                variant="primary"
                className="max-w-full"
                disabled={props.sending}
                accessibilityLabel={`${answerLabel}, the recommended answer to ${status.title}`}
                onPress={() => props.onAnswer(answerLabel)}
              />
              <ControlPill
                label="Other"
                variant="pill"
                className="border-0"
                accessibilityLabel={`Other, reply to ${status.title}`}
                onPress={() => props.onReply("answer")}
              />
            </View>
            <StatusReplyAction onPress={() => props.onReply("ask")} />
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
              label="Other"
              tone="secondary"
              accessibilityLabel={`Reply to ${status.title}`}
              onPress={() => props.onReply("answer")}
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
