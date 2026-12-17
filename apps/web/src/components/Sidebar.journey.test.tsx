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

import * as NodeFS from "node:fs";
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
const lines = NodeFS.readFileSync(new URL("./ChatView.tsx", import.meta.url), "utf8").split("\n");
const hooks = [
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
import { withJourneyConnections, type Connections } from "../../../server/src/s4Journey.testHelper";
import { ThreadErrorBanner } from "./chat/ThreadErrorBanner";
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

const runJourney = ({ disconnectDuringDelay }: { disconnectDuringDelay: boolean }) =>
  withJourneyConnections(async (connections) => {
    const { home, peer } = connections;
    const attempts: Attempts = [];
    const root = createRootRoute();
    const route = createRoute({
      getParentRoute: () => root,
      path: "/$environmentId/$threadId",
      component: function Screen() {
        const { environmentId, threadId } = route.useParams();
        const site = connections.lookup(environmentId);
        if (!site || site.threadId !== threadId) throw Error("Unknown thread");
        return (
          <RegistryContext.Provider value={connections.registry}>
            <Sidebar />
            <Thread
              key={threadId}
              environmentId={environmentId}
              id={threadId}
              pendingUserInputs={site.pendingUserInputs}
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
        if (id) timers.delete(id);
      };
      const option = () => view.root.findByProps({ "aria-keyshortcuts": "2" });
      await act(async () => option().props.onClick());
      const selected = option().props["aria-pressed"] === true;
      expect(selected).toBe(true);
      expect(attempts).toHaveLength(0);
      const site = connections.lookup(view.root.findByType(Thread).props.environmentId)!;
      if (disconnectDuringDelay) await site.disconnect();
      const disconnectedBeforeSubmit = site.disconnected() && attempts.length === 0;
      expect(timers.size).toBe(1);
      await act(async () => {
        timers.get(1)!();
        expect(attempts).toHaveLength(1);
        const result = await attempts[0]!;
        expect(result._tag).toBe(disconnectDuringDelay ? "Failure" : "Success");
      });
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
        expect(events).toEqual([
          expect.objectContaining({
            type: "thread.user-input-response-requested",
            payload: expect.objectContaining(answer),
          }),
        ]);
      }
      const spans = view.root.findAllByType("span");
      const visibleError =
        spans
          .flatMap((node) => node.children)
          .find((child) => typeof child === "string" && child.includes("not connected")) ?? null;
      return {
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
    } finally {
      await act(async () => view?.unmount());
      useThreadSelectionStore.setState(selection, true);
      useUiStateStore.setState(initial, true);
      vi.unstubAllGlobals();
    }
  });
it("routes the mounted Sidebar choice through the linked RPC to only the manager engine", async () => {
  await runJourney({ disconnectDuringDelay: false });
});
registerLossCase(runJourney);
