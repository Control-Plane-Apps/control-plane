import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";
import { MemoryInboxList } from "./MemoryInboxList";
import { SettingsPageContainer, SettingsSection } from "./settingsLayout";
import { useMemoryInbox } from "./useMemoryInbox";

/**
 * Settings > Memory inbox: memories agents proposed for the Memory Ledger,
 * waiting for Nick. Keep makes one current for every agent; Drop moves it to
 * the ledger's dropped/ folder, kept for history and never shown to agents.
 */
export function MemoryInboxSettingsPanel() {
  const inbox = useMemoryInbox({ poll: true });
  const { state } = inbox;

  const decide = async (action: "keep" | "drop", id: string) => {
    const error = await (action === "keep" ? inbox.keep(id) : inbox.drop(id));
    if (error !== null) {
      toastManager.add({
        type: "error",
        title: action === "keep" ? "Could not keep the memory" : "Could not drop the memory",
        description: error,
      });
    }
  };

  const count = state.phase === "ready" ? state.proposals.length : null;
  return (
    <SettingsPageContainer>
      <SettingsSection id="memory-inbox" title={count ? `Memory inbox (${count})` : "Memory inbox"}>
        <p className="px-4 pt-3 text-sm text-muted-foreground">
          Memories an agent proposed without your exact words. Keep makes one a rule every agent
          follows; Drop sets it aside for good. Your choice reaches your other machines within
          minutes.
        </p>
        {state.phase === "loading" ? (
          <p className="px-4 py-3 text-sm text-muted-foreground">Loading…</p>
        ) : state.phase === "unavailable" ? (
          <p className="px-4 py-3 text-sm text-muted-foreground">
            The memory inbox needs this machine's Control Plane server, updated to the latest
            version.
          </p>
        ) : state.phase === "failed" ? (
          <div className="flex items-center gap-2 px-4 py-3 text-sm text-destructive">
            <span>{state.error}</span>
            <Button size="xs" variant="outline" type="button" onClick={inbox.refresh}>
              Retry
            </Button>
          </div>
        ) : (
          <MemoryInboxList
            proposals={state.proposals}
            busyId={inbox.busyId}
            onKeep={(id) => void decide("keep", id)}
            onDrop={(id) => void decide("drop", id)}
          />
        )}
      </SettingsSection>
    </SettingsPageContainer>
  );
}
