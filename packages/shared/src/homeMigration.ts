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

function publish(target: string, name: string) {
  try {
    NodeFS.symlinkSync(target, name, "dir");
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
    if (directory(name) !== target)
      throw new Error(`Conflicting home at ${name}`, { cause: error });
  }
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
  if (override || input.variant === "dev") {
    // An explicit, absent .cp would bypass the old reader's ownership check
    // and allow startup to initialize a second database.
    const explicit = override && NodePath.resolve(override.replace(/^~(?=[/\\]|$)/, () => parent));
    if (
      explicit &&
      NodePath.basename(explicit) === ".cp" &&
      sameHomeDirectory(NodePath.dirname(explicit), parent)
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

  const recordPath = NodePath.join(previous, "userdata", "home-migration.json");
  const raw = probe.readFileString(recordPath);
  const record = raw === undefined ? undefined : decodeRecord(raw);
  if (record?.state === "rolled-back" && record.from !== legacy) {
    if (!NodePath.isAbsolute(record.from)) throw new Error("Invalid rollback path");
    directory(NodePath.join(record.from, "userdata"));
    return read();
  }
  if (pinned) return read();
  const old = existing.get(legacy);
  const prior = existing.get(previous);
  if (
    old &&
    prior &&
    old !== prior &&
    !(record && (record.state === "fresh" || record.from === legacy))
  ) {
    throw new Error("Conflicting .t3 and .cplane homes");
  }
  const source = record?.state === "rolled-back" ? old : (prior ?? old ?? existing.get(cp));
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
      if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
      NodeFS.unlinkSync(owner);
      NodeFS.rmdirSync(data);
      NodeFS.rmdirSync(candidate);
      return prepareControlPlaneHome(input);
    }
    return prepareControlPlaneHome(input);
  }
  const marker = NodePath.join(source, "userdata", "cplane-owner");
  const owner = probe.readFileString(marker);
  if (owner === undefined) throw new Error(`Missing Control Plane owner at ${source}`);
  decodeOwner(owner);
  if (existing.has(cp) && existing.get(cp) !== source) throw new Error("Conflicting .cp home");
  if (!prior && entry(NodePath.join(source, "userdata", "home-migration.json"))) {
    throw new Error("Creating .cplane would activate an unexpected migration record");
  }
  if (old || prior || input.mode === "rollback") {
    const choice = read();
    if (directory(choice.baseDir) !== source) throw new Error("Missing compatibility path");
    if (input.mode === "rollback") return choice;
  }
  if (!prior) publish(source, previous);
  if (!old) publish(source, legacy);
  publish(source, cp);
  const choice = read();
  if (directory(choice.baseDir) !== source) throw new Error("Legacy reader selects another home");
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
