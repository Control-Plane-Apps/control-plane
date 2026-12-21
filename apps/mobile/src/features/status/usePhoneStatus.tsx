import { useCallback, useMemo, useState } from "react";
import { Keyboard } from "react-native";
import type { AssistantFeedTimeline } from "../projects/useAssistantThreadView";
import { setStatusReplyTag } from "../threads/replyContextStore";
import { statusReplyTagFor } from "./projectStatus.logic";
import { phoneBoard, phoneStatusPageKey } from "./phoneStatus.logic";
import { PhoneStatusCard } from "./PhoneStatusCard";
import { StatusToggle } from "./PhoneStatusIcons";
import { usePhoneStatusActions } from "./usePhoneStatusActions";

type Selection = { key: string; next: boolean; id?: string };
export function usePhoneStatus(
  timeline: AssistantFeedTimeline | null | undefined,
  key: string,
  maxHeight: number,
  change: (value: string) => void,
) {
  const project =
    timeline?.role === "coordinator" && !timeline.globalAssistant ? timeline.project : null;
  const statuses = project?.assistant?.statuses;
  const lines = useMemo(() => phoneBoard(statuses ?? []), [statuses]);
  const [selected, setSelected] = useState<Selection | null>(null);
  const available = project && lines.length > 0;
  const open = !!available && selected?.key === key;
  const line = open ? lines.find((l) => l.status.id === selected.id) : undefined;
  const actions = usePhoneStatusActions(available ? project : null);
  const next = line?.next ?? selected?.next ?? false;
  const hide = () => setSelected(null);
  const onChange = useCallback(
    (value: string) => {
      if (open && value.length) {
        if (line) setStatusReplyTag(key, statusReplyTagFor(line.status, "ask"));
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
    card: open ? (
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
