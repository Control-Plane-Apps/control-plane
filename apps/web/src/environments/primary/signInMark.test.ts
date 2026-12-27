import { describe, expect, it } from "vite-plus/test";

import { createSignInMark, openSaved, sealSaved } from "./signInMark";

function browser() {
  const values = new Map<string, string>();
  const storage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
    removeItem: (key: string) => void values.delete(key),
  };
  /** A page load in this browser. */
  return () => createSignInMark(() => storage);
}

describe("signInMark", () => {
  it("keeps one user's saved content from the next user on the same browser and server", () => {
    const load = browser();
    const first = load();
    first.begin().accepted();
    const alice = load();
    const saved = sealSaved(alice.page, "alice");
    expect(openSaved(load().page, saved)).toBe("alice");

    alice.begin().accepted();
    expect(alice.hasNewSignIn()).toBe(true);
    const bob = load();
    expect(openSaved(bob.page, saved)).toBeNull();
    // A tab still open from before cannot save its content for the new sign-in.
    expect(openSaved(bob.page, sealSaved(alice.page, "late"))).toBeNull();
  });

  it("cuts off a second open tab from before the code is sent", () => {
    const load = browser();
    const pairing = load();
    const other = load();
    const change = pairing.begin();
    expect(other.isCurrent()).toBe(false);
    change.accepted();
    expect(other.isCurrent()).toBe(false);
    expect(other.hasNewSignIn()).toBe(true);

    const reloaded = load();
    expect(reloaded.isCurrent()).toBe(true);
    // Neither side can open what the other saves.
    expect(openSaved(reloaded.page, sealSaved(other.page, "old"))).toBeNull();
    expect(openSaved(other.page, sealSaved(reloaded.page, "new"))).toBeNull();
  });

  it("lets every tab go on when the server refuses the code", () => {
    const load = browser();
    const pairing = load();
    const other = load();
    pairing.begin().refused();
    expect(pairing.isCurrent()).toBe(true);
    expect(other.isCurrent()).toBe(true);
  });

  it("shows nothing saved when storage does not keep the mark", () => {
    const load = () => createSignInMark(() => ({ getItem: () => null, setItem: () => {} }));
    const page = load();
    expect(page.isCurrent()).toBe(true);
    expect(page.hasNewSignIn()).toBe(false);
    expect(openSaved(load().page, sealSaved(page.page, "old"))).toBeNull();
  });

  it("never opens content that does not say which sign-in saved it", () => {
    const load = browser();
    const page = load();
    expect(openSaved(page.page, "saved before marks existed")).toBeNull();
    // The new mark lasts, so content saved from now on opens again.
    expect(openSaved(load().page, sealSaved(page.page, "saved since"))).toBe("saved since");
  });

  it("does not take a cleared browser for the sign-in it had before", () => {
    const saved = sealSaved(browser()().page, "old");
    expect(openSaved(browser()().page, saved)).toBeNull();
  });

  it("keeps the content when the server refuses the code", () => {
    const load = browser();
    const page = load();
    page.begin().refused();
    expect(page.hasNewSignIn()).toBe(false);
    expect(load().page).toBe(page.page);

    page.begin().accepted();
    const paired = load();
    paired.begin().refused();
    expect(load().page).toBe(paired.page);
  });

  it("keeps old content hidden when a pairing stops midway", () => {
    const load = browser();
    const page = load();
    const saved = sealSaved(page.page, "old");
    page.begin();
    expect(page.hasNewSignIn()).toBe(false);
    expect(openSaved(load().page, saved)).toBeNull();
  });

  it("shows nothing saved when storage is blocked", () => {
    const load = () =>
      createSignInMark(() => {
        throw new Error("blocked");
      });
    const page = load();
    const saved = sealSaved(page.page, "old");
    expect(openSaved(load().page, saved)).toBeNull();
    page.begin().accepted();
    expect(page.hasNewSignIn()).toBe(true);
  });

  it("ignores damaged values", () => {
    for (const value of [null, 1, {}, { signIn: "a" }, { signIn: "a", value: 1 }]) {
      expect(openSaved("a", value)).toBeNull();
    }
  });
});
