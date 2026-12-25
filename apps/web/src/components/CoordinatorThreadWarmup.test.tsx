import { EnvironmentId } from "@cp/contracts";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
  phase: "connected",
  projects: [] as unknown[],
  threads: [] as unknown[],
  save: vi.fn(async (_input: unknown): Promise<{ _tag: string; value?: string[] }> => ({
    _tag: "Success",
    value: [],
  })),
}));
vi.mock("../state/entities", () => ({
  useProjects: () => mocks.projects,
  useThreadShells: () => mocks.threads,
}));
vi.mock("../state/environments", () => ({
  useEnvironments: () => ({
    environments: [{ environmentId: "mac", connection: { phase: mocks.phase } }],
  }),
}));
vi.mock("../state/threads", () => ({ saveMissingThreadCopies: {} }));
vi.mock("../state/use-atom-command", () => ({ useAtomCommand: () => mocks.save }));

import {
  CoordinatorThreadWarmup,
  WARM_COORDINATOR_LIMIT,
  WARM_DELAY_MS,
  WARM_RETRY_DELAYS_MS,
} from "./CoordinatorThreadWarmup";

const mac = EnvironmentId.make("mac");
const thread = (id: string, updatedAt = "2026-12-01T00:00:00.000Z") => ({
  id,
  environmentId: mac,
  archivedAt: null,
  updatedAt,
});
const project = (id: string) => ({
  id: `project-${id}`,
  environmentId: mac,
  assistant: { coordinatorThreadId: id },
});

let renderer: ReactTestRenderer | null = null;
const render = () =>
  act(async () => {
    if (renderer) renderer.update(<CoordinatorThreadWarmup />);
    else renderer = create(<CoordinatorThreadWarmup />);
  });
const settle = () => act(async () => void (await vi.advanceTimersByTimeAsync(WARM_DELAY_MS)));
const savedIds = () =>
  mocks.save.mock.calls.map(
    ([call]) => (call as { input: { threadIds: string[] } }).input.threadIds,
  );

beforeEach(() => {
  vi.useFakeTimers();
  mocks.phase = "connected";
  mocks.projects = [project("a"), project("b")];
  mocks.threads = [thread("a"), thread("b"), thread("ordinary")];
  mocks.save.mockReset().mockResolvedValue({ _tag: "Success", value: [] });
});
afterEach(() => {
  act(() => renderer?.unmount());
  renderer = null;
  vi.useRealTimers();
});

it("checks each coordinator once, however often threads update", async () => {
  await render();
  expect(mocks.save).not.toHaveBeenCalled();
  await settle();
  expect(savedIds()).toEqual([["a", "b"]]);

  mocks.threads = [thread("a"), thread("b", "2026-12-02T00:00:00.000Z")];
  await render();
  await settle();
  expect(mocks.save).toHaveBeenCalledTimes(1);

  mocks.projects = [...mocks.projects, project("c")];
  mocks.threads = [...mocks.threads, thread("c")];
  await render();
  await settle();
  expect(savedIds()).toEqual([["a", "b"], ["c"]]);
});

it("waits for the machine and tries again after a dropped connection", async () => {
  mocks.phase = "connecting";
  await render();
  await settle();
  expect(mocks.save).not.toHaveBeenCalled();

  mocks.save.mockResolvedValueOnce({ _tag: "Failure" });
  mocks.phase = "connected";
  await render();
  await settle();
  mocks.phase = "reconnecting";
  await render();
  mocks.phase = "connected";
  await render();
  await settle();
  expect(savedIds()).toEqual([
    ["a", "b"],
    ["a", "b"],
  ]);
});

it("caps the threads per machine for the whole run", async () => {
  const ids = Array.from({ length: 20 }, (_, index) => `t${index}`);
  mocks.projects = ids.map(project);
  mocks.threads = ids.map((id) => thread(id));
  await render();
  await settle();
  // Other coordinators become the recent ones.
  mocks.threads = ids.map((id, index) =>
    thread(id, `2026-12-02T00:00:${String(index).padStart(2, "0")}.000Z`),
  );
  await render();
  await settle();
  expect(savedIds()).toHaveLength(1);
  expect(savedIds()[0]).toHaveLength(WARM_COORDINATOR_LIMIT);
});

it("runs one batch at a time", async () => {
  let finish = (_result: { _tag: string; value?: string[] }) => {};
  mocks.save.mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)));
  await render();
  await settle();
  mocks.projects = [...mocks.projects, project("c")];
  mocks.threads = [...mocks.threads, thread("c")];
  await render();
  await settle();
  expect(savedIds()).toEqual([["a", "b"]]);

  await act(async () => finish({ _tag: "Success", value: [] }));
  await settle();
  expect(savedIds()).toEqual([["a", "b"], ["c"]]);
});

it("retries only the threads that did not arrive, a few times", async () => {
  mocks.save.mockResolvedValue({ _tag: "Success", value: ["b"] });
  await render();
  await settle();
  await settle();
  expect(savedIds()).toEqual([["a", "b"], ["b"]]);
  await act(async () => void (await vi.advanceTimersByTimeAsync(WARM_RETRY_DELAYS_MS[1]! - 1)));
  expect(savedIds()).toHaveLength(2);
  await act(async () => void (await vi.advanceTimersByTimeAsync(3_600_000)));
  expect(savedIds()).toEqual([["a", "b"], ["b"], ["b"]]);
});

it("retries a failure that lands after the reconnect", async () => {
  let finish = (_result: { _tag: string }) => {};
  mocks.save.mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)));
  await render();
  await settle();
  mocks.phase = "reconnecting";
  await render();
  mocks.phase = "connected";
  await render();
  await settle();
  await act(async () => finish({ _tag: "Failure" }));
  expect(mocks.save).toHaveBeenCalledTimes(1);
  await settle();
  expect(mocks.save).toHaveBeenCalledTimes(2);
});
