import type {
  ToolGroupSummaryKind,
  WorkEntryToolPresentation,
} from "@t3tools/client-runtime/work-log/presentation";
import {
  PHONE_CHAT_ROW_GLYPH_PEN,
  PHONE_CHAT_ROW_GLYPH_SIZE,
  glyphStrokeWidth,
} from "@t3tools/shared/chatGlyphs";

import type { AppGlyphName } from "../../components/AppSymbolGlyph";
import type { ThreadFeedActivity } from "../../lib/threadActivity";

/** A design glyph, or the Control Plane mark for cplane agent tools. */
export type WorkLogGlyph = AppGlyphName | "t3-code";

/** Phone chat rows draw an 18pt glyph with a 1.1pt pen, 8pt from the label. */
export const WORK_LOG_GLYPH_SIZE = PHONE_CHAT_ROW_GLYPH_SIZE;
export const WORK_LOG_GLYPH_STROKE = glyphStrokeWidth(
  PHONE_CHAT_ROW_GLYPH_SIZE,
  PHONE_CHAT_ROW_GLYPH_PEN,
);

/** Glyph for a shared tool presentation (`cp_thread_send`, preview, device). */
export function presentationGlyphName(icon: WorkEntryToolPresentation["icon"]): WorkLogGlyph {
  switch (icon) {
    case "agent-messages":
      return "agent-messages";
    case "message-circle":
      return "questions";
    case "browser":
      return "browser";
    case "device":
      return "phone";
    case "pull-request":
      return "pull-request";
    case "t3-code":
      return "t3-code";
  }
}

/** Glyph for a single work row (Icons board, "In a chat"). */
export function workRowGlyphName(icon: ThreadFeedActivity["icon"]): AppGlyphName {
  switch (icon) {
    case "agent":
      return "agent-messages";
    case "alert":
    case "warning":
      return "problem";
    case "browser":
      return "browser";
    case "check":
      return "done";
    case "command":
      return "commands";
    case "computer":
      return "computer";
    case "edit":
      return "edit";
    case "eye":
      return "read";
    case "globe":
      return "web";
    case "search":
      return "search";
    case "message":
      return "questions";
    // The design keeps the bolt for Fast Mode; every generic tool is Tools.
    case "hammer":
    case "wrench":
    case "zap":
      return "tools";
  }
}

/** Glyph for a group summary row ("Read 4 files", "Used 2 tools"). */
export function toolGroupSummaryGlyphName(kind: ToolGroupSummaryKind): AppGlyphName {
  switch (kind) {
    case "pull-request":
    case "open-pr":
    case "link-pr":
    case "unlink-pr":
    case "list-prs":
      return "pull-request";
    case "read":
      return "read";
    case "edit":
      return "edit";
    case "command":
      return "commands";
    case "device":
      return "phone";
    case "browser":
      return "browser";
    case "search":
      return "web";
    case "code-search":
      return "search";
    case "agent-tool":
      return "agent-messages";
    case "other":
    case "tone-tool":
    case "dynamic-tool":
    case "update":
    case "mixed":
      return "tools";
  }
}
