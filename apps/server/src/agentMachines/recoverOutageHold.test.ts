import { it, expect } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { recoverOutageHold } from "./recoverOutageHold.ts";
import { makeFakePeer, makeMemoryRemoteAgentStore, makeRecord } from "./testFixtures.ts";

it.effect("keeps a transported outage hold on reconnect without dispatching", () =>
  Effect.gen(function* () {
    const peer = makeFakePeer();
    const store = yield* makeMemoryRemoteAgentStore;
    const waitId = "remote-1:1234";
    const held = makeRecord({ waitId, preservedMoveWaitId: waitId, workspaceRoot: "/synthetic" });
    yield* store.put(held);
    const machines = {
      ...peer.service,
      workspace: () => Effect.die("Do not attempt automatic recovery"),
    };
    expect(yield* recoverOutageHold(machines, store, held)).toEqual(held);
    expect(Option.getOrThrow(yield* store.get(held.threadId))).toEqual(held);
    expect(peer.commands).toEqual([]);
  }),
);
