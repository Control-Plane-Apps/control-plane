import * as Option from "effect/Option";
import { useMemo, useState } from "react";
import { Alert, Pressable, ScrollView, useWindowDimensions, View } from "react-native";

import { AppGlyph } from "../../components/AppSymbolGlyph";
import { AppText as Text } from "../../components/AppText";
import { projectEnvironment } from "../../state/projects";
import { useEnvironmentThread } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { AssistantMark } from "../assistant/AssistantMark";
import { HeaderCircleButton } from "../status/statusUi";
import { askPillPlaceholder, askSheetState, askUndoLine, replyParagraphs } from "./askAssistant";
import { clearAskSession, type AskSession } from "./askAssistantStore";

// Fork-owned. Board Ask-Phone-Sheet: the Assistant's reply in a sheet over the
// bottom of your tasks, which stay in view above it and change as the
// Assistant moves, adds or finishes them. Once it is done, what it changed
// (the server's log for that turn) sits under the reply with Undo, which the
// server reverts, so your own edits meanwhile are left alone. Assistant opens
// the whole chat; the pill asks a follow-up in the same chat.

const SHEET_SHARE = 0.55;

export function AskAssistantSheet(props: {
  readonly session: AskSession;
  readonly bottomInset: number;
  readonly onOpenChat: () => void;
  readonly onAskAgain: () => void;
}) {
  const { session } = props;
  const { height } = useWindowDimensions();
  const thread = useEnvironmentThread(session.environmentId, session.threadId);
  const state = askSheetState(Option.getOrNull(thread.data), session.messageId);
  const reply = state.reply;
  const undoAssistantTurn = useAtomCommand(projectEnvironment.undoAssistantTurn, {
    reportFailure: false,
  });
  const [undoing, setUndoing] = useState(false);
  // Set once the server took the undo, until its record reaches the thread.
  const [undoneTurn, setUndoneTurn] = useState<string | null>(null);
  const undoneHere = reply?.turnId != null && reply.turnId === undoneTurn;
  const undoLine = undoneHere && reply.changes.length > 0 ? "Undone" : askUndoLine(reply);
  const canUndo = reply?.canUndo === true && !undoneHere;

  const undo = async () => {
    if (reply?.turnId == null || undoing) return;
    setUndoing(true);
    const result = await undoAssistantTurn({
      environmentId: session.environmentId,
      input: { threadId: session.threadId, turnId: reply.turnId },
    });
    if (result._tag === "Success") setUndoneTurn(reply.turnId);
    else Alert.alert("Could not undo", "Try again in a moment.");
    setUndoing(false);
  };

  const replyText = useMemo(() => replyParagraphs(reply?.text ?? "").join("\n\n"), [reply?.text]);
  const prompt = state.delivered && reply?.prompt != null ? reply.prompt : session.text;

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
        {prompt.length > 0 ? (
          <View className="flex-row justify-end">
            <View className="max-w-[300px] rounded-[22px] bg-subtle-strong px-4 py-2.5">
              <Text className="text-[17px] leading-[25px] text-foreground">{prompt}</Text>
            </View>
          </View>
        ) : null}
        {replyText.length > 0 ? (
          <Text className="text-[17px] leading-[25px] text-foreground" selectable>
            {replyText}
          </Text>
        ) : null}
        {state.working && replyText.length === 0 ? (
          <Text className="text-[17px] leading-[25px] text-foreground-muted">
            {state.delivered ? "Thinking" : "Sending"}
          </Text>
        ) : null}
        {undoLine !== null ? (
          <View className="flex-row items-center gap-3">
            <Text className="flex-1 text-[15px] leading-[20px] text-foreground-muted">
              {undoLine}
            </Text>
            {canUndo ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Undo"
                disabled={undoing}
                onPress={() => void undo()}
                className="h-9 flex-row items-center gap-1.5 rounded-full bg-subtle-strong px-3.5"
                style={({ pressed }) => ({ opacity: pressed || undoing ? 0.6 : 1 })}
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
        accessibilityLabel={askPillPlaceholder(session.task)}
        onPress={props.onAskAgain}
        className="mx-5 h-12 flex-row items-center rounded-full border border-border bg-card px-5"
        style={({ pressed }) => ({
          marginBottom: Math.max(props.bottomInset, 12) + 16,
          opacity: pressed ? 0.7 : 1,
        })}
      >
        <Text className="flex-1 text-[17px] leading-[22px] text-foreground-muted">
          {askPillPlaceholder(session.task)}
        </Text>
      </Pressable>
    </View>
  );
}
