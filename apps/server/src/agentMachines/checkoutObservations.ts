import * as NodeUtil from "node:util";

export type Observation = { readonly command: string; readonly args: readonly string[] };

export const prerequisiteReads = [
  ["config", "--get", "checkout.workers"],
  ["rev-parse", "--git-common-dir"],
  ["rev-parse", "--show-toplevel"],
  ["symbolic-ref", "--quiet", "--short", "HEAD"],
];

// Check the complete trace after the driver returns. It can swallow errors during cache invalidation.
export function assertOnlyPrerequisiteReads(calls: readonly Observation[]) {
  for (const { command, args } of calls) {
    if (
      command !== "git" ||
      !prerequisiteReads.some((read) => NodeUtil.isDeepStrictEqual(args, read))
    ) {
      throw new Error(`Unexpected launch: ${command} ${args.join(" ")}`);
    }
  }
}
