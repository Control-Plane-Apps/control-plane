import { NodeServices } from "@effect/platform-node";
import { expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { ClaudePlanChoiceStore } from "./choiceStore.ts";
import { reconcileClaudePlans } from "./reconcile.ts";

const tempStore = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "claude-sync-" });
  const store = new ClaudePlanChoiceStore(
    (yield* Path.Path).join(root, "claude-plan-choices.sqlite"),
  );
  yield* Effect.addFinalizer(() => Effect.sync(() => store.close()));
  return { root, store };
});

it.effect.each(["assistant", "projects"] as const)(
  "catches up the latest %s revision after reconnect and sign-in without sending it back to the owner",
  (role) =>
    Effect.gen(function* () {
      const { root, store: home } = yield* tempStore;
      const peer = new ClaudePlanChoiceStore(":memory:");
      yield* Effect.addFinalizer(() => Effect.sync(() => peer.close()));
      let online = false;
      let signedIn = false;
      let deliveries = 0;
      const sync = (self: string) =>
        reconcileClaudePlans(root, self, "home", ["home", "mini"], (id, assignment) =>
          Effect.sync(() => {
            deliveries++;
            expect(id).toBe("mini");
            if (!online) return { status: "waiting" as const, running: null };
            const status = peer.receive(
              "home",
              assignment.instanceId,
              assignment.role,
              assignment.revision,
              assignment.identity,
              signedIn ? "mini-work" : null,
            );
            return { status, running: status === "switched" ? 0 : null };
          }),
        );
      peer.receive("home", "claudeAgent", role, 1, "1".repeat(64), "mini-original");
      home.set("home", "claudeAgent", role, 0, "original", "1".repeat(64));
      home.set("home", "claudeAgent", role, 1, "work", "2".repeat(64));
      yield* sync("home");
      expect(home.receipt("home", "mini", "claudeAgent", role, 2)).toBe("waiting");
      online = true;
      yield* sync("home");
      expect(home.receipt("home", "mini", "claudeAgent", role, 2)).toBe("needsSignIn");
      expect(peer.get("home", "claudeAgent", role).accountId).toBe("mini-original");
      signedIn = true;
      yield* sync("home");
      expect(peer.get("home", "claudeAgent", role).accountId).toBe("mini-work");
      expect(home.receipt("home", "mini", "claudeAgent", role, 2)).toBe("switched");
      yield* sync("mini");
      yield* sync("home");
      expect(deliveries).toBe(3);
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("delivers to other peers while a peer waits and coalesces overlapping sends", () =>
  Effect.gen(function* () {
    const { root, store: db } = yield* tempStore;
    const blocked = yield* Deferred.make<void>();
    const online = yield* Deferred.make<void>();
    yield* Effect.addFinalizer(() => Deferred.succeed(blocked, undefined));
    const sent: string[] = [];
    const inFlight = new Set<string>();
    const sync = reconcileClaudePlans(
      root,
      "home",
      "home",
      ["slow", "online"],
      (peer) =>
        Effect.gen(function* () {
          sent.push(peer);
          if (peer === "slow") yield* Deferred.await(blocked);
          else yield* Deferred.succeed(online, undefined);
          return { status: "switched" as const, running: 0 };
        }),
      inFlight,
    );
    db.set("home", "claudeAgent", "projects", 0, "work", "2".repeat(64));
    const first = yield* Effect.forkChild(sync);
    yield* Deferred.await(online);
    yield* sync;
    yield* Deferred.succeed(blocked, undefined);
    yield* Fiber.join(first);
    expect(sent.sort()).toEqual(["online", "slow"]);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it("recounts only after the receiver has matched the same revision and identity", () => {
  const db = new ClaudePlanChoiceStore(":memory:");
  try {
    db.receive("home", "claudeAgent", "assistant", 1, "one", "old", "mini");
    db.receive("home", "claudeAgent", "assistant", 2, "two", null, "mini");
    expect(db.appliedAccount("home", "mini", "claudeAgent", "assistant", 2, "two")).toBeNull();
    db.receive("home", "claudeAgent", "assistant", 2, "two", "new", "mini");
    expect(db.appliedAccount("home", "mini", "claudeAgent", "assistant", 2, "two")).toBe("new");
    expect(db.appliedAccount("home", "mini", "claudeAgent", "assistant", 2, "other")).toBeNull();
  } finally {
    db.close();
  }
});
