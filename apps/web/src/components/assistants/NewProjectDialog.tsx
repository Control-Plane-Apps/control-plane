import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  convertSummary,
  defaultProjectFolder,
  localCoordinatorCandidates,
} from "@t3tools/client-runtime/state/assistants";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  DEFAULT_PROVIDER_INTERACTION_MODE,
  DEFAULT_SERVER_SETTINGS,
  type EnvironmentId,
  type ModelSelection,
  resolveProjectMark,
  type ProjectIconOverride,
  type ProjectMarkId,
  type ThreadId,
} from "@t3tools/contracts";
import { createModelSelection } from "@t3tools/shared/model";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { useNavigate } from "@tanstack/react-router";
import { ChevronDownIcon, FolderOpenIcon, FolderPlusIcon, GitForkIcon, XIcon } from "lucide-react";
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useState,
  type ReactNode,
} from "react";

import { mergeEnvironmentSettings, useClientSettings } from "../../hooks/useSettings";
import { findProjectByPath } from "../../lib/projectPaths";
import { cn, newProjectId, newThreadId } from "../../lib/utils";
import { readLocalApi } from "../../localApi";
import { getCustomModelOptionsByInstance } from "../../modelSelection";
import {
  applyProviderInstanceSettings,
  deriveProviderInstanceEntries,
  resolveDefaultProviderModelSelection,
  sortProviderInstanceEntries,
} from "../../providerInstances";
import { useProjects, useThreadShells } from "../../state/entities";
import { useEnvironments, usePrimaryEnvironmentId } from "../../state/environments";
import { filesystemEnvironment } from "../../state/filesystem";
import { sourceControlEnvironment } from "../../state/sourceControl";
import { projectEnvironment } from "../../state/projects";
import { EMPTY_SERVER_PROVIDERS, serverEnvironment } from "../../state/server";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { useAtomQueryRunner } from "../../state/use-atom-query-runner";
import { buildThreadRouteParams } from "../../threadRoutes";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import { ProjectFavicon } from "../ProjectFavicon";
import { ProjectMarkPicker } from "../ProjectMarkPicker";
import { ProjectMark } from "../ProjectMark";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogClose,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Textarea } from "../ui/textarea";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import type { AssistantDialogRequest } from "./assistantDialogStore";
import {
  planNewProjectCommands,
  readShowsFilePresent,
  resolveNewProjectFolderBase,
  resolveTypedProjectFolder,
  runNewProjectPlan,
  typedProjectFolderError,
  type FolderResolution,
  type NewFolderBase,
} from "@t3tools/client-runtime/state/assistant-flows";

const ProjectIconPickerDialog = lazy(() =>
  import("../settings/ProjectIconPickerDialog").then((module) => ({
    default: module.ProjectIconPickerDialog,
  })),
);

const RESOLVE_DEBOUNCE_MS = 250;

type FolderMode = "new" | "existing";

function describeFailure(result: Parameters<typeof squashAtomCommandFailure>[0]): string {
  const error = squashAtomCommandFailure(result);
  return error instanceof Error ? error.message : "An error occurred.";
}

/**
 * New Project and Convert (mock frames 4a to 4c). Every path is resolved to
 * an absolute host path before it is matched, dispatched or written to.
 */
export default function NewProjectDialog(props: {
  readonly request: Extract<AssistantDialogRequest, { kind: "new" | "convert" }>;
  readonly onClose: () => void;
}) {
  const { request } = props;
  const id = useId();
  const navigate = useNavigate();
  const { environments } = useEnvironments();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const projects = useProjects();
  const threads = useThreadShells();
  const clientSettings = useClientSettings();

  const browse = useAtomQueryRunner(filesystemEnvironment.browse, {
    reportFailure: false,
    reportDefect: false,
    refresh: true,
  });
  const listEntries = useAtomQueryRunner(projectEnvironment.listEntries, {
    reportFailure: false,
    reportDefect: false,
    refresh: true,
  });
  const readFile = useAtomQueryRunner(projectEnvironment.readFile, {
    reportFailure: false,
    reportDefect: false,
    refresh: true,
  });
  const fileExists = useCallback(
    async (environmentId: EnvironmentId, cwd: string, relativePath: string) =>
      readShowsFilePresent(await readFile({ environmentId, input: { cwd, relativePath } })),
    [readFile],
  );
  const cloneRepository = useAtomCommand(sourceControlEnvironment.cloneRepository, {
    reportFailure: false,
  });
  const createProject = useAtomCommand(projectEnvironment.create, { reportFailure: false });
  const updateProject = useAtomCommand(projectEnvironment.update, { reportFailure: false });
  const writeFile = useAtomCommand(projectEnvironment.writeFile, { reportFailure: false });
  const createThread = useAtomCommand(threadEnvironment.create, { reportFailure: false });
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, {
    reportFailure: false,
  });

  // Convert keeps the workspace it was opened on, even if it is renamed meanwhile.
  const [convertProject] = useState(() =>
    request.kind === "convert"
      ? (projects.find(
          (project) =>
            project.environmentId === request.projectRef.environmentId &&
            project.id === request.projectRef.projectId,
        ) ?? null)
      : null,
  );
  const isConvert = convertProject !== null;

  const assistantEnvironments = useMemo(
    () =>
      environments
        .filter(
          (environment) =>
            environment.connection.phase === "connected" &&
            environment.serverConfig?.environment.capabilities.assistants === true,
        )
        .sort(
          (left, right) =>
            Number(right.environmentId === primaryEnvironmentId) -
              Number(left.environmentId === primaryEnvironmentId) ||
            left.label.localeCompare(right.label),
        ),
    [environments, primaryEnvironmentId],
  );
  const [chosenEnvironmentId, setChosenEnvironmentId] = useState<EnvironmentId | null>(
    convertProject?.environmentId ??
      (request.kind === "new" ? (request.environmentId ?? null) : null),
  );
  const environmentId = chosenEnvironmentId ?? assistantEnvironments[0]?.environmentId ?? null;
  const environment =
    environments.find((candidate) => candidate.environmentId === environmentId) ?? null;
  const serverConfig = environment?.serverConfig ?? null;
  const environmentReady =
    environment?.connection.phase === "connected" &&
    serverConfig?.environment.capabilities.assistants === true;

  const [draftProjectId] = useState(newProjectId);
  const [name, setName] = useState(convertProject?.title ?? "");
  // Null until the user picks one, so an existing workspace keeps its icon.
  const [artwork, setArtwork] = useState<
    { mark: ProjectMarkId } | { icon: ProjectIconOverride } | null
  >(null);
  const [iconPickerOpen, setIconPickerOpen] = useState(false);
  const [folderMode, setFolderMode] = useState<FolderMode>(isConvert ? "existing" : "new");
  // Null follows the default folder; a string is the user's own path.
  const [typedNewPath, setTypedNewPath] = useState<string | null>(null);
  const [existingPath, setExistingPath] = useState(convertProject?.workspaceRoot ?? "");
  const [cloning, setCloning] = useState(false);
  const [cloneUrl, setCloneUrl] = useState<string | null>(null);
  const [coordinatorMode, setCoordinatorMode] = useState<"new" | "existing">("new");
  const [chosenCoordinatorId, setChosenCoordinatorId] = useState<ThreadId | null>(null);
  const [chosenModel, setChosenModel] = useState<ModelSelection | null>(null);
  const [instructions, setInstructions] = useState("");
  const [isSubmitting, setIsSubmitting] = useState(false);

  // ----- host path resolution -----
  const [base, setBase] = useState<NewFolderBase | null>(null);
  const [typedResolution, setTypedResolution] = useState<{
    readonly key: string;
    readonly value: FolderResolution;
  } | null>(null);

  const addProjectBaseDirectory = serverConfig?.settings.addProjectBaseDirectory?.trim() ?? "";

  useEffect(() => {
    if (environmentId === null || !environmentReady) return;
    let cancelled = false;
    void resolveNewProjectFolderBase({ environmentId, addProjectBaseDirectory, browse }).then(
      (next) => {
        if (!cancelled) setBase(next);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [addProjectBaseDirectory, browse, environmentId, environmentReady]);

  const typedInput = (folderMode === "new" ? typedNewPath : existingPath)?.trim() ?? null;
  const typedInputError = typedInput === null ? null : typedProjectFolderError(typedInput);
  const typedKey =
    typedInput === null || typedInputError !== null
      ? null
      : JSON.stringify([environmentId, folderMode, typedInput]);

  useEffect(() => {
    if (typedInput === null || typedKey === null || environmentId === null || !environmentReady) {
      return;
    }
    const input = typedInput;
    let cancelled = false;
    const timer = setTimeout(() => {
      void resolveTypedProjectFolder({
        environmentId,
        mode: folderMode,
        input,
        browse,
        fileExists,
      }).then((value) => {
        if (!cancelled) setTypedResolution({ key: typedKey, value });
      });
    }, RESOLVE_DEBOUNCE_MS);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [browse, environmentId, environmentReady, fileExists, folderMode, typedInput, typedKey]);

  const environmentBase = base !== null && base.environmentId === environmentId ? base : null;
  const defaultNewPath =
    environmentBase?.kind === "ok"
      ? defaultProjectFolder({
          parentPath: environmentBase.parentPath,
          existingNames: environmentBase.existingNames,
          name,
        })
      : null;
  const folder: FolderResolution =
    folderMode === "new" && typedNewPath === null
      ? environmentBase === null
        ? { kind: "pending" }
        : defaultNewPath === null
          ? { kind: "error", message: "Choose a folder." }
          : { kind: "ok", path: defaultNewPath, hasAgentsFile: false }
      : typedInputError !== null
        ? { kind: "error", message: typedInputError }
        : typedResolution !== null && typedResolution.key === typedKey
          ? typedResolution.value
          : { kind: "pending" };

  // ----- what the folder already is -----
  const matchedProject =
    folder.kind === "ok"
      ? (findProjectByPath(
          projects.filter((project) => project.environmentId === environmentId),
          folder.path,
        ) ?? null)
      : null;
  const isAlreadyProject = matchedProject?.assistant != null;
  const existingWorkspace = matchedProject !== null && !isAlreadyProject ? matchedProject : null;
  const workspaceThreads = useMemo(
    () =>
      existingWorkspace === null
        ? []
        : threads.filter(
            (thread) =>
              thread.environmentId === existingWorkspace.environmentId &&
              thread.projectId === existingWorkspace.id,
          ),
    [existingWorkspace, threads],
  );
  const coordinatorCandidates = useMemo(
    () => localCoordinatorCandidates(workspaceThreads),
    [workspaceThreads],
  );
  const existingCoordinator =
    existingWorkspace !== null && coordinatorMode === "existing"
      ? (coordinatorCandidates.find((thread) => thread.id === chosenCoordinatorId) ??
        coordinatorCandidates[0] ??
        null)
      : null;
  const summary = convertSummary(workspaceThreads, existingCoordinator?.id ?? null);
  // Submit converts exactly when the resolved folder is a live workspace. Until
  // the folder resolves, keep the kind the dialog was opened as.
  const convertsWorkspace = folder.kind === "ok" ? existingWorkspace !== null : isConvert;
  const sourceWorkspace = existingWorkspace ?? (folder.kind === "pending" ? convertProject : null);
  const icon = artwork
    ? "icon" in artwork
      ? artwork.icon
      : null
    : (sourceWorkspace?.projectIcon ?? null);
  const mark = artwork ? ("mark" in artwork ? artwork.mark : null) : sourceWorkspace?.mark;
  const projectId = sourceWorkspace?.id ?? draftProjectId;
  const faviconPath = sourceWorkspace?.faviconPath ?? null;
  const selectedMark =
    mark || (!icon && !faviconPath)
      ? resolveProjectMark({ id: projectId, title: name, mark })
      : null;
  const hasAgentsFile = folder.kind === "ok" && folder.hasAgentsFile;

  // ----- model -----
  const settings = useMemo(
    () =>
      mergeEnvironmentSettings(
        resolveProjectSettings(
          serverConfig?.settings ?? DEFAULT_SERVER_SETTINGS,
          existingWorkspace?.id ?? null,
          existingWorkspace,
        ).settings,
        clientSettings,
      ),
    [clientSettings, existingWorkspace, serverConfig?.settings],
  );
  const providers = serverConfig?.providers ?? EMPTY_SERVER_PROVIDERS;
  const modelSelection = resolveDefaultProviderModelSelection(
    providers,
    chosenModel ?? settings.defaultModelSelection,
  );
  const instanceEntries = sortProviderInstanceEntries(
    applyProviderInstanceSettings(deriveProviderInstanceEntries(providers), settings),
  );
  const modelOptions = getCustomModelOptionsByInstance(
    settings,
    providers,
    modelSelection?.instanceId,
    modelSelection?.model,
  );

  const trimmedName = name.trim();
  const blocker = !environmentReady
    ? "Connect an environment that supports Projects."
    : trimmedName.length === 0
      ? null
      : folder.kind === "error"
        ? folder.message
        : isAlreadyProject
          ? `This folder is already the Project "${matchedProject?.title}".`
          : modelSelection === null
            ? "No providers are available on this environment."
            : null;
  const canSubmit =
    !isSubmitting &&
    !cloning &&
    cloneUrl === null &&
    trimmedName.length > 0 &&
    folder.kind === "ok" &&
    blocker === null;

  const reportError = (title: string, description: string) =>
    toastManager.add(stackedThreadToast({ type: "error", title, description }));

  const submit = async () => {
    if (!canSubmit || folder.kind !== "ok" || environmentId === null || modelSelection === null) {
      return;
    }
    setIsSubmitting(true);
    const plan = planNewProjectCommands({
      newProjectId: draftProjectId,
      newThreadId: newThreadId(),
      name: trimmedName,
      resolvedPath: folder.path,
      projectIcon: icon,
      mark,
      modelSelection,
      runtimeMode: settings.defaultRuntimeMode,
      interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
      existingWorkspace,
      existingCoordinatorThreadId: existingCoordinator?.id ?? null,
    });
    const outcome = await runNewProjectPlan({
      environmentId,
      plan,
      folderPath: folder.path,
      instructions,
      modelSelection,
      supportsOverrides: serverConfig?.environment.capabilities.projectSettingsOverrides === true,
      overrides: serverConfig?.settings.projectSettingsOverrides ?? {},
      run: {
        createProject,
        createThread,
        updateProject,
        updateSettings,
        listEntries,
        readFile,
        writeFile,
      },
    });
    if (!outcome.ok) {
      if (!isAtomCommandInterrupted(outcome.failure)) {
        reportError(outcome.title, describeFailure(outcome.failure));
      }
      setIsSubmitting(false);
      return;
    }
    for (const warning of outcome.warnings) {
      reportError(warning.title, describeFailure(warning.failure));
    }

    props.onClose();
    await navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(scopeThreadRef(environmentId, plan.coordinatorThreadId)),
    });
  };

  const canBrowse =
    environmentId !== null &&
    environmentId === primaryEnvironmentId &&
    typeof window !== "undefined" &&
    window.desktopBridge !== undefined;
  const pickFolder = async () => {
    const api = readLocalApi();
    if (!api) return;
    const picked = await api.dialogs
      .pickFolder(existingPath.trim() ? { initialPath: existingPath.trim() } : undefined)
      .catch(() => null);
    if (picked) setExistingPath(picked);
  };

  const cloneFolder = async () => {
    if (!environmentReady || !environmentId || !cloneUrl?.trim() || folder.kind !== "ok" || cloning)
      return;
    setCloning(true);
    try {
      const result = await cloneRepository({
        environmentId,
        input: { remoteUrl: cloneUrl.trim(), destinationPath: folder.path },
      });
      if (result._tag === "Failure") {
        if (!isAtomCommandInterrupted(result)) reportError("Clone failed", describeFailure(result));
        return;
      }
      setExistingPath(result.value.cwd);
      setFolderMode("existing");
      setCloneUrl(null);
    } finally {
      setCloning(false);
    }
  };

  const iconPreview = environmentId ? (
    <ProjectFavicon
      project={{
        id: projectId,
        environmentId,
        workspaceRoot: sourceWorkspace?.workspaceRoot ?? "",
        title: name,
        mark,
        faviconPath,
        projectIcon: icon,
      }}
      className="size-8"
    />
  ) : (
    <ProjectMark projectId={projectId} projectName={name} mark={mark} className="size-8" />
  );
  const showWorkspaceChoices = existingWorkspace !== null;

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !isSubmitting && !cloning) props.onClose();
      }}
    >
      <DialogPopup
        className="border-0 bg-(--surface)! shadow-(--shadow-pop)! sm:max-w-[540px] sm:rounded-[18px]"
        backdropClassName="bg-[color-mix(in_srgb,var(--canvas)_55%,transparent)]! backdrop-blur-[2px]!"
        viewportClassName="sm:grid-rows-[min(10dvh,90px)_minmax(0,auto)_1fr] sm:py-0"
        showCloseButton={false}
      >
        <form
          className="flex min-h-0 flex-col"
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          <DialogHeader className="flex-row items-center gap-3">
            {iconPreview}
            <DialogTitle className="flex-1 text-[18px]">
              {convertsWorkspace ? "Convert to project" : "New project"}
            </DialogTitle>
            <DialogClose
              aria-label="Close"
              disabled={isSubmitting || cloning}
              render={<Button size="icon-sm" variant="ghost-muted" />}
            >
              <XIcon />
            </DialogClose>
          </DialogHeader>
          <DialogPanel className="flex flex-col gap-5 text-sm [&_label]:text-[12.5px] [&_label]:font-medium [&_label]:text-(--text-2)">
            {assistantEnvironments.length > 1 && !isConvert ? (
              <Field label="Environment" htmlFor={`${id}-environment`}>
                <Select
                  disabled={cloning || isSubmitting}
                  value={environmentId ?? ""}
                  items={Object.fromEntries(
                    assistantEnvironments.map((entry) => [entry.environmentId, entry.label]),
                  )}
                  onValueChange={(value) => {
                    if (!value) return;
                    setChosenEnvironmentId(value as EnvironmentId);
                    setChosenModel(null);
                    setBase(null);
                  }}
                >
                  <SelectTrigger id={`${id}-environment`}>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectPopup>
                    {assistantEnvironments.map((entry) => (
                      <SelectItem key={entry.environmentId} value={entry.environmentId}>
                        {entry.label}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              </Field>
            ) : null}

            <Field label="Name" htmlFor={`${id}-name`}>
              <Input
                className="h-10 items-center rounded-[10px] border-(--border-strong) bg-(--surface) text-[15px] shadow-none sm:text-[15px]"
                nativeInput
                id={`${id}-name`}
                autoFocus
                autoComplete="off"
                placeholder="Personal"
                value={name}
                onChange={(event) => setName(event.target.value)}
              />
            </Field>
            <div className="flex flex-col gap-2">
              <span className="text-[12.5px] font-medium text-(--text-2)">Mark</span>
              <ProjectMarkPicker value={selectedMark} onSelect={(mark) => setArtwork({ mark })} />
            </div>

            <div className="flex flex-col gap-2">
              <Label htmlFor={`${id}-folder`}>Folder</Label>
              <div className="flex min-h-11 items-center gap-2.5 rounded-[10px] border px-3 focus-within:border-(--border-strong)">
                <FolderOpenIcon className="size-4 shrink-0 text-(--text-3)" />
                <div className="min-w-0 flex-1 py-1">
                  <input
                    id={`${id}-folder`}
                    autoComplete="off"
                    spellCheck={false}
                    disabled={isSubmitting || cloning}
                    className="block w-full min-w-0 bg-transparent font-mono text-[13.5px] text-(--text) outline-none"
                    placeholder={folderMode === "new" ? "~/Projects/personal" : "~/code/website"}
                    value={
                      folderMode === "new" ? (typedNewPath ?? defaultNewPath ?? "") : existingPath
                    }
                    onChange={(event) =>
                      folderMode === "new"
                        ? setTypedNewPath(event.target.value)
                        : setExistingPath(event.target.value)
                    }
                  />
                  {environment && (
                    <span className="block text-xs text-(--text-3)">{environment.label}</span>
                  )}
                </div>
                <span className="rounded-full bg-(--surface-3) px-2 py-0.5 text-[11.5px] font-medium text-(--text-2)">
                  Home
                </span>
              </div>
              <div className="flex flex-wrap gap-1.5">
                <Button
                  variant="outline"
                  className="h-8 px-3 text-[13px]"
                  disabled={cloning || isSubmitting}
                  onClick={() => {
                    setCloneUrl(null);
                    setFolderMode(folderMode === "new" ? "existing" : "new");
                    if (folderMode === "new" && canBrowse) void pickFolder();
                  }}
                >
                  <FolderPlusIcon />
                  {folderMode === "new" ? "Existing folder" : "New folder"}
                </Button>
                {folderMode === "existing" && canBrowse && (
                  <Button
                    variant="outline"
                    className="h-8 px-3 text-[13px]"
                    disabled={isSubmitting}
                    onClick={() => void pickFolder()}
                  >
                    Browse
                  </Button>
                )}
                {!isConvert && (
                  <Button
                    variant="outline"
                    className="h-8 px-3 text-[13px]"
                    aria-expanded={cloneUrl !== null}
                    disabled={cloning || isSubmitting}
                    onClick={() => {
                      setFolderMode("new");
                      setCloneUrl(cloneUrl === null ? "" : null);
                    }}
                  >
                    <GitForkIcon />
                    Clone a repo
                  </Button>
                )}
              </div>
              {cloneUrl !== null && (
                <Field label="Repository URL" htmlFor={`${id}-clone`}>
                  <div className="flex items-center gap-2">
                    <Input
                      id={`${id}-clone`}
                      autoComplete="off"
                      spellCheck={false}
                      placeholder="https://github.com/owner/repo.git"
                      value={cloneUrl}
                      disabled={cloning}
                      onChange={(event) => setCloneUrl(event.target.value)}
                    />
                    <Button
                      variant="outline"
                      disabled={
                        !environmentReady || !cloneUrl.trim() || cloning || folder.kind !== "ok"
                      }
                      onClick={() => void cloneFolder()}
                    >
                      {cloning ? "Cloning…" : "Clone"}
                    </Button>
                  </div>
                </Field>
              )}
              {folder.kind === "error" ? (
                <p role="alert" className="text-destructive">
                  {folder.message}
                </p>
              ) : isAlreadyProject ? (
                <p role="alert" className="text-destructive">
                  This folder is already the Project "{matchedProject?.title}".
                </p>
              ) : null}
            </div>

            {showWorkspaceChoices ? (
              <div className="flex flex-col gap-1.5">
                <Label>Coordinator</Label>
                {coordinatorCandidates.length > 0 ? (
                  <ToggleGroup
                    aria-label="Coordinator"
                    variant="segmented"
                    value={[coordinatorMode]}
                    onValueChange={(next) => {
                      const value = next[0];
                      if (value === "new" || value === "existing") setCoordinatorMode(value);
                    }}
                  >
                    <Toggle value="new">New thread</Toggle>
                    <Toggle value="existing">Existing thread</Toggle>
                  </ToggleGroup>
                ) : null}
                {existingCoordinator !== null ? (
                  <>
                    <Select
                      value={existingCoordinator.id}
                      items={Object.fromEntries(
                        coordinatorCandidates.map((thread) => [thread.id, thread.title]),
                      )}
                      onValueChange={(value) => {
                        if (value) setChosenCoordinatorId(value as ThreadId);
                      }}
                    >
                      <SelectTrigger aria-label="Coordinator thread">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectPopup>
                        {coordinatorCandidates.map((thread) => (
                          <SelectItem key={thread.id} value={thread.id}>
                            {thread.title}
                          </SelectItem>
                        ))}
                      </SelectPopup>
                    </Select>
                    <p className="text-muted-foreground">
                      Its history carries over and it becomes the coordinator.
                    </p>
                  </>
                ) : null}
                <p className="text-muted-foreground">
                  {summary.agents} {summary.agents === 1 ? "thread" : "threads"} in this folder
                  {summary.agents === 1 ? " becomes an agent" : " become agents"}
                  {summary.standing > 0
                    ? ` (${summary.standing} pinned ${summary.standing === 1 ? "stays" : "stay"} standing)`
                    : ""}
                  .
                </p>
              </div>
            ) : null}

            <details className="group/options">
              <summary className="flex w-fit cursor-pointer list-none items-center gap-1 text-[13px] font-medium text-(--text-2) [&::-webkit-details-marker]:hidden">
                <ChevronDownIcon className="size-3.5 -rotate-90 group-open/options:rotate-0" />
                Options
              </summary>
              <div className="mt-3 flex flex-col gap-4">
                <div>
                  <Button
                    variant="outline"
                    size="sm"
                    aria-label="Choose a Project icon"
                    onClick={() => setIconPickerOpen(true)}
                  >
                    Custom icon
                  </Button>
                </div>
                <div className="flex flex-col gap-1.5">
                  <Label>
                    {existingCoordinator !== null ? "Default model for new agents" : "Model"}
                  </Label>
                  {modelSelection !== null ? (
                    <ProviderModelPicker
                      activeInstanceId={modelSelection.instanceId}
                      model={modelSelection.model}
                      lockedProvider={null}
                      instanceEntries={instanceEntries}
                      modelOptionsByInstance={modelOptions}
                      triggerVariant="outline"
                      triggerClassName="w-full justify-between"
                      onInstanceModelChange={(instanceId, model) =>
                        setChosenModel(createModelSelection(instanceId, model))
                      }
                    />
                  ) : (
                    <p className="text-muted-foreground">No providers available.</p>
                  )}
                </div>

                {hasAgentsFile ? (
                  <div className="flex flex-col gap-1.5">
                    <Label>Shared instructions (coordinator and all agents)</Label>
                    <p className="text-muted-foreground">AGENTS.md exists and is kept.</p>
                  </div>
                ) : (
                  <Field
                    label="Shared instructions (coordinator and all agents)"
                    htmlFor={`${id}-instructions`}
                    hint="Saved as AGENTS.md in the folder."
                  >
                    <Textarea
                      id={`${id}-instructions`}
                      rows={4}
                      placeholder="Write concisely. Cite sources. Never send email or spend money without asking."
                      value={instructions}
                      onChange={(event) => setInstructions(event.target.value)}
                    />
                  </Field>
                )}
              </div>
            </details>

            {blocker !== null && folder.kind !== "error" && !isAlreadyProject ? (
              <p role="alert" className="text-destructive">
                {blocker}
              </p>
            ) : null}
          </DialogPanel>
          <DialogFooter variant="bare" className="pt-5 pb-6">
            <Button
              type="button"
              variant="ghost-muted"
              className="h-9"
              onClick={props.onClose}
              disabled={isSubmitting || cloning}
            >
              Cancel
            </Button>
            <Button type="submit" className="h-9 px-[18px]" disabled={!canSubmit}>
              {convertsWorkspace ? "Convert" : "Create"}
            </Button>
          </DialogFooter>
        </form>
        {iconPickerOpen ? (
          <Suspense fallback={null}>
            <ProjectIconPickerDialog
              current={icon}
              projectId={existingWorkspace?.id ?? draftProjectId}
              mark={mark}
              projectName={trimmedName || "Project"}
              open
              onOpenChange={setIconPickerOpen}
              onSelect={(icon) => setArtwork({ icon })}
            />
          </Suspense>
        ) : null}
      </DialogPopup>
    </Dialog>
  );
}

function Field(props: {
  readonly label: string;
  readonly htmlFor: string;
  readonly hint?: string;
  readonly className?: string;
  readonly children: ReactNode;
}) {
  return (
    <div className={cn("flex min-w-0 flex-col gap-1.5", props.className)}>
      <Label htmlFor={props.htmlFor}>{props.label}</Label>
      {props.children}
      {props.hint ? <p className="text-muted-foreground text-xs">{props.hint}</p> : null}
    </div>
  );
}
