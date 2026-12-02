import { useMobileStatusOverview } from "./useMobileNeedsYou";
import type { StaticScreenProps } from "@react-navigation/native";
import { EnvironmentId } from "@t3tools/contracts";
import { ScrollView } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AssistantBoardSections } from "./AssistantBoardSections";
import { useNeedsYouActions } from "./useNeedsYouActions";

// Fork-owned. Every open Status question across the Assistant's Projects:
// "See all" and the Needs-you pill open it.

export type AssistantNeedsYouRouteParams = {
  readonly environmentId: string;
};

export function AssistantNeedsYouRouteScreen({
  route,
}: StaticScreenProps<AssistantNeedsYouRouteParams>) {
  const insets = useSafeAreaInsets();
  const environmentId = EnvironmentId.make(route.params.environmentId);
  const overview = useMobileStatusOverview(environmentId);
  const actions = useNeedsYouActions();

  return (
    <ScrollView
      className="flex-1 bg-screen"
      contentInsetAdjustmentBehavior="automatic"
      contentContainerStyle={{
        paddingHorizontal: 16,
        paddingTop: 8,
        paddingBottom: Math.max(insets.bottom, 24),
      }}
    >
      <AssistantBoardSections overview={overview} actions={actions} homeId={environmentId} />
    </ScrollView>
  );
}
