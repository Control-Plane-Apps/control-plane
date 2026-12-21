import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

/** Both homes are absolute paths resolved with the environment of their own account. */
export const claudeAccountHistoryMode = (previousHome: string, nextHome: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const [previous, next] = yield* Effect.all(
      [
        fs.realPath(path.join(previousHome, "projects")),
        fs.realPath(path.join(nextHome, "projects")),
      ],
      { concurrency: 2 },
    );
    if (previous !== next) return "handover" as const;
    return (yield* fs.stat(next)).type === "Directory" ? ("nativeResume" as const) : "handover";
  }).pipe(Effect.orElseSucceed(() => "handover" as const));
