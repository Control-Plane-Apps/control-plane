import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { createVcsStatusAdmissionQueue } from "./sidebarVcsStatusAdmission";

const envA = EnvironmentId.make("env-a");
const envB = EnvironmentId.make("env-b");

function harness() {
  const timers: Array<() => void> = [];
  const deferred: Array<() => void> = [];
  const queue = createVcsStatusAdmissionQueue({
    intervalMs: 250,
    setTimer: (callback) => {
      timers.push(callback);
      return timers.length;
    },
    defer: (callback) => deferred.push(callback),
  });
  let notifications = 0;
  queue.subscribe(() => {
    notifications += 1;
  });
  return {
    queue,
    pendingTimers: () => timers.length,
    tick: () => {
      const next = timers.shift();
      next?.();
    },
    flushDeferred: () => {
      while (deferred.length > 0) deferred.shift()?.();
    },
    notifications: () => notifications,
  };
}

describe("createVcsStatusAdmissionQueue", () => {
  it("admits the active row at once, even before the environment is live", () => {
    const h = harness();
    h.queue.request({ environmentId: envA, cwd: "/repo/active", immediate: true });
    expect(h.queue.isAdmitted(envA, "/repo/active")).toBe(true);
    expect(h.pendingTimers()).toBe(0);
  });

  it("waits for the environment to connect, then admits background cwds one per interval", () => {
    const h = harness();
    h.queue.request({ environmentId: envA, cwd: "/w/1", immediate: false });
    h.queue.request({ environmentId: envA, cwd: "/w/2", immediate: false });
    h.queue.request({ environmentId: envA, cwd: "/w/3", immediate: false });
    expect(h.pendingTimers()).toBe(0);

    h.queue.setConnectedEnvironments([envA]);
    expect(h.queue.isAdmitted(envA, "/w/1")).toBe(false);
    expect(h.pendingTimers()).toBe(1);

    h.tick();
    expect(h.queue.isAdmitted(envA, "/w/1")).toBe(true);
    expect(h.queue.isAdmitted(envA, "/w/2")).toBe(false);
    // Never more than one timer: admissions are serialized.
    expect(h.pendingTimers()).toBe(1);

    h.tick();
    h.tick();
    expect(h.queue.isAdmitted(envA, "/w/2")).toBe(true);
    expect(h.queue.isAdmitted(envA, "/w/3")).toBe(true);
    expect(h.pendingTimers()).toBe(0);
  });

  it("deduplicates rows that share a cwd into one admission", () => {
    const h = harness();
    h.queue.setConnectedEnvironments([envA]);
    const releaseFirst = h.queue.request({ environmentId: envA, cwd: "/repo", immediate: false });
    h.queue.request({ environmentId: envA, cwd: "/repo", immediate: false });
    h.tick();
    expect(h.queue.isAdmitted(envA, "/repo")).toBe(true);
    expect(h.pendingTimers()).toBe(0);

    releaseFirst();
    h.flushDeferred();
    expect(h.queue.isAdmitted(envA, "/repo")).toBe(true);
  });

  it("restaggers background cwds after a reconnect instead of resubscribing all at once", () => {
    const h = harness();
    h.queue.setConnectedEnvironments([envA, envB]);
    h.queue.request({ environmentId: envA, cwd: "/active", immediate: true });
    h.queue.request({ environmentId: envA, cwd: "/w/1", immediate: false });
    h.queue.request({ environmentId: envA, cwd: "/w/2", immediate: false });
    h.queue.request({ environmentId: envB, cwd: "/other", immediate: false });
    h.tick();
    h.tick();
    h.tick();
    expect(h.queue.isAdmitted(envA, "/w/2")).toBe(true);

    h.queue.setConnectedEnvironments([envB]);
    expect(h.queue.isAdmitted(envA, "/active")).toBe(true);
    expect(h.queue.isAdmitted(envA, "/w/1")).toBe(false);
    expect(h.queue.isAdmitted(envA, "/w/2")).toBe(false);
    expect(h.queue.isAdmitted(envB, "/other")).toBe(true);
    expect(h.pendingTimers()).toBe(0);

    h.queue.setConnectedEnvironments([envA, envB]);
    expect(h.queue.isAdmitted(envA, "/w/1")).toBe(false);
    h.tick();
    expect(h.queue.isAdmitted(envA, "/w/1")).toBe(true);
    expect(h.queue.isAdmitted(envA, "/w/2")).toBe(false);
    h.tick();
    expect(h.queue.isAdmitted(envA, "/w/2")).toBe(true);
  });

  it("keeps the admission when a row switches between active and background in one commit", () => {
    const h = harness();
    h.queue.setConnectedEnvironments([envA]);
    const releaseActive = h.queue.request({ environmentId: envA, cwd: "/w", immediate: true });
    releaseActive();
    h.queue.request({ environmentId: envA, cwd: "/w", immediate: false });
    h.flushDeferred();
    expect(h.queue.isAdmitted(envA, "/w")).toBe(true);
    expect(h.pendingTimers()).toBe(0);
  });

  it("drops a cwd once its last row releases it", () => {
    const h = harness();
    h.queue.setConnectedEnvironments([envA]);
    const release = h.queue.request({ environmentId: envA, cwd: "/w", immediate: true });
    const before = h.notifications();
    release();
    h.flushDeferred();
    expect(h.queue.isAdmitted(envA, "/w")).toBe(false);
    expect(h.notifications()).toBeGreaterThan(before);
  });

  it("skips a released cwd that was still waiting", () => {
    const h = harness();
    h.queue.setConnectedEnvironments([envA]);
    const release = h.queue.request({ environmentId: envA, cwd: "/gone", immediate: false });
    h.queue.request({ environmentId: envA, cwd: "/kept", immediate: false });
    release();
    h.flushDeferred();
    h.tick();
    expect(h.queue.isAdmitted(envA, "/kept")).toBe(true);
    expect(h.queue.isAdmitted(envA, "/gone")).toBe(false);
  });
});
