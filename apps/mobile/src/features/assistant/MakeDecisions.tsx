import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { Alert, Pressable, View, type StyleProp, type ViewStyle } from "react-native";

import { AppText as Text } from "../../components/AppText";
import { AppGlyph } from "../../components/AppSymbolGlyph";
import { ProjectMark } from "../../components/ProjectMark";
import { ChatPill, RaisedCard } from "../status/statusUi";
import { needsYouAnswerLabel } from "./assistantScreen.logic";
import { LinkedStatusComposer } from "./LinkedStatusComposer";
import { decisionDeckView } from "./makeDecisions.logic";
import { OverviewQuestionAction } from "./OverviewQuestionAction";
import { sentNeedsYouKey } from "./useMobileNeedsYou";
import { isDecisionPending } from "../../state/decision-delivery";
import {
  usePendingNeedsYouKeys,
  useSentNeedsYouKeys,
  type NeedsYouActions,
  type NeedsYouItem,
} from "./useNeedsYouActions";

// Fork-owned. Make decisions (design Phone-Assistant-Decide, Phone-Decide,
// Phone-Status-Simple): a black pill with the open count opens a card that
// walks the decisions one at a time. Hosts place the card, above the composer
// on the Assistant and coordinator screens, under the pill on Summary.

/** The black "Make decisions  N" pill. Nothing when no decision is open. */
export function MakeDecisionsButton(props: {
  readonly count: number;
  readonly expanded: boolean;
  readonly onPress: () => void;
}) {
  if (props.count === 0) return null;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`Make decisions, ${props.count} waiting`}
      accessibilityState={{ expanded: props.expanded }}
      onPress={props.onPress}
      className="h-11 flex-row items-center gap-2 self-start rounded-full bg-primary pl-5 pr-4"
      style={({ pressed }) => ({ opacity: pressed ? 0.8 : 1 })}
    >
      <Text className="text-[17px] leading-[20px] font-t3-medium text-primary-foreground">
        Make decisions
      </Text>
      <Text className="text-[17px] leading-[20px] tabular-nums text-primary-foreground opacity-60">
        {props.count}
      </Text>
    </Pressable>
  );
}

/**
 * One open decision at a time: its question, "1 of 3", the recommended answer,
 * Other and Why?. Answering moves to the next; after the last it closes.
 */
export function DecisionDeck(props: {
  readonly items: ReadonlyArray<NeedsYouItem>;
  readonly actions: NeedsYouActions;
  readonly onClose: () => void;
  readonly projectChat?: boolean;
  readonly focused?: {
    readonly position: number;
    readonly total: number;
    readonly changed: boolean;
  };
  readonly style?: StyleProp<ViewStyle>;
}) {
  const pending = usePendingNeedsYouKeys();
  const sent = useSentNeedsYouKeys();
  const [why, setWhy] = useState(false);
  const [answeredHere, setAnsweredHere] = useState(0);
  const [passed, setPassed] = useState<ReadonlySet<string>>(() => new Set());
  const [composingFor, setComposingFor] = useState<string | null>(null);
  const done = passed.size === 0 ? sent : new Set([...sent, ...passed]);
  const view = decisionDeckView({
    items: props.items,
    keyOf: sentNeedsYouKey,
    done,
    answeredHere,
  });
  const { onClose } = props;
  const empty = view.current === null;
  useEffect(() => {
    if (empty) onClose();
  }, [empty, onClose]);
  const item = view.current;
  if (item === null) return null;

  const key = sentNeedsYouKey(item);
  const disabled = pending.has(key) || item.stale || props.focused?.changed === true;
  const closeEditor = () => setComposingFor((current) => (current === key ? null : current));
  const { status } = item;
  const label = needsYouAnswerLabel(status.decision);
  const advance = () => setAnsweredHere((count) => count + 1);
  const answer = async (body: string) => {
    if (isDecisionPending(key)) return false;
    if (props.focused && item.stale) {
      Alert.alert(
        "Project offline",
        "Keep your reply here and try again when the Project reconnects.",
      );
      return false;
    }
    if (props.focused?.changed) {
      Alert.alert(
        "Question changed",
        "Your reply has not been sent. Check the latest question before answering.",
      );
      return false;
    }
    const ok = await props.actions.answer(item, body);
    if (ok) {
      closeEditor();
      advance();
    }
    return ok;
  };

  return (
    <RaisedCard className="gap-3.5 pb-3 pl-[18px] pr-3 pt-[17px]" style={props.style}>
      {props.projectChat ? null : (
        <View className="-mb-2 flex-row items-center gap-1.5 pr-2">
          <ProjectMark
            projectId={item.projectId}
            projectTitle={item.projectTitle}
            mark={item.mark}
            size={16}
          />
          <Text className="min-w-0 flex-1 text-[15px] text-foreground-muted" numberOfLines={1}>
            {item.projectTitle}
          </Text>
          {status.decision.deadline ? (
            <Text className="text-[13px] text-destructive">
              Answer by{" "}
              {new Date(status.decision.deadline).toLocaleTimeString(undefined, {
                hour: "numeric",
                minute: "2-digit",
              })}
            </Text>
          ) : null}
        </View>
      )}
      <View accessibilityRole="summary" className="flex-row gap-2 pr-2">
        <Text className="flex-1 text-[17px] leading-[23px] font-t3-semibold" numberOfLines={4}>
          {status.decision.question || status.title}
        </Text>
        <Text className="text-[15px] leading-[23px] tabular-nums text-foreground-muted">
          {(props.focused?.total ?? view.total) > 1
            ? `${props.focused?.position ?? view.position} of ${props.focused?.total ?? view.total}`
            : null}
        </Text>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Close decisions"
          hitSlop={10}
          onPress={props.onClose}
          className="min-h-11 min-w-11 items-end justify-center"
        >
          <AppGlyph name="close" size={18} colorClassName="accent-foreground-muted" />
        </Pressable>
      </View>
      <View className="flex-row items-center gap-1">
        <View className="min-w-0 flex-1 flex-row flex-wrap items-center gap-1">
          <ChatPill
            tone="primary"
            label={label}
            disabled={disabled}
            accessibilityLabel={`${label}, the recommended answer to ${status.title}`}
            onPress={() => void answer(label)}
          />
          {status.decision.secondAnswer ? (
            <ChatPill
              tone="ghost"
              label={status.decision.secondAnswer}
              disabled={disabled}
              onPress={() => void answer(status.decision.secondAnswer!)}
            />
          ) : null}
          <ChatPill
            tone="ghost"
            label="Other"
            disabled={disabled}
            accessibilityLabel={`Other, reply to ${status.title}`}
            onPress={() => {
              if (disabled || isDecisionPending(key)) return;
              // In the coordinator chat, reply in place without pushing a second copy of this thread.
              if (item.direct && props.focused) {
                props.onClose();
                props.actions.reply(item);
                return;
              }
              if (item.direct && !props.projectChat && !props.focused) {
                // The coordinator's composer takes it from here; move on.
                setPassed((current) => new Set(current).add(key));
                advance();
                props.actions.reply(item);
              } else setComposingFor(key);
            }}
          />
        </View>
        {props.focused ? (
          <ChatPill tone="ghost" label="Why?" onPress={() => setWhy((current) => !current)} />
        ) : item.canAsk && !props.focused?.changed ? (
          <OverviewQuestionAction
            {...item}
            renderTrigger={(ask) => <ChatPill tone="ghost" label="Why?" onPress={ask} />}
          />
        ) : null}
      </View>
      {props.focused && why ? (
        <Text className="text-[15px] text-foreground-muted">
          {status.decision.why ?? status.decision.recommendation}
        </Text>
      ) : null}
      {props.focused?.changed ? (
        <Text accessibilityLiveRegion="polite" className="text-[15px] text-foreground-muted">
          This question changed or closed. Check the latest update before replying.
        </Text>
      ) : item.stale ? (
        <Text className="text-[15px] text-foreground-muted">
          {item.machineLabel} isn't reachable.
        </Text>
      ) : null}
      {composingFor === key && (!item.stale || props.focused) ? (
        <LinkedStatusComposer
          key={key}
          title={status.title}
          onSend={answer}
          onClose={closeEditor}
        />
      ) : null}
    </RaisedCard>
  );
}

/** The pill and, while open, the deck under it: Summary's arrangement. */
export function MakeDecisions(props: {
  readonly items: ReadonlyArray<NeedsYouItem>;
  readonly actions: NeedsYouActions;
}) {
  const [open, setOpen] = useState(false);
  const sent = useSentNeedsYouKeys();
  const count = props.items.filter((item) => !sent.has(sentNeedsYouKey(item))).length;
  return (
    <View className="gap-3">
      {open ? null : (
        <MakeDecisionsButton count={count} expanded={open} onPress={() => setOpen(true)} />
      )}
      {open ? (
        <DecisionDeck items={props.items} actions={props.actions} onClose={() => setOpen(false)} />
      ) : null}
    </View>
  );
}

/**
 * Make decisions above a composer (boards Phone-Assistant-Decide, Phone-Decide):
 * `button` is the pill while the deck is closed, `deck` the card while open.
 * Both are null with no open decision. The host places them.
 */
export function useComposerDecisions(
  items: ReadonlyArray<NeedsYouItem>,
  actions: NeedsYouActions,
): { readonly button: ReactNode; readonly deck: ReactNode } {
  const [open, setOpen] = useState(false);
  const sent = useSentNeedsYouKeys();
  const count = items.filter((item) => !sent.has(sentNeedsYouKey(item))).length;
  const close = useCallback(() => setOpen(false), []);
  // Memoized: hosts put these in list headers and header options.
  const button = useMemo(
    () =>
      open ? null : (
        <MakeDecisionsButton count={count} expanded={false} onPress={() => setOpen(true)} />
      ),
    [count, open],
  );
  const deck = useMemo(
    () => (open ? <DecisionDeck items={items} actions={actions} onClose={close} /> : null),
    [actions, close, items, open],
  );
  return { button, deck };
}
