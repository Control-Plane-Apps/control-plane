const STORAGE_KEY = "control-plane:sign-in:v1";
const PENDING = "pending:";

type MarkStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

// `crypto.randomUUID` is missing on plain http addresses.
function newMark(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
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
  const write = (mark: string | null) => {
    if (blocked) current = mark;
    else if (mark === null) storage().removeItem(STORAGE_KEY);
    else storage().setItem(STORAGE_KEY, mark);
  };
  /** The sign-in this page loaded under. Null before the first change. */
  const page = read();

  return {
    page,
    /** Whether this browser signed in anew since this page loaded, here or in another tab. */
    hasNewSignIn: () => {
      const mark = read();
      return mark !== page && !mark?.startsWith(PENDING);
    },
    /** Call before sending a pairing code. Throws when the change cannot be kept. */
    begin() {
      const before = read();
      const next = newMark();
      write(`${PENDING}${next}`);
      return {
        accepted: () => write(next),
        /** The server refused the code, so the earlier sign-in still stands. */
        refused: () => write(before),
      };
    },
  };
}

export const signInMark = createSignInMark(() => window.localStorage);

/** Labels a saved value with the sign-in it belongs to. */
export function sealSaved(mark: string | null, value: string): unknown {
  return mark === null ? value : { signIn: mark, value };
}

/** The saved value, or null when it belongs to another sign-in. */
export function openSaved(mark: string | null, saved: unknown): string | null {
  if (typeof saved === "string") return mark === null ? saved : null;
  if (typeof saved !== "object" || saved === null) return null;
  if (!("signIn" in saved) || !("value" in saved)) return null;
  return saved.signIn === mark && typeof saved.value === "string" ? saved.value : null;
}
