import { useNeedsYouActions } from "../assistant/useNeedsYouActions";
import { useMobileStatusOverview } from "../assistant/useMobileNeedsYou";
import { projectDecisions } from "./projectPhoneChrome.logic";
import type { EnvironmentProject } from "@cp/client-runtime/state/shell";
import type { NativeStackHeaderItem } from "@react-navigation/native-stack";
import { assistantThreadRole, type ThreadId } from "@cp/contracts";
import { useCallback, useMemo, useState, type ReactNode } from "react";

import { isIPhone } from "../../lib/isIPhone";
import { DecisionDeck } from "../assistant/MakeDecisions";
import { useAdaptiveWorkspaceLayout } from "../layout/AdaptiveWorkspaceLayout";
import { phoneMenuHeaderItem } from "../layout/phone-menu-header-item";
import { ProjectSideMenu } from "./ProjectSideMenu";
import { useProjectActions } from "./useProjectActions";

export interface ProjectPhoneChrome {
  readonly iosLeftItems: ReadonlyArray<NativeStackHeaderItem>;
  readonly iosRightItems: ReadonlyArray<NativeStackHeaderItem>;
  /** The Project menu drawer, mounted once by the thread screen. */
  readonly menu: ReactNode;
  readonly deck: ReactNode;
}

export function useProjectPhoneChrome(input: {
  readonly project: EnvironmentProject | null;
  readonly threadId: ThreadId | null;
  readonly decisionsOpen: boolean;
  readonly closeDecisions: () => void;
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
  const closeMenu = useCallback(() => setMenuOpen(false), []);
  const projectActions = useProjectActions();
  const actions = useNeedsYouActions();
  const overview = useMobileStatusOverview(
    active && input.decisionsOpen ? project.environmentId : null,
  );
  const decisions = useMemo(
    () => (active ? projectDecisions(overview.decisions, project) : []),
    [active, overview.decisions, project],
  );
  const title = project?.title ?? "";
  const header = useMemo(() => {
    const iosLeftItems: NativeStackHeaderItem[] = [
      phoneMenuHeaderItem({
        accessibilityLabel: `${title} menu and agents`,
        identifier: "project-menu",
        onPress: () => setMenuOpen(true),
      }),
    ];
    const iosRightItems: NativeStackHeaderItem[] = [];
    return { iosLeftItems, iosRightItems };
  }, [title]);

  if (!active) return null;
  return {
    iosLeftItems: header.iosLeftItems,
    iosRightItems: header.iosRightItems,
    deck: input.decisionsOpen ? (
      <DecisionDeck
        projectChat
        items={decisions}
        actions={actions}
        onClose={input.closeDecisions}
      />
    ) : null,
    menu: (
      <ProjectSideMenu
        project={project}
        open={menuOpen}
        onClose={closeMenu}
        onNewThread={() => projectActions.newAgent(project)}
      />
    ),
  };
}
