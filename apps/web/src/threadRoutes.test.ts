import { describe, expect, it } from "vite-plus/test";
import { scopeThreadRef } from "@cp/client-runtime/environment";
import { ThreadId } from "@cp/contracts";
import { DraftId } from "./composerDraftStore";

import {
  buildDraftThreadRouteParams,
  buildThreadRouteParams,
  resolveActiveThreadRouteRef,
  resolveThreadRouteRenderState,
  resolveThreadRouteRef,
  resolveThreadRouteTarget,
} from "./threadRoutes";

describe("threadRoutes", () => {
  it("returns home without waiting for a removed environment's snapshot", () => {
    const pending = {
      snapshotStatus: null,
      serverThreadShellExists: false,
      serverThreadDetailExists: false,
      serverThreadDetailDeleted: false,
      draftThreadExists: false,
    };
    expect(resolveThreadRouteRenderState({ ...pending, environmentRemoved: false })).toBe(
      "loading",
    );
    expect(resolveThreadRouteRenderState({ ...pending, environmentRemoved: true })).toBe("missing");
  });

  it("builds canonical thread route params from a scoped ref", () => {
    const ref = scopeThreadRef("env-1" as never, ThreadId.make("thread-1"));

    expect(buildThreadRouteParams(ref)).toEqual({
      environmentId: "env-1",
      threadId: "thread-1",
    });
  });

  it("resolves a scoped ref only when both params are present", () => {
    expect(
      resolveThreadRouteRef({
        environmentId: "env-1",
        threadId: "thread-1",
      }),
    ).toEqual({
      environmentId: "env-1",
      threadId: "thread-1",
    });

    expect(resolveThreadRouteRef({ environmentId: "env-1" })).toBeNull();
    expect(resolveThreadRouteRef({ threadId: "thread-1" })).toBeNull();
  });

  it("builds canonical draft route params from a draft id", () => {
    expect(buildDraftThreadRouteParams(DraftId.make("draft-1"))).toEqual({
      draftId: "draft-1",
    });
  });

  it("resolves draft and server route targets", () => {
    expect(
      resolveThreadRouteTarget({
        environmentId: "env-1",
        threadId: "thread-1",
      }),
    ).toEqual({
      kind: "server",
      threadRef: {
        environmentId: "env-1",
        threadId: "thread-1",
      },
    });

    expect(
      resolveThreadRouteTarget({
        draftId: "draft-1",
      }),
    ).toEqual({
      kind: "draft",
      draftId: "draft-1",
    });
  });

  it("resolves the backing thread while a draft route is being promoted", () => {
    const target = resolveThreadRouteTarget({ draftId: "draft-1" });

    expect(
      resolveActiveThreadRouteRef(target, {
        environmentId: "env-1" as never,
        threadId: ThreadId.make("draft-thread"),
        promotedTo: scopeThreadRef("env-2" as never, ThreadId.make("server-thread")),
      }),
    ).toEqual({
      environmentId: "env-2",
      threadId: "server-thread",
    });
  });

  it("does not treat a draft's reserved thread ref as an active sidebar thread", () => {
    const target = resolveThreadRouteTarget({ draftId: "draft-1" });

    expect(
      resolveActiveThreadRouteRef(target, {
        environmentId: "env-1" as never,
        threadId: ThreadId.make("draft-thread"),
        promotedTo: null,
      }),
    ).toBeNull();
  });

  it("keeps shell-only server threads in the loading state", () => {
    expect(
      resolveThreadRouteRenderState({
        snapshotStatus: "live",
        serverThreadShellExists: true,
        serverThreadDetailExists: false,
        serverThreadDetailDeleted: false,
        draftThreadExists: false,
      }),
    ).toBe("loading");
  });

  it("renders server details and local drafts when they are ready", () => {
    expect(
      resolveThreadRouteRenderState({
        snapshotStatus: "live",
        serverThreadShellExists: true,
        serverThreadDetailExists: true,
        serverThreadDetailDeleted: false,
        draftThreadExists: false,
      }),
    ).toBe("ready");
    expect(
      resolveThreadRouteRenderState({
        snapshotStatus: "live",
        serverThreadShellExists: false,
        serverThreadDetailExists: false,
        serverThreadDetailDeleted: false,
        draftThreadExists: true,
      }),
    ).toBe("ready");
  });

  it("distinguishes bootstrap loading from a missing thread", () => {
    expect(
      resolveThreadRouteRenderState({
        snapshotStatus: null,
        serverThreadShellExists: false,
        serverThreadDetailExists: false,
        serverThreadDetailDeleted: false,
        draftThreadExists: false,
      }),
    ).toBe("loading");
    expect(
      resolveThreadRouteRenderState({
        snapshotStatus: "live",
        serverThreadShellExists: false,
        serverThreadDetailExists: false,
        serverThreadDetailDeleted: false,
        draftThreadExists: false,
      }),
    ).toBe("missing");
  });

  it.each([true, false])(
    "waits for reconnect before deciding if the thread exists (%s)",
    (present) => {
      const absent = {
        environmentRemoved: false,
        serverThreadShellExists: false,
        serverThreadDetailExists: false,
        serverThreadDetailDeleted: false,
        draftThreadExists: false,
      };
      for (const snapshotStatus of ["cached", "synchronizing"] as const) {
        expect(resolveThreadRouteRenderState({ ...absent, snapshotStatus })).toBe("loading");
      }
      const live = { ...absent, snapshotStatus: "live" as const, serverThreadShellExists: present };
      expect(resolveThreadRouteRenderState(live)).toBe(present ? "loading" : "missing");
      if (present) {
        expect(resolveThreadRouteRenderState({ ...live, serverThreadDetailExists: true })).toBe(
          "ready",
        );
      }
    },
  );

  it("renders cached content and honors explicit deletion before reconnect", () => {
    const cached = {
      snapshotStatus: "cached" as const,
      serverThreadShellExists: true,
      serverThreadDetailExists: true,
      serverThreadDetailDeleted: false,
      draftThreadExists: false,
    };
    expect(resolveThreadRouteRenderState(cached)).toBe("ready");
    expect(
      resolveThreadRouteRenderState({
        ...cached,
        serverThreadDetailExists: false,
        serverThreadDetailDeleted: true,
      }),
    ).toBe("missing");
  });

  it("redirects deleted shell-only threads", () => {
    expect(
      resolveThreadRouteRenderState({
        snapshotStatus: "live",
        serverThreadShellExists: true,
        serverThreadDetailExists: false,
        serverThreadDetailDeleted: true,
        draftThreadExists: false,
      }),
    ).toBe("missing");
  });
});
