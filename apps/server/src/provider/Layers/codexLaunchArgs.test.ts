import * as NodeAssert from "node:assert/strict";

import { describe, it } from "vite-plus/test";

import {
  codexAppServerArgs,
  codexDirectMcpToolArgs,
  codexSupportsOmitToolsFrom,
  codexExecLaunchArgs,
  resolveCodexLaunchArgs,
} from "./codexLaunchArgs.ts";

describe("resolveCodexLaunchArgs", () => {
  it("uses T3CODE_CODEX_LAUNCH_ARGS before configured settings", () => {
    NodeAssert.equal(
      resolveCodexLaunchArgs(" --strict-config ", { T3CODE_CODEX_LAUNCH_ARGS: "--enable foo" }),
      "--enable foo",
    );
  });

  it("uses configured settings when T3CODE_CODEX_LAUNCH_ARGS is empty", () => {
    NodeAssert.equal(
      resolveCodexLaunchArgs(" --strict-config ", { T3CODE_CODEX_LAUNCH_ARGS: "   " }),
      "--strict-config",
    );
  });

  it("ignores whitespace-only environment values", () => {
    NodeAssert.equal(resolveCodexLaunchArgs("", { T3CODE_CODEX_LAUNCH_ARGS: "   " }), "");
  });
});

describe("codexAppServerArgs", () => {
  it("returns the app-server command for empty launch args", () => {
    NodeAssert.deepStrictEqual(codexAppServerArgs(""), ["app-server"]);
  });

  it("appends parsed launch args after app-server", () => {
    NodeAssert.deepStrictEqual(codexAppServerArgs("--strict-config --enable foo"), [
      "app-server",
      "--strict-config",
      "--enable",
      "foo",
    ]);
  });
});

describe("codexExecLaunchArgs", () => {
  it("keeps shared codex flags and omits app-server-only flags", () => {
    NodeAssert.deepStrictEqual(
      codexExecLaunchArgs('--strict-config --enable foo --listen off --config model="gpt 5"'),
      ["--strict-config", "--enable", "foo", "--config", "model=gpt 5"],
    );
  });

  it("does not pair value-taking flags with adjacent flags", () => {
    NodeAssert.deepStrictEqual(codexExecLaunchArgs("--config --strict-config --enable --disable"), [
      "--strict-config",
    ]);
  });
});

describe("codexDirectMcpToolArgs", () => {
  it("lists a server's tools directly only on Codex versions that accept the key", () => {
    NodeAssert.equal(codexSupportsOmitToolsFrom("0.173.0"), true);
    NodeAssert.equal(codexSupportsOmitToolsFrom("0.177.1"), true);
    NodeAssert.equal(codexSupportsOmitToolsFrom("1.0.0"), true);
    NodeAssert.equal(codexSupportsOmitToolsFrom("0.172.9"), false);
    NodeAssert.equal(codexSupportsOmitToolsFrom("0.99.0"), false);
    NodeAssert.equal(codexSupportsOmitToolsFrom(undefined), false);
    NodeAssert.equal(codexSupportsOmitToolsFrom("dev"), false);
    NodeAssert.deepStrictEqual(codexDirectMcpToolArgs("cplane", "0.177.1"), [
      "-c",
      'mcp_servers.cplane.omit_tools_from=["code_mode","deferred"]',
    ]);
    NodeAssert.deepStrictEqual(codexDirectMcpToolArgs("cplane", null), []);
  });
});
