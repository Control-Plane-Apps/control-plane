import { setQuoteReply } from "./replyContextStore";
import {
  isCoordinatorPulse,
  progressBullets,
  pulseReply,
  type PulseSelection,
} from "@t3tools/client-runtime/state/coordinatorPulse";
import { ShimmeringWorkContent } from "./thread-work-log";
import { ProjectMark } from "../../components/ProjectMark";
import { AppGlyph } from "../../components/AppSymbolGlyph";
import { SymbolView } from "../../components/AppSymbol";
import { summaryAgeShort } from "@t3tools/client-runtime/state/projectSummary";
import { useQuietClock } from "./useQuietRead";
import { useMinuteNow } from "../../lib/useMinuteNow";
import { useProjects, useThreadShells } from "../../state/entities";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { projectDecisions } from "../projects/projectPhoneChrome.logic";
import {
  quietAssistantState,
  quietActivityLabel,
  quietRevisionText,
  quietLine,
  quietSummary,
  quietFold,
  quietVersions,
  quietOwner,
  quietItemLabel,
  quietVisibleItemLabel,
  quietStopList,
  quietProgressLine,
} from "@t3tools/contracts";
import type {
  OrchestrationThread,
  QuietActivity,
  QuietDecision,
  QuietRevision,
  QuietSummaryItem,
  QuietThreadState,
} from "@t3tools/contracts";
import { useRef, useLayoutEffect, type Ref, useMemo, useState, type ReactNode } from "react";
import { AccessibilityInfo, Alert, Linking, Pressable, ScrollView, View } from "react-native";
import { AppText as Text } from "../../components/AppText";
import { DecisionDeck } from "../assistant/MakeDecisions";
import {
  sentNeedsYouKey,
  useMobileStatusOverview,
  type NeedsYouItem,
} from "../assistant/useMobileNeedsYou";
import {
  useNeedsYouActions,
  useSentNeedsYouKeys,
  useOpenThread,
} from "../assistant/useNeedsYouActions";
import { cardForDecision, visibleSummary, type quietMobileHistory } from "./quietThread";

function timestamp(at: string) {
  return new Date(at).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

function Toggle({
  title,
  activityIcon,
  scrollCaretVisible,
  line,
  open,
  toggle,
  running = false,
}: {
  running?: boolean;
  title: string;
  activityIcon?: "agent-messages" | "text.bubble" | "terminal" | undefined;
  scrollCaretVisible?: boolean | undefined;
  line?: ReturnType<typeof quietLine>;
  open: boolean;
  toggle: () => void;
}) {
  const icon = running ? "running" : line?.icon;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={line?.unread ? line.text + ", unread" : (line?.text ?? title)}
      accessibilityState={{ expanded: open }}
      className="min-h-11 flex-row items-center gap-2"
      onPress={toggle}
    >
      {activityIcon && activityIcon !== "agent-messages" && (
        <SymbolView name={activityIcon} size={16} tintColorClassName="accent-foreground-muted" />
      )}
      {activityIcon === "agent-messages" || icon === "running" ? (
        <AppGlyph name="agent-messages" size={16} colorClassName="accent-foreground-muted" />
      ) : icon === "risk" || icon === "hold" ? (
        <AppGlyph
          name={icon === "risk" ? "shield" : "pause"}
          size={16}
          colorClassName={icon === "risk" ? "accent-danger-foreground" : "accent-foreground-muted"}
        />
      ) : (
        line && (
          <SymbolView
            size={16}
            name={
              line.item?.kind === "disconnected"
                ? "wifi.slash"
                : line.item?.kind === "your-move"
                  ? "desktopcomputer"
                  : icon === "question"
                    ? "text.bubble"
                    : icon === "waiting" || icon === "delay"
                      ? "clock"
                      : icon === "update"
                        ? "checkmark"
                        : "exclamationmark.circle"
            }
            tintColorClassName={line.alarm ? "accent-danger-foreground" : "accent-foreground-muted"}
          />
        )
      )}
      {icon === "running" ? (
        <ShimmeringWorkContent
          className="shrink"
          label={title}
          showIcon={false}
          iconSubtleColor="transparent"
        />
      ) : (
        <Text
          numberOfLines={open || isCoordinatorPulse(line?.item) ? undefined : 1}
          className={
            line?.ink
              ? "shrink text-[15px] text-foreground"
              : "shrink text-[15px] text-foreground-muted"
          }
        >
          {title}
        </Text>
      )}
      {!scrollCaretVisible && line?.unread && (
        <View className="size-1.5 rounded-full bg-dot-done" />
      )}
      <SymbolView
        name={open ? "chevron.down" : "chevron.right"}
        size={13}
        tintColorClassName="accent-foreground-muted"
      />
    </Pressable>
  );
}
function useReading(open: boolean, reading?: ((open: boolean) => void) | undefined) {
  useLayoutEffect(() => {
    if (!reading || !open) return;
    reading(true);
    return () => {
      reading(false);
    };
  }, [reading, open]);
}

function Disclosure({
  reading,
  answer,
  title,
  activityIcon,
  scrollCaretVisible,
  children,
  line,
  running,
}: {
  running?: boolean | undefined;
  title: string;
  children: ReactNode;
  activityIcon?: "agent-messages" | "text.bubble" | "terminal" | undefined;
  scrollCaretVisible?: boolean | undefined;
  reading?: ((open: boolean) => void) | undefined;
  answer?: ReactNode;
  line?: ReturnType<typeof quietLine>;
}) {
  const [open, setOpen] = useState(false);
  useReading(open, reading);
  return (
    <>
      <View className="flex-row items-center gap-3">
        <View className="shrink">
          <Toggle
            activityIcon={activityIcon}
            scrollCaretVisible={scrollCaretVisible}
            title={title}
            line={line}
            running={running}
            open={open}
            toggle={() => setOpen(!open)}
          />
        </View>
        {answer}
      </View>
      {open && children}
    </>
  );
}
type ActivityProps = {
  project: EnvironmentProject;
  events: readonly QuietActivity[];
  messages: OrchestrationThread["messages"];
};
type QuietHistory = ReturnType<typeof quietMobileHistory>;
type QuietUpdate = QuietHistory["updates"]["tail"][number];

/**
 * Coordinator history in the conversation: folded work and each published
 * update at its own time. `key` is a user message id, or undefined for the
 * rows after the last direct message.
 */
export function QuietInline({
  project,
  history,
  state,
  deck,
  messages,
  reading,
  at,
}: {
  project: EnvironmentProject;
  history: QuietHistory;
  state: QuietThreadState;
  deck: ReturnType<typeof useQuietDeck>;
  messages: OrchestrationThread["messages"];
  reading?: ((open: boolean) => void) | undefined;
  at?: string | undefined;
}) {
  const tail = at === undefined;
  const events = (tail ? history.tail : history.before.get(at)) ?? [];
  const updates = (tail ? history.updates.tail : history.updates.before.get(at)) ?? [];
  const active = tail && history.active;
  const rows: ({ at: string; update: QuietUpdate } | { at: string; update?: undefined })[] = [
    ...updates.map((update) => ({ at: update.createdAt, update })),
    ...(events.length || active ? [{ at: events[0]?.at ?? state.updatedAt }] : []),
  ].sort((a, b) => a.at.localeCompare(b.at));
  // Phones show the collapsed progress line only. Details stay on desktop.
  const progress = tail && state.progress?.items.length ? quietProgressLine(state.progress) : null;
  if (!rows.length && !progress) return null;
  return (
    <View className={tail ? "px-4 pb-3" : undefined}>
      {progress ? <Text className="py-1 text-[13px] text-foreground-muted">{progress}</Text> : null}
      {rows.map((row) =>
        row.update ? (
          <QuietUpdateRow
            key={row.update.id}
            update={row.update}
            state={state}
            deck={deck}
            project={project}
            reading={reading}
          />
        ) : (
          <Disclosure
            key="work"
            activityIcon="agent-messages"
            reading={reading}
            running={active}
            title={
              active && state.activeCount > 0
                ? "Coordinating " +
                  state.activeCount +
                  (state.activeCount === 1 ? " agent" : " agents")
                : events.length
                  ? events.some((e) => e.id.startsWith("coordination:"))
                    ? "Coordinating agents"
                    : quietFold(events)
                  : "Coordinating work"
            }
          >
            {events.length ? (
              <Activity project={project} events={events} messages={messages} />
            ) : null}
          </Disclosure>
        ),
      )}
    </View>
  );
}

function QuietUpdateRow({
  update,
  state,
  deck,
  project,
  reading,
}: {
  update: QuietUpdate;
  state: QuietThreadState;
  deck: ReturnType<typeof useQuietDeck>;
  project: EnvironmentProject;
  reading?: ((open: boolean) => void) | undefined;
}) {
  const reply = update.reply;
  if (reply)
    return (
      <View className="py-2">
        {progressBullets(reply.item.text).map((line) => (
          <View key={line} className="mb-1 flex-row gap-2">
            <Text className="text-[15px] leading-[21px] text-foreground-muted">•</Text>
            <Text selectable className="flex-1 text-[15px] leading-[21px]">
              {line}
            </Text>
          </View>
        ))}
        <View className="flex-row items-center gap-3">
          <Text className="text-[13px] text-foreground-muted">{timestamp(update.createdAt)}</Text>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`Reply to update ${reply.revision}`}
            hitSlop={8}
            onPress={() => deck.reply(reply)}
          >
            <Text className="text-[13px] text-foreground-muted">Reply</Text>
          </Pressable>
        </View>
      </View>
    );
  const decision = update.decisions.length
    ? (update.line.decision ?? update.decisions[0])
    : undefined;
  return (
    <Disclosure
      title={update.line.visibleText}
      line={update.line}
      reading={reading}
      answer={decision ? <Answer decision={decision} state={state} deck={deck} /> : null}
    >
      <Text className="text-[13px] text-foreground-muted">{timestamp(update.createdAt)}</Text>
      {update.decisions.length ? (
        <DecisionList decisions={update.decisions} deck={deck} projectId={project.id} />
      ) : update.detail ? (
        <Text selectable className="py-1 text-[15px] leading-[21px]">
          {update.detail}
        </Text>
      ) : null}
    </Disclosure>
  );
}

function DecisionList({
  decisions,
  deck,
  projectId,
}: {
  decisions: readonly QuietDecision[];
  deck: ReturnType<typeof useQuietDeck>;
  projectId: string;
}) {
  return decisions.map((decision, index) => {
    const card = cardForDecision(decision, deck.decisions);
    const pending = card && deck.sent.has(sentNeedsYouKey(card));
    const project =
      decision.projectId === projectId
        ? null
        : (decision.projectTitle ??
          card?.projectTitle ??
          deck.boards.find((board) => board.projectId === decision.projectId)?.projectTitle);
    return (
      <Pressable
        key={decision.id}
        accessibilityRole="button"
        disabled={Boolean(pending)}
        onPress={() => deck.open(decision, index + 1, decisions.length)}
        className="min-h-11 justify-center py-1"
      >
        <Text className="text-[17px] leading-[23px]">
          {index + 1}. {project ? project + " · " : ""}
          {decision.question}
          {pending ? " (submitted)" : ""}
        </Text>
      </Pressable>
    );
  });
}

function Activity({ project, events, messages }: ActivityProps) {
  const openThread = useOpenThread();
  const threads = useThreadShells();
  const sources = useMemo(
    () =>
      new Map<string, (typeof threads)[number]>(
        threads
          .filter(
            (thread) =>
              thread.environmentId === project.environmentId &&
              thread.projectId === project.id &&
              thread.id !== project.assistant?.coordinatorThreadId,
          )
          .map((thread) => [thread.id, thread]),
      ),
    [threads, project],
  );
  const byId = useMemo(
    () => new Map<string, string>(messages.map((m) => [m.id, m.text])),
    [messages],
  );
  return (
    <ScrollView nestedScrollEnabled style={{ maxHeight: 340 }}>
      {events.map((event) => {
        const source = event.threadId ? sources.get(event.threadId) : undefined;
        const messageId = event.messageId ?? (event.action === "Reported" ? event.id : undefined);
        const result = (messageId && byId.get(messageId)) || event.result;
        const label = quietActivityLabel(event, result);
        const activityIcon = event.id.startsWith("command:") ? "terminal" : "text.bubble";
        return result || source ? (
          <Disclosure activityIcon={activityIcon} key={event.id} title={label}>
            {result && (
              <Text selectable className="pl-6 font-mono text-[13px] text-foreground-muted">
                {result}
              </Text>
            )}
            {source && (
              <Pressable
                accessibilityRole="link"
                className="min-h-11 justify-center"
                onPress={() => openThread(source.environmentId, source.id)}
              >
                <Text>Open {source.title}</Text>
              </Pressable>
            )}
          </Disclosure>
        ) : (
          <View key={event.id} className="min-h-11 flex-row items-center gap-2">
            <SymbolView
              name={activityIcon}
              size={16}
              tintColorClassName="accent-foreground-muted"
            />
            <Text className="shrink text-[14px] text-foreground-muted">{label}</Text>
          </View>
        );
      })}
    </ScrollView>
  );
}
function AssistantItem({ item }: { item: QuietSummaryItem }) {
  return (
    <View className="flex-row items-center gap-2">
      {item.kind === "risk" || item.kind === "safety" ? (
        <AppGlyph name="shield" size={16} colorClassName="accent-danger-foreground" />
      ) : item.kind === "hold" || item.kind === "release-hold" ? (
        <AppGlyph name="pause" size={16} colorClassName="accent-foreground-muted" />
      ) : null}
      <Text selectable accessibilityLabel={quietItemLabel(item)} className="shrink text-[16px]">
        {quietVisibleItemLabel(item)}
      </Text>
    </View>
  );
}
function Revision({
  revision,
  assistant,
}: {
  readonly revision: QuietRevision;
  readonly assistant: boolean;
}) {
  return (
    <View>
      {revision.decisions.map((decision, index) => (
        <Text selectable key={decision.id}>
          {index + 1}. {decision.projectTitle ? decision.projectTitle + " · " : ""}
          {decision.question}
          {"\n"}
          {decision.recommendation}
          {decision.answer ? " (" + decision.answer + ")" : ""}
        </Text>
      ))}
      {revision.items.map((item) =>
        assistant ? (
          <AssistantItem key={item.id} item={item} />
        ) : (
          <Text selectable key={item.id} className="text-foreground-muted">
            {item.title && item.title !== item.text && (
              <Text className="font-t3-semibold">
                {item.title}
                {"\n"}
              </Text>
            )}
            {quietRevisionText(item)}
          </Text>
        ),
      )}
    </View>
  );
}

type Selection = {
  readonly decision: QuietDecision;
  readonly item: NeedsYouItem;
  readonly position: number;
  readonly total: number;
  readonly threadKey: string;
};

export function useQuietDeck(
  project: EnvironmentProject | null,
  threadKey: string,
  state: QuietThreadState | undefined,
) {
  const { decisions: allDecisions, boards } = useMobileStatusOverview(
    state && project ? project.environmentId : null,
  );
  const decisions = useMemo(
    () =>
      project && project.assistant?.scope !== "global"
        ? projectDecisions(allDecisions, project)
        : allDecisions,
    [project, allDecisions],
  );
  const actions = useNeedsYouActions();
  const sent = useSentNeedsYouKeys();
  const [selection, select] = useState<Selection | null>(null);
  const focused = state && selection?.threadKey === threadKey ? selection : null;
  const current = focused ? cardForDecision(focused.decision, decisions) : undefined;
  const changed =
    focused &&
    (!current ||
      current.environmentId !== focused.item.environmentId ||
      current.coordinatorThreadId !== focused.item.coordinatorThreadId ||
      !state?.decisions.some(
        (d) => d.id === focused.decision.id && d.version === focused.decision.version,
      ));
  // Memoized so the coordinator feed does not rebuild on every keystroke.
  // Every value read below is a dependency; select is a stable state setter.
  return useMemo(
    () => ({
      decisions,
      sent,
      boards,
      reply: (selection: PulseSelection) => {
        const owner = project?.assistant?.coordinatorThreadId;
        if (project && owner && threadKey === `${project.environmentId}:${owner}`) {
          setQuoteReply(threadKey, pulseReply(selection, owner));
        }
      },
      open: (decision: QuietDecision, position: number, total: number) => {
        const item = cardForDecision(decision, decisions);
        if (!item) {
          Alert.alert(
            "Question unavailable",
            "Check Status for the latest question before answering.",
          );
          return;
        }
        select({ threadKey, decision, item, position, total });
      },
      deck: focused ? (
        <DecisionDeck
          key={JSON.stringify([threadKey, focused.decision.id, focused.decision.version])}
          items={[changed ? focused.item : (current ?? focused.item)]}
          actions={actions}
          focused={{
            position: focused.position,
            total: focused.total,
            changed: Boolean(changed),
          }}
          onClose={() => select((current) => (current === focused ? null : current))}
        />
      ) : null,
    }),
    [decisions, sent, boards, actions, threadKey, focused, current, changed, project],
  );
}

function ActionRow({
  item,
  age,
  ownerAction,
  focusRef,
}: {
  item: QuietSummaryItem;
  age: string;
  ownerAction: (item: QuietSummaryItem) => (() => void) | undefined;
  focusRef?: Ref<View> | undefined;
}) {
  const [open, setOpen] = useState(false);
  const owner = open ? ownerAction(item) : undefined;
  const waiting = item.kind === "waiting";
  const title = item.projectTitle ?? "Project";
  const label = item.title ?? item.text;
  const meta = waiting ? item.waitingOn : age;
  const url = item.url;
  return (
    <View>
      <Pressable
        ref={focusRef}
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        onPress={() => setOpen(!open)}
        className="min-h-11 flex-row items-center gap-2.5 pr-2"
      >
        {!waiting && (
          <ProjectMark
            projectId={item.projectId}
            projectTitle={title}
            mark={item.projectMark}
            size={18}
          />
        )}
        <Text className="flex-1 text-[16px]" numberOfLines={open ? undefined : 1}>
          {!waiting && item.title ? title + " · " : ""}
          {label}
        </Text>
        {meta ? (
          <Text
            numberOfLines={open ? undefined : 1}
            className="max-w-[45%] text-right text-[14px] text-foreground-muted tabular-nums"
          >
            {meta}
          </Text>
        ) : null}
      </Pressable>
      {open ? (
        <View className={waiting ? "pb-2 pr-2" : "pl-7 pb-2 pr-2"}>
          <Text selectable className="text-[15px] text-foreground-muted">
            {title} · {timestamp(item.updatedAt)}
          </Text>
          {url && /^https?:\/\//i.test(url) ? (
            <Pressable
              accessibilityRole="link"
              className="min-h-11 justify-center"
              onPress={() =>
                void Linking.openURL(url).catch(() => Alert.alert("Could not open the link"))
              }
            >
              <Text className="underline">View details</Text>
            </Pressable>
          ) : null}
          {owner ? (
            <Pressable
              accessibilityRole="button"
              className="min-h-11 justify-center"
              onPress={owner}
            >
              <Text>Open {title}</Text>
            </Pressable>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

function WaitingProject({
  items,
  children,
}: {
  items: QuietRevision["items"];
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const project = items[0]!;
  const title = project.projectTitle ?? "Project";
  return (
    <>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${title}, ${items.length} waiting`}
        accessibilityState={{ expanded: open }}
        className="min-h-11 flex-row items-center gap-2.5 pr-2"
        onPress={() => setOpen(!open)}
      >
        <ProjectMark
          projectId={project.projectId}
          projectTitle={title}
          mark={project.projectMark}
          size={18}
        />
        <Text numberOfLines={1} className="shrink text-[16px]">
          {title}
        </Text>
        <SymbolView
          name={open ? "chevron.down" : "chevron.right"}
          size={13}
          tintColorClassName="accent-icon-subtle"
          type="monochrome"
          weight="semibold"
        />
        <Text className="ml-auto text-[13px] text-foreground-muted tabular-nums">
          {items.length}
        </Text>
      </Pressable>
      {open ? <View className="pl-7">{children}</View> : null}
    </>
  );
}

function AssistantSummary({
  reading,
  state,
  deck,
  children,
  historical,
  scrollCaretVisible,
}: Pick<Parameters<typeof QuietThreadSummary>[0], "state" | "deck" | "reading"> & {
  children: ReactNode;
  historical: boolean;
  scrollCaretVisible: boolean;
}) {
  const [all, setAll] = useState(false);
  const list = quietStopList(state, all);
  const projects = useProjects();
  const threads = useThreadShells();
  const openThread = useOpenThread();
  const now = useQuietClock(state.decisions, useMinuteNow());
  const firstNew = useRef<View>(null);
  useLayoutEffect(() => {
    const target = firstNew.current;
    if (all && target) {
      target.focus();
      AccessibilityInfo.sendAccessibilityEvent(target, "focus");
    }
  }, [all]);
  const ownerAction = (item: QuietSummaryItem) => {
    const project = quietOwner(item, projects);
    const coordinator = project?.assistant?.coordinatorThreadId;
    return project &&
      coordinator &&
      threads.some(
        (t) =>
          t.environmentId === project.environmentId &&
          t.projectId === project.id &&
          t.id === coordinator,
      )
      ? () => openThread(project.environmentId, coordinator)
      : undefined;
  };
  const actionRow = (item: QuietSummaryItem, index?: number) => {
    return (
      <ActionRow
        key={item.id}
        item={item}
        age={summaryAgeShort(item.since ?? item.updatedAt, now)}
        ownerAction={ownerAction}
        focusRef={index === 5 ? firstNew : undefined}
      />
    );
  };
  const line = quietLine(state, true, now);
  if (!line) return null;
  const lead = line.item;
  const renderItem = (item: QuietRevision["items"][number]) => {
    const owner = ownerAction(item);
    const url = item.url;
    return (
      <View key={item.id} className="py-1">
        {item === lead ? (
          <Text className="text-[13px] text-foreground-tertiary">{timestamp(item.updatedAt)}</Text>
        ) : (
          <AssistantItem item={item} />
        )}
        {owner ? (
          <Pressable accessibilityRole="button" className="min-h-11 justify-center" onPress={owner}>
            <Text>Open {item.projectTitle ?? "Project"}</Text>
          </Pressable>
        ) : null}
        {url && /^https?:\/\//i.test(url) ? (
          <Pressable
            accessibilityRole="link"
            className="min-h-11 justify-center"
            onPress={() =>
              void Linking.openURL(url).catch(() => Alert.alert("Could not open the link"))
            }
          >
            <Text className="underline">View details</Text>
          </Pressable>
        ) : null}
      </View>
    );
  };
  return (
    <Disclosure
      reading={reading}
      scrollCaretVisible={scrollCaretVisible}
      title={line.visibleText}
      line={line}
      answer={
        !historical && line.decision ? (
          <Answer decision={line.decision} state={state} deck={deck} />
        ) : null
      }
    >
      <ScrollView nestedScrollEnabled style={{ maxHeight: 320 }}>
        {!historical && (
          <>
            {list.stops.map(renderItem)}
            {list.need ? (
              <Text accessibilityRole="header" className="text-[14px] text-foreground-muted">
                Need you{" "}
                <Text className="text-[14px] text-foreground-tertiary tabular-nums">
                  {list.need}
                </Text>
              </Text>
            ) : null}
            {list.decisions.map((decision, index) => {
              const card = cardForDecision(decision, deck.decisions);
              const pending = Boolean(card && deck.sent.has(sentNeedsYouKey(card)));
              return (
                <Pressable
                  key={decision.id}
                  ref={index === 5 ? firstNew : undefined}
                  accessibilityRole="button"
                  accessibilityState={{ disabled: pending }}
                  disabled={pending}
                  className="min-h-11 flex-row items-center gap-2.5 pr-2 py-1"
                  onPress={() => deck.open(decision, index + 1, state.decisions.length)}
                >
                  <ProjectMark
                    projectId={decision.projectId}
                    projectTitle={decision.projectTitle ?? "Project"}
                    mark={decision.projectMark}
                    size={18}
                  />
                  <Text className="flex-1 text-[16px] leading-[22px]">
                    {index + 1}. {decision.projectTitle} · {decision.question}
                    {pending ? " (submitted)" : ""}
                  </Text>
                  <Text className="text-[14px] text-foreground-muted tabular-nums">
                    {summaryAgeShort(decision.openedAt, now)}
                  </Text>
                </Pressable>
              );
            })}
            {list.moves.map((item, i) => actionRow(item, list.decisions.length + i))}
            {list.remaining ? (
              <Pressable
                accessibilityRole="button"
                accessibilityState={{ expanded: all }}
                className="min-h-11 justify-center"
                onPress={() => setAll(!all)}
              >
                <Text>{all ? "Show less" : `Show ${list.remaining} more`}</Text>
              </Pressable>
            ) : null}
            {list.waiting ? (
              <Text accessibilityRole="header" className="text-[14px] text-foreground-muted">
                Waiting{" "}
                <Text className="text-[14px] text-foreground-tertiary tabular-nums">
                  {list.waiting}
                </Text>
              </Text>
            ) : null}
            {Array.from(list.groups, ([key, items]) => (
              <WaitingProject key={key} items={items}>
                {items.map((item) => actionRow(item))}
              </WaitingProject>
            ))}
            {list.updates.map(renderItem)}
          </>
        )}
        {children}
      </ScrollView>
    </Disclosure>
  );
}

export function QuietThreadSummary({
  reading,
  state: rawState,
  deck,
  messages,
  owner,
  scrollCaretVisible = false,
  conversing,
  history,
}: {
  readonly state: QuietThreadState;
  readonly deck: ReturnType<typeof useQuietDeck>;
  readonly messages: OrchestrationThread["messages"];
  readonly owner: EnvironmentProject;
  reading?: ((open: boolean) => void) | undefined;
  readonly conversing: boolean;
  history?: ReturnType<typeof quietMobileHistory> | undefined;
  readonly scrollCaretVisible?: boolean;
}) {
  const assistant = owner.assistant?.scope === "global";
  const state = useMemo(
    () => (assistant ? quietAssistantState(rawState) : rawState),
    [assistant, rawState],
  );
  const projectId = owner.id;
  const [all, setAll] = useState(false);
  const count = state.decisions.length;
  const now = useQuietClock(state.decisions, useMinuteNow());
  const [open, setOpen] = useState(false);
  useReading(open, reading);
  const [selected, select] = useState<number>();
  const versions = quietVersions(state);
  const snapshot = versions.find((v) => v.revision === selected) ?? state;
  const latest = snapshot === state;
  const index = versions.indexOf(snapshot);
  const line = quietLine(state, assistant, now);
  const singleOnLine = !!line?.decision && count === 1;
  const { decisionLimit, items, hidden } = visibleSummary(
    {
      ...state,
      items: quietSummary(state, line).items,
    },
    all,
    false,
  );
  const events = history?.tail.filter((e) => latest || e.at <= snapshot.updatedAt) ?? [];
  const start =
    state.activity.find((e) => e.action !== "Direct steer")?.at ?? versions[0]!.updatedAt;
  const compact = conversing || !!(history?.lastSend && history.lastSend >= start);
  const pager = versions.length > 1 && (
    <View className="flex-row items-center">
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="Earlier version"
        disabled={!index}
        onPress={() => select(versions[index - 1]?.revision)}
        className="size-11 items-center justify-center"
      >
        <SymbolView name="chevron.left" size={14} tintColorClassName="accent-foreground-muted" />
      </Pressable>
      <Text accessibilityLiveRegion="polite" className="text-[13px] text-foreground-muted">
        {timestamp(snapshot.updatedAt)} · {index + 1} of {versions.length}
      </Text>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="Later version"
        disabled={latest}
        onPress={() =>
          select(index + 2 === versions.length ? undefined : versions[index + 1]?.revision)
        }
        className="size-11 items-center justify-center"
      >
        <SymbolView name="chevron.right" size={14} tintColorClassName="accent-foreground-muted" />
      </Pressable>
    </View>
  );
  const hasUpdate = !!line || (!assistant && !!history?.tail.length);
  if (!hasUpdate) return null;
  return (
    <View className="px-4 pb-3">
      {assistant ? (
        <AssistantSummary
          reading={reading}
          scrollCaretVisible={scrollCaretVisible}
          state={state}
          deck={deck}
          historical={!latest}
        >
          {!latest && <Revision assistant revision={snapshot} />}
          {pager}
        </AssistantSummary>
      ) : (
        <>
          <View className="flex-row items-center gap-3">
            <View className="shrink">
              <Toggle
                scrollCaretVisible={scrollCaretVisible}
                activityIcon={line ? undefined : "agent-messages"}
                title={line?.visibleText ?? "Coordinated work"}
                line={line}
                open={open}
                toggle={() => {
                  setOpen(!open);
                  select(undefined);
                }}
              />
            </View>
            {latest && line?.decision ? (
              <Answer decision={line.decision} state={state} deck={deck} />
            ) : null}
          </View>
          {!latest ? (
            <Revision assistant={false} revision={quietSummary(snapshot, line)} />
          ) : (
            (!compact || open) && (
              <>
                {count && !singleOnLine ? (
                  <Text className="text-[13px] text-foreground-muted">
                    {count} {count === 1 ? "decision" : "decisions"} for you
                  </Text>
                ) : null}
                {state.decisions
                  .slice(0, singleOnLine ? 0 : decisionLimit)
                  .map((decision, index) => {
                    const card = cardForDecision(decision, deck.decisions);
                    const pending = card && deck.sent.has(sentNeedsYouKey(card));
                    const project =
                      decision.projectId === projectId
                        ? null
                        : (decision.projectTitle ??
                          card?.projectTitle ??
                          deck.boards.find((board) => board.projectId === decision.projectId)
                            ?.projectTitle);
                    return (
                      <Pressable
                        key={decision.id}
                        accessibilityRole="button"
                        disabled={Boolean(pending)}
                        onPress={() => deck.open(decision, index + 1, count)}
                        className="min-h-11 justify-center py-1"
                      >
                        <Text className="text-[17px] leading-[23px]">
                          {index + 1}. {project ? project + " · " : ""}
                          {decision.question}
                          {pending ? " (submitted)" : ""}
                        </Text>
                      </Pressable>
                    );
                  })}
                {items.map((item) => {
                  const project =
                    item.projectId === projectId
                      ? null
                      : (item.projectTitle ??
                        deck.boards.find((board) => board.projectId === item.projectId)
                          ?.projectTitle);
                  const url = item.url;
                  return (
                    <View key={item.id} className="py-1">
                      <Text selectable className="text-[17px] leading-[23px]">
                        {item.title && item.title !== item.text && item !== line?.item && (
                          <Text className="font-t3-semibold">
                            {item.title}
                            {"\n"}
                          </Text>
                        )}
                        {quietRevisionText(item, project ?? undefined)}
                      </Text>
                      {url && /^https?:\/\//i.test(url) ? (
                        <Pressable
                          accessibilityRole="link"
                          className="min-h-11 justify-center"
                          onPress={() =>
                            void Linking.openURL(url).catch(() =>
                              Alert.alert("Could not open the link"),
                            )
                          }
                        >
                          <Text className="underline">{url}</Text>
                        </Pressable>
                      ) : null}
                    </View>
                  );
                })}
                {hidden || all ? (
                  <Pressable
                    className="min-h-11 justify-center"
                    accessibilityRole="button"
                    accessibilityState={{ expanded: all }}
                    onPress={() => setAll(!all)}
                  >
                    <Text>{all ? "Show less" : `Show ${hidden} more`}</Text>
                  </Pressable>
                ) : null}
              </>
            )
          )}
          {open && pager}
          {open && !!events.length && (
            <Activity events={events} messages={messages} project={owner} />
          )}
        </>
      )}
    </View>
  );
}

function Answer({
  decision,
  state,
  deck,
}: {
  decision: QuietDecision;
  state: QuietThreadState;
  deck: ReturnType<typeof useQuietDeck>;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={"Answer " + decision.question}
      className="min-h-11 min-w-11 justify-center"
      onPress={() =>
        deck.open(decision, state.decisions.indexOf(decision) + 1, state.decisions.length)
      }
    >
      <Text className="font-t3-semibold text-[15px]">Answer</Text>
    </Pressable>
  );
}
