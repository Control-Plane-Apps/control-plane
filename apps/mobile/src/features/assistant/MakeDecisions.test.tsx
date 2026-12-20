import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { act, useSyncExternalStore, type PropsWithChildren } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { appAtomRegistry } from "../../state/atom-registry";
import {
  pendingNeedsYouKeysAtom,
  sentNeedsYouKey,
  submitDecision,
  sentNeedsYouKeysAtom,
} from "../../state/decision-delivery";
import { DecisionDeck } from "./MakeDecisions";
import type { NeedsYouItem } from "./useMobileNeedsYou";

const ui = vi.hoisted(() => ({
  other: () => {},
  recommend: () => {},
  otherDisabled: false,
  recommendationDisabled: false,
  input: vi.fn(),
  send: async () => {},
  type: (_text: string) => {},
  value: "",
  wrap: ({ children }: PropsWithChildren) => children,
}));
vi.mock("react-native", () => ({
  View: ui.wrap,
  Modal: ui.wrap,
  KeyboardAvoidingView: ui.wrap,
  Platform: { OS: "ios" },
  Alert: { alert: vi.fn() },
  Pressable: (props: { accessibilityLabel: string; onPress: typeof ui.send }) => {
    if (props.accessibilityLabel === "Send reply") ui.send = props.onPress;
    return null;
  },
}));
vi.mock("../../components/AppText", () => ({
  AppText: () => null,
  AppTextInput: (props: { value: string; onChangeText: typeof ui.type }) => {
    ui.input();
    ui.value = props.value;
    ui.type = props.onChangeText;
    return null;
  },
}));
vi.mock("../../components/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../../components/AppSymbolGlyph", () => ({ AppGlyph: () => null }));
vi.mock("../../components/ProjectMark", () => ({ ProjectMark: () => null }));
vi.mock("../../native/T3KeyboardCommands", () => ({ T3KeyboardCommands: ui.wrap }));
vi.mock("../threads/ComposerReplyBar", () => ({ ReplyBar: () => null }));
vi.mock("./OverviewQuestionAction", () => ({ OverviewQuestionAction: () => null }));
vi.mock("../status/statusUi", () => ({
  RaisedCard: ui.wrap,
  ChatPill: ({
    label,
    onPress,
    disabled,
  }: {
    label: string;
    onPress: typeof ui.other;
    disabled: boolean;
  }) => {
    if (label === "Other") {
      ui.other = onPress;
      ui.otherDisabled = disabled;
    } else {
      ui.recommend = onPress;
      ui.recommendationDisabled = disabled;
    }
    return null;
  },
}));
vi.mock("./useMobileNeedsYou", () => ({
  sentNeedsYouKey: (item: NeedsYouItem) => sentNeedsYouKey(item),
}));
vi.mock("./useNeedsYouActions", () => ({
  usePendingNeedsYouKeys: () =>
    useSyncExternalStore(
      (notify) => appAtomRegistry.subscribe(pendingNeedsYouKeysAtom, notify),
      () => appAtomRegistry.get(pendingNeedsYouKeysAtom),
    ),
  useSentNeedsYouKeys: () =>
    useSyncExternalStore(
      (notify) => appAtomRegistry.subscribe(sentNeedsYouKeysAtom, notify),
      () => appAtomRegistry.get(sentNeedsYouKeysAtom),
    ),
}));

let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  appAtomRegistry.set(sentNeedsYouKeysAtom, new Set<string>());
  ui.input.mockClear();
  const document = Object.assign(new EventTarget(), { nodeType: 9 });
  vi.stubGlobal("document", document);
  vi.stubGlobal("window", { document, HTMLIFrameElement: EventTarget });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  root = createRoot(
    Object.assign(new EventTarget(), {
      nodeType: 1,
      tagName: "DIV",
      namespaceURI: "http://www.w3.org/1999/xhtml",
      ownerDocument: document,
    }) as unknown as HTMLElement,
  );
});
afterEach(async () => {
  await act(() => root.unmount());
  vi.unstubAllGlobals();
});

const openedAt = "2026-12-20T01:00:00.000Z";
const environmentId = EnvironmentId.make("remote");
const projectId = ProjectId.make("p");
const item: NeedsYouItem = {
  homeId: EnvironmentId.make("home"),
  environmentId,
  projectId,
  coordinatorThreadId: ThreadId.make("owner"),
  projectTitle: "Site",
  machineLabel: "Remote",
  direct: false,
  canAsk: false,
  stale: false,
  project: { id: projectId, environmentId, title: "Site", workspaceRoot: null },
  status: {
    id: "launch",
    title: "Launch",
    state: "needs-you",
    summary: "Ready",
    updatedAt: openedAt,
    decision: { question: "Where?", recommendation: "Everywhere", openedAt },
  },
};

function setup() {
  const close = vi.fn();
  const result = Promise.withResolvers<void>();
  const deliver = vi.fn().mockReturnValueOnce(result.promise).mockResolvedValue(undefined);
  const answer = (question: NeedsYouItem, body: string) =>
    submitDecision(sentNeedsYouKey(question), () => deliver(question, body)).catch(() => false);
  const render = (selected: NeedsYouItem = item) =>
    act(() =>
      root.render(
        <DecisionDeck
          items={[selected]}
          actions={{ answer, reply: vi.fn(), open: vi.fn() }}
          focused={{ position: 1, total: 1, changed: false }}
          onClose={close}
        />,
      ),
    );
  return { result, render, deliver, close };
}
it("keeps Other text and the focused version on delayed failure until a successful retry", async () => {
  const { render, close, result, deliver } = setup();
  await render();
  await act(() => ui.other());
  await act(() => ui.type("Boise only"));
  let sending: Promise<void> | undefined;
  await act(() => {
    sending = ui.send();
  });
  await act(() => ui.send());
  expect(deliver).toHaveBeenCalledTimes(1);
  expect(close).not.toHaveBeenCalled();
  await act(async () => {
    result.reject(new Error("offline"));
    await sending;
  });
  expect(close).not.toHaveBeenCalled();
  expect(ui.value).toBe("Boise only");
  await act(() => ui.send());
  expect(deliver.mock.calls).toEqual([
    [item, "Boise only"],
    [item, "Boise only"],
  ]);
  expect(close).toHaveBeenCalledOnce();
});

it("blocks both actions immediately and restores them on failed recommendation delivery", async () => {
  const { render, close, result, deliver } = setup();
  await render();
  await act(() => {
    ui.recommend();
    ui.other();
  });
  expect(ui.recommendationDisabled).toBe(true);
  expect(ui.otherDisabled).toBe(true);
  expect(ui.input).not.toHaveBeenCalled();
  await act(() => {
    ui.recommend();
    ui.other();
  });
  expect(deliver).toHaveBeenCalledTimes(1);
  await act(async () => {
    result.reject(new Error("offline"));
  });
  expect(ui.recommendationDisabled).toBe(false);
  expect(ui.otherDisabled).toBe(false);
  expect(close).not.toHaveBeenCalled();
  await act(() => ui.other());
  expect(ui.input).toHaveBeenCalled();
});

it("keeps a newer question's editor when a previous recommendation succeeds", async () => {
  const { render, close, result, deliver } = setup();
  await render();
  await act(() => ui.recommend());
  const updated = {
    ...item,
    status: {
      ...item.status,
      decision: { ...item.status.decision, openedAt: "2026-12-20T01:01:00.000Z" },
    },
  };
  await render(updated);
  expect(ui.recommendationDisabled).toBe(false);
  expect(ui.otherDisabled).toBe(false);
  await act(() => ui.other());
  await act(() => ui.type("Keep it local"));
  await act(async () => {
    result.resolve();
  });
  expect(close).not.toHaveBeenCalled();
  await act(() => ui.type("Keep it local for now"));
  await act(() => ui.send());
  expect(deliver).toHaveBeenLastCalledWith(updated, "Keep it local for now");
  expect(close).toHaveBeenCalledOnce();
});
