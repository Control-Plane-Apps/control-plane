import { DatabaseSync } from "node:sqlite";
// node scripts/stage-desktop-ui.mjs BUNDLE DESKTOP_UI_ROOT VERSION PUBLIC_KEY
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { openSignedUi } from "../apps/desktop/src/updates/DesktopUiSignature.ts";
import { pathToFileURL } from "node:url";

export async function stageDesktopUi(source, root, version, pin) {
  const { revision } = JSON.parse(await fs.readFile(path.join(source, "manifest.json"), "utf8"));
  if (typeof revision !== "string" || !/^[a-f0-9]{40}$/.test(revision))
    throw Error("Invalid revision");
  const revisions = path.join(root, "revisions");
  await fs.mkdir(revisions, { recursive: true });
  const lock = new DatabaseSync(path.join(root, "stage.sqlite"));
  try {
    lock.exec("BEGIN EXCLUSIVE");
    const scratch = await fs.mkdtemp(path.join(root, ".incoming-"));
    try {
      const bundle = path.join(scratch, "revisions", revision);
      await fs.cp(source, bundle, { recursive: true });
      const pointer = path.join(scratch, "candidate.json");
      await fs.writeFile(pointer, JSON.stringify({ revision }));
      const trial = await openSignedUi({ root: scratch, version }, pin);
      const ui = await trial?.candidate();
      if (!ui) throw Error("Invalid UI bundle");
      const loader = await openSignedUi({ root, version }, pin);
      const pending = await loader?.candidate();
      if (
        !loader ||
        !loader.eligible(ui) ||
        loader.current()?.revision === revision ||
        (pending && pending.sequence >= ui.sequence && pending.revision !== revision)
      )
        throw Error("Stale UI bundle");
      const target = path.join(revisions, revision);
      try {
        await fs.rename(bundle, target);
      } catch (error) {
        // A prior transfer may have finished before the pointer was replaced.
        if (!["EEXIST", "ENOTEMPTY"].includes(error.code)) throw error;
        for (const file of ["manifest.json", "manifest.sig"]) {
          if (
            !(await fs.readFile(path.join(bundle, file))).equals(
              await fs.readFile(path.join(target, file)),
            )
          )
            throw Error("Conflicting revision");
        }
        if (!(await loader.load(revision))) throw Error("Damaged installed revision");
      }
      await fs.rename(pointer, path.join(root, "candidate.json"));
      return revision;
    } finally {
      await fs.rm(scratch, { recursive: true, force: true });
    }
  } finally {
    lock.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [source, root, version, key] = process.argv.slice(2);
  console.log(await stageDesktopUi(source, root, version, await fs.readFile(key, "utf8")));
}
