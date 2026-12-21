// @effect-diagnostics nodeBuiltinImport:off - synchronous bootstrap before Electron ready.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import {
  CplaneOwnerMarker,
  HOME_ENV_NAMES,
  HomeMigrationRecord,
  resolveHomeSync,
  type HomeProbe,
  type HomeResolution,
} from "./home.ts";

const decodeOwner = Schema.decodeUnknownSync(Schema.fromJsonString(CplaneOwnerMarker));
const decodeRecord = Schema.decodeUnknownSync(Schema.fromJsonString(HomeMigrationRecord));
const encodeOwner = Schema.encodeSync(Schema.fromJsonString(CplaneOwnerMarker));

const entry = (name: string) => NodeFS.lstatSync(name, { throwIfNoEntry: false });
const probe: HomeProbe = {
  exists: (name) => NodeFS.statSync(name, { throwIfNoEntry: false }) !== undefined,
  isSymbolicLink: (name) => entry(name)?.isSymbolicLink() ?? false,
  fileIdentity: (name) => NodeFS.statSync(name, { throwIfNoEntry: false }),
  readFileString(name) {
    const info = entry(name);
    if (!info) return undefined;
    if (!info.isFile() || info.size > 65536) throw new Error(`Unsafe home metadata: ${name}`);
    return NodeFS.readFileSync(name, "utf8");
  },
};

function directory(name: string) {
  const real = NodeFS.realpathSync(name);
  if (!NodeFS.statSync(real).isDirectory()) throw new Error(`Expected a directory at ${name}`);
  return real;
}

function linksUnavailable(error: unknown) {
  return (
    error instanceof Error &&
    "code" in error &&
    ["EPERM", "ENOTSUP", "EOPNOTSUPP", "ENOSYS"].includes(String(error.code))
  );
}

function publish(target: string, name: string) {
  try {
    NodeFS.symlinkSync(target, name, "dir");
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
    if (!sameHomeDirectory(directory(name), target))
      throw new Error(`Conflicting home at ${name}`, { cause: error });
  }
}

// Older desktop builds hash the path selected before canonicalizing aliases.
export function desktopHomeIdentity(baseDir: string): string {
  if (![".cp", ".t3", ".cplane"].includes(NodePath.basename(baseDir))) return baseDir;
  const data = NodePath.join(baseDir, "userdata");
  if (entry(data)?.isSymbolicLink()) NodeFS.realpathSync(data);
  const homeDirectory = NodePath.dirname(baseDir);
  const selected = resolveHomeSync({ homeDirectory, env: {}, join: NodePath.join }, probe);
  return sameHomeDirectory(baseDir, selected.baseDir) ||
    sameHomeDirectory(data, NodePath.join(selected.baseDir, "userdata"))
    ? selected.baseDir
    : baseDir;
}

type MigrationInput = Omit<Parameters<typeof resolveHomeSync>[0], "join"> & {
  readonly version: string;
  readonly mode: "migrate" | "rollback";
};

/**
 * Call before any default-home writer starts, with a trusted, stable parent.
 * Each link is published without replacement. A restart fills missing links.
 * Rollback keeps them and returns the old reader's choice, never a snapshot.
 * No protection against concurrent replacement of existing directories or
 * incompatible database schema changes. Stop startup on any error.
 */
export function prepareControlPlaneHome(input: MigrationInput): HomeResolution {
  if (!NodePath.isAbsolute(input.homeDirectory))
    throw new Error("Absolute home directory required");
  const parent = directory(input.homeDirectory);
  const legacy = NodePath.join(parent, ".t3");
  const previous = NodePath.join(parent, ".cplane");
  const cp = NodePath.join(parent, ".cp");
  const read = () =>
    resolveHomeSync({ ...input, homeDirectory: parent, join: NodePath.join }, probe);
  const override = [input.homeDir, ...HOME_ENV_NAMES.map((key) => input.env[key])]
    .map((value) => value?.trim())
    .find(Boolean);
  const recordPath = NodePath.join(previous, "userdata", "home-migration.json");
  if (override || input.variant === "dev") {
    // An explicit, absent .cp would bypass the old reader's ownership check
    // and allow startup to initialize a second database.
    const explicit = override && NodePath.resolve(override.replace(/^~(?=[/\\]|$)/, () => parent));
    if (explicit && sameHomeDirectory(explicit, legacy)) {
      // A record may redirect an inherited legacy override. Never silently
      // ignore an unreadable decision and reopen the pre-move database.
      const raw = probe.readFileString(recordPath);
      if (raw !== undefined) decodeRecord(raw);
    }
    if (
      explicit &&
      ((NodePath.basename(explicit) === ".cp" &&
        sameHomeDirectory(NodePath.dirname(explicit), parent)) ||
        sameHomeDirectory(explicit, cp))
    ) {
      const target = directory(cp);
      const compatible = prepareControlPlaneHome({
        homeDirectory: parent,
        env: {},
        version: input.version,
        mode: "rollback",
      });
      if (directory(compatible.baseDir) !== target)
        throw new Error("Conflicting explicit .cp home");
    }
    return read();
  }

  const roots = [previous, legacy, cp];
  const existing = new Map<string, string>();
  let pinned = false;
  for (const name of roots) {
    if (!entry(name)) continue;
    const target = directory(name);
    const data = NodePath.join(name, "userdata");
    if (entry(data)) directory(data);
    if (
      target !== name &&
      !roots.includes(target) &&
      !(
        NodePath.dirname(target) === parent &&
        /^\.cp-home-[\w-]{6}$/.test(NodePath.basename(target))
      )
    ) {
      if (name === legacy) pinned = true;
      else throw new Error(`Unexpected home link: ${name}`);
    }
    if (entry(data)?.isSymbolicLink()) {
      if (name === legacy) pinned = true;
      else throw new Error(`Unexpected userdata link: ${data}`);
    }
    existing.set(name, target);
  }

  const raw = probe.readFileString(recordPath);
  const record = raw === undefined ? undefined : decodeRecord(raw);
  const cpRoot = existing.get(cp);
  const ownerAt = (root: string) => {
    const owner = probe.readFileString(NodePath.join(root, "userdata", "cplane-owner"));
    return owner === undefined ? undefined : decodeOwner(owner);
  };
  const cpOwner = cpRoot ? ownerAt(cpRoot) : undefined;
  const compatibleChoice = () => {
    const choice = read();
    if (
      cpRoot &&
      !cpOwner &&
      (sameHomeDirectory(choice.baseDir, cp) ||
        sameHomeDirectory(NodePath.join(choice.baseDir, "userdata"), NodePath.join(cp, "userdata")))
    ) {
      throw new Error("Cannot verify Control Plane ownership of .cp");
    }
    return choice;
  };
  if (record?.state === "rolled-back" && record.from !== legacy) {
    if (!NodePath.isAbsolute(record.from)) throw new Error("Invalid rollback path");
    directory(NodePath.join(record.from, "userdata"));
    return compatibleChoice();
  }
  if (pinned) return compatibleChoice();
  const old = existing.get(legacy);
  const prior = existing.get(previous);
  if (
    old &&
    prior &&
    !sameHomeDirectory(old, prior) &&
    !(record && (record.state === "fresh" || record.from === legacy))
  ) {
    throw new Error("Conflicting .t3 and .cplane homes");
  }
  const source = record?.state === "rolled-back" ? old : (prior ?? old ?? cpRoot);
  if (!source) {
    if (record) throw new Error("Missing rollback source");
    if (input.mode === "rollback") return read();
    // Publish only a fully marked home. Parallel fresh starts race on the
    // first link, so no writer ever opens a losing candidate.
    const candidate = NodeFS.mkdtempSync(NodePath.join(parent, ".cp-home-"));
    const data = NodePath.join(candidate, "userdata");
    NodeFS.mkdirSync(data, { mode: 0o700 });
    const owner = NodePath.join(data, "cplane-owner");
    NodeFS.writeFileSync(
      owner,
      encodeOwner({
        app: "control-plane",
        version: input.version,
        at: DateTime.formatIso(DateTime.nowUnsafe()),
      }),
      { flag: "wx", mode: 0o600 },
    );
    try {
      // An old process may already have selected the absent .t3. Claim that
      // name first so its first mkdir either wins or follows our link.
      NodeFS.symlinkSync(candidate, legacy, "dir");
    } catch (error) {
      const unsupported = linksUnavailable(error);
      if (!unsupported && !(error instanceof Error && "code" in error && error.code === "EEXIST"))
        throw error;
      NodeFS.unlinkSync(owner);
      NodeFS.rmdirSync(data);
      NodeFS.rmdirSync(candidate);
      if (unsupported) {
        // Claim the old default before re-reading, just like an older writer.
        NodeFS.mkdirSync(legacy, { recursive: true, mode: 0o700 });
      }
      return prepareControlPlaneHome(input);
    }
    return prepareControlPlaneHome(input);
  }
  const owner = source === cpRoot ? cpOwner : ownerAt(source);
  if (cpRoot && !sameHomeDirectory(cpRoot, source)) {
    if (cpOwner || entry(NodePath.join(cp, "userdata"))) throw new Error("Conflicting .cp home");
    // A foreign .cp occupies the alias. Never claim it or write into it.
    return compatibleChoice();
  }
  if (!owner) {
    // Older versions wrote the marker best-effort. Preserve their selection
    // without claiming an unmarked home or publishing any aliases.
    if (cpRoot) throw new Error("Missing Control Plane owner at .cp");
    const choice = compatibleChoice();
    if (!sameHomeDirectory(choice.baseDir, source)) throw new Error("Missing compatibility path");
    return choice;
  }
  if (!prior && entry(NodePath.join(source, "userdata", "home-migration.json"))) {
    throw new Error("Creating .cplane would activate an unexpected migration record");
  }
  if (old || prior || input.mode === "rollback") {
    const choice = read();
    if (!sameHomeDirectory(choice.baseDir, source)) throw new Error("Missing compatibility path");
    if (input.mode === "rollback") return choice;
  }
  try {
    // Claim the old writer's default before exposing .cplane to old readers.
    if (!old) publish(source, legacy);
    if (!prior) publish(source, previous);
    if (!cpRoot) publish(source, cp);
  } catch (error) {
    if (!linksUnavailable(error)) throw error;
    const choice = compatibleChoice();
    if (!sameHomeDirectory(choice.baseDir, source)) throw error;
    return choice;
  }
  const choice = read();
  if (!sameHomeDirectory(choice.baseDir, source))
    throw new Error("Legacy reader selects another home");
  return { ...choice, baseDir: cp };
}

/** Normalize the selected override once, including desktop environment values. */
export function prepareStartupHome(input: Omit<MigrationInput, "mode">): HomeResolution {
  const absolute = (value?: string) => {
    const path = value?.trim();
    return path
      ? NodePath.resolve(path.replace(/^~(?=[/\\]|$)/, () => input.homeDirectory))
      : undefined;
  };
  return prepareControlPlaneHome({
    ...input,
    homeDir: absolute(input.homeDir),
    env: {
      CPLANE_HOME: absolute(input.env.CPLANE_HOME),
      CP_HOME: absolute(input.env.CP_HOME),
      T3CODE_HOME: absolute(input.env.T3CODE_HOME),
    },
    mode: "migrate",
  });
}

/** Keep missing paths comparable while recognizing existing directory aliases. */
export function sameHomeDirectory(left: string, right: string): boolean {
  if (NodePath.resolve(left) === NodePath.resolve(right)) return true;
  const a = NodeFS.statSync(left, { bigint: true, throwIfNoEntry: false });
  const b = NodeFS.statSync(right, { bigint: true, throwIfNoEntry: false });
  return (
    !!a?.isDirectory() && !!b?.isDirectory() && a.ino !== 0n && a.ino === b.ino && a.dev === b.dev
  );
}
