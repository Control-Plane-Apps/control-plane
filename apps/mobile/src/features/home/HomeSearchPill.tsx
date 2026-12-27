import { Pressable, View } from "react-native";

import { AppGlyph } from "../../components/AppSymbolGlyph";
import { AppText as Text } from "../../components/AppText";
import { GlassSurface } from "../../components/GlassSurface";

// Fork-owned. The Main screen's bottom Search pill (board Phone-Main-Tiles),
// in the composer's place above the tab bar. It opens the search field.
// Same glass as the composer and the round header buttons (board Compose-Spec).

export const HOME_SEARCH_PILL_HEIGHT = 48;

export function HomeSearchPill(props: { readonly bottom: number; readonly onPress: () => void }) {
  return (
    <Pressable
      accessibilityRole="search"
      accessibilityLabel="Search"
      onPress={props.onPress}
      className="absolute left-5 right-5 shadow-[0_6px_24px] shadow-card-shadow"
      style={({ pressed }) => ({ bottom: props.bottom, opacity: pressed ? 0.8 : 1 })}
    >
      <GlassSurface
        chrome="none"
        glassEffectStyle="regular"
        tintColor="transparent"
        fallbackClassName="border border-border"
        className="flex-row items-center gap-3.5 px-[15px]"
        style={{ borderRadius: HOME_SEARCH_PILL_HEIGHT / 2, height: HOME_SEARCH_PILL_HEIGHT }}
      >
        <AppGlyph name="search" size={22} colorClassName="accent-foreground" />
        <Text className="flex-1 text-center text-[17px] leading-[22px] text-foreground-muted">
          Search
        </Text>
        <View className="w-[22px]" />
      </GlassSurface>
    </Pressable>
  );
}
