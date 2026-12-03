import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Effect from "effect/Effect";
import { expect, it } from "vitest";

import { ClaudePlanChoiceStore } from "./choiceStore.ts";
import { reconcileClaudePlans } from "./reconcile.ts";

it("catches up the latest revision after reconnect and sign-in without sending it back to the owner", async () => {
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
    peer.receive("home", "claudeAgent", "projects", 1, "1".repeat(64), "mini-original");
    home.set("home", "claudeAgent", "projects", 0, "original", "1".repeat(64));
    home.set("home", "claudeAgent", "projects", 1, "work", "2".repeat(64));
    await sync("home");
    expect(home.receipt("home", "mini", "claudeAgent", "projects", 2)).toBe("waiting");
    online = true;
    await sync("home");
    expect(home.receipt("home", "mini", "claudeAgent", "projects", 2)).toBe("needsSignIn");
    expect(peer.get("home", "claudeAgent", "projects").accountId).toBe("mini-original");
    signedIn = true;
    await sync("home");
    expect(peer.get("home", "claudeAgent", "projects").accountId).toBe("mini-work");
    expect(home.receipt("home", "mini", "claudeAgent", "projects", 2)).toBe("switched");
    await sync("mini");
    await sync("home");
    expect(deliveries).toBe(3);
  } finally {
    home.close();
    peer.close();
    await rm(root, { recursive: true, force: true });
  }
});
