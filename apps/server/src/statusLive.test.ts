import { ClientOrchestrationCommand, ProjectId } from "@cp/contracts";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { StatusSetInput } from "./mcp/toolkits/agents/tools.ts";
import { setStatusPaused, setStatusUpdating, subscribeStatusUpdating } from "./statusLive.ts";

const isClientCommand = Schema.is(ClientOrchestrationCommand);
const decodeStatusInput = Schema.decodeUnknownSync(StatusSetInput);

it("keeps status writes private to the server and strips MCP actor claims", () => {
  const forged = {
    type: "project.status.set",
    commandId: "fake",
    projectId: "project",
    createdAt: "2026-12-21T00:00:00.000Z",
    change: { kind: "upsert", id: "work", summary: "Ready", title: "Work" },
  };
  for (const claims of [
    {},
    { actor: "status-model", expectedRevision: null },
    { actorThreadId: "owner" },
  ]) {
    expect(isClientCommand({ ...forged, ...claims })).toBe(false);
    expect(decodeStatusInput({ id: "work", kind: "in-progress", ...claims })).toEqual({
      id: "work",
      kind: "in-progress",
    });
  }
});

it.effect("publishes a snapshot on subscribe, replaces the set and clears it on failure", () =>
  Effect.gen(function* () {
    const id = ProjectId.make("live");
    setStatusUpdating(id, ["one"]);
    const snapshots = yield* subscribeStatusUpdating(id).pipe(
      Stream.tap(({ ids }) =>
        Effect.sync(() => {
          if (ids[0] === "one") setStatusUpdating(id, ["two"]);
          if (ids[0] === "two") setStatusUpdating(id, []);
        }),
      ),
      Stream.take(3),
      Stream.runCollect,
    );
    expect(Array.from(snapshots)).toEqual([{ ids: ["one"] }, { ids: ["two"] }, { ids: [] }]);
    expect(
      Array.from(yield* subscribeStatusUpdating(id).pipe(Stream.take(1), Stream.runCollect)),
    ).toEqual([{ ids: [] }]);
  }),
);

it.effect("keeps the paused notice while rows come and go, and for a client that joins later", () =>
  Effect.gen(function* () {
    const id = ProjectId.make("paused");
    const latest = subscribeStatusUpdating(id).pipe(Stream.take(1), Stream.runCollect);
    setStatusPaused(id, "Paused.");
    setStatusUpdating(id, ["one"]);
    expect(Array.from(yield* latest)).toEqual([{ ids: ["one"], paused: "Paused." }]);
    setStatusUpdating(id, []);
    expect(Array.from(yield* latest)).toEqual([{ ids: [], paused: "Paused." }]);
    setStatusPaused(id, undefined);
    expect(Array.from(yield* latest)).toEqual([{ ids: [] }]);
  }),
);
