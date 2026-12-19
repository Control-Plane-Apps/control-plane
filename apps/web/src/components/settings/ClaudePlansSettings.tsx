import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { claudePlanStatusText } from "@t3tools/client-runtime/claude-plans";
import {
  ClaudeAccountList,
  EnvironmentId,
  type ClaudeAccountConfig,
  type ProviderInstanceConfig,
  type ProviderInstanceId,
} from "@t3tools/contracts";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import * as Schema from "effect/Schema";
import { useState, type ReactNode } from "react";
import { quotaLabel, quotaWindows, selectedAccounts } from "../usage/providerQuota";
import { useClaudePlans } from "~/hooks/useClaudePlans";
import { useEnvironmentSettings } from "~/hooks/useSettings";
import { randomUUID } from "~/lib/utils";
import { useEnvironments } from "~/state/environments";
import { serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger } from "../ui/select";
import { agentMachinesErrorMessage } from "./AgentMachinesSettings.logic";
import { FoldedSettingsSection } from "./FoldedSettingsSection";
import { SettingsPillMeta } from "./SettingsControls";
import { ChevronDownIcon } from "~/icons";

const isAccountList = Schema.is(ClaudeAccountList);

type SettingsProps = {
  plans: ReturnType<typeof useClaudePlans>;
  environmentId: EnvironmentId;
  environmentLabel: string;
  instanceId: ProviderInstanceId;
  instance: ProviderInstanceConfig;
  readOnly: boolean;
};

export function ClaudeAccountChoice({
  plans,
  readOnly,
}: Pick<SettingsProps, "plans" | "readOnly">) {
  const accounts = plans.state?.accounts;
  if (!accounts || accounts.length < 2) return null;
  const choices = selectedAccounts(accounts, plans.selectedAccountIds);
  const current =
    plans.state?.assistant.accountId && plans.state.projects.accountId && choices.length === 1
      ? choices[0]?.account
      : undefined;
  return (
    <div className="min-w-0">
      {!current && (
        <p className="mb-1 text-[13px] leading-[18px] text-settings-muted [overflow-wrap:anywhere]">
          {choices
            .map(
              ({ role, account }) =>
                (role || "Both default to") + ": " + (account?.label ?? "Default"),
            )
            .join(" · ")}
        </p>
      )}
      <Tooltip>
        <TooltipTrigger
          render={
            // Settings-Providers: a filled pill "<account> <muted quota left>".
            // A transparent native select covers it, so choosing keeps the
            // platform picker and keyboard behaviour.
            <span className="relative inline-flex h-8 max-w-full min-w-0 items-center gap-[7px] rounded-2xl bg-settings-pill pr-2.5 pl-3.5 text-sm leading-5 text-foreground has-focus-visible:ring-2 has-focus-visible:ring-ring has-disabled:opacity-60 hover:bg-settings-pill-hover">
              <span aria-hidden className="min-w-0 truncate tabular-nums">
                {current ? (
                  <>
                    {current.label}{" "}
                    <SettingsPillMeta>
                      {quotaLabel(current, Boolean(plans.error), "compact")}
                    </SettingsPillMeta>
                  </>
                ) : (
                  <SettingsPillMeta>Choose account</SettingsPillMeta>
                )}
              </span>
              <ChevronDownIcon aria-hidden className="size-3.5 shrink-0 text-settings-muted" />
              <select
                value={current?.id ?? ""}
                disabled={readOnly || plans.pending}
                data-provider-usage-control=""
                aria-label="Claude account for all work"
                className="absolute inset-0 size-full cursor-pointer appearance-none rounded-2xl opacity-0 disabled:cursor-not-allowed"
                onChange={(event) => {
                  void plans.select(event.currentTarget.value);
                }}
              >
                {!current && (
                  <option value="" disabled>
                    Choose for Assistant and Projects
                  </option>
                )}
                {accounts.map((account) => {
                  const label =
                    account.label + " · " + quotaLabel(account, Boolean(plans.error), "compact");
                  return (
                    <option
                      key={account.id}
                      value={account.id}
                      disabled={account.signInState === "signedOut"}
                    >
                      {label}
                    </option>
                  );
                })}
              </select>
            </span>
          }
        />
        <TooltipPopup className="max-w-80">
          {accounts.map((account) => (
            <div key={account.id}>
              <strong>{account.label}</strong> · {quotaLabel(account, Boolean(plans.error))}
              {!plans.error &&
                quotaWindows(account.usageLimits).map(
                  (window) =>
                    window.reset && (
                      <p key={window.id}>
                        {window.label} resets {new Date(window.reset).toLocaleString()}
                      </p>
                    ),
                )}
            </div>
          ))}
        </TooltipPopup>
      </Tooltip>
    </div>
  );
}

export function accountStatus(plans: SettingsProps["plans"]) {
  if (plans.error) return "Check account status";
  const accounts = plans.state?.accounts;
  if (!accounts || accounts.length < 2) return undefined;
  const choices = selectedAccounts(accounts, plans.selectedAccountIds);
  const current = choices.length === 1 ? choices[0]?.account : undefined;
  if (!plans.state?.assistant.accountId || !plans.state.projects.accountId)
    return "Using account defaults";
  return current ? current.label + " for all work" : "Separate accounts";
}

export function ClaudeAccountRow({
  environmentId,
  instanceId,
  readOnly,
  children,
}: Pick<SettingsProps, "environmentId" | "instanceId" | "readOnly"> & {
  children: (choice: ReactNode, status: string | undefined) => ReactNode;
}) {
  const plans = useClaudePlans(environmentId, instanceId, "settings");
  return children(
    <>
      <ClaudeAccountChoice plans={plans} readOnly={readOnly} />
      {plans.error && (
        <div
          role="alert"
          className="pt-1 text-[13px] leading-[18px] text-settings-muted [overflow-wrap:anywhere]"
        >
          {plans.error}{" "}
          <button type="button" className="underline" onClick={() => void plans.refresh()}>
            Refresh accounts
          </button>
        </div>
      )}
    </>,
    accountStatus(plans),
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
  plans,
}: SettingsProps) {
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
      {state?.machines
        .filter((machine) => machine.status !== "switched" || machine.runningOnPreviousAccount)
        .map((machine) => (
          <p className="text-xs text-muted-foreground" key={machine.environmentId + machine.role}>
            {names.get(machine.environmentId) ?? machine.environmentId} · {machine.role} ·{" "}
            {claudePlanStatusText(machine.status)}
            {machine.runningOnPreviousAccount
              ? " · " + machine.runningOnPreviousAccount + " running on the previous account"
              : null}
          </p>
        ))}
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
