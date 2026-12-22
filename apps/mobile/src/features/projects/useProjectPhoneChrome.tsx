import { StatusToggle } from "../status/PhoneStatusIcons";
import { phoneBoard, phoneHeaderTarget } from "../status/phoneStatus.logic";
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
  readonly iosRightItems: ReadonlyArray<NativeStackHeaderItem>;
  /** The Project menu drawer, mounted once by the thread screen. */
  readonly menu: ReactNode;
}

export function useProjectPhoneChrome(input: {
  readonly project: EnvironmentProject | null;
  readonly threadId: ThreadId | null;
  readonly openStatus: (
    target: import("@cp/client-runtime/state/projectSummary").StatusCardTarget,
  ) => void;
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
  const statuses = project?.assistant?.statuses;
  const { openStatus } = input;
  const title = project?.title ?? "";
  const header = useMemo(() => {
    const iosLeftItems: NativeStackHeaderItem[] = [
      phoneMenuHeaderItem({
        accessibilityLabel: `${title} menu and agents`,
        identifier: "project-menu",
        onPress: () => setMenuOpen(true),
      }),
    ];
    const lines = phoneBoard(statuses ?? []);
    const iosRightItems: NativeStackHeaderItem[] = [
      {
        type: "custom",
        identifier: "project-status",
        hidesSharedBackground: true,
        element: <StatusToggle lines={lines} toggle={() => openStatus(phoneHeaderTarget(lines))} />,
      },
    ];
    return { iosLeftItems, iosRightItems };
  }, [title, statuses, openStatus]);

  if (!active) return null;
  return {
    iosLeftItems: header.iosLeftItems,
    iosRightItems: header.iosRightItems,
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
