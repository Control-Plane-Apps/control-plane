import { expect, it } from "vite-plus/test";
import { visibleCoordinatorItem } from "./coordinatorPulse.ts";

const updatedAt = "2026-12-21T12:00:00.000Z";
const row = (id: string) => ({
  projectId: "p",
  statusId: id,
  id,
  text: "Review next.",
  updatedAt,
  kind: "review",
});

it("only folds explicitly covered workstreams and preserves identical overflow on reload", () => {
  const items = [row("build"), row("review"), row("overflow")];
  const pulse = {
    ...row("agent:pulse"),
    text: "• build · Review next.\n• review · Review next.",
    pulseSources: items.slice(0, 2).map(({ id, statusId }) => ({ id, statusId })),
  };
  const original = { revision: 1, updatedAt, items: [pulse, ...items], decisions: [] };
  const current = { ...original, revision: 2, items: structuredClone(items) };
  const visible = visibleCoordinatorItem([current, original]);
  expect(original.items.filter(visible)).toEqual([pulse, row("overflow")]);
  expect(current.items.filter(visible)).toEqual([row("overflow")]);
});

it("keeps ambiguous legacy matches, links and mismatched workstream identities visible", () => {
  const one = row("one");
  const two = row("two");
  const pulse = { ...row("agent:pulse"), text: "• Review next." };
  const snapshot = { revision: 1, updatedAt, items: [pulse, one, two], decisions: [] };
  expect(snapshot.items.filter(visibleCoordinatorItem([snapshot]))).toEqual(snapshot.items);
  const covered = { ...pulse, pulseSources: [{ id: one.id, statusId: two.statusId }] };
  const linked = { ...two, url: "https://example.org" };
  const other = { ...snapshot, items: [covered, one, linked] };
  expect(other.items.filter(visibleCoordinatorItem([other]))).toEqual(other.items);
});
