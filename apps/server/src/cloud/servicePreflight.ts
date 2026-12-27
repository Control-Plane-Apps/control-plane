import packageJson from "../../package.json" with { type: "json" };
import { SERVICE_LAUNCHER_CAPABILITY, SERVICE_LAUNCHER_PROTOCOL } from "./serviceProtocol.ts";

export const servicePreflightArguments = (databasePath: string) => [
  "__service-preflight",
  "--database-path",
  databasePath,
  "--launcher-protocol",
  String(SERVICE_LAUNCHER_PROTOCOL),
  "--launcher-capability",
  SERVICE_LAUNCHER_CAPABILITY,
];

export type ServicePreflightResult =
  | {
      readonly status: "ready";
      readonly version: string;
      readonly readerCapability: typeof SERVICE_LAUNCHER_CAPABILITY;
      readonly launcherProtocol: typeof SERVICE_LAUNCHER_PROTOCOL;
    }
  | {
      readonly status: "blocked";
      readonly version: string;
      readonly reason: string;
    };

export function runServicePreflight(input: {
  /** Older servers always pass this flag when invoking a staged preflight. */
  readonly databasePath: string;
  readonly launcherProtocol: number;
  readonly launcherCapability?: string;
  readonly version?: string;
}): ServicePreflightResult {
  const version = input.version ?? packageJson.version;
  if (
    input.launcherProtocol !== SERVICE_LAUNCHER_PROTOCOL ||
    input.launcherCapability !== SERVICE_LAUNCHER_CAPABILITY
  ) {
    return {
      status: "blocked",
      version,
      reason:
        "This release requires a newer Control Plane service launcher. Update it on the server machine.",
    };
  }

  return {
    status: "ready",
    version,
    readerCapability: SERVICE_LAUNCHER_CAPABILITY,
    launcherProtocol: SERVICE_LAUNCHER_PROTOCOL,
  };
}

export function decodeServicePreflightResult(value: unknown): ServicePreflightResult | undefined {
  if (typeof value !== "object" || value === null) {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  if (
    record.status === "ready" &&
    record.readerCapability === SERVICE_LAUNCHER_CAPABILITY &&
    record.launcherProtocol === SERVICE_LAUNCHER_PROTOCOL &&
    typeof record.version === "string"
  ) {
    return {
      status: "ready",
      version: record.version,
      readerCapability: SERVICE_LAUNCHER_CAPABILITY,
      launcherProtocol: SERVICE_LAUNCHER_PROTOCOL,
    };
  }
  if (
    record.status === "blocked" &&
    typeof record.version === "string" &&
    typeof record.reason === "string"
  ) {
    return { status: "blocked", version: record.version, reason: record.reason };
  }
  return undefined;
}
