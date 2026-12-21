// @effect-diagnostics nodeBuiltinImport:off - Exercise the native boundary with real files in isolated fixtures.
import * as NodeAssert from "node:assert/strict";
import { describe, it } from "@effect/vitest";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { stageIndependentRuntime } from "./IndependentRuntime.ts";

async function fixture() {
  const base = await NodeFSP.mkdtemp(
    NodePath.join(await NodeFSP.realpath(NodeOS.tmpdir()), "runtime-test-"),
  );
  const app = NodePath.join(base, "Example App.app");
  const executablePath = NodePath.join(app, "Contents/MacOS/Example App");
  const resources = NodePath.join(app, "Contents/Resources");
  const helper = "tools/helper";
  const archive = NodePath.join(resources, "server.asar");
  await NodeFSP.mkdir(NodePath.dirname(executablePath), { recursive: true });
  await NodeFSP.mkdir(NodePath.join(resources, "tools"), { recursive: true });
  await NodeFSP.writeFile(executablePath, "fake electron", { mode: 0o755 });
  await NodeFSP.writeFile(archive, "fake archive");
  await NodeFSP.writeFile(NodePath.join(resources, helper), "fake helper", { mode: 0o755 });
  await NodeFSP.symlink(helper, NodePath.join(resources, "helper"));
  return {
    app,
    resources,
    archive,
    input: {
      root: NodePath.join(base, "private"),
      version: "1.2.3-beta.1",
      executablePath,
      entryPath: NodePath.join(archive, "apps/server/dist/bin.mjs"),
    },
    async [Symbol.asyncDispose]() {
      await NodeFSP.rm(base, { recursive: true, force: true });
    },
  };
}

// Test collection needs the actual host that runs /bin/cp.
// oxlint-disable-next-line t3code/no-global-process-runtime
describe.runIf(process.platform === "darwin")("independent Mac runtime", () => {
  it("publishes once across racing starts and survives replacement of the source", async () => {
    await using f = await fixture();
    const [a, b] = await Promise.all([
      stageIndependentRuntime(f.input),
      stageIndependentRuntime(f.input),
    ]);
    NodeAssert.deepEqual(a, b);
    NodeAssert.deepEqual(await stageIndependentRuntime(f.input), a);
    NodeAssert.equal((await NodeFSP.stat(f.input.root)).mode & 0o777, 0o700);
    NodeAssert.equal((await NodeFSP.readdir(NodePath.join(f.input.root, "runtimes"))).length, 1);
    NodeAssert.equal(
      a.entryPath,
      NodePath.join(a.resourcesPath, "server.asar/apps/server/dist/bin.mjs"),
    );
    await NodeFSP.writeFile(f.archive, "updated");
    const next = await stageIndependentRuntime({ ...f.input, version: "1.2.4" });
    NodeAssert.notEqual(a.resourcesPath, next.resourcesPath);
    await NodeFSP.rm(f.app, { recursive: true });
    NodeAssert.equal(
      await NodeFSP.readFile(NodePath.join(a.resourcesPath, "server.asar"), "utf8"),
      "fake archive",
    );
    NodeAssert.equal(
      await NodeFSP.readFile(NodePath.join(next.resourcesPath, "server.asar"), "utf8"),
      "updated",
    );
    await NodeFSP.access(a.executablePath, NodeFSP.constants.X_OK);
    const helper = NodePath.join(a.resourcesPath, "helper");
    NodeAssert.equal(await NodeFSP.readlink(helper), "tools/helper");
    await NodeFSP.access(helper, NodeFSP.constants.X_OK);
  });

  it("handles unpacked entries and refuses to overwrite a damaged runtime", async () => {
    await using f = await fixture();
    const input = { ...f.input, entryPath: NodePath.join(f.resources, "server.mjs") };
    await NodeFSP.writeFile(input.entryPath, "original");
    const staged = await stageIndependentRuntime(input);
    NodeAssert.equal(await NodeFSP.readFile(staged.entryPath, "utf8"), "original");
    await NodeFSP.writeFile(staged.entryPath, "damaged");
    await NodeAssert.rejects(stageIndependentRuntime(input));
    NodeAssert.equal(await NodeFSP.readFile(staged.entryPath, "utf8"), "damaged");
  });

  it("rejects unsafe paths and permissions", async () => {
    await using f = await fixture();
    for (const overrides of [
      { version: "../bad" },
      { entryPath: f.input.executablePath },
      { root: NodePath.join(f.app, "runtime") },
    ]) {
      await NodeAssert.rejects(stageIndependentRuntime({ ...f.input, ...overrides }));
    }
    await NodeFSP.symlink(f.resources, f.input.root);
    await NodeAssert.rejects(stageIndependentRuntime(f.input));
    await NodeFSP.unlink(f.input.root);
    await NodeFSP.mkdir(f.input.root);
    await NodeFSP.chmod(f.input.root, 0o755);
    await NodeAssert.rejects(stageIndependentRuntime(f.input));
  });

  it("discards failed staging and rejects redirected published executables", async () => {
    await using f = await fixture();
    const escape = NodePath.join(f.resources, "escape");
    await NodeFSP.symlink(f.archive, escape);
    await NodeAssert.rejects(stageIndependentRuntime(f.input));
    NodeAssert.deepEqual(await NodeFSP.readdir(NodePath.join(f.input.root, "runtimes")), []);
    await NodeFSP.unlink(escape);
    const staged = await stageIndependentRuntime(f.input);
    await NodeFSP.unlink(staged.executablePath);
    await NodeFSP.symlink(f.input.executablePath, staged.executablePath);
    await NodeAssert.rejects(stageIndependentRuntime(f.input));
  });
});
