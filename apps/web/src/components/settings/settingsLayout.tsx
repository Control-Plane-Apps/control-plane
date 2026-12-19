import { SettingsGroup } from "./SettingsGroup";
import { ChevronRightIcon, InfoIcon, Undo2Icon } from "~/icons";
import { DEFAULT_SERVER_SETTINGS, type ServerSettings } from "@t3tools/contracts";
import * as Equal from "effect/Equal";
import { useLocation, useNavigate } from "@tanstack/react-router";
import {
  createContext,
  type ComponentPropsWithoutRef,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useId,
  useMemo,
  useState,
} from "react";

import {
  PRIMARY_SETTINGS_UNAVAILABLE_MESSAGE,
  usePrimarySettingsAvailable,
} from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import type { WorkspacePageWidth } from "../WorkspacePageContainer";
import { Button } from "../ui/button";
import { SwitchVariantProvider } from "../ui/switch";
import { SETTINGS_PILL_PICKER_TRIGGER_CLASSNAME, SettingsTextButton } from "./SettingsControls";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { useOptionalSettingsScope } from "./SettingsScopeContext";
import {
  isProjectScopedSettingKey,
  listProjectOverrides,
  scopedSettingsAreMixed,
  scopedSettingsSource,
} from "./scopedSettings";
import { useClearProjectOverrides, useClearScopedSettings } from "./useScopedSettings";
import {
  SettingInheritance,
  type SettingInheritanceState,
  type SettingOverridingProject,
} from "./SettingInheritance";

const EMPTY_SETTING_KEYS: readonly (keyof ServerSettings)[] = [];

declare module "@tanstack/react-router" {
  interface HistoryState {
    settingsTargetHighlight?: boolean;
  }
}

interface SettingsSearchTargetContextValue {
  readonly targetId: string | null;
  readonly highlightTarget: boolean;
  readonly onTargetHandled: () => void;
}

const noop = () => undefined;
const SettingsSearchTargetContext = createContext<SettingsSearchTargetContextValue>({
  targetId: null,
  highlightTarget: true,
  onTargetHandled: noop,
});

export function SettingsSearchTargetProvider({
  targetId,
  highlightTarget = true,
  onTargetHandled = noop,
  children,
}: {
  targetId: string | null;
  highlightTarget?: boolean;
  onTargetHandled?: () => void;
  children: ReactNode;
}) {
  const value = useMemo(
    () => ({ targetId, highlightTarget, onTargetHandled }),
    [highlightTarget, onTargetHandled, targetId],
  );
  return <SettingsSearchTargetContext value={value}>{children}</SettingsSearchTargetContext>;
}

function scrollAndFocusSettingsTarget(target: HTMLElement, highlight = true): void {
  const prefersReducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  const markedScrollTarget =
    typeof target.querySelector === "function"
      ? target.querySelector<HTMLElement>(":scope > [data-settings-scroll-target]")
      : null;
  const scrollTarget =
    markedScrollTarget ??
    (target.tagName === "SECTION" && target.firstElementChild
      ? (target.firstElementChild as HTMLElement)
      : target);

  scrollTarget.scrollIntoView({
    behavior: prefersReducedMotion ? "auto" : "smooth",
    block: "center",
  });
  target.focus({ preventScroll: true });
  target.classList.remove("settings-search-target-pulse");
  if (!highlight || prefersReducedMotion) return;
  void target.offsetWidth;
  target.classList.add("settings-search-target-pulse");
  // The class also suppresses the focus outline (the pulse is the destination
  // indicator), so drop it once the element is no longer the destination.
  target.addEventListener("blur", () => target.classList.remove("settings-search-target-pulse"), {
    once: true,
  });
}

/** The row id a settings-search jump is currently trying to reach, if any. */
export function useSettingsSearchTargetId(): string | null {
  return useContext(SettingsSearchTargetContext).targetId;
}

export function useSettingsSearchTarget<T extends HTMLElement>(id: string | undefined) {
  const { targetId, highlightTarget, onTargetHandled } = useContext(SettingsSearchTargetContext);
  const isSearchTarget = id !== undefined && id === targetId;
  const targetRef = useCallback(
    (target: T | null) => {
      if (target && isSearchTarget) {
        scrollAndFocusSettingsTarget(target, highlightTarget);
        onTargetHandled();
      }
    },
    [highlightTarget, isSearchTarget, onTargetHandled],
  );

  return targetRef;
}

export function SettingsSearchTarget({
  children,
  ...targetProps
}: ComponentPropsWithoutRef<"div">) {
  const targetRef = useSettingsSearchTarget<HTMLDivElement>(targetProps.id);
  return (
    <div {...targetProps} ref={targetRef} tabIndex={targetProps.id ? -1 : targetProps.tabIndex}>
      {children}
    </div>
  );
}

/**
 * Trigger classes for the composer model/traits pickers when they sit in a
 * settings row: the settings filled pill (32px, no border) without the
 * composer's max-width.
 */
export const SETTINGS_PICKER_TRIGGER_CLASSNAME = SETTINGS_PILL_PICKER_TRIGGER_CLASSNAME;

/** Info affordance explaining how a setting interacts with the shared background policy. */
export function PolicyTooltip({ children }: { readonly children: string }) {
  return (
    <Tooltip>
      <TooltipTrigger
        delay={200}
        render={
          <Button size="icon-micro" variant="ghost-muted" aria-label="Background policy details">
            <InfoIcon className="size-3.5" />
          </Button>
        }
      />
      <TooltipPopup side="top" className="max-w-72">
        {children}
      </TooltipPopup>
    </Tooltip>
  );
}

/** Re-render every `intervalMs`; return a stable timestamp snapshot for render-time relative labels. */
export function useRelativeTimeTick(intervalMs = 1_000) {
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNowMs(Date.now()), intervalMs);
    return () => clearInterval(id);
  }, [intervalMs]);
  return nowMs;
}

/**
 * A settings section: a 16/22 medium heading on a hairline, then flat rows
 * each ending in the same hairline (Settings-*.dc.html). A section without a
 * visible heading draws the hairline above its first row instead.
 */
export function SettingsSection({
  title,
  hideTitle = false,
  icon,
  headerAction,
  variant = "grouped",
  topRule,
  children,
  className,
  ...sectionProps
}: ComponentPropsWithoutRef<"section"> & {
  title: string;
  hideTitle?: boolean;
  icon?: ReactNode;
  headerAction?: ReactNode;
  variant?: "grouped" | "plain";
  /**
   * Hairline above the first row of a section without a visible heading.
   * Defaults on (Providers, Project); Appearance and Browser start flush.
   */
  topRule?: boolean;
  children: ReactNode;
}) {
  const targetRef = useSettingsSearchTarget<HTMLElement>(sectionProps.id);

  return (
    <section
      {...sectionProps}
      ref={targetRef}
      tabIndex={sectionProps.id ? -1 : sectionProps.tabIndex}
      className={className}
    >
      {hideTitle ? (
        <h2 className="sr-only">{title}</h2>
      ) : (
        <div
          data-settings-scroll-target
          data-slot="settings-section-header"
          className="flex min-h-8 items-center justify-between gap-4 border-b border-settings-divider pb-2"
        >
          <h2 className="flex min-w-0 items-center gap-2 text-[16px] leading-[22px] font-medium tracking-[-0.005em] text-foreground">
            {icon}
            {title}
          </h2>
          {headerAction ? (
            <div className="flex shrink-0 items-center justify-end gap-2">{headerAction}</div>
          ) : null}
        </div>
      )}
      <SettingsGroup
        data-settings-scroll-target={hideTitle ? "" : undefined}
        variant={variant}
        topRule={(topRule ?? true) && hideTitle && variant === "grouped"}
      >
        {children}
      </SettingsGroup>
    </section>
  );
}

export function SettingsUnavailableGroup({
  children,
  message,
}: {
  children: ReactNode;
  message?: ReactNode;
}) {
  if (message === undefined) return children;

  return (
    <div className="py-1.5">
      <div className="flex items-start gap-2 py-2 text-[13px] leading-[18px] text-settings-muted">
        <InfoIcon className="mt-0.5 size-3.5 shrink-0 text-warning" />
        <p>{message}</p>
      </div>
      <div className="[&_h3]:opacity-64 [&_p]:opacity-64">{children}</div>
    </div>
  );
}

/**
 * One setting. `serverScoped` marks rows whose value lives in the primary
 * environment's settings.json; where there is no primary (the hosted app)
 * the control goes inert with a tooltip instead of showing an editable
 * default that would never save.
 *
 * Keep descriptions short enough for one line where possible. Allow wrapping
 * for clarity or narrow screens instead of truncating or forcing no-wrap.
 *
 * Control sizing across settings follows three tiers so rows share a baseline:
 * - `control` slot: `size="sm"` (Button, Select, Input, NumberField) or `icon-sm`.
 * - Section `headerAction`s and buttons inside list items, cards, toolbars: `xs` / `icon-xs`.
 * - Inline affordances (reset arrows, info tooltips, table-cell buttons): `icon-micro`.
 * Dialog footers keep the app-wide default button size.
 */
export function SettingsRow({
  title,
  description,
  status,
  resetAction,
  onResetOverride,
  control,
  serverScoped = false,
  settingKeys = EMPTY_SETTING_KEYS,
  mixed: mixedOverride,
  children,
  className,
  ...rowProps
}: Omit<ComponentPropsWithoutRef<"div">, "title"> & {
  title: ReactNode;
  description?: ReactNode;
  status?: ReactNode;
  resetAction?: ReactNode;
  /** Replaces the default override clear for rows with side effects beyond the settings key. */
  onResetOverride?: () => void;
  control?: ReactNode;
  serverScoped?: boolean;
  settingKeys?: readonly (keyof ServerSettings)[];
  mixed?: boolean;
  children?: ReactNode;
}) {
  const targetRef = useSettingsSearchTarget<HTMLDivElement>(rowProps.id);
  const primarySettingsAvailable = usePrimarySettingsAvailable();
  const context = useOptionalSettingsScope();
  const clearOverrides = useClearScopedSettings();
  const clearProjectOverrides = useClearProjectOverrides();
  const isProjectScope =
    context !== null && (context.scope.kind === "project" || context.scope.kind === "checkout");
  const scopedKeys = settingKeys.filter(isProjectScopedSettingKey);
  // A project scope can only edit keys that support overrides; the rest stay
  // visible so the user sees the inherited value, but cannot change it here.
  const environmentWide = isProjectScope && serverScoped && scopedKeys.length === 0;
  const mixed =
    mixedOverride ?? (context !== null && scopedSettingsAreMixed(context.targets, settingKeys));
  const source =
    context && isProjectScope ? scopedSettingsSource(context.targets, scopedKeys) : null;
  const unavailable =
    serverScoped &&
    !(context ? context.connectedEnvironments.length > 0 : primarySettingsAvailable);
  const inheritedFrom =
    source === "environment" && context?.scope.environmentIds.length === 1
      ? (context.environments.find(
          (environment) => environment.environmentId === context.scope.environmentIds[0],
        )?.label ?? "environment")
      : "environment";
  const environmentSettingsById = useMemo(
    () =>
      new Map(
        (context?.connectedEnvironments ?? []).flatMap((environment) =>
          environment.serverConfig
            ? [[environment.environmentId, environment.serverConfig.settings] as const]
            : [],
        ),
      ),
    [context?.connectedEnvironments],
  );
  // At environment scope, projects with their own value keep it when the
  // environment default changes; the chain names them and can reset them.
  const overridingProjects = useMemo((): SettingOverridingProject[] => {
    if (context === null || isProjectScope || scopedKeys.length === 0) return [];
    return listProjectOverrides(context.connectedEnvironments, scopedKeys).flatMap((entry) => {
      const group = context.groups.find((candidate) =>
        candidate.memberProjects.some(
          (member) => member.environmentId === entry.environmentId && member.id === entry.projectId,
        ),
      );
      if (!group) return [];
      return [
        {
          ...entry,
          label: group.displayName,
          open: () =>
            context.selectScope({
              project: group.projectKey,
              ...(context.search.machine ? { machine: context.search.machine } : {}),
            }),
        },
      ];
    });
  }, [context, isProjectScope, scopedKeys]);
  const renderedReset = unavailable ? null : isProjectScope && scopedKeys.length > 0 ? (
    source === "project" || source === "mixed" ? (
      <SettingResetButton
        label={typeof title === "string" ? title : "override"}
        tooltip="Reset to inherited value"
        onClick={() => (onResetOverride ? onResetOverride() : clearOverrides(scopedKeys))}
      />
    ) : null
  ) : (
    resetAction
  );
  const inertControl = (message: string) => (
    <Tooltip>
      <TooltipTrigger
        render={
          // Focusable so keyboard users can still reach the explanation.
          <span
            tabIndex={0}
            className="flex w-full items-center rounded-md outline-none focus-visible:ring-2 focus-visible:ring-ring @min-[32rem]/settings-row:w-auto"
          />
        }
      >
        <div
          inert
          className="flex w-full items-center gap-2 opacity-50 @min-[32rem]/settings-row:w-auto"
        >
          {control}
        </div>
      </TooltipTrigger>
      <TooltipPopup side="top" className="max-w-72">
        {message}
      </TooltipPopup>
    </Tooltip>
  );
  // A mixed selection keeps the real control with "Mixed" as its placeholder
  // (the multi-selection inspector convention): the popover shows who has
  // what, and picking a value applies it to every target.
  const renderedControl =
    unavailable && control
      ? inertControl(
          context
            ? "Reconnect the selected environment to change this setting."
            : PRIMARY_SETTINGS_UNAVAILABLE_MESSAGE,
        )
      : environmentWide && control
        ? inertControl("Environment-wide setting. Select an environment to change it.")
        : control;
  // Server rows get an indicator beside the title that opens the resolution
  // chain per target at every scope; client rows keep a plain status only.
  const customized =
    context !== null &&
    settingKeys.some((key) =>
      context.targets.some((candidate) => {
        const environmentSettings = environmentSettingsById.get(candidate.environmentId);
        return (
          environmentSettings !== undefined &&
          !Equal.equals(environmentSettings[key], DEFAULT_SERVER_SETTINGS[key])
        );
      }),
    );
  const inheritance: { state: SettingInheritanceState; summary: string } = mixed
    ? { state: "mixed", summary: "Mixed across selected environments" }
    : source === "project"
      ? { state: "overridden", summary: "Overridden for this workspace" }
      : source === "environment" && scopedKeys.length > 0
        ? { state: "inherited", summary: `Inherited from ${inheritedFrom}` }
        : customized
          ? { state: "environment", summary: "Set on the environment" }
          : { state: "default", summary: "Built-in default" };
  const renderedInheritance =
    context && serverScoped && settingKeys.length > 0 ? (
      <SettingInheritance
        state={inheritance.state}
        summary={inheritance.summary}
        targets={context.targets}
        environments={context.connectedEnvironments}
        keys={settingKeys}
        overridingProjects={overridingProjects}
        onClearOverrides={(entries) => clearProjectOverrides(entries, scopedKeys)}
      />
    ) : null;
  const renderedStatus = status;

  return (
    <div
      {...rowProps}
      ref={targetRef}
      tabIndex={rowProps.id ? -1 : rowProps.tabIndex}
      data-slot="settings-row"
      className={cn(
        "@container/settings-row flex min-h-[60px] flex-col justify-center py-3 aria-disabled:opacity-50 aria-disabled:[&_*]:text-muted-foreground",
        className,
      )}
    >
      <div className="flex flex-col gap-3 @min-[32rem]/settings-row:grid @min-[32rem]/settings-row:grid-cols-[minmax(0,1fr)_minmax(10rem,auto)] @min-[32rem]/settings-row:items-center @min-[32rem]/settings-row:gap-5">
        <div className="min-w-0 flex-1">
          <div className="flex min-h-5 items-center gap-1.5">
            <h3 className="text-sm leading-5 font-medium tracking-[-0.005em] text-foreground">
              {title}
            </h3>
            {renderedInheritance ? (
              <span className="inline-flex h-5 w-5 shrink-0 items-center justify-center">
                {renderedInheritance}
              </span>
            ) : null}
            <span className="inline-flex h-5 w-5 shrink-0 items-center justify-center">
              {renderedReset}
            </span>
          </div>
          {description ? (
            <p className="max-w-xl pt-px text-[13px] leading-[18px] text-settings-muted">
              {description}
            </p>
          ) : null}
          {renderedStatus ? (
            <div className="pt-0.5 text-[13px] leading-[18px] text-settings-muted">
              {renderedStatus}
            </div>
          ) : null}
        </div>
        {renderedControl ? (
          <div className="flex w-full min-w-0 shrink-0 items-center gap-2.5 @min-[32rem]/settings-row:w-auto @min-[32rem]/settings-row:justify-end">
            {renderedControl}
          </div>
        ) : null}
      </div>
      {unavailable && children ? (
        <div inert className="opacity-50">
          {children}
        </div>
      ) : (
        children
      )}
    </div>
  );
}

export function SettingResetButton({
  label,
  tooltip = "Reset to default",
  disabled = false,
  onClick,
}: {
  label: string;
  tooltip?: string;
  disabled?: boolean;
  onClick: () => void;
}) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            size="icon-micro"
            variant="ghost-muted"
            aria-label={`Reset ${label} to default`}
            disabled={disabled}
            onClick={(event) => {
              event.stopPropagation();
              onClick();
            }}
          >
            <Undo2Icon className="size-3" />
          </Button>
        }
      />
      <TooltipPopup side="top">{tooltip}</TooltipPopup>
    </Tooltip>
  );
}

interface SettingsPageChromeValue {
  /** Page title from the nav label; a page may pass its own (the Project name). */
  readonly title: string | null;
  /** Scope pickers for the header's right cluster; null on device-only pages. */
  readonly scopeControls: ReactNode;
  /** Remounts the page after "Restore device defaults" so local state rereads. */
  readonly onDeviceDefaultsRestored: () => void;
}

const SettingsPageChromeContext = createContext<SettingsPageChromeValue | null>(null);

export function SettingsPageChromeProvider({
  value,
  children,
}: {
  value: SettingsPageChromeValue;
  children: ReactNode;
}) {
  return <SettingsPageChromeContext value={value}>{children}</SettingsPageChromeContext>;
}

export function useSettingsPageChrome(): SettingsPageChromeValue | null {
  return useContext(SettingsPageChromeContext);
}

/** Page `h1` (26/34, regular) with a right-aligned control cluster. */
export function SettingsPageHeader({ title, actions }: { title: ReactNode; actions?: ReactNode }) {
  return (
    <div
      data-slot="settings-page-header"
      // On a narrow window the scope pickers wrap below the title rather than
      // squeezing it: the title only truncates when it alone overflows the row.
      className="flex min-h-[34px] flex-wrap items-center justify-between gap-x-4 gap-y-2"
    >
      <h1 className="m-0 flex max-w-full min-w-0 shrink-0 items-center gap-3 truncate text-[26px] leading-[34px] font-normal tracking-[-0.015em] text-foreground">
        {title}
      </h1>
      {actions ? <div className="flex min-w-0 flex-wrap items-center gap-2">{actions}</div> : null}
    </div>
  );
}

const SETTINGS_PAGE_WIDTH_CLASS: Record<WorkspacePageWidth, string> = {
  // The design's 600px column plus the 24px gutters on each side.
  readable: "max-w-[648px]",
  wide: "max-w-5xl",
  expanded: "max-w-6xl",
};

/**
 * The settings page frame: a centred 600px column 64px from the top, with the
 * page title and scope pickers first. Switches inside take the settings
 * variant. `header={false}` drops the title row for pages that draw their own.
 */
export function SettingsPageContainer({
  children,
  className,
  width = "readable",
  title,
  headerActions,
  header = true,
}: {
  children: ReactNode;
  className?: string;
  width?: WorkspacePageWidth;
  title?: ReactNode;
  headerActions?: ReactNode;
  header?: boolean;
}) {
  const navigate = useNavigate();
  const chrome = useSettingsPageChrome();
  const hash = useLocation({ select: (location) => location.hash });
  const highlightTarget = useLocation({
    select: (location) => location.state.settingsTargetHighlight !== false,
  });
  const targetId = hash.replace(/^#/, "") || null;
  const clearTargetHash = useCallback(() => {
    void navigate({
      hash: "",
      replace: true,
      resetScroll: false,
      hashScrollIntoView: false,
      state: { settingsTargetHighlight: true },
    });
  }, [navigate]);
  const resolvedTitle = title ?? chrome?.title ?? null;
  const scopeControls = chrome?.scopeControls ?? null;
  const actions =
    headerActions || scopeControls ? (
      <>
        {headerActions}
        {scopeControls}
      </>
    ) : null;

  return (
    <SettingsSearchTargetProvider
      targetId={targetId}
      highlightTarget={highlightTarget}
      onTargetHandled={clearTargetHash}
    >
      <SwitchVariantProvider value="settings">
        <div className="scrollbar-gutter-both flex-1 overflow-y-auto" data-settings-page-scroll>
          <div
            className={cn(
              "mx-auto flex w-full flex-col gap-6 px-6 pt-16 pb-16",
              SETTINGS_PAGE_WIDTH_CLASS[width],
              className,
            )}
          >
            {header && resolvedTitle !== null ? (
              <SettingsPageHeader title={resolvedTitle} actions={actions} />
            ) : null}
            {children}
          </div>
        </div>
      </SwitchVariantProvider>
    </SettingsSearchTargetProvider>
  );
}

/**
 * The per-page footer: "Advanced ›" on the left discloses the page's
 * secondary rows below it; an optional action sits on the right ("Restore
 * device defaults" on General). Controlled through `open`/`onOpenChange`
 * when a settings-search jump must force it open, uncontrolled otherwise.
 */
export function SettingsAdvancedFooter({
  open: openProp,
  defaultOpen = false,
  onOpenChange,
  label = "Advanced",
  trailing,
  children,
}: {
  open?: boolean;
  defaultOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
  label?: string;
  trailing?: ReactNode;
  children?: ReactNode;
}) {
  const [uncontrolledOpen, setUncontrolledOpen] = useState(defaultOpen);
  const open = openProp ?? uncontrolledOpen;
  const panelId = useId();
  const hasPanel = children !== undefined && children !== null && children !== false;
  const toggle = () => {
    const next = !open;
    if (openProp === undefined) setUncontrolledOpen(next);
    onOpenChange?.(next);
  };

  return (
    <div data-slot="settings-advanced-footer" className="flex flex-col gap-6">
      <div className="flex min-h-8 items-center justify-between gap-4 text-settings-secondary">
        {hasPanel ? (
          <SettingsTextButton aria-expanded={open} aria-controls={panelId} onClick={toggle}>
            {label}
            <ChevronRightIcon
              aria-hidden
              className={cn(
                "size-3.5 text-settings-muted motion-safe:transition-transform",
                open && "rotate-90",
              )}
            />
          </SettingsTextButton>
        ) : (
          <span />
        )}
        {trailing ? <div className="flex items-center gap-2">{trailing}</div> : null}
      </div>
      {hasPanel && open ? (
        <div id={panelId} className="flex flex-col gap-6">
          {children}
        </div>
      ) : null}
    </div>
  );
}

export function scrollToSettingsTarget(
  targetId: string,
  { highlight = true }: { readonly highlight?: boolean } = {},
): boolean {
  const target = document.getElementById(targetId);
  if (!target) return false;
  scrollAndFocusSettingsTarget(target, highlight);
  return true;
}
