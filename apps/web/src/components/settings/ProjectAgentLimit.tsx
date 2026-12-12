import { DEFAULT_MAX_CONCURRENT_AGENTS } from "@t3tools/contracts";
import { useId, useState } from "react";

import { Button } from "../ui/button";
import { Input } from "../ui/input";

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

  return (
    <form
      className="flex flex-col gap-1.5"
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        if (valid && limit !== current) void commit(limit);
      }}
    >
      <div className="flex items-center gap-2">
        <Input
          nativeInput
          aria-label="Max concurrent agents"
          type="number"
          inputMode="numeric"
          min={1}
          max={Number.MAX_SAFE_INTEGER}
          step={1}
          size="sm"
          className="w-24"
          aria-invalid={!valid}
          aria-describedby={error ? errorId : undefined}
          disabled={saving}
          value={draft}
          onChange={(event) => {
            setDraft(event.currentTarget.value);
            setFailed(false);
          }}
        />
        <Button size="sm" type="submit" disabled={saving || !valid || limit === current}>
          Save
        </Button>
        <Button
          size="sm"
          variant="outline"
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
        </Button>
      </div>
      {error && (
        <p id={errorId} role="alert" className="max-w-60 text-xs text-destructive">
          {error}
        </p>
      )}
    </form>
  );
}
