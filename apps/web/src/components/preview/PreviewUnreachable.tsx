import type { EnvironmentId, ProjectId, ProjectScript } from "@t3tools/contracts";
import { useEffect, useMemo, useState } from "react";

import { resolveProjectScripts } from "@t3tools/shared/projectScripts";
import { useEnvironmentSettings } from "~/hooks/useSettings";
import { cn } from "~/lib/utils";
import { useDiscoveredPortsState } from "~/portDiscoveryState";
import { useProjects } from "~/state/entities";

import { rememberedServerProjectId, scriptForPort } from "./previewNewTabLogic";
import { FailureDetails } from "./PreviewChromeRow";
import { loadFailureDetails, loadFailureSentence } from "./previewFailureText";
import { classifyUnreachable } from "./previewUnreachableLogic";

/** How long "Start it" watches for the server before leaving it to "Try again". */
const START_WAIT_MS = 120_000;

interface Props {
  url: string;
  /** Stringified Chromium error, e.g. "ERR_NAME_NOT_RESOLVED". */
  description: string;
  /** Chromium net error code, e.g. -105. */
  code?: number | undefined;
  environmentId: EnvironmentId;
  /** The Project of the thread this browser belongs to. */
  threadProjectId: ProjectId | null;
  onReload: () => void;
  /** Searches for the text with the search engine picked in Browser settings. */
  onSearch: (query: string) => void;
  /** Runs one of the thread Project's scripts, when this client can. */
  onRunScript?: ((script: ProjectScript) => void) | undefined;
}

/** Error page: "Can't find <host>" or "<Project> isn't running". */
export function PreviewUnreachable({
  url,
  description,
  code,
  environmentId,
  threadProjectId,
  onReload,
  onSearch,
  onRunScript,
}: Props) {
  const allProjects = useProjects();
  const settings = useEnvironmentSettings(environmentId);
  const failure = useMemo(() => classifyUnreachable({ url, description }), [url, description]);

  const stopped = useMemo(() => {
    if (failure.kind !== "stopped") return null;
    // Actions live in settings; the Project record only holds legacy scripts.
    const projects = allProjects
      .filter((project) => project.environmentId === environmentId)
      .map((project) => ({ ...project, scripts: resolveProjectScripts(settings, project) }));
    const rememberedId = rememberedServerProjectId(failure.address);
    const withScript = projects.filter((project) => scriptForPort(project, failure.port));
    const project =
      projects.find((candidate) => candidate.id === rememberedId) ??
      withScript.find((candidate) => candidate.id === threadProjectId) ??
      withScript[0] ??
      null;
    const script =
      project && project.id === threadProjectId && onRunScript
        ? scriptForPort(project, failure.port)
        : null;
    return { name: project?.title ?? failure.address, address: failure.address, script };
  }, [allProjects, environmentId, failure, onRunScript, settings, threadProjectId]);

  // After "Start it", reload once the server answers. The server's port
  // discovery publishes a port only after an HTTP probe gets a response, and
  // re-probes every few seconds, so the port showing up in its snapshot means
  // the page will load. Subscribed only while waiting, and capped.
  const [waitingForPort, setWaitingForPort] = useState<number | null>(null);
  const discovered = useDiscoveredPortsState(waitingForPort === null ? null : environmentId);
  useEffect(() => {
    if (waitingForPort === null) return;
    if (!discovered.servers.some((server) => server.port === waitingForPort)) return;
    setWaitingForPort(null);
    onReload();
  }, [discovered.servers, onReload, waitingForPort]);
  useEffect(() => {
    if (waitingForPort === null) return;
    const timer = window.setTimeout(() => setWaitingForPort(null), START_WAIT_MS);
    return () => window.clearTimeout(timer);
  }, [waitingForPort]);

  let heading: string;
  let subtitle: string | null = null;
  const actions: Array<{ label: string; onClick: () => void }> = [];
  if (stopped) {
    heading = `${stopped.name} isn\u2019t running`;
    if (stopped.name !== stopped.address) subtitle = stopped.address;
    const script = stopped.script;
    if (script && onRunScript) {
      const port = failure.kind === "stopped" ? failure.port : null;
      actions.push({
        label: "Start it",
        onClick: () => {
          onRunScript(script);
          setWaitingForPort(port);
        },
      });
    }
  } else if (failure.kind === "missing") {
    heading = `Can\u2019t find ${failure.host}`;
    const host = failure.host;
    actions.push({
      label: "Search for it",
      onClick: () => onSearch(host),
    });
  } else {
    heading = `Can\u2019t open ${failure.kind === "stopped" ? failure.address : failure.host}`;
  }
  const sentence = stopped ? null : loadFailureSentence(description);
  const details = loadFailureDetails({ description, code });
  actions.push({ label: "Try again", onClick: onReload });

  return (
    <div className="flex h-full min-h-0 w-full justify-center overflow-y-auto bg-background px-6 pt-[min(190px,22vh)]">
      <div className="w-full max-w-[400px] text-center">
        <h1 className="text-xl leading-7 font-semibold text-balance text-foreground">{heading}</h1>
        {subtitle ? (
          <p className="mt-1.5 text-sm leading-[22px] text-muted-foreground">{subtitle}</p>
        ) : null}
        {sentence ? (
          <p className="mt-1.5 text-sm leading-[22px] text-muted-foreground">{sentence}</p>
        ) : null}
        <p className="mt-1 break-all text-xs leading-5 text-muted-foreground/80">{url}</p>
        <div className="mt-5 flex justify-center gap-2">
          {actions.map((action, index) => (
            <button
              key={action.label}
              type="button"
              onClick={action.onClick}
              className={cn(
                "h-8 whitespace-nowrap rounded-full px-3.5 text-[13px] leading-5 font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                index === 0
                  ? "bg-foreground text-background hover:bg-foreground/90"
                  : "bg-muted text-foreground hover:bg-accent",
              )}
            >
              {action.label}
            </button>
          ))}
        </div>
        <div className="mt-4">
          <FailureDetails details={details} />
        </div>
      </div>
    </div>
  );
}
