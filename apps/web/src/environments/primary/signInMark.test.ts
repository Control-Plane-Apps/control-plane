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

  describe("when two tabs pair at the same time", () => {
    function twoTabs() {
      const load = browser();
      const a = load();
      const b = load();
      const saved = sealSaved(a.page, "old");
      return { load, a, b, saved, pairA: a.begin(), pairB: b.begin() };
    }

    it("keeps the accepted sign-in when the other tab's code is refused", () => {
      for (const accepted of ["pairA", "pairB"] as const) {
        const tabs = twoTabs();
        tabs[accepted].accepted();
        const paired = tabs.load().page;
        tabs[accepted === "pairA" ? "pairB" : "pairA"].refused();

        expect(tabs.load().page).toBe(paired);
        expect(openSaved(tabs.load().page, tabs.saved)).toBeNull();
        // Both open pages still know to load again.
        expect(tabs.a.hasNewSignIn()).toBe(true);
        expect(tabs.b.hasNewSignIn()).toBe(true);
      }
    });

    it("keeps the accepted sign-in when the other code was refused first", () => {
      for (const accepted of ["pairA", "pairB"] as const) {
        const tabs = twoTabs();
        tabs[accepted === "pairA" ? "pairB" : "pairA"].refused();
        // The other code may still be accepted, so the earlier sign-in must wait.
        expect(tabs.a.isCurrent()).toBe(false);
        expect(tabs.b.isCurrent()).toBe(false);
        expect(openSaved(tabs.load().page, tabs.saved)).toBeNull();

        tabs[accepted].accepted();
        expect(openSaved(tabs.load().page, tabs.saved)).toBeNull();
        expect(tabs.a.hasNewSignIn()).toBe(true);
        expect(tabs.b.hasNewSignIn()).toBe(true);
      }
    });

    it("moves on again when the other code is accepted later", () => {
      const tabs = twoTabs();
      tabs.pairA.accepted();
      // The other code still waits, and this sign-in already works.
      const first = tabs.load();
      const saved = sealSaved(first.page, "first");
      expect(first.isCurrent()).toBe(true);
      expect(openSaved(first.page, tabs.saved)).toBeNull();

      tabs.pairB.accepted();
      expect(first.isCurrent()).toBe(false);
      expect(first.hasNewSignIn()).toBe(true);
      const second = tabs.load();
      expect(openSaved(second.page, saved)).toBeNull();
      expect(openSaved(second.page, tabs.saved)).toBeNull();
    });

    it("lets both tabs go on when both codes are refused, in either order", () => {
      for (const first of ["pairA", "pairB"] as const) {
        const tabs = twoTabs();
        tabs[first].refused();
        tabs[first === "pairA" ? "pairB" : "pairA"].refused();

        expect(tabs.a.isCurrent()).toBe(true);
        expect(tabs.b.isCurrent()).toBe(true);
        expect(openSaved(tabs.load().page, tabs.saved)).toBe("old");
      }
    });

    it("keeps old content hidden when one code gets no answer and the other is refused", () => {
      const tabs = twoTabs();
      tabs.pairB.refused();
      const next = tabs.load();
      expect(openSaved(next.page, tabs.saved)).toBeNull();
      expect(next.isCurrent()).toBe(true);
    });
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

  it("opens nothing saved while waiting when the tab closes before the accepted answer", () => {
    const load = browser();
    load().begin();
    // Still the earlier session: the page loads and saves during the wait.
    const waiting = load();
    const saved = sealSaved(waiting.page, "saved during the wait");
    // The code was accepted, but its tab is gone. The next load has the new session.
    const next = load();
    expect(openSaved(next.page, saved)).toBeNull();
    // It still connects and loads from the server.
    expect(next.isCurrent()).toBe(true);
    expect(next.hasNewSignIn()).toBe(false);

    // A new pairing ends the state.
    next.begin().accepted();
    const paired = load();
    expect(openSaved(paired.page, saved)).toBeNull();
    expect(openSaved(paired.page, sealSaved(paired.page, "new"))).toBe("new");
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
