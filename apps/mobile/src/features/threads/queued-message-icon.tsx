import { AppGlyph } from "../../components/AppSymbolGlyph";

/**
 * Outbox state is independent of the agent's status, so both stay visible.
 * The design draws queued and scheduled with one Schedules glyph.
 */
export function QueuedMessageIcon({ selected = false }: { readonly selected?: boolean }) {
  return (
    <AppGlyph
      name="schedule"
      size={14}
      colorClassName={selected ? "accent-user-bubble-foreground-muted" : "accent-foreground-muted"}
    />
  );
}
