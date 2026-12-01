import type { ProjectStatus } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { checkOffStatusRows } from "./checkOffStatusRows";

const notice = vi.hoisted(() => ({
  add: vi.fn<(_toast: { actionProps: { onClick: () => void } }) => string>(() => "undo-id"),
  close: vi.fn(),
}));
vi.mock("../ui/toast", () => ({ toastManager: notice }));

const row = (id: string): ProjectStatus => ({
  id,
  state: "done",
  title: id,
  summary: id,
  updatedAt: "2026-12-01T12:00:00.000Z",
});

it("keeps the clicked rows and versions for one Undo, excluding a stale row the server refused", async () => {
  const first = row("first");
  const stale = row("stale");
  const last = row("last");
  const dismiss = vi.fn(async (status: ProjectStatus, _dismissed: boolean) => status !== stale);

  await checkOffStatusRows([first, stale, last], dismiss);
  expect(dismiss.mock.calls).toEqual([
    [first, true],
    [stale, true],
    [last, true],
  ]);
  expect(notice.add).toHaveBeenCalledTimes(1);
  notice.add.mock.calls[0]![0].actionProps.onClick();
  expect(notice.close).toHaveBeenCalledWith("undo-id");
  expect(dismiss.mock.calls.slice(3)).toEqual([
    [first, false],
    [last, false],
  ]);
});

it("offers no Undo if every dismissal failed", async () => {
  notice.add.mockClear();
  await checkOffStatusRows([row("removed")], async () => false);
  expect(notice.add).not.toHaveBeenCalled();
});
