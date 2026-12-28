import type { LinkedAgentDifference, LinkedAgentNotices } from "@cp/contracts";
import { Button } from "../ui/button";

const outcomeLabels: Record<LinkedAgentDifference["outcome"], string> = {
  "sent-now": "Sent now",
  "result-collected": "Result collected",
  "needs-check": "Needs a check",
  "on-hold": "On hold",
  removed: "Removed",
  kept: "Kept",
};

/** What went on with the saved list of linked agents itself, mostly after an older version ran. */
export function LinkedAgentNoticesSettings({
  notices,
  onDismiss,
}: {
  readonly notices: LinkedAgentNotices;
  readonly onDismiss?: ((ids: readonly string[]) => void) | undefined;
}) {
  const { differences, importError, copyFailing, unreadable } = notices;
  return (
    <section aria-label="Agent list" className="space-y-2 border-y px-3 py-3 sm:px-4">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-sm font-medium">Agent list</h3>
        {onDismiss && differences.length > 0 ? (
          <Button
            size="xs"
            variant="ghost-muted"
            onClick={() => onDismiss(differences.map(({ id }) => id))}
          >
            Dismiss
          </Button>
        ) : null}
      </div>
      {importError ? (
        <p className="break-words text-xs text-destructive">
          The list of linked agents could not be moved into the database, so the old file is still
          used. The next start tries again. {importError}
        </p>
      ) : null}
      {copyFailing ? (
        <p className="text-xs text-destructive">
          The copy for older versions could not be saved. Check the free disk space. Going back to
          an older version now would miss recent changes.
        </p>
      ) : null}
      {unreadable?.length ? (
        <p className="break-words text-xs text-muted-foreground">
          This version cannot read these agents. They are kept, and a newer version may show them:{" "}
          {unreadable.join(", ")}
        </p>
      ) : null}
      {differences.length > 0 ? (
        <>
          <p className="text-xs text-muted-foreground">
            An older version ran here and did not know the latest changes.
          </p>
          <ul className="space-y-2">
            {differences.map((difference) => (
              <li key={difference.id} className="space-y-0.5">
                <p className="break-words text-sm">
                  {difference.title}{" "}
                  <span className="text-muted-foreground">
                    {difference.machineLabel ? `on ${difference.machineLabel} · ` : ""}
                    {outcomeLabels[difference.outcome]}
                  </span>
                </p>
                <p className="break-words text-xs text-muted-foreground">{difference.detail}</p>
              </li>
            ))}
          </ul>
        </>
      ) : null}
    </section>
  );
}
