import * as NodeCrypto from "node:crypto";
import * as Effect from "effect/Effect";
import type { IpcMainEvent, IpcMainInvokeEvent, WebContents } from "electron";
import { UI_ACTIVATE, UI_CHECK, UI_HEALTH, UI_PROBE, UI_STAGED } from "../ipc/channels.ts";
import type { DesktopUiEvidence } from "./DesktopUiEvidence.ts";
import type { UiLoader, VerifiedUi } from "./DesktopUiLoader.ts";

// A responsive renderer can still be stuck waiting for authentication.
const TRIAL_LIMIT_MS = 150_000;

type Cancel = () => void;
const none: Cancel = () => undefined;

// Runs `callback` after `ms` on an Effect timer. Like clearTimeout, once the
// returned cancel runs the callback never fires, even if the sleep already ended.
function after(ms: number, callback: () => void): Cancel {
  let live = true;
  const interrupt = Effect.runCallback(
    Effect.sleep(ms).pipe(
      Effect.andThen(
        Effect.sync(() => {
          if (live) callback();
        }),
      ),
    ),
    { onExit: () => undefined },
  );
  return () => {
    live = false;
    interrupt();
  };
}

export function createUiWindows(loader: UiLoader, evidence?: DesktopUiEvidence) {
  const attached = new Set<WebContents>();
  const tickets = new Map<string, string>();
  const served = new Set<string>();

  function attach(contents: WebContents, home: string) {
    let offered: VerifiedUi | null = null;
    let active: VerifiedUi | null = null;
    let ticket = "";
    let lastLocation = home;
    let recoveryLocation: string | undefined;
    let rendered = false;
    let connected = false;
    let waiting = false;
    let trialState: "pending" | "recovering" | undefined;
    let trialDeadline = 0;
    let probe: string | undefined;
    let cancelTrial = none;
    let cancelTimer = none;
    let cancelEvidence = none;
    let loaded = false;

    function challengeBridge() {
      if (
        trialState ||
        !evidence ||
        !loaded ||
        !rendered ||
        !connected ||
        !ticket ||
        contents.isDestroyed()
      )
        return;
      if (active && !served.has(ticket)) return;
      cancelEvidence();
      cancelEvidence = after(2000, challengeBridge);
      try {
        contents.send(UI_PROBE, evidence.issue(contents, ticket, active), "evidence");
      } catch {
        evidence?.cancel(contents);
      }
    }

    function trusted(event: IpcMainEvent | IpcMainInvokeEvent) {
      return event.senderFrame === contents.mainFrame && contents.getURL().startsWith(home);
    }

    function armRenderDeadline() {
      cancelTimer = after(30_000, () => void fail());
    }

    // The renderer main thread must still service IPC during a backend outage.
    // Probe from the shell so a frozen renderer cannot suspend recovery.
    function monitorResponsiveness() {
      cancelTimer = after(30_000, () => {
        probe = NodeCrypto.randomUUID();
        cancelTimer = after(10_000, () => void fail());
        try {
          if (!contents.isDestroyed()) contents.send(UI_PROBE, probe);
        } catch {
          // Renderer teardown can race send. Leave the deadline armed.
        }
      });
    }

    function endWait() {
      cancelTimer();
      waiting = false;
      probe = undefined;
    }

    function clear() {
      cancelEvidence();
      evidence?.cancel(contents);
      loaded = false;
      cancelTrial();
      trialState = undefined;
      endWait();
      served.delete(ticket);
      tickets.delete(ticket);
      ticket = "";
      active = null;
    }

    function navigate(ui: VerifiedUi | null, location: string, recovering = false) {
      clear();
      lastLocation = location;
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
      if (!ui && evidence) {
        ticket = NodeCrypto.randomUUID();
        url.searchParams.set("__uiTicket", ticket);
      } else if (!ui && recovering) {
        // A failed entry script might never have consumed the refresh checkpoint.
        url.searchParams.set("__uiTicket", NodeCrypto.randomUUID());
      }
      const expected = ticket;
      void contents
        .loadURL(url.href)
        .then(() => {
          if (expected !== ticket || contents.isDestroyed()) return;
          loaded = true;
          challengeBridge();
        })
        .catch(() => {
          if (expected === ticket) void fail();
        });
    }

    async function fail(crash = false) {
      if (!active) return;
      const failed = active;
      const location = contents.getURL().startsWith(home) ? contents.getURL() : lastLocation;
      if (crash) recoveryLocation = location;
      clear();
      if (failed !== evidence?.validation) await loader.quarantine(failed).catch(() => undefined);
      // Existing renderer crash recovery owns the reload after process loss.
      if (crash || contents.isDestroyed() || ticket) return;
      const previous = loader.current();
      navigate(previous?.revision === failed.revision ? null : previous, location, true);
    }

    contents.ipc.handle(UI_CHECK, async (event) => {
      if (!trusted(event) || evidence?.validation) return null;
      if (trialState === "recovering") return { recover: ticket };
      if (active && (!rendered || trialState === "pending")) return null;
      const expected = ticket;
      const candidate = (await loader.candidate(offered)) ?? loader.current();
      if (ticket !== expected || contents.isDestroyed()) return null;
      offered = candidate?.revision === active?.revision ? null : candidate;
      return offered?.revision ?? null;
    });
    contents.ipc.handle(UI_ACTIVATE, (event, revision: unknown) => {
      if (!trusted(event)) return false;
      if (
        trialState === "recovering" &&
        active &&
        typeof revision === "object" &&
        revision &&
        "recover" in revision &&
        revision.recover === ticket
      ) {
        const verified = loader.current();
        navigate(verified?.revision === active.revision ? null : verified, contents.getURL(), true);
        return true;
      }
      if (!offered || revision !== offered.revision || !loader.eligible(offered)) return false;
      const location = contents.getURL();
      const trial = offered;
      navigate(trial, location);
      // Only an explicit activation starts this deadline. An outage can also
      // affect the fallback, so never repeat the switch or quarantine on time alone.
      trialState = "pending";
      trialDeadline = performance.now() + TRIAL_LIMIT_MS;
      cancelTrial = after(TRIAL_LIMIT_MS, () => {
        if (rendered) {
          // A mounted window may have new drafts or sends. Let it checkpoint
          // safely before switching back. Polling retries a missed signal.
          trialState = "recovering";
          connected = false;
          monitorResponsiveness();
          try {
            if (!contents.isDestroyed()) contents.send(UI_STAGED);
          } catch {
            // The renderer may be tearing down.
          }
          return;
        }
        const verified = loader.current();
        navigate(verified?.revision === trial.revision ? null : verified, location, true);
      });
      return true;
    });
    contents.ipc.on(
      UI_HEALTH,
      (event, receipt: unknown, phase: unknown, nonce: unknown, bridge: unknown) => {
        if (!trusted(event) || !ticket || receipt !== ticket) return;
        if (phase === "evidence-lost") {
          evidence?.cancel(contents);
          return;
        }
        if (phase === "evidence" && evidence) {
          const expected = ticket;
          const stillCurrent = () =>
            loaded &&
            rendered &&
            connected &&
            ticket === expected &&
            !contents.isDestroyed() &&
            contents.getURL().startsWith(home);
          void evidence
            .respond(event, expected, nonce, bridge, stillCurrent)
            .catch(() => undefined);
          return;
        }
        if (rendered && connected) return;
        if (!active && phase !== "rendered" && phase !== "connected") return;
        if (!rendered && !waiting && phase === "auth-wait") {
          cancelTimer();
          waiting = true;
          monitorResponsiveness();
          return;
        }
        if (phase === "responsive" && probe && nonce === probe) {
          cancelTimer();
          probe = undefined;
          monitorResponsiveness();
          return;
        }
        if (!rendered && phase === "auth-settled" && waiting) {
          endWait();
          armRenderDeadline();
          return;
        }
        // A mount satisfies the renderer watchdog, but not the trial deadline.
        if (!rendered && phase === "rendered") {
          endWait();
          rendered = true;
        }
        // A receipt may be dispatched ahead of an already due timeout.
        // Keep the responsiveness probe above alive during safe recovery.
        if (
          trialState === "recovering" ||
          (trialState === "pending" && performance.now() >= trialDeadline)
        )
          return;
        if (phase === "connected") connected = true;
        if (rendered && connected) {
          endWait();
          if (active && trialState === "pending") {
            const expected = ticket;
            const trial = active;
            void loader
              .healthy(trial, () => {
                if (
                  ticket !== expected ||
                  trialState !== "pending" ||
                  performance.now() >= trialDeadline ||
                  !loader.eligible(trial)
                )
                  return false;
                cancelTrial();
                trialState = undefined;
                return true;
              })
              .then(() => {
                if (ticket === expected) challengeBridge();
              })
              .catch(() => undefined);
            return;
          }
          challengeBridge();
        }
      },
    );
    contents.on("did-start-navigation", (event) => {
      if (event.isMainFrame && !event.isSameDocument) {
        cancelEvidence();
        evidence?.cancel(contents);
        loaded = false;
      }
    });
    contents.on("did-navigate-in-page", (_event, url, main) => {
      if (main && url.startsWith(home)) lastLocation = url;
    });
    contents.on("render-process-gone", (_event, details) => {
      if (details.reason === "clean-exit") return;
      recoveryLocation = contents.getURL().startsWith(home) ? contents.getURL() : lastLocation;
      if (active) void fail(true);
      else clear();
    });
    attached.add(contents);
    contents.once("destroyed", () => {
      attached.delete(contents);
      clear();
    });
    return () => {
      navigate(
        evidence?.validation ?? loader.current(),
        recoveryLocation ?? home,
        !!recoveryLocation,
      );
      recoveryLocation = undefined;
    };
  }

  return {
    attach,
    staged() {
      for (const contents of attached) {
        try {
          if (!contents.isDestroyed()) contents.send(UI_STAGED);
        } catch {
          // A window may be reloading. Its next check reads the same pointer.
        }
      }
    },
    async serve(url: URL) {
      const ticket = url.searchParams.get("__uiTicket");
      const asset = /^\/__ui\/([^/]+)\/(.+)$/.exec(url.pathname);
      if (!ticket && !url.pathname.startsWith("/__ui/")) return null;
      const revision = asset?.[1] ?? tickets.get(ticket ?? "");
      if (!revision && !url.pathname.startsWith("/__ui/")) return null;
      const file = asset?.[2] ?? "index.html";
      const bytes = revision ? await loader.asset(revision, file) : null;
      if (evidence && ticket && !asset && bytes && tickets.get(ticket) === revision)
        served.add(ticket);
      return { file, bytes };
    },
  };
}
