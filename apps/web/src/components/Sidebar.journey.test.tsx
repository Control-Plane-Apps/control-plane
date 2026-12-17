import { makeRecordingProvider } from "./s4RecordingProvider.testHelper";
import { act } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { expect, it, vi } from "vite-plus/test";
import { primaryServerKeybindingsAtom } from "../state/server";
import { useThreadSelectionStore } from "../threadSelectionStore";
import { useUiStateStore } from "../uiStateStore";
import { assistantExpansionKey } from "./sidebar/sidebarAssistants.logic";

const { projects, threads, environments } = vi.hoisted(() => {
  const createdAt = "2026-12-01T12:00:00.000Z";
  const manager = {
    threadId: "manager",
    machineId: "peer",
    machineLabel: "Peer",
    title: "manager: Reports",
    phase: "running",
    state: "open",
    createdAt,
    lastActivityAt: null,
    endedAt: null,
  };
  const project = {
    environmentId: "home",
    id: "reports",
    title: "Reports",
    workspaceRoot: "/reports",
    createdAt,
    updatedAt: createdAt,
    scripts: [],
    repositoryIdentity: null,
    defaultModelSelection: null,
    assistant: { coordinatorThreadId: "coordinator" },
    remoteAgents: [manager],
  };
  const shell = {
    createdAt,
    updatedAt: createdAt,
    archivedAt: null,
    session: null,
    latestTurn: null,
    branch: null,
    worktreePath: null,
    pullRequests: [],
    settledAt: null,
    settledOverride: null,
    modelSelection: { instanceId: "codex", model: "gpt-5" },
    latestUserMessageAt: null,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    hasActionableProposedPlan: false,
    runtimeMode: "full-access",
    interactionMode: "default",
  };
  return {
    projects: [project],
    threads: [
      {
        ...shell,
        environmentId: "home",
        projectId: project.id,
        id: "coordinator",
        title: "Coordinator",
      },
      {
        ...shell,
        environmentId: "peer",
        projectId: "worker",
        id: manager.threadId,
        title: manager.title,
      },
    ],
    environments: ["home", "peer"].map((environmentId) => ({
      environmentId,
      label: environmentId,
      connection: { phase: "connected" },
    })),
  };
});

// Observe the actual scoped forks at scheduling time, before a send can
// block on the Project writer. Only the journey reactor carries this tracker.
vi.mock("effect/Effect", async (original) => {
  const effect = await original<typeof import("effect/Effect")>();
  type Options = Parameters<typeof effect.forkScoped>[1];
  type Task<A, E, R> = import("effect/Effect").Effect<A, E, R>;
  const fork = <A, E, R>(task: Task<A, E, R>, options?: Options) =>
    effect.forkScoped(task, options).pipe(
      effect.tap((fiber) =>
        effect.map(JourneyForks, (tracker) => {
          if (tracker?.active) tracker.fibers.push(fiber);
        }),
      ),
    );
  return {
    ...effect,
    forkScoped: <A, E, R>(task?: Task<A, E, R> | Options, options?: Options) =>
      effect.isEffect(task)
        ? fork(task, options)
        : <B, F, S>(inner: Task<B, F, S>) => fork(inner, task),
  };
});

vi.mock("../projectOrderOverrides", () => ({ useProjectsWithOrderOverrides: () => projects }));
vi.mock("../state/entities", () => ({
  useThreadShells: () => threads,
  useShellCachesSettled: () => false,
  useAllEnvironmentProjectSnapshotsReady: () => false,
  readEnvironmentSupportsProjectReorder: () => false,
  readThreadShell: ({ environmentId, threadId }: { environmentId: string; threadId: string }) =>
    threads.find((t) => t.environmentId === environmentId && t.id === threadId) ?? null,
}));
vi.mock("../state/environments", () => ({
  useEnvironments: () => ({ environments }),
  usePrimaryEnvironmentId: () => "home",
}));
vi.mock("../hooks/useProjectOrderWriter", () => ({ useProjectOrderWriter: () => vi.fn() }));
vi.mock("../hooks/useTerminalFocus", () => ({ useTerminalFocus: () => false }));
vi.mock("../hooks/useThreadActions", () => ({ useThreadActions: () => ({}) }));
vi.mock("../hooks/useHandleNewThread", () => ({ useHandleNewThread: () => ({}) }));
vi.mock("./assistants/useAssistantActions", () => ({
  useAssistantActions: () => ({}),
  useAssistantProjectMenu: () => vi.fn(),
}));
import { useAtomCommand } from "../state/use-atom-command";
import { RegistryContext } from "@effect/atom-react";
vi.mock("../state/query", () => ({ useEnvironmentQuery: () => ({}) }));
vi.mock("../state/terminalSessions", () => ({ useThreadRunningTerminalIds: () => [] }));
vi.mock("./creatorMicro/useCreatorMicroSlots", () => ({ useCreatorMicroSlots: vi.fn() }));
vi.mock("@effect/atom-react", async (original) => {
  const configs = new Map();
  return {
    ...(await original<typeof import("@effect/atom-react")>()),
    useAtomValue: (atom: unknown) => (atom === primaryServerKeybindingsAtom ? [] : configs),
  };
});
vi.mock("./ui/sidebar", () => ({
  useSidebar: () => ({ isMobile: false }),
  SidebarContent: "main",
  SidebarGroup: "section",
}));
vi.mock("./sidebar/SidebarChrome", () => ({
  SidebarChromeHeader: () => null,
  SidebarChromeFooter: () => null,
}));
vi.mock("./tasks/SidebarTasksSection", () => ({ SidebarTasksSection: () => null }));

import chatSource from "./ChatView.tsx?raw";
import * as NodeModule from "node:module";
import * as NodeVM from "node:vm";
import { ApprovalRequestId } from "@t3tools/contracts";
import * as React from "react";
import {
  cloneElement,
  Fragment,
  useRef,
  useState,
  type ComponentProps,
  type ReactElement,
  type ReactNode,
} from "react";
import Sidebar from "./Sidebar";

import * as answers from "../pendingUserInput";
import { ComposerPendingUserInputPanel } from "./chat/ComposerPendingUserInputPanel";

vi.mock("./ui/collapsible", () => ({
  Collapsible: ({ children }: { children: ReactNode }) => children,
  CollapsiblePanel: Fragment,
  CollapsibleTrigger: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("./ui/tooltip", () => ({
  TooltipProvider: ({ children }: { children: ReactNode }) => children,
  Tooltip: ({ children }: { children: ReactNode }) => children,
  TooltipPopup: () => null,
  TooltipTrigger: ({ render, children }: { render: ReactElement; children: ReactNode }) =>
    children ? cloneElement(render, {}, children) : render,
}));
vi.mock("./chat/ComposerBanner", () => ({
  ComposerBanner: { Scroll: Fragment, ToggleIcon: () => null, Dismiss: () => null },
}));

// Disposable harness pinned to ed35e8fd. Execute the unexported ChatView hooks in
// React without loading the workspace, provider clients or a live provider.
const lines = chatSource.split("\n");
const hooks = [
  [601, 601],
  [2005, 2005],
  [3003, 3008],
  [3080, 3139],
  [9279, 9346],
  [9387, 9423],
  [9463, 9486],
]
  .map(([start, end]) => lines.slice(start! - 1, end).join("\n"))
  .join("\n");
type Props = ComponentProps<typeof ComposerPendingUserInputPanel>;
const useChoice = NodeVM.compileFunction(
  `
  const { useMemo, useCallback, derivePendingUserInputProgress, buildPendingUserInputAnswers,
    togglePendingUserInputOptionSelection, activeThread, environmentId, pendingUserInputs,
    pendingUserInputAnswersByRequestId, setPendingUserInputAnswersByRequestId,
    respondingUserInputRequestIds, setRespondingUserInputRequestIds, userInputResponsesInFlight,
    respondToThreadUserInput, composerRef, promptRef } = bindings;
  const questionAttachmentDraftId = () => "empty";
  const questionComposerDrafts = {}, questionPreparations = {}, questionUploadsBlocked = {};
  const supportsQuestionAttachments = false, pendingUserInputQuestionIndexByRequestId = {};
  const useComposerDraftStore = { getState: () => ({ getComposerDraft: () => null }) };
  const useQuestionAttachmentPreparation = { getState: () => ({ counts: {} }) };
  const { setThreadError, isAtomCommandInterrupted, squashAtomCommandFailure } = bindings;
  const setActivePendingUserInputQuestionIndex = () => { throw Error("Unexpected second question") };
  ${NodeModule.stripTypeScriptTypes(hooks)}
  return { answers: activePendingDraftAnswers, questionIndex: activePendingQuestionIndex,
    onToggleOption: onSelectActivePendingUserInputOption, onAdvance: onAdvanceActivePendingUserInput };
`,
  ["bindings"],
) as (
  bindings: object,
) => Pick<Props, "answers" | "questionIndex" | "onToggleOption" | "onAdvance">;

import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";

import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { DispatchResult, OrchestrationEvent, ThreadId } from "@t3tools/contracts";
import type { Context, Fiber } from "effect";
import type { threadEnvironment } from "../state/threads";

type Destination = {
  threadId: ThreadId;
  pendingUserInputs: Props["pendingUserInputs"];
  frames: unknown[];
  commands: string[];
  recording:
    | undefined
    | Pick<ReturnType<typeof makeRecordingProvider>, "assertEmpty" | "assertAnswer">;
  events(): Promise<readonly OrchestrationEvent[]>;
  refresh(): Promise<Props["pendingUserInputs"]>;
  disconnect(): Promise<void>;
  disconnected(): boolean;
  resolve(): Promise<DispatchResult>;
  replace(): Promise<DispatchResult>;
  reconnect(): Promise<void>;
};
type Connections = {
  home: Destination;
  peer: Destination;
  lookup(id: string): Destination | undefined;
  registry: React.ContextType<typeof RegistryContext>;
  command: typeof threadEnvironment.respondToUserInput;
  drainRecordings(): Promise<void>;
};

// Load the real server fixture through Vitest without compiling the server
// and its private dependencies as part of the composite web project.
const { JourneyForks, withJourneyConnections } = await vi.importActual<{
  JourneyForks: Context.Reference<
    | {
        active: boolean;
        fibers: Fiber.Fiber<unknown, unknown>[];
      }
    | undefined
  >;
  withJourneyConnections(
    record?: typeof makeRecordingProvider,
  ): <A>(render: (connections: Connections) => Promise<A>) => Promise<A>;
}>("../../../server/src/s4Journey.testHelper.ts");
import { ThreadErrorBanner } from "./chat/ThreadErrorBanner";
import { registerResolved } from "./s4Resolved";
import { registerReplaced } from "./s4Replaced";
import { registerLossCase } from "./s4LossCase";

function useSubmit(command: Connections["command"]) {
  return useAtomCommand(command, { reportFailure: false });
}
type Attempts = ReturnType<ReturnType<typeof useSubmit>>[];
function Thread({
  environmentId,
  id,
  pendingUserInputs,
  command,
  attempts,
}: {
  environmentId: string;
  id: string;
  pendingUserInputs: Props["pendingUserInputs"];
  command: Connections["command"];
  attempts: Attempts;
}) {
  const submit = useSubmit(command);
  const [error, setError] = useState<string | null>(null);
  const [pendingUserInputAnswersByRequestId, setPendingUserInputAnswersByRequestId] = useState({});
  const [respondingUserInputRequestIds, setRespondingUserInputRequestIds] = useState<
    ApprovalRequestId[]
  >([]);
  const handlers = useChoice({
    ...answers,
    ...React,
    activeThread: { id },
    environmentId,
    pendingUserInputs,
    pendingUserInputAnswersByRequestId,
    setPendingUserInputAnswersByRequestId,
    respondingUserInputRequestIds,
    setRespondingUserInputRequestIds,
    userInputResponsesInFlight: useRef(new Set()),
    composerRef: useRef(null),
    promptRef: useRef(""),
    respondToThreadUserInput: (value: Parameters<typeof submit>[0]) => {
      const receipt = submit(value);
      attempts.push(receipt);
      return receipt;
    },
    isAtomCommandInterrupted,
    squashAtomCommandFailure,
    setThreadError: React.useCallback((_: string, message: string) => setError(message), []),
  });
  return (
    <>
      <ThreadErrorBanner error={error} />
      <ComposerPendingUserInputPanel
        {...handlers}
        pendingUserInputs={pendingUserInputs}
        respondingRequestIds={respondingUserInputRequestIds}
        onDismiss={vi.fn()}
      />
    </>
  );
}

type Mode = "pending" | "resolved" | "replaced";
const runJourney = ({
  disconnectDuringDelay,
  mode,
  asyncChoice,
}: {
  asyncChoice?: boolean;
  disconnectDuringDelay: boolean;
  mode?: Mode;
}) =>
  withJourneyConnections(asyncChoice ? makeRecordingProvider : undefined)(async (connections) => {
    const { home, peer } = connections;
    const attempts: Attempts = [];
    const order: string[] = [];
    let updatePending!: (pending: typeof peer.pendingUserInputs) => void;
    const root = createRootRoute();
    const route = createRoute({
      getParentRoute: () => root,
      path: "/$environmentId/$threadId",
      component: function Screen() {
        const { environmentId, threadId } = route.useParams();
        const site = connections.lookup(environmentId);
        if (!site || site.threadId !== threadId) throw Error("Unknown thread");
        const [pending, setPending] = useState(site.pendingUserInputs);
        updatePending = setPending;
        return (
          <RegistryContext.Provider value={connections.registry}>
            <Sidebar />
            <Thread
              key={threadId}
              environmentId={environmentId}
              id={threadId}
              pendingUserInputs={pending}
              command={connections.command}
              attempts={attempts}
            />
          </RegistryContext.Provider>
        );
      },
    });
    const router = createRouter({
      routeTree: root.addChildren([route]),
      history: createMemoryHistory({ initialEntries: ["/home/coordinator"] }),
    });
    await router.load();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("document", Object.assign(new EventTarget(), { querySelector: () => null }));
    const timers = new Map<number, () => void>();
    vi.stubGlobal(
      "window",
      Object.assign(new EventTarget(), {
        localStorage: { getItem: () => null },
        setTimeout,
        clearTimeout,
        setInterval,
        clearInterval,
      }),
    );
    const selection = useThreadSelectionStore.getState();
    const initial = useUiStateStore.getState();
    useUiStateStore.setState({
      projectExpandedById: { [assistantExpansionKey("home", "reports")]: true },
    });
    let view!: ReactTestRenderer;
    try {
      await act(async () => {
        view = create(<RouterProvider router={router} />);
      });
      const project = view.root.findByProps({ "data-testid": "sidebar-assistant" });
      const row = project.find(
        (node) =>
          node.type === "div" &&
          node.props.role === "button" &&
          node.findAll((child) => child.children.includes("manager: Reports")).length > 0,
      );
      await act(async () => {
        row.props.onClick({ detail: 1, target: row });
      });

      // Node resolves TanStack Router to its server build. Render the committed match again after navigation.
      await act(async () =>
        view.update(<RouterProvider key={router.state.location.href} router={router} />),
      );
      expect(router.state.location.pathname).toBe("/peer/manager");
      expect(view.root.findByType(Thread).props.id).toBe("manager");
      window.setTimeout = ((callback: () => void, delay: number) => {
        if (delay !== 200) throw Error("Unexpected delay");
        expect(timers.size).toBe(0);
        timers.set(1, callback);
        return 1;
      }) as typeof window.setTimeout;
      window.clearTimeout = (id) => {
        if (typeof id === "number") timers.delete(id);
      };
      const option = () => view.root.findByProps({ "aria-keyshortcuts": "2" });
      await act(async () => option().props.onClick());
      const selected = option().props["aria-pressed"] === true;
      expect(selected).toBe(true);
      expect(attempts).toHaveLength(0);
      order.push("selected");
      const site = connections.lookup(view.root.findByType(Thread).props.environmentId)!;
      expect(site).toBe(peer);
      if (disconnectDuringDelay) {
        await site.disconnect();
        expect(site.disconnected()).toBe(true);
        order.push("disconnected");
      }
      const disconnectedBeforeSubmit = site.disconnected() && attempts.length === 0;
      const fire = () => {
        expect(timers.size).toBe(1);
        const callback = timers.get(1)!;
        timers.delete(1);
        callback();
      };
      await act(async () => {
        fire();
        expect(attempts).toHaveLength(1);
        order.push("attempted");
        const result = await attempts[0]!;
        expect(result._tag).toBe(disconnectDuringDelay ? "Failure" : "Success");
      });
      if (asyncChoice) await connections.drainRecordings();
      expect(home.frames).toEqual([]);
      expect(await home.events()).toEqual([]);
      const events = await peer.events();
      if (disconnectDuringDelay) {
        expect(events).toEqual([]);
        expect(peer.frames).toEqual([]);
      } else {
        expect(disconnectedBeforeSubmit).toBe(false);
        const answer = {
          threadId: "manager",
          requestId: "peer-request",
          answers: { direction: "east" },
        };
        expect(peer.frames).toEqual([
          expect.objectContaining({
            _tag: "Request",
            tag: "orchestration.dispatchCommand",
            payload: expect.objectContaining({
              type: "thread.user-input.respond",
              ...answer,
            }),
          }),
        ]);
        if (asyncChoice) {
          const text = "Which direction?\neast";
          const messageId = "async-answer:peer-request";
          const commandId = events[0]!.commandId;
          expect(commandId).toEqual(expect.any(String));
          expect(peer.frames).toMatchObject([{ payload: { commandId } }]);
          expect(peer.commands).toEqual(["peer-request"]);
          expect(home.commands).toEqual([]);
          expect(
            events.filter(
              (event) =>
                event.type === "thread.activity-appended" &&
                event.payload.activity.kind === "user-input.resolved",
            ),
          ).toMatchObject([
            {
              commandId,
              payload: {
                threadId: "manager",
                activity: {
                  id: messageId,
                  payload: {
                    requestId: "peer-request",
                    responseMode: "message",
                    answers: answer.answers,
                  },
                },
              },
            },
          ]);
          expect(events.filter((event) => event.type === "thread.message-sent")).toMatchObject([
            { commandId, payload: { threadId: "manager", messageId, role: "user", text } },
          ]);
          expect(
            events.filter((event) => event.type === "thread.turn-start-requested"),
          ).toMatchObject([{ commandId, payload: { threadId: "manager", messageId } }]);
          expect(
            events.filter(
              (event) =>
                event.type === "thread.activity-appended" &&
                event.payload.activity.tone === "error",
            ),
          ).toEqual([]);
          peer.recording!.assertAnswer({
            threadId: peer.threadId,
            requestId: answer.requestId,
            text,
          });
          home.recording!.assertEmpty();
          expect(await peer.refresh()).toEqual([]);
        } else {
          expect(events).toEqual([
            expect.objectContaining({
              type: "thread.user-input-response-requested",
              payload: expect.objectContaining(answer),
            }),
          ]);
        }
      }
      const spans = view.root.findAllByType("span");
      const visibleError =
        spans
          .flatMap((node) => node.children)
          .find((child) => typeof child === "string" && child.includes("not connected")) ?? null;
      const loss = {
        selected,
        disconnectedBeforeSubmit,
        submitAttempts: attempts.length,
        homeCommands: home.frames.length,
        peerCommands: peer.frames.length,
        visibleError: typeof visibleError === "string" ? visibleError : null,
        questionStillVisible: spans.some((node) => node.children.includes("Which direction?")),
        retryVisible: view.root
          .findAllByType("button")
          .some((node) => node.children.includes("Retry") || node.props["aria-label"] === "Retry"),
      };
      if (!mode) return { ...loss, reconnect: null };
      expect(loss.visibleError).toBe("peer is not connected.");
      expect(loss.questionStillVisible).toBe(true);
      const original = peer.pendingUserInputs[0]!;
      const originalId = original.requestId;
      const originalText = original.questions[0]!.question;
      expect(await peer.refresh()).toEqual(peer.pendingUserInputs);
      if (mode !== "pending") {
        await peer.resolve();
        if (mode === "replaced") await peer.replace();
        expect(peer.disconnected()).toBe(true);
        order.push("offline-change");
      }
      await peer.reconnect();
      expect(peer.disconnected()).toBe(false);
      order.push("reconnected");
      const refresh = async () => {
        const inputs = await peer.refresh();
        await act(async () => updatePending(inputs));
        expect(view.root.findByType(Thread).props.pendingUserInputs).toEqual(inputs);
        return inputs.map((input) => ({ id: input.requestId, text: input.questions[0]!.question }));
      };
      const visible = () =>
        view.root.findAllByType("span").some((node) => node.children.includes(originalText));
      const drain = async () => {
        await act(async () => {
          if (timers.size) fire();
          await Promise.all(attempts);
        });
        expect(timers.size).toBe(0);
      };
      const pending = await refresh();
      order.push("refreshed");
      await drain();
      expect(attempts).toHaveLength(1);
      expect(peer.frames).toEqual([]);
      expect(peer.commands).toEqual([]);
      expect(await peer.refresh()).toEqual(view.root.findByType(Thread).props.pendingUserInputs);
      order.push("drained");
      if (mode === "pending") {
        expect(pending).toEqual([{ id: originalId, text: originalText }]);
        expect(visible()).toBe(true);
        await act(async () => view.root.findByProps({ "aria-keyshortcuts": "1" }).props.onClick());
        expect(view.root.findByProps({ "aria-keyshortcuts": "1" }).props["aria-pressed"]).toBe(
          true,
        );
        expect(attempts).toHaveLength(1);
        order.push("fresh-selected");
        await act(async () => {
          fire();
          expect(attempts).toHaveLength(2);
          expect((await attempts[1]!)._tag).toBe("Success");
        });
        const answer = {
          threadId: "manager",
          requestId: originalId,
          answers: { direction: "west" },
        };
        expect(peer.frames).toEqual([
          expect.objectContaining({
            tag: "orchestration.dispatchCommand",
            payload: expect.objectContaining({ ...answer, type: "thread.user-input.respond" }),
          }),
        ]);
        expect(await peer.events()).toEqual([
          expect.objectContaining({
            type: "thread.user-input-response-requested",
            payload: expect.objectContaining(answer),
          }),
        ]);
        order.push("applied");
        // The synthetic provider acknowledges the observed response.
        await peer.resolve();
        expect(await refresh()).toEqual([]);
        await drain();
        expect(attempts).toHaveLength(2);
        expect(visible()).toBe(false);
        order.push("resolved");
      }
      expect(home.frames).toEqual([]);
      expect(await home.events()).toEqual([]);
      const appliedIds = (await peer.events()).flatMap((event) =>
        event.type === "thread.user-input-response-requested" ? [event.payload.requestId] : [],
      );
      const reconnect = {
        events: order,
        originalId,
        originalText,
        pending,
        homeCommands: home.commands.length,
        peerCommands: peer.commands.length,
        appliedIds,
        visible: visible(),
      };
      console.info(mode, reconnect);
      return { ...loss, reconnect };
    } finally {
      await act(async () => view?.unmount());
      useThreadSelectionStore.setState(selection, true);
      useUiStateStore.setState(initial, true);
      vi.unstubAllGlobals();
    }
  });

it("delivers the mounted Sidebar async manager choice once through the peer provider reactor", async () => {
  await runJourney({ disconnectDuringDelay: false, asyncChoice: true });
});

it("routes the mounted Sidebar choice through the linked RPC to only the manager engine", async () => {
  await runJourney({ disconnectDuringDelay: false });
});
registerLossCase(runJourney);

const run = async (mode: Mode) => {
  const { reconnect } = await runJourney({ disconnectDuringDelay: true, mode });
  if (!reconnect) throw Error("Missing reconnect result");
  return reconnect;
};
registerResolved(run);
registerReplaced(run);
it("requires a fresh choice after reconnect and applies only that choice to the peer", async () => {
  const result = await run("pending");
  expect(result.events).toEqual([
    "selected",
    "disconnected",
    "attempted",
    "reconnected",
    "refreshed",
    "drained",
    "fresh-selected",
    "applied",
    "resolved",
  ]);
  expect(result.homeCommands).toBe(0);
  expect(result.peerCommands).toBe(1);
  expect(result.appliedIds).toEqual(["peer-request"]);
  expect(result.visible).toBe(false);
});
