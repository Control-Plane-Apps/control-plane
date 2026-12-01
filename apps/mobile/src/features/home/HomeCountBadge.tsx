import { View } from "react-native";

import { AppText } from "../../components/AppText";

export function HomeCountBadge({ count }: { readonly count: number }) {
  if (count === 0) return null;
  return (
    <View className="min-h-[22px] min-w-[22px] items-center justify-center rounded-full bg-primary px-1.5">
      <AppText className="text-2xs font-semibold tabular-nums text-primary-foreground">
        {count}
      </AppText>
    </View>
  );
}
