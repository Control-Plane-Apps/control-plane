import { DEFAULT_MAX_CONCURRENT_AGENTS } from "@t3tools/contracts";
import { useId, useState } from "react";

import { SettingsNumberInput, SettingsTextButton } from "./SettingsControls";

export function ProjectAgentLimit({
  value,
  save,
}: {
  value: number | undefined;
  save: (limit: number | null) => Promise<boolean>;
}) {
  const errorId = useId();
  const current = value ?? DEFAULT_MAX_CONCURRENT_AGENTS;
  const [draft, setDraft] = useState(String(current));
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  const limit = Number(draft);
  const valid = /^\d+$/.test(draft) && Number.isSafeInteger(limit) && limit > 0;
  const error = !valid
    ? "Enter a whole number from 1 to 9,007,199,254,740,991."
    : failed
      ? "Could not save the limit. Try again."
      : null;

  async function commit(next: number | null) {
    if (saving) return;
    setSaving(true);
    setFailed(false);
    try {
      if (await save(next)) setDraft(String(next ?? DEFAULT_MAX_CONCURRENT_AGENTS));
      else setFailed(true);
    } catch {
      setFailed(true);
    } finally {
      setSaving(false);
    }
  }

  const submitIfChanged = () => {
    if (valid && limit !== current) void commit(limit);
  };

  // Settings-Project: a 56px number pill that saves on Enter or when focus
  // leaves it. Reset only shows once an override exists.
  return (
    <form
      className="flex flex-col items-end gap-1.5"
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        submitIfChanged();
      }}
      onBlur={(event) => {
        if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
        submitIfChanged();
      }}
    >
      <div className="flex items-center gap-2.5">
        {value !== undefined || draft !== String(current) ? (
          <SettingsTextButton
            type="button"
            disabled={saving || (value === undefined && draft === String(current))}
            onClick={() => {
              if (value !== undefined) void commit(null);
              else {
                setDraft(String(current));
                setFailed(false);
              }
            }}
          >
            Reset
          </SettingsTextButton>
        ) : null}
        <SettingsNumberInput
          nativeInput
          aria-label="Max concurrent agents"
          width="wide"
          aria-invalid={!valid}
          aria-describedby={error ? errorId : undefined}
          disabled={saving}
          value={draft}
          onChange={(event) => {
            setDraft(event.currentTarget.value);
            setFailed(false);
          }}
        />
      </div>
      {error && (
        <p
          id={errorId}
          role="alert"
          className="max-w-60 text-right text-[13px] leading-[18px] text-destructive"
        >
          {error}
        </p>
      )}
    </form>
  );
}
