import * as NodeCrypto from "node:crypto";
import type { IpcMainEvent, IpcMainInvokeEvent, WebContents } from "electron";
import { UI_ACTIVATE, UI_CHECK, UI_HEALTH, UI_PROBE } from "../ipc/channels.ts";
import type { openUiLoader, VerifiedUi } from "./DesktopUiLoader.ts";

// A responsive renderer can still be stuck waiting for authentication.
const TRIAL_MOUNT_LIMIT_MS = 150_000;

type Loader = Awaited<ReturnType<typeof openUiLoader>>;

export function createUiWindows(loader: Loader) {
  const tickets = new Map<string, string>();

  function attach(contents: WebContents, home: string) {
    let offered: VerifiedUi | null = null;
    let active: VerifiedUi | null = null;
    let ticket = "";
    let recoveryLocation: string | undefined;
    let rendered = false;
    let connected = false;
    let waiting = false;
    let probe: string | undefined;
    let trialDeadline: ReturnType<typeof setTimeout> | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;

    function trusted(event: IpcMainEvent | IpcMainInvokeEvent) {
      return event.senderFrame === contents.mainFrame && contents.getURL().startsWith(home);
    }

    function armRenderDeadline() {
      timer = setTimeout(() => void fail(), 30_000);
    }

    // The renderer main thread must still service IPC during a backend outage.
    // Probe from the shell so a frozen renderer cannot suspend recovery.
    function monitorAuthWait() {
      timer = setTimeout(() => {
        probe = NodeCrypto.randomUUID();
        timer = setTimeout(() => void fail(), 10_000);
        try {
          if (!contents.isDestroyed()) contents.send(UI_PROBE, probe);
        } catch {
          // Renderer teardown can race send. Leave the deadline armed.
        }
      }, 30_000);
    }

    function endWait() {
      clearTimeout(timer);
      waiting = false;
      probe = undefined;
    }

    function clear() {
      clearTimeout(trialDeadline);
      endWait();
      tickets.delete(ticket);
      ticket = "";
      active = null;
    }

    function navigate(ui: VerifiedUi | null, location: string, recovering = false) {
      clear();
      const url = new URL(location);
      url.searchParams.delete("__uiTicket");
      active = ui;
      offered = null;
      rendered = connected = false;
      if (ui) {
        loader.pin(ui);
        ticket = NodeCrypto.randomUUID();
        tickets.set(ticket, ui.revision);
        url.searchParams.set("__uiTicket", ticket);
        armRenderDeadline();
      }
      if (!ui && recovering) {
        // A failed entry script might never have consumed the refresh checkpoint.
        url.searchParams.set("__uiTicket", NodeCrypto.randomUUID());
      }
      const expected = ticket;
      void contents.loadURL(url.href).catch(() => {
        if (expected === ticket) void fail();
      });
    }

    async function fail(crash = false) {
      if (!active) return;
      const failed = active;
      const location = contents.getURL().startsWith(home) ? contents.getURL() : home;
      if (crash) recoveryLocation = location;
      clear();
      await loader.quarantine(failed).catch(() => undefined);
      // Existing renderer crash recovery owns the reload after process loss.
      if (crash || contents.isDestroyed() || ticket) return;
      const previous = loader.current();
      navigate(previous?.revision === failed.revision ? null : previous, location, true);
    }

    contents.ipc.handle(UI_CHECK, async (event) => {
      if (!trusted(event) || (active && !(rendered && connected))) return null;
      const candidate = (await loader.candidate()) ?? loader.current();
      offered = candidate?.revision === active?.revision ? null : candidate;
      return offered?.revision ?? null;
    });
    contents.ipc.handle(UI_ACTIVATE, (event, revision: unknown) => {
      if (!trusted(event) || !offered || revision !== offered.revision || !loader.eligible(offered))
        return false;
      const location = contents.getURL();
      const trial = offered;
      navigate(trial, location);
      // Only an explicit activation starts this deadline. An outage can also
      // affect the fallback, so never repeat the switch or quarantine on time alone.
      trialDeadline = setTimeout(() => {
        const verified = loader.current();
        navigate(verified?.revision === trial.revision ? null : verified, location, true);
      }, TRIAL_MOUNT_LIMIT_MS);
      return true;
    });
    contents.ipc.on(UI_HEALTH, (event, receipt: unknown, phase: unknown, nonce: unknown) => {
      if (!trusted(event) || !active || receipt !== ticket || (rendered && connected)) return;
      if (!rendered && !waiting && phase === "auth-wait") {
        clearTimeout(timer);
        waiting = true;
        monitorAuthWait();
        return;
      }
      if (phase === "responsive" && probe && nonce === probe) {
        clearTimeout(timer);
        probe = undefined;
        monitorAuthWait();
        return;
      }
      if (!rendered && phase === "auth-settled" && waiting) {
        endWait();
        armRenderDeadline();
        return;
      }
      // A rendered offline window is usable. Only render failure has a deadline.
      if (phase === "rendered") {
        clearTimeout(trialDeadline);
        endWait();
        rendered = true;
      }
      if (phase === "connected") connected = true;
      if (rendered && connected) void loader.healthy(active).catch(() => undefined);
    });
    contents.on("render-process-gone", () => {
      if (!rendered || !connected) void fail(true);
    });
    contents.once("destroyed", clear);
    return () => {
      navigate(loader.current(), recoveryLocation ?? home, !!recoveryLocation);
      recoveryLocation = undefined;
    };
  }

  return {
    attach,
    async serve(url: URL) {
      const ticket = url.searchParams.get("__uiTicket");
      const asset = /^\/__ui\/([^/]+)\/(.+)$/.exec(url.pathname);
      if (!ticket && !url.pathname.startsWith("/__ui/")) return null;
      const revision = asset?.[1] ?? tickets.get(ticket ?? "");
      if (!revision && !url.pathname.startsWith("/__ui/")) return null;
      const file = asset?.[2] ?? "index.html";
      const bytes = revision ? await loader.asset(revision, file) : null;
      return { file, bytes };
    },
  };
}
