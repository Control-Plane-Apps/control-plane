import * as NodeServices from "@effect/platform-node/NodeServices";
import { HostProcessPlatform } from "@t3tools/shared/hostProcess";
import * as NodeOS from "node:os";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/unstable/process";
import { trustedController } from "./onDemandCapacity.ts";
import { inspectAdmission } from "./admission.ts";

// Scope only app-owned preparation. A missing project is distinct from a manual command.
export const AutomaticCheckout = Context.Reference<{ projectId: string | undefined } | undefined>(
  "t3/AutomaticCheckout",
  { defaultValue: () => undefined },
);

export const officeHost = Effect.map(HostProcessPlatform, (platform) => {
  if (platform !== "linux") return undefined;
  const host = NodeOS.hostname().toLowerCase();
  return host === "office-1" || host === "nickpc" || host === "office-2" ? host : undefined;
});

type OfficeProfile = {
  readonly machine: "Office-1" | "Office-2";
  readonly launcher: string;
  readonly socket: string;
};

class OfficeLaunchError extends Data.TaggedError("OfficeLaunchError")<{
  readonly message: string;
  readonly cause?: unknown;
}> {}

const python = "/usr/bin/python3";

export function runOfficePreflight(args: readonly string[]) {
  return Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const termination = { forceKillAfter: "500 millis" } as const;
    const child = yield* spawner.spawn(
      ChildProcess.make(python, args, {
        cwd: "/",
        env: { PATH: "/usr/bin:/bin" },
        extendEnv: false,
        stdin: "ignore",
        detached: true,
        ...termination,
      }),
    );
    const drain = (output: typeof child.stdout) => {
      let bytes = 0;
      return Stream.runForEach(output, (chunk) => {
        bytes += chunk.byteLength;
        return bytes > 4096
          ? Effect.fail(
              new OfficeLaunchError({ message: "Office preflight output exceeded limit." }),
            )
          : Effect.void;
      });
    };
    yield* Effect.all([child.exitCode, drain(child.stdout), drain(child.stderr)], {
      concurrency: "unbounded",
    }).pipe(
      Effect.flatMap(([code]) =>
        code === 0
          ? Effect.void
          : Effect.fail(new OfficeLaunchError({ message: "Office preflight failed." })),
      ),
      // Descendants can outlive the leader even after closing both output pipes.
      Effect.onError(() => Effect.ignore(child.kill(termination))),
    );
  });
}

function preflight({ machine, launcher, socket }: OfficeProfile) {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const paths = yield* Path.Path;
    const directory = paths.dirname(launcher);

    // stat follows links. Require canonical paths and check trusted parents first.
    const verify = Effect.fnUntraced(function* (
      path: string,
      type: "Directory" | "File" | "Socket",
      message: string,
    ) {
      if ((yield* fs.realPath(path)) !== path) return yield* new OfficeLaunchError({ message });
      const entry = yield* fs.stat(path);
      if (
        entry.type !== type ||
        Option.getOrUndefined(entry.uid) !== 0 ||
        (type !== "Socket" && (entry.mode & 0o022) !== 0)
      ) {
        return yield* new OfficeLaunchError({ message });
      }
    });
    for (const path of ["/", "/usr", "/usr/local", "/usr/local/lib", directory, "/run"]) {
      yield* verify(path, "Directory", "Untrusted Office launch directory.");
    }
    for (const path of [
      launcher,
      directory + "/office_launch_broker.py",
      directory + "/agent_capacity_office.py",
    ]) {
      yield* verify(path, "File", "Untrusted Office launch package.");
    }
    yield* verify(socket, "Socket", "Invalid Office broker socket.");

    yield* runOfficePreflight(["-IB", launcher, "--preflight", machine]);
  }).pipe(
    Effect.scoped,
    Effect.timeout("10 seconds"),
    Effect.provide(NodeServices.layer),
    Effect.mapError(
      (cause) =>
        new OfficeLaunchError({
          message: `${machine} automatic launch prerequisites unavailable.`,
          cause,
        }),
    ),
  );
}

export const OfficeLaunchPreflight = Context.Reference<
  (profile: OfficeProfile) => Effect.Effect<void, Error>
>("t3/OfficeLaunchPreflight", { defaultValue: () => preflight });

export const officeLaunch = Effect.fnUntraced(function* (
  phase: "checkout" | "setup",
  executable: string,
  args: readonly string[],
  projectId: string | undefined,
) {
  const host = yield* officeHost;
  if (!host) return undefined;
  const prefix = host === "office-1" ? "office1" : "nickpc";
  const profile: OfficeProfile = {
    machine: host === "office-1" ? "Office-1" : "Office-2",
    launcher: `/usr/local/lib/${prefix}-memory/office_launch.py`,
    socket: `/run/${prefix}-reserve.sock`,
  };
  if (!projectId)
    return yield* new OfficeLaunchError({ message: "Missing Office launch project." });
  const inspect = yield* inspectAdmission;
  const decision = yield* inspect(projectId);
  if ("reason" in decision) return yield* new OfficeLaunchError({ message: decision.reason });
  if (decision.offer.machine !== profile.machine) {
    return yield* new OfficeLaunchError({ message: "Office launch destination mismatch." });
  }

  // The installed stock adapter rechecks the destination at exec time,
  // including when a setup terminal delays running its command.
  const adapter = `/usr/local/lib/${prefix}-memory/agent_capacity_check.py`;
  if (process.env.T3CODE_AGENT_CAPACITY_CONTROLLER === adapter) {
    yield* Effect.tryPromise({
      try: () => trustedController(adapter),
      catch: (cause) => new OfficeLaunchError({ message: "Untrusted destination adapter.", cause }),
    });
    return {
      executable: python,
      args: [
        "-IB",
        adapter,
        "--launch",
        phase,
        profile.machine,
        String(decision.peak.bytes),
        String(decision.peak.millicores),
        "--",
        executable,
        ...args,
      ],
    };
  }

  const check = yield* OfficeLaunchPreflight;
  yield* check(profile);

  // Never resolve this from a checkout, terminal PATH or project environment.
  return {
    executable: python,
    args: [
      "-IB",
      profile.launcher,
      phase,
      String(decision.peak.bytes / 2 ** 30),
      phase === "checkout" ? "5" : "30",
      "--",
      executable,
      ...args,
    ],
  };
});
