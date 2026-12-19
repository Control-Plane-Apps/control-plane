import { Pressable, View } from "react-native";

import { AppGlyph } from "../../components/AppSymbolGlyph";
import { RaisedCard } from "../../components/FoundationSurfaces";
import { AppText as Text } from "../../components/AppText";

// Fork-owned. The Main screen's bottom Search pill (board Phone-Main-Tiles),
// in the composer's place above the tab bar. It opens the search field.

export function HomeSearchPill(props: { readonly bottom: number; readonly onPress: () => void }) {
  return (
    <Pressable
      accessibilityRole="search"
      accessibilityLabel="Search"
      onPress={props.onPress}
      className="absolute left-5 right-5"
      style={({ pressed }) => ({ bottom: props.bottom, opacity: pressed ? 0.8 : 1 })}
    >
      <RaisedCard
        className="h-12 flex-row items-center gap-3.5 px-[15px]"
        style={{ borderRadius: 24 }}
      >
        <AppGlyph name="search" size={22} colorClassName="accent-foreground" />
        <Text className="flex-1 text-center text-[17px] leading-[22px] text-foreground-muted">
          Search
        </Text>
        <View className="w-[22px]" />
      </RaisedCard>
    </Pressable>
  );
}
