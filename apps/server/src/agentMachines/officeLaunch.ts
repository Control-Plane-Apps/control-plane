import { HostProcessPlatform } from "@t3tools/shared/hostProcess";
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

export const officeLaunch = Effect.fnUntraced(function* (
  phase: "checkout" | "setup",
  executable: string,
  args: readonly string[],
  projectId: string | undefined,
) {
  const host = yield* officeHost;
  if (!host) return undefined;
  if (host !== "office-1") {
    return yield* Effect.fail(new Error("Office-2 has no supported automatic launch broker."));
  }
  if (!projectId) return yield* Effect.fail(new Error("Missing Office launch project."));
  const inspect = yield* inspectAdmission;
  const decision = yield* inspect(projectId);
  if ("reason" in decision) return yield* Effect.fail(new Error(decision.reason));
  if (decision.offer.machine !== "Office-1") {
    return yield* Effect.fail(new Error("Office launch destination mismatch."));
  }

  // Never resolve this from a checkout, terminal PATH or project environment.
  return {
    executable: "/usr/bin/python3",
    args: [
      "-IB",
      "/usr/local/lib/office1-memory/office_launch.py",
      phase,
      String(decision.peak.bytes / 2 ** 30),
      phase === "checkout" ? "5" : "30",
      "--",
      executable,
      ...args,
    ],
  };
});
