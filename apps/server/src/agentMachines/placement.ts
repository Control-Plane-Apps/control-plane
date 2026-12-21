/**
 * Where a new agent runs. Pure: the caller gathers reachability, capacity and
 * Project matches, this decides. Fork-owned; see
 * docs/internals/multi-machine-agents.md.
 *
 * @module placement
 */
import { capacityWake } from "./launchCheck.ts";
import type { Offer, OfferLoad } from "./admission.ts";
import { LOCAL_AGENT_MACHINE, type AgentPlacementSettings } from "@t3tools/contracts";

export interface PlacementCandidate {
  /** `LOCAL_AGENT_MACHINE` for this machine, else the linked machine's id. */
  readonly id: string;
  readonly label: string;
  /** Null when the machine can take the agent; else why it cannot. */
  readonly ineligibleReason: string | null;
  readonly capacityMeasurement?: string;
  readonly capacity: (Offer & { platform?: string; architecture?: string }) | null;
}

export type PlacementDecision =
  | {
      readonly kind: "placed";
      readonly machineId: string;
      readonly label: string;
      /** Set when the choice is not what the settings asked for. */
      readonly note?: string;
    }
  | {
      readonly kind: "rejected";
      readonly detail: string;
      readonly capacityDeferred?: true;
    };

// Only consider temporary refusals on destinations the caller could actually use.
// Never classify the final user-facing detail, which may include peer labels.
function rejected(detail: string, allowed: readonly PlacementCandidate[]): PlacementDecision {
  return {
    kind: "rejected",
    detail,
    ...(allowed.some((entry) => capacityWake(entry.ineligibleReason))
      ? { capacityDeferred: true as const }
      : {}),
  };
}

/** Below this much free disk a machine ranks after every machine with room. */
export const LOW_DISK_GIB = 10;

const finite = (value: number | undefined) =>
  value !== undefined && Number.isFinite(value) && value >= 0 ? value : undefined;

/**
 * Rank score from memory headroom, scaled down by CPU and I/O busyness. The
 * readings are already averaged over minutes, so a momentary spike moves the
 * score little. Missing or invalid readings are neutral.
 */
export function placementScore(
  offer: { headroom: number; load?: OfferLoad } | null,
  starting = 0,
): {
  readonly lowDisk: boolean;
  readonly score: number;
} {
  if (!offer) return { lowDisk: false, score: 0 };
  const cpu = Math.min(finite(offer.load?.cpuBusy) ?? 0, 1);
  const io = Math.min((finite(offer.load?.ioSome) ?? 0) / 100, 1);
  const disk = finite(offer.load?.diskFreeGiB);
  return {
    lowDisk: disk !== undefined && disk < LOW_DISK_GIB,
    // Starts still in flight from this machine are not yet in any reading.
    // Splitting the score keeps simultaneous starts from all picking one machine.
    score:
      (Math.max(offer.headroom, 0) * (1 - cpu / 2) * (1 - io / 2)) / (1 + Math.max(starting, 0)),
  };
}

export const normalizeMachineLabel = (label: string): string =>
  label
    .trim()
    .toLowerCase()
    .replace(/[‘’]/g, "'");

export function findRequested(
  requested: string,
  candidates: ReadonlyArray<PlacementCandidate>,
): PlacementCandidate | null {
  const wanted = requested.trim().toLowerCase();
  return (
    candidates.find((candidate) => candidate.id.toLowerCase() === wanted) ??
    candidates.find(
      (candidate) => normalizeMachineLabel(candidate.label) === normalizeMachineLabel(wanted),
    ) ??
    null
  );
}

function describe(candidates: ReadonlyArray<PlacementCandidate>): string {
  return candidates
    .map((candidate) =>
      candidate.ineligibleReason === null
        ? candidate.label
        : `${candidate.label} (${candidate.ineligibleReason})`,
    )
    .join(", ");
}

/**
 * `candidates` are this machine and every enabled linked machine, this
 * machine first. `requested` is the tool's explicit `machine`, which the
 * settings still bound and which never falls back.
 */
export function placeAgent(input: {
  readonly settings: Pick<
    AgentPlacementSettings,
    | "mode"
    | "singleMachineId"
    | "localPreference"
    | "allowLocalFallback"
    | "machines"
    | "machineOrder"
  >;
  readonly manager?: boolean;
  readonly requested: string | undefined;
  readonly candidates: ReadonlyArray<PlacementCandidate>;
  /** Automatic starts this machine has in flight, by candidate id. Ranking only. */
  readonly starting?: ReadonlyMap<string, number>;
}): PlacementDecision {
  const { settings, requested } = input;
  const candidates = input.candidates.map((candidate) => {
    const offer = candidate.capacity;
    if (candidate.ineligibleReason !== null) return candidate;
    const linked =
      candidate.id === LOCAL_AGENT_MACHINE ? undefined : settings.machines[candidate.id];
    if (linked?.enabled === false) return { ...candidate, ineligibleReason: "disabled" };
    if (
      input.manager &&
      requested === undefined &&
      (candidate.id === LOCAL_AGENT_MACHINE ? settings.localPreference : linked?.preference) === 0
    )
      return { ...candidate, ineligibleReason: "manual only" };
    if (
      !offer ||
      !Number.isFinite(offer.headroom) ||
      (candidate.id !== LOCAL_AGENT_MACHINE && offer.environmentId !== candidate.id)
    )
      return { ...candidate, ineligibleReason: "missing or invalid capacity" };
    if (!offer.machine || offer.execution?.[input.manager ? "manager" : "worker"] !== true)
      return { ...candidate, ineligibleReason: "not a verified development machine" };
    if (input.manager && offer.managerCapable !== true)
      return {
        ...candidate,
        ineligibleReason:
          "manager capability not verified. Check that both machines link to each other",
      };
    return candidate;
  });
  const local = candidates.find((candidate) => candidate.id === LOCAL_AGENT_MACHINE);
  if (local === undefined) return { kind: "rejected", detail: "This machine is not a candidate." };
  const placed = (candidate: PlacementCandidate, note?: string): PlacementDecision =>
    candidate.ineligibleReason !== null
      ? rejected(candidate.label + ": " + candidate.ineligibleReason, [candidate])
      : {
          kind: "placed",
          machineId: candidate.id,
          label: candidate.label,
          ...(note === undefined ? {} : { note }),
        };

  if (requested !== undefined) {
    const target = findRequested(requested, candidates);
    if (target === null) {
      return {
        kind: "rejected",
        detail: `No machine matches '${requested}'. Available: ${describe(candidates)}.`,
      };
    }
    if (
      settings.mode === "priority" &&
      !(settings.machineOrder ?? [LOCAL_AGENT_MACHINE]).includes(target.id)
    ) {
      return {
        kind: "rejected",
        detail: `${target.label} is outside this Project’s machine order. Update Agent machines in Settings > Connections.`,
      };
    }
    if (target.id === LOCAL_AGENT_MACHINE) return placed(target);
    if (settings.mode === "local") {
      return {
        kind: "rejected",
        detail:
          "Agents run on this machine only. The user can change where new agents run in Settings > Connections > Agent machines.",
      };
    }
    if (settings.mode === "single" && target.id !== settings.singleMachineId) {
      return {
        kind: "rejected",
        detail: `New agents are set to run on one machine. '${target.label}' is not that machine; omit machine or use "local".`,
      };
    }
    if (target.ineligibleReason !== null) {
      return rejected(`${target.label} cannot take the agent: ${target.ineligibleReason}.`, [
        target,
      ]);
    }
    return placed(target);
  }

  if (settings.mode === "priority" && !input.manager) {
    const skipped: string[] = [];
    for (const id of settings.machineOrder ?? [LOCAL_AGENT_MACHINE]) {
      const candidate = candidates.find((entry) => entry.id === id);
      if (candidate?.ineligibleReason === null) {
        return placed(
          candidate,
          skipped.length === 0
            ? undefined
            : `Skipped ${skipped.join(", ")}. Selected ${candidate.label}. Check higher-priority machines in Settings > Connections > Agent machines.`,
        );
      }
      const label = candidate?.label ?? settings.machines[id]?.label ?? id;
      skipped.push(`${label} (${candidate?.ineligibleReason ?? "unlinked or disabled"})`);
    }
    return rejected(
      `No ready machine in the Project’s order: ${skipped.join(", ")}. Check Settings > Connections > Agent machines.`,
      candidates.filter((entry) =>
        (settings.machineOrder ?? [LOCAL_AGENT_MACHINE]).includes(entry.id),
      ),
    );
  }

  if (settings.mode === "local") return placed(local);

  const fallback = (
    why: string,
    allowed: readonly PlacementCandidate[] = [],
  ): PlacementDecision => {
    if (!settings.allowLocalFallback)
      return rejected(`${why} Fallback to this machine is off.`, allowed);
    if (settings.localPreference === 0)
      return rejected(why + " This machine is manual only.", allowed);
    if (local.ineligibleReason !== null)
      return rejected(why + " Local fallback unavailable: " + local.ineligibleReason, [
        ...allowed,
        local,
      ]);
    return placed(local, `${why} Started on this machine instead.`);
  };

  if (settings.mode === "single") {
    const singleId = settings.singleMachineId ?? LOCAL_AGENT_MACHINE;
    if (singleId === LOCAL_AGENT_MACHINE) return placed(local);
    const target = candidates.find((candidate) => candidate.id === singleId);
    if (target === undefined) return fallback("The chosen machine is no longer linked or enabled.");
    if (target.ineligibleReason === null) return placed(target);
    return fallback(`${target.label} is unavailable: ${target.ineligibleReason}.`, [target]);
  }

  // Zero is the explicit Manual only restriction. Positive weights have no effect.
  const automatic = candidates.filter((candidate) => {
    if (
      settings.mode === "priority" &&
      !(settings.machineOrder ?? [LOCAL_AGENT_MACHINE]).includes(candidate.id)
    )
      return false;
    return candidate.id === LOCAL_AGENT_MACHINE
      ? settings.localPreference !== 0
      : settings.machines[candidate.id]?.preference !== 0;
  });
  const best = automatic
    .filter((candidate) => candidate.ineligibleReason === null)
    .map((candidate) => ({
      candidate,
      rank: placementScore(candidate.capacity, input.starting?.get(candidate.id)),
    }))
    .sort(
      ({ candidate: a, rank: ra }, { candidate: b, rank: rb }) =>
        Number(ra.lowDisk) - Number(rb.lowDisk) ||
        rb.score - ra.score ||
        (a.capacity?.environmentId ?? "").localeCompare(b.capacity?.environmentId ?? ""),
    )[0]?.candidate;
  if (best) return placed(best);
  if (settings.mode === "priority")
    return rejected(
      "No ready manager destination in the Project’s order: " + describe(automatic),
      automatic,
    );
  return fallback(
    candidates.length === 1 && local.ineligibleReason === null
      ? "No linked machine is available."
      : `No machine can take the agent: ${describe(candidates)}.`,
    automatic,
  );
}
