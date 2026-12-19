import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { summarizeSchedules } from "@t3tools/client-runtime/state/schedules";
import {
  isArchivedAssistant,
  isGlobalAssistant,
  type ProjectIconOverride,
  type ProjectMarkId,
} from "@t3tools/contracts";
import { createModelSelection } from "@t3tools/shared/model";
import { useNavigate } from "@tanstack/react-router";
import { lazy, Suspense, useRef, useState } from "react";

import { getCustomModelOptionsByInstance } from "../../modelSelection";
import {
  applyProviderInstanceSettings,
  deriveProviderInstanceEntries,
  resolveDefaultProviderModelSelection,
  sortProviderInstanceEntries,
} from "../../providerInstances";
import { useRightPanelStore } from "../../rightPanelStore";
import type { SidebarProjectSnapshot } from "../../sidebarProjectGrouping";
import { useEnvironments } from "../../state/environments";
import { projectEnvironment } from "../../state/projects";
import { EMPTY_SERVER_PROVIDERS } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { buildThreadRouteParams } from "../../threadRoutes";
import { openDeleteProject } from "../assistants/assistantDialogStore";
import { useAssistantActions } from "../assistants/useAssistantActions";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import { ProjectFavicon } from "../ProjectFavicon";
import { stackedThreadToast, toastManager } from "../ui/toast";
import {
  SETTINGS_PICKER_TRIGGER_CLASSNAME,
  SettingsPageContainer,
  SettingsRow,
  SettingsSection,
} from "./settingsLayout";
import { SettingsPillButton, SettingsTextInput } from "./SettingsControls";
import { abbreviateHomePath } from "./ProjectSettingsPanel.logic";
import { ProjectPeerLimits } from "./ProjectPeerLimits";
import { ProjectAgentLimit } from "./ProjectAgentLimit";
import { CoordinatorPlacementRow } from "./CoordinatorPlacementRow";
import { useScopedSettings, useUpdateScopedSettings } from "./useScopedSettings";

const ProjectIconPickerDialog = lazy(() =>
  import("./ProjectIconPickerDialog").then((module) => ({
    default: module.ProjectIconPickerDialog,
  })),
);

/**
 * Project settings (Settings-Project.dc.html). A Project is a single workspace, so every
 * edit targets its one project record; its default model is the project's
 * settings override, the same value the composer uses for new agents.
 */
export function AssistantSettingsPanel({ group }: { group: SidebarProjectSnapshot }) {
  const project = group.memberProjects[0]!;
  const projectRef = scopeProjectRef(project.environmentId, project.id);
  const navigate = useNavigate();
  const actions = useAssistantActions();
  const updateProject = useAtomCommand(projectEnvironment.update, { reportFailure: false });
  const { environments } = useEnvironments();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const nameEditedRef = useRef(false);
  const [artworkSaving, setArtworkSaving] = useState(false);
  const savingArtwork = useRef(false);
  const [iconPickerOpen, setIconPickerOpen] = useState(false);

  const environment = environments.find((entry) => entry.environmentId === project.environmentId);
  const providers = environment?.serverConfig?.providers ?? EMPTY_SERVER_PROVIDERS;
  const selection = resolveDefaultProviderModelSelection(providers, settings.defaultModelSelection);
  const entries = sortProviderInstanceEntries(
    applyProviderInstanceSettings(deriveProviderInstanceEntries(providers), settings),
  );
  const modelOptions = getCustomModelOptionsByInstance(
    settings,
    providers,
    selection?.instanceId,
    selection?.model,
  );
  const coordinatorThreadId = project.assistant?.coordinatorThreadId ?? null;
  const canOpenFolder = actions.canOpenFolder(project.environmentId);
  const isArchived = isArchivedAssistant(project);

  const saveArtwork = async (
    projectIcon: ProjectIconOverride | null,
    mark: ProjectMarkId | null,
  ) => {
    if (savingArtwork.current) return;
    savingArtwork.current = true;
    setArtworkSaving(true);
    try {
      const result = await updateProject({
        environmentId: project.environmentId,
        input: { projectId: project.id, mark, faviconPath: null, projectIcon },
      });
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: "Failed to update Project artwork",
            description: error instanceof Error ? error.message : "An error occurred.",
          }),
        );
      }
    } finally {
      savingArtwork.current = false;
      setArtworkSaving(false);
    }
  };

  const openSharedInstructions = async () => {
    if (coordinatorThreadId === null) return;
    const threadRef = scopeThreadRef(project.environmentId, coordinatorThreadId);
    await navigate({ to: "/$environmentId/$threadId", params: buildThreadRouteParams(threadRef) });
    useRightPanelStore.getState().openFile(threadRef, "AGENTS.md");
  };

  // Settings-Project: Name, Icon and Folder under a top rule; an Agents
  // section; then the Archive and Delete buttons on their own row.
  return (
    <>
      <SettingsPageContainer>
        <SettingsSection id="project-overview" title="Project" hideTitle>
          <SettingsRow
            title="Name"
            control={
              <SettingsTextInput
                key={`${group.projectKey}:${project.title}`}
                aria-label="Project name"
                defaultValue={project.title}
                onChange={() => {
                  nameEditedRef.current = true;
                }}
                onBlur={(event) => {
                  if (!nameEditedRef.current) return;
                  nameEditedRef.current = false;
                  void actions.rename(projectRef, event.currentTarget.value);
                }}
                onKeyDown={(event) => {
                  if (event.key === "Enter") event.currentTarget.blur();
                }}
              />
            }
          />
          <SettingsRow
            title="Icon"
            control={
              <>
                <ProjectFavicon project={project} className="size-6" />
                <SettingsPillButton
                  type="button"
                  aria-label="Choose a Project icon"
                  disabled={artworkSaving}
                  onClick={() => setIconPickerOpen(true)}
                >
                  Choose icon
                </SettingsPillButton>
              </>
            }
          />
          <SettingsRow
            title="Folder"
            description={abbreviateHomePath(project.workspaceRoot)}
            control={
              canOpenFolder ? (
                <SettingsPillButton type="button" onClick={() => void actions.openFolder(project)}>
                  Open folder
                </SettingsPillButton>
              ) : null
            }
          />
        </SettingsSection>
        <SettingsSection id="project-agents" title="Agents">
          {!isGlobalAssistant(project) && coordinatorThreadId !== null ? (
            <CoordinatorPlacementRow environmentId={project.environmentId} projectId={project.id} />
          ) : null}
          <SettingsRow
            title="Default model for new agents"
            control={
              selection ? (
                <ProviderModelPicker
                  activeInstanceId={selection.instanceId}
                  model={selection.model}
                  lockedProvider={null}
                  instanceEntries={entries}
                  modelOptionsByInstance={modelOptions}
                  triggerVariant="outline"
                  triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
                  onInstanceModelChange={(instanceId, model) =>
                    updateSettings({
                      defaultModelSelection: createModelSelection(instanceId, model),
                    })
                  }
                />
              ) : (
                <span className="text-sm text-settings-muted">No providers available</span>
              )
            }
          />
          {!isGlobalAssistant(project) && coordinatorThreadId !== null ? (
            <>
              <SettingsRow
                title="Max concurrent agents"
                control={
                  environment?.connection.phase !== "connected" ? (
                    <span className="text-sm text-settings-muted">
                      Connect to change this limit.
                    </span>
                  ) : !environment.serverConfig?.projectAgentLimit ? (
                    <span className="text-sm text-settings-muted">
                      Update Control Plane on {environment.label} to change this limit.
                    </span>
                  ) : (
                    <ProjectAgentLimit
                      key={JSON.stringify([
                        project.environmentId,
                        project.id,
                        project.assistant?.maxConcurrentAgents,
                      ])}
                      value={project.assistant?.maxConcurrentAgents}
                      save={async (maxConcurrentAgents) => {
                        const result = await updateProject({
                          environmentId: project.environmentId,
                          input: { projectId: project.id, assistant: { maxConcurrentAgents } },
                        });
                        return result._tag === "Success";
                      }}
                    />
                  )
                }
              />
              <SettingsRow
                title="Incoming peer messages"
                control={
                  environment?.connection.phase !== "connected" ? (
                    <span className="text-sm text-settings-muted">
                      Connect to change these limits.
                    </span>
                  ) : !environment.serverConfig?.projectPeerMessageLimits ? (
                    <span className="text-sm text-settings-muted">
                      Update Control Plane on {environment.label} to change these limits.
                    </span>
                  ) : (
                    <ProjectPeerLimits
                      key={JSON.stringify([
                        project.environmentId,
                        project.id,
                        project.assistant?.peerMessageLimits,
                      ])}
                      maxTotal={environment.serverConfig.projectPeerMessageMaxTotal}
                      value={project.assistant?.peerMessageLimits}
                      save={async (peerMessageLimits) =>
                        (
                          await updateProject({
                            environmentId: project.environmentId,
                            input: { projectId: project.id, assistant: { peerMessageLimits } },
                          })
                        )._tag === "Success"
                      }
                    />
                  )
                }
              />
            </>
          ) : null}
          <SettingsRow
            title="Shared instructions"
            description="AGENTS.md"
            control={
              <SettingsPillButton
                type="button"
                disabled={coordinatorThreadId === null}
                onClick={() => void openSharedInstructions()}
              >
                Open
              </SettingsPillButton>
            }
          />
          {actions.canSchedule(project.environmentId) ? (
            <SettingsRow
              title="Schedules"
              description={summarizeSchedules(project.assistant)}
              control={
                <SettingsPillButton
                  type="button"
                  disabled={coordinatorThreadId === null}
                  onClick={() => void actions.openSchedules(project)}
                >
                  Manage
                </SettingsPillButton>
              }
            />
          ) : null}
        </SettingsSection>
        <div className="flex flex-wrap gap-2">
          {isArchived ? (
            <SettingsPillButton type="button" onClick={() => void actions.unarchive(projectRef)}>
              Unarchive Project
            </SettingsPillButton>
          ) : (
            <SettingsPillButton type="button" onClick={() => void actions.archive(projectRef)}>
              Archive Project
            </SettingsPillButton>
          )}
          <SettingsPillButton
            type="button"
            tone="danger"
            onClick={() => openDeleteProject(projectRef)}
          >
            Delete Project
          </SettingsPillButton>
        </div>
      </SettingsPageContainer>
      {iconPickerOpen ? (
        <Suspense fallback={null}>
          <ProjectIconPickerDialog
            current={project.projectIcon ?? null}
            projectId={project.id}
            mark={project.mark}
            projectName={project.title}
            open
            onOpenChange={setIconPickerOpen}
            onSelect={(icon) => void saveArtwork(icon, null)}
            onSelectMark={(mark) => void saveArtwork(null, mark)}
            onClear={() => void saveArtwork(null, null)}
          />
        </Suspense>
      ) : null}
    </>
  );
}
