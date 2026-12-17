// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "@effect/vitest";
import { LOCAL_AGENT_MACHINE } from "@t3tools/contracts";
import { evaluateCapacity } from "../src/agentMachines/admission.ts";
import { placeAgent, type PlacementCandidate } from "../src/agentMachines/placement.ts";
import { mac, office, target } from "./agent-capacity.fixtures.ts";
import { buildCapacity, publishCapacity } from "./publish-agent-capacity.ts";

const now = 1_800_000_000_000;
type Publication = Parameters<typeof evaluateCapacity>[0];

function candidate(
  sample: Publication,
  at: number,
  id: string = target.environmentId,
): PlacementCandidate {
  const local = id === LOCAL_AGENT_MACHINE;
  const decision = evaluateCapacity(sample, local ? "home" : id, "alpha", at, []);
  return {
    id,
    label: local ? "Home" : target.machine,
    capacity: "offer" in decision ? decision.offer : null,
    ineligibleReason: "reason" in decision ? decision.reason : null,
  };
}

function home(at: number) {
  const input = { ...mac(at), environmentId: "home" };
  return candidate(buildCapacity(input, input, at), at, LOCAL_AGENT_MACHINE);
}

function route(remote: PlacementCandidate, at: number, requested?: string, local = home(at)) {
  return placeAgent({
    now: at,
    requested,
    candidates: [local, remote],
    settings: {
      mode: "balanced",
      singleMachineId: null,
      localPreference: 50,
      allowLocalFallback: true,
      machines: {
        [target.environmentId]: {
          label: target.machine,
          baseUrl: "https://office.invalid",
          enabled: true,
          preference: 50,
        },
      },
    },
  });
}

function expectRefusal(remote: PlacementCandidate, at: number, reason: string) {
  expect(route(remote, at, target.machine)).toMatchObject({
    kind: "rejected",
    detail: expect.stringContaining(reason),
  });
  expect(route(remote, at)).toMatchObject({ kind: "placed", machineId: LOCAL_AGENT_MACHINE });
}

describe("routing from a controller publication", () => {
  const host = office(now).source.before.host;
  for (const [name, change] of [
    ["I/O evidence expires", { ioHistory: { at: 95 } }],
    ["combined pressure closes", { pressure: true }],
    ["I/O evidence is missing", { ioPressureV1: undefined }],
    ["I/O persists", { ioPressureV1: { ...office(now).source.before.ioPressureV1, sustained: true } }],
    ["gaming starts", { host: { ...host, game: 1 } }],
    ["CI requests the host", { pending: true }],
    ["the host sample is from another boot", { host: { ...host, boot: "old" } }],
    ["the Windows sample expires", { host: { ...host, ts: now / 1000 - 18 } }],
  ] as const) {
    it(`revokes a still-valid WSL offer on disk when ${name}`, () => {
      const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "agent-routing-"));
      try {
        const read = (): Publication =>
          JSON.parse(NodeFS.readFileSync(NodePath.join(dir, "agent-capacity.json"), "utf8"));
        const input = office(now);
        const publish = (raw: unknown) =>
          publishCapacity(
            dir,
            target,
            () => raw,
            () => now,
          );
        publish(input);
        // Windows has only 32 MiB free. The larger Linux offer should win.
        expect(route(candidate(read(), now), now)).toMatchObject({
          kind: "placed",
          machineId: target.environmentId,
        });

        // Both reads agree, so the specific safety gate must invalidate the old file.
        const report = { ...input.source.before, ...change };
        const source = { ...input.source, before: report, after: structuredClone(report) };
        expect(() => publish({ ...input, source })).toThrow();
        const revoked = read();
        expect(revoked).toMatchObject({
          state: "unsafe",
          sampledAt: now,
          available: { bytes: 0, millicores: 0 },
        });
        expectRefusal(candidate(revoked, now), now, "unsafe");
      } finally {
        NodeFS.rmSync(dir, { recursive: true, force: true });
      }
    });
  }

  it("rechecks a short-lived offer after peer discovery and refuses expired fallback too", () => {
    const input = office(now);
    input.source.monotonic = 105.5;
    const sample = buildCapacity(target, input, now);
    const remote = candidate(sample, now);
    const deadline = now + 500;
    expect(route(remote, deadline - 1)).toMatchObject({
      kind: "placed",
      machineId: target.environmentId,
    });
    expectRefusal(remote, deadline, "stale");
    expectRefusal(candidate(sample, deadline), deadline, "stale");
    const expiringHome = home(deadline - 6000);
    expect(expiringHome.capacity?.expiresAt).toBe(deadline);
    expect(route(remote, deadline, undefined, expiringHome)).toMatchObject({
      kind: "rejected",
      detail: expect.stringContaining("Local fallback unavailable"),
    });
  });

  it("rejects a foreign publication at admission and a misdelivered offer at placement", () => {
    const other = { ...office(now, true), environmentId: "other" };
    const sample = buildCapacity(other, other, now);
    expectRefusal(candidate(sample, now), now, "wrong capacity controller");
    const foreign = candidate(sample, now, other.environmentId);
    expect(foreign.capacity?.environmentId).toBe(other.environmentId);
    expectRefusal({ ...foreign, id: target.environmentId }, now, "invalid capacity");
  });
});
