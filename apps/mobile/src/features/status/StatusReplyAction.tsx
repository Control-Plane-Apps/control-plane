import { Pressable } from "react-native";
import { SymbolView } from "../../components/AppSymbol";
import { symbol } from "../tasks/taskUi";

/** Fits beside an answer or task action without increasing the height of the row. */
export function StatusReplyAction({
  onPress,
  disabledHint,
}: {
  readonly onPress: () => void;
  readonly disabledHint?: string | undefined;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel="Reply"
      accessibilityHint={disabledHint}
      accessibilityState={{ disabled: !!disabledHint }}
      disabled={!!disabledHint}
      onPress={onPress}
      className="ml-auto size-8 items-center justify-center"
      hitSlop={4}
      style={({ pressed }) => ({ opacity: disabledHint ? 0.45 : pressed ? 0.65 : 1 })}
    >
      <SymbolView
        name={symbol("arrowshape.turn.up.left", "edit")}
        size={16}
        type="monochrome"
        tintColorClassName="accent-icon-muted"
      />
    </Pressable>
  );
}
