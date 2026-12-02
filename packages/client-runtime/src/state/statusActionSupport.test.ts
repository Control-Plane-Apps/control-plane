import { describe, expect, it } from "vite-plus/test";
import { EnvironmentId, type ExecutionEnvironmentDescriptor } from "@t3tools/contracts";
import { peerSupportsStatusActions, statusActionFailureMessage } from "./statusActionSupport.ts";

describe("status action compatibility", () => {
  const host = {
    environmentId: EnvironmentId.make("mini"),
    serverVersion: "0.0.106",
  } as ExecutionEnvironmentDescriptor;
  const peer = {
    environmentId: EnvironmentId.make("macbook"),
    label: "MacBook",
    state: "online",
  } as const;

  it("recognizes a hydrated legacy board only on the known rollup version", () => {
    expect(peerSupportsStatusActions(peer, host)).toBe(false);
    expect(peerSupportsStatusActions({ ...peer, snapshotSequence: 0 }, host)).toBeUndefined();
    expect(peerSupportsStatusActions({ ...peer, statusActions: true }, host)).toBe(true);
    expect(peerSupportsStatusActions({ ...peer, state: "offline" }, host)).toBeUndefined();
    expect(peerSupportsStatusActions(peer, { ...host, serverVersion: "0.0.107" })).toBeUndefined();
  });

  it("explains the raw defect an old RPC server returns", () => {
    expect(
      statusActionFailureMessage("Unknown request tag: server.assistantStatusAction", "Mini"),
    ).toBe("Update Control Plane on Mini to use this.");
    expect(statusActionFailureMessage({ detail: "MacBook isn't reachable." }, "Mini")).toBe(
      "MacBook isn't reachable.",
    );
  });
});
