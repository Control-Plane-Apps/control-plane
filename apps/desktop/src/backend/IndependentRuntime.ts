// @effect-diagnostics nodeBuiltinImport:off - Native service ownership uses OS processes and filesystem locks.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

// Electron presents archives as directories. Staging must see the physical files,
// including during recursive cleanup, without changing process.noAsar globally.
const fs = process.versions.electron
  ? (NodeModule.createRequire(process.execPath)("original-fs") as typeof NodeFS).promises
  : NodeFS.promises;

function contains(parent: string, child: string) {
  const relative = NodePath.relative(parent, child);
  return (
    relative !== ".." && !relative.startsWith(`..${NodePath.sep}`) && !NodePath.isAbsolute(relative)
  );
}

function missing(error: NodeJS.ErrnoException) {
  if (error.code !== "ENOENT") throw error;
  return undefined;
}

async function privateDirectory(directory: string) {
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  await checkPrivate(directory);
}

async function checkPrivate(directory: string) {
  const stat = await fs.lstat(directory);
  if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0) {
    throw new Error(`Unsafe runtime directory: ${directory}`);
  }
}

async function checkLinks(bundle: string) {
  const entries = await fs.readdir(bundle, { recursive: true, withFileTypes: true });
  for (const entry of entries) {
    if (entry.isSymbolicLink()) {
      const link = NodePath.join(entry.parentPath, entry.name);
      const target = await fs.readlink(link);
      if (NodePath.isAbsolute(target) || !contains(bundle, await fs.realpath(link))) {
        throw new Error(`Nonportable runtime link: ${link}`);
      }
    } else if (!entry.isDirectory() && !entry.isFile()) {
      throw new Error(`Unexpected runtime file: ${entry.name}`);
    }
  }
}

export async function stageIndependentRuntime(input: {
  root: string;
  executablePath: string;
  entryPath: string;
  version: string;
}): Promise<{ executablePath: string; entryPath: string; resourcesPath: string }> {
  const { root, executablePath, entryPath, version } = input;
  if (
    // The native copy command requires the real host platform.
    // oxlint-disable-next-line t3code/no-global-process-runtime
    process.platform !== "darwin" ||
    !/^[a-zA-Z0-9][a-zA-Z0-9.+_-]{0,79}$/.test(version) ||
    [root, executablePath, entryPath].some(
      (value) =>
        !NodePath.isAbsolute(value) || NodePath.resolve(value) !== value || value.includes("\0"),
    )
  ) {
    throw new Error("Invalid Mac runtime staging parameters");
  }

  const source = NodePath.dirname(NodePath.dirname(NodePath.dirname(executablePath)));
  const executable = NodePath.relative(source, executablePath);
  const resources = NodePath.join("Contents", "Resources");
  const entry = NodePath.relative(source, entryPath);
  if (
    !source.endsWith(".app") ||
    NodePath.dirname(executable) !== "Contents/MacOS" ||
    !entry.startsWith(resources + NodePath.sep) ||
    contains(source, root)
  ) {
    throw new Error("Expected a Mac app executable and bundled backend entry");
  }

  // Only the prefix through the archive exists on disk. Preserve the entire
  // virtual suffix for Electron when constructing the launch arguments.
  const parts = entry.split(NodePath.sep);
  const archive = parts.findIndex((part) => part.endsWith(".asar"));
  const physicalEntry = archive < 0 ? entry : parts.slice(0, archive + 1).join(NodePath.sep);

  async function inspect(bundle: string) {
    const identity: string[] = [];
    for (const relative of ["", executable, physicalEntry]) {
      const file = NodePath.join(bundle, relative);
      const stat = await fs.lstat(file, { bigint: true });
      if (
        (relative ? !stat.isFile() || !stat.size : !stat.isDirectory()) ||
        (await fs.realpath(file)) !== file
      ) {
        throw new Error(`Invalid runtime component: ${file}`);
      }
      identity.push([stat.dev, stat.ino, stat.size, stat.ctimeNs].join(":"));
    }
    await fs.access(NodePath.join(bundle, executable), NodeFS.constants.X_OK);
    await fs.access(NodePath.join(bundle, physicalEntry), NodeFS.constants.R_OK);
    return identity.join("/");
  }

  const bundleName = NodePath.basename(source);
  const canonicalSource = NodePath.join(await fs.realpath(NodePath.dirname(source)), bundleName);
  const identity = await inspect(canonicalSource);
  // Resolve existing ancestors before creating anything, including when a
  // parent aliases the source bundle through a symlink.
  let ancestor = root;
  while (!(await fs.stat(ancestor).catch(missing))) {
    ancestor = NodePath.dirname(ancestor);
  }
  if (contains(canonicalSource, await fs.realpath(ancestor))) {
    throw new Error("Cannot stage inside the source app");
  }
  await privateDirectory(root);
  const runtimes = NodePath.join(await fs.realpath(root), "runtimes");
  await privateDirectory(runtimes);
  const key = NodeCrypto.createHash("sha256")
    .update(JSON.stringify([version, bundleName, executable, physicalEntry, identity]))
    .digest("hex")
    .slice(0, 24);
  const destination = NodePath.join(runtimes, `${version}-${key}`);
  const bundle = NodePath.join(destination, bundleName);

  const existing = await fs.lstat(destination).catch(missing);
  if (!existing) {
    const temporary = await fs.mkdtemp(NodePath.join(runtimes, ".stage-"));
    let published = false;
    try {
      const copy = NodePath.join(temporary, bundleName);
      await NodeUtil.promisify(NodeChildProcess.execFile)(
        "/bin/cp",
        ["-cRP", canonicalSource, copy],
        { env: {} },
      );
      const copyIdentity = await inspect(copy);
      await checkLinks(copy);
      // Keep the completion record outside the signed bundle. Never repair
      // or remove a published directory that a service may still be using.
      await fs.writeFile(NodePath.join(temporary, "ready"), copyIdentity, {
        flag: "wx",
        mode: 0o600,
      });
      if ((await inspect(canonicalSource)) !== identity) {
        throw new Error("Source app changed during runtime staging");
      }
      try {
        await fs.rename(temporary, destination);
        published = true;
      } catch (error) {
        // Concurrent publishers race only on a nonempty version directory.
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== "ENOTEMPTY" && code !== "EEXIST") throw error;
      }
    } finally {
      if (!published) await fs.rm(temporary, { recursive: true, force: true });
    }
  }
  await checkPrivate(destination);
  const ready = NodePath.join(destination, "ready");
  if (
    !(await fs.lstat(ready)).isFile() ||
    (await fs.readFile(ready, "utf8")) !== (await inspect(bundle))
  ) {
    throw new Error("Published runtime has changed");
  }
  return {
    executablePath: NodePath.join(bundle, executable),
    entryPath: NodePath.join(bundle, entry),
    resourcesPath: NodePath.join(bundle, resources),
  };
}
