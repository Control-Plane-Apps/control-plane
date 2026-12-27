import type { EnvironmentThreadState } from "@cp/client-runtime/state/threads";
import { EnvironmentId, type OrchestrationShellSnapshot } from "@cp/contracts";
import * as Option from "effect/Option";
import { AsyncResult, Atom, AtomRegistry } from "effect/unstable/reactivity";
import { describe, expect, it } from "vite-plus/test";

import { primaryStartupAtom } from "../environments/primary/primaryStartup";
import { atRestWhileUnchecked, snapshotAtRest, threadStateAtRest } from "./savedContent";

const HOME = EnvironmentId.make("env-home");
const running = {
  id: "thread",
  session: { status: "running", activeTurnId: "turn" },
  latestTurn: { turnId: "turn", state: "running" },
};
const settled = {
  id: "done",
  session: { status: "ready", activeTurnId: null },
  latestTurn: { turnId: "old", state: "completed" },
};

describe("saved content before the server is checked", () => {
  it("shows no running thread in the list and keeps finished ones as they are", () => {
    const snapshot = {
      threads: [{ ...running, backgroundLiveness: "working" }, settled],
    } as unknown as OrchestrationShellSnapshot;
    const [first, second] = snapshotAtRest(snapshot).threads;
    expect(first).toMatchObject({
      session: { status: "ready", activeTurnId: null },
      latestTurn: null,
      backgroundLiveness: null,
    });
    expect(second).toBe(snapshot.threads[1]);
  });

  it("shows no running turn or streaming reply in an open chat", () => {
    const state = {
      status: "cached",
      data: Option.some({ ...running, messages: [{ id: "reply", streaming: true, text: "Hi" }] }),
    } as unknown as EnvironmentThreadState;
    expect(Option.getOrThrow(threadStateAtRest(state).data)).toMatchObject({
      session: { status: "ready" },
      latestTurn: null,
      messages: [{ id: "reply", streaming: false, text: "Hi" }],
    });
  });

  it("applies only to the unchecked server and lifts when the check passes", () => {
    const registry = AtomRegistry.make();
    const shown = (environmentId: EnvironmentId) =>
      atRestWhileUnchecked(Atom.make(AsyncResult.success("live")), environmentId, () => "resting");
    const home = shown(HOME);
    const other = shown(EnvironmentId.make("env-other"));
    const read = () =>
      [home, other].map((atom) => Option.getOrNull(AsyncResult.value(registry.get(atom))));

    registry.set(primaryStartupAtom, { phase: "checking", environmentId: HOME });
    expect(read()).toEqual(["resting", "live"]);
    registry.set(primaryStartupAtom, { phase: "passed", environmentId: HOME });
    expect(read()).toEqual(["live", "live"]);
  });
});
