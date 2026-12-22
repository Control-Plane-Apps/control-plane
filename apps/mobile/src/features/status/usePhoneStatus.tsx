import {
  statusCardDestination,
  targetedQuestions,
  type StatusCardTarget,
} from "@cp/client-runtime/state/projectSummary";
import { useEffect, useMemo, useState } from "react";
import { Keyboard, KeyboardAvoidingView, Modal, Platform, Pressable } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { AppText as Text } from "../../components/AppText";
import type { AssistantFeedTimeline } from "../projects/useAssistantThreadView";
import { DecisionDeck } from "../assistant/MakeDecisions";
import { useNeedsYouActions, type NeedsYouItem } from "../assistant/useNeedsYouActions";
import { legacyQuestion, phoneBoard, phoneStatusPageKey } from "./phoneStatus.logic";
import { PhoneStatusCard } from "./PhoneStatusCard";
import { useStatusColors } from "./PhoneStatusIcons";
import { usePhoneStatusActions } from "./usePhoneStatusActions";

function LegacyDecision({ item, close }: { item: NeedsYouItem; close: () => void }) {
  const actions = useNeedsYouActions();
  return <DecisionDeck projectChat items={[item]} actions={actions} onClose={close} />;
}

type Selection = { key: string; next: boolean; id?: string; openedAt?: string | undefined };
export function usePhoneStatus(
  timeline: AssistantFeedTimeline | null | undefined,
  key: string,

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
      openedAt: target.openedAt,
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
  const colors = useStatusColors();
  const waiting = lines.find((l) => l.questions.length);
  const question = waiting?.questions[0];
  const selectedLine = open ? lines.find((l) => l.status.id === selected.id) : undefined;
  const line = selectedLine && {
    ...selectedLine,
    questions: targetedQuestions(selectedLine.questions, selected?.openedAt),
  };
  const actions = usePhoneStatusActions(available ? project : null);
  const decision = actions.legacyHost && legacyQuestion(line);
  const coordinatorThreadId = project?.assistant?.coordinatorThreadId;
  const next = line?.next ?? selected?.next ?? false;
  const hide = () => setSelected(null);
  const content =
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
      />
    ) : null;
  return {
    open,
    shortcut:
      waiting && question ? (
        <Pressable
          accessibilityRole="button"
          onPress={() => {
            Keyboard.dismiss();
            setSelected({ key, next: waiting.next, id: waiting.status.id });
          }}
          style={{ paddingHorizontal: 20, paddingVertical: 6 }}
        >
          <Text numberOfLines={1} style={{ color: colors.ink, fontSize: 14 }}>
            <Text style={{ color: colors.question, fontWeight: "700" }}>? </Text>
            {question.question}
          </Text>
        </Pressable>
      ) : null,
    screen: open ? (
      <Modal presentationStyle="fullScreen" onRequestClose={hide} animationType="slide">
        <SafeAreaView style={{ flex: 1, backgroundColor: colors.paper }}>
          <KeyboardAvoidingView
            style={{ flex: 1 }}
            behavior={Platform.OS === "ios" ? "padding" : "height"}
          >
            {content}
          </KeyboardAvoidingView>
        </SafeAreaView>
      </Modal>
    ) : null,
  };
}
