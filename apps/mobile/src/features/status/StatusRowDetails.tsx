import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { tasksForStatus } from "@t3tools/client-runtime/state/projects";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  isAutoAcceptArmed,
  statusKindOf,
  type EnvironmentId,
  type ProjectId,
  type ProjectStatus,
  type ThreadId,
} from "@t3tools/contracts";
import { useRef, useState } from "react";
import { Alert, Linking, Pressable, View } from "react-native";
import { AppText as Text } from "../../components/AppText";
import { ThemedSwitch } from "../../components/ThemedSwitch";
import { useThreadShell } from "../../state/entities";
import { projectEnvironment } from "../../state/projects";
import { useAtomCommand } from "../../state/use-atom-command";
import { useTaskPalette } from "../tasks/taskUi";
import { useMobileTasks } from "../tasks/useMobileTasks";
import {
  canToggleAutoAccept,
  describeDecisionDeadline,
  describeLiveAgent,
  formatDeadlineShort,
  formatStatusAge,
  isStatusStale,
  showsFullRecommendation,
} from "./projectStatus.logic";

interface DetailSource {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly direct: boolean;
  readonly machineLabel?: string;
}

function LinkedAgent({
  environmentId,
  threadId,
  onOpenThread,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly onOpenThread: (id: ThreadId) => void;
}) {
  const thread = useThreadShell(scopeThreadRef(environmentId, threadId));
  const agent = describeLiveAgent(thread);
  const palette = useTaskPalette();
  if (agent === null) return null;
  const color =
    agent.tone === "working"
      ? palette.working
      : agent.tone === "attention"
        ? palette.needsYou
        : palette.queued;
  return (
    <Pressable
      accessibilityRole="link"
      accessibilityLabel={`Open ${agent.label}`}
      onPress={() => onOpenThread(threadId)}
      className="min-h-8 flex-row items-center gap-1.5"
    >
      <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: color }} />
      <Text className="text-[14px]" style={{ color }} numberOfLines={1}>
        {agent.label}
      </Text>
    </Pressable>
  );
}

export function StatusRowDetails({
  status,
  source,
  now,
  onOpenThread,
}: {
  readonly status: ProjectStatus;
  readonly source: DetailSource;
  readonly now: number;
  readonly onOpenThread: (id: ThreadId) => void;
}) {
  const { decision } = status;
  const deadline = decision && describeDecisionDeadline(decision, now);
  const palette = useTaskPalette();
  const { tasks, environmentId: taskEnvironmentId } = useMobileTasks();
  const automate = useAtomCommand(projectEnvironment.automateStatus, { reportFailure: false });
  const [busy, setBusy] = useState(false);
  const lock = useRef(false);
  const kind = statusKindOf(status);
  const stale =
    (kind === "decide" || kind === "in-progress") && isStatusStale(status.updatedAt, now);
  const setAutoAccept = async (enabled: boolean) => {
    if (!source.direct || !decision || lock.current) return;
    lock.current = true;
    setBusy(true);
    try {
      const result = await automate({
        environmentId: source.environmentId,
        input: {
          projectId: source.projectId,
          statusId: status.id,
          openedAt: decision.openedAt,
          enabled,
        },
      });
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        Alert.alert(
          `Could not change ${status.title}`,
          error instanceof Error ? error.message : "Review the decision and try again.",
        );
      }
    } finally {
      lock.current = false;
      setBusy(false);
    }
  };
  return (
    <View className="gap-2">
      {status.summary !== status.title &&
      status.summary !== status.action &&
      status.summary !== decision?.question ? (
        <Text className="text-[14px] leading-[19px] text-foreground-tertiary">
          {status.summary}
        </Text>
      ) : null}
      {source.environmentId === taskEnvironmentId &&
        tasksForStatus(tasks, source.projectId, status.id).map((task) => (
          <Text key={task.id} className="text-[13px] text-foreground-muted">
            {task.title}
          </Text>
        ))}
      {status.detail ? (
        <Text className="text-[15px] text-foreground-muted">{status.detail}</Text>
      ) : null}
      {decision && showsFullRecommendation(decision) ? (
        <Text className="text-[15px] text-foreground-muted">
          Recommended: {decision.recommendation}
        </Text>
      ) : null}
      {decision?.why ? (
        <Text className="text-[15px] text-foreground-muted">Why: {decision.why}</Text>
      ) : null}
      {source.direct ? (
        status.agents?.map((id) => (
          <LinkedAgent
            key={id}
            threadId={id}
            environmentId={source.environmentId}
            onOpenThread={onOpenThread}
          />
        ))
      ) : status.agents?.length ? (
        <Text className="text-sm text-foreground-muted">
          {status.agents.length} linked {status.agents.length === 1 ? "agent" : "agents"} · Live
          state unavailable
        </Text>
      ) : null}
      <Text
        className={
          stale ? "text-[14px] text-warning-foreground" : "text-[14px] text-foreground-muted"
        }
      >
        Updated {formatStatusAge(status.updatedAt, now)}
        {deadline ? (
          <Text style={{ color: deadline.tone === "handled" ? undefined : palette.warningText }}>
            {"  · "}
            {deadline.text}
          </Text>
        ) : null}
      </Text>
      {decision?.deadline && canToggleAutoAccept(decision, now) ? (
        <View>
          <View className="min-h-11 flex-row items-center gap-3">
            <Text className="flex-1 text-[15px] text-foreground">
              Go with the recommendation if I don't reply by{" "}
              {formatDeadlineShort(decision.deadline, now)}
            </Text>
            <ThemedSwitch
              accessibilityLabel="Go with the recommendation at the deadline"
              value={isAutoAcceptArmed(decision)}
              disabled={!source.direct || busy}
              onValueChange={setAutoAccept}
            />
          </View>
          {!source.direct ? (
            <Text className="text-xs text-foreground-muted">
              Connect to {source.machineLabel ?? "the Project’s Mac"} to change this setting.
            </Text>
          ) : null}
        </View>
      ) : null}
      {kind !== "your-move" && status.url && /^https?:\/\//i.test(status.url) ? (
        <Pressable
          accessibilityRole="link"
          onPress={() =>
            void Linking.openURL(status.url!).catch(() => Alert.alert("Could not open the link"))
          }
        >
          <Text className="text-sm text-foreground underline">Open link</Text>
        </Pressable>
      ) : null}
    </View>
  );
}
