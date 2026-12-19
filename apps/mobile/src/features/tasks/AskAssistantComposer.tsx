import { useRef, useState } from "react";
import { KeyboardAvoidingView, Modal, Platform, Pressable, View } from "react-native";

import { AppGlyph } from "../../components/AppSymbolGlyph";
import { AppText as Text, AppTextInput } from "../../components/AppText";
import { GlassSurface } from "../../components/GlassSurface";
import { T3KeyboardCommands } from "../../native/T3KeyboardCommands";
import type { AskContext } from "./askAssistant";

// Fork-owned. Boards Ask-Phone-Type and Ask-Phone-Task-Type: the glass
// composer over the keyboard, with the Tasks view or the one task tagged as a
// chip you can remove. A tagged task sent with no message is handed over, as
// Hand to Assistant does.

export function AskAssistantComposer(props: {
  readonly context: AskContext | null;
  readonly onClose: () => void;
  /** False keeps the composer open (the send failed and said so). */
  readonly onSend: (text: string, context: AskContext | null) => Promise<boolean>;
}) {
  const [text, setText] = useState("");
  const [context, setContext] = useState(props.context);
  const [sending, setSending] = useState(false);
  const busy = useRef(false);
  const trimmed = text.trim();
  const handsOver = trimmed.length === 0 && context?.kind === "task";
  const canSend = !sending && (trimmed.length > 0 || handsOver);

  const send = async () => {
    if (busy.current || !canSend) return;
    busy.current = true;
    setSending(true);
    try {
      if (await props.onSend(trimmed, context)) props.onClose();
    } finally {
      busy.current = false;
      setSending(false);
    }
  };

  return (
    <Modal visible transparent animationType="fade" onRequestClose={props.onClose}>
      <T3KeyboardCommands
        enabledCommands={text.length ? [] : ["paletteDismiss"]}
        onCommand={props.onClose}
      >
        <KeyboardAvoidingView
          behavior={Platform.OS === "ios" ? "padding" : undefined}
          className="flex-1 justify-end"
        >
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Close"
            className="absolute inset-0 bg-black/10"
            onPress={props.onClose}
          />
          <View className="mx-3 mb-3 shadow-[0_6px_24px] shadow-card-shadow">
            <GlassSurface
              chrome="none"
              glassEffectStyle="regular"
              tintColor="transparent"
              fallbackClassName="border border-border bg-card"
              className="gap-2 pb-0.5 pt-3"
              style={{ borderRadius: 28 }}
            >
              {context !== null ? (
                <View className="flex-row px-3">
                  <View className="h-8 max-w-full flex-row items-center gap-2 rounded-full bg-subtle-strong pl-3 pr-2.5">
                    <AppGlyph
                      name={context.kind === "task" ? "done" : "tasks"}
                      size={16}
                      colorClassName="accent-foreground-secondary"
                    />
                    <Text
                      className="shrink text-[15px] leading-[20px] text-foreground-secondary"
                      numberOfLines={1}
                    >
                      {context.kind === "task" ? context.title : context.label}
                    </Text>
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={
                        context.kind === "task" ? "Remove the task" : "Remove the view"
                      }
                      hitSlop={10}
                      onPress={() => setContext(null)}
                    >
                      <AppGlyph name="close" size={13} colorClassName="accent-foreground-muted" />
                    </Pressable>
                  </View>
                </View>
              ) : null}
              <AppTextInput
                accessibilityLabel="Ask the Assistant"
                placeholder={context?.kind === "task" ? "Ask about this task" : "Ask anything"}
                autoFocus
                multiline
                value={text}
                onChangeText={setText}
                className="max-h-48 min-h-6 px-4 text-[17px] leading-[25px] text-foreground"
              />
              <View className="h-11 flex-row items-center justify-end">
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={handsOver ? "Hand to Assistant" : "Send"}
                  disabled={!canSend}
                  onPress={() => void send()}
                  className="mr-2 size-8 items-center justify-center rounded-full bg-primary"
                  style={{ opacity: canSend ? 1 : 0.4 }}
                >
                  <AppGlyph
                    name="send"
                    size={18}
                    strokeWidth={2.2}
                    colorClassName="accent-primary-foreground"
                  />
                </Pressable>
              </View>
            </GlassSurface>
          </View>
        </KeyboardAvoidingView>
      </T3KeyboardCommands>
    </Modal>
  );
}
