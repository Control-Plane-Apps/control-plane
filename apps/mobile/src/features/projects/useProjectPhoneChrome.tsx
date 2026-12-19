import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type {
  NativeStackHeaderItem,
  NativeStackHeaderItemButton,
} from "@react-navigation/native-stack";
import { assistantThreadRole, type ThreadId } from "@t3tools/contracts";
import { useCallback, useMemo, useState, type ReactNode } from "react";

import { AppText } from "../../components/AppText";
import { GlassRoundButton } from "../../components/PhoneHeader";
import { isIPhone } from "../../lib/isIPhone";
import { useEnvironmentServerConfig } from "../../state/entities";
import { sentNeedsYouKey, useMobileStatusOverview } from "../assistant/useMobileNeedsYou";
import { DecisionDeck } from "../assistant/MakeDecisions";
import { useNeedsYouActions, useSentNeedsYouKeys } from "../assistant/useNeedsYouActions";
import { useAdaptiveWorkspaceLayout } from "../layout/AdaptiveWorkspaceLayout";
import { withNativeGlassHeaderItem } from "../layout/native-glass-header-items";
import { phoneMenuHeaderItem } from "../layout/phone-menu-header-item";
import { ProjectSideMenu } from "./ProjectSideMenu";
import { useProjectActions } from "./useProjectActions";
import { summaryButtonLabel } from "./projectManagers.logic";
import { pendingDecisionCount, projectDecisions } from "./projectPhoneChrome.logic";

// Fork-owned. A Project coordinator's iPhone chrome (boards Phone-Coordinator,
// Phone-Coordinator-Menu, Clean-Phone-1 to 4): the menu button on the left
// opens the Project menu, and the circular Summary button on the right carries
// the pending decision count when decisions are waiting.
// Null on iPad, for the cross-Project Assistant and for every other thread.

export interface ProjectPhoneChrome {
  readonly iosLeftItems: ReadonlyArray<NativeStackHeaderItem>;
  readonly iosRightItems: ReadonlyArray<NativeStackHeaderItem>;
  /** The Project menu drawer, mounted once by the thread screen. */
  readonly menu: ReactNode;
  readonly deck: ReactNode;
}

function ProjectSummaryCountButton(props: {
  readonly count: number;
  readonly label: string;
  readonly onPress: () => void;
}) {
  return (
    <GlassRoundButton label={props.label} onPress={props.onPress}>
      <AppText
        numberOfLines={1}
        adjustsFontSizeToFit
        minimumFontScale={0.75}
        className="px-1 text-center font-t3-semibold text-[17px] leading-[20px] tabular-nums text-foreground"
      >
        {props.count}
      </AppText>
    </GlassRoundButton>
  );
}

export function useProjectPhoneChrome(input: {
  readonly project: EnvironmentProject | null;
  readonly threadId: ThreadId | null;
  /** Opens the Project's Summary (its Status board). */
  readonly decisionsOpen: boolean;
  readonly closeDecisions: () => void;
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
  const closeMenu = useCallback(() => setMenuOpen(false), []);
  const serverConfig = useEnvironmentServerConfig(active ? project.environmentId : null);
  const onOpenSummary =
    serverConfig?.environment.capabilities.projectStatus === true ? input.onOpenSummary : undefined;
  const projectActions = useProjectActions();
  const actions = useNeedsYouActions();
  const overview = useMobileStatusOverview(active ? project.environmentId : null);
  const decisions = useMemo(
    () => (active ? projectDecisions(overview.decisions, project) : []),
    [active, overview.decisions, project],
  );
  const sent = useSentNeedsYouKeys();
  const summary = useMemo(() => {
    const count = pendingDecisionCount(decisions, sent, sentNeedsYouKey);
    return { count, accessibilityLabel: summaryButtonLabel(count) };
  }, [decisions, sent]);

  const title = project?.title ?? "";
  const header = useMemo(() => {
    const iosLeftItems: NativeStackHeaderItem[] = [
      phoneMenuHeaderItem({
        accessibilityLabel: `${title} menu and agents`,
        identifier: "project-menu",
        onPress: () => setMenuOpen(true),
      }),
    ];
    // When decisions wait, draw a true 44x44 circular GlassRoundButton rather
    // than a native text button, which UIKit stretches into a wide capsule.
    const iosRightItems: NativeStackHeaderItem[] =
      onOpenSummary === undefined
        ? []
        : summary.count > 0
          ? [
              {
                type: "custom",
                identifier: "project-summary-count",
                hidesSharedBackground: true,
                element: (
                  <ProjectSummaryCountButton
                    count={summary.count}
                    label={summary.accessibilityLabel}
                    onPress={onOpenSummary}
                  />
                ),
              },
            ]
          : [
              withNativeGlassHeaderItem<NativeStackHeaderItemButton>({
                type: "button",
                label: "",
                accessibilityLabel: summary.accessibilityLabel,
                icon: { type: "sfSymbol" as const, name: "checklist" },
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
