import type { ServerConfig } from "@cp/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/unstable/reactivity";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({ create: vi.fn() }));
vi.mock("../../connection/runtime", () => ({ connectionAtomRuntime: {} }));
vi.mock("../../state/session", () => ({ environmentSession: {} }));
vi.mock("../../lib/attachmentDownload", () => ({ createCachedAttachmentFile: mocks.create }));

import { browserAddressAnswer } from "./browserAddress";
import { BrowserDownloads } from "./browserDownloads";
import { browserSupport } from "./browserSupport";

const settle = async () => {
  for (let turn = 0; turn < 20; turn += 1) await Promise.resolve();
};

describe("which machines have a browser", () => {
  const config = (capabilities: object) =>
    ({ environment: { capabilities } }) as unknown as ServerConfig;

  it("asks for an update only where a desktop app is running", () => {
    expect(browserSupport(config({ sharedBrowser: true }))).toBe("ready");
    expect(browserSupport(config({ serverSelfUpdate: "desktop-managed" }))).toBe("update");
    expect(browserSupport(config({ serverSelfUpdate: "boot-service" }))).toBe("none");
    expect(browserSupport(null)).toBe("none");
  });
});

describe("the answer to the page's request for an address", () => {
  it("separates being signed out or refused from being unreachable", () => {
    const failed = (error: unknown) =>
      browserAddressAnswer(AsyncResult.failure(Cause.fail(error)) as never);
    expect(failed({ _tag: "EnvironmentAuthInvalidError" })).toEqual({ reason: "sign-in" });
    expect(failed({ _tag: "RemoteEnvironmentAuthTimeoutError" })).toEqual({
      reason: "unreachable",
    });
    const answered = (status: number) =>
      failed({ _tag: "RemoteEnvironmentAuthUndeclaredStatusError", status });
    expect(answered(401)).toEqual({ reason: "sign-in" });
    // A refusal is final. A broken network or server is worth another try.
    expect(failed({ _tag: "EnvironmentScopeRequiredError" })).toEqual({ reason: "not-allowed" });
    expect(failed({ _tag: "EnvironmentOperationForbiddenError" })).toEqual({
      reason: "not-allowed",
    });
    expect(answered(403)).toEqual({ reason: "not-allowed" });
    for (const status of [429, 500, 502, 503]) {
      expect(answered(status)).toEqual({ reason: "unreachable" });
    }
    expect(failed({ _tag: "RemoteEnvironmentAuthFetchError" })).toEqual({ reason: "unreachable" });
    expect(browserAddressAnswer(AsyncResult.success(null) as never)).toEqual({
      reason: "unreachable",
    });
    expect(browserAddressAnswer(AsyncResult.success("wss://a.test/x") as never)).toEqual({
      address: "wss://a.test/x",
    });
  });
});

describe("downloads", () => {
  const start = () => {
    const file = { write: vi.fn() };
    const preview = { share: vi.fn(async () => {}), dispose: vi.fn() };
    mocks.create.mockResolvedValue({ file, preview });
    const answer = vi.fn();
    const shareFailed = vi.fn();
    const downloads = new BrowserDownloads(answer, shareFailed);
    downloads.receive({
      type: "file-start",
      transferId: "a",
      name: "tides.pdf",
      mime: "application/pdf",
    });
    const piece = (base64: string, last: boolean) =>
      downloads.receive({ type: "file-piece", transferId: "a", base64, last });
    return { file, preview, answer, shareFailed, downloads, piece };
  };
  beforeEach(() => mocks.create.mockReset());

  it("writes the pieces in order, then shares and cleans up", async () => {
    const { file, preview, answer, piece } = start();
    piece("QQ==", false);
    piece("Qg==", true);
    await settle();
    expect(file.write.mock.calls).toEqual([
      ["QQ==", { encoding: "base64", append: true }],
      ["Qg==", { encoding: "base64", append: true }],
    ]);
    expect(answer.mock.calls).toEqual([
      ["a", true],
      ["a", true],
    ]);
    expect(preview.share).toHaveBeenCalledTimes(1);
    expect(preview.dispose).toHaveBeenCalledTimes(1);
  });

  it("tells the page and removes the file when a piece cannot be written", async () => {
    const { file, preview, answer, piece } = start();
    file.write.mockImplementation(() => {
      throw new Error("full");
    });
    piece("QQ==", true);
    await settle();
    expect(answer.mock.calls).toEqual([["a", false]]);
    expect(preview.share).not.toHaveBeenCalled();
    expect(preview.dispose).toHaveBeenCalledTimes(1);
  });

  it("removes unfinished files when cancelled or closed", async () => {
    const cancelled = start();
    cancelled.downloads.receive({ type: "file-cancel", transferId: "a" });
    cancelled.piece("QQ==", false);
    await settle();
    expect(cancelled.preview.dispose).toHaveBeenCalledTimes(1);
    expect(cancelled.file.write).not.toHaveBeenCalled();
    expect(cancelled.answer).toHaveBeenCalledWith("a", false);
    const closed = start();
    closed.downloads.dispose();
    await settle();
    expect(closed.preview.dispose).toHaveBeenCalledTimes(1);
  });
});
