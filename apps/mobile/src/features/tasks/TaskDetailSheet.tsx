import { StackActions, useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { selectTaskProjectOptions } from "@cp/client-runtime/state/assistants";
import type { EnvironmentProject } from "@cp/client-runtime/state/shell";
import {
  formatTaskHome,
  formatTaskRecurrence,
  formatTaskTime,
  resolveTaskAssignedProject,
  taskAgentState,
  type TaskAgentState,
  type TaskLifecycleProject,
} from "@cp/client-runtime/state/projects";
import {
  findGlobalAssistantProject,
  projectSourceLabel,
  recommendationReplyText,
  TASK_NOTES_MAX,
  TASK_TITLE_MAX,
  type ProjectStatus,
  type Task,
  type ThreadId,
} from "@cp/contracts";
import { useMemo, useState } from "react";
import { Platform, Pressable, ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { SymbolView } from "../../components/AppSymbol";
import { AppText as Text, AppTextInput } from "../../components/AppText";
import { ControlPillMenu } from "../../components/ControlPill";
import { showPillNotice } from "../../components/PillNotice";
import { useThreadShells } from "../../state/entities";
import { useAdaptiveWorkspaceLayout } from "../layout/AdaptiveWorkspaceLayout";
import { SettingsRow } from "../settings/components/SettingsRow";
import { SettingsSection } from "../settings/components/SettingsSection";
import { PillButton } from "../status/ProjectStatusPanel";
import { recommendationButtonLabel, statusReplyTagFor } from "../status/projectStatus.logic";
import { prepareStatusReply } from "../status/ProjectStatusRouteScreen";
import { sendThreadMessage } from "../status/statusReplyStore";
import { HeaderCircleButton } from "../status/statusUi";
import { AssistantMark } from "../assistant/AssistantMark";
import { AskAssistantComposer } from "./AskAssistantComposer";
import { assistantChip, handoffChipLabel } from "./assistantHandoff";
import { LifecycleLine, type PlanTaskRowContext } from "./PlanTaskRow";
import { REMINDER_TIMES, repeatMenuActions, repeatMenuChoice } from "./taskMenus";
import { useHandToAssistant } from "./taskHandoff";
import { BARE_INPUT_STYLE, symbol, TaskCheckbox, useTaskPalette } from "./taskUi";
import { useAskAssistant } from "./useAskAssistant";
import { useMobileTaskStore, useTaskToday, type TaskActions } from "./useMobileTasks";

// Fork-owned. Tasks-Open: a tap on a task row opens it here as a sheet, in
// place of the row growing. The title and notes edit in place; When, Remind,
// Repeat and Project sit in one card; More holds cancel, unlink and delete.

type TaskDetailParams = { readonly taskId: string };

export function TaskDetailSheet({ route }: StaticScreenProps<TaskDetailParams>) {
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const today = useTaskToday();
  const { tasks, projects, actions } = useMobileTaskStore();
  const threads = useThreadShells();
  const handToAssistant = useHandToAssistant();
  const askAssistant = useAskAssistant();
  // Ask-Phone-Task-Type: the composer over this sheet, the task tagged.
  const [asking, setAsking] = useState(false);
  const { usesSplitView } = useAdaptiveWorkspaceLayout().layout;
  const task = tasks.find((candidate) => candidate.id === route.params.taskId);

  const context: PlanTaskRowContext = useMemo(() => {
    const close = () => {
      if (navigation.canGoBack()) navigation.goBack();
    };
    const openThread = (project: EnvironmentProject, threadId: ThreadId) => {
      close();
      const params = { environmentId: String(project.environmentId), threadId: String(threadId) };
      if (usesSplitView) navigation.navigate("Thread", params);
      else navigation.dispatch(StackActions.push("Thread", params));
    };
    const openStatus = (project: EnvironmentProject, status: ProjectStatus) => {
      close();
      navigation.navigate("ProjectStatus", {
        statusId: status.id,
        openedAt: status.decision?.openedAt,
        environmentId: String(project.environmentId),
        projectId: String(project.id),
      });
    };
    return {
      today,
      actions,
      projects,
      onComplete: (completing: Task) => {
        close();
        void actions.setCompleted(completing, true).then((ok) => {
          if (ok) {
            showPillNotice(
              `Completed ${completing.title}`,
              () => void actions.setCompleted(completing, false),
            );
          }
        });
      },
      onMove: (moving: Task, mode?: "schedule") => {
        close();
        navigation.navigate("TaskMove", { taskIds: moving.id, ...(mode ? { mode } : {}) });
      },
      // Select mode lives on the list; the sheet has nothing to select.
      onEnterSelect: () => undefined,
      onHandToAssistant: (handing: Task) => void handToAssistant([handing]),
      onOpenStatus: openStatus,
      onAnswerStatus: (project: EnvironmentProject, status: ProjectStatus) => {
        const coordinatorId = project.assistant?.coordinatorThreadId;
        if (coordinatorId === undefined || status.decision === undefined) return;
        void sendThreadMessage({
          environmentId: project.environmentId,
          threadId: coordinatorId,
          text: recommendationReplyText(status, status.decision),
        });
      },
      onReplyStatus: (project: EnvironmentProject, status: ProjectStatus) => {
        const threadId = prepareStatusReply(project, statusReplyTagFor(status, "answer"));
        if (threadId !== null) openThread(project, threadId);
      },
      onOpenThread: openThread,
    };
  }, [actions, handToAssistant, navigation, projects, today, usesSplitView]);

  const close = () => {
    if (navigation.canGoBack()) navigation.goBack();
  };

  return (
    <View collapsable={false} className="flex-1 bg-settings-page">
      {task === undefined ? (
        <View className="flex-1 items-center justify-center px-6">
          <Text className="text-center text-[17px] text-foreground-muted">
            This task is no longer here.
          </Text>
        </View>
      ) : (
        <ScrollView
          keyboardShouldPersistTaps="handled"
          keyboardDismissMode="on-drag"
          automaticallyAdjustKeyboardInsets={Platform.OS === "ios"}
          contentContainerStyle={{
            paddingTop: 76,
            paddingHorizontal: 16,
            paddingBottom: Math.max(insets.bottom, 18) + 18,
            gap: 22,
          }}
        >
          <TaskDetailBody
            task={task}
            state={taskAgentState(task, threads, projects as ReadonlyArray<TaskLifecycleProject>)}
            context={context}
            onAsk={() => setAsking(true)}
          />
        </ScrollView>
      )}
      <View
        pointerEvents="box-none"
        className="absolute left-4 right-4 top-4 flex-row items-center justify-between"
      >
        {task !== undefined ? <MoreMenu task={task} actions={actions} onClose={close} /> : <View />}
        <HeaderCircleButton label="Close" icon={symbol("xmark", "close")} onPress={close} />
      </View>
      {asking && task !== undefined ? (
        <AskAssistantComposer
          task={{ taskId: task.id, title: task.title }}
          onClose={() => setAsking(false)}
          onSend={async (text, askTask) => {
            const sent = await askAssistant.send(text, askTask);
            // The reply opens over the task list, so the sheet steps aside.
            if (sent && text.length > 0) close();
            return sent;
          }}
        />
      ) : null}
    </View>
  );
}

function TaskDetailBody(props: {
  readonly task: Task;
  readonly state: TaskAgentState;
  readonly context: PlanTaskRowContext;
  readonly onAsk: () => void;
}) {
  const { task, state, context } = props;
  const project = context.projects.find((p) => p.id === task.links?.projectId) ?? null;
  const completed = task.status === "completed";
  const reminder = task.home.kind === "date" ? task.home.reminderTime : undefined;
  const statuses = (project?.assistant?.statuses ?? []).filter((s) => s.dismissedAt === undefined);
  const status =
    task.links?.statusId === undefined
      ? undefined
      : project?.assistant?.statuses?.find((s) => s.id === task.links!.statusId);
  const assignedProject = resolveTaskAssignedProject(task, context.projects);
  const canChooseStatus =
    project !== null &&
    statuses.length > 0 &&
    (assignedProject !== undefined || status !== undefined);
  const assistantProjects = selectTaskProjectOptions(context.projects);
  const globalAssistant = findGlobalAssistantProject(context.projects) ?? null;
  const assistantThreadId = globalAssistant?.assistant?.coordinatorThreadId ?? null;
  const handChip = assistantChip(task, assistantThreadId);

  return (
    <>
      <View className="flex-row items-start gap-3 px-1">
        <View className="-mx-2.5 -mt-2">
          <TaskCheckbox
            checked={completed}
            label={completed ? `Reopen ${task.title}` : `Complete ${task.title}`}
            onPress={() =>
              completed ? void context.actions.setCompleted(task, false) : context.onComplete(task)
            }
          />
        </View>
        <View className="min-w-0 flex-1 gap-2">
          <TitleInput key={task.title} task={task} actions={context.actions} />
          <NotesInput key={task.notes ?? ""} task={task} actions={context.actions} />
          {state.kind === "workstream-done" ? (
            <LifecycleLine task={task} state={state} project={project} context={context} />
          ) : null}
        </View>
      </View>

      <SettingsSection>
        <SettingsRow
          glyph="schedule"
          label="When"
          value={formatTaskHome(task.home, context.today)}
          valuePosition="trailing"
          onPress={() => context.onMove(task)}
        />
        {task.home.kind === "date" ? (
          <ControlPillMenu
            actions={[
              ...REMINDER_TIMES.map((time) => ({
                id: time,
                title: formatTaskTime(time),
                state: reminder === time ? ("on" as const) : undefined,
              })),
              ...(reminder !== undefined ? [{ id: "none", title: "No reminder" }] : []),
            ]}
            onPressAction={({ nativeEvent }) => {
              if (task.home.kind !== "date") return;
              const { reminderTime: _drop, ...rest } = task.home;
              void context.actions.move(
                task,
                nativeEvent.event === "none" ? rest : { ...rest, reminderTime: nativeEvent.event },
              );
            }}
          >
            <SettingsRow
              glyph="notifications"
              label="Remind"
              value={reminder !== undefined ? formatTaskTime(reminder) : "Off"}
              valuePosition="trailing"
            />
          </ControlPillMenu>
        ) : null}
        {task.home.kind === "date" ? (
          <ControlPillMenu
            actions={[...repeatMenuActions(task.recurrence, context.today)]}
            onPressAction={({ nativeEvent }) =>
              void context.actions.patch(task, {
                recurrence: repeatMenuChoice(task.recurrence, nativeEvent.event, context.today),
              })
            }
          >
            <SettingsRow
              glyph="sync"
              label="Repeat"
              value={
                task.recurrence !== undefined ? formatTaskRecurrence(task.recurrence) : "Never"
              }
              valuePosition="trailing"
            />
          </ControlPillMenu>
        ) : null}
        <ControlPillMenu
          actions={[
            ...assistantProjects.map((candidate) => ({
              id: candidate.id,
              title: candidate.title,
              state: assignedProject?.id === candidate.id ? ("on" as const) : undefined,
            })),
            ...(assignedProject !== undefined ? [{ id: "none", title: "No project" }] : []),
          ]}
          onPressAction={({ nativeEvent }) =>
            void context.actions.patch(task, {
              links:
                nativeEvent.event === "none"
                  ? null
                  : { projectId: nativeEvent.event as NonNullable<Task["links"]>["projectId"] },
            })
          }
        >
          <SettingsRow
            icon="folder"
            label="Project"
            value={assignedProject ? projectSourceLabel(assignedProject) : "None"}
            valuePosition="trailing"
          />
        </ControlPillMenu>
        {canChooseStatus ? (
          <ControlPillMenu
            actions={[
              ...statuses.map((candidate) => ({ id: candidate.id, title: candidate.title })),
              ...(status !== undefined ? [{ id: "none", title: "Unlink workstream" }] : []),
            ]}
            onPressAction={({ nativeEvent }) => {
              if (nativeEvent.event === "none") {
                const { statusId: _drop, ...rest } = task.links ?? {};
                void context.actions.patch(task, { links: rest });
                return;
              }
              void context.actions.patch(task, {
                links: {
                  ...task.links,
                  projectId: project.id,
                  statusId: nativeEvent.event as ProjectStatus["id"],
                },
              });
            }}
          >
            <SettingsRow
              icon="link"
              label="Workstream"
              value={status?.title ?? "None"}
              valuePosition="trailing"
            />
          </ControlPillMenu>
        ) : null}
      </SettingsSection>

      {state.kind === "needs-you" && project !== null ? (
        <StatusInlineCard
          status={state.status}
          onAnswer={() => context.onAnswerStatus(project, state.status)}
          onReply={() => context.onReplyStatus(project, state.status)}
          onOpen={() => context.onOpenStatus(project, state.status)}
        />
      ) : null}

      <View className="flex-row flex-wrap gap-2">
        {handChip === "handed" && globalAssistant !== null ? (
          <SheetButton
            label="Handed to Assistant"
            onPress={() => context.onOpenThread(globalAssistant, task.handoff!.threadId)}
          />
        ) : null}
        {handChip !== null ? (
          // Ask-Phone-Task: in place of Hand to Assistant; sent with no message it hands the task over.
          <SheetButton
            label={context.actions.macReachable ? "Ask Assistant" : "Ask Assistant: needs your Mac"}
            mark
            onPress={props.onAsk}
          />
        ) : null}
        {task.handoff !== undefined && handChip !== "handed" && project !== null ? (
          <SheetButton
            label={handoffChipLabel(task.handoff, assistantThreadId, project)}
            onPress={() => context.onOpenThread(project, task.handoff!.threadId)}
          />
        ) : null}
      </View>
    </>
  );
}

/** Tasks-Open: a 44pt grey pill, 16/20 medium. */
function SheetButton(props: {
  readonly label: string;
  readonly onPress: () => void;
  /** The Assistant's mark before the label (Ask Assistant). */
  readonly mark?: boolean;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={props.label}
      onPress={props.onPress}
      className={`h-11 flex-row items-center gap-[9px] rounded-full bg-subtle-strong ${props.mark ? "pl-4 pr-5" : "px-5"}`}
      style={({ pressed }) => ({ opacity: pressed ? 0.7 : 1 })}
    >
      {props.mark ? <AssistantMark size={19} /> : null}
      <Text className="text-[16px] leading-[20px] font-t3-medium text-foreground" numberOfLines={1}>
        {props.label}
      </Text>
    </Pressable>
  );
}

function MoreMenu(props: {
  readonly task: Task;
  readonly actions: TaskActions;
  readonly onClose: () => void;
}) {
  const { task, actions } = props;
  return (
    <ControlPillMenu
      title={task.title}
      actions={[
        ...(task.handoff !== undefined ? [{ id: "unlink", title: "Unlink agent thread" }] : []),
        { id: "cancel", title: "Cancel task" },
        ...(task.recurrence !== undefined && task.home.kind === "date"
          ? [
              {
                id: "delete-occurrence",
                title: "Delete this occurrence",
                attributes: { destructive: true },
              },
              {
                id: "delete-series",
                title: "Stop repeating and delete",
                attributes: { destructive: true },
              },
            ]
          : [{ id: "delete", title: "Delete task", attributes: { destructive: true } }]),
      ]}
      onPressAction={({ nativeEvent }) => {
        const event = nativeEvent.event;
        if (event === "unlink") {
          void actions.handOff(task, null);
          return;
        }
        props.onClose();
        if (event === "cancel") {
          void actions.patch(task, { status: "cancelled" }, `Could not cancel ${task.title}`);
        }
        if (event === "delete") void actions.delete(task);
        if (event === "delete-occurrence") void actions.delete(task, "occurrence");
        if (event === "delete-series") void actions.delete(task, "series");
      }}
    >
      <View accessible accessibilityRole="button" accessibilityLabel={`More for ${task.title}`}>
        <HeaderCircleButton
          label={`More for ${task.title}`}
          icon={symbol("ellipsis", "more_vert")}
        />
      </View>
    </ControlPillMenu>
  );
}

function TitleInput(props: { readonly task: Task; readonly actions: TaskActions }) {
  const [value, setValue] = useState(props.task.title);
  // The title turns editable on its own tap, so opening the sheet never
  // raises the keyboard.
  const [editing, setEditing] = useState(false);
  const commit = () => {
    setEditing(false);
    const title = value.trim();
    if (title.length === 0 || title === props.task.title) {
      setValue(props.task.title);
      return;
    }
    void props.actions.patch(props.task, { title });
  };
  const textClass = "text-[22px] leading-[28px] font-t3-semibold text-foreground";
  if (!editing) {
    return (
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`Rename ${props.task.title}`}
        onPress={() => setEditing(true)}
      >
        <Text className={textClass}>{value}</Text>
      </Pressable>
    );
  }
  return (
    <AppTextInput
      accessibilityLabel="Task title"
      autoFocus
      style={BARE_INPUT_STYLE}
      className={`min-h-[28px] rounded-none border-0 bg-transparent p-0 ${textClass}`}
      value={value}
      maxLength={TASK_TITLE_MAX}
      multiline
      submitBehavior="blurAndSubmit"
      onChangeText={setValue}
      onBlur={commit}
      onSubmitEditing={commit}
    />
  );
}

function NotesInput(props: { readonly task: Task; readonly actions: TaskActions }) {
  const [value, setValue] = useState(props.task.notes ?? "");
  return (
    <AppTextInput
      accessibilityLabel="Notes"
      style={BARE_INPUT_STYLE}
      className="min-h-0 rounded-none border-0 bg-transparent p-0 text-[17px] leading-[24px] text-foreground-muted"
      placeholder="Notes"
      value={value}
      maxLength={TASK_NOTES_MAX}
      multiline
      onChangeText={setValue}
      onBlur={() => {
        if (value.trim() !== (props.task.notes ?? "")) {
          void props.actions.patch(props.task, { notes: value });
        }
      }}
    />
  );
}

/** A linked workstream's open question, answerable from the task. */
function StatusInlineCard(props: {
  readonly status: ProjectStatus;
  readonly onAnswer: () => void;
  readonly onReply: () => void;
  readonly onOpen: () => void;
}) {
  const { status } = props;
  const palette = useTaskPalette();
  const decision = status.decision;
  return (
    <View className="gap-2 rounded-[24px] border border-settings-card-border bg-card p-4">
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`Open Status for ${status.title}`}
        onPress={props.onOpen}
        className="flex-row items-center gap-2"
      >
        <View
          style={{ width: 7, height: 7, borderRadius: 3.5, backgroundColor: palette.needsYou }}
        />
        <Text className="flex-1 text-[17px] font-t3-semibold text-foreground" numberOfLines={1}>
          {status.title}
        </Text>
        <SymbolView
          name={symbol("chevron.right", "keyboard_arrow_down")}
          size={12}
          tintColorClassName="accent-icon-muted"
          type="monochrome"
        />
      </Pressable>
      <Text className="pl-[15px] text-[15px] text-foreground-muted" numberOfLines={2}>
        {status.summary}
      </Text>
      {decision !== undefined ? (
        <>
          <Text className="pl-[15px] text-[17px] text-foreground">{decision.question}</Text>
          <View className="flex-row flex-wrap items-center gap-2 pl-[15px]">
            <PillButton
              label={recommendationButtonLabel(decision)}
              tone="primary"
              icon="checkmark"
              onPress={props.onAnswer}
            />
            <PillButton label="Reply" tone="secondary" onPress={props.onReply} />
            <Text className="text-[13px] text-foreground-muted">Recommended</Text>
          </View>
        </>
      ) : null}
    </View>
  );
}
