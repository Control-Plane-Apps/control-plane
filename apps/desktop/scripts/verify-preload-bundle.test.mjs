import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { assert, describe, it } from "vite-plus/test";

import { verifyPreloadBundle } from "./verify-preload-bundle.mjs";

const validPreload = `
  const electron = require("electron");
  const PICK_FOLDER_CHANNEL = "desktop:pick-folder";
  electron.contextBridge.exposeInMainWorld("__clerk_internal_electron_passkeys", {});
  electron.contextBridge.exposeInMainWorld("desktopBridge", {
    getClientPlatform: () => process.platform,
    getLocalEnvironmentBootstraps: () => [],
    getPathForFile: () => "",
    pickFolder: (options) => electron.ipcRenderer.invoke(PICK_FOLDER_CHANNEL, options),
  });
`;

describe("desktop preload bundle verifier", () => {
  it("checks the staged preload supplied by packaging and fails on Effect imports", () => {
    const stage = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "desktop preload "));
    try {
      const preload = NodePath.join(stage, "preload.cjs");
      const verifier = NodeURL.fileURLToPath(
        new URL("./verify-preload-bundle.mjs", import.meta.url),
      );
      const verify = () =>
        NodeChildProcess.spawnSync(process.execPath, [verifier, preload], { encoding: "utf8" });
      NodeFS.writeFileSync(preload, validPreload);
      assert.equal(verify().status, 0);
      NodeFS.writeFileSync(preload, `require("effect/DateTime");\n${validPreload}`);
      const result = verify();
      assert.equal(result.status, 1);
      assert.include(result.stderr, "unsupported sandbox imports: effect/DateTime");
    } finally {
      NodeFS.rmSync(stage, { recursive: true, force: true });
    }
  });

  it("provides the window, document and webFrame a sandboxed preload uses", () => {
    assert.doesNotThrow(() =>
      verifyPreloadBundle(`
        ${validPreload}
        const sync = () => {
          document.documentElement.style.setProperty(
            "--desktop-window-controls-inset",
            \`\${90 / electron.webFrame.getZoomFactor()}px\`,
          );
        };
        window.addEventListener("DOMContentLoaded", sync, { once: true });
        window.addEventListener("resize", sync);
        window.removeEventListener("resize", sync);
        if (window.location.protocol === "t3code:") {
          new URL(window.location.href).searchParams.get("__uiTicket");
          electron.ipcRenderer.send("ui:health", "ticket", "rendered");
        }
      `),
    );
  });

  it("checks macOS-only preload code even when verifying on another host", () => {
    assert.throws(
      () =>
        verifyPreloadBundle(`
          ${validPreload}
          if (process.platform === "darwin") missingMacGlobal.install();
        `),
      /failed in the darwin sandbox: missingMacGlobal is not defined/,
    );
  });

  it("runs registered page lifecycle listeners and reports their failures", () => {
    assert.throws(
      () =>
        verifyPreloadBundle(`
          ${validPreload}
          window.addEventListener("DOMContentLoaded", () => missingDomGlobal.read());
        `),
      /missingDomGlobal is not defined/,
    );
  });

  it("does not expose Node globals to the preload", () => {
    assert.throws(
      () => verifyPreloadBundle(`${validPreload}\nBuffer.from("x");`),
      /Buffer is not defined/,
    );
  });

  it("rejects required API names that only appear in strings", () => {
    assert.throws(
      () =>
        verifyPreloadBundle(`
          "desktopBridge getClientPlatform getLocalEnvironmentBootstraps pickFolder";
          "__clerk_internal_electron_passkeys";
          require("electron");
        `),
      /missing executable APIs/,
    );
  });

  it("rejects a required API whose exposed value is not callable", () => {
    assert.throws(
      () =>
        verifyPreloadBundle(
          validPreload.replace(
            "getClientPlatform: () => process.platform,",
            "getClientPlatform: undefined,",
          ),
        ),
      /missing executable APIs on darwin: getClientPlatform/,
    );
  });

  it("accepts a required API exposed through a function alias", () => {
    assert.doesNotThrow(() =>
      verifyPreloadBundle(`
        const readClientPlatform = () => process.platform;
        ${validPreload.replace(
          "getClientPlatform: () => process.platform,",
          "getClientPlatform: readClientPlatform,",
        )}
      `),
    );
  });

  it("rejects dynamic imports with comments before the opening parenthesis", () => {
    assert.throws(
      () =>
        verifyPreloadBundle(`${validPreload}\nimport /* @vite-ignore */("unsupported-module");`),
      /dynamic import\(\)/,
    );
  });

  it("ignores import-like text in strings", () => {
    assert.doesNotThrow(() =>
      verifyPreloadBundle(`${validPreload}\nconst message = 'import /* comment */("module")';`),
    );
  });

  it("rejects unsupported require calls with comments before the opening parenthesis", () => {
    assert.throws(
      () => verifyPreloadBundle(`${validPreload}\nrequire /* @__PURE__ */ ("node:fs");`),
      /unsupported sandbox imports: node:fs/,
    );
  });

  it("rejects unsupported optional require calls", () => {
    assert.throws(
      () => verifyPreloadBundle(`${validPreload}\nrequire?.("node:fs");`),
      /unsupported sandbox imports: node:fs/,
    );
  });

  it("accepts Electron sandbox module aliases", () => {
    assert.doesNotThrow(() =>
      verifyPreloadBundle(`
        ${validPreload}
        require("electron/common");
        require("electron/renderer");
        require("node:events");
        require("node:timers");
        require("node:url");
      `),
    );
  });

  it("ignores require-like text in strings and comments", () => {
    assert.doesNotThrow(() =>
      verifyPreloadBundle(`
        ${validPreload}
        const message = 'require("node:fs")';
        // require("node:path")
      `),
    );
  });
});
