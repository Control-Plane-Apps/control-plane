import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type {
  NativeStackHeaderItem,
  NativeStackHeaderItemButton,
} from "@react-navigation/native-stack";
import { summaryDecisionCountAcrossProjects } from "@t3tools/client-runtime/state/projectSummary";
import { assistantThreadRole, type ThreadId } from "@t3tools/contracts";
import { useMemo, useState, type ReactNode } from "react";

import { isIPhone } from "../../lib/isIPhone";
import { useEnvironmentServerConfig } from "../../state/entities";
import { useComposerDecisions } from "../assistant/MakeDecisions";
import { useMobileStatusOverview, type NeedsYouItem } from "../assistant/useMobileNeedsYou";
import { useNeedsYouActions } from "../assistant/useNeedsYouActions";
import { useAdaptiveWorkspaceLayout } from "../layout/AdaptiveWorkspaceLayout";
import { withNativeGlassHeaderItem } from "../layout/native-glass-header-items";
import { ProjectSideMenu } from "./ProjectSideMenu";
import { useProjectActions } from "./useProjectActions";
import { summaryButtonLabel } from "./projectManagers.logic";

// Fork-owned. A Project coordinator's iPhone chrome (boards Phone-Coordinator,
// Phone-Coordinator-Menu, Phone-Decide, Clean-Phone-1 to 4): the menu button
// on the left opens the Project menu, the Summary button on the right carries
// the count of decisions waiting, and Make decisions sits above the composer.
// Null on iPad, for the cross-Project Assistant and for every other thread.

const NO_DECISIONS: ReadonlyArray<NeedsYouItem> = [];

export interface ProjectPhoneChrome {
  readonly iosLeftItems: ReadonlyArray<NativeStackHeaderItem>;
  readonly iosRightItems: ReadonlyArray<NativeStackHeaderItem>;
  /** The Project menu drawer, mounted once by the thread screen. */
  readonly menu: ReactNode;
  /** Make decisions or its deck, drawn right above the composer. */
  readonly composerAccessory: ReactNode;
}

export function useProjectPhoneChrome(input: {
  readonly project: EnvironmentProject | null;
  readonly threadId: ThreadId | null;
  /** Opens the Project's Summary (its Status board). */
  readonly onOpenSummary: () => void;
}): ProjectPhoneChrome | null {
  const { project } = input;
  const { usesSplitView } = useAdaptiveWorkspaceLayout().layout;
  const active =
    isIPhone &&
    !usesSplitView &&
    project !== null &&
    project.assistant?.scope !== "global" &&
    assistantThreadRole(project, input.threadId) === "coordinator";
  const [menuOpen, setMenuOpen] = useState(false);
  const serverConfig = useEnvironmentServerConfig(active ? project.environmentId : null);
  const onOpenSummary =
    serverConfig?.environment.capabilities.projectStatus === true ? input.onOpenSummary : undefined;
  const projectActions = useProjectActions();
  // Every Project's open decisions, answered in place above the composer, each
  // by its own coordinator. The Summary badge counts the same queue.
  const overview = useMobileStatusOverview(active ? project.environmentId : null);
  const decisions = active ? overview.decisions : NO_DECISIONS;
  const summary = useMemo(() => {
    const count = active ? summaryDecisionCountAcrossProjects(overview.boards) : 0;
    return { count, accessibilityLabel: summaryButtonLabel(count) };
  }, [active, overview.boards]);
  const needsYouActions = useNeedsYouActions();
  const composerDecisions = useComposerDecisions(decisions, needsYouActions);

  const title = project?.title ?? "";
  const header = useMemo(() => {
    const iosLeftItems: NativeStackHeaderItem[] = [
      withNativeGlassHeaderItem<NativeStackHeaderItemButton>({
        type: "button",
        label: "",
        accessibilityLabel: `${title} menu and agents`,
        icon: { type: "sfSymbol", name: "line.3.horizontal" },
        identifier: "project-menu",
        onPress: () => setMenuOpen(true),
      }),
    ];
    const iosRightItems: NativeStackHeaderItem[] =
      onOpenSummary === undefined
        ? []
        : [
            withNativeGlassHeaderItem<NativeStackHeaderItemButton>({
              type: "button",
              label: summary.count > 0 ? String(summary.count) : "",
              accessibilityLabel: summary.accessibilityLabel,
              ...(summary.count > 0
                ? {}
                : { icon: { type: "sfSymbol" as const, name: "checklist" } }),
              identifier: "project-summary",
              width: 44,
              onPress: onOpenSummary,
            }),
          ];
    return { iosLeftItems, iosRightItems };
  }, [onOpenSummary, summary.accessibilityLabel, summary.count, title]);

  if (!active) return null;
  return {
    iosLeftItems: header.iosLeftItems,
    iosRightItems: header.iosRightItems,
    menu: (
      <ProjectSideMenu
        project={project}
        open={menuOpen}
        onClose={() => setMenuOpen(false)}
        onNewThread={() => projectActions.newAgent(project)}
      />
    ),
    composerAccessory: composerDecisions.deck ?? composerDecisions.button,
  };
}
