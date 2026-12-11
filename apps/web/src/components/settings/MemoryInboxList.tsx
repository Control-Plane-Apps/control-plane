import type { MemoryProposalView } from "@t3tools/contracts";

import { Button } from "../ui/button";

/** "projects/hometrace/design" reads as "hometrace, design"; "global" as "Everywhere". */
export function memoryScopeLabel(scope: string): string {
  const parts = scope.split("/");
  if (parts[0] === "global") return parts[1] ? `Everywhere, ${parts[1]}` : "Everywhere";
  return parts.slice(1).join(", ");
}

/**
 * Memory proposals as plain rows, each with Keep and Drop. Presentational:
 * the page owns loading and the RPC.
 */
export function MemoryInboxList(props: {
  readonly proposals: ReadonlyArray<MemoryProposalView>;
  readonly busyId: string | null;
  readonly onKeep: (id: string) => void;
  readonly onDrop: (id: string) => void;
}) {
  if (props.proposals.length === 0) {
    return (
      <p className="px-4 py-3 text-sm text-muted-foreground" data-testid="memory-inbox-empty">
        Nothing waiting. When an agent proposes a memory, it shows up here for you to keep or drop.
      </p>
    );
  }
  return (
    <ul data-testid="memory-inbox-list">
      {props.proposals.map((proposal) => {
        const busy = props.busyId === proposal.id;
        const disabled = props.busyId !== null;
        return (
          <li
            key={proposal.id}
            className="flex items-start gap-4 px-4 py-3"
            data-testid="memory-inbox-row"
          >
            <div className="min-w-0 flex-1">
              <p className="text-sm font-medium text-foreground">{proposal.title}</p>
              <p className="mt-0.5 line-clamp-3 text-sm whitespace-pre-line text-muted-foreground">
                {proposal.body}
              </p>
              <p className="mt-1 text-xs text-muted-foreground">
                {[
                  memoryScopeLabel(proposal.scope),
                  proposal.type,
                  proposal.proposedBy ? `proposed by ${proposal.proposedBy}` : null,
                  proposal.proposedOn,
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </p>
              {proposal.duplicateOf ? (
                <p className="mt-1 text-xs text-muted-foreground">
                  Already saved: a current memory says the same thing. Drop is safe.
                </p>
              ) : null}
            </div>
            <div className="flex shrink-0 items-center gap-2">
              <Button
                size="sm"
                variant="ghost"
                type="button"
                disabled={disabled}
                onClick={() => props.onDrop(proposal.id)}
                aria-label={`Drop ${proposal.title}`}
              >
                Drop
              </Button>
              <Button
                size="sm"
                variant="outline"
                type="button"
                disabled={disabled || proposal.duplicateOf !== undefined}
                onClick={() => props.onKeep(proposal.id)}
                aria-label={`Keep ${proposal.title}`}
              >
                {busy ? "Saving…" : "Keep"}
              </Button>
            </div>
          </li>
        );
      })}
    </ul>
  );
}
