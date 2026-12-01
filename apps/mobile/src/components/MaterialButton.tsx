import { ActivityIndicator, Pressable } from "react-native";
import { cn } from "../lib/cn";
import { AppText } from "./AppText";

export interface MaterialButtonProps {
  readonly label: string;
  readonly onPress: () => void;
  readonly disabled?: boolean;
  readonly loading?: boolean;
  readonly tone?: "primary" | "secondary" | "danger" | "text";
  readonly fullWidth?: boolean;
}

export function MaterialButton(props: MaterialButtonProps) {
  const tone = props.tone ?? "secondary";
  const disabled = Boolean(props.disabled || props.loading);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={props.label}
      accessibilityState={{ disabled, busy: Boolean(props.loading) }}
      disabled={disabled}
      onPress={props.onPress}
      hitSlop={3}
      className={cn(
        "min-h-[38px] flex-row items-center justify-center gap-2 rounded-full px-4 py-1 active:opacity-70",
        props.fullWidth ? "w-full" : "self-start",
        tone === "primary" && "bg-primary",
        tone === "secondary" && "border border-input-border",
        tone === "danger" && "bg-danger",
        disabled && "opacity-50",
      )}
    >
      {props.loading ? <ActivityIndicator size="small" /> : null}
      <AppText
        className={cn(
          "text-center text-[14.5px] font-t3-medium",
          tone === "primary" && "text-primary-foreground",
          tone === "text" && "text-foreground-secondary",
          tone === "danger" && "text-danger-foreground",
        )}
      >
        {props.label}
      </AppText>
    </Pressable>
  );
}
