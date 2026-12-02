import { realpath, stat } from "node:fs/promises";
import { join } from "node:path";

/** Both homes are absolute paths resolved with the environment of their own account. */
export async function claudeAccountHistoryMode(
  previousHome: string,
  nextHome: string,
): Promise<"nativeResume" | "handover"> {
  try {
    const [previous, next] = await Promise.all([
      realpath(join(previousHome, "projects")),
      realpath(join(nextHome, "projects")),
    ]);
    return previous === next && (await stat(next)).isDirectory() ? "nativeResume" : "handover";
  } catch {
    return "handover";
  }
}
