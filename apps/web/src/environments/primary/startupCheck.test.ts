import { EnvironmentId } from "@cp/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { readRememberedPrimary, rememberPrimary } from "./rememberedPrimary";
import { createStartupCheck, type StartupState } from "./startupCheck";

const SERVER = "http://server/";
const MARK = "mark";
const HOME = { environmentId: EnvironmentId.make("env-home"), label: "Home" };
const OTHER = { environmentId: EnvironmentId.make("env-other"), label: "Other" };
const SIGNED_IN = { status: "authenticated" };
const SIGNED_OUT = { status: "requires-auth" };

function memoryStorage() {
  const values = new Map<string, string>();
  return {
    values,
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
    removeItem: (key: string) => void values.delete(key),
  };
}

const unreachable = () => Promise.reject(new TypeError("Failed to fetch"));
const never = () => new Promise<never>(() => {});

function start(input: {
  readonly signIn?: () => Promise<{ status: string }>;
  readonly identity?: () => Promise<typeof HOME>;
  readonly remembered?: boolean;
  readonly savedUnder?: string;
  readonly mark?: string;
}) {
  const storage = memoryStorage();
  if (input.remembered !== false)
    rememberPrimary(storage, { server: SERVER, ...HOME, signIn: input.savedUnder ?? MARK });
  const states: Array<StartupState> = [];
  const check = createStartupCheck({
    storage: () => storage,
    signIn: input.mark ?? MARK,
    checkSignIn: input.signIn ?? (() => Promise.resolve(SIGNED_IN)),
    checkIdentity: input.identity ?? (() => Promise.resolve(HOME)),
    isRefusal: (error) => error === "401",
    publish: (state) => states.push(state),
  });
  const allowed = vi.fn();
  return { storage, states, check, allowed, phase: () => states.at(-1)?.phase };
}

describe("createStartupCheck", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it("shows saved content at once and allows requests only after both answers", async () => {
    let answer: (found: typeof HOME) => void = () => {};
    const run = start({ identity: () => new Promise((resolve) => (answer = resolve)) });

    expect(run.check.begin(SERVER)).toBe(true);
    void run.check.allowed().then(run.allowed);
    expect(run.states).toEqual([{ phase: "checking", environmentId: HOME.environmentId }]);
    expect(run.check.rememberedFor(SERVER)).toMatchObject(HOME);

    await vi.advanceTimersByTimeAsync(3_000);
    expect(run.phase()).toBe("checking");
    expect(run.allowed).not.toHaveBeenCalled();

    answer(HOME);
    await vi.advanceTimersByTimeAsync(0);
    expect(run.phase()).toBe("passed");
    expect(run.allowed).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["signed out", () => Promise.resolve(SIGNED_OUT), SIGNED_OUT],
    ["rejected with a 401", () => Promise.reject("401"), null],
  ])("ends at once when the sign-in is %s, whatever the identity", async (_, signIn, refusal) => {
    const run = start({ signIn, identity: never });
    run.check.begin(SERVER);
    void run.check.allowed().then(run.allowed);
    await vi.advanceTimersByTimeAsync(0);

    expect(run.phase()).toBe("refused");
    expect(run.check.refusal()).toEqual(refusal);
    expect(run.check.rememberedFor(SERVER)).toBeNull();
    expect(readRememberedPrimary(run.storage)).toBeNull();
    expect(run.allowed).not.toHaveBeenCalled();
  });

  it("allows requests again after pairing", async () => {
    const run = start({ signIn: () => Promise.resolve(SIGNED_OUT) });
    run.check.begin(SERVER);
    void run.check.allowed().then(run.allowed);
    await vi.advanceTimersByTimeAsync(0);
    expect(run.phase()).toBe("refused");

    run.check.signInChecked(SIGNED_IN);
    await vi.advanceTimersByTimeAsync(0);
    expect(run.phase()).toBe("passed");
    expect(run.check.refusal()).toBeNull();
    expect(run.allowed).toHaveBeenCalledTimes(1);
    expect(readRememberedPrimary(run.storage)).toEqual({ server: SERVER, ...HOME, signIn: MARK });
  });

  it("keeps saved content while the server is unreachable, then recovers", async () => {
    let up = false;
    const run = start({
      signIn: () => (up ? Promise.resolve(SIGNED_IN) : unreachable()),
      identity: () => (up ? Promise.resolve(HOME) : unreachable()),
    });
    run.check.begin(SERVER);
    void run.check.allowed().then(run.allowed);

    await vi.advanceTimersByTimeAsync(120_000);
    expect(run.phase()).toBe("checking");
    expect(run.allowed).not.toHaveBeenCalled();
    expect(readRememberedPrimary(run.storage)).not.toBeNull();

    up = true;
    await vi.advanceTimersByTimeAsync(2_000);
    expect(run.phase()).toBe("passed");
    expect(run.allowed).toHaveBeenCalledTimes(1);
  });

  it("drops the old content and sends nothing when another server answers", async () => {
    const run = start({ identity: () => Promise.resolve(OTHER) });
    run.check.begin(SERVER);
    void run.check.allowed().then(run.allowed);
    await vi.advanceTimersByTimeAsync(5_000);

    expect(run.phase()).toBe("changed");
    expect(run.check.rememberedFor(SERVER)).toBeNull();
    expect(readRememberedPrimary(run.storage)).toBeNull();
    // Even a later sign-in must not release requests meant for the old server.
    run.check.signInChecked(SIGNED_IN);
    await vi.advanceTimersByTimeAsync(0);
    expect(run.phase()).toBe("changed");
    expect(run.allowed).not.toHaveBeenCalled();
  });

  it("shows nothing saved on a first launch or for another address", async () => {
    const first = start({ remembered: false });
    expect(first.check.begin(SERVER)).toBe(false);
    const moved = start({});
    expect(moved.check.begin("http://elsewhere/")).toBe(false);
    expect([...first.states, ...moved.states]).toEqual([]);

    void first.check.allowed().then(first.allowed);
    await vi.advanceTimersByTimeAsync(0);
    expect(first.allowed).toHaveBeenCalledTimes(1);
  });

  it("remembers a server only once it is signed in, and forgets it on sign-out", () => {
    const run = start({ remembered: false });
    run.check.identified(SERVER, HOME);
    expect(readRememberedPrimary(run.storage)).toBeNull();
    run.check.signInChecked(SIGNED_IN);
    expect(readRememberedPrimary(run.storage)).toEqual({ server: SERVER, ...HOME, signIn: MARK });
    run.check.signInChecked(SIGNED_OUT);
    expect(readRememberedPrimary(run.storage)).toBeNull();
    // Nothing was showing, so there is no refusal to carry to the pairing screen.
    expect(run.check.refusal()).toBeNull();
  });

  it("stores only the address, identity, name and sign-in mark", () => {
    const run = start({ remembered: false });
    run.check.signInChecked({ ...SIGNED_IN, token: "secret" } as typeof SIGNED_IN);
    run.check.identified(SERVER, { ...HOME, ticket: "secret" } as typeof HOME);
    const [stored] = [...run.storage.values.values()];
    expect(JSON.parse(stored!)).toEqual({ server: SERVER, ...HOME, signIn: MARK });
  });

  it("waits for the server when storage is blocked or damaged", () => {
    const run = start({});
    run.storage.getItem = () => {
      throw new Error("blocked");
    };
    expect(run.check.begin(SERVER)).toBe(false);
    run.storage.getItem = () => "{";
    expect(run.check.begin(SERVER)).toBe(false);
  });

  it("shows nothing saved under an earlier sign-in, not even while checking", () => {
    for (const marks of [{ savedUnder: "first", mark: "second" }, { mark: "second" }]) {
      const run = start(marks);
      expect(run.check.begin(SERVER)).toBe(false);
      expect(run.check.rememberedFor(SERVER)).toBeNull();
      expect(run.states).toEqual([]);
    }
    expect(start({ savedUnder: "same", mark: "same" }).check.begin(SERVER)).toBe(true);
  });

  it("waits for the server, then works, when a pairing never finished", async () => {
    const run = start({ savedUnder: "pending:code|old", mark: "pending:code|old" });
    expect(run.check.begin(SERVER)).toBe(false);
    expect(run.states).toEqual([]);
    run.check.signInChecked(SIGNED_IN);
    run.check.identified(SERVER, HOME);
    await run.check.allowed();
  });

  it("hides a device revoked while the app was closed once the server says so", async () => {
    let answer: (result: typeof SIGNED_OUT) => void = () => {};
    const run = start({ signIn: () => new Promise((resolve) => (answer = resolve)) });
    run.check.begin(SERVER);
    void run.check.allowed().then(run.allowed);
    await vi.advanceTimersByTimeAsync(3_000);
    // Nothing on this device knows about the revocation yet.
    expect(run.phase()).toBe("checking");

    answer(SIGNED_OUT);
    await vi.advanceTimersByTimeAsync(0);
    expect(run.phase()).toBe("refused");
    expect(run.check.rememberedFor(SERVER)).toBeNull();
    expect(readRememberedPrimary(run.storage)).toBeNull();
    expect(run.allowed).not.toHaveBeenCalled();
  });

  it("hides a device revoked while offline at the first answer after coming back", async () => {
    let online = false;
    const run = start({
      signIn: () => (online ? Promise.resolve(SIGNED_OUT) : unreachable()),
      identity: () => (online ? Promise.resolve(HOME) : unreachable()),
    });
    run.check.begin(SERVER);
    void run.check.allowed().then(run.allowed);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(run.phase()).toBe("checking");

    online = true;
    await vi.advanceTimersByTimeAsync(2_000);
    expect(run.phase()).toBe("refused");
    expect(readRememberedPrimary(run.storage)).toBeNull();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(run.allowed).not.toHaveBeenCalled();
  });

  it("hides everything when the server ends the sign-in while the app is open", async () => {
    const run = start({});
    run.check.begin(SERVER);
    await vi.advanceTimersByTimeAsync(0);
    expect(run.phase()).toBe("passed");

    run.check.signInEnded();
    expect(run.phase()).toBe("ended");
    expect(run.check.rememberedFor(SERVER)).toBeNull();
    // A late answer cannot bring it back.
    run.check.identified(SERVER, HOME);
    run.check.signInChecked(SIGNED_IN);
    expect(run.phase()).toBe("ended");
    expect(readRememberedPrimary(run.storage)).toBeNull();
  });

  it("leaves the pairing screen alone when a connection finds no sign-in", () => {
    const run = start({ remembered: false });
    run.check.signInChecked(SIGNED_OUT);
    run.check.signInEnded();
    run.check.signInEnded();
    expect(run.states).toEqual([]);
  });
});
