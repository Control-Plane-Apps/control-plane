import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import {
  getProjectFaviconResourceKey,
  isProjectFaviconFallbackUrl,
} from "@t3tools/shared/projectFavicon";
import { FolderCodeIcon } from "lucide-react";
import type { IconName } from "lucide-react/dynamic";
import { lazy, Suspense, useState } from "react";
import { useAtomValue } from "@effect/atom-react";
import { projectFaviconUrlAtom } from "../state/assets";
import { ProjectMark } from "./ProjectMark";
import { projectIconColorClassName } from "../projectIconColors";
import { ProjectMonogram } from "./ProjectMonogram";
import { cn } from "~/lib/utils";

const DynamicIcon = lazy(() =>
  import("lucide-react/dynamic").then((module) => ({ default: module.DynamicIcon })),
);

function DynamicProjectIconFallback() {
  return <FolderCodeIcon className="size-full text-[inherit]" />;
}

// The slice of a project that decides its icon. Every surface must pass the
// project record itself (or a snapshot spread from it) so the saved title, favicon
// and icon override always travel together. Passing a display label as the title
// changes the automatic icon, which is how the command palette drifted once.
export type ProjectFaviconProject = Pick<
  EnvironmentProject,
  "id" | "environmentId" | "workspaceRoot" | "title" | "mark" | "faviconPath" | "projectIcon"
>;
export function ProjectFavicon(input: {
  project: ProjectFaviconProject;
  className?: string | undefined;
}) {
  const { project } = input;
  if (project.mark || (!project.projectIcon && !project.faviconPath)) {
    return (
      <ProjectMark
        projectId={project.id}
        projectName={project.title}
        mark={project.mark}
        className={input.className}
      />
    );
  }
  if (project.projectIcon?.kind === "monogram") {
    return (
      <ProjectMonogram
        text={project.projectIcon.text}
        color={project.projectIcon.color}
        className={input.className}
      />
    );
  }
  if (project.projectIcon?.kind === "image") {
    return <ProjectImageIcon dataUrl={project.projectIcon.dataUrl} className={input.className} />;
  }
  if (project.projectIcon?.kind === "emoji") {
    return (
      <span
        aria-hidden="true"
        className={cn(
          "inline-flex size-3.5 shrink-0 items-center justify-center leading-none [container-type:size]",
          input.className,
        )}
      >
        <span className="text-[length:80cqh] leading-none">{project.projectIcon.emoji}</span>
      </span>
    );
  }
  if (project.projectIcon?.kind === "lucide") {
    const colorClassName = projectIconColorClassName(project.projectIcon.color);
    const iconClassName = cn(
      "inline-flex size-3.5 shrink-0 items-center justify-center",
      colorClassName,
      input.className,
    );
    return (
      <span aria-hidden="true" className={iconClassName}>
        <Suspense fallback={<DynamicProjectIconFallback />}>
          <DynamicIcon
            name={project.projectIcon.name as IconName}
            className={cn("size-full", colorClassName)}
            fallback={DynamicProjectIconFallback}
          />
        </Suspense>
      </span>
    );
  }
  return <SavedProjectFavicon project={project} className={input.className} />;
}

function SavedProjectFavicon({
  project,
  className,
}: {
  project: ProjectFaviconProject;
  className?: string | undefined;
}) {
  const src = useAtomValue(
    projectFaviconUrlAtom({
      environmentId: project.environmentId,
      cwd: project.workspaceRoot,
      faviconPath: project.faviconPath,
    }),
  );
  if (!src || isProjectFaviconFallbackUrl(src)) {
    return (
      <ProjectMark
        projectId={project.id}
        projectName={project.title}
        mark={project.mark}
        className={className}
      />
    );
  }

  const cacheKey = getProjectFaviconResourceKey(
    project.environmentId,
    project.workspaceRoot,
    project.faviconPath,
  );

  return <ProjectFaviconImage key={cacheKey} src={src} className={className} project={project} />;
}

// Sized and clipped like ProjectMonogram so an uploaded image sits where a letter badge would.
export function ProjectImageIcon({
  dataUrl,
  className,
}: {
  readonly dataUrl: string;
  readonly className?: string | undefined;
}) {
  return (
    <span
      aria-hidden="true"
      className={cn("inline-flex size-4 shrink-0 items-center justify-center", className)}
    >
      <img src={dataUrl} alt="" className="size-full rounded-[25%] object-cover" />
    </span>
  );
}

function ProjectFaviconImage({
  src,
  className,
  project,
}: {
  readonly src: string;
  readonly className?: string | undefined;
  readonly project: ProjectFaviconProject;
}) {
  const [displayedSrc, setDisplayedSrc] = useState<string | null>(() =>
    src.startsWith("data:image/") ? src : null,
  );
  const isLoading = displayedSrc !== src;
  const handleLoadError = (failedSrc: string) => {
    setDisplayedSrc((currentSrc) => (currentSrc === failedSrc ? null : currentSrc));
  };

  return (
    <>
      {displayedSrc === null ? (
        <ProjectMark
          projectId={project.id}
          projectName={project.title}
          mark={project.mark}
          className={className}
        />
      ) : null}
      {displayedSrc ? (
        <img
          src={displayedSrc}
          alt=""
          className={cn("size-3.5 shrink-0 rounded-[37.5%] object-contain", className)}
          onError={() => handleLoadError(displayedSrc)}
        />
      ) : null}
      {isLoading ? (
        <img
          src={src}
          alt=""
          className="hidden"
          onLoad={() => {
            setDisplayedSrc(src);
          }}
          onError={() => handleLoadError(src)}
        />
      ) : null}
    </>
  );
}
