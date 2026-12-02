import { describe, expect, it } from "vite-plus/test";
import { noticeExcerpt } from "./noticeExcerpt.ts";

describe("notice excerpt", () => {
  it("skips a greeting and introductory heading and keeps the bold verdict", () => {
    expect(
      noticeExcerpt(
        "Hi Nick!\n\n## Review\n\n**Ready to ship.**\n\n- [Tests](https://example.com) passed.",
      ),
    ).toBe("Ready to ship.\nTests passed.");
    expect(noticeExcerpt("**Summary:**\n\nThe report is ready.")).toBe("The report is ready.");
    expect(noticeExcerpt("Good morning!")).toBe("");
  });

  it("keeps complete formatted list items when a long reply only needs a short excerpt", () => {
    const bullet = "- **Checked** [the file](https://example.test/file) and `notes.md`.";
    const markdown = ["Hi Nick!", "", "## Verdict", "", ...Array<string>(100).fill(bullet)].join(
      "\n",
    );
    const plain = Array<string>(100).fill("Checked the file and notes.md.").join("\n");
    expect(noticeExcerpt(markdown)).toBe(plain.slice(0, 299).trimEnd() + "…");
  });

  it("resolves references defined beyond the first blocks", () => {
    const markdown =
      "[Report][link] is ready.\n\n" +
      "More details.\n\n".repeat(300) +
      "[link]: https://example.test";
    expect(noticeExcerpt(markdown)).toMatch(/^Report is ready\.\n/);
  });

  it("caps the plain-text wire excerpt without splitting a surrogate pair", () => {
    const prefix = "a".repeat(298);
    expect(noticeExcerpt(prefix + "😀 finished")).toBe(prefix + "…");
    expect(noticeExcerpt("## Summary", true)).toBe("");
    expect(noticeExcerpt("Ready to ship.", true)).toBe("Ready to ship.…");
    expect(noticeExcerpt("a".repeat(300))).toHaveLength(300);
  });
});
