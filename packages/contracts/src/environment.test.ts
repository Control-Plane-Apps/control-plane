import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { ExecutionEnvironmentDescriptor, supportsAssistantStatusActions } from "./environment.ts";

const decodeDescriptor = Schema.decodeUnknownSync(ExecutionEnvironmentDescriptor);

const descriptor = {
  environmentId: "environment-1",
  label: "Local",
  platform: { os: "darwin", arch: "arm64" },
  serverVersion: "0.0.32",
  capabilities: { repositoryIdentity: true },
} as const;

describe("ExecutionEnvironmentDescriptor", () => {
  it("requires an explicit boolean for linked manager support", () => {
    expect(decodeDescriptor(descriptor).capabilities.remoteManagerV1).toBeUndefined();
    for (const remoteManagerV1 of [true, false]) {
      const decoded = decodeDescriptor({ ...descriptor, capabilities: { remoteManagerV1 } });
      expect(decoded.capabilities.remoteManagerV1).toBe(remoteManagerV1);
    }
    expect(() =>
      decodeDescriptor({ ...descriptor, capabilities: { remoteManagerV1: "true" } }),
    ).toThrow();
  });

  it("uses the advertised status action capability and recognizes the original release", () => {
    for (const [serverVersion, expected] of [
      ["0.0.104", false],
      ["0.0.105", false],
      ["0.0.106", true],
    ] as const) {
      expect(
        supportsAssistantStatusActions(decodeDescriptor({ ...descriptor, serverVersion })),
      ).toBe(expected);
      const explicit = decodeDescriptor({
        ...descriptor,
        serverVersion,
        capabilities: { assistantStatusActions: !expected },
      });
      expect(supportsAssistantStatusActions(explicit)).toBe(!expected);
    }
  });

  it("requires an advertised required-worktree bootstrap capability", () => {
    expect(decodeDescriptor(descriptor).capabilities.requiredWorktreeBootstrap).toBeUndefined();
    expect(
      decodeDescriptor({
        ...descriptor,
        capabilities: { ...descriptor.capabilities, requiredWorktreeBootstrap: true },
      }).capabilities.requiredWorktreeBootstrap,
    ).toBe(true);
  });

  it("treats a missing pull-request capability as unsupported under version skew", () => {
    expect(decodeDescriptor(descriptor).capabilities.pullRequests).toBeUndefined();
  });

  it("preserves an advertised pull-request capability", () => {
    expect(
      decodeDescriptor({
        ...descriptor,
        capabilities: { ...descriptor.capabilities, pullRequests: true },
      }).capabilities.pullRequests,
    ).toBe(true);
  });

  it("treats a missing attachment upload capability as unsupported", () => {
    expect(decodeDescriptor(descriptor).capabilities.attachmentUploads).toBeUndefined();
  });

  it("preserves an advertised attachment upload capability", () => {
    expect(
      decodeDescriptor({
        ...descriptor,
        capabilities: { ...descriptor.capabilities, attachmentUploads: true },
      }).capabilities.attachmentUploads,
    ).toBe(true);
  });

  it("preserves the server's generic attachment upload limit", () => {
    expect(
      decodeDescriptor({
        ...descriptor,
        capabilities: {
          ...descriptor.capabilities,
          fileAttachments: { maxUploadBytes: 50 * 1024 * 1024 },
        },
      }).capabilities.fileAttachments,
    ).toEqual({ maxUploadBytes: 50 * 1024 * 1024 });
  });
});
