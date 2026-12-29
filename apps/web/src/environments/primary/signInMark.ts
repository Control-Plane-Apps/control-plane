const STORAGE_KEY = "control-plane:sign-in:v1";
const PENDING = "pending:";

type MarkStorage = Pick<Storage, "getItem" | "setItem">;

// `crypto.randomUUID` is missing on plain http addresses.
function newMark(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

/** The mark while codes are being checked: each code's own mark, and the sign-in they may replace. */
function pendingMark(codes: ReadonlyArray<string>, standing: string): string {
  return `${PENDING}${codes.join(",")}|${standing}`;
}

/** A page under such a mark cannot tell which sign-in it has, so it opens nothing saved. */
export function isPendingMark(mark: string): boolean {
  return mark.startsWith(PENDING);
}

function readPending(mark: string): { codes: ReadonlyArray<string>; standing: string } {
  if (!mark.startsWith(PENDING)) return { codes: [], standing: mark };
  const [codes = "", standing = newMark()] = mark.slice(PENDING.length).split("|");
  return { codes: codes.split(","), standing };
}

/**
 * Tells one sign-in of this browser from the next, so content saved under an
 * earlier one never shows. The server does not say which session this is, but
 * every new sign-in goes through this app, which changes the mark. The mark is
 * a random name, not a credential, and proves nothing to a server.
 *
 * It changes before the pairing code is sent. If the app stops midway, the old
 * content stays hidden even though the outcome is unknown.
 */
export function createSignInMark(storage: () => MarkStorage) {
  let blocked = false;
  let current: string | null = null;
  const read = (): string | null => {
    if (blocked) return current;
    try {
      return storage().getItem(STORAGE_KEY);
    } catch {
      // Without storage each load is its own sign-in, so nothing saved shows.
      blocked = true;
      current = newMark();
      return current;
    }
  };
  const write = (mark: string) => {
    if (blocked) current = mark;
    else storage().setItem(STORAGE_KEY, mark);
  };
  // Nothing says whose sign-in unmarked content belongs to, so a browser without
  // a mark gets a new one and everything saved before it stays hidden.
  if (read() === null) {
    try {
      storage().setItem(STORAGE_KEY, newMark());
    } catch {
      // Handled below, like storage that accepts a value without keeping it.
    }
    if (read() === null) {
      blocked = true;
      current = newMark();
    }
  }
  /** The sign-in this page loaded under. */
  const page = read() ?? newMark();

  return {
    page,
    /**
     * Whether this page's sign-in still stands. False from before a new pairing
     * code is sent, in every tab, so a page that has not loaded again yet can
     * stop itself from acting under the new sign-in.
     */
    isCurrent: () => read() === page,
    /** Whether this browser signed in anew since this page loaded, here or in another tab. */
    hasNewSignIn: () => {
      const mark = read();
      return mark !== page && !mark?.startsWith(PENDING);
    },
    /** Call before sending a pairing code. Throws when the change cannot be kept. */
    begin() {
      const before = readPending(read() ?? page);
      const next = newMark();
      write(pendingMark([...before.codes, next], before.standing));
      return {
        accepted: () => write(next),
        /**
         * The server refused the code. The earlier sign-in stands again only if
         * no other tab paired meanwhile and none is still waiting for an answer.
         */
        refused: () => {
          const { codes, standing } = readPending(read() ?? page);
          if (!codes.includes(next)) return;
          const waiting = codes.filter((code) => code !== next);
          write(waiting.length > 0 ? pendingMark(waiting, standing) : standing);
        },
      };
    },
  };
}

export const signInMark = createSignInMark(() => window.localStorage);

/** Labels a saved value with the sign-in it belongs to. */
export function sealSaved(mark: string, value: string): unknown {
  return { signIn: mark, value };
}

/** The saved value, or null unless it is known to belong to this sign-in. */
export function openSaved(mark: string, saved: unknown): string | null {
  if (isPendingMark(mark)) return null;
  if (typeof saved !== "object" || saved === null) return null;
  if (!("signIn" in saved) || !("value" in saved)) return null;
  return saved.signIn === mark && typeof saved.value === "string" ? saved.value : null;
}
