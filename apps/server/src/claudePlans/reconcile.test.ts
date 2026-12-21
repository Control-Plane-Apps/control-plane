import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Effect from "effect/Effect";
import { expect, it } from "vite-plus/test";

import { ClaudePlanChoiceStore } from "./choiceStore.ts";
import { reconcileClaudePlans } from "./reconcile.ts";

it.each(["assistant", "projects"] as const)(
  "catches up the latest %s revision after reconnect and sign-in without sending it back to the owner",
  async (role) => {
    const root = await mkdtemp(join(tmpdir(), "claude-sync-"));
    const home = new ClaudePlanChoiceStore(join(root, "claude-plan-choices.sqlite"));
    const peer = new ClaudePlanChoiceStore(":memory:");
    let online = false;
    let signedIn = false;
    let deliveries = 0;
    const sync = (self: string) =>
      Effect.runPromise(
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
        ),
      );
    try {
      peer.receive("home", "claudeAgent", role, 1, "1".repeat(64), "mini-original");
      home.set("home", "claudeAgent", role, 0, "original", "1".repeat(64));
      home.set("home", "claudeAgent", role, 1, "work", "2".repeat(64));
      await sync("home");
      expect(home.receipt("home", "mini", "claudeAgent", role, 2)).toBe("waiting");
      online = true;
      await sync("home");
      expect(home.receipt("home", "mini", "claudeAgent", role, 2)).toBe("needsSignIn");
      expect(peer.get("home", "claudeAgent", role).accountId).toBe("mini-original");
      signedIn = true;
      await sync("home");
      expect(peer.get("home", "claudeAgent", role).accountId).toBe("mini-work");
      expect(home.receipt("home", "mini", "claudeAgent", role, 2)).toBe("switched");
      await sync("mini");
      await sync("home");
      expect(deliveries).toBe(3);
    } finally {
      home.close();
      peer.close();
      await rm(root, { recursive: true, force: true });
    }
  },
);

it("delivers to other peers while a peer waits and coalesces overlapping sends", async () => {
  const root = await mkdtemp(join(tmpdir(), "claude-sync-"));
  const db = new ClaudePlanChoiceStore(join(root, "claude-plan-choices.sqlite"));
  const blocked = Promise.withResolvers<void>();
  const online = Promise.withResolvers<void>();
  const sent: string[] = [];
  const inFlight = new Set<string>();
  const sync = () =>
    Effect.runPromise(
      reconcileClaudePlans(
        root,
        "home",
        "home",
        ["slow", "online"],
        (peer) =>
          Effect.promise(async () => {
            sent.push(peer);
            if (peer === "slow") await blocked.promise;
            else online.resolve();
            return { status: "switched" as const, running: 0 };
          }),
        inFlight,
      ),
    );
  try {
    db.set("home", "claudeAgent", "projects", 0, "work", "2".repeat(64));
    const first = sync();
    await online.promise;
    await sync();
    blocked.resolve();
    await first;
    expect(sent.sort()).toEqual(["online", "slow"]);
  } finally {
    blocked.resolve();
    db.close();
    await rm(root, { recursive: true, force: true });
  }
});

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
