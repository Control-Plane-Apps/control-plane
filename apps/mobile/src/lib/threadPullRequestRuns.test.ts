import { describe, expect, it } from "vite-plus/test";
import {
  linkThreadPullRequests,
  pullRequestCopyRanges,
  threadPullRequestBlockRuns,
  threadListSourceRange,
} from "./threadPullRequestRuns";

const current = "https://github.com/acme/widgets/pull/1";

describe("thread pull request references", () => {
  it("keeps punctuation and maps each shorthand number to the thread repository", () => {
    const runs = linkThreadPullRequests([{ text: "📦 (#3799), then #3800." }], current);
    expect(runs.map((run) => run.pullRequestHref).filter(Boolean)).toEqual([
      "https://github.com/acme/widgets/pull/3799",
      "https://github.com/acme/widgets/pull/3800",
    ]);
    expect(runs.map((run) => run.text).join("")).toBe("📦 (#3799), then #3800.");
    expect(pullRequestCopyRanges(runs)).toEqual([
      { start: 4, end: 5, text: "#3799" },
      { start: 13, end: 14, text: "#3800" },
    ]);
  });
  it("leaves code, fragment links and unresolved shorthand alone", () => {
    const runs = [
      { text: "#42", code: true },
      { text: "#43", role: "code-block" as const },
      { text: "#44", href: "https://example.org/guide#44", externalHost: "example.org" },
      { text: "foo#45 /#46 &#47;" },
    ];
    expect(linkThreadPullRequests(runs, current)).toEqual(runs);
    expect(linkThreadPullRequests([{ text: "#48" }], null)).toEqual([{ text: "#48" }]);
  });
  it("slices whole list lines, including nested markers, between untouched markdown blocks", () => {
    const intro = "It’s ready.\r\n\r\n";
    const list = "  1. See #3799\r\n     - nested #3800\r\n\r\n";
    const tail = "> Next";
    const encoder = new TextEncoder();
    const bytes = encoder.encode(intro + list + tail);
    const begin = encoder.encode(intro + "  1.").length;
    const nextBegin = encoder.encode(intro + list + ">").length;
    const { start, end } = threadListSourceRange(bytes, begin, nextBegin);
    const decoder = new TextDecoder();
    expect(decoder.decode(bytes.subarray(0, start))).toBe(intro);
    expect(decoder.decode(bytes.subarray(start, end))).toBe(list);
    expect(decoder.decode(bytes.subarray(end))).toBe(tail);
    expect(threadListSourceRange(bytes.subarray(0, end), begin).end).toBe(end);
  });
  it("keeps native list markers and wraps PR numbers inside a bullet", () => {
    const runs = threadPullRequestBlockRuns(
      {
        type: "list",
        children: [{ type: "list_item", children: [{ type: "text", content: "Merged #3799" }] }],
      },
      current,
    );
    expect(runs?.[0]?.role).toBe("list-marker");
    expect(runs?.at(-1)?.pullRequestHref).toBe("https://github.com/acme/widgets/pull/3799");
  });
  it("keeps rich content and existing context actions with their original renderer", () => {
    for (const child of [
      {
        type: "link",
        href: "t3-context://v1/pull-request/pr_1",
        children: [{ type: "text", content: "context" }],
      },
      { type: "bold", children: [{ type: "image", href: "https://example.com/image.png" }] },
    ] as const) {
      expect(
        threadPullRequestBlockRuns(
          {
            type: "paragraph",
            children: [
              { type: "text", content: "Review #3799 " },
              { ...child, children: [...child.children] },
            ],
          },
          current,
        ),
      ).toBeNull();
    }
  });
  it("keeps an explicit PR link's label, URL and anchor across repositories", () => {
    const href = "https://github.com/other/repo/pull/49#discussion_r123";
    const original = { text: "the fix", href, externalHost: "github.com", bold: true };
    const runs = linkThreadPullRequests([original], current);
    expect(runs).toEqual([{ ...original, pullRequestHref: href }]);
    expect(pullRequestCopyRanges(runs)).toEqual([{ start: 0, end: 1, text: "the fix" }]);
  });
});
