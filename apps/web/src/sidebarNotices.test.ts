import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import {
  addSidebarNotice,
  dismissSidebarNotice,
  pauseSidebarNotices,
  useSidebarNotices,
} from "./sidebarNotices";

const add = (id: string) =>
  addSidebarNotice({ id, kind: "success", title: id, projectName: "Project", onOpen: () => {} });
const active = () =>
  useSidebarNotices
    .getState()
    .cards.filter((card) => !card.exiting)
    .map((card) => card.id);
beforeEach(() => {
  vi.useFakeTimers();
  useSidebarNotices.setState({ cards: [], pausedAt: null });
});
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
});

it("expires covered cards from their individual arrival times", () => {
  add("old");
  vi.advanceTimersByTime(1000);
  for (const id of ["a", "b", "c"]) add(id);
  vi.advanceTimersByTime(3000);
  expect(active()).toEqual(["c", "b", "a"]);
  dismissSidebarNotice("c");
  expect(active()).toEqual(["b", "a"]);
  vi.advanceTimersByTime(1150);
  expect(useSidebarNotices.getState().cards).toEqual([]);
});
it("resumes older cards with grace and grants arrivals during pause a full lifetime", () => {
  add("old");
  vi.advanceTimersByTime(3900);
  pauseSidebarNotices(true);
  add("new");
  vi.advanceTimersByTime(10000);
  expect(active()).toEqual(["new", "old"]);
  pauseSidebarNotices(false);
  vi.advanceTimersByTime(1499);
  expect(active()).toEqual(["new", "old"]);
  vi.advanceTimersByTime(1);
  expect(active()).toEqual(["new"]);
  vi.advanceTimersByTime(2500);
  expect(active()).toEqual([]);
});

it("replaces the previous plan notice and keeps thread notices in the stack", () => {
  add("thread");
  const plan = {
    id: "claude-plan-selection",
    kind: "success" as const,
    description: "Assistant stays on Personal · 1 of 3 machines switched",
    onOpen: () => {},
  };
  addSidebarNotice({ ...plan, title: "Projects now use Studio" });
  addSidebarNotice({ ...plan, title: "Projects now use Personal" });
  expect(active()).toEqual([plan.id, "thread"]);
  expect(useSidebarNotices.getState().cards[0]?.title).toBe("Projects now use Personal");
});
