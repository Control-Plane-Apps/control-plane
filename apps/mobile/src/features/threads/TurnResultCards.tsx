import {
  CommandId,
  MessageId,
  type EnvironmentId,
  type OrchestrationCheckpointSummary,
  type OrchestrationProposedPlan,
  type OrchestrationThreadShell,
  type ThreadId,
  type TurnId,
} from "@t3tools/contracts";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { useNavigation } from "@react-navigation/native";
import { useRef, useState, type ReactNode } from "react";
import { Alert, View } from "react-native";

import { AppText, AppTextInput } from "../../components/AppText";
import { MaterialButton } from "../../components/MaterialButton";
import { makeQueuedMessageMetadata } from "../../lib/commandMetadata";
import { scopedThreadKey } from "../../lib/scopedEntities";
import type { ThreadFeedEntry } from "../../lib/threadActivity";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { getReviewSectionIdForCheckpoint } from "../review/reviewModel";
import { setReviewSelectedSectionId } from "../review/reviewState";

type TurnResult =
  | { kind: "changes"; checkpoint: OrchestrationCheckpointSummary }
  | { kind: "plan"; plan: OrchestrationProposedPlan };

export function indexTurnResults(
  feed: ReadonlyArray<ThreadFeedEntry>,
  checkpoints: ReadonlyArray<OrchestrationCheckpointSummary>,
  plans: ReadonlyArray<OrchestrationProposedPlan>,
) {
  const results = new Map<string | null, TurnResult[]>();
  if (checkpoints.length === 0 && plans.length === 0) return results;
  const messageAnchors = new Map<string, string>();
  const turnAnchors = new Map<TurnId, string>();
  for (const entry of feed) {
    const turnId = entry.type === "message" ? entry.message.turnId : entry.turnId;
    if (turnId) turnAnchors.set(turnId, entry.id);
    if (entry.type === "message") messageAnchors.set(entry.message.id, entry.id);
  }
  function add(anchor: string | undefined, item: TurnResult) {
    const key = anchor ?? null;
    const entries = results.get(key);
    if (entries) entries.push(item);
    else results.set(key, [item]);
  }
  for (const checkpoint of checkpoints) {
    if (checkpoint.status !== "ready" || checkpoint.files.length === 0) continue;
    const messageAnchor = checkpoint.assistantMessageId
      ? messageAnchors.get(checkpoint.assistantMessageId)
      : undefined;
    add(messageAnchor ?? turnAnchors.get(checkpoint.turnId), { kind: "changes", checkpoint });
  }
  for (const plan of plans) {
    add(plan.turnId ? turnAnchors.get(plan.turnId) : undefined, { kind: "plan", plan });
  }
  return results;
}

export function CheckpointCard(props: {
  checkpoint: OrchestrationCheckpointSummary;
  environmentId: EnvironmentId;
  threadId: ThreadId;
}) {
  const navigation = useNavigation();
  const files = props.checkpoint.files;
  const [expanded, setExpanded] = useState(false);
  return (
    <View className="mb-[18px] overflow-hidden rounded-[22px] border border-border bg-card">
      <View className="min-h-[50px] flex-row items-center border-b border-border pl-4 pr-2">
        <AppText className="flex-1 text-[16px] font-t3-medium">
          {files.length} {files.length === 1 ? "file" : "files"} changed
        </AppText>
        <MaterialButton
          label="Review"
          tone="text"
          onPress={() => {
            setReviewSelectedSectionId(
              scopedThreadKey(props.environmentId, props.threadId),
              getReviewSectionIdForCheckpoint(props.checkpoint),
            );
            navigation.navigate("ThreadReview", {
              environmentId: props.environmentId,
              threadId: props.threadId,
            });
          }}
        />
      </View>
      <View className="py-[8px]">
        {(expanded ? files : files.slice(0, 4)).map((file) => (
          <View key={file.path} className="min-h-[34px] justify-center px-4">
            <AppText selectable className="font-mono text-[13px] text-foreground-secondary">
              {file.path}
            </AppText>
          </View>
        ))}
        {files.length > 4 ? (
          <MaterialButton
            tone="text"
            label={expanded ? "Show fewer" : `Show ${files.length - 4} more`}
            onPress={() => setExpanded(!expanded)}
          />
        ) : null}
      </View>
    </View>
  );
}

export function PlanCard(props: {
  plan: OrchestrationProposedPlan;
  children: ReactNode;
  actionable: boolean;
  busy: boolean;
  environmentId: EnvironmentId;
  threadId: ThreadId;
  settings: Pick<OrchestrationThreadShell, "modelSelection" | "runtimeMode">;
}) {
  const startTurn = useAtomCommand(threadEnvironment.startTurn);
  const [editing, setEditing] = useState(false);
  const [revision, setRevision] = useState("");
  const [sent, setSent] = useState(false);
  const [sending, setSending] = useState(false);
  const inFlight = useRef(false);

  async function submit(build: boolean) {
    if (inFlight.current || sent || props.busy || (!build && !revision.trim())) return;
    inFlight.current = true;
    setSending(true);
    const metadata = makeQueuedMessageMetadata();
    try {
      const result = await startTurn({
        environmentId: props.environmentId,
        input: {
          commandId: CommandId.make(metadata.commandId),
          threadId: props.threadId,
          message: {
            messageId: MessageId.make(metadata.messageId),
            role: "user",
            text: build
              ? `PLEASE IMPLEMENT THIS PLAN:\n${props.plan.planMarkdown.trim()}`
              : revision.trim(),
            attachments: [],
          },
          modelSelection: props.settings.modelSelection,
          runtimeMode: props.settings.runtimeMode,
          interactionMode: build ? "default" : "plan",
          ...(build
            ? { sourceProposedPlan: { threadId: props.threadId, planId: props.plan.id } }
            : {}),
          createdAt: metadata.createdAt,
        },
      });
      if (result._tag === "Failure") throw squashAtomCommandFailure(result);
      setSent(true);
    } catch (error) {
      Alert.alert(
        "Could not send plan response",
        error instanceof Error ? error.message : "Please try again.",
      );
    } finally {
      inFlight.current = false;
      setSending(false);
    }
  }

  return (
    <View className="mb-[18px] gap-2.5 rounded-[22px] border border-border bg-card px-4 py-3.5">
      <AppText className="text-sm font-t3-medium">
        {props.plan.implementedAt ? "Implemented plan" : "Plan"}
      </AppText>
      {props.children}
      {props.actionable && !sent ? (
        <>
          {editing ? (
            <AppTextInput
              autoFocus
              multiline
              accessibilityLabel="Requested plan changes"
              placeholder="What should change?"
              value={revision}
              onChangeText={setRevision}
            />
          ) : null}
          <View className="flex-row flex-wrap gap-1.5">
            <MaterialButton
              label={editing ? "Send revision" : "Build it"}
              tone="primary"
              disabled={props.busy || sending || (editing && !revision.trim())}
              onPress={() => void submit(!editing)}
            />
            <MaterialButton
              label={editing ? "Cancel" : "Revise"}
              tone="text"
              disabled={props.busy || sending}
              onPress={() => setEditing(!editing)}
            />
          </View>
        </>
      ) : null}
    </View>
  );
}
