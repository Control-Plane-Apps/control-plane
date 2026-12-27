import { describe, expect, it } from "vite-plus/test";

import { describeOpenFailure, loadFailureDetails, loadFailureSentence } from "./previewFailureText";

const RAW_IPC_ERROR = new Error(
  'Error invoking remote method \'desktop:preview-navigate\': PreviewIpcOperationError: Desktop preview operation failed: navigate.loadURL (tab ["b866","79ef",null,"tab_1"], WebContents 2): ERR_FAILED (-2) loading \'https://preview.hometrace.co/\'',
);

describe("describeOpenFailure", () => {
  it("keeps raw IPC and Electron text out of the message", () => {
    const failure = describeOpenFailure("https://preview.hometrace.co/", RAW_IPC_ERROR);
    expect(failure.message).toBe(
      "Couldn\u2019t open https://preview.hometrace.co/. The page didn\u2019t load.",
    );
    expect(failure.message).not.toMatch(/remote method|PreviewIpcOperationError|ERR_|WebContents/);
  });

  it("puts the technical text behind Details, without the IPC prefix", () => {
    const failure = describeOpenFailure("https://preview.hometrace.co/", RAW_IPC_ERROR);
    expect(failure.details).toMatch(/^PreviewIpcOperationError: .*ERR_FAILED \(-2\)/);
  });

  it("names the reason in plain words when the error has a known net error", () => {
    expect(
      describeOpenFailure("https://x.test/", new Error("ERR_CONNECTION_TIMED_OUT (-118)")).message,
    ).toBe("Couldn\u2019t open https://x.test/. The site took too long to respond.");
  });

  it("handles non-Error values", () => {
    expect(describeOpenFailure("https://x.test/", "boom")).toEqual({
      message: "Couldn\u2019t open https://x.test/.",
      details: "boom",
    });
  });
});

describe("loadFailureSentence", () => {
  it("maps every net error to a plain sentence", () => {
    expect(loadFailureSentence("ERR_FAILED")).toBe("The page didn\u2019t load.");
    expect(loadFailureSentence("ERR_ABORTED")).toBe("The page didn\u2019t load.");
    expect(loadFailureSentence("")).toBe("The page didn\u2019t load.");
    expect(loadFailureSentence("ERR_SOMETHING_NEW")).toBe("The page didn\u2019t load.");
    expect(loadFailureSentence("ERR_CERT_DATE_INVALID")).toBe(
      "The site\u2019s security certificate isn\u2019t valid.",
    );
    expect(loadFailureSentence("ERR_TOO_MANY_REDIRECTS")).toBe(
      "The site redirected too many times.",
    );
    expect(loadFailureSentence("ERR_CONNECTION_REFUSED")).toBe("The site didn\u2019t answer.");
    expect(loadFailureSentence("ERR_NAME_NOT_RESOLVED")).toBe(
      "That address couldn\u2019t be found.",
    );
    expect(loadFailureSentence("ERR_INTERNET_DISCONNECTED")).toBe("Your connection dropped.");
  });
});

describe("loadFailureDetails", () => {
  it("shows the error name and code", () => {
    expect(loadFailureDetails({ description: "ERR_FAILED", code: -2 })).toBe("ERR_FAILED (-2)");
    expect(loadFailureDetails({ description: "", code: -2 })).toBe("ERR_FAILED (-2)");
    expect(loadFailureDetails({ description: "ERR_TIMED_OUT" })).toBe("ERR_TIMED_OUT");
  });
});
