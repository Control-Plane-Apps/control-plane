import { resolveEnvironmentMachineKind } from "@t3tools/contracts";
import { ChevronDownIcon, LayersIcon } from "~/icons";
import type { ReactNode } from "react";

import { cn } from "../../lib/utils";
import type { SidebarProjectSnapshot } from "../../sidebarProjectGrouping";
import type { EnvironmentPresentation } from "../../state/environments";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import { ProjectMark } from "../ProjectMark";
import {
  Menu,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuRadioItemIndicator,
  MenuSeparator,
  MenuTrigger,
} from "../ui/menu";
import { resolveSettingsScope, type SettingsScopeSearch } from "./settingsScope";
import {
  ALL_ENVIRONMENTS_VALUE,
  ALL_PROJECTS_VALUE,
  environmentAxisValue,
  projectAxisValue,
  selectEnvironmentAxis,
  selectProjectAxis,
  settingsScopeEnvironmentLabel,
} from "./settingsScopeAxis";

export interface SettingsScopeBreadcrumbProps {
  readonly value: SettingsScopeSearch;
  readonly groups: readonly SidebarProjectSnapshot[];
  readonly environments: readonly EnvironmentPresentation[];
  readonly onChange: (next: SettingsScopeSearch) => void;
}

/**
 * The settings scope as two pickers in the page header ("All environments ⌄",
 * "All Projects ⌄"): the targets a change applies to. Muted at "all",
 * foreground with the target's icon once narrowed. A Project is the same
 * Project on every environment, so the environment picker alone decides
 * where a Project override is written.
 */
export function SettingsScopePickers(props: SettingsScopeBreadcrumbProps) {
  return (
    <>
      <EnvironmentScopeMenu {...props} />
      <ProjectScopeMenu {...props} />
    </>
  );
}

function ScopeMenu({
  ariaLabel,
  icon,
  label,
  narrowed,
  appearance = "text",
  children,
}: {
  ariaLabel: string;
  icon: ReactNode;
  label: string;
  narrowed: boolean;
  appearance?: "text" | "pill";
  children: ReactNode;
}) {
  return (
    <Menu>
      <MenuTrigger
        aria-label={ariaLabel}
        className={cn(
          "inline-flex h-8 min-w-0 max-w-56 cursor-pointer items-center gap-[5px] text-left text-sm outline-hidden transition-colors focus-visible:ring-2 focus-visible:ring-ring",
          appearance === "pill"
            ? "gap-[7px] rounded-2xl bg-settings-pill pr-2.5 pl-3.5 text-foreground hover:bg-settings-pill-hover data-popup-open:bg-settings-pill-hover"
            : cn(
                "rounded-md pl-2",
                narrowed
                  ? "text-foreground"
                  : "text-settings-secondary hover:text-foreground data-popup-open:text-foreground",
              ),
        )}
      >
        {icon}
        <span className="min-w-0 truncate">{label}</span>
        <ChevronDownIcon aria-hidden className="size-3.5 shrink-0 text-settings-muted" />
      </MenuTrigger>
      <MenuPopup align="end" className="w-64 max-w-[calc(100vw-2rem)]">
        {children}
      </MenuPopup>
    </Menu>
  );
}

/** The environment picker alone; Providers shows it as a pill (`appearance="pill"`). */
export function EnvironmentScopeMenu({
  value,
  groups,
  environments,
  onChange,
  appearance = "text",
}: SettingsScopeBreadcrumbProps & { readonly appearance?: "text" | "pill" }) {
  const resolved = resolveSettingsScope(value, groups, environments);
  const environmentValue = environmentAxisValue(
    value,
    resolved.kind === "checkout" ? resolved.environmentId : null,
  );
  const selected = environments.find(
    (environment) => environment.environmentId === environmentValue,
  );
  return (
    <ScopeMenu
      ariaLabel="Environment scope"
      appearance={appearance}
      narrowed={environmentValue !== ALL_ENVIRONMENTS_VALUE}
      icon={
        selected ? (
          <EnvironmentMachineIcon
            aria-hidden
            kind={resolveEnvironmentMachineKind(selected.serverConfig)}
            className="size-3.5 shrink-0"
          />
        ) : null
      }
      label={
        selected
          ? settingsScopeEnvironmentLabel(selected, environments)
          : environmentValue !== ALL_ENVIRONMENTS_VALUE
            ? "Unavailable environment"
            : "All environments"
      }
    >
      <MenuRadioGroup
        value={environmentValue}
        onValueChange={(next) => {
          if (typeof next === "string") onChange(selectEnvironmentAxis(value, next));
        }}
      >
        <MenuRadioItem value={ALL_ENVIRONMENTS_VALUE}>
          <span className="flex min-w-0 items-center gap-2">
            <LayersIcon aria-hidden className="size-3.5" />
            <span className="min-w-0 flex-1 truncate">All environments</span>
            <MenuRadioItemIndicator />
          </span>
        </MenuRadioItem>
        <MenuSeparator />
        {environments.map((environment) => (
          <MenuRadioItem key={environment.environmentId} value={environment.environmentId}>
            <span className="flex min-w-0 items-center gap-2">
              <EnvironmentMachineIcon
                aria-hidden
                kind={resolveEnvironmentMachineKind(environment.serverConfig)}
                className="size-3.5"
              />
              <span className="min-w-0 flex-1 truncate">
                {settingsScopeEnvironmentLabel(environment, environments)}
              </span>
              {environment.connection.phase === "connected" ? null : (
                <span className="shrink-0 text-xs text-muted-foreground">Offline</span>
              )}
              <MenuRadioItemIndicator />
            </span>
          </MenuRadioItem>
        ))}
      </MenuRadioGroup>
    </ScopeMenu>
  );
}

function ProjectScopeMenu({ value, groups, onChange }: SettingsScopeBreadcrumbProps) {
  const selected = groups.find((group) => group.projectKey === value.project);
  return (
    <ScopeMenu
      ariaLabel="Project scope"
      narrowed={value.project !== undefined}
      icon={selected ? <ProjectMark project={selected} className="size-3.5 shrink-0" /> : null}
      label={selected?.displayName ?? (value.project ? "Unavailable Project" : "All Projects")}
    >
      <MenuRadioGroup
        value={projectAxisValue(value)}
        onValueChange={(next) => {
          if (typeof next === "string") onChange(selectProjectAxis(value, next));
        }}
      >
        <MenuRadioItem value={ALL_PROJECTS_VALUE}>
          <span className="flex min-w-0 items-center gap-2">
            <span className="min-w-0 flex-1 truncate">All Projects</span>
            <MenuRadioItemIndicator />
          </span>
        </MenuRadioItem>
        <MenuSeparator />
        {groups.map((group) => (
          <MenuRadioItem key={group.projectKey} value={group.projectKey}>
            <span className="flex min-w-0 items-center gap-2">
              <ProjectMark project={group} className="size-3.5" />
              <span className="min-w-0 flex-1 truncate">{group.displayName}</span>
              <MenuRadioItemIndicator />
            </span>
          </MenuRadioItem>
        ))}
      </MenuRadioGroup>
    </ScopeMenu>
  );
}
