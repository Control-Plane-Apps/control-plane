import { projectSourceLabel } from "@t3tools/contracts";
import { useState } from "react";
import { sentNeedsYouKey } from "./useMobileNeedsYou";
import { Pressable, View } from "react-native";

import { useMinuteNow } from "../../lib/useMinuteNow";
import { OverviewStatusDisclosure } from "./OverviewStatusDisclosure";
import { OverviewQuestionAction } from "./OverviewQuestionAction";
import { LinkedStatusComposer } from "./LinkedStatusComposer";
import { AppText as Text } from "../../components/AppText";
import { FoundationCard } from "../../components/FoundationSurfaces";
import { StatusProjectTag } from "./StatusProjectTag";
import { mobileRadii } from "../../lib/mobileFoundations";
import { needsYouAnswerLabel } from "./assistantScreen.logic";
import { type NeedsYouActions, type NeedsYouItem } from "./useNeedsYouActions";

const pressedOpacity = ({ pressed }: { readonly pressed: boolean }) => ({
  opacity: pressed ? 0.65 : 1,
});

export function AssistantSectionHeader(props: {
  readonly label: string;
  readonly count: number;
  readonly action?: { readonly label: string; readonly onPress: () => void };
}) {
  return (
    <View className="min-h-11 flex-row items-center gap-2">
      <Text className="text-base font-t3-medium">{props.label}</Text>
      <Text className="text-sm tabular-nums text-foreground-muted">{props.count}</Text>
      <View className="flex-1" />
      {props.action ? (
        <Pressable
          accessibilityRole="button"
          className="min-h-11 justify-center px-2"
          onPress={props.action.onPress}
          style={pressedOpacity}
        >
          <Text className="text-sm font-t3-medium text-foreground-secondary">
            {props.action.label}
          </Text>
        </Pressable>
      ) : null}
    </View>
  );
}

function NeedsYouCard(props: {
  readonly item: NeedsYouItem;
  readonly sent: boolean;
  readonly expanded: boolean;
  readonly onToggle: () => void;
  readonly now: number;
  readonly actions: NeedsYouActions;
}) {
  const { item, actions, sent } = props;
  const [answerVersion, setAnswerVersion] = useState<string | null>(null);
  const disabled = sent || item.stale;
  const { project, status } = item;
  const label = needsYouAnswerLabel(status.decision);
  return (
    <FoundationCard className="gap-2.5" style={{ borderRadius: mobileRadii.bubble }}>
      <View className="flex-row items-center gap-2">
        <StatusProjectTag
          title={projectSourceLabel(project)}
          projectId={project.id}
          mark={project.mark ?? item.mark}
          accessibilityLabel={`Open ${status.title} in ${projectSourceLabel(project)}`}
          onPress={item.direct ? () => actions.open(item) : undefined}
        />
        {item.direct ? null : (
          <Text className="text-xs text-foreground-muted">{item.machineLabel}</Text>
        )}
      </View>
      <OverviewStatusDisclosure
        {...item}
        now={props.now}
        ask={status.decision.question}
        expanded={props.expanded}
        onToggle={props.onToggle}
      />
      <View className="mt-0.5 flex-row items-center gap-1">
        <View className="min-w-0 flex-1 flex-row flex-wrap items-center gap-1.5">
          <Pressable
            accessibilityLabel={
              sent ? `You answered ${status.title}` : `${label}, the recommended answer`
            }
            accessibilityRole="button"
            accessibilityState={{ disabled }}
            className={
              disabled
                ? "max-w-full min-h-[38px] justify-center rounded-full bg-subtle-strong px-4 py-1.5"
                : "max-w-full min-h-[38px] justify-center rounded-full bg-primary px-4 py-1.5"
            }
            disabled={disabled}
            hitSlop={{ top: 3, bottom: 3 }}
            onPress={() => actions.answer(item, label)}
            style={pressedOpacity}
          >
            <Text
              className={
                disabled
                  ? "text-[14.5px] font-t3-medium text-foreground-muted"
                  : "text-[14.5px] font-t3-medium text-primary-foreground"
              }
            >
              {sent ? "You answered" : label}
            </Text>
          </Pressable>
          <Pressable
            accessibilityLabel={`Other, reply to ${status.title}`}
            accessibilityRole="button"
            className="min-h-[38px] justify-center px-4"
            hitSlop={{ top: 3, bottom: 3 }}
            disabled={disabled}
            onPress={() =>
              item.direct ? actions.reply(item) : setAnswerVersion(status.decision.openedAt)
            }
            style={pressedOpacity}
          >
            <Text className="text-[14.5px] font-t3-medium text-foreground-secondary">Other</Text>
          </Pressable>
        </View>
        {!sent && item.canAsk ? <OverviewQuestionAction {...item} /> : null}
      </View>
      {item.stale ? (
        <Text className="text-sm text-foreground-muted">{item.machineLabel} isn't reachable.</Text>
      ) : null}
      {answerVersion === status.decision.openedAt && !disabled ? (
        <LinkedStatusComposer
          title={status.title}
          onSend={(body) => actions.answer(item, body)}
          onClose={() => setAnswerVersion(null)}
        />
      ) : null}
    </FoundationCard>
  );
}

export function NeedsYouList(props: {
  readonly items: ReadonlyArray<NeedsYouItem>;
  readonly sentKeys: ReadonlySet<string>;
  readonly actions: NeedsYouActions;
}) {
  const now = useMinuteNow();
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
  return (
    <View className="gap-3">
      {props.items.map((item) => {
        const key = JSON.stringify([item.environmentId, item.projectId, item.status.id]);
        return (
          <NeedsYouCard
            key={key}
            item={item}
            now={now}
            actions={props.actions}
            sent={props.sentKeys.has(sentNeedsYouKey(item))}
            expanded={expanded.has(key)}
            onToggle={() =>
              setExpanded((current) => {
                const next = new Set(current);
                if (next.has(key)) next.delete(key);
                else next.add(key);
                return next;
              })
            }
          />
        );
      })}
    </View>
  );
}
