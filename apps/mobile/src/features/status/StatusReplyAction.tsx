import { Pressable } from "react-native";
import { SymbolView } from "../../components/AppSymbol";
import { symbol } from "../tasks/taskUi";

/** The reply arrow at the trailing edge of an answer or task action row. */
export function StatusReplyAction({ onPress }: { readonly onPress: () => void }) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel="Reply"
      onPress={onPress}
      className="ml-auto size-11 items-center justify-center"
      hitSlop={4}
      style={({ pressed }) => ({ opacity: pressed ? 0.65 : 1 })}
    >
      <SymbolView
        name={symbol("arrowshape.turn.up.left", "edit")}
        size={21}
        type="monochrome"
        tintColorClassName="accent-icon-muted"
      />
    </Pressable>
  );
}
