import * as NodeCrypto from "node:crypto";
import * as Clock from "effect/Clock";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/unstable/http";
import { ChildProcess, ChildProcessSpawner } from "effect/unstable/process";

import { collectUint8StreamText } from "../stream/collectUint8StreamText.ts";

// Official platform manifests, pinned at the same release for all provider hosts.
// https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/darwin_arm64.json
const release = "1.5.29-4984632496750592";
const assets: Readonly<Record<string, readonly [string, number, string]>> = {
  "darwin-arm64": [
    "darwin-arm/cli_mac_arm64.tar.gz",
    97139070,
    "262f2eaadd97abf27d27a313240c83a05179ea1904c85ab9454d8c0da13ec4ff5dc40d7d1e0ce7ea158805c8c1c5c6ac57b57361199d11f4ece618b23da590b5",
  ],
  "darwin-x64": [
    "darwin-x64/cli_mac_x64.tar.gz",
    103991761,
    "38520edc21bed0e0a5828511ce40f858beb50b23f042dd11bbae03d6d912d4aa30dea6eba9101e02ad005c8c2d66700d4b6b1229cf9a11271ef8756947e9a763",
  ],
  "linux-arm64": [
    "linux-arm/cli_linux_arm64.tar.gz",
    107400959,
    "040fbdca9f8baac95744e03d5861229745861d694ef59c5c52d24b9fc430e31f99f3a355debac8692dde8a9f260e2a85842c9611d0df4dc52cf92149b3ec1b3b",
  ],
  "linux-x64": [
    "linux-x64/cli_linux_x64.tar.gz",
    117410993,
    "c1a8daa2fba8a7e03d2281c524bf48ff8f76d83d8f91b8dda24d9638b913eed3c98a83bc7b2d3e46ca285ce908bc363ac0d04332a37b53ffa24bab989f892c26",
  ],
  "win32-arm64": [
    "windows-arm/cli_windows_arm64.exe",
    279774016,
    "d52c46048399dd3f880ecadf9667b716ceb45086055fde6c6079cedacdcd75b4b7ec17169ea721a07957c298a5fb6b2e59e8c88d368c5807a89f0ecba962c1b6",
  ],
  "win32-x64": [
    "windows-x64/cli_windows_x64.exe",
    297797400,
    "63eefc00e67f8ccde8a0d24abcb1af4a6ebb275f81391ffd2d6393f67048e5368b4bcfa3fcf8eeb73ab219a8ca4ac03fc56eae12ac1154f2507805cc9a0bd4ab",
  ],
};

const CliUsage = Schema.Struct({
  status: Schema.Literal("SUCCESS"),
  command: Schema.Struct({
    name: Schema.Literal("usage"),
    data: Schema.Struct({
      groups: Schema.Array(
        Schema.Struct({
          name: Schema.String,
          buckets: Schema.Array(
            Schema.Struct({
              id: Schema.String,
              window: Schema.String,
              remaining_fraction: Schema.optional(Schema.Number),
              reset_time: Schema.optional(Schema.String),
              disabled: Schema.optional(Schema.Boolean),
            }),
          ),
        }),
      ),
    }),
  }),
});

const decodeCliUsage = Schema.decodeEffect(Schema.fromJsonString(CliUsage));

class AntigravityQuotaCliError extends Data.TaggedError("AntigravityQuotaCliError")<{
  readonly message: string;
}> {}

const quotaUnavailable = () =>
  new AntigravityQuotaCliError({ message: "Antigravity CLI quota unavailable." });

export const readMatchedGeminiQuota = Effect.fn("antigravity.readMatchedGeminiQuota")(function* (
  email: string,
  run: (args: readonly string[]) => Effect.Effect<string, AntigravityQuotaCliError>,
) {
  const matches = Effect.map(run(["login", "--status"]), (status) => {
    const account = /^Signed in as (\S+) \(Google OAuth\)\.$/u.exec(status.trim());
    return account?.[1]?.toLowerCase() === email.trim().toLowerCase();
  });
  if (!(yield* matches)) return [];
  const usage = yield* decodeCliUsage(yield* run(["usage", "--json"]));
  // The CLI reads the OS account separately for each command. Discard a read
  // if the user switched accounts while it was running.
  if (!(yield* matches)) return [];
  return usage.command.data.groups
    .filter((group) => group.name.toLowerCase() === "gemini models")
    .flatMap((group) => group.buckets)
    .flatMap((bucket) => {
      if (
        bucket.disabled ||
        bucket.remaining_fraction === undefined ||
        !(
          (bucket.id === "gemini-weekly" && bucket.window === "weekly") ||
          (bucket.id === "gemini-5h" && bucket.window === "5h")
        )
      )
        return [];
      return [
        {
          bucketId: bucket.id,
          window: bucket.window,
          remainingFraction: bucket.remaining_fraction,
          ...(bucket.reset_time ? { resetTime: bucket.reset_time } : {}),
        },
      ];
    });
});

export const makeAntigravityQuotaCli = Effect.fn("antigravity.makeQuotaCli")(function* (input: {
  readonly managedDirectory: string;
  readonly platform: NodeJS.Platform;
  readonly arch: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const http = yield* HttpClient.HttpClient;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const scope = yield* Effect.scope;
  const asset = assets[`${input.platform}-${input.arch}`];
  const directory = path.join(input.managedDirectory, "usage", release);
  const bin = input.platform === "win32" ? "antigravity.exe" : "antigravity";
  const executable = path.join(directory, bin);
  let retryAfter = 0;
  let download: Fiber.Fiber<void> | undefined;

  const install = Effect.gen(function* () {
    if (!asset) return;
    yield* fs.makeDirectory(directory, { recursive: true, mode: 0o700 });
    const stage = yield* fs.makeTempDirectoryScoped({ directory, prefix: ".download-" });
    const downloaded = path.join(stage, "download");
    const response = yield* http
      .execute(
        HttpClientRequest.get(
          `https://storage.googleapis.com/antigravity-public/antigravity-cli/${release}/${asset[0]}`,
        ),
      )
      .pipe(Effect.flatMap(HttpClientResponse.filterStatusOk));
    const hash = NodeCrypto.createHash("sha512");
    let bytes = 0;
    yield* response.stream.pipe(
      Stream.tap((chunk) => {
        bytes += chunk.byteLength;
        if (bytes > asset[1])
          return Effect.fail(
            new AntigravityQuotaCliError({ message: "Unexpected Antigravity CLI download size." }),
          );
        hash.update(chunk);
        return Effect.void;
      }),
      Stream.run(fs.sink(downloaded, { flag: "wx", mode: 0o600 })),
    );
    if (bytes !== asset[1] || hash.digest("hex") !== asset[2]) {
      return yield* Effect.fail(
        new AntigravityQuotaCliError({ message: "Antigravity CLI checksum mismatch." }),
      );
    }
    let binary = downloaded;
    if (input.platform !== "win32") {
      const tar = yield* spawner.spawn(
        ChildProcess.make("/usr/bin/tar", ["-xzf", downloaded, "-C", stage, bin], {
          stdin: "ignore",
          stdout: "ignore",
          stderr: "ignore",
        }),
      );
      if (Number(yield* tar.exitCode) !== 0)
        return yield* Effect.fail(
          new AntigravityQuotaCliError({ message: "Antigravity CLI extraction failed." }),
        );
      binary = path.join(stage, bin);
      yield* fs.chmod(binary, 0o700);
    }
    yield* fs.rename(binary, executable);
  }).pipe(Effect.scoped, Effect.timeout("5 minutes"));

  const read = Effect.fn("antigravity.readCliQuota")(function* (email: string) {
    if (!asset) return [];
    if (!(yield* fs.exists(executable))) {
      const now = yield* Clock.currentTimeMillis;
      if (now >= retryAfter) {
        // The first probe keeps the existing model quota while its optional
        // CLI downloads. The next provider refresh can read the grouped quota.
        retryAfter = now + 15 * 60 * 1000;
        download = yield* Effect.forkIn(install.pipe(Effect.ignore), scope);
      }
      return [];
    }
    const run = (args: readonly string[]) =>
      Effect.gen(function* () {
        const child = yield* spawner.spawn(
          ChildProcess.make(executable, [...args], {
            cwd: directory,
            extendEnv: true,
            env: { AGY_CLI_DISABLE_AUTO_UPDATE: "true" },
            stdin: "ignore",
            stderr: "ignore",
          }),
        );
        const [output, code] = yield* Effect.all(
          [collectUint8StreamText({ stream: child.stdout, maxBytes: 128 * 1024 }), child.exitCode],
          { concurrency: 2 },
        );
        if (Number(code) !== 0 || output.truncated || output.invalidUtf8) {
          return yield* Effect.fail(quotaUnavailable());
        }
        return output.text;
      }).pipe(Effect.scoped, Effect.mapError(quotaUnavailable));
    return yield* readMatchedGeminiQuota(email, run);
  });
  return {
    read: (email: string) =>
      read(email).pipe(
        Effect.timeout("8 seconds"),
        Effect.orElseSucceed(() => []),
      ),
    cancelDownload: Effect.suspend(() => {
      retryAfter = 0;
      const fiber = download;
      download = undefined;
      return fiber ? Fiber.interrupt(fiber) : Effect.void;
    }),
  };
});
