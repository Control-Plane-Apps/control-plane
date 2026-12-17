import { execFile } from "node:child_process";
import { realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute } from "node:path";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";

export type Demand = { bytes: number; millicores: number };
export const initialDemand = { bytes: 640 * 1024 * 1024, millicores: 500 };
type Request = {
  environmentId: string;
  projectId: string;
  role: string;
  demand: Demand;
  launch: boolean;
  providerPids?: readonly number[];
};

// Only a live session handle from this server can supply a root. Never take
// process identity from the tool caller, a launch estimate or a remote peer.
type Root = { pid: number; isRunning: Effect.Effect<boolean, unknown> };
const roots = new Map<string, Root>();
export const trackProviderRoot = (threadId: string, root: Root) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      roots.set(threadId, root);
      return root;
    }),
    (owned) =>
      Effect.sync(() => {
        if (roots.get(threadId) === owned) roots.delete(threadId);
      }),
  );

export const providerRoot = (threadId: string) => roots.get(threadId);

// Service configuration only. Never consult the checkout, a provider's PATH,
// or the remote caller for the program to run.
export async function trustedController(file: string) {
  if (!isAbsolute(file) || (await realpath(file)) !== file) throw new Error("Invalid controller");
  for (let entry = file; ; entry = dirname(entry)) {
    const info = await stat(entry);
    if (
      (entry === file ? !info.isFile() : !info.isDirectory()) ||
      (info.mode & 0o022) !== 0 ||
      (info.uid !== 0 && info.uid !== process.getuid?.())
    )
      throw new Error("Untrusted controller");
    if (entry === dirname(entry)) return;
  }
}

function command(file: string) {
  return (request: Request) =>
    Effect.tryPromise(async (signal) => {
      await trustedController(file);
      return await new Promise<string>((resolve, reject) => {
        const child = execFile(
          file,
          [],
          {
            cwd: "/",
            env: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin" },
            signal,
            timeout: 4000,
            killSignal: "SIGKILL",
            maxBuffer: 64 * 1024,
            encoding: "utf8",
          },
          (error, output) => (error ? reject(error) : resolve(output)),
        );
        child.stdin?.on("error", reject);
        child.stdin?.end(JSON.stringify(request));
      });
    });
}

export const DestinationController = Context.Reference<
  ((request: Request) => Effect.Effect<string, unknown>) | undefined
>("t3/agentMachines/DestinationController", {
  defaultValue: () => {
    const file = process.env.T3CODE_AGENT_CAPACITY_CONTROLLER;
    return file === undefined ? undefined : command(file);
  },
});
