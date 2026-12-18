import { ActivityIndicator, Pressable } from "react-native";

import { SymbolView } from "../../components/AppSymbol";
import { cn } from "../../lib/cn";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";

import { HeaderCircleButton } from "./statusUi";
import { useStatusRefresh, type StatusRefresh } from "./useStatusRefresh";

// Fork-owned. The Status header's refresh icon: asks the coordinator to
// refresh the board. A spinner stands in for the glyph while asked, and the
// icon dims when the coordinator's machine is away (the hint says why).

export const STATUS_REFRESH_LABEL = "Ask for a status refresh";

export function StatusRefreshButton(props: {
  readonly refresh: StatusRefresh;
  readonly variant: "plain" | "section" | "circle";
}) {
  const { asked, blockedReason, request } = props.refresh;
  const inert = asked || blockedReason !== null;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={STATUS_REFRESH_LABEL}
      accessibilityHint={
        blockedReason ?? (asked ? "Asked. Waiting for the coordinator" : undefined)
      }
      accessibilityState={{ disabled: inert, busy: asked }}
      onPress={() => {
        if (!inert) request();
      }}
      hitSlop={props.variant === "section" ? 7 : undefined}
      className={cn(
        "items-center justify-center",
        props.variant === "section" ? "size-[30px]" : "size-11",
        props.variant === "circle" && "rounded-full",
        blockedReason !== null && "opacity-40",
      )}
    >
      {props.variant === "circle" ? (
        <HeaderCircleButton label={STATUS_REFRESH_LABEL}>
          {asked ? (
            <ActivityIndicator size="small" />
          ) : (
            <SymbolView
              name="arrow.clockwise"
              size={19}
              tintColorClassName="accent-foreground"
              type="monochrome"
            />
          )}
        </HeaderCircleButton>
      ) : asked ? (
        <ActivityIndicator size="small" />
      ) : (
        <SymbolView
          name="arrow.clockwise"
          size={15}
          tintColorClassName="accent-icon-muted"
          type="monochrome"
          weight="semibold"
        />
      )}
    </Pressable>
  );
}

/** The icon wired to one Project's coordinator. */
export function ProjectStatusRefreshButton(props: {
  readonly project: EnvironmentProject;
  readonly variant: "plain" | "section" | "circle";
}) {
  const refresh = useStatusRefresh(props.project);
  return <StatusRefreshButton refresh={refresh} variant={props.variant} />;
}
