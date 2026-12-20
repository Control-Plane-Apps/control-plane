import { nextSummaryDecision } from "@t3tools/client-runtime/state/projectSummary";
import type { AssistantNeedsYouEntry } from "@t3tools/contracts";
import { useEffect, useState } from "react";
import {
  clearDecisionRequest,
  useDecisionRequest,
  type DecisionRequest,
} from "../quiet/decisionRequest";
import { matchDecision } from "../quiet/quietThread.logic";
import { decisionEntryKey } from "./useAllProjectDecisions";

/**
 * One round of "Make decisions" across every Project: the questions open when
 * it started plus any that arrive, answered one at a time. Answering (here, in
 * a thread, or on another device) moves on to the next; the round ends when
 * none are left.
 */
export function useDecisionRound(input: {
  readonly threadKey: string | null;
  readonly showSummary: () => void;
  readonly entries: ReadonlyArray<AssistantNeedsYouEntry>;
  readonly isPending: (entry: AssistantNeedsYouEntry) => boolean;
}) {
  const [changed, setChanged] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const [focusRequest, setFocusRequest] = useState<DecisionRequest | null>(null);
  const [round, setRound] = useState<{
    readonly order: ReadonlyArray<string>;
    readonly currentId: string;
    readonly answeredIds: ReadonlySet<string>;
  } | null>(null);
  const answeredIds = round?.answeredIds;
  const queue = input.entries
    .map((entry) => ({ id: decisionEntryKey(entry), entry }))
    .filter(({ id, entry }) => !input.isPending(entry) && !(answeredIds?.has(id) ?? false));
  useEffect(() => {
    const openRequested = (request: DecisionRequest | null) => {
      if (!request || request.threadKey !== input.threadKey) return;
      clearDecisionRequest(request);
      if (request.automatic && round !== null) return;
      input.showSummary();
      const available = queue.map((item) => item.entry);
      const entry = matchDecision(available, request.target);
      setChanged(!entry);
      setFailed(null);
      if (!entry) {
        setRound(null);
        return;
      }
      const order = request.order.flatMap((target) => {
        const match = matchDecision(available, target);
        return match ? [decisionEntryKey(match)] : [];
      });
      setFocusRequest(request);
      setRound({ order, currentId: decisionEntryKey(entry), answeredIds: new Set() });
    };
    const unsubscribe = useDecisionRequest.subscribe(openRequested);
    openRequested(useDecisionRequest.getState());
    return unsubscribe;
  }, [input, queue, round]);
  const queueIds = new Set(queue.map((item) => item.id));
  const current =
    round === null
      ? null
      : (queue.find((item) => item.id === round.currentId) ??
        nextSummaryDecision(queue, round.currentId, round.order));
  const done = round === null ? 0 : round.order.filter((id) => !queueIds.has(id)).length;
  const start = () => {
    setChanged(false);
    setFailed(null);
    setFocusRequest(null);
    const first = queue[0];
    if (first === undefined) return;
    setRound({ order: queue.map((item) => item.id), currentId: first.id, answeredIds: new Set() });
  };
  const close = () => {
    setFocusRequest(null);
    setRound(null);
  };
  // Do not replace a selected question under the reader's cursor.
  const selectedChanged =
    focusRequest !== null &&
    round !== null &&
    !queue.some(
      (item) => item.id === round.currentId && matchDecision([item.entry], focusRequest.target),
    );
  const selectedIndex = round?.order.indexOf(round.currentId) ?? -1;
  // A round with nothing left to answer is over.
  const open = !selectedChanged && round !== null && current !== null;
  return {
    open,
    changed: changed || selectedChanged,
    focusRequest,
    failed,
    deliveryFailed: (entry: AssistantNeedsYouEntry) => {
      setFailed(entry.status.decision.question);
      setRound((existing) => {
        if (!existing) return null;
        const answeredIds = new Set(existing.answeredIds);
        answeredIds.delete(decisionEntryKey(entry));
        return { ...existing, answeredIds };
      });
    },
    count: queue.length,
    current: open ? (current?.entry ?? null) : null,
    position: focusRequest && selectedIndex >= 0 ? selectedIndex + 1 : done + 1,
    total: focusRequest && round ? round.order.length : done + queue.length,
    toggle: () => (open ? close() : start()),
    close,
    answered: (id: string) => {
      setFocusRequest(null);
      setRound((existing) => {
        if (existing === null) return existing;
        const answered = new Set(existing.answeredIds).add(id);
        const remaining = queue.filter((item) => !answered.has(item.id));
        const next = nextSummaryDecision(remaining, id, existing.order);
        if (next === null) return null;
        return {
          order: existing.order.includes(next.id) ? existing.order : [...existing.order, next.id],
          currentId: next.id,
          answeredIds: answered,
        };
      });
    },
  };
}
