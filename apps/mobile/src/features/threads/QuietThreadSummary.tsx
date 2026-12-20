import { ProjectMark } from "../../components/ProjectMark";
import { SymbolView } from "../../components/AppSymbol";
import { summaryAgeShort } from "@t3tools/client-runtime/state/projectSummary";
import { useMinuteNow } from "../../lib/useMinuteNow";
import { useProjects, useThreadShells } from "../../state/entities";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { projectDecisions } from "../projects/projectPhoneChrome.logic";
import {
  quietRevisionText,
  quietHasStopHistory,
  quietOwner,
  quietItemLabel,
  quietVisibleItemLabel,
  quietStopList,
} from "@t3tools/contracts";
import type {
  OrchestrationThread,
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
import { cardForDecision, visibleSummary, loadedQuietActivity } from "./quietThread";

function timestamp(at: string) {
  return new Date(at).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

function Disclosure({
  title,
  children,
  risk = false,
}: {
  readonly title: string;
  readonly children: ReactNode;
  readonly risk?: boolean;
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        className="min-h-11 flex-row items-center gap-2"
        accessibilityLabel={risk ? "Risk · " + title : title}
        onPress={() => setOpen(!open)}
      >
        {risk ? (
          <SymbolView
            name="exclamationmark.triangle"
            size={16}
            tintColorClassName="accent-foreground-muted"
          />
        ) : null}
        <Text className="shrink text-[15px] text-foreground-muted">
          {title} {open ? "⌃" : "⌄"}
        </Text>
      </Pressable>
      {open ? children : null}
    </>
  );
}

function Activity({
  project,
  state,
  messages,
}: {
  readonly project: EnvironmentProject;
  readonly state: QuietThreadState;
  readonly messages: OrchestrationThread["messages"];
}) {
  const [limit, setLimit] = useState(12);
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
  const details = useMemo(() => {
    const byId = new Map<string, string>();
    const byTurn = new Map<string, string[]>();
    for (const message of messages) {
      byId.set(message.id, message.text);
      if (message.role === "assistant" && message.turnId) {
        const parts = byTurn.get(message.turnId) ?? [];
        parts.push(message.text);
        byTurn.set(message.turnId, parts);
      }
    }
    return { byId, byTurn, activity: loadedQuietActivity(state, messages) };
  }, [messages, state]);
  return (
    <View className="gap-3 pl-3">
      {details.activity.slice(-limit).map((event) => {
        const source = event.threadId ? sources.get(event.threadId) : undefined;
        const body = event.messageId
          ? details.byId.get(event.messageId)
          : event.turnId
            ? details.byTurn.get(event.turnId)?.join("\n")
            : undefined;
        return (
          <View key={event.id}>
            <Text className="text-[14px] text-foreground-muted">
              {timestamp(event.at)} · {event.source}
            </Text>
            <Text selectable>
              {event.action}
              {event.result ? "\n" + event.result : ""}
            </Text>
            {body && body !== event.result && body !== event.action ? (
              <Disclosure title="Details">
                <Text selectable>{body}</Text>
              </Disclosure>
            ) : null}
            {source ? (
              <Pressable
                accessibilityRole="link"
                className="min-h-11 justify-center"
                onPress={() => openThread(source.environmentId, source.id)}
              >
                <Text className="underline">Open {source.title}</Text>
              </Pressable>
            ) : null}
          </View>
        );
      })}
      {details.activity.length > limit ? (
        <Pressable
          accessibilityRole="button"
          className="min-h-11 justify-center"
          onPress={() => setLimit(limit + 24)}
        >
          <Text>Earlier activity</Text>
        </Pressable>
      ) : null}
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
    <Disclosure title={`Revision ${revision.revision} · ${timestamp(revision.updatedAt)}`}>
      {revision.decisions.map((decision, index) => (
        <Text selectable key={decision.id}>
          {index + 1}. {decision.projectTitle ? decision.projectTitle + " · " : ""}
          {decision.question}
          {"\n"}
          {decision.recommendation}
          {decision.answer ? " (" + decision.answer + ")" : ""}
        </Text>
      ))}
      {revision.items.map((item) => (
        <Text selectable key={item.id}>
          {assistant
            ? quietRevisionText(
                { kind: item.kind, text: item.title ?? item.text },
                item.projectTitle,
              )
            : quietRevisionText(item)}
        </Text>
      ))}
    </Disclosure>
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
  return {
    decisions,
    sent,
    boards,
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
        focused={{ position: focused.position, total: focused.total, changed: Boolean(changed) }}
        onClose={() => select((current) => (current === focused ? null : current))}
      />
    ) : null,
  };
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
  state,
  deck,
  children,
}: Pick<Parameters<typeof QuietThreadSummary>[0], "state" | "deck"> & { children: ReactNode }) {
  const [all, setAll] = useState(false);
  const list = quietStopList(state, all);
  const projects = useProjects();
  const threads = useThreadShells();
  const openThread = useOpenThread();
  const now = useMinuteNow();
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
  const lead = list.stops[0];
  const renderItem = (item: QuietRevision["items"][number]) => {
    const owner = item === lead ? ownerAction(item) : undefined;
    const url = item.url;
    return (
      <View key={item.id} className="py-1">
        {item === lead ? (
          <Text className="text-[13px] text-foreground-tertiary">
            {item.kind === "risk" ? "Risk · " : ""}
            {timestamp(item.updatedAt)}
          </Text>
        ) : (
          <View className="flex-row items-center gap-2">
            {item.kind === "risk" ? (
              <SymbolView
                name="exclamationmark.triangle"
                size={16}
                tintColorClassName="accent-foreground-muted"
              />
            ) : null}
            <Text
              selectable
              accessibilityLabel={quietItemLabel(item)}
              className="shrink text-[16px]"
            >
              {quietVisibleItemLabel(item)}
            </Text>
          </View>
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
    <Disclosure title={list.line} risk={lead?.kind === "risk"}>
      <ScrollView nestedScrollEnabled style={{ maxHeight: 320 }}>
        {list.stops.map(renderItem)}
        {list.need ? (
          <Text accessibilityRole="header" className="text-[14px] text-foreground-muted">
            Need you{" "}
            <Text className="text-[14px] text-foreground-tertiary tabular-nums">{list.need}</Text>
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
        {children}
      </ScrollView>
    </Disclosure>
  );
}

export function QuietThreadSummary({
  state,
  deck,
  messages,
  owner,
  draftRevision,
  conversing,
}: {
  readonly state: QuietThreadState;
  readonly deck: ReturnType<typeof useQuietDeck>;
  readonly messages: OrchestrationThread["messages"];
  readonly owner: EnvironmentProject;
  readonly conversing: boolean;
  readonly draftRevision: number | undefined;
}) {
  const assistant = owner.assistant?.scope === "global";
  const projectId = owner.id;
  const [all, setAll] = useState(false);
  const count = state.decisions.length;
  const total = count + state.items.length;
  const { decisionLimit, items, hidden } = visibleSummary(state, all, conversing);
  const hasActivity =
    state.activeCount > 0 ||
    state.activity.length > 0 ||
    messages.some(
      (message) =>
        message.quiet ||
        (message.source?.kind === "agent" &&
          message.source.quietOrigin &&
          !message.source.scheduleId),
    );
  if (!hasActivity && !total && !state.history.length) return null;
  const historyControls = (
    <>
      {state.history.length ? (
        <Disclosure title="Revision history">
          {state.history.map((revision) => (
            <Revision key={revision.revision} revision={revision} assistant={assistant} />
          ))}
        </Disclosure>
      ) : null}
    </>
  );
  const silent = assistant && !quietStopList(state).line;
  if (
    silent &&
    !quietHasStopHistory(state) &&
    (draftRevision === undefined || draftRevision === state.revision)
  )
    return null;
  return (
    <View className="px-4 pb-3">
      {!assistant && hasActivity ? (
        <Disclosure
          title={state.activeCount ? `Coordinating work · ${state.activeCount} active` : "Activity"}
        >
          <Activity project={owner} state={state} messages={messages} />
        </Disclosure>
      ) : null}
      {draftRevision !== undefined && draftRevision !== state.revision ? (
        <Text accessibilityLiveRegion="polite" className="text-[15px] text-foreground-muted">
          Your draft refers to revision {draftRevision}. Check revision history for the original
          order.
        </Text>
      ) : null}
      {silent ? (
        historyControls
      ) : assistant ? (
        <AssistantSummary state={state} deck={deck}>
          {historyControls}
        </AssistantSummary>
      ) : (
        <>
          {count ? (
            <Text className="font-t3-semibold text-[17px]">
              {count} {count === 1 ? "decision" : "decisions"} for you
            </Text>
          ) : null}
          {state.decisions.slice(0, decisionLimit).map((decision, index) => {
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
                  deck.boards.find((board) => board.projectId === item.projectId)?.projectTitle);
            const url = item.url;
            return (
              <View key={item.id} className="py-1">
                <Text selectable className="text-[17px] leading-[23px]">
                  {quietRevisionText(item, project ?? undefined)}
                </Text>
                {url && /^https?:\/\//i.test(url) ? (
                  <Pressable
                    accessibilityRole="link"
                    className="min-h-11 justify-center"
                    onPress={() =>
                      void Linking.openURL(url).catch(() => Alert.alert("Could not open the link"))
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
              <Text>{all ? "Show less" : conversing ? "Update ready" : `Show ${hidden} more`}</Text>
            </Pressable>
          ) : null}
          {total || state.history.length ? (
            <Text accessibilityLiveRegion="polite" className="text-[14px] text-foreground-muted">
              Updated {timestamp(state.updatedAt)} · Revision {state.revision}
            </Text>
          ) : null}
        </>
      )}
      {!assistant && historyControls}
    </View>
  );
}
