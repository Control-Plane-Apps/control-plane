// @effect-diagnostics nodeBuiltinImport:off
import * as NodePath from "node:path";

import { it as effectIt } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { describe, expect, it } from "vite-plus/test";

import {
  loadMemoryScope,
  MEMORY_LEGACY_BUDGET_BYTES,
  MEMORY_INDEX_BUDGET_BYTES,
  MEMORY_MATCHED_BUDGET_BYTES,
  MEMORY_PINNED_BUDGET_BYTES,
  parseFrontmatter,
  parseMemoryFile,
  projectMemoryDir,
  renderMemory,
} from "./projectMemory.ts";

const ROOT = NodePath.resolve("/work/memory-project");

/** An in-memory folder: relative path to text. */
function io(files: Record<string, string>) {
  return {
    readFile: (path: string) =>
      Effect.succeed(files[NodePath.relative(ROOT, path).replaceAll("\\", "/")] ?? ""),
    listFiles: (dir: string) => {
      const prefix = `${NodePath.relative(ROOT, dir).replaceAll("\\", "/")}/`;
      return Effect.succeed(
        Object.keys(files)
          .filter((path) => path.startsWith(prefix))
          .map((path) => path.slice(prefix.length)),
      );
    },
  };
}

const memoryFile = (fields: Record<string, string>, body: string) =>
  `---\n${Object.entries(fields)
    .map(([key, value]) => `${key}: ${value}`)
    .join("\n")}\n---\n${body}\n`;

describe("parseFrontmatter", () => {
  it("reads Claude Code auto-memory files and Ledger fields", () => {
    const { data, body } = parseFrontmatter(
      [
        "---",
        "name: browser-helium",
        "description: always use Helium # trailing comment",
        "metadata:",
        "  type: feedback",
        "supersedes:",
        "  - a-1",
        "  - 'a-2'",
        "keywords: [one, two]",
        "pinned: true",
        "---",
        "Body",
      ].join("\n"),
    );
    expect(data).toEqual({
      name: "browser-helium",
      description: "always use Helium",
      metadata: { type: "feedback" },
      supersedes: ["a-1", "a-2"],
      keywords: ["one", "two"],
      pinned: true,
    });
    expect(body).toBe("Body");
  });

  it("leaves a file without frontmatter as body", () => {
    expect(parseFrontmatter("# Title\ntext")).toEqual({ data: {}, body: "# Title\ntext" });
  });
});

describe("parseMemoryFile", () => {
  it("falls back to name, heading and file name, and defaults status to current", () => {
    const entry = parseMemoryFile({
      scope: "project",
      root: ROOT,
      relativePath: "memory/a/x.md",
      text: "# Heading title\nBody",
    });
    expect(entry).toMatchObject({
      id: "x",
      title: "Heading title",
      status: "current",
      path: NodePath.join(ROOT, "memory", "a", "x.md"),
    });
  });
});

describe("loadMemoryScope and renderMemory", () => {
  effectIt.effect("keeps archive and inbox out, and drops retired index lines", () =>
    Effect.gen(function* () {
      const scope = yield* loadMemoryScope(
        projectMemoryDir(ROOT),
        io({
          "MEMORY.md": "# Memory\n- [New](memory/new.md): new\n- [Old](memory/old.md): old\n",
          "memory/new.md": memoryFile({ id: "new", supersedes: "old" }, "NEW RULE"),
          "memory/old.md": memoryFile({ id: "old" }, "OLD RULE"),
          "memory/archive/gone.md": memoryFile({ id: "gone" }, "ARCHIVED RULE"),
          "memory/inbox/maybe.md": memoryFile({ id: "maybe" }, "PROPOSED RULE"),
        }),
      );
      expect(scope.entries.map((entry) => entry.id)).toEqual(["new", "old"]);
      const rendered = renderMemory({ scopes: [scope], task: "new rule" });
      expect(rendered.inline).toContain("NEW RULE");
      expect(rendered.inline).toContain("[New]");
      expect(rendered.inline).not.toContain("[Old]");
      expect(rendered.inline).not.toMatch(/OLD RULE|ARCHIVED RULE|PROPOSED RULE/);
      expect(rendered.stats.retiredIds).toEqual(["old"]);
    }),
  );

  effectIt.effect("reads the Hometrace split: status active, date, supersedes by file name", () =>
    Effect.gen(function* () {
      const scope = yield* loadMemoryScope(
        projectMemoryDir(ROOT),
        io({
          "MEMORY.md": [
            "# Memory",
            "# Index",
            "## Decisions",
            "- [Room scan steps](memory/decision/android-room-scan-3-step.md): three steps",
            "- [Room scan old](memory/decision/android-room-scan-4-step.md): four steps",
          ].join("\n"),
          "memory/decision/android-room-scan-3-step.md": [
            "---",
            'title: "Room scan steps"',
            "type: decision",
            "date: 2026-12-04",
            "supersedes: [android-room-scan-4-step]",
            "status: active",
            "---",
            "Android room scan uses THREE STEPS.",
          ].join("\n"),
          "memory/decision/android-room-scan-4-step.md": [
            "---",
            'title: "Room scan old"',
            "status: superseded",
            "superseded_by: android-room-scan-3-step",
            "---",
            "Android room scan uses FOUR STEPS.",
          ].join("\n"),
        }),
      );
      const rendered = renderMemory({ scopes: [scope], task: "Android room scan" });
      expect(rendered.inline).toContain("THREE STEPS");
      expect(rendered.inline).toContain('valid_from="2026-12-04"');
      expect(rendered.inline).not.toMatch(/FOUR STEPS|Room scan old/);
    }),
  );

  effectIt.effect("stays within the pinned and matched budgets and lists what did not fit", () =>
    Effect.gen(function* () {
      const files: Record<string, string> = {
        "MEMORY.md": Array.from(
          { length: 800 },
          (_, i) => `- [Topic ${i}](memory/t${i}.md): hook`,
        ).join("\n"),
      };
      for (let i = 0; i < 800; i += 1) {
        files[`memory/t${i}.md`] = memoryFile(
          { id: `t${i}`, title: `Billing topic ${i}`, keywords: "[billing]" },
          "x".repeat(3_000),
        );
      }
      files["memory/pin.md"] = memoryFile({ id: "pin", pinned: "true" }, "PINNED RULE");
      const scope = yield* loadMemoryScope(projectMemoryDir(ROOT), io(files));
      const rendered = renderMemory({ scopes: [scope], task: "billing" });
      expect(rendered.stats.pinnedBytes).toBeLessThanOrEqual(MEMORY_PINNED_BUDGET_BYTES);
      expect(rendered.stats.matchedBytes).toBeLessThanOrEqual(MEMORY_MATCHED_BUDGET_BYTES);
      expect(rendered.stats.matchedBytes).toBeGreaterThan(0);
      expect(rendered.inline).toMatch(/\(\d+ more under this heading in /);
      expect(rendered.stats.indexBytes).toBeLessThanOrEqual(MEMORY_INDEX_BUDGET_BYTES);
      // The index budget is 16 KB (Nick, 2026-12-10), so a full index uses more than the old 8 KB.
      expect(MEMORY_INDEX_BUDGET_BYTES).toBe(16_384);
      expect(rendered.stats.indexBytes).toBeGreaterThan(8_192);
      expect(Buffer.byteLength(rendered.inline)).toBeLessThan(
        MEMORY_PINNED_BUDGET_BYTES +
          MEMORY_INDEX_BUDGET_BYTES +
          MEMORY_MATCHED_BUDGET_BYTES +
          4_096,
      );
      expect(rendered.stats.listedIds.length).toBeGreaterThan(700);
      expect(rendered.pointer).toContain(NodePath.join(ROOT, "MEMORY.md"));
    }),
  );

  effectIt.effect("reads a legacy single MEMORY.md as whole sections within budget", () =>
    Effect.gen(function* () {
      const sections = Array.from(
        { length: 40 },
        (_, i) => `## Section ${i}\n- rule ${i} ${"y".repeat(2_000)}`,
      );
      sections.push("## Email voice\n- Say I, not we, in Nick's emails");
      const scope = yield* loadMemoryScope(
        projectMemoryDir(ROOT),
        io({ "MEMORY.md": `# Memory\nPreamble.\n${sections.join("\n")}` }),
      );
      expect(scope.legacy).toBe(true);
      const rendered = renderMemory({ scopes: [scope], task: "Draft an email in Nick's voice" });
      expect(rendered.inline).toContain("- Say I, not we, in Nick's emails");
      expect(rendered.inline).toContain("Preamble.");
      expect(Buffer.byteLength(rendered.inline)).toBeLessThanOrEqual(
        MEMORY_LEGACY_BUDGET_BYTES + 512,
      );
      expect(rendered.inline).toMatch(/- Section 39 \(line \d+\)/);
    }),
  );
});

effectIt.effect("shows overlap sources in both prompts and only one copy of a rule", () =>
  Effect.gen(function* () {
    const fields = { title: "Release report format", valid_from: "2026-12-01", type: "decision" };
    const scope = yield* loadMemoryScope(
      projectMemoryDir(ROOT),
      io({
        "memory/first.md": memoryFile({ ...fields, source: "original" }, "Choose CSV"),
        "memory/copy.md": memoryFile({ ...fields, source: "copy" }, "Choose CSV"),
        "memory/next.md": memoryFile(
          { ...fields, type: "correction", valid_from: "2026-12-02" },
          "Choose JSON",
        ),
        "memory/proposal.md": memoryFile(
          { ...fields, status: "proposed", supersedes: "[next]" },
          "Choose XML",
        ),
      }),
    );
    const result = renderMemory({ scopes: [scope], task: "Release report" });
    expect(result.inline.match(/Choose CSV/g)).toHaveLength(1);
    expect(result.inline).toContain("Choose JSON");
    for (const text of [result.inline, result.pointer]) {
      expect(text).toContain("Possible conflict");
      expect(text).toContain("original");
      expect(text).toContain("2026-12-02");
      expect(text).not.toContain("Choose XML");
      expect(text.match(/Possible conflict/g)).toHaveLength(1);
    }
    const other = renderMemory({ scopes: [scope], task: "Sidebar colors" });
    for (const text of [other.inline, other.pointer]) {
      expect(text).not.toContain("Possible conflict");
    }
  }),
);

effectIt.effect("keeps overlap notes small however many memories share a topic", () =>
  Effect.gen(function* () {
    const files = Object.fromEntries(
      Array.from({ length: 300 }, (_, i) => [
        `memory/rule-${i}.md`,
        memoryFile(
          { title: `Release report format ${i}`, source: `made-up source ${i}` },
          `Rule ${i}`,
        ),
      ]),
    );
    const scope = yield* loadMemoryScope(projectMemoryDir(ROOT), io(files));
    const result = renderMemory({ scopes: [scope], task: "Release report" });
    const size = (text: string) =>
      Buffer.byteLength(
        text
          .split("\n")
          .filter((line) =>
            /^(Source|Possible conflict|Same text|\d+ more with|\[More overlaps)/.test(line),
          )
          .join("\n"),
      );
    expect(size(result.inline)).toBeGreaterThan(0);
    expect(size(result.inline)).toBeLessThanOrEqual(2_048);
    expect(size(result.pointer)).toBeGreaterThan(0);
    expect(size(result.pointer)).toBeLessThanOrEqual(1_024);
  }),
);
