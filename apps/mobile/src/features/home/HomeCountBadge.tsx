import { View } from "react-native";
import { AppText } from "../../components/AppText";

export function HomeCountBadge({ count }: { readonly count: number }) {
  if (count === 0) return null;
  return (
    <View className="h-5 min-w-5 items-center justify-center rounded-full bg-primary px-0.5">
      <AppText className="text-2xs font-semibold tabular-nums text-primary-foreground">
        {count}
      </AppText>
    </View>
  );
}
