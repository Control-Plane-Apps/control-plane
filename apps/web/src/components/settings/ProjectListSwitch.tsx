import { type AgentMachinesResult, type EnvironmentId } from "@t3tools/contracts";
import { useEffect, useState } from "react";
import { serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";
import { Switch } from "../ui/switch";

export function ProjectListSwitch({
  environmentId,
  id,
}: {
  environmentId: EnvironmentId;
  id: string;
}) {
  const call = useAtomCommand(serverEnvironment.agentMachines, { reportFailure: false });
  const [state, setState] = useState<AgentMachinesResult["projectListPreference"]>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  useEffect(() => {
    let live = true;
    void call({ environmentId, input: { action: "projectListPreference", id } }).then((result) => {
      if (!live) return;
      if (result._tag === "Success") setState(result.value.projectListPreference);
      else setError(true);
    });
    return () => {
      live = false;
    };
  }, [call, environmentId, id]);
  async function change(enabled: boolean) {
    setBusy(true);
    try {
      const result = await call({
        environmentId,
        input: { action: "projectListPreference", id, enabled },
      });
      setError(result._tag !== "Success");
      if (result._tag === "Success") setState(result.value.projectListPreference);
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="py-1 text-xs">
      <label className="flex items-center gap-2">
        Show my Projects on this machine
        <Switch
          aria-label="Show my Projects on this machine"
          checked={state?.enabled ?? false}
          disabled={busy || !state || (!state.supported && !state.enabled)}
          onCheckedChange={(enabled) => void change(enabled)}
        />
        {state?.supported === false && "Update required"}
        {state?.supported === null && "Offline"}
      </label>
      <p className="text-muted-foreground">
        {error
          ? "Could not check Project sharing."
          : "Project names, thread names and status only. It can't open or control anything here."}
      </p>
    </div>
  );
}
