// @effect-diagnostics nodeBuiltinImport:off
import * as NodePath from "node:path";

import { it as effectIt } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { describe, expect, it } from "vite-plus/test";

import {
  ledgerMemoryDirs,
  type LoadedMemoryScope,
  loadMemoryScope,
  loadMemoryScopes,
  type MemoryEntry,
  type MemoryIo,
  type MemoryScopeDir,
  MEMORY_READ_CONCURRENCY,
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

describe("loadMemoryScopes reading several files at once", () => {
  /** The loader before it read in parallel: one file at a time, folder after folder. */
  const loadOneByOne = Effect.fnUntraced(function* (
    dirs: ReadonlyArray<MemoryScopeDir>,
    source: Required<MemoryIo>,
  ) {
    const scopes: LoadedMemoryScope[] = [];
    for (const dir of dirs) {
      const indexPath = NodePath.join(dir.root, dir.indexName);
      const indexText = yield* source.readFile(indexPath);
      const archivedIds = dir.archiveDir
        ? (yield* source.listFiles(dir.archiveDir))
            .filter((path) => path.endsWith(".md"))
            .map((path) => NodePath.posix.basename(path, ".md"))
        : undefined;
      const topicRoot = dir.topicDir ? NodePath.join(dir.root, dir.topicDir) : dir.root;
      const topicFiles = (yield* source.listFiles(topicRoot))
        .filter((path) => path.endsWith(".md"))
        .filter((path) => !path.split("/").some((part) => part === "archive" || part === "inbox"))
        .map((path) => (dir.topicDir ? `${dir.topicDir}/${path}` : path))
        .filter((path) => path !== dir.indexName)
        .toSorted();
      const entries: MemoryEntry[] = [];
      const legacy = topicFiles.length === 0;
      for (const relativePath of legacy || dir.indexOnly ? [] : topicFiles) {
        const text = yield* source.readFile(NodePath.join(dir.root, ...relativePath.split("/")));
        if (!text.trim()) continue;
        entries.push(parseMemoryFile({ scope: dir.scope, root: dir.root, relativePath, text }));
      }
      scopes.push({ dir, indexPath, indexText, entries, legacy, archivedIds });
    }
    return scopes;
  });

  /** Seeded, so a failure repeats. */
  const randomFrom = (seed: number) => {
    let state = seed;
    return (below: number) => {
      state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
      return Math.floor((state / 2_147_483_648) * below);
    };
  };

  /** Made-up folders: a Project and two Ledger scopes, any of which may be empty. */
  const folders = (random: (below: number) => number) => {
    const files: Record<string, string> = {};
    const fill = (index: string, topics: string, archive: string) => {
      const names = Array.from({ length: random(4) === 0 ? 0 : random(40) }, (_, i) => `m-${i}`);
      if (random(5) > 0)
        files[index] = `# Rules\nProse ${random(99)}\n${names
          .map((name) => `- [${name}](${name}.md): about ${name}`)
          .join("\n")}\n`;
      for (const name of names) {
        const folder = ["", "", "decision/", "archive/", "inbox/"][random(5)];
        files[`${topics}/${folder}${name}.md`] =
          random(8) === 0
            ? "  \n"
            : memoryFile(
                {
                  id: name,
                  description: `about ${name}`,
                  pinned: String(random(6) === 0),
                  status: random(6) === 0 ? "superseded" : "current",
                  supersedes: random(6) === 0 ? `m-${random(40)}` : "[]",
                },
                `RULE ${name} ${"text ".repeat(random(200))}`,
              );
        if (random(6) === 0) files[`${archive}/${name}.md`] = "old";
      }
    };
    fill("MEMORY.md", "memory", "memory/archive");
    fill("ledger/global/INDEX.md", "ledger/global", "ledger/archive/global");
    fill("ledger/projects/acme/INDEX.md", "ledger/projects/acme", "ledger/archive/projects/acme");
    const dirs: MemoryScopeDir[] = [
      { ...projectMemoryDir(ROOT), indexOnly: random(4) === 0 },
      ...ledgerMemoryDirs(NodePath.join(ROOT, "ledger"), "acme"),
    ];
    return { files, dirs };
  };

  /** Finishes each read after a random number of turns, and counts the reads in progress. */
  const shuffled = (
    source: MemoryIo,
    random: (below: number) => number,
    reads = { now: 0, most: 0 },
  ) => {
    const slow = <A>(read: Effect.Effect<A>) =>
      Effect.gen(function* () {
        reads.most = Math.max(reads.most, ++reads.now);
        for (let turns = random(12); turns > 0; turns--) yield* Effect.yieldNow;
        reads.now--;
        return yield* read;
      });
    return {
      reads,
      readFile: (path: string) => slow(source.readFile(path)),
      listFiles: (dir: string) => slow(source.listFiles!(dir)),
    };
  };

  effectIt.effect("gives the same scopes and text as reading one by one, in any finish order", () =>
    Effect.gen(function* () {
      let most = 0;
      for (let seed = 1; seed <= 60; seed++) {
        const random = randomFrom(seed);
        const { files, dirs } = folders(random);
        const source = io(files);
        const expected = yield* loadOneByOne(dirs, source);
        const mixed = shuffled(source, random);
        const loaded = yield* loadMemoryScopes(dirs, mixed);
        expect(loaded).toEqual(expected);
        const task = "about m-3 and m-7";
        expect(renderMemory({ scopes: loaded, task })).toEqual(
          renderMemory({ scopes: expected, task }),
        );
        expect(mixed.reads.most).toBeLessThanOrEqual(MEMORY_READ_CONCURRENCY);
        most = Math.max(most, mixed.reads.most);
      }
      // The limit is shared by the folders, and it is reached.
      expect(most).toBe(MEMORY_READ_CONCURRENCY);
    }),
  );

  effectIt.effect("shares one limit between loads running at the same time", () =>
    Effect.gen(function* () {
      const random = randomFrom(7);
      const loads = Array.from({ length: 4 }, () => folders(random));
      const reads = { now: 0, most: 0 };
      const loaded = yield* Effect.forEach(
        loads,
        ({ files, dirs }) => loadMemoryScopes(dirs, shuffled(io(files), random, reads)),
        { concurrency: "unbounded" },
      );
      expect(reads).toEqual({ now: 0, most: MEMORY_READ_CONCURRENCY });
      for (const [index, { files, dirs }] of loads.entries())
        expect(loaded[index]).toEqual(yield* loadOneByOne(dirs, io(files)));
    }),
  );

  effectIt.effect("an interrupted load gives its reads back", () =>
    Effect.gen(function* () {
      const { files, dirs } = folders(randomFrom(7));
      const source = io(files);
      const full = yield* Deferred.make<void>();
      let started = 0;
      let stuck = 0;
      const halfway = yield* loadMemoryScopes(dirs, {
        listFiles: source.listFiles,
        // The first files load, then every read hangs until the limit is used up.
        readFile: (path) =>
          Effect.suspend(() => {
            if (++started <= 10) return source.readFile(path);
            return (
              ++stuck === MEMORY_READ_CONCURRENCY ? Deferred.succeed(full, undefined) : Effect.void
            ).pipe(Effect.andThen(Effect.never));
          }),
      }).pipe(Effect.forkChild);
      yield* Deferred.await(full);
      yield* Fiber.interrupt(halfway);
      expect(stuck).toBe(MEMORY_READ_CONCURRENCY);
      const after = shuffled(source, randomFrom(8));
      expect(yield* loadMemoryScopes(dirs, after)).toEqual(yield* loadOneByOne(dirs, source));
      expect(after.reads).toEqual({ now: 0, most: MEMORY_READ_CONCURRENCY });
    }),
  );

  effectIt.effect("skips a file removed between the listing and its read", () =>
    Effect.gen(function* () {
      const files: Record<string, string> = {
        "MEMORY.md": "# Memory",
        "memory/a.md": memoryFile({ id: "a" }, "A"),
        "memory/b.md": memoryFile({ id: "b" }, "B"),
        "memory/c.md": memoryFile({ id: "c" }, "C"),
      };
      const source = io(files);
      const scope = yield* loadMemoryScope(projectMemoryDir(ROOT), {
        readFile: source.readFile,
        listFiles: (dir) =>
          Effect.tap(source.listFiles(dir), () => Effect.sync(() => void delete files["memory/b.md"])),
      });
      expect(scope.entries.map((entry) => entry.id)).toEqual(["a", "c"]);
    }),
  );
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
