import type { EnvironmentProject } from "@cp/client-runtime/state/shell";
import type { NativeStackHeaderItem } from "@react-navigation/native-stack";
import { assistantThreadRole, type ThreadId } from "@cp/contracts";
import { useCallback, useMemo, useState, type ReactNode } from "react";

import { isIPhone } from "../../lib/isIPhone";

import { useAdaptiveWorkspaceLayout } from "../layout/AdaptiveWorkspaceLayout";
import { phoneMenuHeaderItem } from "../layout/phone-menu-header-item";
import { ProjectSideMenu } from "./ProjectSideMenu";
import { useProjectActions } from "./useProjectActions";

export interface ProjectPhoneChrome {
  readonly iosLeftItems: ReadonlyArray<NativeStackHeaderItem>;
  /** The Project menu drawer, mounted once by the thread screen. */
  readonly menu: ReactNode;
}

export function useProjectPhoneChrome(input: {
  readonly project: EnvironmentProject | null;
  readonly threadId: ThreadId | null;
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
  const title = project?.title ?? "";
  const header = useMemo(() => {
    const iosLeftItems: NativeStackHeaderItem[] = [
      phoneMenuHeaderItem({
        accessibilityLabel: `${title} menu and agents`,
        identifier: "project-menu",
        onPress: () => setMenuOpen(true),
      }),
    ];
    return { iosLeftItems };
  }, [title]);

  if (!active) return null;
  return {
    iosLeftItems: header.iosLeftItems,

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
