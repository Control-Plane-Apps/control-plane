import { useEffect, useState, type ReactNode } from "react";
import {
  AccessibilityInfo,
  Animated,
  Easing,
  Modal,
  Pressable,
  ScrollView,
  View,
  useWindowDimensions,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppGlyph, type AppGlyphName } from "../../components/AppSymbolGlyph";
import { AppText as Text } from "../../components/AppText";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";

// Fork-owned. The iPhone's left menu (boards Phone-Assistant-Menu and
// Phone-Coordinator-Menu): a title with its mark, a few action rows, and an
// optional list below. It slides in over the screen it belongs to and leaves
// a strip of that screen visible on the right; tapping the strip closes it.

const MENU_WIDTH = 328;
const SLIDE_MS = 220;

export interface PhoneSideMenuAction {
  readonly key: string;
  readonly label: string;
  readonly icon: AppGlyphName;
  readonly onPress: () => void;
}

export function PhoneSideMenu(props: {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly title: string;
  readonly mark: ReactNode;
  readonly actions: ReadonlyArray<PhoneSideMenuAction>;
  /** Rendered under the actions, e.g. a Project's Agents list. */
  readonly children?: ReactNode;
}) {
  const insets = useSafeAreaInsets();
  const { width } = useWindowDimensions();
  const { themeAppearance } = useAppearancePreferences();
  const isDark = themeAppearance === "dark";
  const menuWidth = Math.min(MENU_WIDTH, width - 56);
  const [visible, setVisible] = useState(props.open);
  const [offset] = useState(() => new Animated.Value(props.open ? 0 : -menuWidth));

  // Mount the modal as soon as it opens; it unmounts after the closing slide.
  if (props.open && !visible) setVisible(true);
  useEffect(() => {
    let cancelled = false;
    void AccessibilityInfo.isReduceMotionEnabled().then((reduced) => {
      if (cancelled) return;
      Animated.timing(offset, {
        toValue: props.open ? 0 : -menuWidth,
        duration: reduced ? 0 : SLIDE_MS,
        easing: Easing.out(Easing.cubic),
        useNativeDriver: true,
      }).start(({ finished }) => {
        if (finished && !props.open) setVisible(false);
      });
    });
    return () => {
      cancelled = true;
    };
  }, [menuWidth, offset, props.open]);

  // Each action closes the menu first, so the screen it opens is not under it.
  const run = (action: PhoneSideMenuAction) => {
    props.onClose();
    action.onPress();
  };

  return (
    <Modal
      transparent
      visible={visible}
      animationType="none"
      onRequestClose={props.onClose}
      statusBarTranslucent
    >
      <View className="flex-1 flex-row">
        <Animated.View
          accessibilityViewIsModal
          className="h-full border-r border-hairline bg-drawer"
          style={{
            width: menuWidth,
            transform: [{ translateX: offset }],
            shadowColor: "#000000",
            shadowOpacity: isDark ? 0.45 : 0.1,
            shadowRadius: isDark ? 24 : 20,
            shadowOffset: { width: 4, height: 0 },
          }}
        >
          <ScrollView
            contentContainerStyle={{
              paddingTop: insets.top + 8,
              paddingBottom: insets.bottom + 16,
              paddingLeft: 22,
              paddingRight: 22,
            }}
          >
            <View className="h-11 flex-row items-center gap-2.5">
              {props.mark}
              <Text
                accessibilityRole="header"
                className="min-w-0 flex-1 text-[20px] leading-[26px] font-t3-semibold"
                numberOfLines={1}
              >
                {props.title}
              </Text>
            </View>
            <View className="pt-2.5">
              {props.actions.map((action) => (
                <PhoneSideMenuRow
                  key={action.key}
                  label={action.label}
                  icon={action.icon}
                  onPress={() => run(action)}
                />
              ))}
            </View>
            {props.children}
          </ScrollView>
        </Animated.View>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Close menu"
          className="flex-1"
          onPress={props.onClose}
        />
      </View>
    </Modal>
  );
}

/** One 48pt row: icon, label. Also used for "New thread" under a Project's agents. */
export function PhoneSideMenuRow(props: {
  readonly label: string;
  readonly icon: AppGlyphName;
  readonly muted?: boolean;
  readonly onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={props.label}
      className="min-h-12 flex-row items-center gap-3.5"
      onPress={props.onPress}
      style={({ pressed }) => ({ opacity: pressed ? 0.6 : 1 })}
    >
      <AppGlyph
        name={props.icon}
        size={props.muted ? 20 : 22}
        colorClassName={props.muted ? "accent-foreground-muted" : "accent-foreground"}
      />
      <Text
        className={
          props.muted
            ? "min-w-0 flex-1 text-[17px] text-foreground-muted"
            : "min-w-0 flex-1 text-[17px] text-foreground"
        }
        numberOfLines={1}
      >
        {props.label}
      </Text>
    </Pressable>
  );
}

/** The "Agents" heading and its rows: a title and a working or finished dot. */
export function PhoneSideMenuSection(props: {
  readonly title: string;
  readonly children: ReactNode;
}) {
  return (
    <View>
      <Text className="pt-6 pb-1.5 text-[15px] leading-5 text-foreground-muted">{props.title}</Text>
      {props.children}
    </View>
  );
}

export function PhoneSideMenuItem(props: {
  readonly label: string;
  readonly trailing?: ReactNode;
  readonly accessibilityLabel?: string;
  readonly onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={props.accessibilityLabel ?? props.label}
      className="min-h-[46px] flex-row items-center gap-2.5"
      onPress={props.onPress}
      style={({ pressed }) => ({ opacity: pressed ? 0.6 : 1 })}
    >
      <Text className="min-w-0 flex-1 text-[17px] text-foreground" numberOfLines={1}>
        {props.label}
      </Text>
      {props.trailing}
    </Pressable>
  );
}
