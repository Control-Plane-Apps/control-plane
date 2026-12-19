import { Platform, Pressable, View } from "react-native";
import { ScopedTheme, ScopedVariables } from "uniwind";

import { AppText as Text } from "../../../../components/AppText";
import { type MobileThemeMode } from "../../../../lib/mobileTheme";
import { cn } from "../../../../lib/cn";
import { useAppearancePreferences } from "../AppearancePreferencesProvider";

const APPEARANCE_MODES: ReadonlyArray<{
  readonly id: MobileThemeMode;
  readonly label: string;
}> = [
  { id: "system", label: "System" },
  { id: "light", label: "Light" },
  { id: "dark", label: "Dark" },
];

function PreviewPane(props: { readonly compact?: boolean }) {
  return (
    <View className="flex-1 overflow-hidden bg-screen">
      <View
        className={cn("bg-card", props.compact ? "h-[18px] gap-0.5 px-1" : "h-[18px] gap-1 px-1.5")}
      >
        <View className="mt-2 flex-row items-center gap-1">
          <View className="size-1.5 rounded-full bg-primary" />
          <View className="h-1 flex-1 rounded-full bg-foreground-muted" />
        </View>
      </View>
      <View
        className={
          props.compact ? "flex-1 justify-between px-1 py-2" : "flex-1 justify-between px-1.5 py-2"
        }
      >
        <View className="gap-1">
          <View className="h-1.5 w-[72%] rounded-full bg-subtle-strong" />
          <View className="h-1.5 w-[46%] rounded-full bg-subtle-strong" />
        </View>
        <View className="items-end gap-1 pb-2">
          <View className="h-3 w-[78%] rounded-full bg-user-bubble" />
          <View className="h-1 w-[38%] rounded-full bg-foreground-muted" />
        </View>
      </View>
    </View>
  );
}

function ModePreview(props: { readonly mode: MobileThemeMode }) {
  const { themeVariablesByAppearance } = useAppearancePreferences();
  if (props.mode === "system") {
    return (
      <View className="h-24 w-14 self-center rounded-[16px] border-[1.5px] border-border bg-drawer p-[3px]">
        <View className="flex-1 flex-row overflow-hidden rounded-[11px]">
          <ScopedTheme theme="light">
            <ScopedVariables variables={themeVariablesByAppearance.light}>
              <PreviewPane compact />
            </ScopedVariables>
          </ScopedTheme>
          <ScopedTheme theme="dark">
            <ScopedVariables variables={themeVariablesByAppearance.dark}>
              <PreviewPane compact />
            </ScopedVariables>
          </ScopedTheme>
        </View>
        <View className="absolute bottom-[6px] left-1/2 h-1 w-4 -translate-x-1/2 rounded-full bg-foreground-muted" />
      </View>
    );
  }

  return (
    <ScopedTheme theme={props.mode}>
      <View className="h-24 w-14 self-center rounded-[16px] border-[1.5px] border-border bg-drawer p-[3px]">
        <View className="flex-1 flex-row overflow-hidden rounded-[11px]">
          <ScopedVariables variables={themeVariablesByAppearance[props.mode]}>
            <PreviewPane />
          </ScopedVariables>
        </View>
        <View className="absolute bottom-[6px] left-1/2 h-1 w-4 -translate-x-1/2 rounded-full bg-foreground-muted" />
      </View>
    </ScopedTheme>
  );
}

function ModeCard(props: {
  readonly disabled: boolean;
  readonly label: string;
  readonly mode: MobileThemeMode;
  readonly onPress: () => void;
  readonly selected: boolean;
}) {
  return (
    <Pressable
      accessibilityLabel={`${props.label} appearance`}
      accessibilityRole="radio"
      accessibilityState={{ checked: props.selected, disabled: props.disabled }}
      className={cn(
        "min-w-0 flex-1 gap-2 rounded-[24px] p-2 active:scale-[0.97]",
        props.selected ? "border-2 border-primary bg-subtle" : "border border-border bg-card",
      )}
      disabled={props.disabled}
      onPress={props.onPress}
    >
      <ModePreview mode={props.mode} />
      <Text
        className={
          props.selected
            ? "text-center text-base font-t3-bold text-foreground"
            : "text-center text-base text-foreground-muted"
        }
      >
        {props.label}
      </Text>
    </Pressable>
  );
}

function SectionLabel({ children }: { readonly children: string }) {
  return <Text className="px-2 text-sm font-t3-medium text-foreground-muted">{children}</Text>;
}

// Phone-Settings-Appearance: a full-bleed screen mock per scheme. The colors
// depict the scheme, not the current theme, so they are literal.
const MOCK_COLORS = {
  light: { screen: "#ffffff", bubble: "#e7e7e5", composer: "#ffffff", send: "#1b1b19" },
  dark: { screen: "#0d0e0f", bubble: "#26272a", composer: "#1c1d1f", send: "#ececeb" },
} as const;
const MOCK_LINE = "rgba(127,127,127,0.28)";

function SchemeMock(props: { readonly scheme: "light" | "dark" }) {
  const colors = MOCK_COLORS[props.scheme];
  return (
    <View className="absolute inset-0" style={{ backgroundColor: colors.screen }}>
      <View
        className="absolute rounded-[8px]"
        style={{
          right: "10%",
          top: "13%",
          height: "11%",
          width: "46%",
          backgroundColor: colors.bubble,
        }}
      />
      {[
        { top: "34%", width: "72%" },
        { top: "42%", width: "60%" },
        { top: "50%", width: "40%" },
      ].map((line) => (
        <View
          key={line.top}
          className="absolute rounded-[3px]"
          style={{
            left: "10%",
            top: line.top as `${number}%`,
            width: line.width as `${number}%`,
            height: "4%",
            backgroundColor: MOCK_LINE,
          }}
        />
      ))}
      <View
        className="absolute rounded-[11px]"
        style={{
          left: "9%",
          right: "9%",
          bottom: "9%",
          height: "15%",
          backgroundColor: colors.composer,
          borderColor: MOCK_LINE,
          borderWidth: 1,
        }}
      />
      <View
        className="absolute rounded-full"
        style={{ right: "14%", bottom: "13%", width: 11, height: 11, backgroundColor: colors.send }}
      />
    </View>
  );
}

/** 110x150 at full width; System shows light on the left half and dark on the right. */
function SchemePreview(props: { readonly mode: MobileThemeMode }) {
  if (props.mode !== "system") return <SchemeMock scheme={props.mode} />;
  return (
    <>
      <SchemeMock scheme="dark" />
      <View className="absolute inset-y-0 left-0 w-1/2 overflow-hidden">
        <View className="absolute inset-y-0 left-0 w-[200%]">
          <SchemeMock scheme="light" />
        </View>
      </View>
    </>
  );
}

function SchemeCard(props: {
  readonly disabled: boolean;
  readonly label: string;
  readonly mode: MobileThemeMode;
  readonly onPress: () => void;
  readonly selected: boolean;
}) {
  // Selected: a 2pt blue ring 2pt outside the preview. Unselected: a 1pt line.
  return (
    <Pressable
      accessibilityLabel={`${props.label} appearance`}
      accessibilityRole="radio"
      accessibilityState={{ checked: props.selected, disabled: props.disabled }}
      className="min-w-0 max-w-[118px] flex-1 items-center gap-2 active:opacity-80"
      disabled={props.disabled}
      onPress={props.onPress}
    >
      <View
        className={cn(
          "w-full rounded-[24px] border-2 p-[2px]",
          props.selected ? "border-settings-accent" : "border-transparent",
        )}
      >
        <View
          className={cn(
            "w-full overflow-hidden rounded-[20px]",
            !props.selected && "border border-border",
          )}
          style={{ aspectRatio: 110 / 150 }}
        >
          <SchemePreview mode={props.mode} />
        </View>
      </View>
      <Text
        className={cn(
          "text-center text-[15px] leading-[18px]",
          props.selected ? "text-foreground" : "text-foreground-muted",
        )}
      >
        {props.label}
      </Text>
    </Pressable>
  );
}

export function ThemeAppearanceSection() {
  const { isReady, setThemeMode, themeMode } = useAppearancePreferences();

  if (Platform.OS === "ios") {
    return (
      <View>
        <Text className="px-4 pb-[10px] text-detail text-settings-section-title">Color scheme</Text>
        <View
          accessibilityLabel="Color scheme"
          accessibilityRole="radiogroup"
          className="flex-row justify-between px-1"
        >
          {APPEARANCE_MODES.map((mode) => (
            <SchemeCard
              disabled={!isReady}
              key={mode.id}
              label={mode.label}
              mode={mode.id}
              onPress={() => setThemeMode(mode.id)}
              selected={mode.id === themeMode}
            />
          ))}
        </View>
      </View>
    );
  }

  return (
    <View className="gap-6">
      <View className="gap-2">
        <SectionLabel>Color scheme</SectionLabel>
        <View accessibilityRole="radiogroup" className="flex-row gap-2">
          {APPEARANCE_MODES.map((mode) => (
            <ModeCard
              disabled={!isReady}
              key={mode.id}
              label={mode.label}
              mode={mode.id}
              onPress={() => setThemeMode(mode.id)}
              selected={mode.id === themeMode}
            />
          ))}
        </View>
      </View>
    </View>
  );
}
