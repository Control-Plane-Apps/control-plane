import * as NodeServices from "@effect/platform-node/NodeServices";
import { INCOGNITO_BROWSER_PROFILE_ID, ThreadId } from "@cp/contracts";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import * as PreviewManager from "./Manager.ts";
import { withoutSecrets } from "./SavedBrowserTabs.ts";

const threadId = ThreadId.make("thread-saved");
const report = { threadId, canGoBack: true, canGoForward: false } as const;

/** One run of the server: everything in `use` happens before it stops. */
const run = <A, E>(
  baseDir: string,
  mode: "desktop" | "web",
  use: (manager: PreviewManager.PreviewManager["Service"]) => Effect.Effect<A, E>,
) =>
  PreviewManager.PreviewManager.pipe(
    Effect.flatMap(use),
    Effect.provide(
      Layer.fresh(PreviewManager.layerLive).pipe(
        Layer.provide(
          Layer.effect(
            ServerConfig.ServerConfig,
            ServerConfig.ServerConfig.pipe(Effect.map((config) => ({ ...config, mode }))),
          ).pipe(Layer.provide(ServerConfig.layerTest(process.cwd(), baseDir))),
        ),
      ),
    ),
  );

const withBaseDir = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.makeTempDirectoryScoped({ prefix: "cp-saved-tabs-" });
});

const readSaved = (baseDir: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const { browserTabsPath } = yield* ServerConfig.deriveServerPaths(baseDir, undefined);
    return { fs, browserTabsPath, exists: yield* fs.exists(browserTabsPath) };
  });

it.layer(NodeServices.layer)("saved browser tabs", (it) => {
  it.effect("brings back the address, title and profile after a restart", () =>
    Effect.gen(function* () {
      const baseDir = yield* withBaseDir;
      const { kept, closed, epoch } = yield* run(baseDir, "desktop", (manager) =>
        Effect.gen(function* () {
          const kept = yield* manager.open({ threadId, url: "https://a.test/", profileId: "work" });
          const closed = yield* manager.open({ threadId, url: "https://closed.test/" });
          yield* manager.open({ threadId });
          yield* manager.open({
            threadId,
            url: "https://private.test/",
            profileId: INCOGNITO_BROWSER_PROFILE_ID,
          });
          yield* manager.reportStatus({
            ...report,
            tabId: kept.tabId,
            navStatus: {
              _tag: "Success",
              url: "https://user:hunter2@a.test/inbox?page=2&access_token=marker-secret#id_token=x",
              title: "Inbox",
            },
          });
          yield* manager.close({ threadId, tabId: closed.tabId });
          return { kept, closed, epoch: (yield* manager.list({ threadId })).serverEpoch };
        }),
      );

      const { fs, browserTabsPath } = yield* readSaved(baseDir);
      const contents = yield* fs.readFileString(browserTabsPath);
      expect(contents).not.toMatch(/hunter2|marker-secret|id_token|private\.test/);
      expect((yield* fs.stat(browserTabsPath)).mode & 0o777).toBe(0o600);

      const after = yield* run(baseDir, "desktop", (manager) => manager.list({ threadId }));
      expect(after.serverEpoch).not.toBe(epoch);
      expect(after.sessions).toHaveLength(1);
      expect(after.sessions[0]).toMatchObject({
        tabId: kept.tabId,
        profileId: "work",
        canGoBack: false,
        navStatus: { _tag: "Success", url: "https://a.test/inbox?page=2", title: "Inbox" },
      });
      expect(after.sessions.some((tab) => tab.tabId === closed.tabId)).toBe(false);
    }),
  );

  it.effect("saves nothing on a server without a desktop app", () =>
    Effect.gen(function* () {
      const baseDir = yield* withBaseDir;
      yield* run(baseDir, "web", (manager) => manager.open({ threadId, url: "https://a.test/" }));
      expect((yield* readSaved(baseDir)).exists).toBe(false);
      const after = yield* run(baseDir, "web", (manager) => manager.list({ threadId }));
      expect(after.sessions).toEqual([]);
    }),
  );

  it.effect("starts with no tabs when the file is damaged, and can save again", () =>
    Effect.gen(function* () {
      const baseDir = yield* withBaseDir;
      const { fs, browserTabsPath } = yield* readSaved(baseDir);
      const path = yield* Path.Path;
      yield* fs.makeDirectory(path.dirname(browserTabsPath), { recursive: true });
      yield* fs.writeFileString(browserTabsPath, '{"version":1,"tabs":[{"url":');
      const before = yield* run(baseDir, "desktop", (manager) =>
        manager
          .list({ threadId })
          .pipe(Effect.tap(() => manager.open({ threadId, url: "https://a.test/" }))),
      );
      expect(before.sessions).toEqual([]);
      const after = yield* run(baseDir, "desktop", (manager) => manager.list({ threadId }));
      expect(after.sessions).toHaveLength(1);
    }),
  );
});

it.each([
  ["https://user:pass@a.test/x", "https://a.test/x"],
  ["https://a.test/?q=blue+chairs&page=2", "https://a.test/?q=blue+chairs&page=2"],
  ["https://a.test/?code=abc&state=def&tab=1", "https://a.test/?tab=1"],
  ["https://a.test/?X-Amz-Signature=abc&PHPSESSID=1&author=kim", "https://a.test/?author=kim"],
  ["https://a.test/?r=eyJhbGciOiJIUzI1NiJ9abc123", "https://a.test/"],
  [
    "https://a.test/?board=0b8f7c1e-1111-4222-8333-944444444444",
    "https://a.test/?board=0b8f7c1e-1111-4222-8333-944444444444",
  ],
  ["https://a.test/#/settings/profile", "https://a.test/#/settings/profile"],
  ["https://a.test/#access_token=abc", "https://a.test/"],
  ["https://a.test/reset/made-up-7", "https://a.test/"],
  ["https://a.test/u/Qm9v-ZGU_x1y2z3w4v5u6/edit?page=2", "https://a.test/"],
  ["https://a.test/invite/4f9c2b7a", "https://a.test/"],
  ["https://a.test/reset/password", "https://a.test/reset/password"],
  [
    "https://a.test/blog/ten-tips-for-your-2026-garden",
    "https://a.test/blog/ten-tips-for-your-2026-garden",
  ],
  [
    "https://a.test/board/0b8f7c1e-1111-4222-8333-944444444444",
    "https://a.test/board/0b8f7c1e-1111-4222-8333-944444444444",
  ],
  ["file:///tmp/a.html", null],
  ["not an address", null],
])("keeps only what is safe in %s", (address, expected) => {
  expect(withoutSecrets(address)).toBe(expected);
});
