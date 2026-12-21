// @effect-diagnostics nodeBuiltinImport:off - local desktop and CLI socket identity.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { sha256 } from "@noble/hashes/sha2";

export interface DesktopAppControlAddress {
  readonly address: string;
  readonly directory: string | null;
}

function shortHash(value: string): string {
  return Array.from(sha256(new TextEncoder().encode(value)).slice(0, 12), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

/**
 * Returns the local-only socket address shared by the desktop shell and CLI.
 * The state directory is hashed so custom Control Plane homes cannot exceed Unix socket
 * path limits.
 */
export function resolveDesktopAppControlAddress(input: {
  readonly stateDir: string;
  readonly platform: NodeJS.Platform;
  readonly tempDir: string;
  readonly userId: number | undefined;
  readonly joinPath: (...segments: readonly string[]) => string;
}): DesktopAppControlAddress {
  // The CLI can arrive before userdata exists. Resolve the home in that case.
  const parent = NodePath.dirname(input.stateDir);
  const identity = NodeFS.lstatSync(input.stateDir, { throwIfNoEntry: false })
    ? NodeFS.realpathSync(input.stateDir)
    : NodeFS.lstatSync(parent, { throwIfNoEntry: false })
      ? NodePath.join(NodeFS.realpathSync(parent), NodePath.basename(input.stateDir))
      : input.stateDir;
  const stateHash = shortHash(identity);
  if (input.platform === "win32") {
    return {
      address: `\\\\.\\pipe\\t3code-app-${stateHash}`,
      directory: null,
    };
  }

  const userKey = input.userId === undefined ? stateHash.slice(0, 12) : input.userId;
  const directory = input.joinPath(input.tempDir, `t3code-${userKey}`);
  return {
    address: input.joinPath(directory, `${stateHash}.sock`),
    directory,
  };
}
