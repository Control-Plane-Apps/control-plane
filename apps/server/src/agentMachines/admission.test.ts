import { describe, expect, it } from "@effect/vitest";
import { evaluateCapacity } from "./admission.ts";

const demand = { bytes: 1024, millicores: 500 };
const sample = {
  machine: "Mac16,1",
  execution: { worker: true, manager: true, standing: true },
  environmentId: "host",
  sampledAt: 100,
  expiresAt: 200,
  state: "admit" as const,
  available: demand,
  projects: { project: demand },
  accounted: {},
};
const claim = { thread_id: "agent", request_id: "req", peak_bytes: 1024, peak_millicores: 500 };

describe("host controller", () => {
  it("uses the owner identity at admission and keeps unrelated Mini services eligible", () => {
    const inspect = (machine: string, role: "standing" | "manager" | "worker") =>
      evaluateCapacity(
        {
          ...sample,
          machine,
          execution:
            machine === "Mac14,3"
              ? { worker: false, manager: false, standing: true }
              : { worker: true, manager: true, standing: true },
        },
        "host",
        "project",
        150,
        [],
        undefined,
        role,
      );
    for (const role of ["worker", "manager"] as const) {
      for (const host of ["Office-1", "Office-2", "Mac16,1"])
        expect(inspect(host, role)).toHaveProperty("offer.machine", host);
      for (const host of ["Mac14,3", ""]) expect(inspect(host, role)).toHaveProperty("reason");
    }
    expect(inspect("Mac14,3", "standing")).toHaveProperty("offer");
  });

  it("discovers either development role but admits only the requested role", () => {
    for (const enabled of ["worker", "manager", "standing"] as const) {
      const execution = { worker: false, manager: false, standing: false, [enabled]: true };
      for (const role of ["worker", "manager", "standing", "discovery"] as const) {
        const decision = evaluateCapacity(
          { ...sample, execution },
          "host",
          "project",
          150,
          [],
          demand,
          role,
        );
        if (role === enabled || (role === "discovery" && enabled !== "standing"))
          expect(decision).toMatchObject({
            offer: { execution, managerCapable: enabled === "manager" },
          });
        else expect(decision).toHaveProperty("reason");
      }
    }
  });

  it("cannot substitute a machine name or a workload estimate for controller capability", () => {
    const { execution, ...legacy } = sample;
    expect(execution).toEqual({ worker: true, manager: true, standing: true });
    for (const role of ["manager", "worker", "standing"] as const)
      expect(evaluateCapacity(legacy, "host", "project", 150, [], demand, role)).toHaveProperty(
        "reason",
      );
  });

  it("fails closed on invalid identity, time, authority and holds", () => {
    for (const patch of [
      { environmentId: "other" },
      { sampledAt: 151 },
      { expiresAt: 150 },
      { expiresAt: 30000 },
      { state: "unsafe" as const },
      { state: "drain" as const },
      { projects: {} },
    ]) {
      expect(evaluateCapacity({ ...sample, ...patch }, "host", "project", 150, [])).toHaveProperty(
        "reason",
      );
    }
  });
  it("uses the higher demand on each axis without granting authority or capacity", () => {
    const estimate = { workload: "review", bytes: 2048, millicores: 1 };
    const inspect = (data: Parameters<typeof evaluateCapacity>[0], forecast = estimate) =>
      evaluateCapacity(data, "host", "project", 150, [], forecast);
    expect(inspect(sample)).toHaveProperty("reason");
    expect(inspect(sample, { ...estimate, bytes: 1, millicores: 501 })).toHaveProperty("reason");
    const ample = { ...sample, available: { bytes: 4096, millicores: 1500 } };
    expect(inspect(ample)).toMatchObject({
      peak: { bytes: 2048, millicores: 500 },
      offer: {
        headroom: 2,
        resources: { available: ample.available, peak: { bytes: 2048, millicores: 500 } },
      },
    });
    expect(inspect({ ...ample, projects: {} })).toHaveProperty("reason");
    expect(inspect({ ...ample, state: "hold" })).toHaveProperty("reason");
  });

  it("charges only the outstanding increment of each claim and never credits surplus", () => {
    const partial = {
      ...sample,
      accounted: { agent: { requestId: "req", bytes: 512, millicores: 500 } },
    };
    expect(evaluateCapacity(partial, "host", "project", 150, [claim])).toHaveProperty("reason");
    expect(
      evaluateCapacity(
        { ...partial, available: { bytes: 1536, millicores: 500 } },
        "host",
        "project",
        150,
        [claim],
      ),
    ).toMatchObject({ offer: { headroom: 1, resources: { available: demand, peak: demand } } });
    expect(
      evaluateCapacity(
        { ...sample, accounted: { agent: { requestId: "req", bytes: 9999, millicores: 500 } } },
        "host",
        "project",
        150,
        [claim],
      ),
    ).toHaveProperty("offer.headroom", 1);
    expect(
      evaluateCapacity(
        { ...sample, accounted: { agent: { requestId: "req", bytes: 1024, millicores: 0 } } },
        "host",
        "project",
        150,
        [claim],
      ),
    ).toHaveProperty("reason", expect.stringContaining("CPU"));
  });
});
