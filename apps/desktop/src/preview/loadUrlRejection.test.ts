import { describe, expect, it } from "vite-plus/test";

import { classifyLoadUrlRejection } from "./loadUrlRejection.ts";

// Mirrors Electron's loadURL rejection: message plus errno and code fields.
const electronLoadError = (errno: number, code: string, url: string) =>
  Object.assign(new Error(`${code} (${errno}) loading '${url}'`), { errno, code, url });

describe("classifyLoadUrlRejection", () => {
  it("ignores ERR_ABORTED from a redirect or superseding navigation", () => {
    expect(
      classifyLoadUrlRejection({
        cause: electronLoadError(-3, "ERR_ABORTED", "https://preview.hometrace.co/"),
        committedSinceStart: false,
      }),
    ).toEqual({ kind: "ignore" });
  });

  it("ignores a stale abort with an empty description from the previous page", () => {
    expect(
      classifyLoadUrlRejection({
        cause: electronLoadError(-3, "", "http://127.0.0.1:47811/slow"),
        committedSinceStart: true,
      }),
    ).toEqual({ kind: "ignore" });
  });

  it("ignores ERR_FAILED when the frame went on to load a page", () => {
    expect(
      classifyLoadUrlRejection({
        cause: electronLoadError(-2, "ERR_FAILED", "https://preview.hometrace.co/"),
        committedSinceStart: true,
      }),
    ).toEqual({ kind: "ignore" });
  });

  it("reports ERR_FAILED when nothing committed", () => {
    expect(
      classifyLoadUrlRejection({
        cause: electronLoadError(-2, "ERR_FAILED", "https://example.com/204"),
        committedSinceStart: false,
      }),
    ).toEqual({ kind: "failed", code: -2, description: "ERR_FAILED" });
  });

  it("keeps the real error name for other failures", () => {
    expect(
      classifyLoadUrlRejection({
        cause: electronLoadError(-105, "ERR_NAME_NOT_RESOLVED", "https://nope.invalid/"),
        committedSinceStart: false,
      }),
    ).toEqual({ kind: "failed", code: -105, description: "ERR_NAME_NOT_RESOLVED" });
  });

  it("falls back to ERR_FAILED for errors without an errno", () => {
    expect(
      classifyLoadUrlRejection({ cause: new Error("weird"), committedSinceStart: false }),
    ).toEqual({ kind: "failed", code: -2, description: "ERR_FAILED" });
  });
});
