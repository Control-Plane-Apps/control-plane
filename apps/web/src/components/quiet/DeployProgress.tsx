import { quietProgressLine, quietProgressStage, type QuietProgress } from "@t3tools/contracts";
import { useState } from "react";

// Collapsed to one line. Stages come only from linked pull requests, agent
// phases and this host's version; anything else reads as unknown.
export function DeployProgress({ progress }: { progress: QuietProgress }) {
  const [open, setOpen] = useState(false);
  const rows = progress.release ? [...progress.items, progress.release] : progress.items;
  return (
    <div className="mx-auto w-full max-w-(--msg-width) py-2 text-[15px] leading-6 wrap-anywhere text-(--text)">
      <button
        type="button"
        aria-expanded={open}
        className="cursor-pointer text-start text-sm text-(--text-2) hover:underline"
        onClick={() => setOpen(!open)}
      >
        {quietProgressLine(progress)}
      </button>
      {open && (
        <ul aria-label="Progress items" className="mt-2 space-y-1.5 text-sm">
          {rows.map((item) => (
            <li key={item.id}>
              {item.url && /^https?:\/\//i.test(item.url) ? (
                <a href={item.url} target="_blank" rel="noreferrer" className="hover:underline">
                  {item.title}
                </a>
              ) : (
                item.title
              )}
              <span className="text-(--text-2)"> · {quietProgressStage(item.stage)}</span>
              {item.next && <span className="text-(--text-3)"> · Next: {item.next}</span>}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
