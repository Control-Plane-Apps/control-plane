import {
  MACHINE_PROJECT_LIST_REFRESH,
  MACHINE_PROJECT_LIST_TTL,
  type AgentMachinesResult,
} from "@t3tools/contracts";
import { ProjectMark } from "../ProjectMark";
import { useEffect, useState } from "react";
import { usePrimaryEnvironment } from "~/state/environments";
import { serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";

export function SharedProjectLists() {
  const environment = usePrimaryEnvironment();
  const id = environment?.environmentId;
  const supported = environment?.serverConfig?.environment?.capabilities.projectListPushV1;
  const call = useAtomCommand(serverEnvironment.agentMachines, { reportFailure: false });
  const [rows, setRows] = useState<NonNullable<AgentMachinesResult["projectLists"]>>([]);
  const [hint, setHint] = useState("");
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    let live = true;
    let timer: ReturnType<typeof setTimeout>;
    setRows([]);
    if (!id || !supported) return;
    async function refresh() {
      if (!id) return;
      const result = await call({ environmentId: id, input: { action: "projectListRead" } });
      if (!live) return;
      if (result._tag === "Success") setRows(result.value.projectLists ?? []);
      setNow(Date.now());
      timer = setTimeout(() => void refresh(), 30_000);
    }
    void refresh();
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [id, supported, call]);
  useEffect(() => {
    const deadlines = rows
      .flatMap((row) => [
        row.accepted + MACHINE_PROJECT_LIST_TTL,
        row.accepted + 2 * MACHINE_PROJECT_LIST_REFRESH,
      ])
      .filter((at) => at > now);
    if (!deadlines.length) return;
    const timer = setTimeout(
      () => setNow(Date.now()),
      Math.max(0, Math.min(...deadlines) - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [now, rows]);
  return (
    <>
      {rows
        .filter((row) => now - row.accepted < MACHINE_PROJECT_LIST_TTL)
        .flatMap(({ key, accepted, list }) =>
          list.projects.map((project) => (
            <li key={key + project.id} className="px-2 py-1">
              <details>
                <summary className="cursor-pointer truncate text-sm">
                  <ProjectMark
                    className="mr-2 inline size-4"
                    project={{ id: project.id, title: project.name, mark: project.mark }}
                  />
                  {project.name} <span className="text-xs text-muted-foreground">Read only</span>
                </summary>
                <ul className="ml-4">
                  {list.threads
                    .filter((thread) => thread.projectId === project.id)
                    .map((thread) => (
                      <li key={thread.id}>
                        <button
                          type="button"
                          className="flex w-full items-center gap-2 rounded px-2 py-1 text-left text-sm hover:bg-accent"
                          onClick={() => setHint(key + thread.id)}
                        >
                          <span className="truncate">{thread.title}</span>
                          <span className="shrink-0 text-xs text-muted-foreground">
                            {now - accepted >= 2 * MACHINE_PROJECT_LIST_REFRESH ||
                            thread.phase === "stale"
                              ? "Offline"
                              : thread.phase.replaceAll("_", " ")}
                          </span>
                        </button>
                        {hint === key + thread.id && (
                          <p role="status" className="px-2 text-xs text-muted-foreground">
                            Open this on your Mac.
                          </p>
                        )}
                      </li>
                    ))}
                </ul>
              </details>
            </li>
          )),
        )}
    </>
  );
}
