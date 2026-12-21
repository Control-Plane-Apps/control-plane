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

it.effect(
  "catches up the global choice under both legacy roles after reconnect and sign-in without sending it back to the owner",
  () =>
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
      for (const role of ["assistant", "projects"] as const)
        peer.receive("home", "claudeAgent", role, 1, "1".repeat(64), "mini-original");
      home.set("home", "claudeAgent", 0, "original", "1".repeat(64));
      home.set("home", "claudeAgent", 1, "work", "2".repeat(64));
      yield* sync("home");
      expect(deliveries).toBe(2);
      online = true;
      yield* sync("home");
      for (const role of ["assistant", "projects"] as const) {
        expect(home.receipt("home", "mini", "claudeAgent", role, 2)).toBe("needsSignIn");
        expect(peer.getRole("home", "claudeAgent", role).accountId).toBe("mini-original");
      }
      signedIn = true;
      yield* sync("home");
      // Older peers route by role, current ones by the global row: both now agree.
      for (const role of ["assistant", "projects"] as const) {
        expect(peer.getRole("home", "claudeAgent", role).accountId).toBe("mini-work");
        expect(home.receipt("home", "mini", "claudeAgent", role, 2)).toBe("switched");
      }
      expect(peer.get("home", "claudeAgent").accountId).toBe("mini-work");
      yield* sync("mini");
      yield* sync("home");
      expect(deliveries).toBe(6);
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "converges a split choice from before the merge to the Projects account on every peer",
  () =>
    Effect.gen(function* () {
      const { root, store: home } = yield* tempStore;
      const peer = new ClaudePlanChoiceStore(":memory:");
      yield* Effect.addFinalizer(() => Effect.sync(() => peer.close()));
      // The owner's rows as an older version left them: Assistant newer than Projects.
      home.receive("home", "claudeAgent", "assistant", 4, "a".repeat(64), "personal");
      home.receive("home", "claudeAgent", "projects", 2, "b".repeat(64), "hometrace");
      peer.receive("home", "claudeAgent", "assistant", 4, "a".repeat(64), "mini-personal");
      peer.receive("home", "claudeAgent", "projects", 2, "b".repeat(64), "mini-hometrace");
      yield* reconcileClaudePlans(root, "home", "home", ["home", "mini"], (_, assignment) =>
        Effect.sync(() => ({
          status: peer.receive(
            "home",
            assignment.instanceId,
            assignment.role,
            assignment.revision,
            assignment.identity,
            assignment.identity === "b".repeat(64) ? "mini-hometrace" : null,
          ),
          running: 0,
        })),
      );
      for (const role of ["assistant", "projects"] as const) {
        expect(home.getRole("home", "claudeAgent", role)).toEqual({
          revision: 5,
          identity: "b".repeat(64),
          accountId: "hometrace",
        });
        expect(peer.getRole("home", "claudeAgent", role).accountId).toBe("mini-hometrace");
        expect(home.receipt("home", "mini", "claudeAgent", role, 5)).toBe("switched");
      }
      // Converged rows stay put: no new revision on the next pass.
      expect(home.converge("home")).toBe(false);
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
          // Each peer gets one delivery per legacy role; wait until all four started.
          if (sent.length === 4) yield* Deferred.succeed(online, undefined);
          if (peer === "slow") yield* Deferred.await(blocked);
          return { status: "switched" as const, running: 0 };
        }),
      inFlight,
    );
    db.set("home", "claudeAgent", 0, "work", "2".repeat(64));
    const first = yield* Effect.forkChild(sync);
    yield* Deferred.await(online);
    yield* sync;
    yield* Deferred.succeed(blocked, undefined);
    yield* Fiber.join(first);
    expect(sent.sort()).toEqual(["online", "online", "slow", "slow"]);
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
