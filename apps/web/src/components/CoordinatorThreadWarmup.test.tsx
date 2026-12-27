import { EnvironmentId } from "@cp/contracts";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
  phase: "connected",
  machines: ["mac"],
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
    environments: mocks.machines.map((environmentId) => ({
      environmentId,
      connection: { phase: mocks.phase },
    })),
  }),
}));
vi.mock("../state/threads", () => ({ saveMissingThreadCopies: {} }));
vi.mock("../state/use-atom-command", () => ({ useAtomCommand: () => mocks.save }));

import {
  CoordinatorThreadWarmup,
  WARM_COORDINATOR_LIMIT,
  WARM_DELAY_MS,
  WARM_RETRY_DELAYS_MS,
  WARM_TIME_LIMIT_MS,
} from "./CoordinatorThreadWarmup";

const mac = EnvironmentId.make("mac");
const thread = (id: string, updatedAt = "2026-12-01T00:00:00.000Z", environmentId = mac) => ({
  id,
  environmentId,
  archivedAt: null,
  updatedAt,
});
const project = (id: string, environmentId = mac) => ({
  id: `project-${id}`,
  environmentId,
  assistant: { coordinatorThreadId: id },
});

let renderer: ReactTestRenderer | null = null;
const render = () =>
  act(async () => {
    if (renderer) renderer.update(<CoordinatorThreadWarmup />);
    else renderer = create(<CoordinatorThreadWarmup />);
  });
const settle = () => act(async () => void (await vi.advanceTimersByTimeAsync(WARM_DELAY_MS)));
/** Threads asked for, in order. Every call carries exactly one. */
const savedIds = () =>
  mocks.save.mock.calls.map(([call]) => {
    const { threadIds } = (call as { input: { threadIds: string[] } }).input;
    expect(threadIds).toHaveLength(1);
    return threadIds[0]!;
  });

beforeEach(() => {
  vi.useFakeTimers();
  mocks.phase = "connected";
  mocks.machines = ["mac"];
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
  expect(savedIds()).toEqual(["a", "b"]);

  mocks.threads = [thread("a"), thread("b", "2026-12-02T00:00:00.000Z")];
  await render();
  await settle();
  expect(mocks.save).toHaveBeenCalledTimes(2);

  mocks.projects = [...mocks.projects, project("c")];
  mocks.threads = [...mocks.threads, thread("c")];
  await render();
  await settle();
  expect(savedIds()).toEqual(["a", "b", "c"]);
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
  // First tries go ahead of the retry.
  expect(savedIds()).toEqual(["a", "b", "a"]);
});

it("caps the threads per machine for the whole run", async () => {
  const ids = Array.from({ length: 20 }, (_, index) => `t${index}`);
  mocks.projects = ids.map((id) => project(id));
  mocks.threads = ids.map((id) => thread(id));
  await render();
  await settle();
  // Other coordinators become the recent ones.
  mocks.threads = ids.map((id, index) =>
    thread(id, `2026-12-02T00:00:${String(index).padStart(2, "0")}.000Z`),
  );
  await render();
  await settle();
  expect(savedIds()).toHaveLength(WARM_COORDINATOR_LIMIT);
});

it("runs one download at a time", async () => {
  let finish = (_result: { _tag: string; value?: string[] }) => {};
  mocks.save.mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)));
  await render();
  await settle();
  mocks.projects = [...mocks.projects, project("c")];
  mocks.threads = [...mocks.threads, thread("c")];
  await render();
  await settle();
  expect(savedIds()).toEqual(["a"]);

  await act(async () => finish({ _tag: "Success", value: [] }));
  await settle();
  expect(savedIds()).toEqual(["a", "b", "c"]);
});

it("retries only the threads that did not arrive, a few times", async () => {
  mocks.save.mockImplementation(async (call) => ({
    _tag: "Success",
    value: (call as { input: { threadIds: string[] } }).input.threadIds.filter((id) => id === "b"),
  }));
  await render();
  await settle();
  await settle();
  expect(savedIds()).toEqual(["a", "b", "b"]);
  await act(async () => void (await vi.advanceTimersByTimeAsync(WARM_RETRY_DELAYS_MS[1]! - 1)));
  expect(savedIds()).toHaveLength(3);
  await act(async () => void (await vi.advanceTimersByTimeAsync(3_600_000)));
  expect(savedIds()).toEqual(["a", "b", "b", "b"]);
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
  expect(savedIds()).toEqual(["a", "b", "a"]);
});

it("takes turns between machines, and retries after every first try", async () => {
  const pc = EnvironmentId.make("pc");
  mocks.machines = ["mac", "pc"];
  mocks.projects = [project("a"), project("b"), project("c", pc), project("d", pc)];
  mocks.threads = [
    thread("a"),
    thread("b"),
    thread("c", undefined, pc),
    thread("d", undefined, pc),
  ];
  // Each download from the first machine times out.
  mocks.save.mockImplementation((call) => {
    const { environmentId, input } = call as {
      environmentId: string;
      input: { threadIds: string[] };
    };
    return environmentId === "mac"
      ? new Promise((resolve) =>
          setTimeout(() => resolve({ _tag: "Success", value: input.threadIds }), 6_000),
        )
      : Promise.resolve({ _tag: "Success", value: [] });
  });
  await render();
  await act(async () => void (await vi.advanceTimersByTimeAsync(30_000)));
  expect(savedIds()).toEqual(["a", "c", "b", "d", "a", "b"]);
});

it("moves on from a download that never ends", async () => {
  mocks.save.mockImplementationOnce(() => new Promise(() => {}));
  await render();
  await settle();
  await act(async () => void (await vi.advanceTimersByTimeAsync(WARM_TIME_LIMIT_MS - 1)));
  expect(savedIds()).toEqual(["a"]);
  await act(async () => void (await vi.advanceTimersByTimeAsync(1)));
  expect(savedIds()).toEqual(["a", "b"]);
  await settle();
  expect(savedIds()).toEqual(["a", "b", "a"]);
});
