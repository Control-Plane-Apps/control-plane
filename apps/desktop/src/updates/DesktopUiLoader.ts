import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

export interface VerifiedUi {
  readonly revision: string;
  readonly sequence: number;
  readonly directory: string;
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

// Only successful trials replace the startup selection. Keep the high-water
// mark on rollback so polling the same bad release cannot restart a trial.
export async function openUiLoader(
  root: string,
  verify: (revision: string) => Promise<VerifiedUi>,
) {
  const statePath = NodePath.join(root, "selection.json");
  let state: State = { highest: 0, active: null, previous: null };
  try {
    state = JSON.parse(await NodeFSP.readFile(statePath, "utf8"));
    if (
      !Number.isSafeInteger(state.highest) ||
      state.highest < 0 ||
      !isSelection(state.active) ||
      !isSelection(state.previous)
    )
      throw new Error("Invalid UI state");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }

  const revisions = new Map<string, VerifiedUi>();
  let queue = Promise.resolve();
  function update(change: (current: State) => State) {
    const done = queue.then(async () => {
      const next = change(state);
      if (next === state) return;
      const temp = statePath + "." + NodeCrypto.randomUUID();
      await NodeFSP.writeFile(temp, JSON.stringify(next), { flag: "wx", mode: 0o600 });
      await NodeFSP.rename(temp, statePath);
      state = next;
    });
    queue = done.catch(() => undefined);
    return done;
  }

  async function load(revision: string) {
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(revision)) return null;
    const ui = await verify(revision).catch(() => null);
    if (ui?.revision !== revision || !Number.isSafeInteger(ui.sequence)) return null;
    const index = await readVerifiedFile(ui, "index.html");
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
      if (saved && revisions.has(saved.revision)) return revisions.get(saved.revision)!;
    }
    return null;
  }

  async function candidate() {
    try {
      const pointer = JSON.parse(
        await NodeFSP.readFile(NodePath.join(root, "candidate.json"), "utf8"),
      );
      if (typeof pointer.revision !== "string" || pointer.revision === current()?.revision)
        return null;
      const ui = await load(pointer.revision);
      return ui && ui.sequence > state.highest ? ui : null;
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
      return ui.sequence > state.highest || ui.revision === current()?.revision;
    },
    pin(ui: VerifiedUi) {
      revisions.set(ui.revision, ui);
    },
    asset(revision: string, name: string) {
      const ui = revisions.get(revision);
      return ui ? readVerifiedFile(ui, name) : null;
    },
    healthy(ui: VerifiedUi) {
      return update((s) => {
        if (ui.sequence <= s.highest) return s;
        const previous = current();
        return {
          highest: ui.sequence,
          active: selection(ui),
          previous: previous ? selection(previous) : null,
        };
      });
    },
    quarantine(ui: VerifiedUi) {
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
async function readVerifiedFile(ui: VerifiedUi, name: string) {
  const digest = ui.files.get(name);
  if (!digest) return null;
  const data = await NodeFSP.readFile(NodePath.join(ui.directory, name)).catch(() => null);
  return data && NodeCrypto.createHash("sha256").update(data).digest("hex") === digest
    ? data
    : null;
}
