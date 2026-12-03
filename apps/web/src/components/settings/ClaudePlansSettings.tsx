import { claudePlanStatusText, claudePlanUsageText } from "@t3tools/client-runtime/claude-plans";
import {
  ClaudeAccountList,
  EnvironmentId,
  type ClaudeAccount,
  type ClaudeAccountConfig,
  type ClaudePlanState,
  type ProviderInstanceConfig,
  type ProviderInstanceId,
} from "@t3tools/contracts";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import * as Schema from "effect/Schema";
import { useState } from "react";
import { useClaudePlans } from "~/hooks/useClaudePlans";
import { useEnvironmentSettings } from "~/hooks/useSettings";
import { randomUUID } from "~/lib/utils";
import { useEnvironments } from "~/state/environments";
import { serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";
import { useAssistantHomeStatus } from "../assistant/AssistantHomeSection";
import { useGlobalAssistantProject } from "../assistant/useAssistant";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger } from "../ui/select";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { agentMachinesErrorMessage } from "./AgentMachinesSettings.logic";
import { FoldedSettingsSection } from "./FoldedSettingsSection";
import { SettingsSection, SettingsRow } from "./settingsLayout";

const isAccountList = Schema.is(ClaudeAccountList);

type SettingsProps = {
  environmentId: EnvironmentId;
  environmentLabel: string;
  instanceId: ProviderInstanceId;
  instance: ProviderInstanceConfig;
  readOnly: boolean;
};

function AccountLabel({ account }: { account: ClaudeAccount }) {
  const usage = claudePlanUsageText(account);
  return (
    <span className="block min-w-0 text-left">
      <span className="block truncate">{account.label}</span>
      {usage && <span className="block text-xs font-normal text-muted-foreground">{usage}</span>}
    </span>
  );
}

function PlanChoice({
  title,
  accounts,
  current,
  disabled,
  select,
}: {
  title: string;
  accounts: readonly ClaudeAccount[];
  current: string | null;
  disabled: boolean;
  select: (id: string) => void;
}) {
  if (accounts.length > 2) {
    const selected = accounts.find((account) => account.id === current);
    return (
      <Select
        value={current}
        disabled={disabled}
        onValueChange={(id) => {
          if (id) select(id);
        }}
      >
        <SelectTrigger size="sm" aria-label={title + " plan"}>
          {selected ? <AccountLabel account={selected} /> : "Choose a plan"}
        </SelectTrigger>
        <SelectPopup>
          {accounts.map((account) => (
            <SelectItem key={account.id} value={account.id}>
              <AccountLabel account={account} />
            </SelectItem>
          ))}
        </SelectPopup>
      </Select>
    );
  }
  return (
    <ToggleGroup
      aria-label={title + " plan"}
      disabled={disabled}
      value={current ? [current] : []}
      onValueChange={([id]) => {
        if (id) select(id);
      }}
    >
      {accounts.map((account) => (
        <Toggle
          key={account.id}
          value={account.id}
          className="h-auto min-w-0 flex-1 justify-start px-3 py-1 sm:w-36"
        >
          <AccountLabel account={account} />
        </Toggle>
      ))}
    </ToggleGroup>
  );
}

function Machines({
  state,
  environmentId,
  names,
}: {
  state: ClaudePlanState;
  environmentId: EnvironmentId;
  names: Map<string, string>;
}) {
  const { state: home } = useAssistantHomeStatus(environmentId, true);
  const project = useGlobalAssistantProject();
  const { environments } = useEnvironments();
  const homeId =
    home.phase === "ready"
      ? home.status.here
        ? environmentId
        : home.status.elsewhere?.id
      : project?.environmentId;
  const ids = Array.from(new Set(state.machines.map((machine) => machine.environmentId)));
  return (
    <div>
      <SettingsSection title="Machines">
        <table className="w-full table-fixed text-left text-sm [&_th]:font-medium [&_td]:px-4 [&_th]:px-4 [&_td]:py-2 [&_th]:py-2">
          <thead className="text-xs text-muted-foreground">
            <tr>
              <th className="w-1/2">
                <span className="sr-only">Machine</span>
              </th>
              <th>Assistant</th>
              <th>Projects</th>
            </tr>
          </thead>
          <tbody>
            {ids.map((id) => {
              const environment = environments.find((entry) => entry.environmentId === id);
              const offline =
                (home.phase === "ready" &&
                  home.status.machines.some(
                    (machine) => machine.id === id && machine.state === "offline",
                  )) ||
                environment?.connection.phase === "offline";
              return (
                <tr key={id} className="border-t border-border/50">
                  <th className="break-words" scope="row">
                    {names.get(id) ?? id}
                  </th>
                  {(["assistant", "projects"] as const).map((role) => {
                    const receipt = state.machines.find(
                      (entry) => entry.environmentId === id && entry.role === role,
                    );
                    const notHere =
                      role === "assistant" &&
                      (home.phase === "ready" || homeId !== undefined) &&
                      homeId !== id;
                    const label = notHere
                      ? "Not here"
                      : !receipt
                        ? "Waiting"
                        : receipt.status === "waiting" && offline
                          ? "Waiting (offline)"
                          : claudePlanStatusText(receipt.status);
                    return (
                      <td
                        key={role}
                        className={
                          label === "Needs sign-in" || label === "Update required"
                            ? "text-warning"
                            : undefined
                        }
                      >
                        {label}
                      </td>
                    );
                  })}
                </tr>
              );
            })}
          </tbody>
        </table>
      </SettingsSection>
      <p className="mt-2 px-4 text-xs text-muted-foreground">
        A machine that hasn't switched keeps using the previous plan.
      </p>
    </div>
  );
}

function AccountForm({
  initial,
  initialOwner,
  ownerUnset,
  owners,
  machine,
  disabled,
  save,
}: {
  initial: readonly ClaudeAccountConfig[];
  initialOwner: EnvironmentId | null;
  ownerUnset: boolean;
  owners: Map<string, string>;
  machine: string;
  disabled: boolean;
  save: (accounts: readonly ClaudeAccountConfig[], owner: EnvironmentId | null) => Promise<void>;
}) {
  const [accounts, setAccounts] = useState(initial);
  const [owner, setOwner] = useState(initialOwner);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const update = (id: string, patch: Partial<ClaudeAccountConfig>) =>
    setAccounts((previous) =>
      previous.map((account) => (account.id === id ? { ...account, ...patch } : account)),
    );
  const dirty =
    JSON.stringify(initial) !== JSON.stringify(accounts) ||
    owner !== initialOwner ||
    (ownerUnset && accounts.length >= 2);
  return (
    <form
      className="space-y-3 p-4"
      onSubmit={async (event) => {
        event.preventDefault();
        if (!dirty || saving || disabled) return;
        setSaving(true);
        setError("");
        try {
          await save(
            accounts.map((account) => ({
              ...account,
              label: account.label.trim(),
              configDir: account.configDir.trim(),
            })),
            owner,
          );
        } catch (cause) {
          setError(agentMachinesErrorMessage(cause));
        } finally {
          setSaving(false);
        }
      }}
    >
      <fieldset disabled={disabled || saving} className="space-y-3">
        <legend className="mb-1 text-sm font-medium">Accounts on {machine}</legend>
        <p className="text-xs text-muted-foreground">
          Leave the config folder empty to use Claude's normal folder.
        </p>
        {accounts.map((account) => (
          <div key={account.id} className="flex flex-wrap items-end gap-2">
            <label className="min-w-32 flex-1 text-xs text-muted-foreground">
              Label
              <Input
                size="sm"
                required
                value={account.label}
                onChange={(event) => update(account.id, { label: event.target.value })}
              />
            </label>
            <label className="min-w-36 flex-[2] text-xs text-muted-foreground">
              Config folder
              <Input
                size="sm"
                value={account.configDir}
                onChange={(event) => update(account.id, { configDir: event.target.value })}
              />
            </label>
            <Button
              type="button"
              size="sm"
              variant="ghost-muted"
              aria-label={"Remove " + (account.label || "account")}
              onClick={() =>
                setAccounts((previous) => previous.filter((entry) => entry.id !== account.id))
              }
            >
              Remove
            </Button>
          </div>
        ))}
        <Button
          type="button"
          size="xs"
          variant="outline"
          onClick={() =>
            setAccounts((previous) => [...previous, { id: randomUUID(), label: "", configDir: "" }])
          }
        >
          Add account
        </Button>
        <div className="flex flex-wrap items-center gap-3">
          <span className="text-sm">Machine that controls the choice</span>
          <Select
            value={owner}
            disabled={disabled || saving}
            onValueChange={(id) => setOwner(id ? EnvironmentId.make(id) : null)}
          >
            <SelectTrigger
              aria-label="Machine that controls the choice"
              size="sm"
              className="w-auto"
            >
              {owner ? (owners.get(owner) ?? owner) : "Choose a machine"}
            </SelectTrigger>
            <SelectPopup>
              {Array.from(owners, ([id, label]) => (
                <SelectItem key={id} value={id}>
                  {label}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        </div>
        <Button
          type="submit"
          size="sm"
          disabled={!dirty || !accounts.every((account) => account.label.trim())}
        >
          {saving ? "Saving…" : "Save"}
        </Button>
      </fieldset>
      {error && (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      )}
    </form>
  );
}

export function ClaudePlansSettings({
  environmentId,
  environmentLabel,
  instanceId,
  instance,
  readOnly,
}: SettingsProps) {
  const plans = useClaudePlans(environmentId, instanceId);
  const settings = useEnvironmentSettings(environmentId);
  const { environments } = useEnvironments();
  const persist = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
  if (!plans.supported) return null;
  const config =
    typeof instance.config === "object" && instance.config !== null ? instance.config : {};
  const accounts = "accounts" in config && isAccountList(config.accounts) ? config.accounts : [];
  const names = new Map<string, string>(
    Object.entries(settings.agentPlacement.machines).map(([id, machine]) => [id, machine.label]),
  );
  names.set(environmentId, environmentLabel);
  for (const env of environments) names.set(env.environmentId, env.label);
  const owner = settings.claudePlanOwnerEnvironmentId ?? environmentId;
  const state = plans.state;
  return (
    <div className="space-y-4">
      {state && state.accounts.length >= 2 && (
        <>
          <SettingsSection title="Claude plans">
            {(["assistant", "projects"] as const).map((role) => {
              const title = role === "assistant" ? "Assistant" : "Projects";
              return (
                <SettingsRow
                  key={role}
                  title={title}
                  description={
                    role === "assistant"
                      ? "Stays here until you change it in Settings"
                      : "Coordinators, their agents and your other threads"
                  }
                  control={
                    <PlanChoice
                      title={title}
                      accounts={state.accounts}
                      current={plans.selectedAccountIds[role]}
                      disabled={readOnly || plans.pending}
                      select={(id) => void plans.select(role, id)}
                    />
                  }
                />
              );
            })}
          </SettingsSection>
          <Machines state={state} environmentId={environmentId} names={names} />
        </>
      )}
      {plans.error && (
        <p role="alert" className="px-4 text-sm text-muted-foreground">
          {plans.error}
        </p>
      )}
      <FoldedSettingsSection id="claude-plan-setup" title="Set up accounts">
        <AccountForm
          key={JSON.stringify([accounts, owner])}
          initial={accounts}
          initialOwner={owner}
          ownerUnset={settings.claudePlanOwnerEnvironmentId == null}
          owners={names}
          machine={environmentLabel}
          disabled={readOnly}
          save={async (next, nextOwner) => {
            const result = await persist({
              environmentId,
              input: {
                patch: {
                  ...(settings.claudePlanOwnerEnvironmentId !== nextOwner
                    ? { claudePlanOwnerEnvironmentId: nextOwner }
                    : {}),
                  ...(JSON.stringify(accounts) !== JSON.stringify(next)
                    ? {
                        providerInstances: {
                          ...settings.providerInstances,
                          [instanceId]: { ...instance, config: { ...config, accounts: next } },
                        },
                      }
                    : {}),
                },
              },
            });
            if (result._tag === "Failure") throw squashAtomCommandFailure(result);
            void plans.refresh();
          }}
        />
      </FoldedSettingsSection>
    </div>
  );
}
