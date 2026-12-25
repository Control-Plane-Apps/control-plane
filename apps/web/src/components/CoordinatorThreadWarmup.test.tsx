import { EnvironmentId } from "@cp/contracts";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
  phase: "connected",
  projects: [] as unknown[],
  threads: [] as unknown[],
  save: vi.fn(async (_input: unknown) => ({ _tag: "Success" }) as { _tag: string }),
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
  mocks.save.mockReset().mockResolvedValue({ _tag: "Success" });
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

it("caps how many it checks per machine", async () => {
  const ids = Array.from({ length: 20 }, (_, index) => `t${index}`);
  mocks.projects = ids.map(project);
  mocks.threads = ids.map((id) => thread(id));
  await render();
  await settle();
  expect(savedIds()[0]).toHaveLength(WARM_COORDINATOR_LIMIT);
});
