import {
  ClaudeAccountList,
  ProviderInstanceId,
  type ClaudePlanState,
  type ClaudePlanRole,
  type EnvironmentId,
  type ServerConfig,
  type SetClaudePlanInput,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";

export function findPlanTarget(configs: ReadonlyMap<EnvironmentId, ServerConfig>) {
  for (const { environment, settings } of configs.values()) {
    if (!environment.capabilities.claudePlanSelection) continue;
    const ownerId = environment.claudePlanOwnerEnvironmentId ?? environment.environmentId;
    const owner = configs.get(ownerId);
    if (owner && !owner.environment.capabilities.claudePlanSelection) continue;
    const source = owner?.settings ?? settings;
    for (const [id, instance] of Object.entries({
      claudeAgent: { driver: "claudeAgent", config: source.providers.claudeAgent },
      ...source.providerInstances,
    })) {
      const config = instance.config;
      if (
        instance.driver !== "claudeAgent" ||
        !config ||
        typeof config !== "object" ||
        !("accounts" in config)
      )
        continue;
      if (Schema.is(ClaudeAccountList)(config.accounts) && config.accounts.length >= 2) {
        return {
          owner,
          ownerId,
          instanceId: ProviderInstanceId.make(id),
          accounts: config.accounts,
        };
      }
    }
  }
  return null;
}

export function planInput(
  state: ClaudePlanState,
  role: ClaudePlanRole,
  accountId: string,
): SetClaudePlanInput {
  return { instanceId: state.instanceId, role, accountId, expectedRevision: state[role].revision };
}

type PlanResult = { state: ClaudePlanState; undo: SetClaudePlanInput };
export class MobilePlanSelection {
  private snapshot = { state: null as ClaudePlanState | null, pending: false, error: "" };
  private listeners = new Set<() => void>();
  private version = 0;
  getSnapshot = () => this.snapshot;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  private update(patch: Partial<typeof this.snapshot>) {
    this.snapshot = { ...this.snapshot, ...patch };
    this.listeners.forEach((listener) => listener());
  }
  async refresh(read: () => Promise<ClaudePlanState>) {
    if (this.snapshot.pending) return;
    const version = ++this.version;
    try {
      const state = await read();
      if (version === this.version) this.update({ state, error: "" });
    } catch (error) {
      if (version === this.version)
        this.update({ error: error instanceof Error ? error.message : String(error) });
    }
  }
  async change(
    input: SetClaudePlanInput,
    write: (input: SetClaudePlanInput) => Promise<PlanResult>,
    read: () => Promise<ClaudePlanState>,
  ) {
    if (this.snapshot.pending) return;
    ++this.version;
    this.update({ pending: true });
    try {
      const result = await write(input);
      this.update({ state: result.state, error: "" });
      return result;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (/choice changed|revision conflict/i.test(message)) {
        this.update({ state: await read() });
        throw new Error("The choice changed. Try again.");
      }
      throw error;
    } finally {
      this.update({ pending: false });
    }
  }
}

const MACHINE_PLAN_PHRASE = {
  waiting: ["is still switching", "are still switching"],
  needsSignIn: ["needs sign-in", "need sign-in"],
  updateRequired: ["needs an update", "need an update"],
} as const;

/**
 * Settings > Accounts: one line naming the machines still behind on a Claude
 * plan switch, or null once every machine has switched.
 */
export function claudePlanMachinesLine(
  machines: ClaudePlanState["machines"],
  machineLabel: (environmentId: EnvironmentId) => string,
): string | null {
  const behind = new Map<EnvironmentId, keyof typeof MACHINE_PLAN_PHRASE>();
  for (const machine of machines) {
    if (machine.status === "switched" || behind.has(machine.environmentId)) continue;
    behind.set(machine.environmentId, machine.status);
  }
  if (behind.size === 0) return null;
  const byStatus = new Map<keyof typeof MACHINE_PLAN_PHRASE, string[]>();
  for (const [environmentId, status] of behind) {
    byStatus.set(status, [...(byStatus.get(status) ?? []), machineLabel(environmentId)]);
  }
  return [...byStatus]
    .map(([status, names]) => {
      const [one, many] = MACHINE_PLAN_PHRASE[status];
      const list =
        names.length === 1
          ? names[0]
          : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
      return `${list} ${names.length === 1 ? one : many}`;
    })
    .join(", ");
}
