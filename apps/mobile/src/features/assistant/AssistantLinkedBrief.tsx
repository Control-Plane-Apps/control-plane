import { projectSourceLabel } from "@t3tools/contracts";
import type { ReactNode } from "react";
import { Pressable, View } from "react-native";

import { AppText } from "../../components/AppText";
import { ProjectFavicon } from "../../components/ProjectFavicon";
import { useProjects, useThreadShells } from "../../state/entities";
import type { AssistantFeedTimeline } from "../projects/useAssistantThreadView";

/** Enhance a brief's linked list only when every link resolves to a known project thread. */
export function AssistantLinkedBrief(props: {
  readonly text: string;
  readonly timeline: AssistantFeedTimeline;
  readonly children: ReactNode;
}) {
  const threads = useThreadShells();
  const projects = useProjects();
  const paragraphs = props.text.trim().split(/\n\s*\n/);
  const [intro, list, ...closing] = paragraphs;
  if (!intro || !list || [intro, ...closing].some((part) => /[\n`*_[\]<>#]/.test(part))) {
    return props.children;
  }
  if (new Set(closing).size !== closing.length) return props.children;
  const rows = [];
  const seen = new Set<string>();
  for (const line of list.split("\n")) {
    const match = /^[-*] \[([^\]]+)\]\(([^)]+)\)(?: (.*))?$/.exec(line);
    if (!match || seen.has(line)) return props.children;
    seen.add(line);
    const [, label, url, text] = match;
    if (!label || !url || (text && /[`*_[\]<>]/.test(text))) return props.children;
    const environment = props.timeline.project.environmentId;
    const base = `/threads/${encodeURIComponent(environment)}/`;
    const path = url.replace(/^t3code(?:-dev|-preview)?:\/\//, "/");
    if (!path.startsWith(base)) return props.children;
    const target = threads.find(
      (thread) =>
        thread.environmentId === environment && base + encodeURIComponent(thread.id) === path,
    );
    const project =
      target &&
      projects.find(
        (candidate) => candidate.id === target.projectId && candidate.environmentId === environment,
      );
    if (!target || !project) return props.children;
    rows.push({ key: line, label, text, target, project });
  }
  return (
    <View className="gap-3.5">
      <AppText selectable className="text-base">
        {intro}
      </AppText>
      <View className="gap-3">
        {rows.map(({ key, label, text, target, project }) => (
          <Pressable
            key={key}
            accessibilityRole="link"
            accessibilityLabel={`${label} ${text ?? ""}`}
            accessibilityHint={`Opens ${target.title} in ${projectSourceLabel(project)}`}
            onPress={() => props.timeline.onOpenThread(target.id)}
            className="flex-row items-start gap-2.5"
          >
            <View className="pt-0.5">
              <ProjectFavicon
                environmentId={project.environmentId}
                faviconPath={project.faviconPath}
                projectId={project.id}
                projectIcon={project.projectIcon}
                projectTitle={project.title}
                assistant={project.assistant}
                mark={project.mark}
                size={22}
                workspaceRoot={project.workspaceRoot}
              />
            </View>
            <AppText className="flex-1 text-base">
              <AppText className="font-t3-bold">{label}</AppText>
              {text ? ` ${text}` : ""}
            </AppText>
          </Pressable>
        ))}
      </View>
      {closing.map((part) => (
        <AppText key={part} selectable className="text-base">
          {part}
        </AppText>
      ))}
    </View>
  );
}
