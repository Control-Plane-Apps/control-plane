import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, describe, it } from "vite-plus/test";

import {
  isCachedMacIconCurrent,
  makeDevelopmentEnvironmentScript,
  makeDevelopmentLauncherScript,
  resolveElectronBinaryPath,
  resolveMacBundleInfoPlistStrings,
  resolveMacCodeSignArguments,
  resolveMacLauncherIconPaths,
  resolveMacLauncherPaths,
  writeDevelopmentLauncherScript,
} from "./electron-launcher.mjs";

describe("electron development launcher", () => {
  it("uses captured values only as fallbacks for a live runner environment", () => {
    const environmentScript = makeDevelopmentEnvironmentScript({
      VITE_DEV_SERVER_URL: "http://127.0.0.1:8526",
      T3CODE_PORT: "16566",
      T3CODE_HOME: "/tmp/t3",
      T3CODE_DESKTOP_STATIC_RENDERER: "1",
      T3CODE_OTLP_PROTOCOL: "http/protobuf",
    });

    assert.include(
      environmentScript,
      "if [ -z \"${VITE_DEV_SERVER_URL:-}\" ]; then export VITE_DEV_SERVER_URL='http://127.0.0.1:8526'; fi",
    );
    if (NodeFS.existsSync("/bin/sh")) {
      const run = (env) =>
        NodeChildProcess.execFileSync(
          "/bin/sh",
          [
            "-c",
            environmentScript +
              'printf "%s" "$CP_PORT/$T3CODE_PORT/$CP_OTLP_PROTOCOL/$T3CODE_DESKTOP_STATIC_RENDERER"',
          ],
          { env, encoding: "utf8" },
        );
      assert.equal(run({ T3CODE_PORT: "9999" }), "9999/9999/http/protobuf/1");
      assert.equal(run({ CP_PORT: "8888", T3CODE_PORT: "9999" }), "8888/8888/http/protobuf/1");
    }
    assert.notInclude(environmentScript, "\nexport VITE_DEV_SERVER_URL=");
  });

  it("keeps the launcher script free of volatile environment values", () => {
    const script = makeDevelopmentLauncherScript({
      electronBinaryPath: "/repo/node_modules/electron/Electron",
      mainEntryPath: "/repo/apps/desktop/dist-electron/main.cjs",
      desktopRoot: "/repo/apps/desktop",
      environmentFilePath: "/repo/apps/desktop/.electron-runtime/dev-environment.sh",
    });

    assert.include(
      script,
      "if [ -f '/repo/apps/desktop/.electron-runtime/dev-environment.sh' ]; then . '/repo/apps/desktop/.electron-runtime/dev-environment.sh'; fi",
    );
    assert.notInclude(script, "VITE_DEV_SERVER_URL");
    assert.include(
      script,
      "exec '/repo/node_modules/electron/Electron' --t3code-dev-root='/repo/apps/desktop' '/repo/apps/desktop/dist-electron/main.cjs' \"$@\"",
    );
  });

  it("repairs Electron before loading the package entrypoint", () => {
    const calls = [];
    const electronPath = resolveElectronBinaryPath({
      ensureRuntime: () => {
        calls.push("ensure");
      },
      createRequire: () => (specifier) => {
        calls.push(`require:${specifier}`);
        return "/repo/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron";
      },
      moduleUrl: import.meta.url,
    });

    assert.equal(
      electronPath,
      "/repo/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron",
    );
    assert.deepEqual(calls, ["ensure", "require:electron"]);
  });

  it("keeps the native Electron executable name inside the branded macOS bundle", () => {
    const paths = resolveMacLauncherPaths(
      "/repo/apps/desktop/.electron-runtime/Control Plane (Dev).app",
      "Control Plane (Dev)",
    );

    assert.equal(paths.launcherExecutableName, "Control Plane (Dev) Launcher");
    assert.equal(
      paths.launcherBinaryPath,
      "/repo/apps/desktop/.electron-runtime/Control Plane (Dev).app/Contents/MacOS/Control Plane (Dev) Launcher",
    );
    assert.equal(
      paths.runtimeElectronBinaryPath,
      "/repo/apps/desktop/.electron-runtime/Control Plane (Dev).app/Contents/MacOS/Electron",
    );

    const script = makeDevelopmentLauncherScript({
      electronBinaryPath: paths.runtimeElectronBinaryPath,
      mainEntryPath: "/repo/apps/desktop/dist-electron/main.cjs",
      desktopRoot: "/repo/apps/desktop",
      environmentFilePath: "/repo/apps/desktop/.electron-runtime/dev-environment.sh",
    });
    assert.include(
      script,
      "exec '/repo/apps/desktop/.electron-runtime/Control Plane (Dev).app/Contents/MacOS/Electron'",
    );
    assert.notInclude(script, "node_modules/electron");
  });

  it("declares why the macOS app needs protected access", () => {
    const values = resolveMacBundleInfoPlistStrings("Control Plane (Dev) Launcher");

    assert.equal(
      values.NSScreenCaptureUsageDescription,
      "Control Plane captures the active window when you use the snapshot shortcut.",
    );
    assert.equal(
      values.NSDocumentsFolderUsageDescription,
      "Control Plane reads project files you open in the desktop app.",
    );
  });

  it("ad-hoc signs the complete development app bundle", () => {
    assert.deepEqual(resolveMacCodeSignArguments("/runtime/Control Plane (Dev).app"), [
      "--force",
      "--deep",
      "--sign",
      "-",
      "--timestamp=none",
      "/runtime/Control Plane (Dev).app",
    ]);
  });

  it("restores execute permissions on an unchanged launcher", () => {
    const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cp-launcher-"));
    const launcherPath = NodePath.join(directory, "launcher");
    try {
      writeDevelopmentLauncherScript(launcherPath, "/runtime/Electron");
      NodeFS.chmodSync(launcherPath, 0o644);

      assert.isFalse(writeDevelopmentLauncherScript(launcherPath, "/runtime/Electron"));
      assert.equal(NodeFS.statSync(launcherPath).mode & 0o777, 0o755);
    } finally {
      NodeFS.rmSync(directory, { recursive: true, force: true });
    }
  });

  it("derives the launcher icon from the shared Control Plane asset", () => {
    const { sourceIconPath, generatedIconPath, digestPath } =
      resolveMacLauncherIconPaths("/runtime");
    assert.match(sourceIconPath, /assets[\\/]prod[\\/]black-macos-1024\.png$/);
    assert.equal(generatedIconPath, "/runtime/control-plane-icon.icns");
    assert.equal(digestPath, "/runtime/control-plane-icon.sha256");
  });

  it("invalidates cached macOS icon by content hash even when source mtime is older", () => {
    const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cp-launcher-icon-"));
    const sourceIconPath = NodePath.join(directory, "source.png");
    const generatedIconPath = NodePath.join(directory, "control-plane-icon.icns");
    const digestPath = NodePath.join(directory, "control-plane-icon.sha256");
    try {
      NodeFS.writeFileSync(sourceIconPath, "old-logo-bytes");
      NodeFS.writeFileSync(generatedIconPath, "cached-icns");
      const first = isCachedMacIconCurrent({ sourceIconPath, generatedIconPath, digestPath });
      assert.isFalse(first.current);

      NodeFS.writeFileSync(digestPath, `${first.sourceIconSha256}\n`);
      assert.isTrue(
        isCachedMacIconCurrent({ sourceIconPath, generatedIconPath, digestPath }).current,
      );

      // Simulate git checkout replacing the icon with an older mtime than the cached .icns.
      NodeFS.writeFileSync(sourceIconPath, "new-logo-bytes");
      const olderTime = new Date(Date.now() - 60_000);
      NodeFS.utimesSync(sourceIconPath, olderTime, olderTime);
      const afterChange = isCachedMacIconCurrent({
        sourceIconPath,
        generatedIconPath,
        digestPath,
      });
      assert.isFalse(afterChange.current);
      assert.notEqual(afterChange.sourceIconSha256, first.sourceIconSha256);
    } finally {
      NodeFS.rmSync(directory, { recursive: true, force: true });
    }
  });
});
