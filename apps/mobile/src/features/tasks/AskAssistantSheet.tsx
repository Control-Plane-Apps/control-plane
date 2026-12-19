import * as Option from "effect/Option";
import { useMemo, useState } from "react";
import { Pressable, ScrollView, useWindowDimensions, View } from "react-native";

import { AppGlyph } from "../../components/AppSymbolGlyph";
import { AppText as Text } from "../../components/AppText";
import { useEnvironmentThread } from "../../state/threads";
import { AssistantMark } from "../assistant/AssistantMark";
import { HeaderCircleButton } from "../status/statusUi";
import {
  askPillPlaceholder,
  askReplyState,
  diffTaskChanges,
  replyParagraphs,
  taskChangeSummary,
  undoTaskChanges,
  type TaskChange,
} from "./askAssistant";
import { clearAskSession, type AskSession } from "./askAssistantStore";
import type { TaskActions } from "./useMobileTasks";
import type { Task } from "@t3tools/contracts";

// Fork-owned. Board Ask-Phone-Sheet: the Assistant's reply in a sheet over the
// bottom of your tasks, which stay in view above it and change as the
// Assistant moves, adds or finishes them. Once it is done, what it changed
// sits under the reply with Undo. Assistant opens the whole chat; the pill
// asks a follow-up in the same chat.

const SHEET_SHARE = 0.55;

export function AskAssistantSheet(props: {
  readonly session: AskSession;
  readonly tasks: ReadonlyArray<Task>;
  readonly actions: TaskActions;
  readonly bottomInset: number;
  readonly onOpenChat: () => void;
  readonly onAskAgain: () => void;
}) {
  const { session } = props;
  const { height } = useWindowDimensions();
  const thread = useEnvironmentThread(session.environmentId, session.threadId);
  const reply = askReplyState(Option.getOrNull(thread.data), session.messageId);
  const settled = reply.delivered && !reply.working;

  // What changed is read once, when the reply settles, so your own edits
  // afterwards are not offered for Undo. The screen keys this sheet by the
  // message, so a new ask starts fresh.
  const [changes, setChanges] = useState<ReadonlyArray<TaskChange> | null>(null);
  const [undo, setUndo] = useState<"idle" | "running" | "done">("idle");
  if (settled && changes === null) setChanges(diffTaskChanges(session.baseline, props.tasks));

  const replyText = useMemo(() => replyParagraphs(reply.reply).join("\n\n"), [reply.reply]);

  return (
    <View
      accessibilityViewIsModal={false}
      className="absolute inset-x-0 bottom-0 rounded-t-[38px] bg-card shadow-[0_-10px_40px] shadow-card-shadow"
      style={{ height: Math.round(height * SHEET_SHARE) }}
    >
      <View className="mt-[7px] h-[5px] w-9 self-center rounded-full bg-foreground-tertiary opacity-60" />
      <View className="mx-4 mt-2 flex-row items-center justify-between pl-1">
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Open the Assistant chat"
          onPress={props.onOpenChat}
          className="h-11 flex-row items-center gap-[9px]"
          style={({ pressed }) => ({ opacity: pressed ? 0.6 : 1 })}
        >
          <AssistantMark size={22} />
          <Text className="text-[17px] leading-[22px] font-t3-bold text-foreground">Assistant</Text>
        </Pressable>
        <HeaderCircleButton label="Close" glyph="close" onPress={clearAskSession} />
      </View>
      <ScrollView
        className="flex-1"
        contentContainerStyle={{
          paddingHorizontal: 20,
          paddingTop: 14,
          paddingBottom: 16,
          gap: 16,
        }}
      >
        {session.text.length > 0 ? (
          <View className="flex-row justify-end">
            <View className="max-w-[300px] rounded-[22px] bg-subtle-strong px-4 py-2.5">
              <Text className="text-[17px] leading-[25px] text-foreground">{session.text}</Text>
            </View>
          </View>
        ) : null}
        {replyText.length > 0 ? (
          <Text className="text-[17px] leading-[25px] text-foreground" selectable>
            {replyText}
          </Text>
        ) : null}
        {reply.working && replyText.length === 0 ? (
          <Text className="text-[17px] leading-[25px] text-foreground-muted">
            {reply.delivered ? "Thinking" : "Sending"}
          </Text>
        ) : null}
        {changes !== null && changes.length > 0 ? (
          <View className="flex-row items-center gap-3">
            <Text className="flex-1 text-[15px] leading-[20px] text-foreground-muted">
              {undo === "done" ? "Undone" : taskChangeSummary(changes)}
            </Text>
            {undo !== "done" ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Undo"
                disabled={undo === "running"}
                onPress={() => {
                  setUndo("running");
                  void undoTaskChanges(changes, props.actions).then(() => setUndo("done"));
                }}
                className="h-9 flex-row items-center gap-1.5 rounded-full bg-subtle-strong px-3.5"
                style={({ pressed }) => ({ opacity: pressed || undo === "running" ? 0.6 : 1 })}
              >
                <AppGlyph name="undo" size={17} colorClassName="accent-foreground" />
                <Text className="text-[15px] leading-[20px] font-t3-medium text-foreground">
                  Undo
                </Text>
              </Pressable>
            ) : null}
          </View>
        ) : null}
      </ScrollView>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={askPillPlaceholder(session.context)}
        onPress={props.onAskAgain}
        className="mx-5 h-12 flex-row items-center rounded-full border border-border bg-card px-5"
        style={({ pressed }) => ({
          marginBottom: Math.max(props.bottomInset, 12) + 16,
          opacity: pressed ? 0.7 : 1,
        })}
      >
        <Text className="flex-1 text-[17px] leading-[22px] text-foreground-muted">
          {askPillPlaceholder(session.context)}
        </Text>
      </Pressable>
    </View>
  );
}
