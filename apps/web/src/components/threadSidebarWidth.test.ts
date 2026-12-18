import { expect, it } from "vite-plus/test";
import { resolveInitialThreadSidebarWidth } from "./threadSidebarWidth";

it("uses the wider default only when no sidebar width was saved", () => {
  expect(resolveInitialThreadSidebarWidth(null, 1280)).toBe(356);
  expect(resolveInitialThreadSidebarWidth(264, 1280)).toBe(264);
  expect(resolveInitialThreadSidebarWidth(420, 1280)).toBe(420);
});

it("leaves room for chat on narrow screens without collapsing the sidebar", () => {
  expect(resolveInitialThreadSidebarWidth(null, 940)).toBe(300);
  expect(resolveInitialThreadSidebarWidth(420, 940)).toBe(300);
  expect(resolveInitialThreadSidebarWidth(null, 800)).toBe(208);
});
