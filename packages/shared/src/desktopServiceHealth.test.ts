import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { expect, it, vi } from "vite-plus/test";
import { desktopServiceHealth } from "./desktopServiceHealth.ts";
import { contact, serveControl, type ServiceStatus } from "./independentService.ts";

const identity = {
  host: "127.0.0.1",
  port: 3773,
  appId: "fixture",
  tailscaleServeEnabled: false,
  tailscaleServePort: 443,
};
const owner = {
  ...identity,
  pid: 100,
  generation: "first",
  version: "1.2.3",
  ready: true,
  lease: "fixture",
  protocol: 1,
};

it("expires a silent service synchronously and rejects late evidence", async () => {
  vi.useFakeTimers();
  const reply = Promise.withResolvers<ServiceStatus>();
  const request = vi
    .fn<typeof contact>()
    .mockResolvedValueOnce(owner)
    .mockReturnValue(reply.promise);
  const health = desktopServiceHealth("fixture", owner, request);
  try {
    expect(health.version()).toBeNull();
    expect(await health.check()).toBe(true);
    expect(health.version()).toBe(owner.version);
    await vi.advanceTimersByTimeAsync(2501);
    expect(health.version()).toBeNull();
    expect(request).toHaveBeenCalledTimes(2);
    reply.resolve(owner);
    await vi.advanceTimersByTimeAsync(1);
    expect(health.version()).toBeNull();
  } finally {
    health.stop();
    vi.useRealTimers();
  }
});

it("discards superseded and detached responses and recovers after a temporary outage", async () => {
  const old = Promise.withResolvers<ServiceStatus>();
  const detached = Promise.withResolvers<ServiceStatus>();
  const request = vi
    .fn<typeof contact>()
    .mockResolvedValueOnce(owner)
    .mockReturnValueOnce(old.promise)
    .mockRejectedValueOnce(Error("connection closed"))
    .mockResolvedValueOnce(owner)
    .mockResolvedValueOnce({ ...owner, generation: "replacement" })
    .mockReturnValueOnce(detached.promise);
  const health = desktopServiceHealth("fixture", owner, request);
  try {
    expect(await health.check()).toBe(true);
    const previous = health.check();
    expect(await health.check()).toBe(false);
    old.resolve(owner);
    expect(await previous).toBe(false);
    expect(health.version()).toBeNull();
    expect(await health.check()).toBe(true);
    expect(health.version()).toBe(owner.version);
    expect(await health.check()).toBe(false);
    expect(health.version()).toBeNull();
    const late = health.check();
    health.stop();
    detached.resolve(owner);
    expect(await late).toBe(false);
    expect(health.version()).toBeNull();
  } finally {
    health.stop();
  }
});

// oxlint-disable-next-line t3code/no-global-process-runtime
it.skipIf(process.platform === "win32")(
  "revokes the authenticated watch when a new desktop attaches",
  async () => {
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "cp-lease-"));
    const control = await serveControl(root, identity, owner.version, {
      credential: () => "fixture",
      drain: async () => "blocked",
      resume: async () => {},
      shutdown: () => {},
    });
    try {
      control.markReady();
      const first = await contact(root, "attach");
      if (!first.lease) throw Error("Missing fixture lease");
      const health = desktopServiceHealth(root, { ...first, lease: first.lease });
      try {
        expect(await health.check()).toBe(true);
        expect(health.version()).toBe(owner.version);
        const watching = health.check(true);
        const next = await contact(root, "attach");
        expect(next.lease).not.toBe(first.lease);
        expect(await watching).toBe(false);
        expect(health.version()).toBeNull();
        expect(await health.check()).toBe(false);
      } finally {
        health.stop();
      }
    } finally {
      control.close();
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  },
);
