import {
  DEFAULT_PEER_MESSAGE_LIMITS,
  MAX_PEER_MESSAGES,
  MAX_PEER_MESSAGES_PER_SENDER,
  type PeerMessageLimits,
} from "@t3tools/contracts";
import { useId, useState } from "react";
import { Button } from "../ui/button";
import { Input } from "../ui/input";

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
  return (
    <form
      className="flex flex-col gap-1.5"
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        if (!invalid && changed) void commit({ total, perSender });
      }}
    >
      <div className="flex flex-wrap items-end gap-2">
        {(["total", "perSender"] as const).map((key) => (
          <label key={key} className="flex flex-col gap-1 text-xs">
            {key === "total" ? "Total" : "Per sender"}
            <Input
              nativeInput
              type="number"
              inputMode="numeric"
              min={1}
              max={maxima[key]}
              step={1}
              size="sm"
              className="w-20"
              disabled={saving}
              value={draft[key]}
              aria-invalid={!!invalid}
              aria-describedby={error ? errorId : undefined}
              onChange={(event) => {
                setDraft({ ...draft, [key]: event.currentTarget.value });
                setFailed(false);
              }}
            />
          </label>
        ))}
        <Button size="sm" type="submit" disabled={saving || !!invalid || !changed}>
          Save
        </Button>
        <Button
          size="sm"
          variant="outline"
          type="button"
          disabled={saving || (!value && !changed)}
          onClick={() => void commit(null)}
        >
          Reset
        </Button>
      </div>
      {error && (
        <p id={errorId} role="alert" className="text-xs text-destructive">
          {error}
        </p>
      )}
    </form>
  );
}
