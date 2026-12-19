import type { ScopedThreadRef } from "@t3tools/contracts";
import { GlobeIcon } from "~/icons";

import { ProjectFavicon, type ProjectFaviconProject } from "../ProjectFavicon";
import { PreviewFaviconIcon } from "./PreviewFaviconIcon";
import { PreviewNewTabRow } from "./PreviewNewTabRow";
import { serverAddress } from "./previewNewTabLogic";
import type { PreviewableServer } from "./useDiscoveredLocalServers";

interface Props {
  threadRef: ScopedThreadRef;
  server: PreviewableServer;
  /** The Project the server runs from, when it could be worked out. */
  project: ProjectFaviconProject | null;
  onOpen: () => void;
}

/** One Running row: the Project's name and icon, its address on the right. */
export function PreviewLocalServerCard({ threadRef, server, project, onOpen }: Props) {
  const address = serverAddress(server);
  return (
    <PreviewNewTabRow
      icon={
        project ? (
          <ProjectFavicon project={project} className="size-4 shrink-0" />
        ) : (
          <PreviewFaviconIcon
            threadRef={threadRef}
            url={server.requestedUrl}
            label={address}
            fallback={<GlobeIcon className="size-4 shrink-0 text-muted-foreground" />}
          />
        )
      }
      name={project ? project.title : address}
      detail={project ? address : undefined}
      onOpen={onOpen}
    />
  );
}
