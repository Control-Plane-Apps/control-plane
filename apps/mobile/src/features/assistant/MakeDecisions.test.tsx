import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { act, useSyncExternalStore, type PropsWithChildren } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { appAtomRegistry } from "../../state/atom-registry";
import { submitDecision, sentNeedsYouKeysAtom } from "../../state/decision-delivery";
import { DecisionDeck } from "./MakeDecisions";
import type { NeedsYouItem } from "./useMobileNeedsYou";

const ui = vi.hoisted(() => ({
  other: () => {},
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
  ChatPill: ({ label, onPress }: { label: string; onPress: typeof ui.other }) => {
    if (label === "Other") ui.other = onPress;
    return null;
  },
}));
vi.mock("./useMobileNeedsYou", () => ({
  sentNeedsYouKey: (item: NeedsYouItem) => item.status.decision.openedAt,
}));
vi.mock("./useNeedsYouActions", () => ({
  useSentNeedsYouKeys: () =>
    useSyncExternalStore(
      (notify) => appAtomRegistry.subscribe(sentNeedsYouKeysAtom, notify),
      () => appAtomRegistry.get(sentNeedsYouKeysAtom),
    ),
}));

it("keeps Other text and the focused version on delayed failure until a successful retry", async () => {
  const document = Object.assign(new EventTarget(), { nodeType: 9 });
  vi.stubGlobal("document", document);
  vi.stubGlobal("window", { document, HTMLIFrameElement: EventTarget });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const root = createRoot(
    Object.assign(new EventTarget(), {
      nodeType: 1,
      tagName: "DIV",
      namespaceURI: "http://www.w3.org/1999/xhtml",
      ownerDocument: document,
    }) as unknown as HTMLElement,
  );
  try {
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
    const close = vi.fn();
    const result = Promise.withResolvers<void>();
    const deliver = vi.fn().mockReturnValueOnce(result.promise).mockResolvedValue(undefined);
    const answer = (question: NeedsYouItem, body: string) =>
      submitDecision(question.status.decision.openedAt, () => deliver(question, body)).catch(
        () => false,
      );
    await act(() =>
      root.render(
        <DecisionDeck
          items={[item]}
          actions={{ answer, reply: vi.fn(), open: vi.fn() }}
          focused={{ position: 1, total: 1, changed: false }}
          onClose={close}
        />,
      ),
    );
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
  } finally {
    await act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});
