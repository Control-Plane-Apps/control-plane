import type { ProjectStatus } from "@t3tools/contracts";
import { toastManager } from "../ui/toast";

export async function checkOffStatusRows(
  rows: ReadonlyArray<ProjectStatus>,
  setDismissed: (row: ProjectStatus, dismissed: boolean) => Promise<boolean>,
) {
  // The project command scheduler serializes these version-checked writes.
  const results = await Promise.all(rows.map((row) => setDismissed(row, true)));
  const cleared = rows.filter((_, index) => results[index]);
  if (cleared.length === 0) return;

  const count =
    cleared.length === rows.length ? String(cleared.length) : `${cleared.length} of ${rows.length}`;
  const toastId = toastManager.add({
    type: "success",
    title:
      rows.length === 1
        ? `Checked off ${rows[0]!.title}`
        : `Checked off ${count} finished workstreams`,
    actionProps: {
      children: "Undo",
      onClick: () => {
        toastManager.close(toastId);
        for (const row of cleared) void setDismissed(row, false);
      },
    },
  });
}
