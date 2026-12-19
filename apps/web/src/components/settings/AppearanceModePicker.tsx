import { useRef, type KeyboardEvent } from "react";

import { cn } from "../../lib/utils";
import type { AppearanceMode } from "../../hooks/useTheme";
import { ThemeWireframe, WORKBENCH_PREVIEW } from "./ThemeWireframe";

const MODES: ReadonlyArray<{ id: AppearanceMode; label: string }> = [
  { id: "system", label: "System" },
  { id: "light", label: "Light" },
  { id: "dark", label: "Dark" },
];

/**
 * The color scheme radiogroup (Settings-Appearance.dc.html): three 96x64
 * thumbnails with captions, the selected one ringed in the accent with a gap
 * in the page color. Arrow keys move the selection, like native radios.
 */
export function AppearanceModePicker({
  appearanceMode,
  setAppearanceMode,
}: {
  appearanceMode: AppearanceMode;
  setAppearanceMode: (mode: AppearanceMode) => boolean;
}) {
  const { light, dark } = WORKBENCH_PREVIEW;
  const buttonsRef = useRef<Array<HTMLButtonElement | null>>([]);
  const selectedIndex = Math.max(
    0,
    MODES.findIndex((mode) => mode.id === appearanceMode),
  );

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const step =
      event.key === "ArrowRight" || event.key === "ArrowDown"
        ? 1
        : event.key === "ArrowLeft" || event.key === "ArrowUp"
          ? -1
          : 0;
    if (step === 0) return;
    event.preventDefault();
    const nextIndex = (selectedIndex + step + MODES.length) % MODES.length;
    const next = MODES[nextIndex];
    if (!next) return;
    setAppearanceMode(next.id);
    buttonsRef.current[nextIndex]?.focus();
  };

  return (
    <div aria-label="Color scheme" className="flex gap-4" role="radiogroup" onKeyDown={onKeyDown}>
      {MODES.map((mode, index) => {
        const isActive = index === selectedIndex;
        const panes =
          mode.id === "system"
            ? [
                { clip: "left" as const, colors: light },
                { clip: "right" as const, colors: dark },
              ]
            : [{ colors: mode.id === "dark" ? dark : light }];
        return (
          <button
            aria-checked={isActive}
            className="group flex cursor-pointer flex-col items-center gap-2 rounded-[11px] outline-none"
            key={mode.id}
            ref={(element) => {
              buttonsRef.current[index] = element;
            }}
            role="radio"
            tabIndex={isActive ? 0 : -1}
            type="button"
            onClick={() => setAppearanceMode(mode.id)}
          >
            <ThemeWireframe
              className={cn(
                "h-16 w-24 rounded-[11px] transition-shadow group-focus-visible:outline-2 group-focus-visible:outline-offset-[6px] group-focus-visible:outline-ring",
                isActive
                  ? "shadow-[0_0_0_2px_var(--background),0_0_0_4px_var(--settings-accent)]"
                  : "shadow-[0_0_0_1px_var(--settings-outline)]",
              )}
              panes={panes}
            />
            <span
              className={cn(
                "text-[13px] leading-[18px]",
                isActive ? "text-foreground" : "text-settings-muted",
              )}
            >
              {mode.label}
            </span>
          </button>
        );
      })}
    </div>
  );
}
