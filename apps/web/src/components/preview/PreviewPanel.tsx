"use client";

import type {
  PreviewAnnotationPayload,
  ProjectId,
  ProjectScript,
  ScopedThreadRef,
} from "@cp/contracts";

import { scopedThreadKey } from "@cp/client-runtime/environment";

import type { ComposerImageAttachment } from "~/composerDraftStore";
import { useSharedBrowserEnvironment } from "~/browser/sharedBrowser/mode";
import { isPreviewSupportedInRuntime } from "~/previewStateStore";

import { PreviewPanelShell, type PreviewPanelMode } from "./PreviewPanelShell";
import { PreviewView } from "./PreviewView";
import { SharedBrowserStatus } from "./SharedBrowserStatus";
import { SharedBrowserView } from "./SharedBrowserView";

interface Props {
  mode: PreviewPanelMode;
  threadRef: ScopedThreadRef;
  tabId?: string | null;
  configuredUrls?: ReadonlyArray<string> | undefined;
  visible: boolean;
  onSendAnnotation?: (
    annotation: PreviewAnnotationPayload,
    image: ComposerImageAttachment | null,
  ) => void;
  projectId?: ProjectId | null | undefined;
  onRunScript?: ((script: ProjectScript) => void) | undefined;
}

export function PreviewPanel({
  mode,
  threadRef,
  tabId,
  configuredUrls,
  visible,
  onSendAnnotation,
  projectId,
  onRunScript,
}: Props) {
  const { mode: browserMode, machine } = useSharedBrowserEnvironment(threadRef.environmentId);
  if (!isPreviewSupportedInRuntime()) {
    return (
      <PreviewPanelShell mode={mode}>
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 p-8 text-center">
          <p className="max-w-sm text-sm text-muted-foreground">
            Preview is only available in the Control Plane desktop app.
          </p>
        </div>
      </PreviewPanelShell>
    );
  }

  if (browserMode === "shared") {
    return (
      <PreviewPanelShell mode={mode}>
        <SharedBrowserView
          key={scopedThreadKey(threadRef)}
          threadRef={threadRef}
          machine={machine}
          {...(tabId !== undefined ? { tabId } : {})}
          configuredUrls={configuredUrls}
          visible={visible}
          projectId={projectId}
          onRunScript={onRunScript}
        />
      </PreviewPanelShell>
    );
  }

  if (browserMode === "unknown") {
    return (
      <PreviewPanelShell mode={mode}>
        <SharedBrowserStatus heading={`Connecting to ${machine}`} busy />
      </PreviewPanelShell>
    );
  }

  return (
    <PreviewPanelShell mode={mode}>
      {browserMode === "update" ? (
        <p className="shrink-0 border-b border-border/60 px-3 py-1.5 text-xs text-muted-foreground">
          Update Control Plane on {machine} to share its browser. Until then this computer shows its
          own copy.
        </p>
      ) : null}
      <PreviewView
        threadRef={threadRef}
        {...(tabId !== undefined ? { tabId } : {})}
        configuredUrls={configuredUrls}
        visible={visible}
        {...(onSendAnnotation ? { onSendAnnotation } : {})}
        projectId={projectId}
        onRunScript={onRunScript}
      />
    </PreviewPanelShell>
  );
}
