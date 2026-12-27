import { NodeServices } from "@effect/platform-node";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { ClaudeAccountProbeCache } from "./accountProbeCache.ts";
import { ClaudePlanChoiceStore } from "./choiceStore.ts";

it("one global choice: undo compares the revision and both legacy roles follow every set", () => {
  const owner = new ClaudePlanChoiceStore(":memory:");
  try {
    const first = owner.set("home", "claudeAgent", 0, "personal", "identity-a");
    const receipt = owner.set("home", "claudeAgent", first.revision, "work", "identity-b");
    expect(receipt.previous.accountId).toBe("personal");
    for (const role of ["assistant", "projects"] as const)
      expect(owner.getRole("home", "claudeAgent", role)).toEqual({
        revision: 2,
        identity: "identity-b",
        accountId: "work",
      });
    // Switch back the other way, then a stale writer is refused.
    owner.set("home", "claudeAgent", receipt.revision, "personal", "identity-a");
    expect(() =>
      owner.set("home", "claudeAgent", receipt.revision, "work", "identity-b"),
    ).toThrow();
    expect(owner.get("home", "claudeAgent")).toEqual({
      revision: 3,
      identity: "identity-a",
      accountId: "personal",
    });
    expect(owner.getRole("home", "claudeAgent", "assistant").accountId).toBe("personal");
  } finally {
    owner.close();
  }
});

it("upgrade converges a split choice to Projects under a revision newer than either role", () => {
  const owner = new ClaudePlanChoiceStore(":memory:");
  try {
    owner.receive("home", "claudeAgent", "assistant", 7, "a".repeat(64), "personal");
    owner.receive("home", "claudeAgent", "projects", 3, "b".repeat(64), "hometrace");
    expect(owner.get("home", "claudeAgent").accountId).toBe("hometrace");
    expect(owner.converge("home")).toBe(true);
    for (const role of ["assistant", "projects"] as const)
      expect(owner.getRole("home", "claudeAgent", role)).toEqual({
        revision: 8,
        identity: "b".repeat(64),
        accountId: "hometrace",
      });
    expect(owner.converge("home")).toBe(false);
    // The personal account is only deselected: choosing it again works as usual.
    expect(owner.set("home", "claudeAgent", 8, "personal", "a".repeat(64)).revision).toBe(9);
  } finally {
    owner.close();
  }
});

it.effect("keeps the previous account until sign-in and fences old deliveries across restart", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const folder = yield* fs.makeTempDirectoryScoped({ prefix: "claude-plans-" });
    const path = (yield* Path.Path).join(folder, "choices.sqlite");
    let peer = new ClaudePlanChoiceStore(path);
    yield* Effect.addFinalizer(() => Effect.sync(() => peer.close()));
    peer.receive("home", "claudeAgent", "projects", 2, "old", "local-old");
    expect(peer.receive("home", "claudeAgent", "projects", 5, "new", null)).toBe("needsSignIn");
    peer.close();
    peer = new ClaudePlanChoiceStore(path);
    expect(peer.get("home", "claudeAgent").accountId).toBe("local-old");
    expect(() => peer.receive("home", "claudeAgent", "projects", 4, "old", "local-old")).toThrow();
    expect(peer.receive("home", "claudeAgent", "projects", 5, "new", "local-new")).toBe("switched");
    expect(peer.get("home", "claudeAgent").accountId).toBe("local-new");
    expect(peer.getRole("home", "claudeAgent", "assistant").revision).toBe(0);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it("keeps last-revision offline and older-peer receipts separate", () => {
  const owner = new ClaudePlanChoiceStore(":memory:");
  try {
    owner.acknowledge("home", "mini", "claudeAgent", "projects", 1, "updateRequired", null);
    expect(owner.receipt("home", "mini", "claudeAgent", "projects", 1)).toBe("updateRequired");
    expect(owner.receipt("home", "mini", "claudeAgent", "projects", 2)).toBe("waiting");
    owner.acknowledge("home", "mini", "claudeAgent", "projects", 2, "switched", 3);
    owner.acknowledge("home", "mini", "claudeAgent", "projects", 1, "waiting", null);
    expect(owner.running("home", "mini", "claudeAgent", "projects", 2)).toBe(3);
  } finally {
    owner.close();
  }
});

it("isolates cached probes by account and invalidates a reconfigured folder", () => {
  const cache = new ClaudeAccountProbeCache<number>();
  cache.put("a", "config-1", 0, 45);
  cache.put("b", "config-1", 0, 99);
  expect(cache.get("a", "config-1", 5)).toBe(45);
  expect(cache.get("b", "config-1", 5)).toBe(99);
  expect(cache.get("a", "config-2", 5)).toBeUndefined();
  expect(cache.get("b", "config-1", 15_000)).toBeUndefined();
});
