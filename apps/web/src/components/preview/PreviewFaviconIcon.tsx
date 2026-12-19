import type { ScopedThreadRef } from "@t3tools/contracts";
import { type ReactNode, useState } from "react";

import { useFaviconForThreadUrl } from "~/browserFaviconStore";
import { cn } from "~/lib/utils";

export function FaviconImage(props: {
  sources: ReadonlyArray<string | null | undefined>;
  fallback: ReactNode;
  className?: string | undefined;
}) {
  const sources = props.sources.filter((source): source is string => Boolean(source));
  return (
    <FaviconImageAttempt
      key={sources.join("\0")}
      sources={sources}
      fallback={props.fallback}
      className={props.className}
    />
  );
}

function FaviconImageAttempt(props: {
  sources: ReadonlyArray<string>;
  fallback: ReactNode;
  className?: string | undefined;
}) {
  const [failed, setFailed] = useState<ReadonlySet<string>>(() => new Set());
  const source = props.sources.find((candidate) => !failed.has(candidate));
  if (!source) return props.fallback;
  return (
    <img
      src={source}
      alt=""
      aria-hidden="true"
      draggable={false}
      // A hairline that follows the icon's own shape, so a white favicon
      // (GitHub's) still shows on a light background. Not needed in dark mode.
      className={cn(
        "[filter:drop-shadow(0_0_0.5px_rgb(0_0_0/0.45))] dark:[filter:none]",
        props.className,
      )}
      onError={() => setFailed((current) => new Set(current).add(source))}
    />
  );
}

/** Stand-in for a site without a saved favicon: its first letter. */
export function FaviconLetter(props: { label: string; className?: string | undefined }) {
  const letter =
    props.label
      .replace(/^www\./i, "")
      .trim()
      .charAt(0)
      .toUpperCase() || "?";
  return (
    <span
      aria-hidden="true"
      className={cn(
        "flex size-4 shrink-0 items-center justify-center rounded-[4px] bg-muted text-[10px] font-semibold leading-none text-muted-foreground",
        props.className,
      )}
    >
      {letter}
    </span>
  );
}

export function PreviewFaviconIcon(props: {
  threadRef: ScopedThreadRef;
  url: string;
  /** Text whose first letter stands in when the site has no saved favicon. */
  label: string;
  /** Replaces the letter when a letter would not mean anything (a bare address). */
  fallback?: ReactNode;
  className?: string | undefined;
}) {
  const source = useFaviconForThreadUrl(props.threadRef, props.url);
  return (
    <FaviconImage
      sources={[source]}
      fallback={props.fallback ?? <FaviconLetter label={props.label} className={props.className} />}
      className={cn("size-4 shrink-0 rounded-[4px] object-contain", props.className)}
    />
  );
}
