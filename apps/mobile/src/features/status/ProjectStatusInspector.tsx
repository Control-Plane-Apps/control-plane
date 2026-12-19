import { useNavigation } from "@react-navigation/native";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import {
  summaryPageBackLabel,
  summaryPageParent,
  type SummaryPage,
} from "@t3tools/client-runtime/state/projectSummary";
import { useState } from "react";
import { View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { ProjectSummaryPhone } from "./ProjectSummaryPhone";
import { prepareStatusReply } from "./ProjectStatusRouteScreen";
import { ProjectStatusRefreshButton } from "./StatusRefreshButton";
import { FloatingHeader, HeaderCircleButton } from "./statusUi";

// Fork-owned. Summary beside the coordinator thread on iPad. Reply lands in
// the composer next to it, so the pane stays open.

export function ProjectStatusInspector(props: {
  readonly project: EnvironmentProject;
  readonly headerInset: number;
  readonly onClose: () => void;
}) {
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const { project } = props;
  const [page, setPage] = useState<SummaryPage | null>(null);
  return (
    <View
      className="flex-1 border-l border-border bg-screen"
      style={{ paddingTop: Math.max(props.headerInset, insets.top) }}
    >
      <FloatingHeader
        left={
          page === null ? (
            <HeaderCircleButton label="Close Summary" glyph="close" onPress={props.onClose} />
          ) : (
            <HeaderCircleButton
              label={`Back to ${summaryPageBackLabel(page)}`}
              icon="chevron.left"
              onPress={() => setPage(summaryPageParent(page))}
            />
          )
        }
        title={page === null ? "Summary" : ""}
        right={<ProjectStatusRefreshButton project={project} variant="circle" />}
      />
      <ProjectSummaryPhone
        project={project}
        page={page}
        onOpen={setPage}
        onReply={(tag, draft) => void prepareStatusReply(project, tag, draft)}
        onOpenThread={(threadId) =>
          navigation.navigate("Thread", {
            environmentId: String(project.environmentId),
            threadId: String(threadId),
          })
        }
      />
    </View>
  );
}
