import { EnvironmentAuthInvalidError, EnvironmentId } from "@cp/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { readRememberedPrimary, rememberPrimary } from "./rememberedPrimary";

const OTHER = { environmentId: EnvironmentId.make("env-other"), label: "Other" };
const HOME = { environmentId: EnvironmentId.make("env-home"), label: "Home" };
const UNAUTHORIZED = new EnvironmentAuthInvalidError({
  code: "auth_invalid",
  reason: "invalid_credential",
  traceId: "trace",
});
const SIGNED_IN = { authenticated: true };
const SIGNED_OUT = { authenticated: false, auth: {} };

/**
 * Loads a page that has saved content from this sign-in, with the real startup
 * check. Every request it sends is recorded and stays silent until answered.
 */
async function loadPage() {
  const values = new Map([["control-plane:sign-in:v1", "mark"]]);
  const localStorage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
    removeItem: (key: string) => void values.delete(key),
  };
  const location = new URL("http://localhost/");
  vi.stubGlobal("window", { location, localStorage });
  rememberPrimary(localStorage, { server: location.href, ...HOME, signIn: "mark" });

  vi.resetModules();
  const { __setPrimaryHttpRunnerForTests } = await import("../../lib/runtime");
  const { appAtomRegistry } = await import("../../rpc/atomRegistry");
  const { beginFromSavedContent, primaryStartup, primaryStartupAtom } =
    await import("./primaryStartup");
  const { getPrimaryKnownEnvironment } = await import("./context");
  const { submitServerAuthCredential } = await import("./auth");

  const requests: Array<{ answer: (value: unknown) => void; refuse: () => void }> = [];
  __setPrimaryHttpRunnerForTests(
    <A>() =>
      new Promise<A>((resolve, reject) => {
        requests.push({
          answer: (value) => resolve(value as A),
          refuse: () => reject(UNAUTHORIZED),
        });
      }),
  );
  const allowed = vi.fn();
  expect(beginFromSavedContent(location)).toBe(true);
  void primaryStartup.allowed().then(allowed);
  const [session, descriptor] = requests;
  return {
    requests,
    session: session!,
    descriptor: descriptor!,
    allowed,
    phase: () => appAtomRegistry.get(primaryStartupAtom).phase,
    remembered: () => primaryStartup.rememberedFor(location.href),
    known: () => getPrimaryKnownEnvironment()?.environmentId,
    saved: () => readRememberedPrimary(localStorage),
    /** Pairs in this page, then reports the result as the root route does. */
    pair: async (code: string) => {
      await submitServerAuthCredential(code);
      primaryStartup.signInChecked({ status: "authenticated" });
    },
  };
}

const flush = () => vi.advanceTimersByTimeAsync(0);

describe("primaryStartup with a server that does not answer", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("asks both questions again and connects once the repeats are answered", async () => {
    const page = await loadPage();
    await vi.advanceTimersByTimeAsync(9_999);
    expect(page.requests).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(page.requests).toHaveLength(4);
    expect(page.phase()).toBe("checking");
    expect(page.allowed).not.toHaveBeenCalled();

    page.requests[2]!.answer(SIGNED_IN);
    page.requests[3]!.answer(HOME);
    await flush();
    expect(page.phase()).toBe("passed");
    expect(page.allowed).toHaveBeenCalledTimes(1);
  });

  it("accepts good answers to the first requests after the repeats went out", async () => {
    const page = await loadPage();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(page.requests).toHaveLength(4);
    page.session.answer(SIGNED_IN);
    page.descriptor.answer(HOME);
    await flush();
    expect(page.phase()).toBe("passed");
  });

  it("hides saved content when the first check is refused after the repeats went out", async () => {
    const page = await loadPage();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(page.requests).toHaveLength(4);
    page.session.answer(SIGNED_OUT);
    await flush();
    expect(page.phase()).toBe("refused");
    expect(page.remembered()).toBeNull();
    expect(page.allowed).not.toHaveBeenCalled();
  });

  it("ends the sign-in when the first check is refused after its repeat was accepted", async () => {
    const page = await loadPage();
    page.descriptor.answer(HOME);
    await vi.advanceTimersByTimeAsync(10_000);
    page.requests[2]!.answer(SIGNED_IN);
    await flush();
    expect(page.phase()).toBe("passed");

    page.session.answer(SIGNED_OUT);
    await flush();
    expect(page.phase()).toBe("ended");
    expect(page.remembered()).toBeNull();
  });

  it("ends the sign-in when the identity is refused after its repeat was accepted", async () => {
    const page = await loadPage();
    page.session.answer(SIGNED_IN);
    await vi.advanceTimersByTimeAsync(10_000);
    page.requests[2]!.answer(HOME);
    await flush();
    expect(page.phase()).toBe("passed");

    page.descriptor.refuse();
    await flush();
    expect(page.phase()).toBe("ended");
    expect(page.remembered()).toBeNull();
  });

  it("keeps a late refusal that comes before the sign-in is accepted", async () => {
    const page = await loadPage();
    await vi.advanceTimersByTimeAsync(10_000);
    page.requests[3]!.answer(HOME);
    await flush();
    page.descriptor.refuse();
    await flush();
    expect(page.phase()).toBe("refused");
    expect(page.remembered()).toBeNull();

    page.session.answer(SIGNED_IN);
    await flush();
    expect(page.phase()).toBe("ended");
    expect(page.remembered()).toBeNull();
    expect(page.allowed).not.toHaveBeenCalled();
  });

  it("does not end a new pairing over a refusal from before it", async () => {
    const page = await loadPage();
    await vi.advanceTimersByTimeAsync(10_000);
    page.requests[3]!.answer(HOME);
    await flush();
    page.descriptor.refuse();
    await flush();
    expect(page.phase()).toBe("refused");

    const paired = page.pair("code");
    await flush();
    expect(page.requests).toHaveLength(5);
    page.requests[4]!.answer(SIGNED_IN);
    await flush();
    expect(page.requests).toHaveLength(6);
    page.requests[5]!.answer(SIGNED_IN);
    await paired;
    expect(page.phase()).toBe("passed");
    expect(page.allowed).toHaveBeenCalledTimes(1);
  });

  it("never shows another server that a late answer names", async () => {
    const page = await loadPage();
    page.session.answer(SIGNED_IN);
    await vi.advanceTimersByTimeAsync(10_000);
    page.requests[2]!.answer(HOME);
    await flush();
    page.descriptor.answer(OTHER);
    await flush();
    expect(page.phase()).toBe("passed");
    expect(page.remembered()).toMatchObject(HOME);
    expect(page.known()).toBe(HOME.environmentId);
    expect(page.saved()).toMatchObject(HOME);
  });
});
