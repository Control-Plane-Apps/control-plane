import { Pressable, View } from "react-native";

import { AppGlyph } from "../../components/AppSymbolGlyph";
import { AppText as Text } from "../../components/AppText";
import { GlassSurface } from "../../components/GlassSurface";
import { HOME_SEARCH_PILL_HEIGHT } from "../home/HomeSearchPill";

// Fork-owned. Tasks' bottom pill (boards Tasks-Today, Tasks-Add): "Add a task" above the tab
// bar, in the composer's place and the same glass. It opens the quick add sheet.

export function TasksAddPill(props: { readonly bottom: number; readonly onPress: () => void }) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel="Add a task"
      onPress={props.onPress}
      className="absolute left-5 right-5 shadow-[0_6px_24px] shadow-card-shadow"
      style={({ pressed }) => ({ bottom: props.bottom, opacity: pressed ? 0.8 : 1 })}
    >
      <GlassSurface
        chrome="none"
        glassEffectStyle="regular"
        tintColor="transparent"
        fallbackClassName="border border-border"
        className="flex-row items-center"
        style={{ borderRadius: HOME_SEARCH_PILL_HEIGHT / 2, height: HOME_SEARCH_PILL_HEIGHT }}
      >
        <View className="w-[46px] items-center">
          <AppGlyph name="add" size={22} colorClassName="accent-foreground" />
        </View>
        <Text className="flex-1 text-[17px] leading-[22px] text-foreground-muted">Add a task</Text>
      </GlassSurface>
    </Pressable>
  );
}
