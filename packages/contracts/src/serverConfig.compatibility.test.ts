import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";
import { AgentPlacementSettingsPatch } from "./agentPlacement.ts";
import { ServerConfigStreamEvent } from "./server.ts";
import { DEFAULT_SERVER_SETTINGS, ServerSettings } from "./settings.ts";

const decodeConfigEvent = Schema.decodeUnknownSync(ServerConfigStreamEvent);
const decodePlacementPatch = Schema.decodeUnknownSync(AgentPlacementSettingsPatch);

const TARGET = { environmentId: "synthetic-environment", label: "Synthetic environment" };
const SERVER_CONFIG = {
  environment: {
    environmentId: TARGET.environmentId,
    label: TARGET.label,
    platform: {
      os: "darwin",
      arch: "arm64",
    },
    serverVersion: "0.0.97",
    capabilities: {
      repositoryIdentity: true,
      connectionProbe: true,
    },
  },
  auth: {
    policy: "loopback-browser",
    bootstrapMethods: ["one-time-token"],
    sessionMethods: ["browser-session-cookie", "bearer-access-token"],
    sessionCookieName: "t3_session",
  },
  cwd: "/tmp/workspace",
  keybindingsConfigPath: "/tmp/workspace/keybindings.json",
  keybindings: [],
  issues: [],
  providers: [],
  availableEditors: [],
  observability: {
    logsDirectoryPath: "/tmp/logs",
    localTracingEnabled: false,
    otlpTracesEnabled: false,
    otlpMetricsEnabled: false,
  },
  settings: Schema.encodeSync(ServerSettings)({
    ...DEFAULT_SERVER_SETTINGS,
    agentPlacement: { ...DEFAULT_SERVER_SETTINGS.agentPlacement, mode: "priority" },
  }),
};

describe("priority host configuration compatibility", () => {
  it("accepts the initial host snapshot without changing its routing mode", () => {
    const decoded = decodeConfigEvent({
      version: 1,
      type: "snapshot",
      config: SERVER_CONFIG,
    });
    expect(decoded.type).toBe("snapshot");
    if (decoded.type !== "snapshot") throw new Error("Expected snapshot");
    expect(decoded.config.settings.agentPlacement.mode).toBe("priority");
  });

  it("accepts priority settings updates after connecting", () => {
    const decoded = decodeConfigEvent({
      version: 1,
      type: "settingsUpdated",
      payload: { settings: SERVER_CONFIG.settings },
    });
    expect(decoded.type).toBe("settingsUpdated");
    if (decoded.type !== "settingsUpdated") throw new Error("Expected settings update");
    expect(decoded.payload.settings.agentPlacement.mode).toBe("priority");
  });

  it("keeps unknown routing mutations invalid", () => {
    expect(() => decodePlacementPatch({ mode: "unknown-mode" })).toThrow();
  });
});
