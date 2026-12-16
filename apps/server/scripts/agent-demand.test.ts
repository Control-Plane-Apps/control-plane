import { describe, expect, it } from "@effect/vitest";
import { evaluateCapacity } from "../src/agentMachines/admission.ts";
import { buildAgentDemand } from "./agent-demand.ts";
import { buildCapacity } from "./publish-agent-capacity.ts";
import { mac, office, target } from "./agent-capacity.fixtures.ts";

const now = 1800000000000;
const provider = { pid: 51, start: "a" };
const child = { pid: 52, start: "b" };
const worker = { pid: 53, start: "c" };
const owner = { ...provider, projectId: "alpha", threadId: "thread", requestId: "request" };

function fixture(onMac = false) {
  const host = onMac ? mac(now) : office(now);
  const destination = { ...target, machine: host.machine };
  const ticksPerSecond = onMac ? 1e9 : 100;
  function row(
    identity: typeof provider,
    parent: typeof provider | null,
    centiseconds: number,
    rssBytes: number,
  ) {
    return {
      ...identity,
      parent,
      before: { start: identity.start, cpu: 500, rssBytes: 1 },
      cpu: 500 + (centiseconds * ticksPerSecond) / 100,
      rssBytes,
      chargedPrivateBytes: rssBytes / 2,
    };
  }
  const current = {
    ...destination,
    sampledAt: now,
    elapsedMs: 1500,
    ticksPerSecond,
    complete: true,
    roots: [owner],
    processes: [
      row(worker, child, 70, 100),
      row(provider, null, 80, 200),
      row(child, provider, 1, 80),
    ],
  };
  const past = {
    ...structuredClone(current),
    sampledAt: now - 10000,
    expiresAt: now + 6000,
    measurement: "run",
  };
  return { host, destination, current, past, history: [past] };
}

describe("measured agent demand", () => {
  for (const onMac of [true, false]) {
    it(`publishes provider and nested worker usage on ${onMac ? "Mac" : "Linux"}`, () => {
      const input = fixture(onMac);
      const result = buildAgentDemand(input.destination, input, now);
      expect(result.forecasts).toEqual({
        alpha: { measurement: "run", bytes: 380, millicores: 1007 },
      });
      expect(result.attributed).toEqual({
        thread: { requestId: "request", bytes: 190, millicores: 1006 },
      });
      const decision = buildCapacity(input.destination, { ...input.host, ...result }, now);
      expect(decision.accounted).toEqual(result.attributed);
      expect(decision.projects).toEqual({ alpha: { bytes: 380, millicores: 1007 } });
    });
  }

  it("deduplicates repeated readings and applies credit once to the matching claim", () => {
    const input = fixture();
    input.current.processes = input.current.processes.concat(
      structuredClone(input.current.processes),
    );
    const demand = buildAgentDemand(target, input, now);
    const sample = buildCapacity(target, { ...input.host, ...demand }, now);
    const available = { bytes: 570, millicores: 1008 };
    function assess(requestId: string) {
      return evaluateCapacity({ ...sample, available }, target.environmentId, "alpha", now, [
        { thread_id: "thread", request_id: requestId, peak_bytes: 380, peak_millicores: 1007 },
      ]);
    }
    expect(assess("request")).toHaveProperty("offer.headroom", 1);
    expect(assess("stale")).toHaveProperty("reason", "insufficient memory after pending demand");
  });

  it("takes independent peaks and credits only the current exclusive footprint", () => {
    const input = fixture();
    const second = structuredClone(input.past);
    second.measurement = "more CPU";
    second.elapsedMs = 500;
    input.history.push(second);
    for (const row of input.past.processes) row.before.rssBytes = 300;
    for (const row of input.current.processes) Reflect.deleteProperty(row, "chargedPrivateBytes");
    const result = buildAgentDemand(target, input, now);
    expect(result.forecasts.alpha).toEqual({
      measurement: '["more CPU","run"]',
      bytes: 900,
      millicores: 3020,
    });
    expect(result.attributed.thread).toEqual({ requestId: "request", bytes: 0, millicores: 1006 });
  });

  it("keeps simultaneous requests separate and raises a forecast for a larger tree", () => {
    const input = fixture();
    const other = { pid: 54, start: "d" };
    const { current } = input;
    current.roots.push({ ...owner, ...other, threadId: "second", requestId: "next" });
    current.processes.push({
      ...other,
      parent: null,
      before: { start: other.start, cpu: 0, rssBytes: 10 },
      cpu: 300,
      rssBytes: 500,
      chargedPrivateBytes: 420,
    });
    const demand = buildAgentDemand(target, input, now);
    expect(demand.forecasts.alpha).toMatchObject({ bytes: 500, millicores: 2000 });
    expect(demand.attributed.second).toEqual({ requestId: "next", bytes: 420, millicores: 2000 });
    expect(demand.attributed.thread?.bytes).toBe(190);
  });

  it("caps validity at the earliest measurement expiry", () => {
    const input = fixture();
    input.history.push({ ...input.past, expiresAt: now + 150 }, { ...input.past });
    expect(buildAgentDemand(target, input, now).expiresAt).toBe(now + 150);
  });

  it("keeps measured forecasts when no providers are resident", () => {
    const input = fixture();
    input.current.processes = [];
    input.current.roots = [];
    expect(buildAgentDemand(target, input, now).attributed).toEqual({});
  });

  it("refuses ambiguous, partial, recycled or incoherent evidence", () => {
    const input = fixture();
    const { current, past } = input;
    const [nested, root, direct] = current.processes;
    if (!nested || !root || !direct) throw new Error("missing fixture");
    for (const change of [
      { boot: "another" },
      { environmentId: "different" },
      { machine: "Office-2" },
      { complete: false },
      { elapsedMs: 0 },
      { sampledAt: now - 1 },
      { roots: [owner, owner] },
      { roots: [{ ...owner, requestId: " " }] },
      { roots: [{ ...owner, start: "reused" }] },
      { processes: [...current.processes, { ...nested, cpu: 501 }] },
      { processes: [root, nested] },
      { processes: [root, direct, { ...nested, start: "reused" }] },
      { processes: [root, direct, { ...nested, cpu: 499 }] },
      { processes: [root, direct, { ...nested, chargedPrivateBytes: 101 }] },
      { processes: [root, direct, { ...nested, parent: { ...child, start: "old" } }] },
      { processes: [root, direct, { ...nested, parent: worker }] },
    ]) {
      expect(() =>
        buildAgentDemand(target, { ...input, current: { ...current, ...change } }, now),
      ).toThrow();
    }
    for (const history of [
      [],
      [{ ...past, sampledAt: now + 1 }],
      [{ ...past, expiresAt: now }],
      [{ ...past, ticksPerSecond: 1 }],
      [{ ...past, complete: false }],
    ]) {
      expect(() => buildAgentDemand(target, { ...input, history }, now)).toThrow();
    }
  });
});
