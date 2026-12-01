import { SymbolView } from "./AppSymbol";
import { ProjectMark } from "./ProjectMark";
import { AppText } from "./AppText";
import { LucideProjectIcon } from "./LucideProjectIcon";
import { Image } from "expo-image";
import { useLayoutEffect, useMemo, useState } from "react";
import { View } from "react-native";
import {
  isGlobalAssistant,
  type EnvironmentId,
  type ProjectIconOverride,
  type ProjectSource,
} from "@t3tools/contracts";
import {
  getProjectFaviconCacheKey,
  getProjectFaviconResourceKey,
  isProjectFaviconFallbackUrl,
} from "@t3tools/shared/projectFavicon";
import { useAtomValue } from "@effect/atom-react";
import { Atom } from "effect/unstable/reactivity";
import { projectFaviconUrlAtom } from "../state/assets";
import {
  countGlyphs,
  projectIconColorClassNames,
  resolveProjectIconGlyph,
  type ProjectIconGlyph,
} from "../lib/projectIcon";

import {
  beginProjectFaviconRequest,
  createProjectFaviconRequest,
  hasLoadedProjectFavicon,
  markProjectFaviconFailed,
  markProjectFaviconLoaded,
} from "./projectFaviconCache";

const EMPTY_FAVICON_URL = Atom.make<string | null>(null);

/* ─── Component ──────────────────────────────────────────────────────── */
export function ProjectFavicon(props: {
  readonly environmentId: EnvironmentId;
  readonly open?: boolean;
  readonly size?: number;
  readonly projectTitle: string;
  readonly projectId: string;
  readonly assistant?: ProjectSource["assistant"];
  readonly mark?: string | null | undefined;
  readonly workspaceRoot?: string | null;
  readonly faviconPath?: string | null;
  readonly projectIcon?: ProjectIconOverride | null;
  /** Tint of the folder fallback, so a row can match its title's color. */
  readonly folderTintClassName?: string;
  /** What shows without an icon or favicon: a folder, or the project mark. */
  readonly fallback?: "folder" | "letter";
}) {
  const size = props.size ?? 30;
  const glyph = resolveProjectIconGlyph(props.projectIcon, props.projectTitle);
  const useMark =
    isGlobalAssistant(props) ||
    Boolean(props.mark) ||
    (glyph === null && !props.faviconPath && props.fallback !== "folder");
  const faviconUrl = useAtomValue(
    props.workspaceRoot == null || glyph !== null || useMark
      ? EMPTY_FAVICON_URL
      : projectFaviconUrlAtom({
          environmentId: props.environmentId,
          cwd: props.workspaceRoot,
          faviconPath: props.faviconPath,
        }),
  );
  const renderableFaviconUrl = isProjectFaviconFallbackUrl(faviconUrl) ? null : faviconUrl;
  // Inline images are self-contained; remote URLs key on their revision so signed-token
  // rotation reuses the disk cache while a changed icon starts from the loading state.
  const cacheKey =
    renderableFaviconUrl && props.workspaceRoot
      ? renderableFaviconUrl.startsWith("data:")
        ? getProjectFaviconResourceKey(props.environmentId, props.workspaceRoot, props.faviconPath)
        : getProjectFaviconCacheKey(props.environmentId, props.workspaceRoot, renderableFaviconUrl)
      : null;

  if (useMark) {
    return (
      <ProjectMark
        assistant={props.assistant}
        projectTitle={props.projectTitle}
        projectId={props.projectId}
        mark={props.mark}
        size={size}
      />
    );
  }

  if (glyph !== null) {
    return <ProjectIconGlyphView glyph={glyph} size={size} />;
  }

  return (
    <ProjectFaviconImage
      key={cacheKey}
      cacheKey={cacheKey}
      faviconUrl={renderableFaviconUrl}
      folderTintClassName={props.folderTintClassName}
      fallback={props.fallback ?? "letter"}
      open={props.open}
      projectId={props.projectId}
      projectTitle={props.projectTitle}
      size={size}
    />
  );
}

function ProjectIconGlyphView(props: { readonly glyph: ProjectIconGlyph; readonly size: number }) {
  const { glyph, size } = props;
  if (glyph.kind === "lucide") {
    return (
      <View style={{ width: size, height: size, alignItems: "center", justifyContent: "center" }}>
        <LucideProjectIcon nodes={glyph.nodes} color={glyph.color} size={size} />
      </View>
    );
  }
  if (glyph.kind === "image") {
    return (
      <Image
        source={{ uri: glyph.dataUrl }}
        cachePolicy="memory"
        style={{ width: size, height: size, borderRadius: size * 0.25 }}
        contentFit="cover"
      />
    );
  }
  if (glyph.kind === "emoji") {
    return (
      <View style={{ width: size, height: size, alignItems: "center", justifyContent: "center" }}>
        <AppText
          allowFontScaling={false}
          style={{
            fontSize: size * 0.8,
            lineHeight: size,
            textAlign: "center",
            includeFontPadding: false,
          }}
        >
          {glyph.emoji}
        </AppText>
      </View>
    );
  }

  const colors = projectIconColorClassNames(glyph.color);
  return (
    <View
      className={colors.background}
      style={{
        width: size,
        height: size,
        borderRadius: size * 0.25,
        alignItems: "center",
        justifyContent: "center",
      }}
    >
      <AppText
        allowFontScaling={false}
        numberOfLines={1}
        className={`font-mono ${colors.text}`}
        style={{
          fontWeight: "700",
          fontSize: size * (countGlyphs(glyph.text) === 1 ? 0.6 : 0.515625),
          lineHeight: size,
          textAlign: "center",
          includeFontPadding: false,
        }}
      >
        {glyph.text}
      </AppText>
    </View>
  );
}

function ProjectFaviconImage(props: {
  readonly cacheKey: string | null;
  readonly faviconUrl: string | null;
  readonly folderTintClassName?: string | undefined;
  readonly fallback: "folder" | "letter";
  readonly open?: boolean;
  readonly projectTitle: string;
  readonly projectId: string;
  readonly size: number;
}) {
  const faviconRequest = useMemo(
    () => createProjectFaviconRequest(props.cacheKey, props.faviconUrl),
    [props.cacheKey, props.faviconUrl],
  );
  const [activeFaviconRequest, setActiveFaviconRequest] = useState<typeof faviconRequest>(null);
  useLayoutEffect(() => {
    if (faviconRequest === null) return;

    const endRequest = beginProjectFaviconRequest(faviconRequest);
    setActiveFaviconRequest(faviconRequest);
    return endRequest;
  }, [faviconRequest]);

  const [status, setStatus] = useState<"loading" | "loaded" | "error">(() =>
    props.faviconUrl?.startsWith("data:") || hasLoadedProjectFavicon(props.cacheKey)
      ? "loaded"
      : "loading",
  );

  const requestIsActive = faviconRequest !== null && activeFaviconRequest === faviconRequest;
  const showImage = requestIsActive && status === "loaded";

  return (
    <View
      style={{
        width: props.size,
        height: props.size,
        alignItems: "center",
        justifyContent: "center",
      }}
    >
      {!showImage && props.fallback === "letter" ? (
        <ProjectMark
          projectId={props.projectId}
          projectTitle={props.projectTitle}
          size={props.size}
        />
      ) : !showImage ? (
        <SymbolView
          name={{ ios: "folder", android: props.open ? "folder_open" : "folder" }}
          size={props.size}
          tintColorClassName={props.folderTintClassName ?? "accent-icon-subtle"}
          type="monochrome"
        />
      ) : null}

      {/* Favicon image (hidden until loaded) */}
      {requestIsActive ? (
        <Image
          key={faviconRequest.faviconUrl}
          source={
            faviconRequest.faviconUrl.startsWith("data:")
              ? { uri: faviconRequest.faviconUrl }
              : { uri: faviconRequest.faviconUrl, cacheKey: faviconRequest.cacheKey }
          }
          cachePolicy={faviconRequest.faviconUrl.startsWith("data:") ? "memory" : "memory-disk"}
          recyclingKey={faviconRequest.cacheKey}
          accessibilityLabel={`${props.projectTitle} favicon`}
          style={{
            width: props.size,
            height: props.size,
            borderRadius: props.size * 0.16,
            ...(showImage ? {} : { position: "absolute" as const, opacity: 0 }),
          }}
          contentFit="contain"
          onLoad={() => {
            if (!markProjectFaviconLoaded(faviconRequest)) return;
            setStatus("loaded");
          }}
          onError={() => {
            if (!markProjectFaviconFailed(faviconRequest)) return;
            setStatus("error");
          }}
        />
      ) : null}
    </View>
  );
}
