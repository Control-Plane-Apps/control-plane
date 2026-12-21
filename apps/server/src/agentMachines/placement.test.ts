import { LOCAL_AGENT_MACHINE, type AgentMachinePreference } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";

import { placeAgent, type PlacementCandidate } from "./placement.ts";

type Settings = Parameters<typeof placeAgent>[0]["settings"];

const machine = (label: string, preference: AgentMachinePreference = 50) => ({
  label,
  baseUrl: `http://${label.toLowerCase().replaceAll(" ", "-")}.tailnet.ts.net:3773`,
  enabled: true,
  preference,
});

const settings = (overrides: Partial<Settings> = {}): Settings => ({
  mode: "balanced",
  singleMachineId: null,
  localPreference: 50,
  allowLocalFallback: true,
  machines: { mini: machine("Mac Mini"), studio: machine("Studio") },
  ...overrides,
});

const local = (load = 0): PlacementCandidate => ({
  id: LOCAL_AGENT_MACHINE,
  label: "This Mac",
  ineligibleReason: null,
  capacity: {
    execution: { worker: true, manager: true, standing: true },
    machine: "Mac16,1",
    environmentId: "home",
    expiresAt: 100,
    headroom: 30 - load,
  },
});

const remote = (
  id: string,
  label: string,
  load = 0,
  ineligibleReason: string | null = null,
): PlacementCandidate => ({
  id,
  label,
  ineligibleReason,
  capacity: {
    execution: { worker: true, manager: true, standing: true },
    machine: "Office-2",
    environmentId: id,
    expiresAt: 100,
    headroom: 30 - load,
  },
});

const mini = (load = 0, reason: string | null = null) => remote("mini", "Mac Mini", load, reason);
const studio = (load = 0, reason: string | null = null) => remote("studio", "Studio", load, reason);

const place = (
  overrides: Partial<Settings>,
  candidates: ReadonlyArray<PlacementCandidate>,
  requested?: string,
) => placeAgent({ settings: settings(overrides), requested, candidates });

describe("placeAgent without an explicit machine", () => {
  it("rejects when this machine is not a candidate", () => {
    expect(place({ mode: "local" }, [mini()])).toEqual({
      kind: "rejected",
      detail: "This machine is not a candidate.",
    });
  });

  it("local mode preserves an eligible local destination", () => {
    expect(place({ mode: "local" }, [local(9), mini(0)])).toEqual({
      kind: "placed",
      machineId: LOCAL_AGENT_MACHINE,
      label: "This Mac",
    });
  });

  it("single mode places on the chosen machine when it is eligible", () => {
    expect(
      place({ mode: "single", singleMachineId: "mini" }, [local(), mini(5), studio()]),
    ).toEqual({ kind: "placed", machineId: "mini", label: "Mac Mini" });
  });

  it("single mode with no choice or 'local' places on this machine", () => {
    for (const singleMachineId of [null, LOCAL_AGENT_MACHINE]) {
      expect(place({ mode: "single", singleMachineId }, [local(), mini()])).toEqual({
        kind: "placed",
        machineId: LOCAL_AGENT_MACHINE,
        label: "This Mac",
      });
    }
  });

  it("single mode falls back to this machine with a note when the chosen one is ineligible", () => {
    const decision = place({ mode: "single", singleMachineId: "mini" }, [
      local(),
      mini(0, "offline"),
    ]);
    expect(decision).toEqual({
      kind: "placed",
      machineId: LOCAL_AGENT_MACHINE,
      label: "This Mac",
      note: "Mac Mini is unavailable: offline. Started on this machine instead.",
    });
  });

  it("single mode falls back with a note when the chosen machine is no longer a candidate", () => {
    const decision = place({ mode: "single", singleMachineId: "gone" }, [local(), mini()]);
    expect(decision.kind).toBe("placed");
    if (decision.kind !== "placed") return;
    expect(decision.machineId).toBe(LOCAL_AGENT_MACHINE);
    expect(decision.note).toContain("no longer linked or enabled");
  });

  it("single mode is rejected instead of falling back when fallback is off", () => {
    expect(
      place({ mode: "single", singleMachineId: "mini", allowLocalFallback: false }, [
        local(),
        mini(0, "no matching Project"),
      ]),
    ).toEqual({
      kind: "rejected",
      detail: "Mac Mini is unavailable: no matching Project. Fallback to this machine is off.",
    });
  });

  it("uses available capacity even against the highest preference", () => {
    expect(
      place({ localPreference: 100, machines: { mini: machine("Mac Mini", 25) } }, [
        local(2),
        mini(1),
      ]),
    ).toMatchObject({ machineId: "mini" });
  });
  it("refuses invalid capacity for local, fallback and explicit placement", () => {
    for (const capacity of [null, { environmentId: "home", expiresAt: 100, headroom: NaN }]) {
      const bad = { ...local(), capacity };
      expect(place({ mode: "local" }, [bad]).kind).toBe("rejected");
      expect(
        place({ mode: "single", singleMachineId: "mini" }, [bad, mini(0, "offline")]).kind,
      ).toBe("rejected");
      expect(place({}, [bad, mini()], "local").kind).toBe("rejected");
    }
    expect(place({}, [local(), { ...mini(), capacity: local().capacity }], "mini").kind).toBe(
      "rejected",
    );
  });

  it("balanced chooses the greatest headroom among eligible machines", () => {
    expect(place({}, [local(2), mini(0), studio(1)])).toMatchObject({ machineId: "mini" });
  });

  it("balanced considers eligible machines without weights", () => {
    expect(place({ machines: {} }, [local(2), mini(1)])).toMatchObject({ machineId: "mini" });
  });

  it("balanced leaves Manual only (weight 0) machines out of automatic choice", () => {
    const decision = place({ machines: { mini: machine("Mac Mini", 0) } }, [local(8), mini(0)]);
    expect(decision).toEqual({ kind: "placed", machineId: LOCAL_AGENT_MACHINE, label: "This Mac" });
  });

  it("balanced skips ineligible machines", () => {
    expect(place({}, [local(4), mini(0, "offline"), studio(1)])).toMatchObject({
      machineId: "studio",
    });
  });

  it("a local preference of 0 sends every automatic agent to a linked machine", () => {
    expect(place({ localPreference: 0 }, [local(0), mini(9)])).toMatchObject({
      machineId: "mini",
    });
  });

  it("never falls back automatically to manual-only local capacity", () => {
    for (const peers of [[], [mini(0, "offline")]]) {
      expect(place({ localPreference: 0 }, [local(), ...peers])).toMatchObject({
        kind: "rejected",
        detail: expect.stringContaining("manual only"),
      });
    }
  });

  it("balanced with nothing eligible is rejected when fallback is off", () => {
    const decision = place({ localPreference: 0, allowLocalFallback: false }, [
      local(0),
      mini(0, "needs re-link"),
    ]);
    expect(decision.kind).toBe("rejected");
    if (decision.kind !== "rejected") return;
    expect(decision.detail).toContain("Mac Mini (needs re-link)");
    expect(decision.detail).toContain("Fallback to this machine is off.");
  });
});

describe("placeAgent tie-breaks", () => {
  it("equal headroom uses the environment id even when the lower id is remote", () => {
    const decision = place({ machines: { aaa: machine("Alpha") } }, [
      remote("aaa", "Alpha"),
      local(0),
    ]);
    expect(decision).toMatchObject({ machineId: "aaa" });
  });

  it("equal linked machines are ordered by id, whatever the candidate order", () => {
    const candidates = [studio(0), mini(0)];
    expect(place({ localPreference: 0 }, [local(), ...candidates])).toMatchObject({
      machineId: "mini",
    });
    expect(place({ localPreference: 0 }, [local(), ...candidates.toReversed()])).toMatchObject({
      machineId: "mini",
    });
  });
});

describe("placeAgent with an explicit machine", () => {
  it("matches straight and curly apostrophes in machine labels", () => {
    const peer = remote("mini", "Nick’s MacBook Pro");
    expect(place({}, [local(), peer], "Nick's MacBook Pro")).toMatchObject({
      kind: "placed",
      machineId: "mini",
    });
  });

  it("names a machine by id or by label, ignoring case and spaces around it", () => {
    for (const requested of ["mini", "MINI", "Mac Mini", "  mac mini "]) {
      expect(place({}, [local(0), mini(9)], requested)).toEqual({
        kind: "placed",
        machineId: "mini",
        label: "Mac Mini",
      });
    }
  });

  it("'local' is always allowed, in every mode", () => {
    for (const mode of ["local", "single", "balanced"] as const) {
      expect(place({ mode, singleMachineId: "mini" }, [local(9), mini(0)], "local")).toMatchObject({
        kind: "placed",
        machineId: LOCAL_AGENT_MACHINE,
      });
    }
  });

  it("a linked machine is rejected in local mode", () => {
    const decision = place({ mode: "local" }, [local(), mini()], "mini");
    expect(decision.kind).toBe("rejected");
    if (decision.kind !== "rejected") return;
    expect(decision.detail).toContain("Agents run on this machine only.");
  });

  it("single mode allows only the chosen machine", () => {
    const candidates = [local(), mini(), studio()];
    expect(place({ mode: "single", singleMachineId: "mini" }, candidates, "Mac Mini")).toEqual({
      kind: "placed",
      machineId: "mini",
      label: "Mac Mini",
    });
    const other = place({ mode: "single", singleMachineId: "mini" }, candidates, "studio");
    expect(other.kind).toBe("rejected");
    if (other.kind !== "rejected") return;
    expect(other.detail).toContain("'Studio' is not that machine");
  });

  it("balanced allows a Manual only machine when it is named", () => {
    expect(
      place({ machines: { mini: machine("Mac Mini", 0) } }, [local(0), mini(5)], "mini"),
    ).toEqual({ kind: "placed", machineId: "mini", label: "Mac Mini" });
  });

  it("an ineligible machine is rejected with its reason and never falls back", () => {
    for (const mode of ["single", "balanced"] as const) {
      expect(
        place(
          { mode, singleMachineId: "mini", allowLocalFallback: true },
          [local(), mini(0, "offline")],
          "mini",
        ),
      ).toEqual({ kind: "rejected", detail: "Mac Mini cannot take the agent: offline." });
    }
  });

  it("an unknown machine is rejected and lists what is available", () => {
    expect(place({}, [local(), mini(0, "offline")], "laptop")).toEqual({
      kind: "rejected",
      detail: "No machine matches 'laptop'. Available: This Mac, Mac Mini (offline).",
    });
  });
});

describe("priority order", () => {
  const ordered = { mode: "priority", machineOrder: ["mini", "studio"] } as const;
  it("uses the first ready machine regardless of load", () => {
    expect(place(ordered, [local(), studio(), mini(20)])).toEqual({
      kind: "placed",
      machineId: "mini",
      label: "Mac Mini",
    });
  });
  it("explains the unavailable higher priority machine", () => {
    expect(place(ordered, [local(), mini(0, "missing checkout"), studio()])).toMatchObject({
      kind: "placed",
      machineId: "studio",
      note: expect.stringContaining("Mac Mini (missing checkout)"),
    });
  });
  it("rejects unavailable or out-of-order machines including local", () => {
    expect(place(ordered, [local()])).toMatchObject({ kind: "rejected" });
    expect(place(ordered, [local(), mini()], "local")).toMatchObject({ kind: "rejected" });
    expect(
      place(
        { mode: "priority", machineOrder: ["local"] },
        [{ ...local(), ineligibleReason: "missing checkout" }],
        "local",
      ),
    ).toMatchObject({ kind: "rejected" });
  });
});

describe("placement deferral", () => {
  it("only waits for shortages within the allowed destinations", () => {
    const busy = {
      ...local(),
      ineligibleReason: "Memory pressure on This Mac is warn",
      capacity: null,
    };
    const held = { ...local(), ineligibleReason: "another machine was requested", capacity: null };
    const peer = mini(0, "Not enough memory on Mac Mini: 5 GB available, 6 GB cushion");
    for (const decision of [
      // A peer on 0.0.128 or earlier reports its controller state.
      place({ mode: "balanced" }, [busy, mini(0, "capacity controller: unsafe")]),
      place({ mode: "local" }, [busy]),
      place({ mode: "balanced" }, [held, peer]),
      place({ mode: "single", singleMachineId: "mini", allowLocalFallback: false }, [held, peer]),
      place({ mode: "priority", machineOrder: ["mini"] }, [held, peer]),
      place({ mode: "balanced" }, [local(), peer], "mini"),
    ])
      expect(decision).toMatchObject({ kind: "rejected", capacityDeferred: true });
    for (const decision of [
      place({ mode: "local" }, [held, peer]),
      place({ mode: "balanced", machines: { mini: machine("Mac Mini", 0) } }, [held, peer]),
      place({ mode: "priority", machineOrder: ["local"] }, [held, peer]),
      place({ mode: "single", singleMachineId: "mini", allowLocalFallback: false }, [
        busy,
        mini(0, "offline"),
      ]),
      place({ mode: "balanced" }, [busy, mini(0, "offline")], "mini"),
    ]) {
      expect(decision.kind).toBe("rejected");
      expect(decision).not.toHaveProperty("capacityDeferred");
    }
  });
});

describe("development placement", () => {
  const eligible = (id: string, machine: string, headroom: number): PlacementCandidate => ({
    ...remote(id, "Editable label"),
    capacity: {
      machine,
      ...(machine === "unknown"
        ? {}
        : {
            execution:
              machine === "Mac14,3"
                ? { worker: false, manager: false, standing: true }
                : { worker: true, manager: true, standing: true },
          }),
      environmentId: id === "local" ? "z-home" : id,
      headroom,
      expiresAt: 100,
      managerCapable: true,
    },
  });
  const choose = (candidates: PlacementCandidate[], requested?: string, manager = true) =>
    placeAgent({ manager, candidates, requested, settings: settings() });

  for (const winner of ["local", "a", "b"]) {
    it("picks the largest per-job offer on " + winner, () => {
      const offers = [
        eligible("local", "Mac16,1", winner === "local" ? 4 : 2),
        eligible("a", "Office-1", winner === "a" ? 4 : 2),
        eligible("b", "Office-2", winner === "b" ? 4 : 2),
      ];
      expect(choose(offers)).toMatchObject({ machineId: winner });
      expect(choose(offers.toReversed())).toMatchObject({ machineId: winner });
    });
  }

  it("cannot route the other role to a larger single-role offer", () => {
    for (const manager of [true, false]) {
      const local = eligible("local", "Mac16,1", 2);
      const remote = eligible("a", "Office-1", 9);
      const restricted = {
        ...remote,
        capacity: {
          ...remote.capacity!,
          execution: { worker: manager, manager: !manager, standing: true },
        },
      };
      expect(choose([local, restricted], undefined, manager)).toMatchObject({ machineId: "local" });
      expect(choose([local, restricted], "a", manager)).toMatchObject({ kind: "rejected" });
      expect(choose([local, restricted], undefined, !manager)).toMatchObject({ machineId: "a" });
    }
  });

  it("does not prefer the coordinator on equal offers", () => {
    expect(choose([eligible("local", "Mac16,1", 2), eligible("a", "Office-2", 2)])).toMatchObject({
      machineId: "a",
    });
  });

  it("rejects a Mini even by explicit id or as the last fallback", () => {
    for (const manager of [true, false]) {
      const home = eligible("local", "Mac14,3", 99);
      const peer = eligible("a", "Office-1", 1);
      expect(choose([home, peer], undefined, manager)).toMatchObject({ machineId: "a" });
      expect(choose([home, peer], "local", manager)).toMatchObject({ kind: "rejected" });
      expect(
        choose([home, { ...peer, ineligibleReason: "offline" }], undefined, manager),
      ).toMatchObject({ kind: "rejected" });
      expect(choose([local(), eligible("a", "Mac14,3", 99)], "a", manager)).toMatchObject({
        kind: "rejected",
      });
    }
  });

  it("keeps Project eligibility but ranks allowed managers by live capacity", () => {
    const candidates = [
      eligible("local", "Mac16,1", 1),
      eligible("a", "Office-1", 2),
      eligible("b", "Office-2", 9),
    ];
    const plan = (overrides: Partial<Settings>) =>
      placeAgent({
        candidates,
        manager: true,
        requested: undefined,
        settings: settings({ mode: "priority", machineOrder: ["local", "a"], ...overrides }),
      });
    expect(plan({})).toMatchObject({ machineId: "a" });
    expect(plan({ machines: { a: machine("A", 0) } })).toMatchObject({ machineId: "local" });
    expect(
      plan({ machineOrder: ["a"], machines: { a: { ...machine("A"), enabled: false } } }),
    ).toMatchObject({ kind: "rejected" });
  });

  it("requires verified manager support and refuses an unknown owner", () => {
    expect(choose([local(), mini()])).toMatchObject({ kind: "rejected" });
    expect(choose([eligible("local", "Mac16,1", 1), mini()], "mini")).toMatchObject({
      kind: "rejected",
    });
    expect(choose([eligible("local", "unknown", 10)])).toMatchObject({ kind: "rejected" });
  });
});

describe("placeAgent load ranking", () => {
  const withLoad = (candidate: PlacementCandidate, load: object): PlacementCandidate => ({
    ...candidate,
    capacity: candidate.capacity ? { ...candidate.capacity, load } : null,
  });

  it("a busy CPU or I/O pressure outranks a little extra memory", () => {
    expect(
      place({}, [local(0), withLoad(mini(0), { cpuBusy: 0.2 }), withLoad(studio(2), {})]),
    ).toMatchObject({ machineId: LOCAL_AGENT_MACHINE });
    expect(place({}, [withLoad(local(0), { ioSome: 60 }), mini(4), studio(6)])).toMatchObject({
      machineId: "mini",
    });
  });

  it("low disk ranks last whatever the memory", () => {
    expect(place({}, [withLoad(local(0), { diskFreeGiB: 3 }), mini(20), studio(25)])).toMatchObject(
      { machineId: "mini" },
    );
  });

  it("missing, stale-shaped or invalid readings are neutral", () => {
    expect(
      place({}, [
        withLoad(local(1), { cpuBusy: Number.NaN, ioSome: -5, diskFreeGiB: Infinity }),
        mini(2),
      ]),
    ).toMatchObject({ machineId: LOCAL_AGENT_MACHINE });
  });

  it("an explicit destination ignores load", () => {
    expect(
      place({}, [local(0), withLoad(mini(0), { cpuBusy: 4, diskFreeGiB: 1 })], "mini"),
    ).toMatchObject({ machineId: "mini" });
  });
});

describe("placeAgent with starts in flight", () => {
  const withStarting = (
    candidates: ReadonlyArray<PlacementCandidate>,
    starting: Record<string, number>,
    requested?: string,
  ) =>
    placeAgent({
      settings: settings(),
      requested,
      candidates,
      starting: new Map(Object.entries(starting)),
    });

  it("simultaneous starts spread across machines with similar readings", () => {
    const candidates = [local(2), mini(0), studio(1)];
    const picks: string[] = [];
    const starting: Record<string, number> = {};
    for (let i = 0; i < 3; i++) {
      const decision = withStarting(candidates, starting);
      if (decision.kind !== "placed") throw new Error("expected a placement");
      picks.push(decision.machineId);
      starting[decision.machineId] = (starting[decision.machineId] ?? 0) + 1;
    }
    expect(new Set(picks)).toEqual(new Set([LOCAL_AGENT_MACHINE, "mini", "studio"]));
  });

  it("a machine with far more room still takes a second start", () => {
    expect(withStarting([local(28), mini(0), studio(27)], { mini: 1 })).toMatchObject({
      machineId: "mini",
    });
  });

  it("the only eligible machine is still chosen; its launch check decides", () => {
    expect(withStarting([local(0), mini(0, "full")], {}, undefined)).toMatchObject({
      machineId: LOCAL_AGENT_MACHINE,
    });
    expect(
      placeAgent({
        settings: settings({ allowLocalFallback: false }),
        requested: undefined,
        candidates: [
          { ...local(), ineligibleReason: "memory: 1 GiB spare" },
          mini(0),
          studio(0, "full"),
        ],
        starting: new Map([["mini", 5]]),
      }),
    ).toMatchObject({ machineId: "mini" });
  });

  it("an explicit destination ignores starts in flight", () => {
    expect(withStarting([local(0), mini(20)], { mini: 9 }, "mini")).toMatchObject({
      machineId: "mini",
    });
  });

  it("a changed reading changes the choice on the next plan", () => {
    expect(withStarting([local(5), mini(0)], {})).toMatchObject({ machineId: "mini" });
    expect(withStarting([local(5), mini(10)], {})).toMatchObject({
      machineId: LOCAL_AGENT_MACHINE,
    });
  });
});
