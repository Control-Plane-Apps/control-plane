import { describe, expect, it } from "@effect/vitest";
import { evaluateCapacity } from "../src/agentMachines/admission.ts";
import { buildCapacity } from "./publish-agent-capacity.ts";
import { G, mac, office, target } from "./agent-capacity.fixtures.ts";

const now = 1800000000000;
describe("controller publication", () => {
  it("bounds a brief I/O spike against remaining aggregate growth on either Office host", () => {
    for (const second of [false, true]) {
      for (const reading of [
        { hostAvg10: 18.34 },
        { hostAvg10: 12.43, hostAvg60: 6.03, serviceAvg10: 0.24, serviceAvg60: 0.19 },
        { serviceAvg10: 5 },
      ]) {
        const input = office(now, second, 0.75 * G);
        const { before, measuredIo, sampledIo } = input.source;
        input.pending.bytes = G / 8;
        const clearBytes = buildCapacity(input, input, now).available.bytes;
        for (const io of [before.ioPressureV1, measuredIo, sampledIo]) {
          const clear = { ...io };
          Object.assign(io, reading, { reason: "transient" });
          input.source.after = structuredClone(before);
          expect(buildCapacity(input, input, now).available.bytes).toBe(Math.floor(clearBytes / 2));
          input.envelope.bytes = 3;
          expect(buildCapacity(input, input, now).available.bytes).toBe(1);
          input.envelope.bytes = 1;
          expect(() => buildCapacity(input, input, now)).toThrow();
          input.envelope.bytes = 55 * G;
          Object.assign(io, clear);
        }
        expect(buildCapacity(input, input, now).available.bytes).toBe(clearBytes);
      }
    }
  });

  it("refuses legacy, inconsistent and unsafe I/O evidence even with another transient", () => {
    for (const invalid of [
      { hostAvg10: "5" },
      { serviceAvg10: 25 },
      { serviceAvg60: 8 },
      { hostAvg60: Number.NaN },
      { hostAvg10: -1 },
      { hostAvg10: 5 },
      { sustained: true },
      { severe: true },
      { reason: "transient" },
    ]) {
      const input = office(now);
      Object.assign(input.source.measuredIo, invalid);
      Object.assign(input.source.sampledIo, { hostAvg10: 18.34, reason: "transient" });
      expect(() => buildCapacity(input, input, now)).toThrow();
    }
    for (const invalid of [{ ioPressureV1: undefined }, { pressure: true }, { pressure: 0 }]) {
      const input = office(now);
      Object.assign(input.source.before, invalid);
      input.source.after = structuredClone(input.source.before);
      expect(() => buildCapacity(input, input, now)).toThrow();
    }
  });

  it("publishes roles from the bound owner even when a report claims development", () => {
    const mini = {
      ...mac(now),
      machine: "Mac14,3" as const,
      execution: { worker: true, manager: true, standing: true },
    };
    const service = buildCapacity(mini, mini, now);
    expect(service.execution).toEqual({ worker: false, manager: false, standing: true });
    for (const role of ["manager", "worker"] as const)
      expect(
        evaluateCapacity(service, mini.environmentId, "alpha", now, [], undefined, role),
      ).toHaveProperty("reason");
    for (const host of [mac(now), office(now), office(now, true)])
      expect(buildCapacity(host, host, now).execution).toEqual({
        worker: true,
        manager: true,
        standing: true,
      });
  });

  it("binds measured demand, attribution and profile expiry to the same host publication", () => {
    for (const input of [office(now), mac(now)]) {
      const { forecasts, attributed, ...host } = input;
      const ticksPerSecond = input.machine === "Mac16,1" ? 1e9 : 100;
      const provider = { pid: 1, start: "birth" };
      const row = {
        ...provider,
        parent: null,
        before: { start: "birth", cpu: 0, rssBytes: 0 },
        cpu: ticksPerSecond / 4,
        rssBytes: G / 4,
        chargedPrivateBytes: G / 8,
      };
      const current = {
        machine: host.machine,
        environmentId: host.environmentId,
        boot: host.boot,
        sampledAt: now,
        elapsedMs: 1000,
        ticksPerSecond,
        complete: true,
        roots: [{ ...provider, projectId: "alpha", threadId: "first", requestId: "request" }],
        processes: [row, { ...row, pid: 2, parent: provider }],
      };
      const history = [
        {
          ...current,
          sampledAt: now - 10000,
          measurement: "provider + child",
          expiresAt: now + 500,
        },
      ];
      const demand = { history, current };
      const envelope = { bytes: (G * 3) / 4, millicores: 1000 };
      // The Mac envelope no longer caps memory, so match its room with pending.
      const pending =
        input.machine === "Mac16,1" ? { bytes: (G * 3) / 4, millicores: 0 } : input.pending;
      const publication = buildCapacity(input, { ...host, demand, envelope, pending }, now);
      expect(publication.available.bytes).toBe((G * 3) / 4);
      expect(publication.expiresAt).toBe(now + 500);
      expect(publication.projects.alpha).toEqual({ bytes: G / 2, millicores: 500 });
      const claim = {
        thread_id: "first",
        request_id: "request",
        peak_bytes: G / 2,
        peak_millicores: 500,
      };
      const inspect = (request_id: string) =>
        evaluateCapacity(publication, host.environmentId, "alpha", now, [{ ...claim, request_id }]);
      expect(inspect("request")).toHaveProperty("offer.headroom", 1);
      expect(inspect("second")).toHaveProperty("reason");
      expect(() => buildCapacity(input, { ...host, forecasts, attributed, demand }, now)).toThrow();
      const incomplete = { ...demand, current: { ...current, complete: false } };
      expect(() => buildCapacity(input, { ...host, demand: incomplete }, now)).toThrow();
    }
  });
  it("uses the Office-1 broker transition and actual ancestor room without a Windows RAM floor", () => {
    for (const delta of [0, 0.75, 1.5, 0.75, 0]) {
      const input = office(now, false, delta * G);
      const result = buildCapacity(target, input, now);
      expect(result.available.bytes).toBe((46.75 - delta) * G);
      expect(result.expiresAt).toBe(now + 5000);
      expect(evaluateCapacity(result, target.environmentId, "alpha", now, [])).toHaveProperty(
        "offer",
      );
      input.source.ancestorHeadroom = [G];
      expect(buildCapacity(target, input, now).available.bytes).toBe(G);
    }
  });
  it("keeps 121C limits while overlapping scopes become resident", () => {
    // Observed high, max, reported growth and reread growth from bounded121c.
    // Other inputs are synthetic, using the observed service charge and MemTotal.
    for (const [scopes, high, hard, external, growth] of [
      [0, 52344913920, 53418655744, 0, 0],
      [1, 51539607552, 52613349376, 805306368, 771141632],
      [2, 50734301184, 51808043008, 1576419328, 1542254592],
      [1, 51539607552, 52613349376, 771125248, 771112960],
      [0, 52344913920, 53418655744, 0, 0],
    ] as const) {
      const input = office(now);
      const source = input.source;
      const used = 304099328;
      const report = {
        ...source.before,
        limits: [high, hard],
        external,
        scopes,
        cap: hard,
        used,
        dev: 192 * 1024 ** 2,
        total: 57910771712,
        budget: 57910771712,
        available: Math.floor(52.66 * G) - scopes * 805306368 + external,
      };
      const evidence = {
        ...input,
        source: {
          ...source,
          before: report,
          after: report,
          limits: report.limits,
          inventory: { ...source.inventory, scopes, growth: Number(growth) },
        },
      };
      const decision = buildCapacity(target, evidence, now);
      expect(decision.available.bytes).toBe(hard - used - 2 * G);
      expect(evaluateCapacity(decision, target.environmentId, "alpha", now, [])).toHaveProperty(
        "offer",
      );
      evidence.source.inventory.growth = external + 1;
      expect(() => buildCapacity(target, evidence, now)).toThrow();
    }
  });
  it("discounts excess above the Office-2 working budget once", () => {
    const input = office(now, true);
    const decision = buildCapacity(input, input, now);
    expect(decision.available.bytes).toBe(16.75 * G);
    input.source.before.host.free = 0;
    input.source.after = structuredClone(input.source.before);
    expect(buildCapacity(input, input, now)).toEqual(decision);
    expect(() => buildCapacity(target, input, now)).toThrow();
  });
  it("checks Office-2 shared CI growth, service reservations and swap once", () => {
    const input = office(now, true);
    const cap = 14.75 * G;
    const report = {
      ...input.source.before,
      mode: "sharing",
      active: ["heavy"],
      busy: true,
      peaks: { heavy: 9 * G },
      charged: { heavy: 4 * G },
      ci_growth: 5 * G,
      cap,
      limits: [cap - G, cap],
      protected: G,
      swap_charge: G / 4,
    };
    const source = {
      ...input.source,
      before: report,
      after: report,
      limits: report.limits,
      inventory: { ...input.source.inventory, service: { growth: G } },
    };
    expect(buildCapacity(input, { ...input, source }, now).available.bytes).toBe(10.5 * G);
    for (const change of [
      { charged: {} },
      { peaks: { heavy: 16 * G } },
      { protected: 0 },
      { pending: true },
    ]) {
      const r = { ...report, ...change };
      expect(() =>
        buildCapacity(input, { ...input, source: { ...source, before: r, after: r } }, now),
      ).toThrow();
    }
  });
  it("converts Mac CPU percent, subtracts locked reservations and untracked pending growth once", () => {
    const input = mac(now);
    input.pending = { bytes: G / 2, millicores: 500 };
    const sample = buildCapacity(input, input, now);
    expect(sample.available).toEqual({ bytes: G, millicores: 4500 });
    const claim = { thread_id: "a", request_id: "new", peak_bytes: G / 2, peak_millicores: 250 };
    const credited = buildCapacity(
      input,
      { ...input, attributed: { a: { requestId: "new", bytes: G / 4, millicores: 50 } } },
      now,
    );
    expect(evaluateCapacity(credited, input.environmentId, "alpha", now, [claim])).toHaveProperty(
      "offer.headroom",
      1.5,
    );
    expect(
      evaluateCapacity(credited, input.environmentId, "alpha", now, [
        { ...claim, request_id: "other" },
      ]),
    ).toHaveProperty("offer.headroom", 1);
    for (const sample of [[G, 650, 119 * G, 2], [G, 650, G, 1], [G, 10, 119 * G, 1], null])
      expect(() =>
        buildCapacity(input, { ...input, source: { ...input.source, sample } }, now),
      ).toThrow();
  });
  it("admits a Mac agent on measured room past a small envelope, charging running agents once", () => {
    const input = mac(now);
    // Today's MacBook: 6.9 GiB physical room after the cushion, 1.6 GiB envelope.
    input.source.sample = [7 * G, 650, 119 * G, 1];
    input.source.reservations = [];
    input.envelope.bytes = 1.625 * G;
    const running = { thread_id: "a", request_id: "r", peak_bytes: 4 * G, peak_millicores: 250 };
    const credited = buildCapacity(
      input,
      { ...input, attributed: { a: { requestId: "r", bytes: 3 * G, millicores: 0 } } },
      now,
    );
    expect(credited.available.bytes).toBe(7 * G - G / 4);
    const agent = { bytes: 3.5 * G, millicores: 500 };
    expect(
      evaluateCapacity(credited, input.environmentId, "alpha", now, [running], agent),
    ).toHaveProperty("offer");
    // Without the resident credit the full 4 GiB peak blocks the same agent.
    const uncredited = buildCapacity(input, input, now);
    expect(
      evaluateCapacity(uncredited, input.environmentId, "alpha", now, [running], agent),
    ).toEqual({ reason: "insufficient memory after pending demand" });
    // Office still caps memory at its envelope.
    const linux = office(now);
    linux.envelope.bytes = G;
    expect(buildCapacity(linux, linux, now).available.bytes).toBe(G);
  });
  it("keeps a Mac decision valid through a slow cycle, within the server's 15 s guard", () => {
    const input = { ...mac(now), sampledAt: now - 9000, expiresAt: now + 3000 };
    const sample = buildCapacity(input, input, now);
    expect(sample.expiresAt).toBe(now + 3000);
    expect(evaluateCapacity(sample, input.environmentId, "alpha", now, [])).toHaveProperty("offer");
    expect(() =>
      buildCapacity(input, { ...input, sampledAt: now - 12000, expiresAt: now + 1 }, now),
    ).toThrow();
    const linux = { ...office(now), sampledAt: now - 9000, expiresAt: now + 3000 };
    expect(() => buildCapacity(linux, linux, now)).toThrow();
  });
  it("refuses missing evidence, generation changes, kernel drift, holds and stale clocks", () => {
    const input = office(now);
    const { source } = input;
    for (const change of [
      { authorized: false },
      { environmentId: "other" },
      { boot: "other" },
      { releaseHold: true },
      { helperPassed: false },
      { ciPending: true },
      { forecasts: {} },
      { attributed: undefined },
      { pending: undefined },
      { source: { ...source, limits: [G, 2 * G] } },
      { source: { ...source, writer: [321, 123457] } },
      { source: { ...source, monotonic: 106 } },
      { source: { ...source, ancestorHeadroom: [] } },
      { source: { ...source, after: { ...source.after, generation: "cd".repeat(16) } } },
      { source: { ...source, inventory: { ...source.inventory, ts: now / 1000 - 7 } } },
    ])
      expect(() => buildCapacity(target, { ...input, ...change }, now)).toThrow();
    for (const change of [
      { mode: "unavailable", mono: 0, limits: [] },
      { mode: "unsafe" },
      { mode: "drain" },
      { pressure: true },
      { pending: true },
      { unknown: true },
      { hold: true },
      { protocol: 120 },
      { swap: G },
      { cap: G },
      ...[{ game: 1 }, { host: "Office-2" }, { disk: G }, { ts: now / 1000 - 19 }].map((p) => ({
        host: { ...source.before.host, ...p },
      })),
    ]) {
      const r = { ...source.before, ...change };
      expect(() =>
        buildCapacity(target, { ...input, source: { ...source, before: r, after: r } }, now),
      ).toThrow();
    }
    expect(() => buildCapacity(target, input, now + 5000)).toThrow();
  });
});
