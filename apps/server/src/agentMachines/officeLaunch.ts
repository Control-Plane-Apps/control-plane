import { HostProcessPlatform } from "@t3tools/shared/hostProcess";
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import * as NodeOS from "node:os";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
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

const run = NodeUtil.promisify(NodeChildProcess.execFile);
const python = "/usr/bin/python3";

function preflight({ machine, launcher, socket }: OfficeProfile) {
  return Effect.tryPromise({
    try: async (signal) => {
      // Check each parent before following it. Python imports its installed siblings.
      const directory = NodePath.dirname(launcher);
      for (const path of ["/", "/usr", "/usr/local", "/usr/local/lib", directory, "/run"]) {
        const entry = await NodeFSP.lstat(path);
        if (!entry.isDirectory() || entry.uid !== 0 || (entry.mode & 0o022) !== 0) {
          throw new Error("Untrusted Office launch directory.");
        }
      }
      for (const path of [
        launcher,
        directory + "/office_launch_broker.py",
        directory + "/agent_capacity_office.py",
      ]) {
        const entry = await NodeFSP.lstat(path);
        if (!entry.isFile() || entry.uid !== 0 || (entry.mode & 0o022) !== 0) {
          throw new Error("Untrusted Office launch package.");
        }
      }
      const broker = await NodeFSP.lstat(socket);
      if (!broker.isSocket() || broker.uid !== 0) throw new Error("Invalid Office broker socket.");
      await run(python, ["-IB", launcher, "--preflight", machine], {
        cwd: "/",
        env: { PATH: "/usr/bin:/bin" },
        timeout: 10000,
        maxBuffer: 4096,
        signal,
      });
    },
    catch: (cause) =>
      new Error(`${machine} automatic launch prerequisites unavailable.`, { cause }),
  });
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
  if (!projectId) return yield* Effect.fail(new Error("Missing Office launch project."));
  const inspect = yield* inspectAdmission;
  const decision = yield* inspect(projectId);
  if ("reason" in decision) return yield* Effect.fail(new Error(decision.reason));
  if (decision.offer.machine !== profile.machine) {
    return yield* Effect.fail(new Error("Office launch destination mismatch."));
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
