import type { EnvironmentId, ProviderInteractionMode, RuntimeMode } from "@t3tools/contracts";
import {
  ChevronRightIcon,
  FolderIcon,
  MonitorIcon,
  GitBranchIcon,
  ShieldIcon,
  SparklesIcon,
} from "lucide-react";
import { type ReactNode, useLayoutEffect, useRef, useState } from "react";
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

const compactOptionLabels: Readonly<Record<string, string>> = {
  medium: "Med",
  "extra high": "XHigh",
  ultrathink: "Ultra",
};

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
  const useSelect = props.options.length > 6 || overflows;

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
    <div className="px-2.5 pt-1.5 pb-2">
      <span className="mb-1.5 block text-xs font-medium text-(--text-3)">{props.label}</span>
      <div ref={trackRef} className="relative overflow-hidden">
        {useSelect && (
          <select
            aria-label={props.label}
            value={props.value}
            disabled={props.disabled}
            onChange={(event) => props.onChange(event.target.value)}
            className="h-7 w-full rounded-lg bg-(--surface-3) px-2 text-[length:var(--fs-secondary)] text-(--text)"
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
          className={`flex w-max min-w-full gap-0.5 rounded-full bg-(--surface-3) p-0.5 ${useSelect ? "invisible absolute inset-y-0" : ""}`}
        >
          {props.options.map((option) => (
            <button
              key={option.id}
              type="button"
              aria-pressed={props.value === option.id}
              className="h-6 flex-auto whitespace-nowrap rounded-full px-1 text-[length:var(--fs-secondary)] font-medium text-(--text-2) hover:bg-(--hover) aria-pressed:bg-(--surface) aria-pressed:text-(--text) aria-pressed:shadow-sm disabled:opacity-55"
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
  "relative flex h-9 w-full min-w-0 items-center gap-2.5 rounded-lg px-2.5 text-left text-[length:var(--fs-status)] text-(--text-2) hover:bg-(--hover) focus-within:outline-2 focus-within:outline-ring";
const valueClass = "ml-auto truncate font-medium text-(--text)";
const selectClass =
  "absolute inset-0 h-full w-full cursor-pointer opacity-0 disabled:cursor-default";

export function ComposerSettings(props: {
  modelLabel: string;
  modelDisabled?: boolean | undefined;
  onOpenModel: () => void;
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
  return (
    <div aria-label="Composer settings" className="w-[20.625rem] max-w-full p-1.5">
      <button
        type="button"
        className={row}
        disabled={props.modelDisabled && !props.onSetupProvider}
        onClick={
          props.onSetupProvider
            ? () => {
                props.onClose();
                props.onSetupProvider?.();
              }
            : props.onOpenModel
        }
      >
        <SparklesIcon className="size-4 shrink-0" /> Model{" "}
        <span className={valueClass}>
          {props.onSetupProvider ? "Open provider settings" : props.modelLabel}
        </span>
        <ChevronRightIcon className="size-[0.8125rem] shrink-0" />
      </button>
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
        <ShieldIcon className="size-4 shrink-0" />
        Access<span className={valueClass}>{runtimeModeConfig[props.runtimeMode].label}</span>
        <ChevronRightIcon className="size-[0.8125rem] shrink-0" />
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
      {(checkout || machine) && <div className="mx-2.5 my-1 border-t" />}
      {machine && (
        <label className={row}>
          <MonitorIcon className="size-4 shrink-0" /> Machine{" "}
          <span className={valueClass}>{machine.label}</span>
          {machine.onSelect && <ChevronRightIcon className="size-[0.8125rem] shrink-0" />}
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
            <FolderIcon className="size-4 shrink-0" />
            Checkout
            <span className={valueClass}>
              {checkout.currentWorktree || checkout.mode === "local"
                ? currentCheckoutLabel
                : resolveEnvModeLabel("worktree")}
            </span>
            {!checkout.locked && <ChevronRightIcon className="size-[0.8125rem] shrink-0" />}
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
            <GitBranchIcon className="size-4 shrink-0" />
            Branch
            <span className={valueClass + " font-mono text-[length:var(--fs-secondary)]"}>
              {checkout.branch ?? (checkout.onOpenBranch ? "Choose branch" : "Unavailable")}
            </span>
            {checkout.onOpenBranch && <ChevronRightIcon className="size-[0.8125rem] shrink-0" />}
          </button>
        </>
      )}
    </div>
  );
}
