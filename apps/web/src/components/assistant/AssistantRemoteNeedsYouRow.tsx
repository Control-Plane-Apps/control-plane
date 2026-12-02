import type { AssistantNeedsYouEntry } from "@t3tools/contracts";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { CheckIcon } from "lucide-react";
import { useState } from "react";

import { AssistantStatusCard } from "./AssistantStatusCard";
import { serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";
import { recommendationButtonLabel } from "../status/projectStatus.logic";
import { Button } from "../ui/button";
import { useAssistantHomeEnvironment } from "./useAssistant";

/** Replies stay on the Assistant connection; the browser need not know the other machine. */
export function AssistantRemoteNeedsYouRow({
  item,
  first,
  now,
  onReply,
  onQuestion,
}: {
  onQuestion?: () => void;
  onReply: () => void;
  item: AssistantNeedsYouEntry;
  first: boolean;
  now: number;
}) {
  return (
    <AssistantStatusCard
      source={item}
      status={item.status}
      now={now}
      direct={false}
      ask={item.status.decision.question}
      machine={remoteDecisionSource(item)}
      first={first}
      {...(onQuestion ? { onReply: onQuestion } : {})}
      decision
    >
      <RemoteDecisionActions key={item.status.decision.openedAt} item={item} onReply={onReply} />
    </AssistantStatusCard>
  );
}

export function remoteDecisionSource(item: AssistantNeedsYouEntry) {
  return item.machineLabel + (item.stale ? " · Last known question, machine unavailable" : "");
}

export function RemoteDecisionActions({
  item,
  onReply,
}: {
  item: AssistantNeedsYouEntry;
  onReply: () => void;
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
    <>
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
    </>
  );
}
