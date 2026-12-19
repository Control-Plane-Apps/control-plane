import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  describeAssistantTaskChanges,
  selectAssistantLatestReply,
  type AssistantLatestReply,
} from "@t3tools/client-runtime/state/assistant-ask";
import { encodeTaskHighlight } from "@t3tools/client-runtime/state/projects";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  DEFAULT_PROVIDER_INTERACTION_MODE,
  assistantTaskAskText,
  findGlobalAssistantProject,
  parseAssistantTaskAsk,
  type MessageId,
  type OrchestrationMessage,
  type ScopedThreadRef,
  type Task,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { ArrowUpIcon, ListChecksIcon, Maximize2Icon, XIcon } from "~/icons";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from "react";

import { cn, newMessageId } from "~/lib/utils";
import { useProjects, useThread, useThreadShell } from "../../state/entities";
import { projectEnvironment } from "../../state/projects";
import { threadEnvironment, useEnvironmentThread } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { AssistantMark } from "../assistant/AssistantMark";
import { useOpenAssistant } from "../assistant/useAssistant";
import ChatMarkdown from "../ChatMarkdown";
import { TaskAskChip } from "../chat/TaskAskChip";
import { toastManager } from "../ui/toast";
import { askPlaceholder, replyFailed } from "./askAssistant.logic";
import { useTasksAskStore } from "./askAssistantStore";
import { useHandToAssistant } from "./handToAssistant";
import type { TasksView } from "./tasksRange";

// Fork-owned. Talk to the Assistant from Tasks (Ask-Desk-B boards): a box
// under the list that sends to the one Assistant thread, its latest reply on
// top with Undo for the tasks that reply changed, and Open chat, which slides
// the conversation in beside the tasks and moves the box into it. The reply
// and Undo are shared with the phone (client-runtime state/assistant-ask).

/** Messages the side panel keeps on screen; the full page has the rest. */
const PANEL_MESSAGE_LIMIT = 40;

interface AskContext {
  readonly view: TasksView;
  /** Every task record, to find the tagged one. */
  readonly tasks: ReadonlyArray<Task>;
}

/** The Assistant thread, its latest reply and a send that can carry one task. */
function useTasksAssistant(input: AskContext, onAsked?: (id: MessageId) => void) {
  const projects = useProjects();
  const project = findGlobalAssistantProject(projects) ?? null;
  const threadId = project?.assistant?.coordinatorThreadId ?? null;
  const ref = useMemo(
    () =>
      project !== null && threadId !== null
        ? scopeThreadRef(project.environmentId, threadId)
        : null,
    [project, threadId],
  );
  // Subscribes to the thread so its messages arrive while Tasks is open.
  useEnvironmentThread(ref?.environmentId ?? null, ref?.threadId ?? null);
  const thread = useThread(ref);
  const shell = useThreadShell(ref);
  const latest = useMemo(() => selectAssistantLatestReply(thread), [thread]);
  const startTurn = useAtomCommand(threadEnvironment.startTurn, { reportFailure: false });
  const handToAssistant = useHandToAssistant();
  const store = useTasksAskStore();
  const taggedTask =
    store.taggedTaskId === null
      ? null
      : (input.tasks.find((task) => task.id === store.taggedTaskId) ?? null);

  const send = useCallback(async () => {
    if (ref === null) return false;
    const text = store.draft.trim();
    if (text.length === 0) {
      // A task with no message is handed over, as Hand to Assistant does.
      if (taggedTask === null) return false;
      const sent = await handToAssistant(taggedTask);
      if (sent) store.tag(null);
      return sent;
    }
    const messageId = newMessageId();
    store.sent();
    const result = await startTurn({
      environmentId: ref.environmentId,
      input: {
        threadId: ref.threadId,
        message: {
          messageId,
          role: "user",
          text: taggedTask === null ? text : assistantTaskAskText(text, taggedTask),
          attachments: [],
        },
        runtimeMode: shell?.runtimeMode ?? "full-access",
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        createdAt: new Date().toISOString(),
      },
    });
    if (result._tag === "Success") {
      onAsked?.(messageId);
      return true;
    }
    // Put the question back so nothing typed is lost.
    store.setDraft(text);
    if (taggedTask !== null) store.tag(taggedTask.id);
    if (!isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: "Could not ask the Assistant",
        description: error instanceof Error ? error.message : String(error),
      });
    }
    return false;
  }, [handToAssistant, onAsked, ref, shell, startTurn, store, taggedTask]);

  return {
    ref,
    thread,
    latest,
    failed: replyFailed(latest, shell?.session),
    send,
    taggedTask,
    available: ref !== null,
  };
}

/**
 * When a reply finishes having changed tasks, highlights those rows the way
 * an Assistant proposal does. Only a turn seen working counts, so opening
 * Tasks does not replay an old one.
 */
function useHighlightChanges(latest: AssistantLatestReply | null) {
  const navigate = useNavigate();
  const workingTurn = useRef<string | null>(null);
  const turnId = latest?.turnId ?? null;
  const working = latest?.working ?? false;
  const changed = latest?.changes.map((change) => change.taskId).join(",") ?? "";
  useEffect(() => {
    if (working) {
      workingTurn.current = turnId ?? "pending";
      return;
    }
    if (workingTurn.current === null || turnId === null) return;
    workingTurn.current = null;
    if (changed.length === 0) return;
    void navigate({
      to: ".",
      search: (previous: Record<string, unknown>) => ({
        ...previous,
        highlight: encodeTaskHighlight(changed.split(",")),
      }),
      replace: true,
    } as never);
  }, [changed, navigate, turnId, working]);
}

function UndoLine(props: {
  readonly reply: AssistantLatestReply;
  readonly threadRef: ScopedThreadRef;
}) {
  const undo = useAtomCommand(projectEnvironment.undoAssistantTurn, { reportFailure: false });
  const [pending, setPending] = useState(false);
  const { reply } = props;
  if (reply.changes.length === 0 || reply.working || reply.turnId === null) return null;
  const turnId = reply.turnId;
  return (
    <div className="flex items-center gap-2.5 text-[length:var(--fs-secondary)] text-(--text-3)">
      <span>{reply.undone ? "Undone." : `${describeAssistantTaskChanges(reply.changes)}.`}</span>
      {reply.canUndo ? (
        <button
          type="button"
          disabled={pending}
          className="cursor-pointer rounded-sm font-medium text-(--text-2) outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
          onClick={() => {
            setPending(true);
            void undo({
              environmentId: props.threadRef.environmentId,
              input: { threadId: props.threadRef.threadId, turnId },
            })
              .then((result) => {
                if (result._tag === "Success" || isAtomCommandInterrupted(result)) return;
                const error = squashAtomCommandFailure(result);
                toastManager.add({
                  type: "error",
                  title: "Could not undo",
                  description: error instanceof Error ? error.message : String(error),
                });
              })
              .finally(() => setPending(false));
          }}
        >
          Undo
        </button>
      ) : null}
    </div>
  );
}

const FAILED_TEXT = "The Assistant couldn’t answer. Open chat to see why.";

function ReplyText(props: {
  readonly text: string;
  readonly streaming: boolean;
  readonly failed?: boolean;
}) {
  if (props.text.length === 0)
    return <p className="m-0 text-(--text-3)">{props.failed ? FAILED_TEXT : "Thinking…"}</p>;
  return (
    <ChatMarkdown
      text={props.text}
      cwd={undefined}
      isStreaming={props.streaming}
      className="text-[length:var(--fs-msg)] leading-[var(--lh-msg)]"
    />
  );
}

/** One chip in the composer: the tagged task, or the range being asked about. */
function ContextChip(props: { readonly label: string; readonly onRemove: () => void }) {
  return (
    <span className="inline-flex h-7 max-w-full items-center gap-[7px] self-start rounded-full bg-(--surface-3) ps-[9px] pe-2.5 text-xs text-(--text-2)">
      <ListChecksIcon aria-hidden className="size-3.5 shrink-0" />
      <span className="min-w-0 truncate">{props.label}</span>
      <button
        type="button"
        aria-label={`Remove ${props.label}`}
        className="inline-flex shrink-0 cursor-pointer rounded-full text-(--text-3) outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
        onClick={props.onRemove}
      >
        <XIcon aria-hidden className="size-3" />
      </button>
    </span>
  );
}

const BOX_SURFACE =
  "bg-(--surface) dark:bg-(--surface-2) shadow-[0_0_0_1px_var(--hairline),var(--shadow-composer)]";

function AskComposer(props: {
  readonly view: TasksView;
  readonly taggedTask: Task | null;
  readonly replying: boolean;
  /** The panel always shows the full card; under the list it is a pill until a task is tagged. */
  readonly layout: "box" | "panel";
  readonly onSend: () => Promise<boolean>;
}) {
  const draft = useTasksAskStore((state) => state.draft);
  const setDraft = useTasksAskStore((state) => state.setDraft);
  const tag = useTasksAskStore((state) => state.tag);
  const focusPending = useTasksAskStore((state) => state.focusPending);
  const consumeFocus = useTasksAskStore((state) => state.consumeFocus);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const [sending, setSending] = useState(false);
  useEffect(() => {
    if (!focusPending) return;
    consumeFocus();
    inputRef.current?.focus();
  }, [consumeFocus, focusPending]);
  const canSend = !sending && (draft.trim().length > 0 || props.taggedTask !== null);
  const submit = () => {
    if (!canSend) return;
    setSending(true);
    void props.onSend().finally(() => setSending(false));
  };
  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      submit();
    } else if (event.key === "Escape") {
      event.preventDefault();
      if (props.taggedTask !== null) tag(null);
      else event.currentTarget.blur();
    }
  };
  const placeholder = props.taggedTask
    ? "Ask about this task, or send to hand it over"
    : props.replying
      ? "Reply"
      : askPlaceholder(props.view);
  const sendButton = (
    <button
      type="button"
      aria-label={
        props.taggedTask !== null && draft.trim().length === 0 ? "Hand to Assistant" : "Send"
      }
      disabled={!canSend}
      onClick={submit}
      className={cn(
        "inline-flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-full outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-default",
        canSend ? "bg-foreground text-background" : "bg-(--selected) text-(--text-3)",
      )}
    >
      <ArrowUpIcon aria-hidden className="size-4" />
    </button>
  );
  const textarea = (
    <textarea
      ref={inputRef}
      rows={1}
      value={draft}
      aria-label={placeholder}
      placeholder={placeholder}
      onChange={(event) => setDraft(event.target.value)}
      onKeyDown={onKeyDown}
      className="field-sizing-content max-h-40 min-h-[22px] w-full min-w-0 flex-1 resize-none bg-transparent text-sm leading-[22px] text-foreground outline-none placeholder:text-(--text-3)"
    />
  );
  if (props.layout === "box" && props.taggedTask === null) {
    return (
      <div
        className={cn(
          "flex min-h-12 items-center gap-[11px] rounded-(--r-composer) ps-[15px] pe-2 py-2",
          BOX_SURFACE,
        )}
      >
        <AssistantMark className="size-[19px] shrink-0" />
        {textarea}
        {sendButton}
      </div>
    );
  }
  return (
    <div
      className={cn("flex flex-col gap-3 rounded-[22px] ps-3.5 pe-2.5 pt-3 pb-2.5", BOX_SURFACE)}
    >
      {props.taggedTask !== null ? (
        <ContextChip label={props.taggedTask.title} onRemove={() => tag(null)} />
      ) : null}
      {textarea}
      <div className="flex items-center justify-end">{sendButton}</div>
    </div>
  );
}

function ReplyCard(props: {
  readonly reply: AssistantLatestReply;
  readonly failed: boolean;
  readonly onOpenChat: () => void;
  readonly onClose: () => void;
  readonly children?: ReactNode;
}) {
  const { reply } = props;
  const question = reply.prompt?.trim() || reply.promptTask?.title || "";
  return (
    <div
      role="dialog"
      aria-label="Assistant’s reply"
      className="mb-2.5 flex max-h-[min(360px,50vh)] flex-col gap-2.5 overflow-y-auto rounded-[22px] bg-(--surface) px-[18px] pt-3.5 pb-4 text-sm leading-[var(--lh-msg)] shadow-(--shadow-pop) dark:bg-(--surface-2)"
    >
      <div className="flex items-center gap-3.5 text-[length:var(--fs-secondary)] text-(--text-3)">
        <span className="min-w-0 flex-1 truncate">{question}</span>
        <button
          type="button"
          className="cursor-pointer rounded-sm font-medium text-(--text-2) outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
          onClick={props.onOpenChat}
        >
          Open chat
        </button>
        <button
          type="button"
          aria-label="Close the reply"
          className="inline-flex shrink-0 cursor-pointer rounded-sm text-(--text-3) outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
          onClick={props.onClose}
        >
          <XIcon aria-hidden className="size-3.5" />
        </button>
      </div>
      <ReplyText
        text={reply.text}
        streaming={reply.streaming || reply.working}
        failed={props.failed}
      />
      {props.children}
    </div>
  );
}

/**
 * The box under the task list, with the Assistant's latest reply on top.
 * Hidden while the side panel is open, which has its own box.
 */
export function TasksAskBox(props: AskContext) {
  return <TasksAskVisit key={props.view} {...props} />;
}

function TasksAskVisit(props: AskContext) {
  const [promptId, setPromptId] = useState<MessageId | null>(null);
  const assistant = useTasksAssistant(props, setPromptId);
  useHighlightChanges(assistant.latest);
  const panelOpen = useTasksAskStore((state) => state.panelOpen);
  const setPanelOpen = useTasksAskStore((state) => state.setPanelOpen);
  if (assistant.ref === null || panelOpen) return null;
  const latest = assistant.latest;
  const shown = promptId !== null && latest?.promptId === promptId ? latest : null;
  return (
    <>
      <div
        aria-hidden
        className="pointer-events-none absolute inset-x-0 bottom-0 h-[170px] bg-linear-to-b from-transparent to-(--surface) to-[60px]"
      />
      <div className="absolute inset-x-0 bottom-5 z-10 flex justify-center px-8">
        <div className="w-full max-w-[708px]">
          {shown !== null ? (
            <ReplyCard
              reply={shown}
              failed={assistant.failed}
              onOpenChat={() => {
                setPromptId(null);
                setPanelOpen(true);
              }}
              onClose={() => setPromptId(null)}
            >
              <UndoLine reply={shown} threadRef={assistant.ref} />
            </ReplyCard>
          ) : null}
          <AskComposer
            view={props.view}
            taggedTask={assistant.taggedTask}
            replying={shown !== null}
            layout="box"
            onSend={assistant.send}
          />
        </div>
      </div>
    </>
  );
}

function PanelMessage(props: { readonly message: OrchestrationMessage }) {
  const { message } = props;
  if (message.role === "user") {
    const ask = parseAssistantTaskAsk(message.text);
    const text = ask.text.trim();
    return (
      <div className="flex flex-col items-end gap-1.5">
        {ask.task !== null ? <TaskAskChip title={ask.task.title} /> : null}
        {text.length > 0 ? (
          <div className="max-w-[300px] whitespace-pre-wrap break-words rounded-(--r-bubble) bg-(--bubble) px-4 py-[9px]">
            {text}
          </div>
        ) : null}
      </div>
    );
  }
  return <ReplyText text={message.text} streaming={message.streaming} />;
}

/** Open chat: the whole conversation beside the tasks, with the box inside it. */
export function TasksAskPanel(props: AskContext) {
  const assistant = useTasksAssistant(props);
  const messages = assistant.thread?.messages ?? [];
  const latest = assistant.latest;
  const panelOpen = useTasksAskStore((state) => state.panelOpen);
  const setPanelOpen = useTasksAskStore((state) => state.setPanelOpen);
  const { open: openAssistant } = useOpenAssistant();
  const scrollRef = useRef<HTMLDivElement>(null);
  const shown = useMemo(
    () =>
      messages
        .filter(
          (message) =>
            (message.role === "assistant" && message.text.trim().length > 0) ||
            (message.role === "user" && message.source === undefined),
        )
        .slice(-PANEL_MESSAGE_LIMIT),
    [messages],
  );
  // Follows the conversation as messages arrive and stream, and on open.
  const scrollKey = panelOpen ? `${shown.length}:${shown.at(-1)?.text.length ?? 0}` : null;
  useEffect(() => {
    const node = scrollRef.current;
    if (scrollKey !== null && node !== null) node.scrollTop = node.scrollHeight;
  }, [scrollKey]);
  const threadRef = assistant.ref;
  if (threadRef === null || !panelOpen) return null;
  const waiting = latest !== null && latest.messageId === null;
  return (
    <aside
      aria-label="Assistant"
      className="flex h-full w-[400px] shrink-0 flex-col border-s border-(--hairline) bg-(--surface)"
    >
      <header className="flex h-(--topbar-h) shrink-0 items-center gap-[9px] ps-5 pe-3.5">
        <AssistantMark className="size-5 shrink-0" />
        <h2 className="m-0 flex-1 text-sm font-medium">Assistant</h2>
        <button
          type="button"
          aria-label="Open the full chat"
          className="inline-flex size-8 cursor-pointer items-center justify-center rounded-full text-(--text-2) outline-none hover:bg-(--hover) focus-visible:ring-2 focus-visible:ring-ring"
          onClick={() => {
            setPanelOpen(false);
            void openAssistant();
          }}
        >
          <Maximize2Icon aria-hidden className="size-4" />
        </button>
        <button
          type="button"
          aria-label="Close the Assistant"
          className="inline-flex size-8 cursor-pointer items-center justify-center rounded-full bg-(--selected) text-(--text-2) outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
          onClick={() => setPanelOpen(false)}
        >
          <XIcon aria-hidden className="size-4" />
        </button>
      </header>
      <div
        ref={scrollRef}
        className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-5 pt-2.5 pb-4 text-sm leading-[var(--lh-msg)]"
      >
        {shown.map((message) => (
          <div key={message.id} className="flex flex-col gap-2.5">
            <PanelMessage message={message} />
            {latest !== null && message.id === latest.messageId ? (
              <UndoLine reply={latest} threadRef={threadRef} />
            ) : null}
          </div>
        ))}
        {waiting ? (
          <p className="m-0 text-(--text-3)">{assistant.failed ? FAILED_TEXT : "Thinking…"}</p>
        ) : null}
      </div>
      <div className="shrink-0 px-3.5 pb-[18px]">
        <AskComposer
          view={props.view}
          taggedTask={assistant.taggedTask}
          replying={false}
          layout="panel"
          onSend={assistant.send}
        />
      </div>
    </aside>
  );
}
