import { View } from "react-native";

import { AppGlyph } from "../../components/AppSymbolGlyph";
import { AppText as Text } from "../../components/AppText";

// Fork-owned. A message asked from Tasks about one task ends with a task tag
// line for the Assistant (`assistantTaskAskText`); the chat shows that task as
// this chip above your bubble instead of the raw line, like the ask composer's chip.

export function TaskAskChip(props: { readonly title: string; readonly maxWidth: number }) {
  return (
    <View
      accessibilityLabel={`About the task ${props.title}`}
      className="mb-1.5 h-8 flex-row items-center gap-2 rounded-full bg-subtle-strong px-3"
      style={{ maxWidth: props.maxWidth }}
    >
      <AppGlyph name="done" size={16} colorClassName="accent-foreground-secondary" />
      <Text
        className="shrink text-[15px] leading-[20px] text-foreground-secondary"
        numberOfLines={1}
      >
        {props.title}
      </Text>
    </View>
  );
}
