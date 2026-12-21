import type { ProjectStatus } from "@cp/contracts";
import { CloseIcon } from "~/icons";
import { useCallback, useState, useRef, useLayoutEffect } from "react";
import { createPortal } from "react-dom";
import { create } from "zustand";

import { useMediaQuery } from "../../hooks/useMediaQuery";
import { cn } from "../../lib/utils";
import { RIGHT_PANEL_INLINE_LAYOUT_MEDIA_QUERY } from "../../rightPanelLayout";
import { ProjectMark } from "../ProjectMark";
import { recommendationButtonLabel } from "./projectStatus.logic";

// "Make decisions": one question at a time in a card above the composer.
// The Summary panel owns the flow and renders the card into the slot the
// chat column exposes, so ChatView only places an empty element. Where the
// right panel is a sheet over the chat (narrow windows, phones), the slot is
// covered, so the card renders in place inside the panel instead.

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
  readonly focusRequest?: object | null;
  /** The decision's own Project: Make decisions steps through every Project. */
  readonly project?: {
    readonly id: string;
    readonly title: string;
    readonly mark?: string | undefined;
  };
  /** The decision's machine is unreachable, so it cannot be answered from here. */
  readonly disabled?: boolean;
  /** 1-based position in this round of decisions. */
  readonly position: number;
  readonly total: number;
  readonly sending: boolean;
  readonly onAnswer: (status: ProjectStatus, second?: boolean) => void;
  readonly onOther: (status: ProjectStatus) => void;
  readonly onClose: () => void;
  /** Wraps the card when it renders in place, in the right panel sheet. */
  readonly inPanelClassName?: string;
}) {
  const slot = useDecisionDeckSlotStore((state) => state.slot);
  const inSheet = useMediaQuery(RIGHT_PANEL_INLINE_LAYOUT_MEDIA_QUERY);
  const card = (
    <DecisionCard
      key={JSON.stringify([props.project?.id, props.status.id, props.status.decision?.openedAt])}
      {...props}
    />
  );
  if (inSheet) {
    return (
      <div data-decision-deck-in-panel className={cn("shrink-0", props.inPanelClassName)}>
        {card}
      </div>
    );
  }
  return slot === null ? null : createPortal(card, slot);
}

export function DecisionCard(props: Parameters<typeof DecisionDeck>[0]) {
  const { status } = props;
  const decision = status.decision;
  const card = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    if (props.focusRequest && !("automatic" in props.focusRequest && props.focusRequest.automatic))
      card.current?.focus({ preventScroll: true });
  }, [props.focusRequest]);
  const [why, setWhy] = useState(false);
  if (decision === undefined) return null;
  const label = recommendationButtonLabel(decision);
  const reason = decision.why ?? decision.recommendation;
  return (
    <section
      ref={card}
      tabIndex={-1}
      data-decision-deck=""
      aria-label="Needs you"
      className="surface-card flex w-full flex-col gap-3.5 rounded-composer pt-[15px] pe-2.5 pb-2.5 ps-[18px]"
    >
      {props.project ? (
        <div className="-mb-2 flex min-w-0 items-center gap-1.5 pe-2 text-[13px] leading-[18px] text-(--text-3)">
          <ProjectMark project={props.project} className="size-4 shrink-0" />
          <span className="min-w-0 truncate">{props.project.title}</span>
          {decision.deadline ? (
            <time dateTime={decision.deadline} className="ms-auto text-(--bad-text)">
              Answer by{" "}
              {new Date(decision.deadline).toLocaleTimeString(undefined, {
                hour: "numeric",
                minute: "2-digit",
              })}
            </time>
          ) : null}
        </div>
      ) : null}
      <div className="flex gap-2 pe-2">
        <h2 className="m-0 min-w-0 flex-1 text-sm leading-[21px] font-semibold text-(--text)">
          {decision.question}
        </h2>
        <span className="shrink-0 text-[13px] leading-[21px] whitespace-nowrap text-(--text-3) tabular-nums">
          {props.total > 1 ? `${props.position} of ${props.total}` : null}
        </span>
        <button
          type="button"
          aria-label="Close"
          onClick={props.onClose}
          className="flex h-[21px] w-5 shrink-0 cursor-pointer items-center justify-end text-(--text-3) hover:text-(--text)"
        >
          <CloseIcon aria-hidden className="size-4" />
        </button>
      </div>
      {why ? (
        <p className="m-0 -mt-1.5 pe-2 text-[13px] leading-5 text-(--text-2)">{reason}</p>
      ) : null}
      <div className="flex flex-wrap items-center gap-1">
        <button
          type="button"
          disabled={props.sending || props.disabled === true}
          aria-label={`${label}, the recommended answer to ${status.title}`}
          onClick={() => props.onAnswer(status)}
          className="h-8 max-w-full cursor-pointer truncate rounded-pill bg-(--primary) px-3.5 text-[13px] leading-[18px] font-medium whitespace-nowrap text-(--on-primary) hover:opacity-90 disabled:cursor-default disabled:opacity-60"
        >
          {props.sending ? "Sending..." : label}
        </button>
        {decision.secondAnswer ? (
          <button
            type="button"
            disabled={props.sending || props.disabled === true}
            onClick={() => props.onAnswer(status, true)}
            className={ghostPill}
          >
            {decision.secondAnswer}
          </button>
        ) : null}
        <button
          type="button"
          aria-label={`Other answer to ${status.title}`}
          disabled={props.sending || props.disabled === true}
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
  "h-8 cursor-pointer rounded-pill px-2.5 text-[13px] leading-[18px] font-medium whitespace-nowrap text-(--text-2) hover:bg-(--hover) hover:text-(--text)";
