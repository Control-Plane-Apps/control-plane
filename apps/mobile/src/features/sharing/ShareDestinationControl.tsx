import { isPhoneTaskDestination } from "../../lib/phoneTaskDestination";
import { useNavigation } from "@react-navigation/native";
import { isGlobalAssistant } from "@t3tools/contracts";
import { useRef, useState } from "react";
import { Alert, Modal, Pressable, ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { AppText } from "../../components/AppText";
import { ProjectMark } from "../../components/ProjectMark";
import type { DraftComposerAttachment } from "../../lib/composerImages";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { useProjects } from "../../state/entities";
import { moveSharedImages } from "../../state/use-composer-drafts";

export function ShareDestinationControl({
  draftKey,
  attachments,
}: {
  readonly draftKey: string;
  readonly attachments: ReadonlyArray<DraftComposerAttachment>;
}) {
  const projects = useProjects();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const [visible, setVisible] = useState(false);
  const moving = useRef(false);
  const destinations = projects.filter(isPhoneTaskDestination);
  return (
    <>
      <Pressable
        accessibilityRole="button"
        onPress={() => setVisible(true)}
        className="mx-3 mb-1 self-start rounded-full bg-sheet-solid px-3 py-2"
      >
        <AppText className="text-xs text-foreground">Choose another Project</AppText>
      </Pressable>
      <Modal
        visible={visible}
        presentationStyle="pageSheet"
        animationType="slide"
        onRequestClose={() => setVisible(false)}
      >
        <View className="flex-1 bg-sheet-solid" style={{ paddingBottom: insets.bottom }}>
          <View className="flex-row items-center justify-between px-5 py-3">
            <AppText className="text-lg font-t3-bold text-foreground">Share to</AppText>
            <Pressable accessibilityRole="button" onPress={() => setVisible(false)} className="p-2">
              <AppText className="text-foreground">Done</AppText>
            </Pressable>
          </View>
          <ScrollView>
            {destinations.map((project) => {
              const threadId = project.assistant.coordinatorThreadId;
              const key = scopedThreadKey(project.environmentId, threadId);
              return (
                <Pressable
                  key={key}
                  accessibilityRole="button"
                  accessibilityState={{ selected: draftKey === key }}
                  className="flex-row items-center gap-3 px-5 py-3"
                  onPress={async () => {
                    if (moving.current) return;
                    if (key === draftKey) {
                      setVisible(false);
                      return;
                    }
                    moving.current = true;
                    try {
                      const ids = new Set(
                        attachments
                          .filter((a) => a.type === "image" && a.id.startsWith("share-"))
                          .map((a) => a.id),
                      );
                      await moveSharedImages(draftKey, key, ids);
                      setVisible(false);
                      navigation.navigate("Thread", {
                        environmentId: project.environmentId,
                        threadId,
                      });
                    } catch (error) {
                      Alert.alert(
                        "Could not move shared images",
                        error instanceof Error ? error.message : "Try again.",
                      );
                    } finally {
                      moving.current = false;
                    }
                  }}
                >
                  <ProjectMark
                    assistant={project.assistant}
                    projectId={project.id}
                    projectTitle={project.title}
                    mark={project.mark}
                    size={22}
                  />
                  <AppText className="text-foreground">
                    {isGlobalAssistant(project) ? "Assistant" : project.title}
                  </AppText>
                </Pressable>
              );
            })}
          </ScrollView>
        </View>
      </Modal>
    </>
  );
}
