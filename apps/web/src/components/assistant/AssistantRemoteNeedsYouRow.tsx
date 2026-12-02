import type { AssistantNeedsYouEntry } from "@t3tools/contracts";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { CheckIcon, MonitorIcon } from "lucide-react";
import { useState } from "react";

import { cn } from "~/lib/utils";
import { serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";
import { DecisionAge } from "../status/DecisionAge";
import { recommendationButtonLabel } from "../status/projectStatus.logic";
import { Button } from "../ui/button";
import { useAssistantHomeEnvironment } from "./useAssistant";

/** Replies stay on the Assistant connection; the browser need not know the other machine. */
export function AssistantRemoteNeedsYouRow({
  item,
  first,
  now,
  onReply,
}: {
  onReply: () => void;
  item: AssistantNeedsYouEntry;
  first: boolean;
  now: number;
}) {
  const home = useAssistantHomeEnvironment();
  const reply = useAtomCommand(serverEnvironment.assistantNeedsYouReply, { reportFailure: false });
  const [sending, setSending] = useState(false);
  const [sent, setSent] = useState(false);
  const [queued, setQueued] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { status } = item;
  const answerLabel = recommendationButtonLabel(status.decision);
  const disabled = item.stale || sending || sent || home === null;

  const send = async (body: string) => {
    if (disabled || body.trim().length === 0 || home === null) return;
    setSending(true);
    setError(null);
    const result = await reply({
      environmentId: home.environmentId,
      input: {
        environmentId: item.environmentId,
        projectId: item.projectId,
        coordinatorThreadId: item.coordinatorThreadId,
        statusId: status.id,
        openedAt: status.decision.openedAt,
        text: body,
      },
    });
    setSending(false);
    if (result._tag === "Success") {
      setSent(true);
      setQueued(result.value.queued);
    } else if (!isAtomCommandInterrupted(result)) {
      const failure = squashAtomCommandFailure(result);
      setError(failure instanceof Error ? failure.message : String(failure));
    }
  };

  return (
    <li
      className={cn("px-3.5 py-3", !first && "border-t border-border")}
      data-testid="assistant-needs-you-row"
    >
      <div className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
        <span className="inline-flex max-w-32 shrink-0 items-center gap-1 rounded bg-muted px-1.5 py-0.5">
          <MonitorIcon aria-hidden className="size-3 shrink-0" />
          <span className="truncate">{item.projectTitle}</span>
        </span>
        <span className="truncate font-medium text-foreground">{status.title}</span>
        <DecisionAge openedAt={status.decision.openedAt} now={now} />
      </div>
      <p className="mt-1 text-xs text-muted-foreground">
        {item.machineLabel}
        {item.stale ? " · Last known question, machine unavailable" : ""}
      </p>
      <p className="mt-1.5 mb-2 text-sm leading-snug text-foreground">{status.decision.question}</p>
      <div className="flex flex-wrap items-center gap-1.5">
        <Button size="sm" disabled={disabled} onClick={() => void send(answerLabel)}>
          {sent ? <CheckIcon aria-hidden /> : null}
          {sending ? "Sending…" : sent ? (queued ? "Answer queued" : "You answered") : answerLabel}
        </Button>
        <Button size="sm" variant="outline" disabled={disabled} onClick={onReply}>
          Other
        </Button>
      </div>
      {error ? (
        <p role="alert" className="mt-2 text-xs text-destructive">
          {error}
        </p>
      ) : null}
    </li>
  );
}
