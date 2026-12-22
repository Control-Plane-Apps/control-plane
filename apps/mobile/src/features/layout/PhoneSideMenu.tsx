import { useIsFocused } from "@react-navigation/native";
import {
  createContext,
  use,
  useEffect,
  useLayoutEffect,
  useMemo,
  useState,
  type ReactNode,
  type Dispatch,
  type SetStateAction,
} from "react";
import {
  Animated,
  Easing,
  Keyboard,
  PanResponder,
  Pressable,
  ScrollView,
  View,
  useWindowDimensions,
} from "react-native";
import { useReducedMotion } from "react-native-reanimated";
import { phoneMenuFrame, phoneMenuWidth, isMenuDismissSwipe } from "./phoneMenu.logic";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppGlyph, type AppGlyphName } from "../../components/AppSymbolGlyph";
import { AppText as Text } from "../../components/AppText";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";

interface Menu {
  readonly content: ReactNode;
  readonly onClose: () => void;
  readonly open: boolean;
}

const MenuContext = createContext<Dispatch<SetStateAction<Menu | null>> | null>(null);

// The native header lives above ThreadRouteScreen. Translate the entire navigator
// so its header, feed, composer and tabs move together without remounting.
export function PhoneMenuHost({ children }: { readonly children: ReactNode }) {
  const [menu, setMenu] = useState<Menu | null>(null);
  const [offset] = useState(() => new Animated.Value(0));
  const { width } = useWindowDimensions();
  const insets = useSafeAreaInsets();
  const menuWidth = phoneMenuWidth(width);
  const reduced = useReducedMotion();
  const { themeAppearance } = useAppearancePreferences();
  const isDark = themeAppearance === "dark";
  const open = menu?.open;

  useEffect(() => {
    if (open === undefined) return;
    if (open) Keyboard.dismiss();
    const slide = Animated.timing(offset, {
      toValue: open ? menuWidth : 0,
      duration: reduced ? 0 : 220,
      easing: Easing.out(Easing.cubic),
      useNativeDriver: true,
    });
    slide.start(({ finished }) => {
      if (finished && !open) setMenu((current) => (current?.open ? current : null));
    });
    return () => slide.stop();
  }, [menuWidth, offset, open, reduced]);

  // Streaming agent updates can replace the rows during a swipe.
  const closeMenu = menu?.onClose;
  const swipe = useMemo(
    () =>
      PanResponder.create({
        onMoveShouldSetPanResponderCapture: (_, { dx, dy }) => dx < -10 && -dx > Math.abs(dy),
        onPanResponderRelease: (_, gesture) => {
          if (isMenuDismissSwipe(gesture)) closeMenu?.();
        },
      }),
    [closeMenu],
  );

  return (
    <MenuContext value={setMenu}>
      <View
        className="flex-1 overflow-hidden"
        {...(open ? swipe.panHandlers : {})}
        accessibilityViewIsModal={!!menu}
        onAccessibilityEscape={menu?.onClose}
      >
        {menu && (
          <View
            className="absolute inset-0"
            style={{ backgroundColor: isDark ? "#171717" : "#fafafa" }}
            pointerEvents={open ? "auto" : "none"}
          >
            <View style={phoneMenuFrame(menuWidth, insets)}>{menu.content}</View>
          </View>
        )}
        <Animated.View
          className="flex-1 bg-screen"
          style={
            menu && {
              transform: [{ translateX: offset }],
              borderRadius: 44,
              shadowColor: "#000000",
              shadowOpacity: isDark ? 0.45 : 0.1,
              shadowRadius: 20,
              shadowOffset: { width: 0, height: 0 },
            }
          }
        >
          <View
            collapsable={false}
            className="flex-1"
            style={menu && { borderRadius: 44, overflow: "hidden" }}
            accessibilityElementsHidden={!!menu}
            pointerEvents={menu ? "none" : "auto"}
          >
            {children}
          </View>
          {menu && (
            <View
              className="absolute inset-0 border-hairline"
              style={{ borderRadius: 44, borderWidth: 1 }}
            >
              <Pressable
                style={{ width: width - menuWidth, flex: 1 }}
                accessibilityRole="button"
                accessibilityLabel="Close menu"
                onPress={menu.onClose}
              />
            </View>
          )}
        </Animated.View>
      </View>
    </MenuContext>
  );
}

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
  const setMenu = use(MenuContext);
  const focused = useIsFocused();
  const { open, onClose } = props;

  useLayoutEffect(() => {
    if (!open || !setMenu) return;
    if (!focused) {
      onClose();
      return;
    }
    const run = (action: PhoneSideMenuAction) => {
      onClose();
      action.onPress();
    };
    const content = (
      <ScrollView
        contentInsetAdjustmentBehavior="never"
        contentContainerStyle={{
          paddingTop: 8,
          paddingBottom: 16,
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
    );
    const menu = { content, onClose, open };
    setMenu(menu);
    // Keep the last rows visible while closing, even if the route has unmounted.
    return () => setMenu((current) => (current === menu ? { ...menu, open: false } : current));
  }, [focused, onClose, open, props, setMenu]);

  return null;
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
