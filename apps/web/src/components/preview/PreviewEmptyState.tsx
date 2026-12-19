import type { EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";
import { resolveProjectScripts } from "@t3tools/shared/projectScripts";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";

import type { BrowserHistoryEntry } from "~/browserHistoryStore";
import { useEnvironmentSettings } from "~/hooks/useSettings";
import { SearchIcon } from "~/icons";
import { useProjects, useThreadShells } from "~/state/entities";

import { PreviewLocalServerCard } from "./PreviewLocalServerCard";
import { PreviewRecentUrlCard } from "./PreviewRecentUrlCard";
import {
  projectForLocalServer,
  recentRows,
  rememberServerProject,
  serverAddress,
} from "./previewNewTabLogic";
import { useDiscoveredLocalServers } from "./useDiscoveredLocalServers";

interface Props {
  threadRef: ScopedThreadRef;
  environmentId: EnvironmentId;
  configuredUrls?: ReadonlyArray<string> | undefined;
  recentEntries: ReadonlyArray<BrowserHistoryEntry>;
  onRemoveRecent: (url: string) => void;
  /** Opens a known URL (a Running or Recent row). */
  onOpenUrl: (url: string) => void;
  /** Handles typed input exactly like the address bar does. */
  onSubmitInput: (input: string) => void;
  /** Bookmark tiles, rendered under the search box when present. */
  tiles?: ReactNode;
}

/** New tab: search box, then Running local servers, then Recent pages. */
export function PreviewEmptyState({
  threadRef,
  environmentId,
  configuredUrls,
  recentEntries,
  onRemoveRecent,
  onOpenUrl,
  onSubmitInput,
  tiles,
}: Props) {
  const servers = useDiscoveredLocalServers({ environmentId, configuredUrls });
  const allProjects = useProjects();
  const allThreads = useThreadShells();
  const settings = useEnvironmentSettings(environmentId);
  // Actions live in settings; the Project record only holds legacy scripts.
  const projects = useMemo(
    () =>
      allProjects
        .filter((project) => project.environmentId === environmentId)
        .map((project) => ({ ...project, scripts: resolveProjectScripts(settings, project) })),
    [allProjects, environmentId, settings],
  );
  const threads = useMemo(
    () => allThreads.filter((thread) => thread.environmentId === environmentId),
    [allThreads, environmentId],
  );
  const running = useMemo(
    () =>
      servers
        .map((server) => ({ server, project: projectForLocalServer(server, projects, threads) }))
        // Servers that belong to a Project first; the discovery order holds within each.
        .toSorted((a, b) => Number(b.project !== null) - Number(a.project !== null)),
    [servers, projects, threads],
  );
  useEffect(() => {
    for (const { server, project } of running) {
      if (project) rememberServerProject(serverAddress(server), project.id);
    }
  }, [running]);
  const recents = useMemo(() => recentRows(recentEntries), [recentEntries]);

  return (
    <div className="flex h-full min-h-0 overflow-y-auto px-5 pb-10 pt-[min(84px,10vh)]">
      <div className="mx-auto flex w-full max-w-[480px] flex-col gap-[30px]">
        <NewTabSearch onSubmit={onSubmitInput} />
        {tiles}
        {running.length > 0 ? (
          <section>
            <h2 className="pb-[3px] text-[13px] leading-5 font-normal text-muted-foreground">
              Running
            </h2>
            {running.map(({ server, project }) => (
              <PreviewLocalServerCard
                key={`${server.host}:${server.port}`}
                threadRef={threadRef}
                server={server}
                project={project}
                onOpen={() => onOpenUrl(server.requestedUrl)}
              />
            ))}
          </section>
        ) : null}
        {recents.length > 0 ? (
          <section>
            <h2 className="pb-[3px] text-[13px] leading-5 font-normal text-muted-foreground">
              Recent
            </h2>
            {recents.map((row) => (
              <PreviewRecentUrlCard
                key={row.url}
                threadRef={threadRef}
                row={row}
                onOpen={() => onOpenUrl(row.url)}
                onRemove={() => onRemoveRecent(row.url)}
              />
            ))}
          </section>
        ) : null}
      </div>
    </div>
  );
}

function NewTabSearch({ onSubmit }: { onSubmit: (input: string) => void }) {
  const [value, setValue] = useState("");
  const inputRef = useRef<HTMLInputElement | null>(null);
  return (
    <form
      role="search"
      onSubmit={(event) => {
        event.preventDefault();
        const next = value.trim();
        if (next.length === 0) return;
        onSubmit(next);
        setValue("");
        inputRef.current?.blur();
      }}
      className="flex h-[50px] items-center gap-[11px] rounded-full border border-border bg-background px-[18px] shadow-[0_6px_24px_rgba(0,0,0,0.06)] focus-within:border-ring/60 dark:bg-card dark:shadow-none"
    >
      <SearchIcon className="size-[18px] shrink-0 text-muted-foreground" />
      <input
        ref={inputRef}
        value={value}
        onChange={(event) => setValue(event.target.value)}
        placeholder="Search or enter a URL"
        aria-label="Search or enter a URL"
        spellCheck={false}
        autoCapitalize="off"
        autoCorrect="off"
        className="min-w-0 flex-1 bg-transparent text-[15px] text-foreground outline-none placeholder:text-muted-foreground"
        data-preview-new-tab-input
      />
    </form>
  );
}
