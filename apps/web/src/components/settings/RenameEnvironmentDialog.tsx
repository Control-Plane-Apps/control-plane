import { useState } from "react";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";

export function RenameEnvironmentDialog({
  label,
  onClose,
  onSave,
}: {
  readonly label: string;
  readonly onClose: () => void;
  readonly onSave: (name: string) => Promise<string | null>;
}) {
  const [draft, setDraft] = useState(label);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const name = draft.trim();
  const canSave = !saving && name !== "" && name !== label;

  async function save() {
    if (!canSave) return;
    setSaving(true);
    setError(null);
    try {
      const failure = await onSave(name);
      if (failure === null) onClose();
      else setError(failure);
    } catch {
      setError("Could not rename the environment. Try again.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !saving) onClose();
      }}
    >
      <DialogPopup className="max-w-sm" showCloseButton={!saving}>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            void save();
          }}
        >
          <DialogHeader>
            <DialogTitle>Rename environment</DialogTitle>
            <DialogDescription>This name appears only on this device.</DialogDescription>
          </DialogHeader>
          <DialogPanel className="space-y-2">
            <label className="grid gap-2 text-sm">
              Environment name
              <Input
                value={draft}
                disabled={saving}
                onChange={(event) => {
                  setDraft(event.currentTarget.value);
                  setError(null);
                }}
                onFocus={(event) => event.currentTarget.select()}
                aria-invalid={!name}
              />
            </label>
            {name === "" || error ? (
              <p role="alert" className="text-sm text-destructive">
                {name === "" ? "Enter an environment name." : error}
              </p>
            ) : null}
          </DialogPanel>
          <DialogFooter variant="bare">
            <Button type="button" variant="outline" disabled={saving} onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" disabled={!canSave}>
              {saving ? "Saving…" : "Save"}
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}
