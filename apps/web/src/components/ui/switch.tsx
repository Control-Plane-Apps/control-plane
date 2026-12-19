"use client";

import { Switch as SwitchPrimitive } from "@base-ui/react/switch";
import { createContext, useContext } from "react";

import { cn } from "~/lib/utils";

export type SwitchVariant = "default" | "settings";

/**
 * Default variant for switches below the provider. Settings pages provide
 * `settings` (36x20 blue, Settings-*.dc.html) so every switch on those pages
 * follows the design without changing the app-wide default.
 */
const SwitchVariantContext = createContext<SwitchVariant>("default");
export const SwitchVariantProvider = SwitchVariantContext.Provider;

/**
 * `mixed` renders the thumb centred on a muted track for a selection whose
 * targets disagree (the macOS mixed-state convention). It is presentational:
 * the caller still decides what a click sets, usually on for everyone.
 */
function Switch({
  className,
  size = "default",
  variant: variantProp,
  mixed = false,
  ...props
}: SwitchPrimitive.Root.Props & {
  size?: "default" | "sm";
  variant?: SwitchVariant;
  mixed?: boolean;
}) {
  const contextVariant = useContext(SwitchVariantContext);
  const variant = variantProp ?? contextVariant;
  const settings = variant === "settings";
  return (
    <SwitchPrimitive.Root
      className={cn(
        "inline-flex shrink-0 cursor-pointer items-center rounded-full p-[2px] outline-none transition-[background-color,box-shadow] duration-200 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-background data-disabled:cursor-not-allowed data-disabled:opacity-64",
        settings
          ? // 36x20 track, 16px thumb: 2px inset, 16px travel.
            "h-5 w-9 [--thumb-size:18px] data-checked:bg-settings-accent data-unchecked:bg-settings-switch-off data-[mixed]:bg-settings-switch-off"
          : cn(
              "h-[calc(var(--thumb-size)+2px)] w-[calc(var(--thumb-size)*2-2px)] data-checked:bg-primary data-unchecked:bg-input data-[mixed]:bg-input",
              size === "sm"
                ? "[--thumb-size:--spacing(4)] sm:[--thumb-size:--spacing(3.5)]"
                : "[--thumb-size:--spacing(5)] sm:[--thumb-size:--spacing(4)]",
            ),
        className,
      )}
      data-size={size}
      data-variant={variant}
      data-slot="switch"
      data-mixed={mixed ? "" : undefined}
      aria-checked={mixed ? "mixed" : undefined}
      {...props}
    >
      <SwitchPrimitive.Thumb
        className={cn(
          "pointer-events-none block size-[calc(var(--thumb-size)-2px)] shrink-0 origin-left in-[[role=switch]:active,[data-slot=label]:active,[data-slot=field-label]:active]:not-data-disabled:scale-x-110 in-[[role=switch]:active,[data-slot=label]:active,[data-slot=field-label]:active]:rounded-[var(--thumb-size)/calc(var(--thumb-size)*1.1)] rounded-(--thumb-size) bg-background shadow-sm/5 will-change-transform [transition:translate_.15s,border-radius_.15s,scale_.1s_.1s,transform-origin_.15s] data-checked:origin-right data-checked:translate-x-[calc(var(--thumb-size)-4px)]",
          mixed &&
            "translate-x-[calc((var(--thumb-size)-4px)/2)] opacity-70 data-checked:translate-x-[calc((var(--thumb-size)-4px)/2)]",
          settings && "bg-white shadow-[0_1px_2px_rgba(0,0,0,0.18)] data-checked:translate-x-4",
          settings && mixed && "translate-x-2 data-checked:translate-x-2",
        )}
        data-slot="switch-thumb"
      />
    </SwitchPrimitive.Root>
  );
}

export { Switch };
