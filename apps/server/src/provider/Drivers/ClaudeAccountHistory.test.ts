import { NodeServices } from "@effect/platform-node";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { claudeAccountHistoryMode } from "./ClaudeAccountHistory.ts";

it.effect("requires a shared, resolvable projects directory for native resume", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "claude-plan-history-" });
    const first = path.join(root, "first");
    const second = path.join(root, "second");
    yield* fs.makeDirectory(path.join(first, "projects"), { recursive: true });
    yield* fs.makeDirectory(second);
    expect(yield* claudeAccountHistoryMode(first, second)).toBe("handover");
    yield* fs.makeDirectory(path.join(second, "projects"));
    expect(yield* claudeAccountHistoryMode(first, second)).toBe("handover");
    const alias = path.join(root, "alias");
    yield* fs.makeDirectory(alias);
    yield* fs.symlink(path.join(first, "projects"), path.join(alias, "projects"));
    expect(yield* claudeAccountHistoryMode(first, alias)).toBe("nativeResume");
  }).pipe(Effect.provide(NodeServices.layer)),
);
