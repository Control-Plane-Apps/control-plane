import { statusAttention } from "@cp/client-runtime/state/projectSummary";
import { AppText as Text } from "../../components/AppText";
import { Pressable, View } from "react-native";
import Svg, { Circle, Path } from "react-native-svg";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";
import type { PhoneLine } from "./phoneStatus.logic";

export function useStatusColors() {
  const { themeAppearance, themeVariables: t } = useAppearancePreferences();
  const dark = themeAppearance === "dark";
  return {
    dark,
    ink: dark ? t["--color-foreground"] : "#1b1c1f",
    muted: dark ? t["--color-foreground-secondary"] : "#6a6b6d",
    soft: dark ? t["--color-foreground-muted"] : "#8e8f90",
    faint: dark ? t["--color-icon-subtle"] : "#a4a4a5",
    question: dark ? t["--color-warning-accent"] : "#f97316",
    working: dark ? t["--color-info-accent"] : "#3b82f6",
    done: dark ? t["--color-success-accent"] : "#16a34a",
    stuck: t["--color-danger-border"],
    link: t["--color-link"],
    paper: t["--color-card"],
    rule: t["--color-border-subtle"],
    border: t["--color-composer-border"],
    selected: dark ? t["--color-subtle-strong"] : "#ebebeb",
    chip: dark ? t["--color-card-alt"] : "#f3f3f3",
  };
}
export function StatusToggle({
  lines,
  toggle,
}: {
  lines: readonly PhoneLine[];
  toggle: () => void;
}) {
  const c = useStatusColors();
  const attention = statusAttention(lines.map((l) => l.stage));
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={attention ? "Status, " + attention.label : "Status"}
      onPress={toggle}
      className="size-11 items-center justify-center"
    >
      <View className="size-9 items-center justify-center rounded-full">
        <Svg
          width={22}
          height={22}
          viewBox="0 0 24 24"
          fill="none"
          stroke={c.ink}
          strokeWidth={1.64}
          strokeLinecap="round"
        >
          <Path d="M4.8 9.8Q5.3 7.8 7.5 7.8H16.5Q18.7 7.8 19.2 9.8M6.3 5.6Q6.8 3.6 9 3.6H15Q17.2 3.6 17.7 5.6" />
          <Path
            d="M7 12H17Q20.5 12 20.5 15.5V17Q20.5 20.5 17 20.5H7Q3.5 20.5 3.5 17V15.5Q3.5 12 7 12Z"
            stroke={c.ink}
            fill="none"
          />
        </Svg>
        {attention && (
          <View
            style={{
              position: "absolute",
              right: 0,
              top: 0,
              width: 19,
              height: 19,
              borderRadius: 10,
              alignItems: "center",
              justifyContent: "center",
              backgroundColor: attention.color,
            }}
          >
            <Text style={{ color: "white", fontSize: 15, fontWeight: "700" }}>
              {attention.symbol}
            </Text>
          </View>
        )}
      </View>
    </Pressable>
  );
}
export function LineIcon({ line }: { line: PhoneLine }) {
  const c = useStatusColors();
  const color = line.stage === "queued" ? c.soft : c[line.stage];
  return (
    <Svg
      width={20}
      height={20}
      viewBox="0 0 18 18"
      fill="none"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      {line.stage === "queued" ? (
        <Circle cx={9} cy={9} r={7.4} stroke={color} strokeOpacity={0.5} strokeWidth={2.2} />
      ) : line.stage === "working" ? (
        <>
          <Circle cx={9} cy={9} r={7.4} stroke={color} strokeOpacity={0.2} strokeWidth={2.2} />
          {line.progress > 0 ? (
            <Circle
              cx={9}
              cy={9}
              r={7.4}
              stroke={color}
              strokeWidth={2.2}
              strokeDasharray={[46.5 * line.progress, 46.5]}
              transform="rotate(-90 9 9)"
            />
          ) : null}
        </>
      ) : (
        <>
          <Circle cx={9} cy={9} r={8.5} fill={color} />
          <Path
            stroke="#fff"
            strokeWidth={1.7}
            d={
              line.stage === "question"
                ? "M6.9 7.2Q6.9 5 9 5 11.1 5 11.1 6.9 11.1 8.2 9 9.1V10.1M9 12.9V12.95"
                : line.stage === "done"
                  ? "M5.4 9.3 7.9 11.7 12.7 6.5"
                  : "M9 5V10M9 13v.1"
            }
          />
        </>
      )}
    </Svg>
  );
}
export function Chevron({ back = false }: { back?: boolean }) {
  const c = useStatusColors();
  return (
    <Svg width={back ? 16 : 14} height={back ? 16 : 14} viewBox="0 0 24 24" fill="none">
      <Path
        d={back ? "M15 5.8L9 12L15 18.2" : "M9 5.8L15 12L9 18.2"}
        stroke={back ? c.muted : c.faint}
        strokeWidth={2.23}
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </Svg>
  );
}
