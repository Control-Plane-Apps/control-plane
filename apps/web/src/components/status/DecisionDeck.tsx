import type { ProjectStatus } from "@t3tools/contracts";
import { XIcon } from "~/icons";
import { useCallback, useState } from "react";
import { createPortal } from "react-dom";
import { create } from "zustand";

import { cn } from "../../lib/utils";
import { recommendationButtonLabel } from "./projectStatus.logic";

// "Make decisions": one question at a time in a card above the composer.
// The Summary panel owns the flow and renders the card into the slot the
// chat column exposes, so ChatView only places an empty element.

const useDecisionDeckSlotStore = create<{
  readonly slot: HTMLElement | null;
  readonly setSlot: (slot: HTMLElement | null) => void;
}>((set) => ({ slot: null, setSlot: (slot) => set({ slot }) }));

/** Where the decision card goes: directly above the composer, in its column. */
export function DecisionDeckSlot({ className }: { readonly className?: string }) {
  const setSlot = useDecisionDeckSlotStore((state) => state.setSlot);
  const ref = useCallback(
    (element: HTMLDivElement | null) => {
      if (element) setSlot(element);
      else setSlot(null);
    },
    [setSlot],
  );
  return <div ref={ref} data-decision-deck-slot className={cn("empty:hidden", className)} />;
}

export function DecisionDeck(props: {
  readonly status: ProjectStatus;
  /** 1-based position in this round of decisions. */
  readonly position: number;
  readonly total: number;
  readonly sending: boolean;
  readonly onAnswer: (status: ProjectStatus) => void;
  readonly onOther: (status: ProjectStatus) => void;
  readonly onClose: () => void;
}) {
  const slot = useDecisionDeckSlotStore((state) => state.slot);
  if (slot === null) return null;
  return createPortal(<DecisionCard key={props.status.id} {...props} />, slot);
}

function DecisionCard(props: Parameters<typeof DecisionDeck>[0]) {
  const { status } = props;
  const decision = status.decision;
  const [why, setWhy] = useState(false);
  if (decision === undefined) return null;
  const label = recommendationButtonLabel(decision);
  const reason = decision.why ?? decision.recommendation;
  return (
    <section
      aria-label="Needs you"
      className="flex w-full flex-col gap-3.5 rounded-3xl border border-black/9 bg-(--surface) py-2.5 ps-[18px] pe-2.5 pt-[15px] shadow-[0_6px_24px_rgba(0,0,0,0.06)] dark:border-white/10 dark:shadow-[0_6px_24px_rgba(0,0,0,0.4)]"
    >
      <div className="flex gap-2 pe-2">
        <h2 className="m-0 min-w-0 flex-1 text-sm leading-[21px] font-semibold text-(--text)">
          {decision.question}
        </h2>
        <span className="shrink-0 text-[13px] leading-[21px] whitespace-nowrap text-(--text-3) tabular-nums">
          {props.position} of {props.total}
        </span>
        <button
          type="button"
          aria-label="Close"
          onClick={props.onClose}
          className="flex h-[21px] w-5 shrink-0 cursor-pointer items-center justify-end text-(--text-3) hover:text-(--text)"
        >
          <XIcon aria-hidden className="size-4" />
        </button>
      </div>
      {why ? (
        <p className="m-0 -mt-1.5 pe-2 text-[13px] leading-5 text-(--text-2)">{reason}</p>
      ) : null}
      <div className="flex items-center gap-1">
        <button
          type="button"
          disabled={props.sending}
          aria-label={`${label}, the recommended answer to ${status.title}`}
          onClick={() => props.onAnswer(status)}
          className="h-8 max-w-full cursor-pointer truncate rounded-full bg-(--text) px-3.5 text-[13px] leading-[18px] font-medium whitespace-nowrap text-(--surface) hover:opacity-90 disabled:cursor-default disabled:opacity-60"
        >
          {props.sending ? "Sending..." : label}
        </button>
        <button
          type="button"
          aria-label={`Other answer to ${status.title}`}
          onClick={() => props.onOther(status)}
          className={ghostPill}
        >
          Other
        </button>
        <span className="flex-1" />
        <button
          type="button"
          aria-expanded={why}
          onClick={() => setWhy((current) => !current)}
          className={ghostPill}
        >
          Why?
        </button>
      </div>
    </section>
  );
}

const ghostPill =
  "h-8 cursor-pointer rounded-full px-2.5 text-[13px] leading-[18px] font-medium whitespace-nowrap text-(--text-2) hover:bg-(--hover) hover:text-(--text)";
