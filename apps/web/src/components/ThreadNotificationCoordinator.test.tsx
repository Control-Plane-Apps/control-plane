import type { ClientSettings } from "@t3tools/contracts/settings";
import * as Option from "effect/Option";
import { act } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({
  mode: "off" as ClientSettings["notificationMode"],
  inApp: true,
  active: { environmentId: "env-1", threadId: "other-thread" },
  focused: true,
  visible: "visible",
  live: true,
  detail: vi.fn(),
  completedAt: null as string | null,
  archivedAt: null as string | null,
  input: false,
  approval: false,
  sessionError: false,
  turnError: false,
  replyTo: null as string | null,
  quietThread: undefined as unknown,
  steered: false,
  coordinatorCompletedAt: undefined as string | null | undefined,
  add: vi.fn(
    (_toast: { title: string; description: string; actionProps: { onClick: () => void } }) =>
      "toast-1",
  ),
  notice: vi.fn((_notice: { onOpen: () => void }) => undefined),
  close: vi.fn(),
  navigate: vi.fn(),
  sound: vi.fn(),
  notification: vi.fn(function (_title: string, options: NotificationOptions) {
    return Object.assign(new EventTarget(), { tag: options.tag, close: vi.fn() });
  }),
}));

vi.mock("@effect/atom-react", () => ({
  useAtomValue: () => ({
    status: state.live ? "live" : "disconnected",
    snapshot: Option.some({
      projects: [
        {
          id: "project-1",
          title: "Personal",
          assistant: { coordinatorThreadId: "thread-coordinator" },
          schedules: [],
        },
      ],
      threads: [
        {
          id: "thread-1",
          projectId: "project-1",
          title: "Fix the login form",
          archivedAt: state.archivedAt,
          hasPendingUserInput: state.input,
          hasPendingApprovals: state.approval,
          session: state.sessionError ? { status: "error" } : null,
          latestTurn: {
            turnId: "turn-1",
            state: state.turnError ? "error" : state.completedAt ? "completed" : "running",
            completedAt: state.completedAt,
            ...(state.replyTo ? { replyTo: state.replyTo } : {}),
          },
        },
        // A Project coordinator whose turns are started by pushed results, never requests.
        ...(state.coordinatorCompletedAt === undefined
          ? []
          : [
              {
                id: "thread-coordinator",
                quietThread: state.quietThread,
                projectId: "project-1",
                title: "Personal",
                archivedAt: null,
                hasPendingUserInput: false,
                hasPendingApprovals: false,
                session: null,
                latestTurn: {
                  turnId: "turn-coordinator",
                  quiet: !!state.quietThread && !state.steered,
                  replyTo: state.steered ? "owner" : undefined,
                  assistantMessageId: "final",
                  state: state.coordinatorCompletedAt ? "completed" : "running",
                  completedAt: state.coordinatorCompletedAt,
                },
              },
            ]),
      ],
    }),
  }),
}));
vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => state.navigate,
  useParams: () => state.active,
}));
vi.mock("../hooks/useSettings", () => ({
  useClientSettings: (
    select: (
      settings: Pick<ClientSettings, "notificationMode" | "inAppNotificationsEnabled">,
    ) => unknown,
  ) => select({ notificationMode: state.mode, inAppNotificationsEnabled: state.inApp }),
  getClientSettings: () => ({ notificationMode: state.mode }),
}));
vi.mock("../state/environments", () => ({
  useEnvironments: () => ({ environments: [{ environmentId: "env-1" }] }),
}));
vi.mock("../state/threads", () => ({ peekCachedThread: state.detail }));
vi.mock("../state/shell", () => ({
  environmentShell: { stateValueAtom: vi.fn() },
}));
vi.mock("../threadNotifications", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../threadNotifications")>()),
  playNotificationSound: state.sound,
  setNotificationBadge: vi.fn(),
}));
vi.mock("../sidebarNotices", () => ({ addSidebarNotice: state.notice }));
vi.mock("./ui/toast", () => ({
  toastManager: { add: state.add, close: state.close },
}));

import { ThreadNotificationCoordinator } from "./ThreadNotificationCoordinator";

let renderer: ReactTestRenderer | undefined;

async function render() {
  await act(() => {
    if (renderer) renderer.update(<ThreadNotificationCoordinator />);
    else renderer = create(<ThreadNotificationCoordinator />);
  });
}

async function complete() {
  state.completedAt = "2026-09-13T10:00:00.000Z";
  await render();
}

beforeEach(() => {
  vi.clearAllMocks();
  state.detail.mockReturnValue(null);
  Object.assign(state, {
    mode: "off",
    inApp: true,
    active: { environmentId: "env-1", threadId: "other-thread" },
    focused: true,
    visible: "visible",
    live: true,
    completedAt: null,
    archivedAt: null,
    input: false,
    approval: false,
    sessionError: false,
    turnError: false,
    replyTo: null,
    coordinatorCompletedAt: undefined,
    quietThread: undefined,
    steered: false,
  });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("window", new EventTarget());
  vi.stubGlobal("document", {
    get visibilityState() {
      return state.visible;
    },
    hasFocus: () => state.focused,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  });
  vi.stubGlobal("Notification", Object.assign(state.notification, { permission: "granted" }));
});

afterEach(async () => {
  await act(() => renderer?.unmount());
  renderer = undefined;
  vi.unstubAllGlobals();
});

describe("thread notifications", () => {
  it("alerts once with system alerts off and opens the completed thread", async () => {
    await render();
    await complete();
    await render();
    expect(state.notice).toHaveBeenCalledTimes(1);
    expect(state.notice).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "Fix the login form",
        body: "Finished",
        countable: true,
        kind: "success",
      }),
    );
    state.notice.mock.calls[0]?.[0].onOpen();
    expect(state.navigate).toHaveBeenCalledWith({
      to: "/$environmentId/$threadId",
      params: { environmentId: "env-1", threadId: "thread-1" },
    });
    expect(state.notification).not.toHaveBeenCalled();
  });

  it.each(["active", "blurred", "hidden", "archived", "disabled"])(
    "does not show a completion notice for %s threads",
    async (condition) => {
      await render();
      if (condition === "active") state.active.threadId = "thread-1";
      if (condition === "blurred") state.focused = false;
      if (condition === "hidden") state.visible = "hidden";
      if (condition === "archived") state.archivedAt = "2026-09-13T09:00:00.000Z";
      if (condition === "disabled") state.inApp = false;
      await complete();
      expect(state.notice).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["input", "Input needed"],
    ["approval", "Approval needed"],
    ["sessionError", "Thread failed"],
    ["turnError", "Thread failed"],
  ] as const)("uses the same %s event for in-app and desktop alerts", async (event, title) => {
    state.mode = "notifications-and-sound";
    await render();
    state[event] = true;
    await render();
    await render();
    const failed = event === "sessionError" || event === "turnError";
    const alert = state.notice;
    expect(alert).toHaveBeenCalledTimes(1);
    expect(alert).toHaveBeenLastCalledWith(
      expect.objectContaining(
        failed
          ? { title: "Fix the login form", body: "Failed", kind: "failed" }
          : { title: "Fix the login form", kind: "needs-you" },
      ),
    );
    // Failures use the sidebar card too, never a separate toast.
    expect(state.add).not.toHaveBeenCalled();
    expect(state.sound).toHaveBeenCalledTimes(failed ? 1 : 0);
    expect(state.notification).not.toHaveBeenCalled();

    state[event] = false;
    await render();
    state.focused = false;
    state[event] = true;
    await render();
    await render();
    expect(alert).toHaveBeenCalledTimes(1);
    expect(state.notification).toHaveBeenCalledTimes(1);
    expect(state.notification).toHaveBeenCalledWith("Fix the login form", {
      body: `${title} · Personal`,
      tag: "env-1:thread-1",
      silent: true,
      icon: "/app-icon-192.png",
    });
  });

  it("keeps background desktop alerts when in-app notifications are disabled", async () => {
    state.focused = false;
    state.inApp = false;
    state.mode = "notifications";
    await render();
    await complete();
    expect(state.notice).not.toHaveBeenCalled();
    expect(state.notification).toHaveBeenCalledTimes(1);
    state.inApp = true;
    await render();
    expect(state.notice).not.toHaveBeenCalled();
  });

  it("does not replay a completion when opting in from all alerts off", async () => {
    state.inApp = false;
    await render();
    await complete();
    state.inApp = true;
    await render();
    expect(state.notice).not.toHaveBeenCalled();
  });

  it("compares the environment as well as the thread", async () => {
    state.active = { environmentId: "env-2", threadId: "thread-1" };
    await render();
    await complete();
    expect(state.notice).toHaveBeenCalledTimes(1);
  });

  it("keeps 200 automated completions quiet and alerts once for a blocking revision", async () => {
    state.coordinatorCompletedAt = null;
    const quiet = {
      revision: 0,
      history: [],
      readRevision: 0,
      activity: [{ turnId: "turn-coordinator" }],
      decisions: [],
      items: [],
      alertIds: [],
    };
    state.quietThread = quiet;
    await render();
    for (let i = 0; i < 200; i++) {
      state.coordinatorCompletedAt = new Date(Date.UTC(2026, 11, 19, 0, i)).toISOString();
      await render();
    }
    expect(state.notice).not.toHaveBeenCalled();
    state.quietThread = {
      ...quiet,
      revision: 1,
      alertIds: ["hold"],
      items: [
        {
          id: "hold",
          statusId: "hold",
          projectId: "project-1",
          kind: "blocking",
          text: "Release on hold",
          updatedAt: "2026-12-19T03:20:00Z",
        },
      ],
    };
    await render();
    await render();
    state.live = false;
    await render();
    state.live = true;
    await render();
    expect(state.notice).toHaveBeenCalledTimes(1);
    expect(state.notice).toHaveBeenCalledWith(expect.objectContaining({ body: "Release on hold" }));
  });

  it("alerts once for a direct steer on an automated request with a reply target", async () => {
    state.coordinatorCompletedAt = null;
    state.quietThread = {
      revision: 0,
      history: [],
      readRevision: 0,
      activity: [],
      decisions: [],
      items: [],
      alertIds: [],
    };
    await render();
    state.steered = true;
    state.coordinatorCompletedAt = "2026-12-20T00:00:00Z";
    await render();
    await render();
    expect(state.notice).toHaveBeenCalledTimes(1);
  });

  it("does not replay completed threads on first load or reconnect", async () => {
    await complete();
    state.live = false;
    await render();
    state.live = true;
    await render();
    expect(state.notice).not.toHaveBeenCalled();
  });

  it("keeps foreground sidebar notices silent", async () => {
    state.mode = "notifications-and-sound";
    await render();
    await complete();
    expect(state.sound).not.toHaveBeenCalled();
    expect(state.notice).toHaveBeenCalledTimes(1);
    expect(state.notification).not.toHaveBeenCalled();
  });

  describe("turns a manager requested", () => {
    beforeEach(() => {
      state.mode = "notifications-and-sound";
      state.replyTo = "thread-coordinator";
    });

    it("does not alert for the requested completion, but does for a later one", async () => {
      await render();
      await complete();
      expect(state.notice).not.toHaveBeenCalled();
      expect(state.sound).not.toHaveBeenCalled();

      state.replyTo = null;
      state.completedAt = null;
      await render();
      state.completedAt = "2026-09-13T10:05:00.000Z";
      await render();
      expect(state.notice).toHaveBeenCalledTimes(1);
      expect(state.notice).toHaveBeenLastCalledWith(
        expect.objectContaining({ title: "Fix the login form", kind: "success" }),
      );
    });

    it("still alerts when a requested turn needs approval", async () => {
      await render();
      state.approval = true;
      await render();
      expect(state.notice).toHaveBeenCalledTimes(1);
      expect(state.notice).toHaveBeenLastCalledWith(
        expect.objectContaining({ title: "Fix the login form", kind: "needs-you" }),
      );
    });

    const detail = {
      messages: [
        {
          id: "final",
          role: "assistant",
          turnId: "turn-coordinator",
          streaming: false,
          text: "**Reports ready.**\nBoth projects passed.",
        },
      ],
      activities: [],
    };

    it("uses the same turn's cached reply and project for a background Mac alert", async () => {
      state.focused = false;
      state.coordinatorCompletedAt = null;
      await render();
      state.detail.mockReturnValue(detail);
      state.coordinatorCompletedAt = "2026-09-13T10:01:00.000Z";
      await render();
      expect(state.detail).toHaveBeenCalledWith("env-1", "thread-coordinator");
      expect(state.notification).toHaveBeenCalledWith(
        "Reports ready",
        expect.objectContaining({ body: "Personal" }),
      );
    });

    it("alerts for the coordinator's reply instead of the agent's result", async () => {
      state.coordinatorCompletedAt = null;
      await render();
      state.completedAt = "2026-09-13T10:00:00.000Z";
      state.coordinatorCompletedAt = "2026-09-13T10:01:00.000Z";
      await render();
      state.detail.mockReturnValue(detail);
      await render();
      expect(state.notice).toHaveBeenCalledTimes(1);
      expect(state.notice).toHaveBeenLastCalledWith(
        expect.objectContaining({ title: "Personal", body: "New reply", kind: "success" }),
      );
    });
  });

  it("keeps system alerts when the app is in the background", async () => {
    state.mode = "notifications";
    state.focused = false;
    await render();
    await complete();
    expect(state.notice).not.toHaveBeenCalled();
    expect(state.notification).toHaveBeenCalledWith("Fix the login form", {
      body: "Personal",
      tag: "env-1:thread-1",
      silent: true,
      icon: "/app-icon-192.png",
    });
  });

  it("omits notification icon on macOS desktop so Notification Center uses the bundle icon without duplicating it", async () => {
    vi.stubGlobal(
      "window",
      Object.assign(new EventTarget(), {
        desktopBridge: { getClientPlatform: () => "darwin" },
      }),
    );
    state.mode = "notifications";
    state.focused = false;
    await render();
    await complete();
    expect(state.notification).toHaveBeenCalledWith("Fix the login form", {
      body: "Personal",
      tag: "env-1:thread-1",
      silent: true,
    });
  });

  it.each(["win32", "linux"] as const)(
    "includes the Control Plane icon on %s desktop notifications",
    async (platform) => {
      vi.stubGlobal(
        "window",
        Object.assign(new EventTarget(), {
          desktopBridge: { getClientPlatform: () => platform },
        }),
      );
      state.mode = "notifications";
      state.focused = false;
      await render();
      await complete();
      expect(state.notification).toHaveBeenCalledWith("Fix the login form", {
        body: "Personal",
        tag: "env-1:thread-1",
        silent: true,
        icon: "/app-icon-192.png",
      });
    },
  );
});
