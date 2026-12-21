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

/**
 * The one Claude account the Assistant and Projects run on. Owners from
 * 0.0.138 report it under both roles; older owners keep a choice per role, and
 * the phone treats the Projects choice as the one in use.
 */
export function activePlanAccountId(state: ClaudePlanState): string | null {
  return state.projects.accountId;
}

/**
 * Usage rows for the one Claude account in use. With two or more plans only
 * the selected plan's own read and reads signed in to its email stay; any other
 * host or hub Claude read, including one with no email, is dropped instead of
 * showing as a second Claude card. While the plans load the choice is unknown,
 * so Claude is left out rather than guessed. With one plan, or when the phone
 * has no plan owner, nothing is hidden. Other providers pass through. Matches
 * web's `selectedClaudeLimitAccounts`.
 */
export function selectedClaudeLimitAccounts<
  A extends { readonly key: string; readonly driver: string; readonly email?: string | undefined },
>(
  accounts: readonly A[],
  plans: { readonly supported: boolean; readonly state: ClaudePlanState | null },
): readonly A[] {
  if (!plans.supported) return accounts;
  const state = plans.state;
  if (state && state.accounts.length < 2) return accounts;
  const active = state ? activePlanAccountId(state) : null;
  const planKey = state ? `claudePlan:${state.instanceId}:${active}` : undefined;
  const email = state?.accounts.find((account) => account.id === active)?.email?.toLowerCase();
  return accounts.filter(
    (account) =>
      account.driver !== "claudeAgent" ||
      (planKey !== undefined &&
        (account.key === planKey ||
          (email !== undefined && account.email?.toLowerCase() === email))),
  );
}

/** True when an older owner still runs the Assistant on another account than Projects. */
export function isPlanSplit(state: ClaudePlanState): boolean {
  return state.assistant.accountId !== state.projects.accountId;
}

export function planInput(
  state: ClaudePlanState,
  role: ClaudePlanRole,
  accountId: string,
): SetClaudePlanInput {
  return { instanceId: state.instanceId, role, accountId, expectedRevision: state[role].revision };
}

/**
 * The roles a switch to `accountId` still has to move, Projects first. Owners
 * from 0.0.138 keep one choice and report it under both roles, so their first
 * write moves both and the loop in `change` skips the second. Older owners
 * keep a choice per role and need one write each.
 */
export function rolesToSwitch(
  state: ClaudePlanState,
  accountId: string,
): readonly ClaudePlanRole[] {
  return (["projects", "assistant"] as const).filter((role) => state[role].accountId !== accountId);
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
  /**
   * Moves every role in `roles` to `accountId`, one write each, reading the
   * next revision from the previous result. When a later write fails after an
   * earlier one landed, the error says which part switched and the snapshot
   * holds the owner's real state, never an optimistic one. Returns the final
   * state and the writes that undo it, last first.
   */
  async change(
    accountId: string,
    roles: readonly ClaudePlanRole[],
    write: (input: SetClaudePlanInput) => Promise<PlanResult>,
    read: () => Promise<ClaudePlanState>,
  ): Promise<{ state: ClaudePlanState; undo: readonly SetClaudePlanInput[] } | undefined> {
    const start = this.snapshot.state;
    if (this.snapshot.pending || !start || roles.length === 0) return;
    ++this.version;
    this.update({ pending: true });
    let state = start;
    const undo: SetClaudePlanInput[] = [];
    try {
      for (const role of roles) {
        if (state[role].accountId === accountId) continue;
        try {
          const result = await write(planInput(state, role, accountId));
          state = result.state;
          undo.unshift(result.undo);
          this.update({ state, error: "" });
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          const conflict = /choice changed|revision conflict/i.test(message);
          if (undo.length > 0 || conflict) {
            this.update({ state: await read().catch(() => state) });
          }
          if (undo.length > 0) {
            throw new Error(
              `Projects switched, but the Assistant is still on its old Claude account: ${message} Try again to finish the switch.`,
              { cause: error },
            );
          }
          if (conflict) throw new Error("The choice changed. Try again.", { cause: error });
          throw error;
        }
      }
      return { state, undo };
    } finally {
      this.update({ pending: false });
    }
  }

  /** Runs the writes an earlier `change` returned to put the previous account back. */
  async undo(
    inputs: readonly SetClaudePlanInput[],
    write: (input: SetClaudePlanInput) => Promise<PlanResult>,
    read: () => Promise<ClaudePlanState>,
  ) {
    if (this.snapshot.pending) return;
    ++this.version;
    this.update({ pending: true });
    try {
      for (const input of inputs) {
        const current = this.snapshot.state;
        const expectedRevision = current ? current[input.role].revision : input.expectedRevision;
        const result = await write({ ...input, expectedRevision });
        this.update({ state: result.state, error: "" });
      }
    } catch (error) {
      this.update({ state: await read().catch(() => this.snapshot.state) });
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
