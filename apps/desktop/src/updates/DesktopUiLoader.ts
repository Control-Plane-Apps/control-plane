import * as NodeCrypto from "node:crypto";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

export interface VerifiedUi {
  readonly revision: string;
  readonly sequence: number;
  readonly compatible?: () => boolean;
  readonly directory: string;
  readonly filesSha256?: string;
  readonly files: ReadonlyMap<string, string>;
}

type Selection = { revision: string; sequence: number };
type State = {
  highest: number;
  active: Selection | null;
  previous: Selection | null;
};

const selection = ({ revision, sequence }: VerifiedUi): Selection => ({ revision, sequence });

function isSelection(value: Selection | null) {
  return (
    value === null || (typeof value?.revision === "string" && Number.isSafeInteger(value.sequence))
  );
}

export class DesktopUiLoaderError extends Schema.TaggedError<DesktopUiLoaderError>()(
  "DesktopUiLoaderError",
  { root: Schema.String, cause: Schema.Defect() },
) {
  override get message() {
    return `Could not open the signed UI selection in ${this.root}.`;
  }
}

/** The file services the signed UI loader and verifier read through. */
export interface UiFiles {
  readonly fs: FileSystem.FileSystem;
  readonly path: Path.Path;
}

/** Captures the Effect file services for the Promise-based IPC callers. */
export const uiFiles = Effect.all({ fs: FileSystem.FileSystem, path: Path.Path });

/** The Promise-based loader the protocol handler and window IPC share. */
export type UiLoader = Awaited<ReturnType<typeof createUiLoader>>;

// Only successful trials replace the startup selection. Keep the high-water
// mark on rollback so polling the same bad release cannot restart a trial.
export const openUiLoader = Effect.fn("desktop.ui.openUiLoader")(function* (
  root: string,
  verify: (revision: string) => Promise<VerifiedUi>,
) {
  const files = yield* uiFiles;
  return yield* Effect.tryPromise({
    try: () => createUiLoader(files, root, verify),
    catch: (cause) => new DesktopUiLoaderError({ root, cause }),
  });
});

async function createUiLoader(
  { fs, path }: UiFiles,
  root: string,
  verify: (revision: string) => Promise<VerifiedUi>,
) {
  const statePath = path.join(root, "selection.json");
  let state: State = { highest: 0, active: null, previous: null };
  const stored = await Effect.runPromise(
    fs
      .readFileString(statePath)
      .pipe(
        Effect.catch((error) =>
          error.reason._tag === "NotFound" ? Effect.succeed(null) : Effect.fail(error),
        ),
      ),
  );
  if (stored !== null) {
    state = JSON.parse(stored);
    if (
      !Number.isSafeInteger(state.highest) ||
      state.highest < 0 ||
      !isSelection(state.active) ||
      !isSelection(state.previous)
    )
      throw new Error("Invalid UI state");
  }

  const revisions = new Map<string, VerifiedUi>();
  // Crash recovery can race the atomic selection write, or the disk may be full.
  // Exclude failed revisions immediately, even if persistence fails.
  const failedRevisions = new Set<string>();
  let queue = Promise.resolve();
  function update(change: (current: State) => State, accept?: () => boolean) {
    const done = queue.then(async () => {
      const next = change(state);
      if (next === state) {
        accept?.();
        return;
      }
      const temp = statePath + "." + NodeCrypto.randomUUID();
      await Effect.runPromise(
        fs.writeFileString(temp, JSON.stringify(next), { flag: "wx", mode: 0o600 }),
      );
      // The queue and the temporary write can both outlive the trial.
      // Admit the atomic replacement only while its window still owns it.
      if (accept && !accept()) {
        await Effect.runPromise(fs.remove(temp));
        return;
      }
      await Effect.runPromise(fs.rename(temp, statePath));
      state = next;
    });
    queue = done.catch(() => undefined);
    return done;
  }

  async function load(revision: string) {
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(revision)) return null;
    const ui = await verify(revision).catch(() => null);
    if (ui?.revision !== revision || !Number.isSafeInteger(ui.sequence)) return null;
    const index = await readVerifiedFile(fs, path, ui, "index.html");
    if (!index?.toString().includes(`/__ui/${revision}/`)) return null;
    return ui;
  }

  for (const saved of [state.active, state.previous]) {
    if (!saved) continue;
    const ui = await load(saved.revision);
    if (ui && ui.sequence === saved.sequence) revisions.set(ui.revision, ui);
  }

  function current() {
    for (const saved of [state.active, state.previous]) {
      if (!saved || failedRevisions.has(saved.revision)) continue;
      const ui = revisions.get(saved.revision);
      if (ui && ui.compatible?.() !== false) return ui;
    }
    return null;
  }

  async function candidate(offered?: VerifiedUi | null) {
    try {
      const pointer = JSON.parse(
        await Effect.runPromise(fs.readFileString(path.join(root, "candidate.json"))),
      );
      if (
        typeof pointer.revision !== "string" ||
        pointer.revision === current()?.revision ||
        failedRevisions.has(pointer.revision)
      )
        return null;
      // The stage directory is immutable. Reuse the window's verified digests
      // while the pointer is unchanged. Serving still hashes every asset.
      const ui = offered?.revision === pointer.revision ? offered : await load(pointer.revision);
      return ui && ui.compatible?.() !== false && ui.sequence > state.highest ? ui : null;
    } catch {
      return null;
    }
  }

  return {
    current,
    load,
    candidate,
    drain: () => queue,
    eligible(ui: VerifiedUi) {
      return (
        ui.compatible?.() !== false &&
        !failedRevisions.has(ui.revision) &&
        (ui.sequence > state.highest || ui.revision === current()?.revision)
      );
    },
    pin(ui: VerifiedUi) {
      revisions.set(ui.revision, ui);
    },
    asset(revision: string, name: string) {
      const ui = revisions.get(revision);
      return ui ? readVerifiedFile(fs, path, ui, name) : null;
    },
    healthy(ui: VerifiedUi, accept?: () => boolean) {
      return update((s) => {
        if (
          ui.compatible?.() === false ||
          failedRevisions.has(ui.revision) ||
          ui.sequence <= s.highest
        )
          return s;
        const previous = current();
        return {
          highest: ui.sequence,
          active: selection(ui),
          previous: previous ? selection(previous) : null,
        };
      }, accept);
    },
    quarantined(revision: string, sequence: number) {
      return (
        failedRevisions.has(revision) &&
        state.highest === sequence &&
        state.active?.revision !== revision
      );
    },
    quarantine(ui: VerifiedUi) {
      failedRevisions.add(ui.revision);
      return update((s) => {
        const previous = s.previous?.revision === ui.revision ? null : s.previous;
        const failed = s.active?.revision === ui.revision;
        return {
          highest: Math.max(s.highest, ui.sequence),
          active: failed ? previous : s.active,
          previous: failed ? null : previous,
        };
      });
    },
  };
}

// Hash the bytes returned to Chromium, even if the staged tree changed
// after verification. Never serve a missing chunk from another revision.
async function readVerifiedFile(
  fs: FileSystem.FileSystem,
  path: Path.Path,
  ui: VerifiedUi,
  name: string,
) {
  const digest = ui.files.get(name);
  if (!digest) return null;
  const data = await Effect.runPromise(fs.readFile(path.join(ui.directory, name))).catch(
    () => null,
  );
  return data && NodeCrypto.createHash("sha256").update(data).digest("hex") === digest
    ? data
    : null;
}
