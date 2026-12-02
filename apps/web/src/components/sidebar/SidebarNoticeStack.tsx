import { XIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { dismissSidebarNotice, pauseSidebarNotices, useSidebarNotices } from "../../sidebarNotices";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import "./SidebarNoticeStack.css";

function ageLabel(elapsed: number) {
  const minutes = Math.floor(elapsed / 60000);
  if (minutes < 1) return "now";
  return minutes < 60 ? `${minutes}m` : `${Math.floor(minutes / 60)}h`;
}

export function SidebarNoticeStack() {
  const { cards, pausedAt } = useSidebarNotices();
  const [now, setNow] = useState(Date.now);
  const hovered = useRef(false);
  const focused = useRef(false);
  const front = useRef<HTMLButtonElement>(null);
  const restoreFocus = useRef(false);
  const frontId = cards[0]?.id;
  useEffect(() => {
    if (restoreFocus.current) {
      front.current?.focus();
      restoreFocus.current = false;
    }
    if (!frontId) {
      focused.current = hovered.current = false;
      pauseSidebarNotices(false);
    }
  }, [frontId]);
  useEffect(() => () => pauseSidebarNotices(false), []);
  useEffect(() => {
    if (pausedAt === null) return;
    const interval = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(interval);
  }, [pausedAt]);

  function dismiss() {
    if (!frontId) return;
    restoreFocus.current = focused.current;
    dismissSidebarNotice(frontId);
  }

  return (
    <div
      role="status"
      aria-live="polite"
      className="sidebar-notices"
      style={{ height: cards.length ? 44 + 6 * Math.min(2, cards.length - 1) : 0 }}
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
      {cards.slice(0, 3).map((card, index) => (
        <div
          key={card.id}
          className="sidebar-notice"
          data-depth={index}
          data-exiting={card.exiting}
          data-kind={card.kind}
          inert={index !== 0}
          aria-hidden={index !== 0}
          style={{ insetInline: index * 6, bottom: index * 6, zIndex: 3 - index }}
        >
          <Tooltip>
            <TooltipTrigger
              type="button"
              className="sidebar-notice-open"
              aria-label={[
                card.fullText ?? card.title,
                card.kind === "needs-you" && "Needs you",
                card.projectName,
                cards.length > 1 && `1 of ${cards.length}`,
                ageLabel(now - card.arrived),
              ]
                .filter(Boolean)
                .join(", ")}
              ref={index === 0 ? front : undefined}
              onClick={() => {
                if (!card.exiting) {
                  dismissSidebarNotice(card.id);
                  card.onOpen();
                }
              }}
            >
              <span className="sidebar-notice-dot" />
              <span className="sidebar-notice-copy">
                <span className="sidebar-notice-title">{card.title}</span>
                <span className="sidebar-notice-meta">
                  {card.kind === "needs-you" && (
                    <>
                      <strong>Needs you</strong>
                      {" · "}
                    </>
                  )}
                  {card.projectName}
                  {cards.length > 1 && ` · 1 of ${cards.length}`}
                </span>
              </span>
              <span className="sidebar-notice-age">{ageLabel(now - card.arrived)}</span>
            </TooltipTrigger>
            <TooltipPopup className="max-w-sm whitespace-pre-wrap wrap-anywhere">
              {card.fullText ?? card.title}
            </TooltipPopup>
          </Tooltip>
          {index === 0 && (
            <button
              type="button"
              className="sidebar-notice-dismiss"
              aria-label="Dismiss"
              onClick={dismiss}
            >
              <XIcon size={12} />
            </button>
          )}
        </div>
      ))}
    </div>
  );
}
