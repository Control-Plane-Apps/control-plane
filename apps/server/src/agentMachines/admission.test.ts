import { describe, expect, it } from "@effect/vitest";
import { evaluateCapacity } from "./admission.ts";

const demand = { bytes: 1024, millicores: 500 };
const sample = {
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
    ).toHaveProperty("offer.headroom", 1);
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
