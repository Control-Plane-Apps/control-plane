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

  it("hides content saved before marks existed after the next pairing", () => {
    const load = browser();
    const old = load();
    expect(openSaved(old.page, sealSaved(old.page, "old"))).toBe("old");
    old.begin().accepted();
    expect(openSaved(load().page, "old")).toBeNull();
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
