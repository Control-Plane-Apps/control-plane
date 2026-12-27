import { SettingsRow } from "../settings/components/SettingsRow";
import { useTaskSyncAccount } from "./useMobileTasks";

// Fork-owned. Settings row for Task Sync: the Control Plane account tasks
// sync through, so Tasks work while the Mac sleeps. The row reads "Signed in"
// as on the Phone-Settings board; the Task Sync page shows the email.

export function TaskSyncSettingsRow() {
  const account = useTaskSyncAccount();
  return (
    <SettingsRow
      glyph="sync"
      icon="arrow.clockwise"
      label="Task Sync"
      value={
        account.comingSoon
          ? "Coming soon"
          : account.signedIn
            ? "Signed in"
            : "Sign in to sync tasks"
      }
      target="SettingsTaskSync"
    />
  );
}
