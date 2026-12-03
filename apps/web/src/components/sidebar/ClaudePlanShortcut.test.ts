import { describe, expect, it } from "vite-plus/test";
import type { ClaudeAccount } from "@t3tools/contracts";
import { projectsShortcut } from "./ClaudePlanShortcut.logic";

function account(id: string, label: string, used?: number): ClaudeAccount {
  return {
    id,
    label,
    configDir: id,
    signInState: "signedIn",
    ...(used === undefined
      ? {}
      : {
          usageLimits: {
            checkedAt: "2026-01-01T00:00:00Z",
            windows: [{ id: "session", kind: "session", label: "Session", usedPercent: used }],
          },
        }),
  };
}
const first = account("one", "Personal", 82);
const second = account("two", "Studio", 0);
describe("Projects sidebar shortcut", () => {
  it("hides until there are two accounts", () => {
    expect(projectsShortcut([], null)).toBeNull();
    expect(projectsShortcut([first], first.id)).toBeNull();
  });
  it("names the destination and shows remaining usage", () => {
    expect(projectsShortcut([first, second], first.id)).toMatchObject({
      badge: "P",
      next: second,
      tip: "Projects use Personal, 18% left. Click to switch to Studio, 100% left.",
    });
  });
  it("offers a menu for three accounts and expands a duplicate initial", () => {
    const shortcut = projectsShortcut([first, second, account("three", "Practice")], first.id);
    expect(shortcut?.next).toBeUndefined();
    expect(shortcut?.badge).toBe("PE");
  });
  it("omits unknown usage and opens the menu when no default folder is configured", () => {
    expect(projectsShortcut([first, account("other", "Other")], first.id)?.tip).toBe(
      "Projects use Personal, 18% left. Click to switch to Other.",
    );
    expect(projectsShortcut([first, second], null)?.next).toBeUndefined();
  });
});
