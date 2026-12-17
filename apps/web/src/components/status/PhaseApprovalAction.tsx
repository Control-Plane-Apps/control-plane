import { agentManagerRole, CommandId } from "@t3tools/contracts";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { useRef, useState } from "react";
import { newMessageId, randomUUID } from "~/lib/utils";
import { useEnvironment } from "~/state/environments";
import { threadEnvironment } from "~/state/threads";
import { useAtomCommand } from "~/state/use-atom-command";
import type { ThreadShell } from "~/types";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Textarea } from "../ui/textarea";
import { approvalReceipt, phaseApproval } from "./phaseApproval";

export function PhaseApprovalAction({
  project,
  threads,
}: {
  project: EnvironmentProject;
  threads: readonly ThreadShell[];
}) {
  const environment = useEnvironment(project.environmentId);
  const start = useAtomCommand(threadEnvironment.startTurn, { reportFailure: false });
  const pending = useRef(false);
  const [busy, setBusy] = useState(false);
  const [receipt, setReceipt] = useState("");
  const [manager, setManager] = useState("");
  const [worker, setWorker] = useState("");
  const [assignment, setAssignment] = useState("");
  const [phase, setPhase] = useState("");
  const [action, setAction] = useState("");
  const [prerequisites, setPrerequisites] = useState<
    { worker: string; request: string; key: string }[]
  >([]);
  const descriptor = environment?.serverConfig?.environment;
  if (
    !descriptor?.capabilities.managerPhaseApprovals ||
    descriptor.environmentId !== project.environmentId ||
    project.assistant?.scope === "global" ||
    project.assistant?.archivedAt
  )
    return null;
  const local = threads.filter(
    (t) =>
      t.environmentId === project.environmentId &&
      t.projectId === project.id &&
      !t.remoteAgent &&
      !t.archivedAt &&
      !t.settledAt &&
      t.settledOverride !== "settled",
  );
  const coordinator = local.find((t) => t.id === project.assistant?.coordinatorThreadId);
  const managers = local.filter((t) => agentManagerRole(project, t) === "standing");
  if (!coordinator || !managers.length) return null;
  const workers = local.filter((t) => t.id !== coordinator.id && !t.pinnedAt);
  const approval = phaseApproval({
    projectId: project.id,
    destinationId: descriptor.environmentId,
    managers: managers.map((t) => t.id),
    workers: workers.map((t) => t.id),
    manager,
    worker,
    assignment,
    phase,
    action,
    prerequisites,
  });
  const ready =
    environment?.connection.phase === "connected" &&
    !coordinator.hasPendingApprovals &&
    !coordinator.hasPendingUserInput &&
    coordinator.session?.status !== "running" &&
    coordinator.session?.status !== "starting";
  const approve = async () => {
    if (!ready || !approval || pending.current || receipt) return;
    pending.current = true;
    setBusy(true);
    setReceipt("");
    const commandId = CommandId.make(randomUUID());
    try {
      const result = await start({
        environmentId: project.environmentId,
        input: {
          commandId,
          threadId: coordinator.id,
          runtimeMode: coordinator.runtimeMode,
          interactionMode: coordinator.interactionMode,
          managerPhaseApproval: approval,
          message: {
            messageId: newMessageId(),
            role: "user",
            attachments: [],
            text: `I approve phase ${approval.phaseId} of ${approval.assignmentId} for manager ${approval.managerId} on ${descriptor.label}. Check cp_agent_peers for the matching requestId and use it as approvedPhaseId on the guarded route only.\n${approval.action}`,
          },
        },
      });
      setReceipt(approvalReceipt(commandId, result._tag === "Success" ? result.value : undefined));
    } catch {
      setReceipt(approvalReceipt(commandId, undefined));
    } finally {
      pending.current = false;
      setBusy(false);
    }
  };
  const choices = (list: readonly ThreadShell[]) =>
    list.map((t) => (
      <option key={t.id} value={t.id}>
        {t.title} ({t.id})
      </option>
    ));
  const selectClass = "w-full rounded-md border bg-background p-1.5";
  return (
    <details className="px-3 py-2 text-xs">
      <summary className="cursor-pointer text-muted-foreground">Approve a phase</summary>
      <fieldset disabled={busy} className="mt-3 grid min-w-0 gap-2" onChange={() => setReceipt("")}>
        <p>Approve one action on {descriptor.label}. The coordinator will receive your decision.</p>
        <label>
          Manager
          <select
            className={selectClass}
            value={manager}
            onChange={(e) => {
              setManager(e.target.value);
              setWorker("");
              setPrerequisites([]);
            }}
          >
            <option value="">Choose a manager</option>
            {choices(managers)}
          </select>
        </label>
        <label>
          Run by
          <select
            className={selectClass}
            value={worker}
            onChange={(e) => setWorker(e.target.value)}
          >
            <option value="">Manager after required results</option>
            {choices(workers)}
          </select>
        </label>
        <label>
          Assignment ID
          <Input size="sm" value={assignment} onChange={(e) => setAssignment(e.target.value)} />
        </label>
        <label>
          Phase ID
          <Input size="sm" value={phase} onChange={(e) => setPhase(e.target.value)} />
        </label>
        <label>
          Exact action
          <Textarea size="sm" value={action} onChange={(e) => setAction(e.target.value)} />
        </label>
        {prerequisites.map((row) => (
          <div key={row.key} className="grid gap-1">
            <label>
              Required result
              <select
                className={selectClass}
                value={row.worker}
                onChange={(e) =>
                  setPrerequisites((rows) =>
                    rows.map((r) => (r === row ? { ...r, worker: e.target.value } : r)),
                  )
                }
              >
                <option value="">Choose a worker</option>
                {choices(workers)}
              </select>
            </label>
            <Input
              size="sm"
              aria-label="Request ID"
              placeholder="Request ID"
              value={row.request}
              onChange={(e) =>
                setPrerequisites((rows) =>
                  rows.map((r) => (r === row ? { ...r, request: e.target.value } : r)),
                )
              }
            />
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={() => {
                setReceipt("");
                setPrerequisites((rows) => rows.filter((r) => r !== row));
              }}
            >
              Remove result
            </Button>
          </div>
        ))}
        <Button
          type="button"
          size="sm"
          variant="outline"
          onClick={() => {
            setReceipt("");
            setPrerequisites([...prerequisites, { key: randomUUID(), worker: "", request: "" }]);
          }}
        >
          Add required result
        </Button>
        {!worker && !prerequisites.length && (
          <p>A manager phase requires at least one worker result.</p>
        )}
        {!ready && <p>Wait for the coordinator to be connected and idle.</p>}
        <Button
          type="button"
          size="sm"
          disabled={!approval || !ready || busy || !!receipt}
          onClick={() => void approve()}
        >
          {busy ? "Recording…" : "Approve and send"}
        </Button>
      </fieldset>
      <p role="status" className="mt-1">
        {receipt}
      </p>
    </details>
  );
}
