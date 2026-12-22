import { Pressable } from "react-native";
import { AppText } from "../../components/AppText";

export function ProjectStatusCountButton({
  count,
  onPress,
}: {
  readonly count: number;
  readonly onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`Summary, ${count} need you`}
      hitSlop={4}
      onPress={onPress}
      className="h-9 min-w-9 items-center justify-center rounded-full bg-primary px-1.5 active:opacity-75"
    >
      <AppText className="text-[15px] font-t3-semibold tabular-nums text-primary-foreground">
        {count}
      </AppText>
    </Pressable>
  );
}
