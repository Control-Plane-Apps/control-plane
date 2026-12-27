import type { ComponentProps, ReactNode } from "react";
import { ChevronDownIcon } from "~/icons";

import { cn } from "../../lib/utils";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { SelectTrigger } from "../ui/select";
import { Switch } from "../ui/switch";

/**
 * Settings controls from the Settings-*.dc.html boards: 32px pills with a
 * flat fill (selects, text and number fields), 32px outline pills (buttons),
 * plain text buttons and a 36x20 blue switch. Tokens live in
 * `foundations.css` (`--settings-*`) with light and dark values, so these
 * never change the app-wide `Select`, `Input`, `Button` or `Switch`.
 */

/** Shared pill geometry: 32px tall, 16px radius, 14/20 text. */
const PILL_BASE =
  "h-8 min-h-8 rounded-2xl text-sm leading-5 font-normal sm:h-8 sm:min-h-8 sm:text-sm";

/** Filled pill: select triggers, text and number fields. */
export const SETTINGS_PILL_FILL_CLASSNAME = cn(
  PILL_BASE,
  "border-transparent bg-settings-pill text-foreground shadow-none",
);

/**
 * Trigger classes for the composer model/traits pickers (`ProviderModelPicker`
 * with `triggerVariant="outline"`) when they sit in a settings row: a filled
 * pill like every other settings select.
 */
export const SETTINGS_PILL_PICKER_TRIGGER_CLASSNAME = cn(
  SETTINGS_PILL_FILL_CLASSNAME,
  "min-w-0 max-w-none shrink-0 gap-[7px] pr-2.5 pl-3.5 [:hover,[data-pressed]]:bg-settings-pill-hover [&_svg]:text-settings-muted",
);

/** `SelectTrigger` as a filled pill with the design's 14px chevron. */
export function SettingsSelectTrigger({
  className,
  icon,
  ...props
}: Omit<ComponentProps<typeof SelectTrigger>, "variant" | "size">) {
  return (
    <SelectTrigger
      variant="ghost"
      size="sm"
      className={cn(
        SETTINGS_PILL_FILL_CLASSNAME,
        "w-auto min-w-0 gap-[7px] pr-2.5 pl-3.5 focus-visible:ring-2 focus-visible:ring-ring [:hover,[data-pressed]]:bg-settings-pill-hover [:hover,[data-pressed]]:text-foreground",
        className,
      )}
      icon={icon ?? <ChevronDownIcon aria-hidden className="size-3.5 text-settings-muted" />}
      {...props}
    />
  );
}

/** Muted inline text inside a pill, e.g. the "62% left" in "Work 62% left". */
export function SettingsPillMeta({ children }: { children: ReactNode }) {
  return <span className="text-settings-muted">{children}</span>;
}

/**
 * Outline pill button (Check for Updates, Choose icon, Open folder). `danger`
 * keeps the neutral border and turns the label red (Delete Project).
 */
export function SettingsPillButton({
  tone = "default",
  className,
  ...props
}: Omit<ComponentProps<typeof Button>, "variant" | "size"> & {
  tone?: "default" | "danger";
}) {
  return (
    <Button
      variant="outline"
      size="sm"
      className={cn(
        PILL_BASE,
        "gap-[7px] border-settings-outline bg-transparent px-3.5 [:hover,[data-pressed]]:bg-settings-pill",
        tone === "danger" ? "text-settings-danger" : "text-foreground",
        className,
      )}
      {...props}
    />
  );
}

/** Chrome-less text button in the secondary ink ("Advanced", "Restore device defaults"). */
export function SettingsTextButton({
  className,
  ...props
}: Omit<ComponentProps<typeof Button>, "variant" | "size">) {
  return (
    <Button
      variant="ghost"
      size="sm"
      className={cn(
        "h-8 gap-1 rounded-md border-0 px-0 text-sm font-normal text-settings-secondary [--control-icon-color:var(--settings-muted)] active:scale-100! sm:h-8 sm:text-sm [:hover,[data-pressed]]:bg-transparent [:hover,[data-pressed]]:text-foreground",
        className,
      )}
      {...props}
    />
  );
}

/** Icon plus muted text, e.g. "↻ Checked 2m ago" in the Providers header. */
export function SettingsMetaButton({
  className,
  ...props
}: Omit<ComponentProps<typeof Button>, "variant" | "size">) {
  return (
    <Button
      variant="ghost"
      size="sm"
      className={cn(
        "h-8 gap-[7px] rounded-md border-0 px-1 text-sm font-normal text-settings-muted [--control-icon-color:currentColor] sm:h-8 sm:text-sm [:hover,[data-pressed]]:bg-transparent [:hover,[data-pressed]]:text-foreground [&_svg:not([class*='size-'])]:size-[15px]",
        className,
      )}
      {...props}
    />
  );
}

/**
 * Classes for an unstyled `Input` (or `DraftInput`) drawn as the filled pill
 * text field, 220px wide by default.
 */
export const SETTINGS_TEXT_INPUT_CLASSNAME = cn(
  SETTINGS_PILL_FILL_CLASSNAME,
  "relative inline-flex w-[220px] items-center px-3.5 has-focus-visible:ring-2 has-focus-visible:ring-ring has-aria-invalid:ring-2 has-aria-invalid:ring-destructive/40 has-disabled:opacity-64 [&_[data-slot=input]]:h-8 [&_[data-slot=input]]:px-0 [&_[data-slot=input]]:leading-8",
);

/** Filled pill text field, 220px wide by default (Project name). */
export function SettingsTextInput({
  className,
  ...props
}: Omit<ComponentProps<typeof Input>, "unstyled" | "size">) {
  return <Input unstyled className={cn(SETTINGS_TEXT_INPUT_CLASSNAME, className)} {...props} />;
}

/** Narrow centred number pill (Max agents 56px, peer limits 48px). */
export function SettingsNumberInput({
  width = "wide",
  className,
  ...props
}: Omit<ComponentProps<typeof Input>, "unstyled" | "size" | "type"> & {
  width?: "wide" | "narrow";
}) {
  return (
    <Input
      unstyled
      type="text"
      inputMode="numeric"
      className={cn(
        SETTINGS_PILL_FILL_CLASSNAME,
        "relative inline-flex items-center has-focus-visible:ring-2 has-focus-visible:ring-ring has-aria-invalid:ring-2 has-aria-invalid:ring-destructive/40 has-disabled:opacity-64 [&_[data-slot=input]]:h-8 [&_[data-slot=input]]:px-0 [&_[data-slot=input]]:text-center [&_[data-slot=input]]:leading-8 [&_[data-slot=input]]:tabular-nums",
        width === "wide" ? "w-14" : "w-12",
        className,
      )}
      {...props}
    />
  );
}

/** The settings switch: 36x20, blue when on. Pages under `SettingsPageContainer` get it by default. */
export function SettingsSwitch(props: Omit<ComponentProps<typeof Switch>, "variant">) {
  return <Switch variant="settings" {...props} />;
}
