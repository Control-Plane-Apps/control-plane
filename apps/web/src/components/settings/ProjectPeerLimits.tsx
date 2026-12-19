import {
  DEFAULT_PEER_MESSAGE_LIMITS,
  MAX_PEER_MESSAGES,
  MAX_PEER_MESSAGES_PER_SENDER,
  type PeerMessageLimits,
} from "@t3tools/contracts";
import { useId, useState } from "react";
import { SettingsNumberInput, SettingsTextButton } from "./SettingsControls";

const LEGACY_MAX_TOTAL = 100;

function fields(value: PeerMessageLimits = DEFAULT_PEER_MESSAGE_LIMITS) {
  return { total: String(value.total), perSender: String(value.perSender) };
}

export function ProjectPeerLimits({
  maxTotal = LEGACY_MAX_TOTAL,
  value,
  save,
}: {
  maxTotal: number | undefined;
  value: PeerMessageLimits | undefined;
  save: (next: PeerMessageLimits | null) => Promise<boolean>;
}) {
  const maxima = {
    total: Math.min(maxTotal, MAX_PEER_MESSAGES),
    perSender: MAX_PEER_MESSAGES_PER_SENDER,
  };
  const errorId = useId();
  const [draft, setDraft] = useState(() => fields(value));
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  const current = fields(value);
  const changed = draft.total !== current.total || draft.perSender !== current.perSender;
  const total = Number(draft.total);
  const perSender = Number(draft.perSender);
  const invalid = (["total", "perSender"] as const).some((key) => {
    const text = draft[key];
    return !/^\d+$/.test(text) || Number(text) < 1 || Number(text) > maxima[key];
  })
    ? `Enter whole numbers from 1 to ${maxima.total} total and 1 to ${maxima.perSender} per sender.`
    : perSender > total
      ? "Per sender cannot exceed the total."
      : null;
  const error = invalid ?? (failed ? "Could not save the limits. Try again." : null);
  async function commit(next: PeerMessageLimits | null) {
    if (saving) return;
    setSaving(true);
    setFailed(false);
    try {
      if ((!next && !value) || (await save(next))) setDraft(fields(next ?? undefined));
      else setFailed(true);
    } catch {
      setFailed(true);
    } finally {
      setSaving(false);
    }
  }
  const submitIfValid = () => {
    if (!invalid && changed) void commit({ total, perSender });
  };
  // Settings-Project: "Total" and "Per sender" muted labels inline with 48px
  // number pills. Saves on Enter or when focus leaves both fields.
  return (
    <form
      className="flex flex-col items-end gap-1.5"
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        submitIfValid();
      }}
      onBlur={(event) => {
        if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
        submitIfValid();
      }}
    >
      <div className="flex flex-wrap items-center justify-end gap-2.5">
        {value || changed ? (
          <SettingsTextButton
            type="button"
            disabled={saving || (!value && !changed)}
            onClick={() => void commit(null)}
          >
            Reset
          </SettingsTextButton>
        ) : null}
        {(["total", "perSender"] as const).map((key) => (
          <label key={key} className="flex items-center gap-2.5">
            <span className="text-[13px] text-settings-muted">
              {key === "total" ? "Total" : "Per sender"}
            </span>
            <SettingsNumberInput
              nativeInput
              width="narrow"
              aria-label={key === "total" ? "Total" : "Per sender"}
              min={1}
              max={maxima[key]}
              disabled={saving}
              value={draft[key]}
              aria-invalid={!!invalid}
              aria-describedby={error ? errorId : undefined}
              onChange={(event) => {
                setDraft({ ...draft, [key]: event.currentTarget.value });
                setFailed(false);
              }}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.preventDefault();
                  submitIfValid();
                }
              }}
            />
          </label>
        ))}
      </div>
      {error && (
        <p
          id={errorId}
          role="alert"
          className="max-w-80 text-right text-[13px] leading-[18px] text-destructive"
        >
          {error}
        </p>
      )}
    </form>
  );
}
