import { UI_HEALTH, UI_PROBE } from "./ipc/channels.ts";

interface ProbeIpc {
  on(channel: string, listener: (event: unknown, nonce: string, kind?: string) => void): void;
  send(channel: string, ticket: string, phase: string, nonce: string, bridge?: number): void;
}

// The nonce stays inside the isolated preload. The page can report readiness
// but cannot select a challenge, ticket, or bridge version.
export function installUiProbe(ipc: ProbeIpc, ticket: string | null, mounted: () => boolean) {
  let ready: (() => boolean) | undefined;
  if (ticket) {
    ipc.on(UI_PROBE, (_event, nonce, kind) => {
      if (kind === "evidence") {
        if (mounted() && ready?.() === true) ipc.send(UI_HEALTH, ticket, "evidence", nonce, 1);
        return;
      }
      ipc.send(UI_HEALTH, ticket, "responsive", nonce);
    });
  }
  return (listener: () => boolean) => {
    ready = listener;
    return () => {
      if (ready !== listener) return;
      ready = undefined;
      if (ticket) ipc.send(UI_HEALTH, ticket, "evidence-lost", "");
    };
  };
}
