import { CopyIcon, DownloadIcon, XIcon } from "lucide-react";
import { type ReactNode, useSyncExternalStore } from "react";
import { Button } from "../ui/button";

interface ProviderUpdatePrompt {
  key: string;
  title: string;
  description: ReactNode;
  onUpdate?: () => void;
  /** Copies the commands for installs Control Plane cannot update itself. */
  copyAction?: { readonly label: string; readonly onCopy: () => void };
  onSettings: () => void;
  onDismiss: () => void;
}

let current: ProviderUpdatePrompt | null = null;
const listeners = new Set<() => void>();

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function showProviderUpdatePrompt(prompt: ProviderUpdatePrompt) {
  current = prompt;
  for (const listener of listeners) listener();
}

export function closeProviderUpdatePrompt(key: string) {
  if (current?.key !== key) return;
  current = null;
  for (const listener of listeners) listener();
}

export function SidebarProviderUpdatePrompt() {
  const prompt = useSyncExternalStore(subscribe, () => current);
  if (!prompt) return null;
  return (
    <section
      aria-label="Available provider updates"
      className="rounded-lg border border-[var(--border)] bg-[var(--surface)] px-2 py-1.5 text-xs"
    >
      <div className="flex items-center gap-2">
        <DownloadIcon aria-hidden="true" className="size-3.5 shrink-0 text-warning" />
        <span className="min-w-0 flex-1 font-medium" aria-live="polite">
          {prompt.title}
        </span>
        <Button
          aria-label="Dismiss available provider updates"
          variant="ghost"
          size="icon-micro"
          onClick={() => {
            prompt.onDismiss();
            closeProviderUpdatePrompt(prompt.key);
          }}
        >
          <XIcon className="size-3.5" />
        </Button>
      </div>
      <div className="mt-1 text-muted-foreground">{prompt.description}</div>
      <div className="mt-1 flex gap-1">
        {prompt.onUpdate && (
          <Button size="xs" variant="outline" onClick={prompt.onUpdate}>
            Update
          </Button>
        )}
        {prompt.copyAction && (
          <Button size="xs" variant="outline" onClick={prompt.copyAction.onCopy}>
            <CopyIcon aria-hidden="true" />
            {prompt.copyAction.label}
          </Button>
        )}
        <Button size="xs" variant="ghost" onClick={prompt.onSettings}>
          Settings
        </Button>
      </div>
    </section>
  );
}
