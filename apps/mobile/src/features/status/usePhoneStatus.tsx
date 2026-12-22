import {
  statusCardDestination,
  type StatusCardTarget,
} from "@cp/client-runtime/state/projectSummary";
import { useEffect, useCallback, useMemo, useState } from "react";
import { Keyboard } from "react-native";
import type { AssistantFeedTimeline } from "../projects/useAssistantThreadView";
import { setStatusAskIfEmpty } from "../threads/replyContextStore";
import { statusReplyTagFor } from "./projectStatus.logic";
import { DecisionDeck } from "../assistant/MakeDecisions";
import { useNeedsYouActions, type NeedsYouItem } from "../assistant/useNeedsYouActions";
import { legacyQuestion, phoneBoard, phoneStatusPageKey } from "./phoneStatus.logic";
import { PhoneStatusCard } from "./PhoneStatusCard";
import { StatusToggle } from "./PhoneStatusIcons";
import { usePhoneStatusActions } from "./usePhoneStatusActions";

function LegacyDecision({ item, close }: { item: NeedsYouItem; close: () => void }) {
  const actions = useNeedsYouActions();
  return <DecisionDeck projectChat items={[item]} actions={actions} onClose={close} />;
}

type Selection = { key: string; next: boolean; id?: string };
export function usePhoneStatus(
  timeline: AssistantFeedTimeline | null | undefined,
  key: string,
  maxHeight: number,
  change: (value: string) => void,
  target: StatusCardTarget | undefined,
  consume: () => void,
) {
  const project =
    timeline?.role === "coordinator" && !timeline.globalAssistant ? timeline.project : null;
  const statuses = project?.assistant?.statuses;
  const lines = useMemo(() => phoneBoard(statuses ?? []), [statuses]);
  const [selected, setSelected] = useState<Selection | null>(null);
  const available = project && lines.length > 0;
  const [handled, setHandled] = useState<StatusCardTarget>();
  if (target && project && target !== handled) {
    setHandled(target);
    setSelected({
      key,
      ...statusCardDestination(
        lines.map((l) => l.status),
        target,
      ),
    });
  }
  useEffect(() => {
    if (target && handled === target) consume();
  }, [handled, target, consume]);
  const open = !!project && selected?.key === key;
  const line = open ? lines.find((l) => l.status.id === selected.id) : undefined;
  const actions = usePhoneStatusActions(available ? project : null);
  const decision = actions.legacyHost && legacyQuestion(line);
  const coordinatorThreadId = project?.assistant?.coordinatorThreadId;
  const next = line?.next ?? selected?.next ?? false;
  const hide = () => setSelected(null);
  const onChange = useCallback(
    (value: string) => {
      if (open && value.length) {
        if (line) setStatusAskIfEmpty(key, statusReplyTagFor(line.status, "ask"));
        setSelected(null);
      }
      change(value);
    },
    [change, key, line, open],
  );
  return {
    open,
    onChange: open ? onChange : change,
    placeholder: open ? (line ? "Ask about this" : "Send a message") : undefined,
    button: available ? (
      <StatusToggle
        open={open}
        waiting={lines.some((l) => l.questions.length > 0)}
        toggle={() => {
          if (open) hide();
          else {
            Keyboard.dismiss();
            setSelected({ key, next: lines.some((l) => l.next) });
          }
        }}
      />
    ) : null,
    card:
      decision && line && project && coordinatorThreadId && actions.legacyHost ? (
        <LegacyDecision
          key={JSON.stringify([key, line.status.id, decision.openedAt])}
          close={hide}
          item={{
            project,
            projectId: project.id,
            projectTitle: project.title,
            environmentId: project.environmentId,
            homeId: project.environmentId,
            coordinatorThreadId,
            direct: true,
            stale: !actions.legacyHost.online,
            machineLabel: actions.legacyHost.label,
            canAsk: actions.legacyHost.online,
            status: { ...line.status, decision },
          }}
        />
      ) : open ? (
        <PhoneStatusCard
          key={phoneStatusPageKey(key, line, next)}
          lines={lines}
          line={line}
          next={next}
          select={(next, id) => setSelected({ key, next, id })}
          hide={hide}
          actions={actions}
          maxHeight={maxHeight}
        />
      ) : null,
  };
}
