import { CHAT_GLYPH_PATHS, type ChatGlyphName } from "@t3tools/shared/chatGlyphs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vite-plus/test";

import * as icons from "./icons";
import type { LucideIcon } from "./icons";

// The web export that draws each design glyph. Every name in the shared map
// must have one, and it must draw the shared path.
const WEB_GLYPHS: Record<ChatGlyphName, LucideIcon> = {
  "agent-messages": icons.AgentMessagesIcon,
  questions: icons.QuestionsIcon,
  read: icons.ReadIcon,
  edit: icons.EditIcon,
  commands: icons.CommandsIcon,
  search: icons.SearchIcon,
  web: icons.WebIcon,
  browser: icons.BrowserIcon,
  tools: icons.ToolsIcon,
  "fast-mode": icons.FastModeIcon,
  "pull-request": icons.PullRequestIcon,
  phone: icons.PhoneIcon,
  computer: icons.ComputerIcon,
  "picked-element": icons.PickedElementIcon,
  annotation: icons.AnnotationIcon,
  problem: icons.ProblemIcon,
  schedule: icons.ScheduleIcon,
  copy: icons.CopyIcon,
  reply: icons.ReplyIcon,
  undo: icons.UndoIcon,
  "provider-switched": icons.ProviderSwitchedIcon,
  compacted: icons.CompactedIcon,
  download: icons.DownloadIcon,
  file: icons.FileIcon,
  diff: icons.DiffIcon,
  status: icons.StatusIcon,
  tasks: icons.TasksIcon,
  memory: icons.MemoryIcon,
  settings: icons.SettingsIcon,
  add: icons.AddIcon,
  send: icons.ComposerSendIcon,
  done: icons.DoneIcon,
  close: icons.CloseIcon,
  refresh: icons.RefreshIcon,
  "side-panel": icons.SidePanelIcon,
  "composer-options": icons.ComposerOptionsIcon,
};

// outline() joins parts with a space; the design writes some joins without one.
const normalise = (d: string) =>
  d
    .replace(/\s+/g, " ")
    .replace(/ ?([MmZz]) ?/g, "$1")
    .trim();

function renderedPath(Glyph: LucideIcon): string {
  const html = renderToStaticMarkup(createElement(Glyph));
  const match = /<path[^>]* d="([^"]+)"/.exec(html);
  if (!match?.[1]) throw new Error("glyph rendered no path");
  return match[1];
}

describe("web design glyphs", () => {
  it.each(Object.entries(WEB_GLYPHS))("%s draws the shared path", (name, Glyph) => {
    expect(normalise(renderedPath(Glyph))).toBe(normalise(CHAT_GLYPH_PATHS[name as ChatGlyphName]));
  });

  it("keeps a 1.3px pen at any size", () => {
    const html = renderToStaticMarkup(createElement(icons.ToolsIcon, { className: "size-4" }));
    expect(html).toContain('stroke-width="1.3"');
    expect(html).toContain('vector-effect="non-scaling-stroke"');
  });
});
