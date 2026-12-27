import { describe, expect, it } from "vite-plus/test";

import { chatLoadingPresentation } from "./chatLoadingPresentation";

const base = {
  contentKind: "ready",
  syncStatus: "live",
  syncOverdue: false,
  connectionPhase: "connected",
  connectionVisible: false,
  environmentLabel: "Office",
} as const;

describe("chat loading presentation (Loading-Flow)", () => {
  it("fills the chat with loading lines when nothing is cached", () => {
    expect(chatLoadingPresentation({ ...base, contentKind: "loading" }).lines).toBe("fill");
  });

  it("shows a cached chat right away with no lines while the sync is quick", () => {
    const quick = chatLoadingPresentation({ ...base, syncStatus: "synchronizing" });
    expect(quick).toEqual({ lines: null, connection: null });
  });

  it("adds lines below the last message once the sync passes a second", () => {
    const slow = chatLoadingPresentation({
      ...base,
      syncStatus: "synchronizing",
      syncOverdue: true,
    });
    expect(slow.lines).toBe("tail");
  });

  it("drops the tail lines while the connection is down", () => {
    const down = chatLoadingPresentation({
      ...base,
      syncStatus: "synchronizing",
      syncOverdue: true,
      connectionPhase: "reconnecting",
    });
    expect(down.lines).toBeNull();
  });

  it("shows nothing for a drop still inside the grace window", () => {
    const drop = chatLoadingPresentation({ ...base, connectionPhase: "reconnecting" });
    expect(drop.connection).toBeNull();
  });

  it("shows a shimmering Reconnecting line that retries when tapped", () => {
    const line = chatLoadingPresentation({
      ...base,
      connectionPhase: "reconnecting",
      connectionVisible: true,
    }).connection;
    expect(line).toMatchObject({ label: "Reconnecting", shimmer: true, retry: true });
    expect(line?.accessibilityLabel).toBe("Reconnecting to Office. Retry now");
  });

  it("says the phone is offline without offering a retry", () => {
    const line = chatLoadingPresentation({
      ...base,
      connectionPhase: "offline",
      connectionVisible: true,
    }).connection;
    expect(line).toMatchObject({ label: "You are offline", shimmer: false, retry: false });
  });

  it("offers a retry when the machine cannot be reached", () => {
    const line = chatLoadingPresentation({
      ...base,
      connectionPhase: "error",
      connectionVisible: true,
    }).connection;
    expect(line).toMatchObject({ label: "Can’t reach Office", retry: true });
  });

  it("offers pairing when the phone's sign-in has ended", () => {
    const line = chatLoadingPresentation({
      ...base,
      connectionPhase: "error",
      connectionVisible: true,
      signInEnded: true,
    }).connection;
    expect(line).toMatchObject({ label: "Sign-in ended. Pair again", retry: true });
  });
});
