import { View } from "react-native";

import { AppText as Text } from "../../components/AppText";
import { AssistantMark } from "./AssistantMark";

// Fork-owned. The iPhone Assistant's centered header title: the mark and "Assistant".
export function AssistantHeaderTitle() {
  return (
    <View accessibilityLabel="Assistant" accessible className="flex-row items-center gap-2">
      <AssistantMark size={22} />
      <Text className="text-base font-semibold text-foreground">Assistant</Text>
    </View>
  );
}
