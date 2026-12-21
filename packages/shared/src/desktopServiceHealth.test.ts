// @effect-diagnostics nodeBuiltinImport:off - Exercise native service ownership in disposable filesystem fixtures.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { expect, it, vi } from "vite-plus/test";
import { desktopServiceHealth } from "./desktopServiceHealth.ts";
import {
  ServiceLeaseLost,
  contact,
  serveControl,
  type ServiceStatus,
} from "./independentService.ts";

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
      await expect(contact(root, "reattach", "wrong-generation")).rejects.toThrow();
      const first = await contact(root, "attach");
      if (!first.lease) throw Error("Missing fixture lease");
      const health = desktopServiceHealth(root, { ...first, lease: first.lease });
      try {
        expect(await health.check()).toBe(true);
        expect(health.version()).toBe(owner.version);
        const watching = health.check(true);
        const next = await contact(root, "attach");
        expect(next.lease).not.toBe(first.lease);
        await expect(contact(root, "status", first.lease)).rejects.toBeInstanceOf(ServiceLeaseLost);
        await expect(contact(root, "reattach", next.generation)).rejects.toThrow();
        expect((await contact(root, "status", next.lease)).ready).toBe(true);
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

it("ignores a late discovery after intentional detach", async () => {
  vi.useFakeTimers();
  const reply = Promise.withResolvers<ServiceStatus>();
  const request = vi
    .fn<typeof contact>()
    .mockRejectedValueOnce(Error("gone"))
    .mockReturnValue(reply.promise);
  const replace = vi.fn(async () => {});
  const health = desktopServiceHealth("fixture", owner, request, replace);
  try {
    expect(await health.check()).toBe(false);
    await vi.advanceTimersByTimeAsync(1000);
    expect(request).toHaveBeenCalledTimes(2);
    health.stop();
    reply.resolve({ ...owner, generation: "new" });
    await vi.advanceTimersByTimeAsync(3000);
    expect(replace).not.toHaveBeenCalled();
    expect(request).toHaveBeenCalledTimes(2);
    expect(health.version()).toBeNull();
  } finally {
    health.stop();
    vi.useRealTimers();
  }
});

it("backs off after 60 probes and never replays an ambiguous lease claim", async () => {
  vi.useFakeTimers();
  const request = vi.fn<typeof contact>().mockRejectedValue(Error("gone"));
  const replace = vi.fn(async (next: ServiceStatus) => {
    if (next.generation === "uncertain") throw Error("lost acknowledgement");
    health.stop();
  });
  const health = desktopServiceHealth("fixture", owner, request, replace);
  try {
    await health.check();
    await vi.advanceTimersByTimeAsync(61000);
    expect(request.mock.calls.filter((call) => call[2] === "")).toHaveLength(60);
    let generation = "uncertain";
    request.mockImplementation(async (_, operation, lease) => {
      if (operation !== "status" || lease !== "") throw Error("old lease");
      return { ...owner, generation };
    });
    await vi.advanceTimersByTimeAsync(28_999);
    expect(replace).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(60_001);
    expect(replace).toHaveBeenCalledTimes(1);
    generation = "replacement";
    await vi.advanceTimersByTimeAsync(30_000);
    expect(replace.mock.calls.map(([next]) => next.generation)).toEqual([
      "uncertain",
      "replacement",
    ]);
    expect(vi.getTimerCount()).toBe(0);
    expect(health.version()).toBeNull();
  } finally {
    health.stop();
    vi.useRealTimers();
  }
});

for (const reason of ["detach", "revoked", "replacement"]) {
  it("rejects a late successful lease retry after " + reason, async () => {
    vi.useFakeTimers();
    const late = Promise.withResolvers<ServiceStatus>();
    const request = vi
      .fn<typeof contact>()
      .mockRejectedValueOnce(Error("transient"))
      .mockReturnValueOnce(late.promise)
      .mockResolvedValue(owner);
    const recovered = vi.fn();
    const health = desktopServiceHealth("fixture", owner, request, undefined, recovered);
    try {
      expect(await health.check()).toBe(false);
      const retry = health.check();
      if (reason === "detach") health.stop();
      else {
        if (reason === "revoked") request.mockRejectedValueOnce(new ServiceLeaseLost());
        else request.mockResolvedValueOnce({ ...owner, generation: "other" });
        expect(await health.check()).toBe(false);
      }
      late.resolve(owner);
      expect(await retry).toBe(false);
      expect(await health.check()).toBe(false);
      expect(health.version()).toBeNull();
      expect(recovered).not.toHaveBeenCalled();
    } finally {
      health.stop();
      vi.useRealTimers();
    }
  });
}

it("does not infer an attachment from public health after a lost claim reply", async () => {
  vi.useFakeTimers();
  const replacement = { ...owner, generation: "new", version: "1.2.4" };
  const request = vi
    .fn<typeof contact>()
    .mockRejectedValueOnce(Error("gone"))
    .mockResolvedValue(replacement);
  const claim = vi.fn(async () => {
    throw Error("reply lost");
  });
  const recovered = vi.fn();
  const health = desktopServiceHealth("fixture", owner, request, claim, recovered);
  try {
    await health.check();
    await vi.advanceTimersByTimeAsync(5000);
    expect(claim).toHaveBeenCalledTimes(1);
    expect(
      request.mock.calls.slice(1).every(([, op, lease]) => op === "status" && lease === ""),
    ).toBe(true);
    expect(recovered).not.toHaveBeenCalled();
    expect(health.version()).toBeNull();
  } finally {
    health.stop();
    vi.useRealTimers();
  }
});
