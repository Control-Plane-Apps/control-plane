import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import {
  groupSummaryWaiting,
  SUMMARY_SECTION_LIMIT,
  SUMMARY_WORK_GROUP_LABEL,
  summaryAgeLong,
  summaryAgeShort,
  summaryAgents,
  summaryAllWork,
  summaryAsksForUpdate,
  summaryItemAgents,
  summaryNeedsYou,
  summaryPullRequests,
  summaryWaitingGroupPage,
  summaryWorking,
  type SummaryPage,
} from "@t3tools/client-runtime/state/projectSummary";
import {
  EnvironmentId,
  statusKindOf,
  statusKindSince,
  type ProjectStatus,
  type ThreadId,
} from "@t3tools/contracts";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { Linking, ScrollView, View } from "react-native";

import { AppGlyph } from "../../components/AppSymbolGlyph";
import { AppText as Text } from "../../components/AppText";
import { ProjectMark } from "../../components/ProjectMark";
import { useMinuteNow } from "../../lib/useMinuteNow";
import { useThreadShells } from "../../state/entities";
import { pendingDecisionCount, projectDecisions } from "../projects/projectPhoneChrome.logic";
import { MakeDecisions, MakeDecisionsButton } from "../assistant/MakeDecisions";
import { sentNeedsYouKey, useMobileStatusOverview } from "../assistant/useMobileNeedsYou";
import { useNeedsYouActions, useSentNeedsYouKeys } from "../assistant/useNeedsYouActions";
import { UndoBanner, useUndoNotice } from "../tasks/taskUi";
import {
  ASK_FOR_UPDATE_PROMPT,
  statusReplyTagFor,
  type StatusReplyTag,
} from "./projectStatus.logic";
import { ChatPill, WorkingDot } from "./statusUi";
import {
  RowTitle,
  RowTrailing,
  SummaryRow,
  SummarySection,
  ViewAllRow,
  WorkingRowTitle,
} from "./summaryRows";
import { YourMoveActions } from "./YourMoveActions";

// Fork-owned. A Project's Summary on the phone (design Phone-Status-Simple)
// and what each row opens (Open-Phone-*): that one item, the items waiting on
// one thing, all work, or the agents. Sections with nothing in them are left
// out with their heading. The screen's header owns the way back.

const AGENT_MARKS = 4;

export interface ProjectSummaryPhoneProps {
  readonly project: EnvironmentProject;
  /** The open page, or null for the Summary itself. */
  readonly page: SummaryPage | null;
  readonly onOpen: (page: SummaryPage | null) => void;
  /** Opens the coordinator composer tagged with this item. */
  readonly onDecide?: ((id: ThreadId) => void) | undefined;
  readonly onReply: (tag: StatusReplyTag, draft?: string) => void;
  readonly onOpenThread: (threadId: ThreadId) => void;
}

export function ProjectSummaryPhone(props: ProjectSummaryPhoneProps) {
  const { project, page, onOpen } = props;
  const now = useMinuteNow();
  const undo = useUndoNotice();
  const statuses = project.assistant?.statuses ?? [];
  const coordinatorThreadId = project.assistant?.coordinatorThreadId ?? null;
  const allThreads = useThreadShells();
  const threads = useMemo(
    () =>
      allThreads.filter(
        (thread) =>
          thread.environmentId === project.environmentId && thread.projectId === project.id,
      ),
    [allThreads, project.environmentId, project.id],
  );
  const missing =
    page === null
      ? false
      : page.kind === "item"
        ? !statuses.some((status) => status.id === page.statusId)
        : page.kind === "group"
          ? !groupSummaryWaiting(statuses).some((group) => group.label === page.label)
          : false;
  useEffect(() => {
    if (missing) onOpen(null);
  }, [missing, onOpen]);

  let body: ReactNode;
  if (page === null || missing) {
    body = (
      <SummaryHome
        project={project}
        statuses={statuses}
        threads={threads}
        coordinatorThreadId={coordinatorThreadId}
        onDecide={props.onDecide}
        onOpen={onOpen}
      />
    );
  } else if (page.kind === "item") {
    const status = statuses.find((candidate) => candidate.id === page.statusId)!;
    body = (
      <ItemPage
        project={project}
        status={status}
        threads={threads}
        now={now}
        onReply={props.onReply}
        onOpenThread={props.onOpenThread}
        onDone={undo.show}
      />
    );
  } else if (page.kind === "group") {
    const group = groupSummaryWaiting(statuses).find((item) => item.label === page.label);
    const ids = new Set(group?.statusIds ?? []);
    body = (
      <View className="gap-1">
        <Text className="pb-2 text-[22px] leading-[28px] font-t3-semibold text-foreground">
          {page.label}
        </Text>
        {statuses
          .filter((status) => ids.has(status.id))
          .map((status) => (
            <SummaryRow
              key={status.id}
              label={status.title}
              onPress={() => onOpen({ kind: "item", statusId: status.id, fromGroup: page.label })}
            >
              <RowTitle>{status.title}</RowTitle>
              <RowTrailing>{summaryAgeShort(statusKindSince(status), now)}</RowTrailing>
            </SummaryRow>
          ))}
      </View>
    );
  } else if (page.kind === "all") {
    body = (
      <AllWorkPage
        statuses={statuses}
        now={now}
        onOpenItem={(statusId) => onOpen({ kind: "item", statusId })}
      />
    );
  } else {
    body = (
      <AgentsPage
        threads={threads}
        coordinatorThreadId={coordinatorThreadId}
        now={now}
        onOpenThread={props.onOpenThread}
      />
    );
  }

  return (
    <View className="flex-1">
      <ScrollView
        contentInsetAdjustmentBehavior="never"
        contentContainerStyle={{
          paddingHorizontal: 22,
          paddingTop: 12,
          paddingBottom: 96,
          gap: 20,
        }}
      >
        {body}
      </ScrollView>
      <UndoBanner notice={undo.notice} onDismiss={undo.dismiss} />
    </View>
  );
}

function SummaryHome(props: {
  readonly onDecide: ProjectSummaryPhoneProps["onDecide"];
  readonly project: EnvironmentProject;
  readonly statuses: ReadonlyArray<ProjectStatus>;
  readonly threads: ReturnType<typeof useThreadShells>;
  readonly coordinatorThreadId: string | null;
  readonly onOpen: (page: SummaryPage) => void;
}) {
  const { project, statuses, threads, onOpen } = props;
  const sent = useSentNeedsYouKeys();
  const coordinator = project.assistant?.coordinatorThreadId;
  const overview = useMobileStatusOverview(project.environmentId);
  const actions = useNeedsYouActions();
  const needsYou = useMemo(() => summaryNeedsYou(statuses), [statuses]);
  const working = useMemo(() => summaryWorking(statuses), [statuses]);
  const waiting = useMemo(() => groupSummaryWaiting(statuses), [statuses]);
  const agents = useMemo(
    () => summaryAgents(threads, props.coordinatorThreadId),
    [props.coordinatorThreadId, threads],
  );
  const pullRequests = useMemo(() => summaryPullRequests(threads), [threads]);
  const active = pullRequests.filter((pullRequest) => pullRequest.active);
  const [allPullRequests, setAllPullRequests] = useState(false);
  const waitingTotal = waiting.reduce((total, group) => total + group.count, 0);
  const lastWork =
    waiting.length > 0
      ? "waiting"
      : working.length > 0
        ? "working"
        : needsYou.length > 0
          ? "needs-you"
          : null;
  const viewAll = <ViewAllRow onPress={() => onOpen({ kind: "all" })} />;
  const shownPullRequests = allPullRequests ? pullRequests : active.slice(0, SUMMARY_SECTION_LIMIT);
  const marks = (list: ReadonlyArray<{ readonly id: string; readonly title: string }>) => (
    <View className="flex-row gap-[5px]">
      {list.slice(0, AGENT_MARKS).map((thread) => (
        <ProjectMark key={thread.id} projectId={thread.id} projectTitle={thread.title} size={22} />
      ))}
    </View>
  );
  const agentLine = (
    list: ReadonlyArray<{ readonly id: string; readonly title: string }>,
    label: string,
    tone: "working" | "muted",
  ) => (
    <SummaryRow label={label} onPress={() => onOpen({ kind: "agents" })}>
      {marks(list)}
      <Text
        className={
          tone === "working"
            ? "text-[17px] leading-[20px] text-foreground"
            : "text-[17px] leading-[20px] text-foreground-secondary"
        }
      >
        {label}
      </Text>
      {tone === "working" ? <WorkingDot /> : null}
    </SummaryRow>
  );

  return (
    <>
      {props.onDecide ? (
        coordinator ? (
          <MakeDecisionsButton
            count={pendingDecisionCount(
              projectDecisions(overview.decisions, project),
              sent,
              sentNeedsYouKey,
            )}
            expanded={false}
            onPress={() => props.onDecide?.(coordinator)}
          />
        ) : null
      ) : (
        <MakeDecisions items={overview.decisions} actions={actions} />
      )}
      {needsYou.length > 0 ? (
        <SummarySection label="Needs you" count={needsYou.length}>
          {needsYou.map((status) => (
            <SummaryRow
              key={status.id}
              label={status.title}
              onPress={() => onOpen({ kind: "item", statusId: status.id })}
            >
              <RowTitle>{status.title}</RowTitle>
            </SummaryRow>
          ))}
          {lastWork === "needs-you" ? viewAll : null}
        </SummarySection>
      ) : null}
      {working.length > 0 ? (
        <SummarySection label="Working" count={working.length}>
          {working.slice(0, SUMMARY_SECTION_LIMIT).map((status) => (
            <SummaryRow
              key={status.id}
              label={`${status.title}, working`}
              onPress={() => onOpen({ kind: "item", statusId: status.id })}
            >
              <WorkingRowTitle>{status.title}</WorkingRowTitle>
            </SummaryRow>
          ))}
          {lastWork === "working" ? viewAll : null}
        </SummarySection>
      ) : null}
      {waiting.length > 0 ? (
        <SummarySection label="Waiting on" count={waitingTotal}>
          {waiting.slice(0, SUMMARY_SECTION_LIMIT).map((group) => (
            <SummaryRow
              key={group.label}
              label={`${group.label}, ${group.count}`}
              onPress={() => onOpen(summaryWaitingGroupPage(group))}
            >
              <RowTitle>{group.label}</RowTitle>
              <RowTrailing>{String(group.count)}</RowTrailing>
            </SummaryRow>
          ))}
          {lastWork === "waiting" ? viewAll : null}
        </SummarySection>
      ) : null}
      {agents.working.length + agents.failed.length + agents.finished.length > 0 ? (
        <SummarySection label="Agents">
          {agents.working.length > 0
            ? agentLine(agents.working, `${agents.working.length} working`, "working")
            : null}
          {agents.failed.length > 0
            ? agentLine(agents.failed, `${agents.failed.length} failed`, "muted")
            : null}
          {agents.finished.length > 0
            ? agentLine(agents.finished, `${agents.finished.length} finished`, "muted")
            : null}
        </SummarySection>
      ) : null}
      {active.length > 0 ? (
        <SummarySection label="Pull requests" count={active.length}>
          {shownPullRequests.map((pullRequest) => (
            <SummaryRow
              key={pullRequest.key}
              label={`${pullRequest.title}, ${pullRequest.label}`}
              onPress={() => void Linking.openURL(pullRequest.url)}
            >
              <AppGlyph
                name="pull-request"
                size={18}
                colorClassName="accent-foreground-secondary"
              />
              <RowTitle>{pullRequest.title}</RowTitle>
              <RowTrailing>{pullRequest.label}</RowTrailing>
            </SummaryRow>
          ))}
          {pullRequests.length > shownPullRequests.length ? (
            <ViewAllRow onPress={() => setAllPullRequests(true)} />
          ) : null}
        </SummarySection>
      ) : null}
    </>
  );
}

function ItemPage(props: {
  readonly project: EnvironmentProject;
  readonly status: ProjectStatus;
  readonly threads: ReturnType<typeof useThreadShells>;
  readonly now: number;
  readonly onReply: (tag: StatusReplyTag, draft?: string) => void;
  readonly onOpenThread: (threadId: ThreadId) => void;
  readonly onDone: Parameters<typeof YourMoveActions>[0]["onDone"];
}) {
  const { project, status, now } = props;
  const kind = statusKindOf(status);
  const threadsById = useMemo(
    () => new Map(props.threads.map((thread) => [String(thread.id), thread])),
    [props.threads],
  );
  const agents = summaryItemAgents(status.agents, threadsById);
  const pullRequests = summaryPullRequests(agents.map((agent) => agent.thread));
  const pullRequest = pullRequests.find((candidate) => candidate.active) ?? pullRequests[0];
  const heading = (
    <View>
      <Text className="text-[22px] leading-[28px] font-t3-semibold text-foreground">
        {status.title}
      </Text>
      <Text className="mt-2 text-[17px] leading-[25px] text-foreground">
        {kind === "your-move" ? (status.action ?? status.summary) : status.summary}
      </Text>
    </View>
  );
  if (kind === "your-move") {
    return (
      <>
        {heading}
        <YourMoveActions
          environmentId={EnvironmentId.make(project.environmentId)}
          projectId={project.id}
          coordinatorThreadId={project.assistant?.coordinatorThreadId}
          status={status}
          onDone={props.onDone}
        />
      </>
    );
  }
  const asksForUpdate = summaryAsksForUpdate(status, now);
  return (
    <>
      {heading}
      {agents.length > 0 ? (
        <SummarySection label="Agents">
          {agents.map(({ thread, working, since }) => (
            <SummaryRow
              key={thread.id}
              label={thread.title}
              onPress={() => props.onOpenThread(thread.id)}
            >
              <ProjectMark projectId={thread.id} projectTitle={thread.title} size={20} />
              {working ? (
                <WorkingRowTitle>{thread.title}</WorkingRowTitle>
              ) : (
                <RowTitle>{thread.title}</RowTitle>
              )}
              <RowTrailing>{working ? summaryAgeShort(since, now) : "Done"}</RowTrailing>
            </SummaryRow>
          ))}
        </SummarySection>
      ) : null}
      {pullRequest !== undefined ? (
        <SummarySection label="Pull request">
          <SummaryRow
            label={`${pullRequest.title}, ${pullRequest.label}`}
            onPress={() => void Linking.openURL(pullRequest.url)}
          >
            <AppGlyph name="pull-request" size={18} colorClassName="accent-foreground-secondary" />
            <RowTitle>{`#${pullRequest.number} ${pullRequest.title}`}</RowTitle>
            <RowTrailing>{pullRequest.label}</RowTrailing>
          </SummaryRow>
        </SummarySection>
      ) : null}
      {kind === "waiting" && status.waitingOn ? (
        <SummarySection label="Waiting on">
          <SummaryRow label={status.waitingOn}>
            <RowTitle>{status.waitingOn}</RowTitle>
            <RowTrailing>{summaryAgeLong(statusKindSince(status), now)}</RowTrailing>
          </SummaryRow>
        </SummarySection>
      ) : null}
      <View className="flex-row">
        <ChatPill
          tone="soft"
          label={asksForUpdate ? "Ask for an update" : "Ask about this"}
          onPress={() =>
            asksForUpdate
              ? props.onReply(statusReplyTagFor(status, "header"), ASK_FOR_UPDATE_PROMPT)
              : props.onReply(statusReplyTagFor(status, "ask"))
          }
        />
      </View>
    </>
  );
}

function AllWorkPage(props: {
  readonly statuses: ReadonlyArray<ProjectStatus>;
  readonly now: number;
  readonly onOpenItem: (statusId: string) => void;
}) {
  const groups = useMemo(() => summaryAllWork(props.statuses), [props.statuses]);
  const [allFinished, setAllFinished] = useState(false);
  return (
    <>
      {groups.map(({ group, statuses }) => {
        const shown =
          group === "finished" && !allFinished
            ? statuses.slice(0, SUMMARY_SECTION_LIMIT)
            : statuses;
        return (
          <SummarySection
            key={group}
            label={SUMMARY_WORK_GROUP_LABEL[group]}
            count={statuses.length}
          >
            {shown.map((status) => (
              <SummaryRow
                key={status.id}
                label={status.title}
                onPress={() => props.onOpenItem(status.id)}
              >
                {group === "working" ? (
                  <WorkingRowTitle>{status.title}</WorkingRowTitle>
                ) : (
                  <RowTitle>{status.title}</RowTitle>
                )}
                {group === "queued" ? null : (
                  <RowTrailing>{summaryAgeShort(statusKindSince(status), props.now)}</RowTrailing>
                )}
              </SummaryRow>
            ))}
            {shown.length < statuses.length ? (
              <ViewAllRow onPress={() => setAllFinished(true)} />
            ) : null}
          </SummarySection>
        );
      })}
    </>
  );
}

function AgentsPage(props: {
  readonly threads: ReturnType<typeof useThreadShells>;
  readonly coordinatorThreadId: string | null;
  readonly now: number;
  readonly onOpenThread: (threadId: ThreadId) => void;
}) {
  const agents = useMemo(
    () => summaryAgents(props.threads, props.coordinatorThreadId),
    [props.coordinatorThreadId, props.threads],
  );
  const sections = [
    { label: "Working", threads: agents.working, working: true },
    { label: "Failed", threads: agents.failed, working: false },
    { label: "Finished", threads: agents.finished, working: false },
  ].filter((section) => section.threads.length > 0);
  return (
    <>
      {sections.map((section) => (
        <SummarySection key={section.label} label={section.label} count={section.threads.length}>
          {section.threads.map((thread) => {
            const turn = thread.latestTurn;
            const since = section.working
              ? (turn?.startedAt ?? turn?.requestedAt ?? null)
              : (turn?.completedAt ?? null);
            return (
              <SummaryRow
                key={thread.id}
                label={thread.title}
                onPress={() => props.onOpenThread(thread.id)}
              >
                <ProjectMark projectId={thread.id} projectTitle={thread.title} size={20} />
                {section.working ? (
                  <WorkingRowTitle>{thread.title}</WorkingRowTitle>
                ) : (
                  <RowTitle>{thread.title}</RowTitle>
                )}
                <RowTrailing>{summaryAgeShort(since, props.now)}</RowTrailing>
              </SummaryRow>
            );
          })}
        </SummarySection>
      ))}
    </>
  );
}
