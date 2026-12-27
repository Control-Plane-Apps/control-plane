import * as NodeEvents from "node:events";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeTimers from "node:timers";
import * as NodeURL from "node:url";
import * as NodeVM from "node:vm";
import { parse } from "acorn";

const expectedDesktopBridgeApis = [
  "getClientPlatform",
  "getLocalEnvironmentBootstraps",
  "getPathForFile",
  "pickFolder",
];
const clerkPasskeysGlobal = "__clerk_internal_electron_passkeys";
const preloadExecutionTimeoutMs = 1_000;
// The preload branches on process.platform (macOS adds window-control and UI
// update hooks), so run it once per packaged platform regardless of the host.
const preloadPlatforms = ["darwin", "linux", "win32"];
// Packaged windows load the app over the custom protocol, which enables the
// macOS UI update bridge when a UI public key is baked into the build.
const sandboxPageUrl = "t3code://app/index.html?__uiTicket=verify-preload-bundle";
const desktopPackage = JSON.parse(
  NodeFS.readFileSync(new URL("../package.json", import.meta.url), "utf8"),
);
const electronVersion = desktopPackage.dependencies.electron;

const isSyntaxNode = (value) =>
  typeof value === "object" && value !== null && "type" in value && typeof value.type === "string";

const inspectBundle = (source) => {
  const runtimeImports = [];
  const visit = (node) => {
    if (node.type === "ImportExpression") {
      throw new Error("Desktop preload bundle contains a dynamic import() call");
    }

    if (node.type === "CallExpression" && node.callee.type === "Identifier") {
      if (node.callee.name === "require") {
        const [argument] = node.arguments;
        if (node.arguments.length !== 1 || argument?.type !== "Literal") {
          throw new Error("Desktop preload bundle contains a dynamic require() call");
        }
        if (typeof argument.value !== "string") {
          throw new Error("Desktop preload bundle contains a dynamic require() call");
        }
        runtimeImports.push(argument.value);
      }
    }

    for (const child of Object.values(node)) {
      if (Array.isArray(child)) {
        for (const item of child) {
          if (isSyntaxNode(item)) visit(item);
        }
      } else if (isSyntaxNode(child)) {
        visit(child);
      }
    }
  };

  visit(parse(source, { ecmaVersion: "latest", sourceType: "script" }));
  return runtimeImports;
};

const createSandboxModules = (exposedGlobals) => {
  const ipcRenderer = {
    invoke: () => Promise.resolve(undefined),
    on: () => undefined,
    removeListener: () => undefined,
    send: () => undefined,
    sendSync: () => undefined,
  };
  const electron = {
    contextBridge: {
      exposeInMainWorld: (name, api) => exposedGlobals.set(name, api),
    },
    ipcRenderer,
    webFrame: {
      getZoomFactor: () => 1,
      setZoomFactor: () => undefined,
      getZoomLevel: () => 0,
      setZoomLevel: () => undefined,
    },
    webUtils: {
      getPathForFile: () => "",
    },
  };

  return new Map([
    ["electron", electron],
    ["electron/common", electron],
    ["electron/renderer", electron],
    ["events", NodeEvents.default],
    ["node:events", NodeEvents.default],
    ["timers", NodeTimers.default],
    ["node:timers", NodeTimers.default],
    ["url", NodeURL.default],
    ["node:url", NodeURL.default],
  ]);
};

// Models the DOM globals a sandboxed, context-isolated preload sees: its own
// isolated window with event listeners, location and a document element.
// Listener errors surface synchronously so a broken handler fails verification.
const createSandboxWindow = () => {
  const listeners = new Map();
  const styleProperties = new Map();
  const location = new URL(sandboxPageUrl);
  const window = {
    addEventListener: (type, listener) => {
      if (typeof listener !== "function") return;
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(listener);
    },
    removeEventListener: (type, listener) => {
      listeners.get(type)?.delete(listener);
    },
    dispatchEvent: (event) => {
      // Copy first: a listener may remove itself while the event is dispatched.
      for (const listener of Array.from(listeners.get(event.type) ?? [])) listener(event);
      return true;
    },
    location,
    document: {
      documentElement: {
        style: {
          setProperty: (name, value) => styleProperties.set(name, String(value)),
          removeProperty: (name) => styleProperties.delete(name),
          getPropertyValue: (name) => styleProperties.get(name) ?? "",
        },
      },
    },
  };
  return window;
};

const executeBundle = (source, sandboxModules, platform) => {
  const sandboxProcess = {
    contextIsolated: true,
    platform,
    versions: { electron: electronVersion },
  };
  const requireSandboxModule = (moduleName) => {
    if (!sandboxModules.has(moduleName)) {
      throw new Error(
        `Unsupported sandbox module requested during preload execution: ${moduleName}`,
      );
    }
    return sandboxModules.get(moduleName);
  };
  const sandboxWindow = createSandboxWindow();

  NodeVM.runInNewContext(
    source,
    {
      process: sandboxProcess,
      require: requireSandboxModule,
      // Chromium web platform globals a preload can use. Node-only globals such
      // as Buffer and __dirname stay absent.
      AbortController,
      TextDecoder,
      TextEncoder,
      URL,
      URLSearchParams,
      atob,
      btoa,
      clearInterval: () => undefined,
      clearTimeout: () => undefined,
      console,
      queueMicrotask,
      // Timers never fire here, so a preload interval cannot keep packaging alive.
      setInterval: () => 0,
      setTimeout: () => 0,
      structuredClone,
      window: sandboxWindow,
      document: sandboxWindow.document,
      location: sandboxWindow.location,
    },
    {
      filename: "desktop-preload.cjs",
      timeout: preloadExecutionTimeoutMs,
    },
  );

  // Run the page lifecycle listeners the preload registered, as the renderer would.
  sandboxWindow.dispatchEvent({ type: "DOMContentLoaded" });
  sandboxWindow.dispatchEvent({ type: "resize" });
};

const verifyExecutionOnPlatform = (source, platform) => {
  const exposedGlobals = new Map();
  const sandboxModules = createSandboxModules(exposedGlobals);
  try {
    executeBundle(source, sandboxModules, platform);
  } catch (error) {
    throw new Error(
      `Desktop preload bundle failed in the ${platform} sandbox: ${
        // Errors thrown inside the VM come from another realm, so instanceof Error fails.
        typeof error?.message === "string" ? error.message : String(error)
      }`,
      { cause: error },
    );
  }

  const desktopBridge = exposedGlobals.get("desktopBridge");
  const missingApis = expectedDesktopBridgeApis.filter(
    (api) => typeof desktopBridge?.[api] !== "function",
  );
  if (!exposedGlobals.has("desktopBridge")) missingApis.unshift("desktopBridge exposure");
  if (!exposedGlobals.has(clerkPasskeysGlobal)) missingApis.push(`${clerkPasskeysGlobal} exposure`);

  if (missingApis.length > 0) {
    throw new Error(
      `Desktop preload bundle is missing executable APIs on ${platform}: ${missingApis.join(", ")}`,
    );
  }
};

export const verifyPreloadBundle = (source) => {
  const runtimeImports = inspectBundle(source);
  const sandboxModules = createSandboxModules(new Map());
  const unsupportedImports = [...new Set(runtimeImports)]
    .filter((moduleName) => !sandboxModules.has(moduleName))
    .toSorted();

  if (unsupportedImports.length > 0) {
    throw new Error(
      `Desktop preload bundle contains unsupported sandbox imports: ${unsupportedImports.join(", ")}`,
    );
  }

  for (const platform of preloadPlatforms) verifyExecutionOnPlatform(source, platform);
};

if (process.argv[1] && NodeURL.pathToFileURL(process.argv[1]).href === import.meta.url) {
  const preloadPath = process.argv[2] ?? new URL("../dist-electron/preload.cjs", import.meta.url);
  const source = await NodeFSP.readFile(preloadPath, "utf8");
  verifyPreloadBundle(source);
}
