import { View } from "react-native";

import { AppText as Text } from "../../components/AppText";
import { isIPhone } from "../../lib/isIPhone";
import { AssistantMark } from "./AssistantMark";

// Fork-owned. The Assistant's centered header title. The iPhone draws none
// (boards Main and Phone-Assistant-Chat) and keeps "Assistant" for VoiceOver;
// the iPad keeps the mark and "Assistant".
export function AssistantHeaderTitle() {
  if (isIPhone) {
    return <View accessible accessibilityRole="header" accessibilityLabel="Assistant" />;
  }
  return (
    <View accessibilityLabel="Assistant" accessible className="flex-row items-center gap-2">
      <AssistantMark size={22} />
      <Text className="text-base font-semibold text-foreground">Assistant</Text>
    </View>
  );
}
