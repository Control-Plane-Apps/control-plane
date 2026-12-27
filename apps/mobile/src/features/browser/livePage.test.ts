// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeURL from "node:url";

import { describe, expect, it } from "vite-plus/test";

import { buildBrowserPage } from "../../../scripts/build-browser-page.mts";
import livePage from "./livePage.generated.json";
import { parsePageMessage } from "./page/hostMessages.ts";

describe("the live page", () => {
  it("is built from the current sources", async () => {
    // Fix with: node scripts/build-browser-page.mts
    expect((await buildBrowserPage()) === livePage.html).toBe(true);
  }, 30_000);

  it("may only open sockets, and keeps nothing on the phone", () => {
    expect(livePage.html).toContain("default-src 'none'");
    expect(livePage.html).toContain("connect-src ws: wss:;");
    for (const word of ["localStorage", "sessionStorage", "indexedDB", "console.", "fetch("]) {
      expect(livePage.html.includes(word), word).toBe(false);
    }
  });

  it("tells the app only about addresses and downloads", () => {
    const source = NodeFS.readFileSync(
      NodeURL.fileURLToPath(new URL("./page/main.ts", import.meta.url)),
      "utf8",
    );
    const posted = [...source.matchAll(/app\.post\(\{\s*type: "([\w-]+)"/g)].map(
      ([, type]) => type,
    );
    expect(posted.length).toBe(source.split("app.post(").length - 1);
    expect(new Set(posted)).toEqual(
      new Set(["ready", "need-address", "file-start", "file-piece", "file-cancel"]),
    );
  });
});

describe("messages from the page", () => {
  it("accepts the known ones and ignores everything else", () => {
    expect(parsePageMessage('{"type":"ready"}')).toEqual({ type: "ready" });
    for (const bad of ["", "null", "7", "{", '{"type":"typed","text":"x"}', '{"type":1}']) {
      expect(parsePageMessage(bad)).toBeNull();
    }
  });
});
