import { EnvironmentId } from "@t3tools/contracts";
import { act } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { OpenInPicker } from "./OpenInPicker";

const local = vi.fn();
const remote = vi.fn();
const prefer = vi.fn();
let mode: "local-exec" | "remote-links" | "remote-unavailable";
vi.mock("~/state/use-atom-command", () => ({ useAtomCommand: () => local }));
vi.mock("~/state/shell", () => ({ shellEnvironment: {} }));
vi.mock("~/state/environments", () => ({ useEnvironment: () => ({ label: "Studio" }) }));
vi.mock("~/editorPreferences", () => ({ usePreferredEditor: () => ["vscode", prefer] }));
vi.mock("~/remoteOpen", () => ({
  useRemoteOpenState: () => ({ mode, host: { host: "studio" } }),
  useRemoteCapableEditors: () => ["vscode"],
  useRemoteOpenHint: () => [true, vi.fn()],
  openRemoteEditorUrl: (url: string) => remote(url),
}));
vi.mock("../ui/button", () => ({ Button: "button" }));

const environmentId = EnvironmentId.make("fixture");
let renderer: ReactTestRenderer;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("navigator", { platform: "MacIntel" });
  vi.clearAllMocks();
});
afterEach(() => {
  act(() => renderer.unmount());
  vi.unstubAllGlobals();
});

function destinations() {
  act(() => {
    renderer = create(
      <OpenInPicker
        variant="panel"
        enableShortcut={false}
        environmentId={environmentId}
        keybindings={[]}
        availableEditors={["vscode", "file-manager"]}
        openInCwd="/fixture/review"
      />,
    );
  });
  return renderer.root.findAllByType("button");
}

it("uses the active workspace for the local file manager", () => {
  mode = "local-exec";
  const buttons = destinations();
  expect(buttons).toHaveLength(2);
  buttons[1]!.props.onClick();
  expect(local).toHaveBeenCalledWith({
    environmentId,
    input: { cwd: "/fixture/review", editor: "file-manager" },
  });
  expect(remote).not.toHaveBeenCalled();
});

it("offers only remote-capable editors and waits for a successful open to save preference", async () => {
  mode = "remote-links";
  remote.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  const buttons = destinations();
  expect(buttons).toHaveLength(1);
  await act(async () => buttons[0]!.props.onClick());
  expect(prefer).not.toHaveBeenCalled();
  await act(async () => buttons[0]!.props.onClick());
  expect(prefer).toHaveBeenCalledWith("vscode");
  expect(remote).toHaveBeenCalledWith(expect.stringContaining("studio"));
  expect(local).not.toHaveBeenCalled();
});

it("never falls back to local execution without a remote route", () => {
  mode = "remote-unavailable";
  expect(destinations()).toHaveLength(0);
  expect(renderer.root.findByType("p").children.join("")).toContain("No SSH route to Studio");
});
