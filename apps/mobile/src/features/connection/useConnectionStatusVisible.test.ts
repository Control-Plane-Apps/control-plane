import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { scheduleConnectionStatus, startConnectionStatusGrace } from "./connection-status-grace";

afterEach(() => vi.useRealTimers());

describe("connection notice grace period", () => {
  it("waits five seconds before surfacing a persistent interruption", () => {
    vi.useFakeTimers();
    const show = vi.fn();
    scheduleConnectionStatus(show);
    vi.advanceTimersByTime(4_999);
    expect(show).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(show).toHaveBeenCalledOnce();
  });

  it("cancels on recovery and gives the next interruption a fresh grace period", () => {
    vi.useFakeTimers();
    const show = vi.fn();
    const cancel = scheduleConnectionStatus(show);
    vi.advanceTimersByTime(3_000);
    cancel();
    scheduleConnectionStatus(show);
    vi.advanceTimersByTime(4_999);
    expect(show).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(show).toHaveBeenCalledOnce();
  });
});

describe("foreground interruption lifecycle", () => {
  it("shows offline and blocked connections immediately", () => {
    vi.useFakeTimers();
    const show = vi.fn();
    startConnectionStatusGrace({ pending: true, immediate: true, show }).setActive(true);
    expect(show).toHaveBeenLastCalledWith(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("gives each wake fresh grace without extending it on duplicate active events", () => {
    vi.useFakeTimers();
    const show = vi.fn();
    const grace = startConnectionStatusGrace({ pending: true, immediate: false, show });
    for (let wake = 0; wake < 3; wake++) {
      grace.setActive(true);
      vi.advanceTimersByTime(3_000);
      grace.setActive(false);
      vi.advanceTimersByTime(10_000);
    }
    grace.setActive(true);
    vi.advanceTimersByTime(4_999);
    grace.setActive(true);
    expect(show).not.toHaveBeenCalledWith(true);
    vi.advanceTimersByTime(1);
    expect(show).toHaveBeenLastCalledWith(true);
    grace.setActive(false);
    grace.setActive(true);
    expect(show).toHaveBeenLastCalledWith(false);
    grace.dispose();
  });

  it.each([3_000, 5_000])("clears and cancels on recovery after %i ms", (elapsed) => {
    vi.useFakeTimers();
    const show = vi.fn();
    const grace = startConnectionStatusGrace({ pending: true, immediate: false, show });
    grace.setActive(true);
    vi.advanceTimersByTime(elapsed);
    expect(show).toHaveBeenLastCalledWith(elapsed === 5_000);
    grace.dispose();
    startConnectionStatusGrace({ pending: false, immediate: false, show }).setActive(true);
    vi.advanceTimersByTime(5_000);
    expect(show).toHaveBeenLastCalledWith(false);
  });
});
