import { useNavigation } from "@react-navigation/native";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { symbol } from "../tasks/taskUi";
import { ProjectStatusPanel } from "./ProjectStatusPanel";
import { prepareStatusReply } from "./ProjectStatusRouteScreen";
import { ProjectStatusRefreshButton } from "./StatusRefreshButton";
import { FloatingHeader, HeaderCircleButton } from "./statusUi";

// Fork-owned. Status beside the coordinator thread on iPad. Reply lands in
// the composer next to it, so the pane stays open.

export function ProjectStatusInspector(props: {
  readonly project: EnvironmentProject;
  readonly headerInset: number;
  readonly onClose: () => void;
}) {
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const { project } = props;
  return (
    <View
      className="flex-1 border-l border-border bg-screen"
      style={{ paddingTop: Math.max(props.headerInset, insets.top) }}
    >
      <FloatingHeader
        left={
          <HeaderCircleButton
            label="Close Status"
            icon={symbol("xmark", "close")}
            onPress={props.onClose}
          />
        }
        title="Status"
        right={<ProjectStatusRefreshButton project={project} variant="circle" />}
      />
      <ProjectStatusPanel
        project={project}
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
