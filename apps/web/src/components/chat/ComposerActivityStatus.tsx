import { threadSyncLabel, type ThreadSyncPhase } from "../../threadSync";

// Widths follow the Loading-Flow board: a right-aligned bubble line, then
// paragraphs that end on a short line, so the shape reads as a conversation.
const LOADING_SHAPE: ReadonlyArray<
  | { readonly id: string; readonly kind: "user"; readonly width: string }
  | { readonly id: string; readonly kind: "agent"; readonly lines: readonly string[] }
> = [
  { id: "u1", kind: "user", width: "190px" },
  { id: "a1", kind: "agent", lines: ["92%", "97%", "61%"] },
  { id: "a2", kind: "agent", lines: ["95%", "88%", "93%", "40%"] },
  { id: "u2", kind: "user", width: "236px" },
  { id: "a3", kind: "agent", lines: ["90%", "52%"] },
];

/**
 * Loading lines shown in the chat while a thread's messages load. One
 * stepped opacity pulse on the container (animate-skeleton) keeps the GPU
 * cost flat however many lines render.
 */
export function ThreadLoadingLines({ phase }: { readonly phase: ThreadSyncPhase }) {
  return (
    <div
      role="status"
      aria-label={threadSyncLabel(phase)}
      data-thread-loading-lines={phase}
      className="mx-auto flex w-full max-w-(--msg-width) animate-skeleton flex-col gap-[18px] motion-reduce:animate-none"
    >
      {LOADING_SHAPE.map((block) =>
        block.kind === "user" ? (
          <span
            key={block.id}
            aria-hidden="true"
            className="chat-loading-line h-[42px] self-end rounded-(--r-bubble)"
            style={{ width: block.width }}
          />
        ) : (
          <span key={block.id} aria-hidden="true" className="flex flex-col gap-[11px] py-[5px]">
            {block.lines.map((width) => (
              <span
                key={width}
                className="chat-loading-line block h-3.5 rounded-[7px]"
                style={{ width }}
              />
            ))}
          </span>
        ),
      )}
    </div>
  );
}
