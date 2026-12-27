import { XIcon } from "~/icons";
import { useEffect, useRef } from "react";
import { dismissSidebarNotice, pauseSidebarNotices, useSidebarNotices } from "../../sidebarNotices";
import { ProjectMark } from "../ProjectMark";
import "./SidebarNoticeStack.css";

// Roughly what fits on one line of the card body; a longer body takes two lines, so the mark
// moves up to sit beside the title instead of centering on a single line.
const ONE_LINE_BODY_CHARS = 30;

export function SidebarNoticeStack() {
  const { cards } = useSidebarNotices();
  const hovered = useRef(false);
  const focused = useRef(false);
  const frontButton = useRef<HTMLButtonElement>(null);
  const restoreFocus = useRef(false);
  const frontId = cards[0]?.id;
  useEffect(() => {
    if (restoreFocus.current) {
      frontButton.current?.focus();
      restoreFocus.current = false;
    }
    if (!frontId) {
      focused.current = hovered.current = false;
      pauseSidebarNotices(false);
    }
  }, [frontId]);
  useEffect(() => () => pauseSidebarNotices(false), []);

  function dismiss() {
    if (!frontId) return;
    restoreFocus.current = focused.current;
    dismissSidebarNotice(frontId);
  }

  const depth = Math.min(2, cards.length - 1);
  return (
    <div
      role="status"
      aria-live="polite"
      className="sidebar-notices"
      style={{ paddingTop: cards.length ? 6 * depth : 0 }}
      onPointerEnter={() => {
        hovered.current = true;
        pauseSidebarNotices(true);
      }}
      onPointerLeave={() => {
        hovered.current = false;
        pauseSidebarNotices(focused.current);
      }}
      onFocus={() => {
        focused.current = true;
        pauseSidebarNotices(true);
      }}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) {
          focused.current = false;
          pauseSidebarNotices(hovered.current);
        }
      }}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.stopPropagation();
          dismiss();
        }
      }}
    >
      {cards.slice(0, 3).map((card, index) => {
        const count = cards.length > 1 ? `1 of ${cards.length}` : undefined;
        const body = card.countable && count ? `${card.body} \u00b7 ${count}` : card.body;
        const front = index === 0;
        return (
          <div
            key={card.id}
            className="sidebar-notice"
            data-depth={index}
            data-exiting={card.exiting}
            data-kind={card.kind}
            data-undo={card.onUndo !== undefined || undefined}
            inert={!front}
            aria-hidden={!front}
            style={
              front
                ? { zIndex: 3 }
                : {
                    position: "absolute",
                    insetInline: index * 6,
                    top: 6 * (depth - index),
                    bottom: index * 6,
                    zIndex: 3 - index,
                  }
            }
          >
            <button
              type="button"
              className="sidebar-notice-open"
              aria-label={[card.title, body, !card.countable && count].filter(Boolean).join(", ")}
              ref={front ? frontButton : undefined}
              disabled={!card.onOpen}
              onClick={() => {
                if (!card.exiting && card.onOpen) {
                  dismissSidebarNotice(card.id);
                  card.onOpen();
                }
              }}
            >
              {card.mark && (
                <span
                  className="sidebar-notice-mark"
                  data-one-line={!body || body.length <= ONE_LINE_BODY_CHARS || undefined}
                >
                  <ProjectMark project={card.mark} className="size-5" />
                </span>
              )}
              <span className="sidebar-notice-copy">
                <span className="sidebar-notice-title">{card.title}</span>
                {body && <span className="sidebar-notice-body">{body}</span>}
              </span>
            </button>
            {card.onUndo && (
              <button
                type="button"
                className="sidebar-notice-undo"
                disabled={card.exiting || !front}
                onClick={() => {
                  dismiss();
                  card.onUndo?.();
                }}
              >
                Undo
              </button>
            )}
            {front && !card.onUndo && (
              <button
                type="button"
                className="sidebar-notice-dismiss"
                aria-label="Dismiss"
                onClick={dismiss}
              >
                <XIcon size={13} />
              </button>
            )}
          </div>
        );
      })}
    </div>
  );
}
