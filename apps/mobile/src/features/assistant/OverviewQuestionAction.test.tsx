import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { act, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import type { LinkedStatusComposer } from "./LinkedStatusComposer";
import { OverviewQuestionAction } from "./OverviewQuestionAction";

const mock = vi.hoisted(() => ({
  open: vi.fn(),
  tag: vi.fn(),
  send: vi.fn(),
  uuid: vi.fn(),
  press: () => {},
  composer: null as ComponentProps<typeof LinkedStatusComposer> | null,
}));

vi.mock("react-native", () => ({ Alert: { alert: vi.fn() } }));
vi.mock("../../lib/uuid", () => ({ uuidv4: mock.uuid }));
vi.mock("../../state/server", () => ({ serverEnvironment: { assistantNeedsYouReply: {} } }));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => mock.send }));
vi.mock("./useNeedsYouActions", () => ({ useOpenThread: () => mock.open }));
vi.mock("../status/statusReplyStore", () => ({ setStatusReplyTag: mock.tag }));
vi.mock("../status/StatusReplyAction", () => ({
  StatusReplyAction: ({ onPress }: { onPress: () => void }) => {
    mock.press = onPress;
    return null;
  },
}));
vi.mock("./LinkedStatusComposer", () => ({
  LinkedStatusComposer: (props: ComponentProps<typeof LinkedStatusComposer>) => {
    mock.composer = props;
    return null;
  },
}));

const source: ComponentProps<typeof OverviewQuestionAction> = {
  homeId: EnvironmentId.make("home"),
  environmentId: EnvironmentId.make("owner"),
  projectId: ProjectId.make("site"),
  coordinatorThreadId: ThreadId.make("coordinator"),
  machineLabel: "Studio",
  direct: true,
  status: {
    id: "export",
    title: "Report export",
    summary: "Sample is ready",
    state: "needs-you",
    updatedAt: "2026-12-01T12:00:00Z",
    decision: {
      openedAt: "2026-12-01T12:00:00Z",
      question: "Which paper size?",
      recommendation: "Use A4",
    },
  },
};

let root: Root;
beforeEach(() => {
  vi.clearAllMocks();
  mock.composer = null;
  const document = Object.assign(new EventTarget(), { nodeType: 9 });
  vi.stubGlobal("document", document);
  vi.stubGlobal("window", { document, HTMLIFrameElement: EventTarget });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = Object.assign(new EventTarget(), {
    nodeType: 1,
    tagName: "DIV",
    namespaceURI: "http://www.w3.org/1999/xhtml",
    ownerDocument: document,
  });
  root = createRoot(container as unknown as HTMLElement);
});
afterEach(async () => {
  await act(() => root.unmount());
  vi.unstubAllGlobals();
});

it("directly opens the owning coordinator with an unversioned asking tag", async () => {
  await act(() => root.render(<OverviewQuestionAction {...source} />));
  await act(() => mock.press());
  expect(mock.open).toHaveBeenCalledExactlyOnceWith(
    source.environmentId,
    source.coordinatorThreadId,
  );
  expect(mock.tag).toHaveBeenCalledExactlyOnceWith(expect.any(String), {
    title: "Report export",
    statusId: "export",
    asking: true,
  });
  expect(mock.send).not.toHaveBeenCalled();
});

it("relays a question with a stable id on retry and a new id for a second question", async () => {
  mock.uuid
    .mockReturnValueOnce("04dee736-a3ca-42c3-a0aa-63fe13ae96b9")
    .mockReturnValueOnce("03026556-b660-4846-a5a5-56428b27526e");
  mock.send.mockRejectedValueOnce(new Error("Disconnected")).mockResolvedValue({ _tag: "Success" });
  await act(() => root.render(<OverviewQuestionAction {...source} direct={false} />));
  await act(() => mock.press());
  expect(mock.composer?.asking).toBe(true);
  expect(await mock.composer!.onSend("Which customers use A4?")).toBe(false);
  expect(await mock.composer!.onSend("Which customers use A4?")).toBe(true);
  await act(() => mock.composer!.onClose());
  await act(() => mock.press());
  expect(await mock.composer!.onSend("Which customers use A4?")).toBe(true);
  const [first, retry, second] = mock.send.mock.calls.map(([request]) => request);
  expect(first).toEqual({
    environmentId: source.homeId,
    input: {
      environmentId: source.environmentId,
      projectId: source.projectId,
      coordinatorThreadId: source.coordinatorThreadId,
      statusId: "export",
      text: "Which customers use A4?",
      questionId: "04dee736-a3ca-42c3-a0aa-63fe13ae96b9",
    },
  });
  expect(retry).toEqual(first);
  expect(second).toEqual({
    ...first,
    input: { ...first.input, questionId: "03026556-b660-4846-a5a5-56428b27526e" },
  });
  expect(mock.open).not.toHaveBeenCalled();
});
