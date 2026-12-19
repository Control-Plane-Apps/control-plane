import { describe, expect, it } from "vite-plus/test";
import {
  clampSummarySheetDragOffset,
  computeSummarySheetBackdropOpacity,
  shouldDismissSummarySheet,
} from "./summarySheet.logic";

describe("Summary header swipe", () => {
  it("keeps an upward drag at rest and rejects an upward release", () => {
    expect(clampSummarySheetDragOffset(-40)).toBe(0);
    expect(shouldDismissSummarySheet(-40, 950)).toBe(false);
  });

  it("dismisses a long pull or quick downward flick but springs back after a short pull", () => {
    expect(shouldDismissSummarySheet(100, 0)).toBe(true);
    expect(shouldDismissSummarySheet(20, 950)).toBe(true);
    expect(shouldDismissSummarySheet(20, 200)).toBe(false);
  });

  it("reveals the thread in proportion to the drag without overshooting", () => {
    expect(computeSummarySheetBackdropOpacity(-10, 800)).toBe(1);
    expect(computeSummarySheetBackdropOpacity(400, 800)).toBe(0.5);
    expect(computeSummarySheetBackdropOpacity(900, 800)).toBe(0);
  });
});
