import type { EnvironmentId, ProviderInteractionMode, RuntimeMode } from "@t3tools/contracts";
import { ChevronRightIcon, ComposerOptionsIcon } from "~/icons";
import {
  createContext,
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
  useContext,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { cn } from "~/lib/utils";
import { type EnvMode, resolveEnvModeLabel } from "../BranchToolbar.logic";
import { runtimeModeConfig, runtimeModeOptions } from "./runtimeModeConfig";

export interface ComposerMachineSettings {
  label: string;
  options: ReadonlyArray<{ environmentId: EnvironmentId; label: string }>;
  selected: EnvironmentId | "auto";
  onSelect?: ((environment: EnvironmentId) => void) | undefined;
  onAuto?: (() => void) | undefined;
}

export interface ComposerCheckoutSettings {
  branch: string | null;
  mode: EnvMode;
  currentWorktree?: boolean;
  locked: boolean;
  onModeChange: (mode: EnvMode) => void;
  onOpenBranch?: (() => void) | undefined;
}

/** Which page of the composer settings popover is showing. The model list is rendered by the picker itself. */
export type ComposerSettingsView = "effort" | "settings";

interface ComposerSettingsNav {
  view: ComposerSettingsView;
  modelLabel: string;
  modelDisabled: boolean;
  setupLabel: string | null;
  onOpenModel: () => void;
  onOpenSettings: () => void;
}

const ComposerSettingsNavContext = createContext<ComposerSettingsNav | null>(null);

/**
 * Trait controls render inside the composer settings popover through a single
 * ReactNode, so they read the current page from here to decide whether to show
 * the effort header and slider or the remaining settings rows.
 */
export function useComposerSettingsView(): ComposerSettingsView | null {
  return useContext(ComposerSettingsNavContext)?.view ?? null;
}

const iconButton =
  "flex size-8 shrink-0 items-center justify-center rounded-full text-(--text-2) hover:bg-(--hover) hover:text-(--text) disabled:opacity-50 disabled:hover:bg-transparent";

/**
 * Top of the effort page: an optional leading control (fast mode), the effort
 * and model in the middle (opens the model list) and the settings shortcut.
 */
export function ComposerEffortHeader(props: {
  leading?: ReactNode;
  effortLabel?: string | null | undefined;
}) {
  const nav = useContext(ComposerSettingsNavContext);
  if (!nav) return null;
  const hasEffort = Boolean(props.effortLabel) && !nav.setupLabel;
  return (
    <div className="flex items-start justify-between">
      {props.leading ?? <span aria-hidden="true" className="size-8 shrink-0" />}
      <button
        type="button"
        aria-label="Change model"
        disabled={nav.modelDisabled}
        onClick={nav.onOpenModel}
        className="flex min-w-0 flex-col items-center gap-px rounded-xl px-2.5 pt-1.5 pb-0.5 hover:bg-(--hover) disabled:hover:bg-transparent"
      >
        {hasEffort ? (
          <>
            <span className="text-base leading-[22px] font-medium text-(--link)">
              {props.effortLabel}
            </span>
            <span className="flex min-w-0 max-w-full items-center gap-[3px] text-sm leading-5 text-(--text-2)">
              <span className="truncate">{nav.modelLabel}</span>
              <ChevronRightIcon aria-hidden="true" className="size-[13px] shrink-0" />
            </span>
          </>
        ) : (
          <span className="flex min-w-0 max-w-full items-center gap-[3px] text-base leading-[22px] font-medium text-(--text)">
            <span className="truncate">{nav.setupLabel ?? nav.modelLabel}</span>
            <ChevronRightIcon aria-hidden="true" className="size-[13px] shrink-0 text-(--text-3)" />
          </span>
        )}
      </button>
      <button
        type="button"
        aria-label="More composer settings"
        className={iconButton}
        onClick={nav.onOpenSettings}
      >
        <ComposerOptionsIcon aria-hidden="true" className="size-[18px]" />
      </button>
    </div>
  );
}

/** Round icon toggle used for fast mode in the effort header. */
export function ComposerHeaderToggle(props: {
  label: string;
  pressed: boolean;
  disabled?: boolean | undefined;
  onToggle: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      aria-label={`${props.label}, ${props.pressed ? "on" : "off"}`}
      aria-pressed={props.pressed}
      disabled={props.disabled}
      onClick={props.onToggle}
      className={cn(iconButton, props.pressed && "text-(--link) hover:text-(--link)")}
    >
      {props.children}
    </button>
  );
}

const THUMB_INSET_PX = 13;

/**
 * Discrete slider for reasoning effort. Each option is a stop; the filled part
 * of the track runs up to the thumb.
 */
export function ComposerEffortSlider(props: {
  label: string;
  value: string;
  options: ReadonlyArray<{ id: string; label: string }>;
  disabled?: boolean | undefined;
  onChange: (value: string) => void;
}) {
  const trackRef = useRef<HTMLDivElement>(null);
  const count = props.options.length;
  const selectedIndex = Math.max(
    0,
    props.options.findIndex((option) => option.id === props.value),
  );
  const stopLeft = (index: number) =>
    count <= 1
      ? `${THUMB_INSET_PX}px`
      : `calc(${THUMB_INSET_PX}px + (100% - ${THUMB_INSET_PX * 2}px) * ${index / (count - 1)})`;

  const select = (index: number) => {
    const next = props.options[Math.min(count - 1, Math.max(0, index))];
    if (next && next.id !== props.value) props.onChange(next.id);
  };
  const indexFromPointer = (clientX: number) => {
    const track = trackRef.current;
    if (!track || count <= 1) return 0;
    const rect = track.getBoundingClientRect();
    const usable = rect.width - THUMB_INSET_PX * 2;
    const ratio = (clientX - rect.left - THUMB_INSET_PX) / usable;
    return Math.round(Math.min(1, Math.max(0, ratio)) * (count - 1));
  };
  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (props.disabled || event.button !== 0) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    event.currentTarget.focus();
    select(indexFromPointer(event.clientX));
  };
  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    if (props.disabled || !event.currentTarget.hasPointerCapture(event.pointerId)) return;
    select(indexFromPointer(event.clientX));
  };
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (props.disabled) return;
    const next =
      event.key === "ArrowRight" || event.key === "ArrowUp"
        ? selectedIndex + 1
        : event.key === "ArrowLeft" || event.key === "ArrowDown"
          ? selectedIndex - 1
          : event.key === "Home"
            ? 0
            : event.key === "End"
              ? count - 1
              : null;
    if (next === null) return;
    event.preventDefault();
    event.stopPropagation();
    select(next);
  };

  return (
    <div className="px-1.5 pt-3.5 pb-1.5">
      <div
        ref={trackRef}
        role="slider"
        tabIndex={props.disabled ? -1 : 0}
        aria-label={props.label}
        aria-valuemin={1}
        aria-valuemax={Math.max(1, count)}
        aria-valuenow={selectedIndex + 1}
        aria-valuetext={props.options[selectedIndex]?.label}
        aria-disabled={props.disabled || undefined}
        data-composer-effort-slider=""
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onKeyDown={onKeyDown}
        className="relative h-[26px] w-full touch-none rounded-full bg-(--selected) outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-(--link)/50 aria-disabled:opacity-55"
      >
        <span
          aria-hidden="true"
          className="absolute inset-y-0 left-0 rounded-l-full bg-[var(--slider-fill,#3f86f7)]"
          style={{ width: `calc(${stopLeft(selectedIndex)} + 2px)` }}
        />
        {props.options.map((option, index) =>
          index === selectedIndex ? null : (
            <span
              key={option.id}
              aria-hidden="true"
              className={cn(
                "absolute top-[11px] size-1 -translate-x-1/2 rounded-full",
                index < selectedIndex ? "bg-white/55" : "bg-(--ink-25)",
              )}
              style={{ left: stopLeft(index) }}
            />
          ),
        )}
        <span
          aria-hidden="true"
          className="absolute -top-0.5 size-[30px] -translate-x-1/2 rounded-full bg-white shadow-[0_0_0_0.5px_rgba(0,0,0,0.10),0_1px_4px_rgba(0,0,0,0.18)]"
          style={{ left: stopLeft(selectedIndex) }}
        />
      </div>
    </div>
  );
}

/** Provider option labels arrive title cased ("Context Window"); rows use sentence case. */
export function toSentenceCaseLabel(label: string): string {
  return label.replace(/(?<=\s)([A-Z])(?=[a-z])/g, (letter) => letter.toLowerCase());
}

const compactOptionLabels: Readonly<Record<string, string>> = {
  medium: "Med",
  "extra high": "XHigh",
  ultrathink: "Ultra",
};

/** A labelled row with a compact segmented control on the right. */
export function ComposerSettingSegments(props: {
  label: string;
  value: string;
  options: ReadonlyArray<{ id: string; label: string; description?: string | undefined }>;
  disabled?: boolean;
  disabledOptions?: readonly string[] | undefined;
  onChange: (value: string) => void;
}) {
  const trackRef = useRef<HTMLDivElement>(null);
  const groupRef = useRef<HTMLDivElement>(null);
  const [overflows, setOverflows] = useState(false);
  const useSelect = props.options.length > 4 || overflows;

  useLayoutEffect(() => {
    const track = trackRef.current;
    const group = groupRef.current;
    if (!track || !group) return;
    const measure = () => setOverflows(group.offsetWidth > track.clientWidth);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(track);
    observer.observe(group);
    return () => observer.disconnect();
  }, []);

  return (
    <div className="flex h-10 min-w-0 items-center gap-2.5 px-2.5 text-sm text-(--text)">
      <span className="shrink-0">{toSentenceCaseLabel(props.label)}</span>
      <div ref={trackRef} className="relative flex min-w-0 flex-1 justify-end overflow-hidden">
        {useSelect && (
          <select
            aria-label={props.label}
            value={props.value}
            disabled={props.disabled}
            onChange={(event) => props.onChange(event.target.value)}
            className="h-7 max-w-full rounded-(--r-segment) bg-(--surface-3) px-2.5 text-[13px] text-(--text)"
          >
            {props.options.map((option) => (
              <option
                key={option.id}
                value={option.id}
                disabled={props.disabledOptions?.includes(option.id)}
                aria-description={option.description}
              >
                {option.label}
              </option>
            ))}
          </select>
        )}
        <div
          ref={groupRef}
          role="group"
          aria-label={props.label}
          className={cn(
            "flex w-max shrink-0 rounded-(--r-segment) bg-(--surface-3) p-0.5",
            useSelect && "invisible absolute inset-y-0 right-0",
          )}
        >
          {props.options.map((option) => (
            <button
              key={option.id}
              type="button"
              aria-pressed={props.value === option.id}
              className="h-6 whitespace-nowrap rounded-(--r-segment-item) px-3 text-[13px] leading-6 text-(--text-2) hover:text-(--text) aria-pressed:bg-(--composer) aria-pressed:text-(--text) aria-pressed:shadow-(--shadow-toggle) disabled:opacity-55"
              disabled={props.disabled || props.disabledOptions?.includes(option.id)}
              aria-label={option.label}
              aria-description={option.description}
              onClick={() => props.onChange(option.id)}
            >
              {compactOptionLabels[option.label.toLowerCase()] ?? option.label}
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}

const row =
  "relative flex h-9 w-full min-w-0 items-center gap-1.5 rounded-(--r-row) px-2.5 text-left text-sm text-(--text) hover:bg-(--hover) focus-within:outline-2 focus-within:outline-ring disabled:hover:bg-transparent";
const labelClass = "shrink-0";
// The value takes the remaining width and ellipsizes, so long branch names end in "..." instead of being cut.
const valueClass = "min-w-0 flex-1 truncate text-right text-(--text-2)";
/** Row chevron. Rows that cannot change right now keep it, dimmed, so every row reads the same. */
function RowChevron(props: { disabled?: boolean | undefined }) {
  return (
    <ChevronRightIcon
      aria-hidden="true"
      className={cn("size-[13px] shrink-0 text-(--text-3)", props.disabled && "opacity-40")}
    />
  );
}
const selectClass =
  "absolute inset-0 h-full w-full cursor-pointer opacity-0 disabled:cursor-default";

export function ComposerSettings(props: {
  view: ComposerSettingsView;
  modelLabel: string;
  modelDisabled?: boolean | undefined;
  onOpenModel: () => void;
  onOpenSettings: () => void;
  onSetupProvider?: () => void;
  traits: ReactNode;
  interactionMode: ProviderInteractionMode;
  supportsPlan: boolean;
  onModeChange: (mode: ProviderInteractionMode) => void;
  runtimeMode: RuntimeMode;
  onRuntimeModeChange: (mode: RuntimeMode) => void;
  checkout?: ComposerCheckoutSettings | undefined;
  machine?: ComposerMachineSettings | undefined;
  onClose: () => void;
}) {
  const { checkout, machine } = props;
  const currentCheckoutLabel = checkout?.currentWorktree
    ? "Current worktree"
    : resolveEnvModeLabel("local");
  const { view, modelLabel, modelDisabled, onSetupProvider, onClose, onOpenModel, onOpenSettings } =
    props;
  const nav = useMemo<ComposerSettingsNav>(
    () => ({
      view,
      modelLabel,
      modelDisabled: Boolean(modelDisabled) && !onSetupProvider,
      setupLabel: onSetupProvider ? "Open provider settings" : null,
      onOpenModel: onSetupProvider
        ? () => {
            onClose();
            onSetupProvider();
          }
        : onOpenModel,
      onOpenSettings,
    }),
    [view, modelLabel, modelDisabled, onSetupProvider, onClose, onOpenModel, onOpenSettings],
  );

  if (props.view === "effort") {
    return (
      <ComposerSettingsNavContext.Provider value={nav}>
        <div aria-label="Model and effort" className="w-[18.25rem] max-w-full p-[7px]">
          {props.traits ?? <ComposerEffortHeader />}
        </div>
      </ComposerSettingsNavContext.Provider>
    );
  }

  return (
    <ComposerSettingsNavContext.Provider value={nav}>
      <div aria-label="Composer settings" className="w-[20rem] max-w-full p-[7px]">
        {props.traits}
        <ComposerSettingSegments
          label="Mode"
          value={props.interactionMode}
          options={[
            { id: "default", label: "Chat" },
            {
              id: "plan",
              label: "Plan",
              description: props.supportsPlan
                ? undefined
                : "This provider does not support Plan mode.",
            },
          ]}
          disabledOptions={props.supportsPlan ? undefined : ["plan"]}
          onChange={(value) => props.onModeChange(value === "plan" ? "plan" : "default")}
        />
        <label className={row}>
          <span className={labelClass}>Access</span>
          <span className={valueClass}>{runtimeModeConfig[props.runtimeMode].label}</span>
          <RowChevron />
          <select
            className={selectClass}
            aria-label="Access"
            value={props.runtimeMode}
            onChange={(event) => props.onRuntimeModeChange(event.target.value as RuntimeMode)}
          >
            {runtimeModeOptions.map((mode) => (
              <option key={mode} value={mode}>
                {runtimeModeConfig[mode].label}
              </option>
            ))}
          </select>
        </label>
        {(checkout || machine) && <div className="mx-2.5 my-1.5 h-px bg-(--border)" />}
        {machine && (
          <label className={row}>
            <span className={labelClass}>Machine</span>
            <span className={valueClass}>{machine.label}</span>
            <RowChevron disabled={!machine.onSelect} />
            <select
              className={selectClass}
              aria-label="Machine"
              value={machine.selected}
              disabled={!machine.onSelect}
              onChange={(event) => {
                if (event.target.value === "auto") machine.onAuto?.();
                else machine.onSelect?.(event.target.value as EnvironmentId);
              }}
            >
              {(machine.onAuto || machine.selected === "auto") && (
                <option value="auto">Auto balance</option>
              )}
              {machine.options.map((option) => (
                <option key={option.environmentId} value={option.environmentId}>
                  {option.label}
                </option>
              ))}
            </select>
          </label>
        )}
        {checkout && (
          <>
            <label className={row}>
              <span className={labelClass}>Checkout</span>
              <span className={valueClass}>
                {checkout.currentWorktree || checkout.mode === "local"
                  ? currentCheckoutLabel
                  : resolveEnvModeLabel("worktree")}
              </span>
              <RowChevron disabled={checkout.locked} />
              <select
                className={selectClass}
                aria-label="Checkout"
                disabled={checkout.locked}
                value={checkout.mode}
                onChange={(event) => checkout.onModeChange(event.target.value as EnvMode)}
              >
                <option value="local">{currentCheckoutLabel}</option>
                <option value="worktree">{resolveEnvModeLabel("worktree")}</option>
              </select>
            </label>
            <button
              type="button"
              className={row}
              disabled={!checkout.onOpenBranch}
              onClick={() => {
                if (!checkout.onOpenBranch) return;
                props.onClose();
                requestAnimationFrame(checkout.onOpenBranch);
              }}
            >
              <span className={labelClass}>Branch</span>
              <span
                className={cn(valueClass, "font-mono text-[13px]")}
                title={checkout.branch ?? undefined}
              >
                {checkout.branch ?? (checkout.onOpenBranch ? "Choose branch" : "Unavailable")}
              </span>
              <RowChevron disabled={!checkout.onOpenBranch} />
            </button>
          </>
        )}
      </div>
    </ComposerSettingsNavContext.Provider>
  );
}
