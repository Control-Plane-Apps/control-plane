import {
  statusCardDestination,
  statusCardHeight,
  type StatusCardTarget,
} from "@cp/client-runtime/state/projectSummary";
import { useEffect, useMemo, useState } from "react";
import { Keyboard, useWindowDimensions } from "react-native";
import type { AssistantFeedTimeline } from "../projects/useAssistantThreadView";
import { DecisionDeck } from "../assistant/MakeDecisions";
import { useNeedsYouActions, type NeedsYouItem } from "../assistant/useNeedsYouActions";
import {
  legacyQuestion,
  phoneHasQuestions,
  phoneBoard,
  phoneStatusPageKey,
} from "./phoneStatus.logic";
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
  const { height } = useWindowDimensions();
  const [opening, setOpening] = useState<{ key: string; height: number }>();
  if (opening && (!open || opening.key !== key)) setOpening(undefined);
  else if (opening && opening.height > maxHeight) setOpening({ key, height: maxHeight });
  const line = open ? lines.find((l) => l.status.id === selected.id) : undefined;
  const actions = usePhoneStatusActions(available ? project : null);
  const decision = actions.legacyHost && legacyQuestion(line);
  const coordinatorThreadId = project?.assistant?.coordinatorThreadId;
  const next = line?.next ?? selected?.next ?? false;
  const hide = () => setSelected(null);
  return {
    open,
    onChange: change,

    button: available ? (
      <StatusToggle
        open={open}
        waiting={phoneHasQuestions(lines)}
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
          openHeight={opening?.height}
          onMeasure={(content) =>
            setOpening(
              (old) =>
                old ?? { key, height: statusCardHeight(undefined, height, content, maxHeight) },
            )
          }
        />
      ) : null,
  };
}
