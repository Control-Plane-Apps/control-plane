import * as NodeSqlite from "node:sqlite";
// node scripts/stage-desktop-ui.mjs BUNDLE DESKTOP_UI_ROOT VERSION PUBLIC_KEY [SERVER_VERSION]
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import { openSignedUi } from "../apps/desktop/src/updates/DesktopUiSignature.ts";
import * as NodeURL from "node:url";

// The loader keeps the Node file services it captured, so it stays usable as a
// Promise API after the Effect that opened it has finished.
export const openLoader = (root, version, pin, serverVersion) =>
  Effect.runPromise(openSignedUi({ root, version, serverVersion }, pin).pipe(
    Effect.provide(NodeServices.layer),
  ));

export async function stageDesktopUi(source, root, version, pin, serverVersion = version, beforePromotion) {
  const { revision } = JSON.parse(
    await NodeFSP.readFile(NodePath.join(source, "manifest.json"), "utf8"),
  );
  if (typeof revision !== "string" || !/^[a-f0-9]{40}$/.test(revision))
    throw Error("Invalid revision");
  const revisions = NodePath.join(root, "revisions");
  await NodeFSP.mkdir(revisions, { recursive: true });
  const lock = new NodeSqlite.DatabaseSync(NodePath.join(root, "stage.sqlite"));
  try {
    lock.exec("BEGIN EXCLUSIVE");
    const scratch = await NodeFSP.mkdtemp(NodePath.join(root, ".incoming-"));
    try {
      const bundle = NodePath.join(scratch, "revisions", revision);
      await NodeFSP.cp(source, bundle, { recursive: true });
      const pointer = NodePath.join(scratch, "candidate.json");
      await NodeFSP.writeFile(pointer, JSON.stringify({ revision }));
      const trial = await openLoader(scratch, version, pin, serverVersion);
      const ui = await trial?.candidate();
      if (!ui) throw Error("Invalid UI bundle");
      const loader = await openLoader(root, version, pin, serverVersion);
      const pending = await loader?.candidate();
      if (
        !loader ||
        !loader.eligible(ui) ||
        loader.current()?.revision === revision ||
        (pending && pending.sequence >= ui.sequence && pending.revision !== revision)
      )
        throw Error("Stale UI bundle");
      const target = NodePath.join(revisions, revision);
      try {
        await NodeFSP.rename(bundle, target);
      } catch (error) {
        // A prior transfer may have finished before the pointer was replaced.
        if (!["EEXIST", "ENOTEMPTY"].includes(error.code)) throw error;
        for (const file of ["manifest.json", "manifest.sig"]) {
          if (
            !(await NodeFSP.readFile(NodePath.join(bundle, file))).equals(
              await NodeFSP.readFile(NodePath.join(target, file)),
            )
          )
            throw Error("Conflicting revision", { cause: error });
        }
        if (!(await loader.load(revision)))
          throw Error("Damaged installed revision", { cause: error });
      }
      if (beforePromotion) await beforePromotion(target, ui);
      await NodeFSP.rename(pointer, NodePath.join(root, "candidate.json"));
      return revision;
    } finally {
      await NodeFSP.rm(scratch, { recursive: true, force: true });
    }
  } finally {
    lock.close();
  }
}

async function main() {
  const args = process.argv.slice(2);
  const [source, root, version, key, serverVersion] = args;
  if (source === "receive" || source === "observe") {
    // Trusted host transport supplies local paths and live policy, never the sender.
    const { receiveDesktopUi, observeDesktopUi } = await import("./lib/desktop-ui-job.mjs");
    const [, bundle, destination, policyDirectory] = args;
    let input = "";
    for await (const chunk of process.stdin.setEncoding("utf8")) input += chunk;
    const request = JSON.parse(input);
    const operation = source === "receive" ? receiveDesktopUi : observeDesktopUi;
    console.log(JSON.stringify(await operation(request, bundle, destination, policyDirectory)));
  } else {
    const pin = await NodeFSP.readFile(key, "utf8");
    console.log(await stageDesktopUi(source, root, version, pin, serverVersion));
  }
}

if (process.argv[1] && import.meta.url === NodeURL.pathToFileURL(process.argv[1]).href) {
  void main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
