import { useSyncExternalStore } from "react";
import { useTheme } from "../../hooks/useTheme";
import { getCustomThemes, getThemeDefinition, subscribeToCustomThemes } from "../../themePalette";
import { Button } from "../ui/button";
import { useThemeEditorStore } from "./themeEditorStore";

export function CustomThemePicker() {
  const { theme, themeHalves, resolvedTheme, appearanceMode, setTheme } = useTheme();
  const themes = useSyncExternalStore(subscribeToCustomThemes, getCustomThemes, getCustomThemes);
  const active = getThemeDefinition(themeHalves?.[resolvedTheme] ?? theme);
  const openEditor = useThemeEditorStore((store) => store.openThemeEditor);
  const editable = themes.some((item) => item.id === active?.id);

  function edit(editingThemeId: string | null) {
    openEditor({
      editingThemeId,
      seedThemeId: active?.id ?? null,
      seedName: null,
      initialAppearance: resolvedTheme,
    });
  }

  return (
    <div className="mt-3 flex flex-wrap items-center gap-2">
      <label className="flex items-center gap-2 text-sm">
        Palette
        <select
          className="rounded-(--r-row) border border-border bg-card px-2 py-1 text-foreground"
          onChange={(event) => setTheme(event.target.value || appearanceMode)}
          value={active?.id ?? ""}
        >
          <option value="">Workbench</option>
          {active && !editable && <option value={active.id}>{active.label}</option>}
          {themes.map((item) => (
            <option key={item.id} value={item.id}>
              {item.label}
            </option>
          ))}
        </select>
      </label>
      {active && editable && (
        <Button variant="outline" onClick={() => edit(active.id)}>
          Edit palette
        </Button>
      )}
      <Button variant="outline" onClick={() => edit(null)}>
        New palette
      </Button>
    </div>
  );
}
