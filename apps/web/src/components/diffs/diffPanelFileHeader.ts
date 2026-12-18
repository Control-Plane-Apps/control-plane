import type { FileDiffMetadata } from "@pierre/diffs";

/** Total added and removed lines across a file's hunks, as the viewer would count them. */
export function countFileDiffLines(fileDiff: FileDiffMetadata): {
  additions: number;
  deletions: number;
} {
  let additions = 0;
  let deletions = 0;
  for (const hunk of fileDiff.hunks) {
    additions += hunk.additionLines;
    deletions += hunk.deletionLines;
  }
  return { additions, deletions };
}

/** Row geometry for the diff panel at 100% text scale (CSS uses the rem equivalents). The viewer virtualizes by it. */
export const DIFF_PANEL_ITEM_METRICS = {
  lineHeight: 24,
  diffHeaderHeight: 42,
} as const;

/**
 * Diff panel chrome inside the viewer's shadow root: a plain monospaced file row with a hairline
 * above it and the panel's own counts and chevron on the right, full-width row tints, a muted
 * line number column and a centered +/- sign column. The panel renders its own counts in the
 * metadata slot, so the viewer's are hidden.
 */
export const DIFF_PANEL_FILE_HEADER_CSS = `
[data-diffs-header] {
  min-height: ${DIFF_PANEL_ITEM_METRICS.diffHeaderHeight / 16}rem !important;
  padding-block: 0 !important;
  padding-inline: 20px 16px !important;
  border-top: 1px solid var(--border) !important;
  font-family: var(--font-mono) !important;
  font-size: 12.5px !important;
  letter-spacing: 0;
}

[data-diffs-header]:hover {
  box-shadow: none;
}

[data-diffs-header] [data-header-content] {
  gap: 4px;
}

[data-diffs-header] [data-metadata] {
  gap: 8px;
}

[data-diffs-header] [data-change-icon],
[data-diffs-header] [data-additions-count],
[data-diffs-header] [data-deletions-count] {
  display: none !important;
}

[data-title] {
  font-family: var(--font-mono) !important;
  color: var(--code-foreground) !important;
}

[data-title]:hover {
  color: var(--code-foreground) !important;
}

[data-diffs-header]:not(:hover, :focus-within) slot[name="header-filename-suffix"]::slotted(*) {
  opacity: 0;
}

[data-diff],
[data-file] {
  --diffs-gap-style: none;
  --diffs-line-height: ${DIFF_PANEL_ITEM_METRICS.lineHeight / 16}rem;

  --diffs-bg-addition-override: var(--diff-addition-bg);
  --diffs-bg-addition-number-override: var(--diffs-bg-addition-override);
  --diffs-bg-deletion-override: var(--diff-deletion-bg);
  --diffs-bg-deletion-number-override: var(--diffs-bg-deletion-override);
}

[data-column-number] {
  min-width: 46px;
  box-sizing: border-box;
  padding-inline: 12px 0 !important;
  text-align: right;
  color: var(--muted-foreground) !important;
}

[data-indicators="classic"] [data-line] {
  padding-inline-start: 26px !important;
}

[data-indicators="classic"] :is([data-line], [data-no-newline])::before {
  width: 26px !important;
  text-align: center;
}

[data-indicators="classic"] [data-line-type="change-addition"]:is([data-line], [data-no-newline])::before {
  color: var(--diff-addition-text);
}

[data-indicators="classic"] [data-line-type="change-deletion"]:is([data-line], [data-no-newline])::before {
  color: var(--diff-deletion-text);
}
`;
