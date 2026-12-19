import { useResolveClassNames } from "uniwind";
import type { SFSymbol } from "expo-symbols";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Pressable, StyleSheet, View, type StyleProp, type ViewStyle } from "react-native";
import Animated, { FadeInDown, FadeOutDown } from "react-native-reanimated";
import Svg, { Defs, LinearGradient, Rect, Stop } from "react-native-svg";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { SymbolView, type AppSymbolName } from "../../components/AppSymbol";
import { AppText as Text } from "../../components/AppText";
import { PillNotice } from "../../components/PillNotice";
import { cn } from "../../lib/cn";

// Fork-owned. Small pieces shared by the Tasks and Status screens.

/** Drops AppTextInput's boxed field chrome for inline, in-row editing. */
export const BARE_INPUT_STYLE = {
  borderWidth: 0,
  borderRadius: 0,
  backgroundColor: "transparent",
  minHeight: 0,
  paddingHorizontal: 0,
  paddingVertical: 0,
} as const;

/** An SF Symbol with an Android fallback from the app's Material map. */
export function symbol(
  ios: SFSymbol,
  android: Extract<AppSymbolName, { ios: SFSymbol }>["android"] = "check",
): AppSymbolName {
  return { ios, android };
}

export interface TaskPalette {
  readonly accent: string;
  readonly accentForeground: string;
  readonly needsYou: string;
  readonly working: string;
  readonly done: string;
  readonly doneText: string;
  readonly queued: string;
  readonly overdue: string;
  readonly warningSurface: string;
  readonly warningBorder: string;
  readonly warningText: string;
  readonly chip: string;
  readonly dashed: string;
  readonly swipeSelect: string;
  readonly swipeMove: string;
  readonly checkboxBorder: string;
  readonly shadow: string;
  readonly swipeSchedule: string;
  readonly card: string;
  readonly mutedForeground: string;
  /** The selected range chip: ink on paper, inverted in dark. */
  readonly selectedChip: string;
  readonly selectedChipForeground: string;
}

function colorOf(style: unknown, key: "backgroundColor" | "color" | "borderColor"): string {
  const flat = StyleSheet.flatten(style as never) as Record<string, unknown> | undefined;
  const value = flat?.[key];
  return typeof value === "string" ? value : "transparent";
}

/**
 * Every task color is a theme token (Paper and clay): clay primary for
 * actions, amber / teal-blue / olive for needs you / working / done.
 */
export function useTaskPalette(): TaskPalette {
  const primary = colorOf(useResolveClassNames("bg-primary"), "backgroundColor");
  const onPrimary = colorOf(useResolveClassNames("text-primary-foreground"), "color");
  const warning = colorOf(useResolveClassNames("bg-warning-accent"), "backgroundColor");
  const info = colorOf(useResolveClassNames("bg-info-accent"), "backgroundColor");
  const success = colorOf(useResolveClassNames("bg-success-accent"), "backgroundColor");
  const warningSurface = colorOf(useResolveClassNames("bg-warning"), "backgroundColor");
  const warningBorder = colorOf(useResolveClassNames("border-warning-border"), "borderColor");
  const warningText = colorOf(useResolveClassNames("text-warning-foreground"), "color");
  const tertiary = colorOf(useResolveClassNames("text-foreground-tertiary"), "color");
  const muted = colorOf(useResolveClassNames("text-foreground-muted"), "color");
  const secondaryText = colorOf(useResolveClassNames("text-foreground-secondary"), "color");
  const chip = colorOf(useResolveClassNames("bg-subtle-strong"), "backgroundColor");
  const checkboxBorder = colorOf(useResolveClassNames("border-input-border"), "borderColor");
  const shadow = colorOf(useResolveClassNames("bg-primary-shadow"), "backgroundColor");
  const card = colorOf(useResolveClassNames("bg-card"), "backgroundColor");
  const ink = colorOf(useResolveClassNames("bg-foreground"), "backgroundColor");
  const paper = colorOf(useResolveClassNames("text-screen"), "color");
  const danger = colorOf(useResolveClassNames("text-danger-foreground"), "color");
  return {
    accent: primary,
    accentForeground: onPrimary,
    needsYou: warning,
    working: info,
    done: success,
    doneText: success,
    queued: tertiary,
    overdue: danger,
    warningSurface,
    warningBorder,
    warningText,
    chip,
    dashed: muted,
    swipeSelect: chip,
    swipeMove: secondaryText,
    swipeSchedule: info,
    checkboxBorder,
    shadow,
    card,
    mutedForeground: muted,
    selectedChip: ink,
    selectedChipForeground: paper,
  };
}

/** The square checkbox; dashed while the task is a coordinator's proposal. */
export function TaskCheckbox(props: {
  readonly checked: boolean;
  readonly proposed?: boolean;
  readonly selecting?: boolean;
  readonly label: string;
  readonly onPress: () => void;
  readonly disabled?: boolean;
}) {
  const palette = useTaskPalette();
  return (
    <Pressable
      accessibilityRole="checkbox"
      accessibilityLabel={props.label}
      accessibilityState={{ checked: props.checked, disabled: props.disabled }}
      disabled={props.disabled}
      hitSlop={6}
      onPress={props.onPress}
      className="size-11 items-center justify-center"
      style={({ pressed }) => ({ opacity: pressed ? 0.6 : 1 })}
    >
      <View
        style={{
          width: 24,
          height: 24,
          borderRadius: 12,
          borderWidth: props.checked ? 0 : 1.5,
          borderStyle: props.proposed ? "dashed" : "solid",
          borderColor: props.proposed ? palette.dashed : palette.checkboxBorder,
          backgroundColor: props.checked ? palette.accent : "transparent",
          alignItems: "center",
          justifyContent: "center",
        }}
      >
        {props.checked ? (
          <SymbolView
            name={symbol("checkmark")}
            size={12}
            tintColor={palette.accentForeground}
            type="monochrome"
            weight="bold"
          />
        ) : null}
      </View>
    </Pressable>
  );
}

export function TaskChip(props: {
  readonly label: string;
  readonly icon?: AppSymbolName;
  readonly iconTint?: string;
  readonly active: boolean;
  readonly accessibilityLabel?: string;
  readonly onPress?: () => void;
  readonly disabled?: boolean;
  readonly leading?: ReactNode;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={props.accessibilityLabel ?? props.label}
      disabled={props.disabled}
      onPress={props.onPress}
      hitSlop={{ top: 4, bottom: 4 }}
      className="min-h-8 flex-row items-center gap-1.5 rounded-full border border-border px-3"
      style={({ pressed }) => ({ opacity: props.disabled ? 0.4 : pressed ? 0.6 : 1 })}
    >
      {props.leading}
      {props.icon ? (
        <SymbolView
          name={props.icon}
          size={14}
          tintColorClassName={props.iconTint ? undefined : "accent-foreground-secondary"}
          tintColor={props.iconTint}
          type="monochrome"
        />
      ) : null}
      <Text
        className={
          props.active ? "text-[14px] text-foreground" : "text-[14px] text-foreground-secondary"
        }
        numberOfLines={1}
      >
        {props.label}
      </Text>
    </Pressable>
  );
}

/**
 * Parts-Spec section label: 15/20 regular grey with its count; red only for
 * Late. `trailing` sits at the right edge (Upcoming's date).
 */
export function SectionLabel(props: {
  readonly children: ReactNode;
  readonly count?: number;
  readonly tone?: "muted" | "late";
  readonly trailing?: ReactNode;
}) {
  const palette = useTaskPalette();
  const late = props.tone === "late";
  return (
    <View className="flex-row items-center gap-1.5 px-5 pb-1">
      <Text
        accessibilityRole="header"
        className={cn("text-detail", !late && "text-settings-section-title")}
        style={late ? { color: palette.overdue } : undefined}
      >
        {props.children}
      </Text>
      {props.count !== undefined && props.count > 0 ? (
        <Text
          className={cn("text-detail tabular-nums", !late && "text-foreground-muted")}
          style={late ? { color: palette.overdue } : undefined}
        >
          {props.count}
        </Text>
      ) : null}
      {props.trailing !== undefined ? <View className="ml-auto">{props.trailing}</View> : null}
    </View>
  );
}

/**
 * Content fades out under a fixed header: solid page color at the top edge,
 * gone `height` points below it.
 */
export function TopFade(props: { readonly height?: number }) {
  const screen = colorOf(useResolveClassNames("bg-screen"), "backgroundColor");
  return (
    <View
      pointerEvents="none"
      style={{ position: "absolute", left: 0, right: 0, top: 0, height: props.height ?? 16 }}
    >
      <Svg width="100%" height="100%">
        <Defs>
          <LinearGradient id="tasks-top-fade" x1="0%" x2="0%" y1="0%" y2="100%">
            <Stop offset="0%" stopColor={screen} stopOpacity={1} />
            <Stop offset="100%" stopColor={screen} stopOpacity={0} />
          </LinearGradient>
        </Defs>
        <Rect width="100%" height="100%" fill="url(#tasks-top-fade)" />
      </Svg>
    </View>
  );
}

/** A grouped card, as in the design's rounded lists. */
export function TaskCard(props: {
  readonly children: ReactNode;
  readonly style?: StyleProp<ViewStyle>;
}) {
  return (
    <View
      className="mx-4 overflow-hidden rounded-[18px] border border-border bg-card"
      style={props.style}
    >
      {props.children}
    </View>
  );
}

export function RowSeparator(props: { readonly inset?: number }) {
  return <View className="h-px bg-border" style={{ marginLeft: props.inset ?? 0 }} />;
}

export interface UndoNotice {
  readonly id: number;
  readonly text: string;
  readonly onUndo: () => void;
}

const UNDO_VISIBLE_MS = 6000;

/** "Checked off X · Undo": a bottom banner that hides itself. */
export function useUndoNotice() {
  const [notice, setNotice] = useState<UndoNotice | null>(null);
  const counter = useRef(0);
  useEffect(() => {
    if (notice === null) return;
    const timeout = setTimeout(() => setNotice(null), UNDO_VISIBLE_MS);
    return () => clearTimeout(timeout);
  }, [notice]);
  const show = useCallback((text: string, onUndo: () => void) => {
    counter.current += 1;
    setNotice({ id: counter.current, text, onUndo });
  }, []);
  const dismiss = useCallback(() => setNotice(null), []);
  return { notice, show, dismiss };
}

export function UndoBanner(props: {
  readonly notice: UndoNotice | null;
  readonly onDismiss: () => void;
  readonly bottomOffset?: number;
  readonly inline?: boolean;
}) {
  const insets = useSafeAreaInsets();
  if (props.notice === null) return null;
  const notice = props.notice;
  return (
    <Animated.View
      key={notice.id}
      entering={FadeInDown.duration(180)}
      exiting={FadeOutDown.duration(140)}
      pointerEvents="box-none"
      style={
        props.inline
          ? { alignItems: "center" }
          : {
              position: "absolute",
              left: 20,
              right: 20,
              bottom: (props.bottomOffset ?? 0) + Math.max(insets.bottom, 12) + 8,
              alignItems: "center",
            }
      }
    >
      <PillNotice text={notice.text} onUndo={notice.onUndo} onDismiss={props.onDismiss} />
    </Animated.View>
  );
}

/** The amber "• 2 need you" pill: header, Project rows. */
export function NeedsYouPill(props: {
  readonly count: number;
  readonly compact?: boolean;
  /** Narrow rows (iPad sidebar) show the count alone. */
  readonly countOnly?: boolean;
  readonly onPress?: () => void;
  readonly accessibilityLabel?: string;
}) {
  const palette = useTaskPalette();
  const body = (
    <View
      accessibilityLabel={props.onPress === undefined ? `${props.count} need you` : undefined}
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 6,
        paddingHorizontal: props.compact ? 8 : 10,
        height: props.compact ? 24 : 30,
        borderRadius: 15,
        backgroundColor: palette.warningSurface,
        borderWidth: 1,
        borderColor: palette.warningBorder,
      }}
    >
      <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: palette.needsYou }} />
      <Text
        className={props.compact ? "text-[13px] font-t3-medium" : "text-[14px] font-t3-bold"}
        style={{ color: palette.warningText }}
        numberOfLines={1}
      >
        {props.countOnly ? props.count : `${props.count} need you`}
      </Text>
    </View>
  );
  if (props.onPress === undefined) return body;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={props.accessibilityLabel ?? `Summary, ${props.count} need you`}
      onPress={props.onPress}
      hitSlop={8}
      style={({ pressed }) => ({
        opacity: pressed ? 0.6 : 1,
        minHeight: 44,
        justifyContent: "center",
      })}
    >
      {body}
    </Pressable>
  );
}
