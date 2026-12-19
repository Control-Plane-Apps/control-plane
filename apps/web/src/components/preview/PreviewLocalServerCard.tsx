import { ProjectFavicon, type ProjectFaviconProject } from "../ProjectFavicon";
import { PreviewNewTabRow } from "./PreviewNewTabRow";
import { serverAddress } from "./previewNewTabLogic";
import type { PreviewableServer } from "./useDiscoveredLocalServers";

interface Props {
  server: PreviewableServer;
  /** The Project the server runs from. */
  project: ProjectFaviconProject;
  onOpen: () => void;
}

/** One Running row: the Project's name and icon, its address on the right. */
export function PreviewLocalServerCard({ server, project, onOpen }: Props) {
  return (
    <PreviewNewTabRow
      icon={<ProjectFavicon project={project} className="size-4 shrink-0" />}
      name={project.title}
      detail={serverAddress(server)}
      onOpen={onOpen}
    />
  );
}
