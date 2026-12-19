import { describe, expect, it } from "vite-plus/test";

import { classifyUnreachable } from "./previewUnreachableLogic";

describe("classifyUnreachable", () => {
  it("calls an unknown name a missing site", () => {
    expect(
      classifyUnreachable({ url: "https://hometrce.app/", description: "ERR_NAME_NOT_RESOLVED" }),
    ).toEqual({ kind: "missing", host: "hometrce.app" });
  });

  it("calls any failed loopback page a stopped server", () => {
    expect(
      classifyUnreachable({ url: "http://localhost:3000/", description: "ERR_CONNECTION_REFUSED" }),
    ).toEqual({ kind: "stopped", address: "localhost:3000", port: 3000 });
    expect(
      classifyUnreachable({ url: "http://127.0.0.1:5173/x", description: "ERR_EMPTY_RESPONSE" }),
    ).toEqual({ kind: "stopped", address: "127.0.0.1:5173", port: 5173 });
  });

  it("calls a refused port on another machine a stopped server", () => {
    expect(
      classifyUnreachable({ url: "http://office-1:3000/", description: "ERR_CONNECTION_REFUSED" }),
    ).toEqual({ kind: "stopped", address: "office-1:3000", port: 3000 });
  });

  it("keeps other failures on real sites generic", () => {
    expect(
      classifyUnreachable({ url: "https://example.com/", description: "ERR_CONNECTION_REFUSED" }),
    ).toEqual({ kind: "failed", host: "example.com" });
    expect(
      classifyUnreachable({ url: "https://example.com/", description: "ERR_CERT_DATE_INVALID" }),
    ).toEqual({ kind: "failed", host: "example.com" });
  });
});
