import { composerReplyLabel } from "@t3tools/contracts";
import { useRef, useState } from "react";
import { KeyboardAvoidingView, Modal, Platform, Pressable, View } from "react-native";
import { AppTextInput } from "../../components/AppText";
import { SymbolView } from "../../components/AppSymbol";
import { T3KeyboardCommands } from "../../native/T3KeyboardCommands";
import { ReplyBar } from "../threads/ComposerReplyBar";

export function LinkedStatusComposer({
  title,
  asking = false,
  onSend,
  onClose,
}: {
  readonly title: string;
  readonly asking?: boolean;
  readonly onSend: (text: string) => Promise<boolean>;
  readonly onClose: () => void;
}) {
  const [reply, setReply] = useState("");
  const [sending, setSending] = useState(false);
  const busy = useRef(false);
  return (
    <Modal visible transparent animationType="slide" onRequestClose={onClose}>
      <T3KeyboardCommands
        enabledCommands={reply.length ? [] : ["paletteDismiss"]}
        onCommand={onClose}
      >
        <KeyboardAvoidingView
          behavior={Platform.OS === "ios" ? "padding" : undefined}
          className="flex-1 justify-end bg-black/25"
        >
          <View className="mx-2 mb-3 overflow-hidden rounded-[22px] border border-border bg-card">
            <ReplyBar
              label={composerReplyLabel(title, "Coordinator")}
              asking={asking}
              empty={!reply.length}
              onClear={onClose}
            />
            <AppTextInput
              accessibilityLabel="Reply"
              placeholder="Ask anything"
              autoFocus
              multiline
              editable={!sending}
              value={reply}
              onChangeText={setReply}
              className="max-h-48 min-h-16 px-3 py-2 text-base"
            />
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Send reply"
              disabled={sending || !reply.trim()}
              onPress={async () => {
                if (busy.current || !reply.trim()) return;
                busy.current = true;
                setSending(true);
                try {
                  if (await onSend(reply.trim())) onClose();
                } finally {
                  busy.current = false;
                  setSending(false);
                }
              }}
              className="mb-2 mr-2 size-9 items-center justify-center self-end rounded-full bg-primary"
              style={{ opacity: reply.trim() ? 1 : 0.5 }}
            >
              <SymbolView
                name="arrow.up"
                size={18}
                tintColorClassName="accent-primary-foreground"
                type="monochrome"
              />
            </Pressable>
          </View>
        </KeyboardAvoidingView>
      </T3KeyboardCommands>
    </Modal>
  );
}
