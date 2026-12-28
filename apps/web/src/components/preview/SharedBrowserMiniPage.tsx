"use client";

import { FILL_PREVIEW_VIEWPORT } from "@cp/contracts";
import { useRef } from "react";

import type { SharedBrowserClient, SharedBrowserState } from "~/browser/sharedBrowser/client";
import { floatingText } from "~/browser/sharedBrowser/controlText";
import { SharedBrowserSurface } from "~/browser/sharedBrowser/SharedBrowserSurface";

/** What the floating player shows of a page on another machine. */
export function SharedBrowserMiniPage(props: {
  readonly client: SharedBrowserClient | null;
  readonly state: SharedBrowserState | null;
  readonly tabId: string;
  /** As this app names the machine, until it introduces itself. */
  readonly machine: string;
}) {
  const { client, state, tabId } = props;
  const machine = state?.machine ?? props.machine;
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const text = floatingText(state, tabId, machine);
  return (
    <>
      {client && state && !state.cleared ? (
        <SharedBrowserSurface
          client={client}
          state={state}
          tabId={tabId}
          viewportKey={`shared-floating:${tabId}`}
          viewport={FILL_PREVIEW_VIEWPORT}
          fitted
          canvasRef={canvasRef}
        />
      ) : null}
      {text ? (
        <div
          role="status"
          className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-1 bg-muted px-4 text-center text-xs text-muted-foreground"
        >
          <span>{text.heading}</span>
          {text.detail ? <span>{text.detail}</span> : null}
        </div>
      ) : state?.connection.kind === "reconnecting" ? (
        <span
          role="status"
          className="pointer-events-none absolute top-2 left-2 rounded-full border border-border/70 bg-background/90 px-2.5 py-1 text-[0.6875rem] font-medium shadow-sm backdrop-blur"
        >
          Reconnecting to {machine}
        </span>
      ) : null}
    </>
  );
}
